import { randomUUID } from 'node:crypto';
import { BadGatewayException, ConflictException, ForbiddenException } from '@nestjs/common';
import { BilibiliAdapter } from '@matrixark/adapters';
import { Prisma } from '@prisma/client';
import { can } from '../common/permissions';
import { config } from '../config';
import { PrismaService } from '../prisma/prisma.service';
import { workspacePlatformApp } from './platform-app';
import { encryptBilibiliCredentials } from './publish-account';
import { recordVerifiedIdentity } from './account-identity';

export async function bindBilibiliAccount(prisma: PrismaService, workspaceId: string, operatorId: string,
  { accessToken, expiresAt }: { accessToken: string; expiresAt: Date },
  app?: { appId: string; appSecret: string; revision: string },
  options: { accountId?: string; expectedOpenid?: string; pending?: { id: string; ciphertext: string } } = {}) {
  if (!Number.isFinite(expiresAt.getTime()) || expiresAt <= new Date()) throw new ConflictException('B 站账号授权已到期。');
  const membershipKey = { userId: operatorId, workspaceId };
  const member = await prisma.membership.findUnique({ where: { userId_workspaceId: membershipKey } });
  if (!member || !can(member.role, 'account:manage')) throw new ForbiddenException('无权管理该工作室账号。');
  const adapter = new BilibiliAdapter(app ? { clientId: app.appId, clientSecret: app.appSecret } : config.bilibili);
  const { openid, name, scopes } = await adapter.authorizedAccount(accessToken).catch(() => {
    throw new BadGatewayException('B 站账号核验失败。请检查应用凭据、访问令牌、专栏投稿及数据回读权限。');
  });
  if (options.expectedOpenid && options.expectedOpenid !== openid) throw new ConflictException('授权身份已变化，请重新授权');

  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Workspace" WHERE id = ${workspaceId} FOR UPDATE`;
    const current = await tx.membership.findUnique({ where: { userId_workspaceId: membershipKey } });
    if (!current || !can(current.role, 'account:manage')) throw new ForbiddenException('无权管理该工作室账号。');
    if (app) {
      const setting = await workspacePlatformApp(tx, workspaceId, 'bilibili');
      if (setting?.secretCiphertext !== app.revision) throw new ConflictException('B 站应用凭据已更新，请重新连接账号。');
    }
    const scope = { workspaceId, platform: 'bilibili' as const, archivedAt: null };
    const issuer = app?.appId ?? config.bilibili.clientId ?? '';
    const existing = await tx.channelAccount.findFirst({ where: { workspaceId, platform: 'bilibili', externalId: openid,
      identityIssuer: { in: [issuer, ''] } }, orderBy: { identityIssuer: 'desc' } });
    if (existing?.archivedAt) throw new ConflictException('该官方身份已有归档账号，请先恢复原账号');
    if (options.accountId && existing?.id !== options.accountId) {
      throw new ConflictException('无法证明本次 openid 与所选账号相同，请重新授权原官方身份或单独保存，不能直接合并 UID');
    }
    if (existing && existing.channelKind !== 'official') throw new ConflictException('此身份已绑定到其他发布通道。');
    const now = new Date();
    if (expiresAt <= now) throw new ConflictException('B 站账号授权已到期。');
    if (options.pending) {
      const { count } = await tx.oAuthState.updateMany({
        where: { id: options.pending.id, workspaceId, userId: operatorId, platform: 'bilibili',
          consumedAt: { not: null }, pendingGrantCiphertext: options.pending.ciphertext, expiresAt: { gt: now } },
        data: { pendingGrantCiphertext: null },
      });
      if (count !== 1) throw new ConflictException('待确认授权已过期、取消或已保存，请重新加载');
    }
    const id = existing?.id ?? randomUUID();
    const authorization = {
      ...encryptBilibiliCredentials({ id, workspaceId, externalId: openid }, accessToken, Boolean(app)),
      credentials: Prisma.DbNull, credentialsUpdatedAt: now, authStatus: 'active' as const,
      accessMethod: 'oauth' as const,
      identityIssuer: issuer,
      authExpiresAt: expiresAt, authScope: scopes, authCheckedAt: now, authAuthorizedBy: operatorId,
    };
    if (existing) {
      await tx.channelAccount.update({ where: { id }, data: authorization });
    } else {
      // 唯一索引包含已归档账号，取名时必须一并避开，否则同名昵称会撞唯一键报 500。
      const names = new Set((await tx.channelAccount.findMany({
        where: { workspaceId, platform: 'bilibili' }, select: { displayName: true },
      })).map(({ displayName }) => displayName));
      const nickname = [...name].slice(0, 50).join('');
      let displayName = nickname;
      for (let suffix = 2; names.has(displayName); suffix++) displayName = `${nickname} (${suffix})`;
      await tx.channelAccount.create({
        data: { ...scope, ...authorization, id, displayName, externalId: openid, channelKind: 'official' },
      });
    }
    await recordVerifiedIdentity(tx, { id, workspaceId, platform: 'bilibili' }, operatorId, {
      subjectType: 'openid', issuer, subject: openid, source: 'bilibili_oauth',
    });
    return id;
  });
}
