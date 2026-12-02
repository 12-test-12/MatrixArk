import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { recordVerifiedIdentity } from './account-identity';
import { PrismaService } from '../prisma/prisma.service';
import { cleanTags, encryptAccountSecret } from './account-secrets';
import { MatrixGroupsService } from './matrix-groups.service';
import { bilibiliManualUidPrefix, bilibiliWebUidPrefix, extractBilibiliUid, parseProfileInput } from './publish-account';

export interface SaveBilibiliWebAccountParams {
  mid: string;
  uname: string;
  cookieHeader?: string;
  accessMethod: 'qr_login' | 'cookie';
  accountId?: string;
  displayName?: string;
  operator?: string;
  groupId?: string | null;
  alias?: string;
  tags?: string[];
  cookieExpiresAt?: Date | null;
  egressIp?: string | null;
  profileLabel?: string | null;
}

/**
 * B 站网页登录态（扫码 / Cookie）落库：负责身份校验、唯一显示名和事务写入。
 * 供扫码轮询、Cookie 导入和本地浏览器辅助三条接入路径共用。
 */
@Injectable()
export class BilibiliAccountWriter {
  constructor(
    private readonly prisma: PrismaService,
    private readonly groups: MatrixGroupsService,
  ) {}

  async uniqueDisplayName(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    platform: 'bilibili' | 'xiaohongshu',
    preferred: string,
  ) {
    // 数据库的「工作室 + 平台 + 显示名」唯一索引包含已归档账号，这里也必须一起避开，
    // 否则同名账号重新接入时会撞唯一键，接口直接 500。
    const existing = await tx.channelAccount.findMany({
      where: { workspaceId, platform },
      select: { displayName: true },
    });
    const used = new Set(existing.map(({ displayName }) => displayName));
    const base = Array.from(preferred.trim() || '新账号').slice(0, 50).join('');
    let candidate = base;
    for (let suffix = 2; used.has(candidate); suffix++) {
      candidate = `${base} (${suffix})`;
    }
    return candidate;
  }

  async save(
    workspaceId: string,
    userId: string,
    params: SaveBilibiliWebAccountParams,
  ) {
    const webId = bilibiliWebUidPrefix + params.mid;
    const manualId = bilibiliManualUidPrefix + params.mid;
    const now = new Date();
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Workspace" WHERE id = ${workspaceId} FOR UPDATE`;
      const validGroupId = params.groupId !== undefined
        ? await this.groups.assertWorkspaceGroup(tx, workspaceId, params.groupId)
        : undefined;
      if (params.accountId) {
        // 与排期、资料修改共用账号行锁，首次绑定时不能并发产生旧身份的任务。
        await tx.$queryRaw`SELECT id FROM "ChannelAccount" WHERE id = ${params.accountId} AND "workspaceId" = ${workspaceId} FOR UPDATE`;
      }
      const existing = params.accountId
        ? await tx.channelAccount.findFirst({ where: { id: params.accountId, workspaceId, platform: 'bilibili' } })
        : await tx.channelAccount.findFirst({
            where: { workspaceId, platform: 'bilibili', identityIssuer: '', externalId: { in: [webId, manualId] } },
          });
      if (params.accountId && !existing) throw new NotFoundException('账号不存在');
      if (existing?.archivedAt) {
        throw new ConflictException('该 B 站账号已归档，请先在归档列表中恢复后再更新登录态');
      }
      if (existing && existing.channelKind === 'official') {
        throw new ConflictException('该 B 站账号已绑定开放平台官方通道');
      }
      if (existing && existing.channelKind !== 'manual') {
        throw new ConflictException('该账号不支持更新真实网页登录态');
      }
      if (existing) {
        const registeredUid = extractBilibiliUid(existing.externalId);
        if (registeredUid && registeredUid !== params.mid) {
          throw new ConflictException(`该账号已登记 UID ${registeredUid}，登录 UID 不一致，请登录原账号`);
        }
        if (!registeredUid) {
          // 只有系统生成的密码占位档案允许首次绑定；未知标识及 OAuth openid 不作为 UID 推断。
          if (existing.accessMethod !== 'password' || existing.externalId !== `pwd-${existing.id}`) {
            throw new ConflictException('无法确认该账号的 UID，请通过扫码或 Cookie 重新接入账号');
          }
          const profileUid = parseProfileInput('bilibili', existing.profileUrl).uid;
          if (profileUid && profileUid !== params.mid) {
            throw new ConflictException(`该账号主页已登记 UID ${profileUid}，登录 UID 不一致`);
          }
          if (await tx.publishTask.findFirst({ where: { workspaceId, accountId: existing.id }, select: { id: true } })) {
            throw new ConflictException('该账号尚未绑定 UID 且已有历史任务，请单独接入已核验账号，保留原账号和历史任务');
          }
        }
        if (params.accountId) {
          const duplicate = await tx.channelAccount.findFirst({
            where: { workspaceId, platform: 'bilibili', identityIssuer: '', id: { not: existing.id }, externalId: { in: [webId, manualId] } },
          });
          if (duplicate) {
            throw new ConflictException(duplicate.archivedAt
              ? '该 B 站 UID 已有归档账号，请先恢复原账号再更新登录态'
              : '该 B 站 UID 已绑定其他账号档案，请更新原账号的登录态');
          }
        }
      }

      const id = existing?.id ?? randomUUID();
      const cookie = params.cookieHeader ? encryptAccountSecret('cookie', workspaceId, id, params.cookieHeader) : null;
      const resolvedName = existing
        ? existing.displayName
        : await this.uniqueDisplayName(tx, workspaceId, 'bilibili', params.displayName?.trim() || params.uname);

      const commonData = {
        externalId: webId,
        profileUrl: `https://space.bilibili.com/${params.mid}`,
        channelKind: 'manual' as const,
        accessMethod: params.accessMethod,
        authStatus: 'active' as const,
        authCheckedAt: now,
        authAuthorizedBy: userId,
        ...(cookie && { cookieCiphertext: cookie.ciphertext, cookieKeyId: cookie.keyId, cookieUpdatedAt: now }),
        ...(params.cookieExpiresAt !== undefined && { cookieExpiresAt: params.cookieExpiresAt }),
        ...(params.egressIp !== undefined && { egressIp: params.egressIp }),
        ...(params.profileLabel !== undefined && { profileLabel: params.profileLabel }),
        riskStatus: 'normal' as const,
        riskReason: null,
        riskDetectedAt: null,
        ...(validGroupId !== undefined && { groupId: validGroupId }),
        ...(params.operator !== undefined && { operator: params.operator.trim() || null }),
        ...(params.alias !== undefined && { alias: params.alias.trim() || null }),
        ...(params.tags !== undefined && { tags: cleanTags(params.tags) }),
      };

      if (existing) {
        await tx.channelAccount.update({ where: { id }, data: commonData });
        await tx.accountRiskEvent.updateMany({
          where: { workspaceId, accountId: id, resolvedAt: null },
          data: { resolvedAt: now, resolvedById: userId },
        });
      } else {
        await tx.channelAccount.create({
          data: {
            id,
            workspaceId,
            platform: 'bilibili',
            displayName: resolvedName,
            ...commonData,
          },
        });
      }
      await recordVerifiedIdentity(tx, { id, workspaceId, platform: 'bilibili' }, userId,
        { subjectType: 'uid', issuer: 'bilibili-web', subject: params.mid, source: 'bilibili_nav' });
      return id;
    });
  }
}
