import { type PublishReceipt } from '@matrixark/adapters';
import { assertTransition } from '@matrixark/shared';
import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma, type PublishTask, type Role } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { config } from '../../config';
import { NotificationsService } from '../../notifications/notifications.service';
import { PrismaService } from '../../prisma/prisma.service';
import { runBounded } from '../../worker/concurrency';
import { requireTaskExecutor } from '../domain/task-assignment';
import { receiptDetails } from '../domain/task-policy';
import { transitionTask } from '../domain/task-transition';
import { databaseTime, lockRow } from '../infrastructure/task-locks';
import { TaskPlatformService } from '../infrastructure/task-platform.service';

const browserReceiptScope: Prisma.PublishTaskWhereInput = {
  selectedMode: 'browser_auto', executionChannel: 'manual', status: { in: ['submitted', 'under_review'] },
  result: { remoteId: { not: null } }, account: { archivedAt: null }, workspace: { trialOwnerId: null },
};
const browserReceiptInclude = {
  account: true, result: true, variant: { select: { videoAssetId: true } },
  events: { where: { kind: 'result', toStatus: { in: ['submitted', 'under_review'] } },
    orderBy: { id: 'asc' }, take: 1, select: { createdAt: true } },
} satisfies Prisma.PublishTaskInclude;
type BrowserReceiptTask = Prisma.PublishTaskGetPayload<{ include: typeof browserReceiptInclude }>;
const receiptCheckFailure = '浏览器状态查询失败，请稍后重试或人工核对';
const receiptCheckExpired = '已超过自动查询的 24 小时期限，请人工核对';
const receiptCheckQueued = '已请求手动查询';

function browserReceiptDue(now: Date): Prisma.PublishTaskWhereInput {
  return { AND: [
    { OR: [{ receiptCheckLeaseId: null }, { receiptCheckLeaseExpiresAt: { lte: now } }] },
    { OR: [
      { receiptNextCheckAt: { lte: now } },
      { receiptCheckedAt: null, receiptNextCheckAt: null, result: { recordedAt: { lte: new Date(now.getTime() - 120_000) } } },
    ] },
  ] };
}

function receiptStartedAt(task: BrowserReceiptTask) {
  // 审计中的首次受理时间不随回执更新；历史缺失时保守回退至领取或创建时间。
  return task.events[0]?.createdAt ?? task.claimedAt ?? task.createdAt;
}

@Injectable()
export class TaskReceiptService {
  private readonly logger = new Logger(TaskReceiptService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly platforms: TaskPlatformService,
    private readonly notifications: NotificationsService,
  ) { }

