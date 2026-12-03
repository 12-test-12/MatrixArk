import { AdapterRegistry, ChannelNotConfiguredError, type ChannelAdapter, type PublishInput, type PublishReceipt } from '@matrixark/adapters';
import { BadGatewayException, BadRequestException, ConflictException, Inject, Injectable, Optional } from '@nestjs/common';
import { PUBLISH_MODES } from '@matrixark/shared';
import type { ChannelAccount, ChannelKind, Platform, Prisma } from '@prisma/client';
import { resolveAccountCapabilities } from '../../accounts/account-capabilities';
import { publicationTarget } from '../../accounts/account-identity';
import { extractBilibiliUid, isUnverifiedBilibiliAccount } from '../../accounts/publish-account';
import { LocalBrowserProfiles } from '../../accounts/local-browser-profiles';
import type { BrowserStatusResult, BrowserStatusTarget } from '../../accounts/bilibili-browser-status';
import { StorageService } from '../../content/storage.service';
import { browserDraft } from '../application/browser-draft';
import { PrismaService } from '../../prisma/prisma.service';
import { config } from '../../config';
import { type AutomaticClaim, bilibiliAuthorizationRequired, type PublishableVariant, publishVariant } from '../domain/task-policy';
import { databaseTime } from './task-locks';
import { PUBLISHING_PLATFORMS, type PublishingPlatform } from './publishing-platform';

