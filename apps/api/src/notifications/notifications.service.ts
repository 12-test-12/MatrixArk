import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { BadRequestException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { type AccountAccessMethod, type ChannelKind, type NotificationDelivery, type NotificationKind,
  type NotificationSetting, type Platform, type Prisma, type PublishTask } from '@prisma/client';
import { config } from '../config';
import { PrismaService } from '../prisma/prisma.service';
import { isUnverifiedBilibiliAccount } from '../accounts/publish-account';
import { decryptFeishu, encryptFeishu, sendFeishu, type DeliveryResult } from './feishu';

const minute = 60_000;
const overdueAfter = 4 * 60 * minute;
const trialOverdueAfter = 2 * minute;
const deliveryWindow = 30 * minute;
const retries = [1, 5, 15];

function dedupeKey(kind: NotificationKind, handedOffAt: Date) {
  return `${kind === 'handoff_ready' ? 'handoff' : 'overdue'}:${handedOffAt.toISOString()}`;
}

function withinWindow(delivery: NotificationDelivery, now: Date) {
  return now.getTime() < delivery.scheduledAt.getTime() + deliveryWindow;
}

async function lockTask(tx: Prisma.TransactionClient, workspaceId: string, taskId: string) {
  await tx.$queryRaw`SELECT id FROM "PublishTask" WHERE id = ${taskId} AND "workspaceId" = ${workspaceId} FOR UPDATE`;
}

async function databaseTime(tx: Prisma.TransactionClient) {
  const [row] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
  return row!.now;
}

function presentSetting(setting: NotificationSetting | null) {
  return {
    enabled: setting?.enabled ?? false,
    riskAlertEnabled: setting?.riskAlertEnabled ?? true,
    webhookConfigured: Boolean(setting?.webhookCiphertext),
    signatureConfigured: Boolean(setting?.signSecretCiphertext),
  };
}

@Injectable()
export class NotificationsService {
  constructor(private readonly prisma: PrismaService) {}

  async setting(workspaceId: string) {
    return presentSetting(await this.prisma.notificationSetting.findUnique({ where: { workspaceId } }));
  }

  async updateSetting(
    workspaceId: string,
    userId: string,
    input: { enabled: boolean; riskAlertEnabled?: boolean; webhook?: string; signSecret?: string | null },
  ) {
    return this.prisma.$transaction(async (tx) => {
      const [workspace] = await tx.$queryRaw<{ trialOwnerId: string | null }[]>`
        SELECT "trialOwnerId" FROM "Workspace" WHERE id = ${workspaceId} FOR UPDATE`;
      if (workspace?.trialOwnerId) throw new BadRequestException('试用工作室使用模拟提醒，请在正式工作室配置群机器人');
      const where = { workspaceId };
      const previous = await tx.notificationSetting.findUnique({ where });
      const webhook = input.webhook ? this.encryptSetting(workspaceId, 'webhook', input.webhook) : undefined;
      if (input.enabled && !webhook && !previous?.webhookCiphertext) throw new BadRequestException('请填写飞书机器人地址');
      const signSecret = input.signSecret ? this.encryptSetting(workspaceId, 'signSecret', input.signSecret) : undefined;
      const credentials = {
        ...(webhook && { webhookCiphertext: webhook.ciphertext, webhookKeyId: webhook.keyId }),
        ...(input.signSecret !== undefined && {
          signSecretCiphertext: signSecret?.ciphertext ?? null, signSecretKeyId: signSecret?.keyId ?? null,
        }),
      };
      const data = {
        enabled: input.enabled,
        ...(input.riskAlertEnabled !== undefined && { riskAlertEnabled: input.riskAlertEnabled }),
        updatedById: userId,
        ...credentials,
      };
      const saved = previous ? await tx.notificationSetting.update({ where, data })
        : await tx.notificationSetting.create({ data: { workspaceId, ...data } });
      return presentSetting(saved);
    });
  }

  private encryptSetting(...args: Parameters<typeof encryptFeishu>) {
    try {
      return encryptFeishu(...args);
    } catch {
      throw new ServiceUnavailableException('暂时无法安全保存机器人配置，请联系工作台管理员');
    }
  }

  async testDelivery(workspaceId: string) {
    const workspace = await this.prisma.workspace.findUnique({
      where: { id: workspaceId }, select: { name: true, notificationSetting: true, trialOwnerId: true },
    });
    if (workspace?.trialOwnerId) throw new BadRequestException('试用提醒请在发布任务详情中查看');
    if (!workspace?.notificationSetting?.webhookCiphertext) throw new BadRequestException('请先保存群机器人地址');
    const name = workspace.name.replaceAll('<', '＜').replaceAll('>', '＞');
    const result = await this.send(workspace.notificationSetting, `MatrixArk 测试提醒\n「${name}」的飞书群机器人可以接收消息。`);
    if (result.status !== 'sent') throw new BadRequestException(result.reason);
    return { sent: true };
  }

  async sendAccountRiskAlert(
    workspaceId: string,
    payload: {
      level: 'warning' | 'risk' | 'normal';
      accountName: string;
      platform: 'bilibili' | 'xiaohongshu';
      groupName?: string | null;
      operator?: string | null;
      message: string;
    },
  ): Promise<{ status: 'sent' | 'failed' | 'skipped'; error?: string }> {
    const workspace = await this.prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { name: true, trialOwnerId: true, notificationSetting: true },
    });
    if (!workspace) return { status: 'skipped', error: '工作室不存在' };
    if (workspace.trialOwnerId) {
      return config.trialAvailable
        ? { status: 'sent' }
        : { status: 'skipped', error: '当前环境未开放试用工作室' };
    }
    const setting = workspace.notificationSetting;
    if (!setting?.enabled || !setting.riskAlertEnabled || !setting.webhookCiphertext) {
      return { status: 'skipped', error: setting?.enabled && !setting.riskAlertEnabled ? '账号风险飞书告警已关闭' : '工作室飞书提醒未开启' };
    }
    const levelLabel = payload.level === 'risk' ? '风险告警' : payload.level === 'warning' ? '预警提醒' : '风险已解除';
    const platformText = payload.platform === 'xiaohongshu' ? '小红书' : 'B 站';
    const lines = [
      `MatrixArk · 账号${levelLabel}`,
      `工作室：${workspace.name}`,
      `账号：${platformText} · ${payload.accountName}${payload.groupName ? `（矩阵组：${payload.groupName}）` : ''}`,
      ...(payload.operator ? [`负责人：${payload.operator}`] : []),
      `说明：${payload.message}`,
      '请在工作台打开「发布账号」核对并处理。',
      ...(config.publicBaseUrl ? [config.publicBaseUrl] : []),
    ];
    const text = lines.join('\n').replaceAll('<', '＜').replaceAll('>', '＞');
    const outcome = await this.send(setting, text);
    if (outcome.status === 'sent') return { status: 'sent' };
    return { status: 'failed', error: outcome.reason };
  }

  async enqueueHandoff(tx: Prisma.TransactionClient, workspaceId: string, taskId: string, at: Date, trial = false) {
    const kinds = ['handoff_ready', 'overdue_reminder'] as const;
    await tx.notificationDelivery.createMany({
      data: kinds.map((kind) => {
        const scheduledAt = kind === 'handoff_ready' ? at : new Date(at.getTime() + (trial ? trialOverdueAfter : overdueAfter));
        return { workspaceId, taskId, kind, dedupeKey: dedupeKey(kind, at), scheduledAt, nextAttemptAt: scheduledAt };
      }),
      skipDuplicates: true,
    });
  }

  async enqueueAssignment(tx: Prisma.TransactionClient,
    tasks: Pick<PublishTask, 'id' | 'workspaceId' | 'assignmentVersion' | 'assignmentStatus'>[], at: Date) {
    await tx.notificationDelivery.createMany({ data: tasks.flatMap((item) => {
      const rounds = item.assignmentStatus === 'accepted' ? ['now'] : ['now', 'reminder'];
      return rounds.map((round) => {
        const scheduledAt = round === 'now' ? at : new Date(at.getTime() + 30 * minute);
        return { workspaceId: item.workspaceId, taskId: item.id, kind: 'assignment_changed' as const,
          dedupeKey: `assignment:${item.assignmentVersion}:${round}`, scheduledAt, nextAttemptAt: scheduledAt };
      });
    }), skipDuplicates: true });
  }

  /** 与结果在同一事务入队；每次尝试以回执时间防重。 */
  async enqueuePublishResult(tx: Prisma.TransactionClient, workspaceId: string, taskId: string, at: Date,
    status: string) {
    const kind = status === 'failed' ? 'publish_failed' : status === 'unknown' ? 'publish_unknown'
      : status === 'submitted' || status === 'under_review' || status === 'published' ? 'publish_succeeded' : null;
    if (!kind) return;
    await tx.notificationDelivery.createMany({
      data: [{ workspaceId, taskId, kind, dedupeKey: `publish:${kind}:${at.toISOString()}`, scheduledAt: at, nextAttemptAt: at }],
      skipDuplicates: true,
    });
  }

  async deliverDue(signal?: AbortSignal) {
    const now = await databaseTime(this.prisma);
    const due = await this.prisma.notificationDelivery.findMany({
      where: { OR: [
        { status: 'pending', nextAttemptAt: { lte: now } },
        { status: 'sending', leaseExpiresAt: { lte: now } },
      ] },
      orderBy: [{ scheduledAt: 'asc' }, { id: 'asc' }],
      take: 30,
      select: { id: true, workspaceId: true, taskId: true },
    });
    for (const candidate of due) {
      if (signal?.aborted) return;
      const claimed = await this.claim(candidate);
      if (!claimed) continue;
      const { delivery, setting, text } = claimed;
      const current = await this.prisma.notificationDelivery.findUnique({
        where: { id: delivery.id },
        include: { task: { select: { status: true, handedOffAt: true, executionChannel: true, assignmentVersion: true, assignmentStatus: true,
          result: { select: { recordedAt: true } },
          account: { select: { platform: true, channelKind: true, accessMethod: true, externalId: true } } } },
          workspace: { select: { notificationSetting: true } } },
      });
      const clock = await databaseTime(this.prisma);
      if (!current || current.status !== 'sending' || current.leaseId !== delivery.leaseId
        || !current.leaseExpiresAt || current.leaseExpiresAt <= clock) continue;
      const configured = current.workspace.notificationSetting;
      const eligible = this.isStillWaiting(delivery, current.task) && withinWindow(delivery, clock)
        && configured?.enabled && configured.updatedAt.getTime() === setting.updatedAt.getTime();
      if (!eligible) {
        await this.finish(delivery, { status: 'skipped', reason: '任务、投递窗口或飞书配置已变更' });
        continue;
      }
      const result = await this.send(setting, text);
      await this.finish(delivery, result);
      // A single Worker stays under Feishu's per-minute limit while draining a batch.
      await delay(650, undefined, { signal }).catch((error: unknown) => {
        if (!signal?.aborted) throw error;
      });
    }
  }

  private isStillWaiting(delivery: NotificationDelivery, task: {
    status: string; handedOffAt: Date | null; executionChannel: string | null;
    assignmentVersion: number; assignmentStatus: string;
    result?: { recordedAt: Date } | null;
    account: { platform: Platform; channelKind: ChannelKind; accessMethod: AccountAccessMethod; externalId: string | null };
  }) {
    if (delivery.kind === 'assignment_changed') {
      return !['published', 'canceled'].includes(task.status)
        && (delivery.dedupeKey === `assignment:${task.assignmentVersion}:now`
          || (task.assignmentStatus !== 'accepted' && delivery.dedupeKey === `assignment:${task.assignmentVersion}:reminder`));
    }
    if (delivery.kind === 'publish_succeeded' || delivery.kind === 'publish_failed' || delivery.kind === 'publish_unknown') {
      const eligible = delivery.kind === 'publish_succeeded' ? ['submitted', 'under_review', 'published'].includes(task.status)
        : task.status === (delivery.kind === 'publish_failed' ? 'failed' : 'unknown');
      return eligible && Boolean(task.result
        && delivery.dedupeKey === `publish:${delivery.kind}:${task.result.recordedAt.toISOString()}`);
    }
    // 人工交接提醒覆盖小红书和已核验的 B 站账号；历史仅 UID 的 B 站账号连交接包都被拦截，不再提醒。
    // 官方投稿熔断后保留原执行通道供审计，已交接任务同样需要提醒运营回填。
    return task.status === 'handed_off' && (task.executionChannel === 'manual' || task.executionChannel === 'official') && task.handedOffAt
      && !isUnverifiedBilibiliAccount(task.account)
      && delivery.dedupeKey === dedupeKey(delivery.kind, task.handedOffAt);
  }

  private async claim(candidate: Pick<NotificationDelivery, 'id' | 'workspaceId' | 'taskId'>) {
    return this.prisma.$transaction(async (tx) => {
      await lockTask(tx, candidate.workspaceId, candidate.taskId);
      const delivery = await tx.notificationDelivery.findUnique({
        where: { id: candidate.id },
        include: { task: { include: {
          variant: { select: { title: true } },
          result: { select: { recordedAt: true, remoteUrl: true, remoteId: true, note: true } },
          account: { select: { displayName: true, operator: true, platform: true, channelKind: true, accessMethod: true, externalId: true } },
          createdBy: { select: { name: true, email: true } },
          assignee: { select: { name: true } }, proposedAssignee: { select: { name: true } },
        } }, workspace: { select: { notificationSetting: true, name: true, trialOwnerId: true } } },
      });
      if (!delivery) return;
      const now = await databaseTime(tx);
      if (delivery.status === 'sending' && delivery.leaseExpiresAt && delivery.leaseExpiresAt <= now) {
        await this.record(tx, delivery, { status: 'failed', reason: '飞书投递结果未知' }, now);
        return;
      }
      if (delivery.status !== 'pending' || !delivery.nextAttemptAt || delivery.nextAttemptAt > now) return;
      const setting = delivery.workspace.notificationSetting;
      if (!withinWindow(delivery, now) || !this.isStillWaiting(delivery, delivery.task)) {
        const reason = !withinWindow(delivery, now) ? '提醒已过期' : '任务已处理或交接轮次已变更';
        await this.record(tx, delivery, { status: 'skipped', reason }, now);
        return;
      }
      if (delivery.workspace.trialOwnerId) {
        if (config.trialAvailable) await this.record(tx, delivery, { status: 'sent' }, now, true);
        else await this.record(tx, delivery, { status: 'skipped', reason: '当前环境未开放试用工作室' }, now);
        return;
      }
      if (!setting?.enabled) {
        await this.record(tx, delivery, { status: 'skipped', reason: '工作室飞书提醒已关闭' }, now);
        return;
      }
      const claimed = await tx.notificationDelivery.update({
        where: { id: delivery.id },
        data: { status: 'sending', attempts: { increment: 1 }, nextAttemptAt: null,
          leaseId: randomUUID(), leaseExpiresAt: new Date(now.getTime() + 20_000) },
      });
      const { variant, account, createdBy } = delivery.task;
      const waiting = delivery.task.assignmentStatus === 'pending' ? '等待指定成员接单'
        : delivery.task.assignmentStatus === 'transfer_requested' ? '待改派，请负责人协调；原执行人继续负责'
          : delivery.task.assignee ? '已接单，等待处理' : '未分配，有执行权限的成员可认领';
      const headline = delivery.kind === 'assignment_changed'
        ? delivery.dedupeKey.endsWith(':reminder') ? '任务分工超过 30 分钟仍待处理' : '任务分工更新'
        : delivery.kind === 'handoff_ready' ? '发布任务待交接处理'
          : delivery.kind === 'publish_succeeded' ? '浏览器自动投稿已提交（待平台审核）'
            : delivery.kind === 'publish_failed' ? '浏览器自动投稿失败'
              : delivery.kind === 'publish_unknown' ? '浏览器投稿结果待核实（请勿重复投稿）'
                : '发布任务交接后 4 小时仍未回填';
      const platformText = account.platform === 'xiaohongshu' ? '小红书' : 'B 站';
      const publishResult = ['publish_succeeded', 'publish_failed', 'publish_unknown'].includes(delivery.kind);
      const text = [`MatrixArk · ${headline}`, `${delivery.workspace.name} · ${platformText} · ${account.displayName}`,
        variant.title,
        `任务创建人：${createdBy.name}（账号：${createdBy.email}）`,
        `发布账号负责人：${account.operator?.trim() || '未填写'}`,
        ...(delivery.kind === 'assignment_changed' ? [
          `当前执行人：${delivery.task.assignee?.name || '未落实'}`,
          ...(delivery.task.proposedAssignee ? [`待接单人：${delivery.task.proposedAssignee.name}`] : []),
          `承接状态：${waiting}`,
          ...(delivery.task.assignmentNote ? [`分工说明：${delivery.task.assignmentNote}`] : []),
          delivery.task.assignee && delivery.task.proposedAssignee ? '新执行人接单前，原执行人继续负责。' : '任务创建人负责跟进承接，工作室负责人或编辑可以重新指派。',
          '请在工作台打开「发布任务」，在「我的任务」接单或说明无法承接原因；未分配任务可在「未分配」认领。',
        ] : publishResult
          ? [
            ...(delivery.task.result?.remoteId ? [`作品号：${delivery.task.result.remoteId}`] : []),
            ...(delivery.task.result?.remoteUrl ? [`作品链接：${delivery.task.result.remoteUrl}`] : []),
            ...(delivery.task.result?.note ? [`说明：${delivery.task.result.note}`] : []),
            delivery.kind === 'publish_failed'
              ? '本次投稿未提交到平台，请在工作台打开「发布任务」查看失败原因，处理后可重新安排或改用人工交接。'
              : delivery.kind === 'publish_unknown'
                ? '请在工作台打开「发布任务」并对照创作中心核对投稿记录；结果未确认时不要重新投稿。'
                : '请在工作台打开「发布任务」核对平台审核结果；结果未确认时不要重新投稿。',
          ]
          : ['请在工作台打开「发布任务 → 待回填」查看并处理。']),
        ...(config.publicBaseUrl ? [config.publicBaseUrl] : [])].join('\n').replaceAll('<', '＜').replaceAll('>', '＞');
      return { delivery: claimed, setting, text };
    });
  }

  private async send(setting: NotificationSetting, text: string): Promise<DeliveryResult> {
    try {
      const { workspaceId, webhookCiphertext, webhookKeyId, signSecretCiphertext, signSecretKeyId } = setting;
      if (!webhookCiphertext) return { status: 'failed', reason: '飞书机器人地址未配置' };
      const webhook = decryptFeishu(workspaceId, 'webhook', webhookCiphertext, webhookKeyId);
      const secret = signSecretCiphertext ? decryptFeishu(workspaceId, 'signSecret', signSecretCiphertext, signSecretKeyId) : undefined;
      return sendFeishu(webhook, secret, text);
    } catch {
      return { status: 'failed', reason: '无法读取飞书配置，请重新保存机器人设置' };
    }
  }

  private async finish(delivery: NotificationDelivery, outcome: DeliveryResult) {
    await this.prisma.$transaction(async (tx) => {
      await lockTask(tx, delivery.workspaceId, delivery.taskId);
      const current = await tx.notificationDelivery.findUnique({ where: { id: delivery.id } });
      const now = await databaseTime(tx);
      if (current?.status !== 'sending' || current.leaseId !== delivery.leaseId
        || !current.leaseExpiresAt || current.leaseExpiresAt <= now) return;
      await this.record(tx, current, outcome, now);
    });
  }

  private async record(tx: Prisma.TransactionClient, delivery: NotificationDelivery, outcome: DeliveryResult, now: Date, simulated = false) {
    const wait = retries[delivery.attempts - 1];
    const retryAt = outcome.status === 'retry' && wait !== undefined ? new Date(now.getTime() + wait * minute) : null;
    const nextAttemptAt = retryAt && withinWindow(delivery, retryAt) ? retryAt : null;
    const status = outcome.status === 'retry' ? nextAttemptAt ? 'pending' : 'failed' : outcome.status;
    const reason = outcome.status === 'sent' ? null : outcome.reason;
    await tx.notificationDelivery.update({
      where: { id: delivery.id }, data: {
        status, nextAttemptAt, leaseId: null, leaseExpiresAt: null, lastError: reason, sentAt: status === 'sent' ? now : null,
      },
    });
    if (status !== 'pending') {
      // 每种提醒的正式与模拟说明各自写全，避免靠拼接前缀掩盖类型或时长。
      const sentText = {
        assignment_changed: ['已模拟任务分工提醒', '任务分工提醒已送达'],
        handoff_ready: ['已模拟交接提醒', '交接提醒已送达'],
        overdue_reminder: ['已模拟 2 分钟未回填提醒', '4 小时未回填提醒已送达'],
        publish_succeeded: ['已模拟自动投稿成功提醒', '自动投稿成功提醒已送达'],
        publish_failed: ['已模拟自动投稿失败提醒', '自动投稿失败提醒已送达'],
        publish_unknown: ['已模拟投稿结果待核实提醒', '投稿结果待核实提醒已送达'],
      }[delivery.kind][simulated ? 0 : 1];
      const eventReason = status === 'sent' ? sentText : reason;
      await tx.taskEvent.create({
        data: { workspaceId: delivery.workspaceId, taskId: delivery.taskId, kind: 'reminder', reason: eventReason,
          details: { deliveryId: delivery.id, kind: delivery.kind, status, ...(simulated && { simulated: true }) } },
      });
    }
  }
}