  async pollAutomaticResults() {
    const results = await Promise.allSettled([this.pollAdapterResults(), this.pollBrowserResults()]);
    const failure = results.find((result) => result.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
    return results.reduce((count, result) => count + (result.status === 'fulfilled' ? result.value : 0), 0);
  }

  private async pollAdapterResults() {
    const now = await databaseTime(this.prisma);
    const pending = await this.prisma.publishTask.findMany({
      where: {
        status: { in: ['submitted', 'under_review'] },
        updatedAt: { lte: new Date(now.getTime() - 10_000) },
        result: { remoteId: { not: null } },
        ...this.platforms.receiptScope(),
      },
      orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
      include: { account: true, result: true, workspace: { select: { trialOwnerId: true } } },
      take: 10,
    });
    let updated = 0;
    await runBounded(pending, config.worker.receiptConcurrency, async (task) => {
      // Advance the polling timestamp once across Worker replicas before the read-only network request.
      const { count } = await this.prisma.publishTask.updateMany({
        where: { id: task.id, status: task.status, updatedAt: task.updatedAt },
        data: { updatedAt: now },
      });
      if (!count || !task.result?.remoteId || !task.executionChannel) return;
      const receipt = await this.platforms.fetchStatus(task.account, task.executionChannel, Boolean(task.workspace.trialOwnerId),
        { status: task.result.state, remoteId: task.result.remoteId }, now);
      if (!receipt) return;
      if (receipt.status === task.status) return;
      await this.prisma.$transaction(async (tx) => {
        if (!(await lockRow(tx, 'task', task.workspaceId, task.id))) return;
        const current = await tx.publishTask.findUniqueOrThrow({ where: { id: task.id }, include: { result: true } });
        if (current.status !== task.status || current.result?.remoteId !== task.result!.remoteId) return;
        await this.storeAutomaticResult(tx, current, receipt, await databaseTime(tx));
        updated++;
      });
    });
    return updated;
  }

  private async pollBrowserResults() {
    const now = await databaseTime(this.prisma);
    const pending = await this.prisma.publishTask.findMany({
      where: { ...browserReceiptScope, ...browserReceiptDue(now) }, include: browserReceiptInclude,
      orderBy: [{ receiptNextCheckAt: { sort: 'asc', nulls: 'first' } }, { id: 'asc' }], take: 10,
    });
    const groups = new Map<string, BrowserReceiptTask[]>();
    for (const task of pending) {
      const group = groups.get(task.accountId) ?? [];
      group.push(task);
      groups.set(task.accountId, group);
    }
    let updated = 0;
    for (const group of groups.values()) {
      const claimed: { task: BrowserReceiptTask; token: string }[] = [];
      for (const task of group) {
        try {
          const claimedAt = await databaseTime(this.prisma);
          const token = randomUUID();
          const { count } = await this.prisma.publishTask.updateMany({
            where: { ...browserReceiptScope, ...browserReceiptDue(claimedAt), id: task.id, status: task.status,
              receiptCheckedAt: task.receiptCheckedAt, receiptNextCheckAt: task.receiptNextCheckAt,
              receiptCheckError: task.receiptCheckError,
              result: { remoteId: task.result!.remoteId, recordedAt: task.result!.recordedAt } },
            data: { receiptCheckLeaseId: token, receiptCheckLeaseExpiresAt: new Date(claimedAt.getTime() + 120_000) },
          });
          if (!count) continue;
          if (claimedAt.getTime() - receiptStartedAt(task).getTime() >= 86_400_000
            && task.receiptCheckError !== receiptCheckQueued) {
            await this.finishBrowserCheck(task, token, undefined, receiptCheckExpired);
          } else claimed.push({ task, token });
        } catch {
          this.logger.warn('浏览器回执任务占用失败，下轮重试');
        }
      }
      if (!claimed.length) continue;
      let results: Awaited<ReturnType<TaskPlatformService['fetchBrowserStatuses']>> = [];
      try {
        results = await this.platforms.fetchBrowserStatuses(group[0]!.account, claimed.map(({ task }) => ({
          taskId: task.id, remoteId: task.result!.remoteId!, kind: task.variant.videoAssetId ? 'video' : 'article',
        })));
      } catch {
        // 平台异常不得改变任务或回执，也不能阻塞其他账号。
      }
      for (const { task, token } of claimed) {
        try {
          const result = results.find((result) => result.taskId === task.id);
          updated += await this.finishBrowserCheck(task, token, result?.error ? undefined : result?.receipt,
            result?.error || !result?.receipt ? receiptCheckFailure : undefined);
        } catch {
          this.logger.warn('浏览器回执保存失败，下轮重试');
        }
      }
    }
    return updated;
  }

  private async finishBrowserCheck(task: BrowserReceiptTask, token: string, receipt?: PublishReceipt, error?: string) {
    return this.prisma.$transaction(async (tx) => {
      if (!(await lockRow(tx, 'task', task.workspaceId, task.id))) return 0;
      const now = await databaseTime(tx);
      const expired = now.getTime() - receiptStartedAt(task).getTime() >= 86_400_000;
      if (receipt && (receipt.status === 'handed_off'
        || (receipt.remoteId && receipt.remoteId !== task.result!.remoteId))) {
        error = receiptCheckFailure;
        receipt = undefined;
      }
      if (receipt?.status === 'submitted' && task.status === 'under_review') {
        error = '平台状态回退，已保留原回执，请人工核对';
        receipt = undefined;
      }
      const terminal = receipt && !['submitted', 'under_review'].includes(receipt.status);
      const interval = now.getTime() - receiptStartedAt(task).getTime() < 600_000 ? 120_000 : 600_000;
      const { count } = await tx.publishTask.updateMany({
        where: { ...browserReceiptScope, id: task.id, status: task.status, receiptCheckLeaseId: token,
          receiptCheckLeaseExpiresAt: { gt: now },
          result: { remoteId: task.result!.remoteId, recordedAt: task.result!.recordedAt } },
        data: { receiptCheckedAt: now,
          receiptNextCheckAt: expired || terminal ? null : new Date(Math.min(now.getTime() + interval,
            receiptStartedAt(task).getTime() + 86_400_000)),
          receiptCheckError: error ?? (expired && !terminal ? receiptCheckExpired : null),
          receiptCheckLeaseId: null, receiptCheckLeaseExpiresAt: null },
      });
      if (!count || !receipt || receipt.status === task.status) return 0;
      await this.storeAutomaticResult(tx, task, { ...receipt, remoteId: task.result!.remoteId! }, now);
      return 1;
    }, { isolationLevel: 'ReadCommitted' });
  }

  async queueReceiptCheck(workspaceId: string, id: string, userId: string, role: Role) {
    return this.prisma.$transaction(async (tx) => {
      if (!(await lockRow(tx, 'task', workspaceId, id))) throw new NotFoundException('任务不存在');
      const task = await tx.publishTask.findUniqueOrThrow({ where: { id },
        include: { result: true, workspace: { select: { trialOwnerId: true } }, account: { select: { archivedAt: true } } } });
      requireTaskExecutor(task, userId, role);
      if (task.workspace.trialOwnerId || task.selectedMode !== 'browser_auto' || task.executionChannel !== 'manual'
        || !['submitted', 'under_review'].includes(task.status) || !task.result?.remoteId || task.account.archivedAt) {
        throw new ConflictException('此任务不能查询浏览器投稿状态，请人工核对作品号与回执');
      }
      const now = await databaseTime(tx);
      if (task.receiptCheckLeaseId && task.receiptCheckLeaseExpiresAt && task.receiptCheckLeaseExpiresAt > now) {
        throw new ConflictException('状态查询正在进行，请稍后再试');
      }
      if (task.receiptCheckedAt && now.getTime() - task.receiptCheckedAt.getTime() < 30_000) {
        throw new ConflictException('最近 30 秒内已查询，请稍后再试');
      }
      await tx.publishTask.update({ where: { id }, data: {
        receiptNextCheckAt: now, receiptCheckError: receiptCheckQueued, receiptCheckLeaseId: null, receiptCheckLeaseExpiresAt: null,
      } });
      await tx.taskEvent.create({ data: { workspaceId, taskId: id, actorId: userId, kind: 'note',
        fromStatus: task.status, toStatus: task.status, reason: '已排队查询浏览器投稿状态', details: { receiptCheck: true } } });
      return { id, receiptNextCheckAt: now };
    }, { isolationLevel: 'ReadCommitted' });
  }

  async storeAutomaticResult(tx: Prisma.TransactionClient, task: PublishTask, receipt: PublishReceipt, now: Date) {
    const state = receipt.status;
    if (state === 'handed_off') throw new Error('自动通道返回了人工交接回执');
    assertTransition(task.status, state);
    const result = {
      state, remoteId: receipt.remoteId, remoteUrl: receipt.remoteUrl,
      platformPublishedAt: receipt.platformPublishedAt ? new Date(receipt.platformPublishedAt) : undefined,
      note: receipt.message ?? null, recordedAt: now, recordedById: null,
    };
    await tx.publishResult.upsert({
      where: { taskId: task.id }, update: result,
      create: { ...result, workspaceId: task.workspaceId, taskId: task.id },
    });
    await transitionTask(
      tx,
      task,
      {
        status: state,
        leaseId: null,
        leaseExpiresAt: null,
        lastError: state === 'failed' || state === 'unknown' ? receipt.message : null,
      },
      {
        kind: 'result',
        leaseId: task.leaseId,
        reason: receipt.message,
        details: receiptDetails(receipt),
      },
    );
    if (task.selectedMode === 'browser_auto') {
      await this.notifications.enqueuePublishResult(tx, task.workspaceId, task.id, now, state);
    }
  }
}