@Injectable()
export class TaskPlatformService {
  private readonly platforms = new Map<Platform, PublishingPlatform>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly adapters: AdapterRegistry,
    @Inject(PUBLISHING_PLATFORMS) platforms: readonly PublishingPlatform[],
    @Optional() private readonly profiles?: LocalBrowserProfiles,
    @Optional() private readonly storage?: StorageService,
  ) {
    for (const platform of platforms) {
      if (this.platforms.has(platform.platform)) throw new Error(`发布平台重复注册：${platform.platform}`);
      this.platforms.set(platform.platform, platform);
    }
  }

  private platform(platform: Platform) {
    const implementation = this.platforms.get(platform);
    if (!implementation) throw new ChannelNotConfiguredError(`平台 ${platform} 暂无官方通道实现`);
    return implementation;
  }

  supportsContent(platform: Platform, channel: ChannelKind, variant: Pick<PublishableVariant, 'videoAssetId'>) {
    return this.adapters.has(platform, channel)
      && (!variant.videoAssetId || this.adapters.registration(platform, channel).contentPolicy.supportsVideo);
  }

  supportsMetrics(platform: Platform, channel: ChannelKind | null, variant: Pick<PublishableVariant, 'videoAssetId'>) {
    return Boolean(channel && this.supportsContent(platform, channel, variant)
      && this.adapters.registration(platform, channel).supportsMetrics);
  }

  dispatchScope(): Prisma.PublishTaskWhereInput {
    return {
      ...(!config.trialAvailable && { workspace: { trialOwnerId: null } }),
      OR: [
        { selectedMode: { in: ['manual_handoff', 'local_browser', 'browser_auto'] }, OR: [{ executionChannel: null }, { executionChannel: 'manual' }] },
        { account: { channelKind: 'manual' }, executionChannel: { in: ['manual'] } },
        { account: { channelKind: 'manual' }, executionChannel: null },
        ...[...this.platforms.values()].flatMap(platform => platform.dispatchScope()),
        ...(config.sandboxChannel || config.trialAvailable ? [{
          ...(!config.sandboxChannel && { workspace: { trialOwnerId: { not: null } } }),
          account: { channelKind: 'sandbox' as const },
          OR: [{ executionChannel: null }, { executionChannel: 'sandbox' as const }],
        }] : []),
      ],
    };
  }

  receiptScope(): Prisma.PublishTaskWhereInput {
    return {
      ...(!config.trialAvailable && { workspace: { trialOwnerId: null } }),
      account: { platform: { in: [...this.platforms.keys()] } },
      OR: [
        ...[...this.platforms.values()].flatMap(platform => platform.receiptScope()),
        ...(config.sandboxChannel || config.trialAvailable ? [{
          executionChannel: 'sandbox' as const,
          ...(!config.sandboxChannel && { workspace: { trialOwnerId: { not: null } } }),
        }] : []),
      ],
    };
  }

  metricsScope(now: Date): Prisma.PublishTaskWhereInput {
    return { OR: [...this.platforms.values()]
      .filter(platform => this.adapters.registration(platform.platform, 'official').supportsMetrics)
      .map(platform => platform.metricsScope(now)) };
  }

  validateRemoteId(platform: Platform, remoteId: string) {
    this.platform(platform).validateRemoteId(remoteId);
  }

  /** 浏览器辅助与浏览器自动投稿都要求已核验的 B 站人工账号。 */
  private browserAccount(account: ChannelAccount) {
    return account.platform === 'bilibili' && account.channelKind === 'manual' && Boolean(extractBilibiliUid(account.externalId));
  }

  channelFor(account: ChannelAccount, now: Date, trial: boolean, mode?: string | null): ChannelKind | undefined {
    const capabilities = resolveAccountCapabilities(account, now, trial);
    if (!mode) return capabilities.channel;
    if (mode === 'official_api') return capabilities.channel === 'official' ? 'official' : undefined;
    if (mode === 'sandbox') return capabilities.channel === 'sandbox' ? 'sandbox' : undefined;
    if (!['manual_handoff', 'local_browser', 'browser_auto'].includes(mode) || !capabilities.availableForHandoff || trial) return;
    if (mode !== 'manual_handoff' && !this.browserAccount(account)) return;
    return 'manual';
  }

  requireAvailableAccount(account: ChannelAccount, variant: PublishableVariant, now: Date, trial: boolean, mode?: string | null) {
    if (variant.approval?.source === 'policy' && !['manual_handoff', 'local_browser'].includes(mode ?? '')) {
      throw new ConflictException('策略放行的内容必须由人工最终发布，请选择人工交接或浏览器辅助');
    }
    if (mode === 'browser_auto' && ([...variant.title.trim()].length > (variant.videoAssetId ? 80 : 40)
      || (variant.videoAssetId && [...variant.body.trim()].length > 2000))) {
      throw new ConflictException('已审内容超过浏览器投稿页长度限制，请调整后重新审核，或选择人工发布');
    }
    if (isUnverifiedBilibiliAccount(account)) throw new ConflictException(bilibiliAuthorizationRequired);
    if (!account.externalId || !account.authCheckedAt) throw new ConflictException(`账号「${account.displayName}」尚未通过平台身份核验`);
    if (account.archivedAt) throw new ConflictException('账号已归档，请先恢复账号');
    if (account.rateLimitedUntil && account.rateLimitedUntil > now) throw new ConflictException('账号处于平台限流期，请等待限流结束');
    if (['local_browser', 'browser_auto'].includes(mode ?? '') && !this.browserAccount(account)) {
      throw new ConflictException('浏览器辅助需要已核验的 B 站 UID 账号；OAuth openid 暂不能关联浏览器');
    }
    if (mode === 'official_api') {
      if (account.channelKind !== 'official') throw new ConflictException('该账号尚未连接官方 OAuth 授权');
      if (!this.supportsContent(account.platform, 'official', variant)) throw new ConflictException('当前官方 Adapter 未实现视频投稿，请选择浏览器辅助或人工交接');
      if (account.authStatus !== 'active' || !account.authExpiresAt || account.authExpiresAt <= now) throw new ConflictException('官方授权已失效或停用，请重新授权');
      if (!account.authScope.includes('ATC_BASE') || !account.authScope.includes('ATC_DATA')) throw new ConflictException('官方授权缺少 ATC_BASE / ATC_DATA Scope');
    }
    if (mode === 'sandbox' && account.channelKind !== 'sandbox') throw new ConflictException('沙箱方式仅供沙箱账号模拟，不会真实投稿');
    const channel = this.channelFor(account, now, trial, mode);
    if (!channel) throw new ConflictException(`账号「${account.displayName}」当前不可排期，请检查授权和通道配置`);
    const { contentPolicy } = this.adapters.registration(account.platform, channel);
    if (!this.supportsContent(account.platform, channel, variant)) {
      throw new ConflictException('视频官方投稿未开通，请选择人工交接或沙箱账号');
    }
    if (channel === 'official' && !this.platform(account.platform).credentials(account)) {
      throw new ConflictException(this.platform(account.platform).errors.unreadableCredentials);
    }
    try {
      contentPolicy.validate(publishVariant(variant));
    } catch (error) {
      throw new BadRequestException((error as Error).message);
    }
    return channel;
  }

  async requireReady(tx: Prisma.TransactionClient, account: ChannelAccount, variant: PublishableVariant,
    now: Date, trial: boolean, mode?: string | null, taskId?: string) {
    const target = await publicationTarget(tx, account, variant.id);
    if (target.reason) throw new ConflictException(target.reason);
    if (target.slot && target.slot.taskId !== taskId) throw new ConflictException('同一可信身份与版本已有任务，请查看原任务，避免重复发布');
    const channel = this.requireAvailableAccount(account, variant, now, trial, mode);
    // 旧客户端继续由 Worker 检查应用；显式选择方式时在创建前完成预检。
    if (mode) await this.requireApplication(tx, account, channel);
    if (mode === 'local_browser' || mode === 'browser_auto') {
      if (!this.profiles) throw new ConflictException('本地浏览器未启用');
      // 预检只看“该账号有已核验 Profile”，不限制当前开着哪个账号的窗口；真正打开时才决定是否切换。
      await this.profiles.requireVerified(account.workspaceId, account.id, extractBilibiliUid(account.externalId)!,
        { allowBusy: true });
    }
    if (mode && await tx.publishTask.findFirst({ where: {
      accountId: account.id, ...(taskId && { id: { not: taskId } }),
      status: { in: ['dispatching', 'handed_off', 'unknown', 'submitted', 'under_review'] },
    }, select: { id: true } })) throw new ConflictException('该账号有未完成的发布任务，请先核对并回填原任务结果');
    return channel;
  }

  async publishOptions(tx: Prisma.TransactionClient, account: ChannelAccount, variant: PublishableVariant, now: Date, trial: boolean) {
    const target = await publicationTarget(tx, account, variant.id);
    if (target.reason) return { accountId: account.id, variantId: variant.id, recommended: null,
      modes: PUBLISH_MODES.map(mode => ({ mode, available: false, reason: target.reason })) };
    const existing = await tx.publishTask.findFirst({ where: target.slot?.taskId ? { id: target.slot.taskId, workspaceId: account.workspaceId }
      : { accountId: account.id, variantId: variant.id },
      select: { id: true, status: true, selectedMode: true, executionChannel: true } });
    const previousChannel = existing?.executionChannel;
    if (existing) return { accountId: account.id, variantId: variant.id, recommended: null, existingTaskId: existing.id,
      existingTaskStatus: existing.status,
      existingTaskMode: existing.selectedMode ?? (previousChannel === 'official' ? 'official_api' : previousChannel === 'sandbox' ? 'sandbox' : previousChannel === 'manual' ? 'manual_handoff' : null),
      modes: PUBLISH_MODES.map((mode) => ({ mode, available: false, reason: '该账号与版本已有任务，请查看原任务，避免重复发布' })) };
    const modes = await Promise.all(PUBLISH_MODES.map(async (mode) => {
      try {
        await this.requireReady(tx, account, variant, now, trial, mode);
        return { mode, available: true, reason: null };
      } catch (error) {
        if (!(error instanceof ConflictException || error instanceof BadRequestException)) throw error;
        return { mode, available: false, reason: error.message };
      }
    }));
    return { accountId: account.id, variantId: variant.id, recommended: modes.find((mode) => mode.available)?.mode ?? null, modes };
  }

  async requireApplication(tx: Prisma.TransactionClient, account: ChannelAccount, channel: ChannelKind) {
    if (channel !== 'official') return;
    const platform = this.platform(account.platform);
    if (!await platform.options(tx, account).catch(() => undefined)) throw new ConflictException(platform.errors.unavailableApplication);
  }

  async applicationReady(tx: Prisma.TransactionClient, account: ChannelAccount, channel: ChannelKind | undefined) {
    return channel !== 'official' || this.platform(account.platform).applicationReady(tx, account);
  }

  async createExecution({ task, variant, account, channel, trial }: AutomaticClaim, beforeSubmit: NonNullable<PublishInput['beforeSubmit']>) {
    if (task.requiresHumanPublish || variant.approval?.source === 'policy') {
      throw new ConflictException('此任务必须由人工最终发布，禁止自动投稿');
    }
    if (channel === 'manual' && task.selectedMode === 'browser_auto') {
      throw new ConflictException('浏览器自动投稿由本地浏览器执行，不经过通道适配器');
    }
    const platform = channel === 'official' ? this.platform(account.platform) : undefined;
    const options = await platform?.options(this.prisma, account).catch(() => undefined);
    const adapter = this.adapters.resolve(account.platform, channel, { ...options, trial, forceSandbox: trial });
    const input: PublishInput = {
      variant: publishVariant(variant),
      account: { ...account, credentials: platform?.credentials(account) },
      slot: { scheduledAt: task.scheduledAt.toISOString(), idempotencyKey: task.idempotencyKey },
      beforeSubmit,
    };
    return { adapter, input };
  }

  /**
   * 浏览器自动投稿：本机已登录的浏览器完成预填、点击发布并回传作品号。
   * 只在点击前失败时返回 failed；点击后出任何异常都按 unknown 交给人工核对，绝不自动重试。
   */
  reserveBrowser(workspaceId: string, accountId: string) {
    if (!this.profiles) throw new ConflictException('本机未启用浏览器辅助');
    return this.profiles.reservePublishing(workspaceId, accountId);
  }

  async publishViaBrowser(claim: AutomaticClaim, beforeSubmit: () => Promise<boolean>): Promise<PublishReceipt> {
    const { task, variant, account } = claim;
    if (!this.profiles || !this.storage) return { status: 'failed', message: '本机未启用浏览器辅助，无法自动投稿' };
    if (task.requiresHumanPublish || variant.approval?.source === 'policy') {
      return { status: 'failed', message: '策略放行的内容必须由人工最终发布，禁止自动投稿' };
    }
    const uid = extractBilibiliUid(account.externalId);
    if (!this.browserAccount(account) || !uid) {
      return { status: 'failed', message: '浏览器自动投稿需要已核验的 B 站 UID 账号' };
    }
    let ownedSessionId: string | undefined;
    let publishing = false;
    let keepBrowser = false;
    try {
      const draft = await browserDraft(this.prisma, this.storage, account.workspaceId, variant.id, task.id);
      const session = await this.profiles.requireVerified(account.workspaceId, account.id, uid);
      if (session.opened) return { status: 'failed', message: '账号浏览器正在人工使用，请关闭窗口后重新排期' };
      await this.profiles.open(account.workspaceId, account.id, uid, session.id,
        claim.browserReservation ? { reservationToken: claim.browserReservation.token } : undefined);
      ownedSessionId = session.id;
      const checked = await this.profiles.check(account.workspaceId, session.id, async (identity, current) => {
        if (identity.uid !== uid || current.accountId !== account.id) throw new ConflictException('本地浏览器账号与任务账号不一致');
        return account.id;
      });
      if (checked.status !== 'verified') return { status: 'failed', message: '本地浏览器登录已失效，请重新核验 UID' };
      // Claim 保留领取前的任务快照，数据库中的 attempts 已在领取时加一。
      const verification = task.attempts > 0 ? await this.prisma.taskEvent.findFirst({
        where: { workspaceId: task.workspaceId, taskId: task.id, kind: 'verified', toStatus: 'verified' }, orderBy: { id: 'desc' },
      }) : null;
      const details = verification?.details as { outcome?: string; attempt?: number; draftConfirmed?: boolean } | undefined;
      const retry = details?.outcome === 'not_received' && details.attempt === task.attempts
        ? { retryOfAttempt: details.attempt, draftConfirmed: details.draftConfirmed === true } : {};
      publishing = true;
      const result = await this.profiles.publishDraft(account.workspaceId, session.id, draft, { beforeSubmit, attempt: task.attempts + 1, ...retry });
      keepBrowser = result.manualRequired === true;
      return { ...result, raw: { browserAuto: true, ...(result.verification && { verification: result.verification }) } };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return publishing
        ? { status: 'unknown', message: `浏览器自动投稿中断（${message}），请到创作中心核对是否已生成稿件` }
        : { status: 'failed', message: `浏览器自动投稿未开始：${message}` };
    } finally {
      if (ownedSessionId && !keepBrowser) await this.profiles.close(account.workspaceId, ownedSessionId).catch(() => undefined);
      await claim.browserReservation?.release();
    }
  }

  async preflight(adapter: ChannelAdapter, input: PublishInput, claim: AutomaticClaim) {
    const { contentPolicy } = this.adapters.registration(claim.account.platform, adapter.kind);
    if (contentPolicy.requiresImageFiles) {
      const platform = this.platform(claim.account.platform);
      if (!platform.prepareImages) throw new ChannelNotConfiguredError('平台未配置投稿图片准备能力');
      input.variant.images = await platform.prepareImages(claim.variant);
    }
    contentPolicy.validate(input.variant);
    await adapter.preflight(input);
  }

  async fetchMetrics(account: ChannelAccount, remoteId: string) {
    const platform = this.platform(account.platform);
    const credentials = platform.credentials(account);
    if (!credentials || !resolveAccountCapabilities(account, await databaseTime(this.prisma)).availableForMetrics) {
      throw new ConflictException(platform.errors.unavailableAuthorization);
    }
    const options = await platform.options(this.prisma, account);
    if (!options) throw new ConflictException(platform.errors.missingApplication);
    const adapter = this.adapters.resolve(account.platform, 'official', options);
    if (!adapter.fetchMetrics) throw new ConflictException('此作品暂不支持同步平台数据，可以手动录入');
    const metrics = await adapter.fetchMetrics(remoteId, { credentials });
    if (!metrics) throw new BadGatewayException(platform.errors.missingMetrics);
    return metrics;
  }

  async fetchBrowserStatuses(account: ChannelAccount, targets: BrowserStatusTarget[]): Promise<BrowserStatusResult[]> {
    const error = (message: string) => targets.map(({ taskId }) => ({ taskId, error: message }));
    if (!this.profiles?.enabled) return error('本机未启用浏览器，暂不能自动核对发布状态');
    const uid = extractBilibiliUid(account.externalId);
    if (!this.browserAccount(account) || !uid || account.archivedAt || !account.authCheckedAt) {
      return error('发布账号不可用或身份未核验，请人工核对');
    }
    const now = await databaseTime(this.prisma);
    const publishing = await this.prisma.publishTask.findFirst({ where: {
      selectedMode: 'browser_auto',
      OR: [{ status: 'dispatching' }, { status: 'scheduled', scheduledAt: { lte: now },
        account: { tasks: { none: { status: { in: ['dispatching', 'handed_off', 'unknown', 'submitted', 'under_review'] } } } } }],
    }, select: { id: true } });
    if (publishing) return error('到期投稿优先执行，状态核对已延后');
    try {
      return await this.profiles.readPublicationStatuses(account.workspaceId, account.id, uid, targets);
    } catch {
      return error('状态核对暂不可用：浏览器被占用、登录失效或平台查询异常，请检查后重试');
    }
  }

  async fetchStatus(account: ChannelAccount, executionChannel: ChannelKind, trial: boolean, receipt: PublishReceipt, now: Date) {
    if (resolveAccountCapabilities(account, now, trial).channel !== executionChannel) return;
    const platform = executionChannel === 'official' ? this.platform(account.platform) : undefined;
    const credentials = platform?.credentials(account);
    if (platform && !credentials) return;
    const options = await platform?.options(this.prisma, account).catch(() => undefined);
    if (platform && !options) return;
    const adapter = this.adapters.resolve(account.platform, executionChannel, { ...options, trial });
    return adapter.fetchStatus(receipt, { ...account, credentials });
  }
}
