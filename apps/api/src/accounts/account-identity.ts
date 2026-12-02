import { createHash } from 'node:crypto';
import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Prisma, type AccountIdentityBinding, type ChannelAccount, type Platform } from '@prisma/client';
import { can } from '../common/permissions';
import { hasLateAcceptance } from '../tasks/infrastructure/task-locks';

type IdentityAccount = Pick<ChannelAccount, 'id' | 'workspaceId' | 'platform'>;
export type VerifiedIdentityProof = {
  subjectType: 'uid' | 'openid'; issuer: string; subject: string;
  source: 'bilibili_nav' | 'bilibili_oauth' | 'xiaohongshu_oauth';
};
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const revokedReason = '账号的可信身份已撤销，请重新扫码或官方授权核验；原任务和发布占位仍保留';
const conflictReason = '同一可信身份、同一版本存在历史任务冲突，请负责人核对平台结果后处理原任务';

async function requireIdentityManager(tx: Prisma.TransactionClient, workspaceId: string, userId: string) {
  const member = await tx.membership.findUnique({ where: { userId_workspaceId: { userId, workspaceId } } });
  if (!member || !can(member.role, 'account:manage')) throw new ForbiddenException('无权管理该工作室账号身份');
  return member;
}

export function verifiedIdentityKey(platform: Platform, proof: VerifiedIdentityProof) {
  const valid = proof.issuer.length > 0 && proof.issuer.length <= 256 && proof.subject.length > 0 && proof.subject.length <= 256
    && ((platform === 'bilibili' && proof.subjectType === 'uid' && proof.issuer === 'bilibili-web'
      && proof.source === 'bilibili_nav' && /^[1-9][0-9]{0,19}$/.test(proof.subject))
      || (proof.subjectType === 'openid' && proof.source === `${platform}_oauth`));
  if (!valid) throw new ConflictException('可信身份凭据的类型、来源或发行方不匹配');
  return digest([platform, proof.subjectType, proof.issuer, proof.subject]);
}

