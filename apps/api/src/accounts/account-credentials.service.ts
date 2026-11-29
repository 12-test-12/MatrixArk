import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { PrismaService } from '../prisma/prisma.service';
import {
  cleanTags,
  encryptAccountSecret,
  maskLoginIdentifier,
  normalizeEgressIp,
  parseCookieHeader,
  validatePlatformCookie,
} from './account-secrets';
import { MatrixGroupsService } from './matrix-groups.service';
import { bilibiliManualUidPrefix, bilibiliWebUidPrefix, parseProfileInput } from './publish-account';
import { BilibiliAccountWriter } from './bilibili-account-writer.service';
import { BilibiliQrVerifyService } from './bilibili-qr-verify.service';

export const passwordAccountSchema = z.object({
  platform: z.enum(['xiaohongshu', 'bilibili']),
  displayName: z.string().trim().min(1, '请填写账号显示名称').max(60),
  loginIdentifier: z.string().trim().min(1, '请填写登录账号（手机号 / 邮箱 / 用户名）').max(120),
  password: z.string().min(1, '请填写登录密码').max(256),
  profile: z.string().trim().max(1000).optional(),
  profileUrl: z.string().trim().max(1000).nullable().optional(),
  operator: z.string().trim().max(40).optional(),
  groupId: z.string().min(1).nullable().optional(),
  alias: z.string().trim().max(60).optional(),
  tags: z.array(z.string().trim().min(1).max(24)).max(12).optional(),
  egressIp: z.string().trim().max(64).nullable().optional(),
  profileLabel: z.string().trim().max(64).nullable().optional(),
}).strict();

export const cookieImportSchema = z.object({
  platform: z.enum(['xiaohongshu', 'bilibili']),
  cookie: z.string().trim().min(1, '请粘贴 Cookie 内容').max(32_768),
  accountId: z.string().min(1).optional(),
  displayName: z.string().trim().max(60).optional(),
  profileUrl: z.string().trim().max(1000).nullable().optional(),
  operator: z.string().trim().max(40).optional(),
  groupId: z.string().min(1).nullable().optional(),
  alias: z.string().trim().max(60).optional(),
  tags: z.array(z.string().trim().min(1).max(24)).max(12).optional(),
  cookieExpiresAt: z.string().datetime({ offset: true }).transform((v) => new Date(v)).nullable().optional(),
  egressIp: z.string().trim().max(64).nullable().optional(),
  profileLabel: z.string().trim().max(64).nullable().optional(),
}).strict();

export const readSessionSchema = z.object({
  readAccountId: z.string().min(1).nullable().optional(),
  readCookie: z.string().trim().max(32_768).nullable().optional(),
  readCookieLabel: z.string().trim().max(60).nullable().optional(),
}).strict();

/**
 * 账号凭据类接入：密码托管档案、Cookie 导入（B 站 / 小红书）、读写分离会话配置。
 */
