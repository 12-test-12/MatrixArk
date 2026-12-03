import { Injectable, Logger } from '@nestjs/common';
import { config } from '../../config';
import { PrismaService } from '../../prisma/prisma.service';
import { runBounded } from '../../worker/concurrency';
import { databaseTime } from '../infrastructure/task-locks';
import { TaskPlatformService } from '../infrastructure/task-platform.service';
import { TaskClaimService } from './task-claim.service';
import { TaskExecutorService, type SubmitClaimOptions } from './task-executor.service';
import { TaskLeaseService } from './task-lease.service';

export type DispatchDueOptions = SubmitClaimOptions & {
  concurrency?: number;
  onActiveChange?: (delta: number) => void;
  signal?: AbortSignal;
};

@Injectable()
export class TaskDispatchService {
  private readonly logger = new Logger(TaskDispatchService.name);
  private readonly servedBrowserWorkspaces = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly claims: TaskClaimService,
    private readonly executor: TaskExecutorService,
    private readonly leases: TaskLeaseService,
    private readonly platforms: TaskPlatformService,
  ) { }

  private async *candidatesBefore(now: Date) {
    let after: { scheduledAt: Date; id: string } | undefined;
    while (true) {
      const rows = await this.prisma.publishTask.findMany({
        where: {
          status: 'scheduled', scheduledAt: { lte: now },
          AND: [this.platforms.dispatchScope(), ...(after ? [{ OR: [
            { scheduledAt: { gt: after.scheduledAt } },
            { scheduledAt: after.scheduledAt, id: { gt: after.id } },
          ] }] : [])],
        },
        orderBy: [{ scheduledAt: 'asc' }, { id: 'asc' }], take: 50,
        select: { id: true, workspaceId: true, accountId: true, variantId: true, scheduledAt: true, selectedMode: true,
          variant: { select: { manuscriptId: true } } },
      });
      for (const row of rows) {
        after = { scheduledAt: row.scheduledAt, id: row.id };
        yield row;
      }
      if (rows.length < 50) return;
    }
  }

  async dispatchDue(options: DispatchDueOptions = {}) {
    await this.leases.recoverExpiredClaims();
    const concurrency = Math.max(1, Math.min(16, Math.floor(options.concurrency ?? config.worker.dispatchConcurrency)));
    const now = await databaseTime(this.prisma);
    let candidates = this.candidatesBefore(now);

    let dispatched = 0;
    let remaining = 50;
    let failure: { error: unknown } | undefined;
    const busyAccounts = new Set<string>();
    let browserBusy = false;
    let browserClaim: Promise<void> | undefined;
    let browserHandled = false;
    let deferredWorkspace = false;
    // 每个空闲执行位才领取下一条；游标跨过受阻候选，租约不在本地队列中空耗。
    const runCandidates = () => runBounded(Array.from({ length: concurrency }), concurrency, async () => {
      try {
        while (remaining > 0 && !failure && !options.signal?.aborted) {
          // 先预占额度再推进游标，避免其他执行位暂占最后额度时丢弃已读候选。
          remaining--;
          const next = await candidates.next();
          if (next.done) { remaining++; return; }
          if (failure || options.signal?.aborted) return;
          const candidate = next.value;
          const browserAuto = candidate.selectedMode === 'browser_auto';
          while (browserAuto && browserClaim) await browserClaim;
          if (failure || options.signal?.aborted) return;
          if (browserAuto && this.servedBrowserWorkspaces.has(candidate.workspaceId)) {
            deferredWorkspace = true;
            remaining++; continue;
          }
          if (busyAccounts.has(candidate.accountId) || (browserAuto && (browserBusy || browserHandled))) { remaining++; continue; }
          if (browserAuto) browserBusy = true;
          let outcome;
          const claimOperation = this.claims.claim(candidate);
          if (browserAuto) browserClaim = claimOperation.then(() => undefined, () => undefined);
          try { outcome = await claimOperation; }
          finally { if (browserAuto) { browserBusy = false; browserClaim = undefined; } }
          if (!outcome) { remaining++; continue; }
          dispatched++;
          if (outcome === true) continue;
          if (browserAuto) {
            browserHandled = true;
            this.servedBrowserWorkspaces.add(candidate.workspaceId);
          }
          busyAccounts.add(candidate.accountId);
          if (browserAuto) browserBusy = true;
          options.onActiveChange?.(1);
          try {
            await this.executor.submitClaim(outcome, {
              leaseRenewIntervalMs: options.leaseRenewIntervalMs,
              leaseExtendMs: options.leaseExtendMs,
            });
          } catch (error) {
            this.logger.error(`执行自动发布任务失败 · ${outcome.task.id}`,
              error instanceof Error ? error.stack : String(error));
          } finally {
            try { await outcome.browserReservation?.release(); }
            finally {
              busyAccounts.delete(candidate.accountId);
              if (browserAuto) browserBusy = false;
              options.onActiveChange?.(-1);
            }
          }
        }
      } catch (error) { failure ??= { error }; }
    });
    await runCandidates();
    if (!browserHandled && deferredWorkspace && !failure && !options.signal?.aborted) {
      // 其他工作室无可执行任务时，本轮立即回到最早到期任务，继续共用剩余派发额度。
      this.servedBrowserWorkspaces.clear();
      if (remaining > 0) {
        candidates = this.candidatesBefore(now);
        await runCandidates();
      }
    }
    // 查询或领取失败时，先等其他已领取任务收尾，再让外层轮询重试，避免并发量叠加。
    if (failure) throw failure.error;
    return dispatched;
  }
}