/** 必须先持有账号锁，再按身份键顺序获取事务锁，随后才能锁任务/占位。 */
export async function lockIdentityKeys(tx: Prisma.TransactionClient, identities: { workspaceId: string; platform: Platform; identityKey: string }[]) {
  const keys = [...new Set(identities.map(value => JSON.stringify([value.workspaceId, value.platform, value.identityKey])))].sort();
  for (const key of keys) await tx.$queryRaw`SELECT true AS locked FROM pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

export async function accountPublicationIdentity(db: Prisma.TransactionClient, account: IdentityAccount) {
  const binding = await db.accountIdentityBinding.findFirst({ where: { workspaceId: account.workspaceId, accountId: account.id, revokedAt: null } });
  if (binding) return { binding, reason: null };
  const previous = await db.accountIdentityBinding.findFirst({ where: { workspaceId: account.workspaceId, accountId: account.id }, select: { id: true } });
  return { binding: null, reason: previous ? revokedReason : null };
}

export async function publicationTarget(db: Prisma.TransactionClient, account: IdentityAccount, variantId: string) {
  const identity = await accountPublicationIdentity(db, account);
  const slot = identity.binding ? await db.publicationSlot.findUnique({
    where: { workspaceId_platform_identityKey_variantId: { workspaceId: account.workspaceId, platform: account.platform,
      identityKey: identity.binding.identityKey, variantId } },
  }) : null;
  let reason = identity.reason ?? slot?.blockedReason ?? null;
  const resolvedOthers = slot?.resolvedTaskIds.filter(id => id !== slot.taskId) ?? [];
  if (!reason && resolvedOthers.length && (await hasLateAcceptance(db, resolvedOthers) || await db.publishTask.findFirst({
    where: { id: { in: resolvedOthers }, OR: [{ status: { notIn: ['verified', 'canceled'] } },
      { result: { state: { in: ['submitted', 'under_review', 'published'] } } }, { result: { remoteId: { not: null } } }, { result: { remoteUrl: { not: null } } }] },
    select: { id: true },
  }))) reason = '历史冲突任务出现新的受理证据或状态变化，请重新核对，不能继续投稿';
  return { ...identity, slot, reason };
}

/** 只补建已核验身份的历史占位；冲突一旦发现便保留，不能因状态变化自动清掉。 */
export async function reconcilePublicationSlots(tx: Prisma.TransactionClient, identity: Pick<AccountIdentityBinding, 'workspaceId' | 'platform' | 'identityKey'>, variantIds?: string[]) {
  const tasks = await tx.publishTask.findMany({ where: { workspaceId: identity.workspaceId, publicationIdentityKey: identity.identityKey,
    variant: { platform: identity.platform }, ...(variantIds && { variantId: { in: variantIds } }) }, orderBy: { id: 'asc' }, select: { id: true, variantId: true } });
  if (!tasks.length) return;
  const slots = await tx.publicationSlot.findMany({ where: { workspaceId: identity.workspaceId, platform: identity.platform, identityKey: identity.identityKey,
    ...(variantIds && { variantId: { in: variantIds } }) } });
  const existing = new Map(slots.map(slot => [slot.variantId, slot]));
  const variants = new Map<string, string[]>();
  for (const task of tasks) variants.set(task.variantId, [...(variants.get(task.variantId) ?? []), task.id]);
  const create: Prisma.PublicationSlotCreateManyInput[] = [];
  const blocked: string[] = [];
  for (const [variantId, taskIds] of [...variants].sort(([a], [b]) => a.localeCompare(b))) {
    const key = { workspaceId: identity.workspaceId, platform: identity.platform, identityKey: identity.identityKey, variantId };
    const previous = existing.get(variantId);
    if (previous?.taskId && !previous.blockedReason && previous.resolvedTaskIds.length === taskIds.length
      && taskIds.every((id, index) => previous.resolvedTaskIds[index] === id)) continue;
    if (taskIds.length > 1 || (previous?.taskId && previous.taskId !== taskIds[0])) {
      if (previous) blocked.push(variantId);
      else create.push({ ...key, blockedReason: conflictReason });
    } else if (!previous) {
      create.push({ ...key, taskId: taskIds[0] });
    }
  }
  if (create.length) await tx.publicationSlot.createMany({ data: create });
  if (blocked.length) await tx.publicationSlot.updateMany({ where: { workspaceId: identity.workspaceId, platform: identity.platform,
    identityKey: identity.identityKey, variantId: { in: blocked } }, data: { blockedReason: conflictReason, resolvedTaskIds: [] } });
}

/** 仅限通过平台服务端核验的内部调用方；不接受页面提交的身份声明。 */
export async function recordVerifiedIdentity(tx: Prisma.TransactionClient, account: IdentityAccount, userId: string, proof: VerifiedIdentityProof) {
  const identityKey = verifiedIdentityKey(account.platform, proof);
  await requireIdentityManager(tx, account.workspaceId, userId);
  await tx.$queryRaw`SELECT id FROM "ChannelAccount" WHERE id = ${account.id} AND "workspaceId" = ${account.workspaceId} FOR UPDATE`;
  const previous = await tx.accountIdentityBinding.findMany({ where: { workspaceId: account.workspaceId, accountId: account.id } });
  await lockIdentityKeys(tx, [{ ...account, identityKey }, ...previous]);
  if (previous.some(binding => binding.identityKey !== identityKey) && await tx.publishTask.findFirst({
    where: { workspaceId: account.workspaceId, accountId: account.id }, select: { id: true },
  })) throw new ConflictException('该档案已有任务，不能更换可信身份或应用命名空间；请保留原档案并单独接入');
  const [clock] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
  const now = clock!.now;
  await tx.accountIdentityBinding.updateMany({ where: { workspaceId: account.workspaceId, accountId: account.id, revokedAt: null },
    data: { revokedAt: now, revokedById: userId, revokeReason: '重新核验，保留原身份凭据历史' } });
  const binding = await tx.accountIdentityBinding.create({ data: { workspaceId: account.workspaceId, platform: account.platform,
    accountId: account.id, identityKey, ...proof, verifiedAt: now, verifiedById: userId,
    evidenceDigest: digest([account.workspaceId, account.id, identityKey, proof.source, now.toISOString(), userId]) } });
  await tx.$queryRaw`SELECT id FROM "PublishTask" WHERE "workspaceId" = ${account.workspaceId} AND "accountId" = ${account.id} ORDER BY id FOR UPDATE`;
  const unscopedHistory = proof.subjectType === 'openid' && previous.length === 0
    ? await tx.publishTask.findMany({ where: { workspaceId: account.workspaceId, accountId: account.id, publicationIdentityKey: null }, select: { variantId: true } }) : [];
  await tx.publishTask.updateMany({ where: { workspaceId: account.workspaceId, accountId: account.id, publicationIdentityKey: null }, data: { publicationIdentityKey: identityKey } });
  await reconcilePublicationSlots(tx, binding);
  for (const variantId of new Set(unscopedHistory.map(task => task.variantId))) {
    await tx.publicationSlot.update({ where: { workspaceId_platform_identityKey_variantId: { workspaceId: account.workspaceId, platform: account.platform, identityKey, variantId } },
      data: { blockedReason: '旧 OAuth 任务缺少应用命名空间证据，请负责人核对原任务；当前核验不能证明历史应用归属', resolvedTaskIds: [] } });
  }
  return binding;
}

export async function requirePublicationTask(tx: Prisma.TransactionClient, account: IdentityAccount, task: { id: string; variantId: string; publicationIdentityKey: string | null }) {
  const { binding, reason } = await accountPublicationIdentity(tx, account);
  if (reason) throw new ConflictException(reason);
  if (!binding) {
    if (task.publicationIdentityKey) throw new ConflictException('任务身份凭据缺失，请先核验原账号，不能绕过原发布占位');
    return null;
  }
  await lockIdentityKeys(tx, [binding]);
  if (task.publicationIdentityKey && task.publicationIdentityKey !== binding.identityKey) throw new ConflictException('任务可信身份与当前账号不一致');
  if (!task.publicationIdentityKey) await tx.publishTask.update({ where: { id: task.id }, data: { publicationIdentityKey: binding.identityKey } });
  await reconcilePublicationSlots(tx, binding, [task.variantId]);
  const target = await publicationTarget(tx, account, task.variantId);
  if (target.reason && target.slot && !target.slot.blockedReason) {
    await tx.publicationSlot.update({ where: { workspaceId_platform_identityKey_variantId: { workspaceId: account.workspaceId,
      platform: account.platform, identityKey: binding.identityKey, variantId: task.variantId } }, data: { blockedReason: target.reason } });
  }
  if (target.reason || target.slot?.taskId !== task.id) throw new ConflictException(target.reason ?? '同一可信身份已有其他任务占用本版本，不能重复投稿');
  return binding.identityKey;
}

export async function revokeAccountIdentity(tx: Prisma.TransactionClient, workspaceId: string, accountId: string, userId: string, reason: string) {
  await requireIdentityManager(tx, workspaceId, userId);
  const [account] = await tx.$queryRaw<IdentityAccount[]>`SELECT id, "workspaceId", platform FROM "ChannelAccount" WHERE id = ${accountId} AND "workspaceId" = ${workspaceId} FOR UPDATE`;
  if (!account) throw new NotFoundException('账号不存在');
  const identity = await accountPublicationIdentity(tx, account);
  if (!identity.binding) return { revoked: Boolean(identity.reason) };
  await lockIdentityKeys(tx, [identity.binding]);
  const [clock] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
  const now = clock!.now;
  await tx.accountIdentityBinding.update({ where: { id: identity.binding.id }, data: { revokedAt: now, revokedById: userId, revokeReason: reason } });
  return { revoked: true };
}

export async function resolveIdentityConflict(tx: Prisma.TransactionClient, workspaceId: string, accountId: string,
  userId: string, input: { variantId: string; taskId: string; reason: string }) {
  const member = await requireIdentityManager(tx, workspaceId, userId);
  if (member.role !== 'owner') throw new ForbiddenException('仅负责人可以解除身份历史冲突');
  const [account] = await tx.$queryRaw<IdentityAccount[]>`SELECT id, "workspaceId", platform FROM "ChannelAccount" WHERE id = ${accountId} AND "workspaceId" = ${workspaceId} FOR UPDATE`;
  if (!account) throw new NotFoundException('账号不存在');
  const identity = await accountPublicationIdentity(tx, account);
  if (!identity.binding) throw new ConflictException(identity.reason ?? '账号尚未核验可信身份');
  await lockIdentityKeys(tx, [identity.binding]);
  await tx.$queryRaw`SELECT id FROM "PublishTask" WHERE "workspaceId" = ${workspaceId} AND "variantId" = ${input.variantId}
    AND "publicationIdentityKey" = ${identity.binding.identityKey} ORDER BY id FOR UPDATE`;
  const tasks = await tx.publishTask.findMany({ where: { workspaceId, variantId: input.variantId, publicationIdentityKey: identity.binding.identityKey },
    include: { result: true }, orderBy: { id: 'asc' } });
  if (!tasks.some(task => task.id === input.taskId)) throw new NotFoundException('保留任务不属于该身份和版本');
  const key = { workspaceId, platform: account.platform, identityKey: identity.binding.identityKey, variantId: input.variantId };
  const slot = await tx.publicationSlot.findUnique({ where: { workspaceId_platform_identityKey_variantId: key } });
  if (!slot?.blockedReason) throw new ConflictException('该版本没有待处理的身份冲突');
  for (const task of tasks.filter(task => task.id !== input.taskId)) {
    const neverExecuted = task.status === 'canceled' && task.attempts === 0 && !task.claimedAt && !task.handedOffAt && !task.result && !task.executionChannel;
    const verification = await tx.taskEvent.findFirst({ where: { taskId: task.id, kind: 'verified', toStatus: 'verified' }, orderBy: { id: 'desc' } });
    const proof = verification?.details as { outcome?: string; attempt?: number } | null;
    const verifiedNotReceived = task.status === 'verified' && proof?.outcome === 'not_received' && proof.attempt === task.attempts;
    if ((!neverExecuted && !verifiedNotReceived) || task.leaseId || task.result?.remoteId || task.result?.remoteUrl
      || ['submitted', 'under_review', 'published'].includes(task.result?.state ?? '') || await hasLateAcceptance(tx, task.id)) {
      throw new ConflictException('其他冲突任务尚未证明未执行/未受理，不能解除占位；请先核对原任务');
    }
  }
  await tx.publicationSlot.update({ where: { workspaceId_platform_identityKey_variantId: key },
    data: { taskId: input.taskId, blockedReason: null, resolvedTaskIds: tasks.map(task => task.id) } });
  await tx.taskEvent.create({ data: { workspaceId, taskId: input.taskId, kind: 'verified', actorId: userId,
    reason: input.reason, details: { identityConflictResolution: true, conflictingTaskIds: tasks.map(task => task.id), previousTaskId: slot.taskId } } });
  return { taskId: input.taskId, resolved: true };
}