@Injectable()
export class AccountCredentialsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly groups: MatrixGroupsService,
    private readonly writer: BilibiliAccountWriter,
    private readonly verify: BilibiliQrVerifyService,
  ) {}

  async addPasswordAccount(workspaceId: string, userId: string, input: z.infer<typeof passwordAccountSchema>) {
    const parsedProfile = parseProfileInput(input.platform, input.profileUrl ?? input.profile);
    const uid = input.platform === 'bilibili' ? parsedProfile.uid : null;
    const now = new Date();
    const masked = maskLoginIdentifier(input.loginIdentifier);
    const egressIp = input.egressIp !== undefined ? normalizeEgressIp(input.egressIp) : undefined;
    const profileLabel = input.profileLabel !== undefined ? (input.profileLabel?.trim() || null) : undefined;
    const id = randomUUID();
    const { ciphertext, keyId } = encryptAccountSecret(
      'password',
      workspaceId,
      id,
      JSON.stringify({ loginIdentifier: input.loginIdentifier, password: input.password }),
    );

    try {
      return await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Workspace" WHERE id = ${workspaceId} FOR UPDATE`;
        const groupId = await this.groups.assertWorkspaceGroup(tx, workspaceId, input.groupId);
        if (uid) {
          const dupUid = await tx.channelAccount.findFirst({
            where: {
              workspaceId,
              platform: 'bilibili',
              externalId: { in: [bilibiliManualUidPrefix + uid, bilibiliWebUidPrefix + uid] },
            },
            select: { archivedAt: true },
          });
          if (dupUid) {
            throw new ConflictException(dupUid.archivedAt ? '这个 B 站 UID 已归档，请在归档列表恢复' : '这个 B 站 UID 已经添加');
          }
        }
        const created = await tx.channelAccount.create({
          data: {
            id,
            workspaceId,
            platform: input.platform,
            channelKind: 'manual',
            accessMethod: 'password',
            displayName: input.displayName,
            externalId: uid ? bilibiliWebUidPrefix + uid : `pwd-${id}`,
            operator: input.operator?.trim() || null,
            groupId,
            alias: input.alias?.trim() || null,
            tags: cleanTags(input.tags),
            ...(egressIp !== undefined && { egressIp }),
            ...(profileLabel !== undefined && { profileLabel }),
            ...(parsedProfile.profileUrl !== undefined && { profileUrl: parsedProfile.profileUrl }),
            loginIdentifier: masked,
            passwordCiphertext: ciphertext,
            passwordKeyId: keyId,
            authStatus: 'active',
            authCheckedAt: now,
            authAuthorizedBy: userId,
          },
          select: { id: true, displayName: true, platform: true },
        });
        return created;
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('该平台下已有同名在用账号，请更换账号显示名称');
      }
      throw error;
    }
  }

  async importCookieAccount(workspaceId: string, userId: string, input: z.infer<typeof cookieImportSchema>) {
    const { entries, header, expiresAt } = parseCookieHeader(input.cookie);
    validatePlatformCookie(input.platform, entries);
    const cookieExpiresAt = input.cookieExpiresAt !== undefined ? input.cookieExpiresAt : expiresAt;
    const egressIp = input.egressIp !== undefined ? normalizeEgressIp(input.egressIp) : undefined;
    const profileLabel = input.profileLabel !== undefined ? (input.profileLabel?.trim() || null) : undefined;

    if (input.platform === 'bilibili') {
      const profileUid = parseProfileInput('bilibili', input.profileUrl).uid;
      const { mid, uname } = await this.verify.verifyBilibiliCookie(header);
      if (profileUid && profileUid !== mid) {
        throw new ConflictException('填写的主页 UID 与 Cookie 登录 UID 不一致');
      }
      const id = await this.writer.save(workspaceId, userId, {
        mid,
        uname,
        cookieHeader: header,
        accessMethod: 'cookie',
        accountId: input.accountId,
        displayName: input.displayName,
        operator: input.operator,
        groupId: input.groupId,
        alias: input.alias,
        tags: input.tags,
        cookieExpiresAt,
        egressIp,
        profileLabel,
      });
      return { id, platform: 'bilibili' as const };
    }

    const explicitProfileUrl = parseProfileInput('xiaohongshu', input.profileUrl).profileUrl;
    const creatorUserId = entries['x-user-id-creator.xiaohongshu.com']?.trim();
    const detectedProfileUrl = explicitProfileUrl === undefined && creatorUserId && /^[0-9a-f]{24}$/i.test(creatorUserId)
      ? `https://www.xiaohongshu.com/user/profile/${creatorUserId}`
      : undefined;

    const identitySeed = entries['x-user-id-creator.xiaohongshu.com']
      || entries['customer-sso-sid']
      || entries.a1
      || entries.web_session
      || header;
    const identityHash = createHash('sha256').update(identitySeed).digest('hex').slice(0, 24);
    const externalId = `xhs-cookie:${identityHash}`;
    const now = new Date();

    const accountId = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Workspace" WHERE id = ${workspaceId} FOR UPDATE`;
      const validGroupId = input.groupId !== undefined
        ? await this.groups.assertWorkspaceGroup(tx, workspaceId, input.groupId)
        : undefined;
      const existing = input.accountId
        ? await tx.channelAccount.findFirst({ where: { id: input.accountId, workspaceId, platform: 'xiaohongshu' } })
        : await tx.channelAccount.findFirst({ where: { workspaceId, platform: 'xiaohongshu', externalId } });

      if (existing?.archivedAt) {
        throw new ConflictException('该小红书账号已归档，请在归档列表恢复后再更新 Cookie');
      }
      if (!existing && !input.displayName?.trim()) {
        throw new BadRequestException('首次导入小红书 Cookie 请填写账号显示名称');
      }

      const id = existing?.id ?? randomUUID();
      const { ciphertext, keyId } = encryptAccountSecret('cookie', workspaceId, id, header);
      const nextProfileUrl = explicitProfileUrl !== undefined
        ? explicitProfileUrl
        : !existing?.profileUrl
          ? detectedProfileUrl
          : undefined;
      const commonData = {
        channelKind: 'manual' as const,
        accessMethod: 'cookie' as const,
        authStatus: 'active' as const,
        authCheckedAt: now,
        authAuthorizedBy: userId,
        cookieCiphertext: ciphertext,
        cookieKeyId: keyId,
        cookieUpdatedAt: now,
        ...(cookieExpiresAt !== undefined && { cookieExpiresAt }),
        ...(egressIp !== undefined && { egressIp }),
        ...(profileLabel !== undefined && { profileLabel }),
        ...(nextProfileUrl !== undefined && { profileUrl: nextProfileUrl }),
        riskStatus: 'normal' as const,
        riskReason: null,
        riskDetectedAt: null,
        ...(validGroupId !== undefined && { groupId: validGroupId }),
        ...(input.operator !== undefined && { operator: input.operator.trim() || null }),
        ...(input.alias !== undefined && { alias: input.alias.trim() || null }),
        ...(input.tags !== undefined && { tags: cleanTags(input.tags) }),
      };

      if (existing) {
        await tx.channelAccount.update({ where: { id }, data: commonData });
        await tx.accountRiskEvent.updateMany({
          where: { workspaceId, accountId: id, resolvedAt: null },
          data: { resolvedAt: now, resolvedById: userId },
        });
      } else {
        const displayName = await this.writer.uniqueDisplayName(tx, workspaceId, 'xiaohongshu', input.displayName!.trim());
        await tx.channelAccount.create({
          data: {
            id,
            workspaceId,
            platform: 'xiaohongshu',
            displayName,
            externalId,
            ...commonData,
          },
        });
      }
      return id;
    });
    return { id: accountId, platform: 'xiaohongshu' as const };
  }

  async configureReadSession(workspaceId: string, accountId: string, input: z.infer<typeof readSessionSchema>) {
    const now = new Date();
    const parsedCookie = input.readCookie ? parseCookieHeader(input.readCookie) : null;
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Workspace" WHERE id = ${workspaceId} FOR UPDATE`;
      const account = await tx.channelAccount.findFirst({ where: { id: accountId, workspaceId } });
      if (!account || account.archivedAt) throw new NotFoundException('账号不存在或已归档');

      let nextReadAccountId = account.readAccountId;
      if (input.readAccountId !== undefined) {
        if (input.readAccountId === null) {
          nextReadAccountId = null;
        } else {
          if (input.readAccountId === accountId) {
            throw new BadRequestException('读取小号不能绑定账号本身，请选择同平台其他辅助采集号或直接配置独立读取 Cookie');
          }
          const readAcc = await tx.channelAccount.findFirst({
            where: { id: input.readAccountId, workspaceId, archivedAt: null },
            select: { id: true, platform: true },
          });
          if (!readAcc) throw new NotFoundException('指定的采集小号不存在或已归档');
          if (readAcc.platform !== account.platform) {
            throw new BadRequestException('读写分离账号必须属于同一平台');
          }
          nextReadAccountId = readAcc.id;
        }
      }

      let readCookieUpdate: Record<string, unknown> = {};
      if (input.readCookie === null) {
        readCookieUpdate = {
          readCookieCiphertext: null,
          readCookieKeyId: null,
          readCookieLabel: null,
          readCookieUpdatedAt: null,
        };
      } else if (parsedCookie) {
        validatePlatformCookie(account.platform, parsedCookie.entries);
        const { ciphertext, keyId } = encryptAccountSecret('read-cookie', workspaceId, accountId, parsedCookie.header);
        readCookieUpdate = {
          readCookieCiphertext: ciphertext,
          readCookieKeyId: keyId,
          readCookieLabel: input.readCookieLabel?.trim() || '独立只读会话',
          readCookieUpdatedAt: now,
        };
      } else if (input.readCookieLabel !== undefined) {
        readCookieUpdate = { readCookieLabel: input.readCookieLabel?.trim() || null };
      }

      return tx.channelAccount.update({
        where: { id: accountId },
        data: {
          ...(input.readAccountId !== undefined && { readAccountId: nextReadAccountId }),
          ...readCookieUpdate,
        },
        select: {
          id: true,
          readAccountId: true,
          readAccount: { select: { id: true, displayName: true, alias: true } },
          readCookieLabel: true,
          readCookieUpdatedAt: true,
        },
      });
    });
  }
}
