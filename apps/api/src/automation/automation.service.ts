import { createHash, randomUUID } from 'node:crypto';
import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, type AutomationPlan, type AutomationRun } from '@prisma/client';
import { ContentService } from '../content/content.service';
import { resolveAccountCapabilities } from '../accounts/account-capabilities';
import { StorageService } from '../content/storage.service';
import { TopicAiService } from '../content/topic-ai.service';
import { hasValidTopicEvidence } from '../content/topic-visibility';
import { PrismaService } from '../prisma/prisma.service';
import { TaskCommandService } from '../tasks/application/task-command.service';
import { databaseTime } from '../tasks/infrastructure/task-locks';
import { renderAutomationCover } from './automation-cover';
import { automationDraftSchema, automationPrompt, checkAutomationDraft, utcBudget, type AutomationPlanInput } from './automation-policy';
import { z } from 'zod';

const snapshotSchema = z.object({ version: z.literal('automation-v1'), enabledById: z.string(),
  description: z.string(), sourceUrl: z.string().url(), goal: z.string(), blockedWords: z.array(z.string()),
});
const generatedSchema = z.object({ model: z.string(), draft: automationDraftSchema });
const coverSchema = z.object({ storageKey: z.string(), size: z.number(), checksum: z.string() });
const runDetails = { plan: { select: { name: true } }, work: { select: { description: true, sourceUrl: true } },
  steps: { orderBy: { createdAt: 'asc' as const }, select: { key: true, status: true, completedAt: true } } };

@Injectable()
export class AutomationService {
  constructor(private readonly db: PrismaService, private readonly ai: TopicAiService,
    private readonly content: ContentService, private readonly storage: StorageService,
    private readonly tasks: TaskCommandService) {}

  listPlans(workspaceId: string) {
    return this.db.automationPlan.findMany({ where: { workspaceId }, orderBy: { createdAt: 'desc' }, take: 100 });
  }

  listRuns(workspaceId: string, planId?: string) {
    return this.db.automationRun.findMany({ where: { workspaceId, planId }, include: runDetails,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 50 });
  }

  private async requireOwner(tx: Prisma.TransactionClient, workspaceId: string, userId: string) {
    const rows = await tx.$queryRaw<{ role: string }[]>`
      SELECT role FROM "Membership" WHERE "workspaceId" = ${workspaceId} AND "userId" = ${userId} FOR SHARE
    `;
    if (rows[0]?.role !== 'owner') throw new ForbiddenException('自动内容计划的启用人已不再是工作室负责人');
  }

  private async requireInputs(tx: Prisma.TransactionClient, workspaceId: string, input: Pick<AutomationPlan, 'sourceId' | 'accountIds'>) {
    const source = await tx.topicSource.findFirst({ where: { id: input.sourceId, workspaceId, enabled: true, deletedAt: null } });
    if (!source) throw new ConflictException('请选择本工作室启用中的采集来源');
    const accounts = await tx.channelAccount.findMany({ where: { workspaceId, id: { in: input.accountIds },
      platform: 'bilibili', channelKind: 'manual', archivedAt: null, authStatus: 'active',
      authCheckedAt: { not: null }, externalId: { not: null }, accessMethod: { in: ['qr_login', 'cookie', 'password'] },
    } });
    const now = await databaseTime(tx);
    if (accounts.length !== input.accountIds.length || accounts.some(account => {
      const capabilities = resolveAccountCapabilities(account, now);
      return !capabilities.identityVerified || !capabilities.availableForHandoff;
    })) throw new ConflictException('自动内容计划只支持本工作室已核验的 B 站人工通道账号');
  }

  async create(workspaceId: string, userId: string, input: AutomationPlanInput) {
    return this.db.$transaction(async tx => {
      await this.requireOwner(tx, workspaceId, userId);
      await this.requireInputs(tx, workspaceId, input);
      return tx.automationPlan.create({ data: { ...input, workspaceId, createdById: userId, enabled: false } });
    });
  }

  async switchPlan(workspaceId: string, id: string, userId: string, enabled: boolean) {
    return this.db.$transaction(async tx => {
      const [plan] = await tx.$queryRaw<AutomationPlan[]>`
        SELECT * FROM "AutomationPlan" WHERE id = ${id} AND "workspaceId" = ${workspaceId} FOR UPDATE
      `;
      if (!plan) throw new NotFoundException('自动内容计划不存在');
      await this.requireOwner(tx, workspaceId, userId);
      if (enabled) {
        await this.requireInputs(tx, workspaceId, plan);
        if (!await tx.topicAiSetting.findUnique({ where: { workspaceId } })) throw new ConflictException('请先在选题台配置 AI 模型');
      }
      return tx.automationPlan.update({ where: { id }, data: { enabled,
        ...(enabled && !plan.enabled ? { nextRunAt: await databaseTime(tx), enabledById: userId } : {}),
      } });
    });
  }

  async retry(workspaceId: string, id: string) {
    return this.db.$transaction(async tx => {
      const run = await tx.automationRun.findFirst({ where: { workspaceId, id } });
      if (!run) throw new NotFoundException('流程记录不存在');
      const { count } = await tx.automationRun.updateMany({ where: { id, workspaceId, status: 'blocked', attempts: { lt: 3 } },
        data: { status: 'queued', lastError: null, nextAttemptAt: await databaseTime(tx) } });
      if (!count) throw new ConflictException('只能重试未超过三次执行上限的异常记录；每日模型调用额度仍然生效');
      return { ok: true };
    });
  }

  private async seed() {
    return this.db.$transaction(async tx => {
      const now = await databaseTime(tx);
      const [plan] = await tx.$queryRaw<AutomationPlan[]>`
        SELECT * FROM "AutomationPlan" p WHERE enabled AND "nextRunAt" <= ${now}
          AND NOT EXISTS (SELECT 1 FROM "AutomationRun" r WHERE r."planId" = p.id AND r.status IN ('queued','running'))
        ORDER BY "nextRunAt", id LIMIT 1 FOR UPDATE SKIP LOCKED
      `;
      if (!plan) return;
      const nextRunAt = new Date(now.getTime() + plan.intervalMinutes * 60_000);
      await tx.automationPlan.update({ where: { id: plan.id }, data: { nextRunAt } });
      try {
        await this.requireOwner(tx, plan.workspaceId, plan.enabledById ?? plan.createdById);
        await this.requireInputs(tx, plan.workspaceId, plan);
      } catch (error) {
        if (!(error instanceof ConflictException || error instanceof ForbiddenException)) throw error;
        await tx.automationPlan.update({ where: { id: plan.id }, data: { enabled: false } });
        return;
      }
      const budget = utcBudget(now, plan.budgetDate, plan.callsToday, plan.dailyLimit);
      if (!budget.available) return;
      const works = await tx.topicWork.findMany({ where: { workspaceId: plan.workspaceId, legacyRuleRejected: false,
        sourceUrl: { not: null }, matches: { some: { sourceId: plan.sourceId } },
        automationRuns: { none: { planId: plan.id } },
      }, include: { matches: { where: { sourceId: plan.sourceId }, include: { source: { select: { keyword: true } } } } },
      orderBy: [{ importedAt: 'desc' }, { id: 'desc' }], take: 50 });
      const work = works.find(item => item.description.trim() && item.matches.some(hasValidTopicEvidence));
      if (!work) return;
      await tx.automationRun.create({ data: { workspaceId: plan.workspaceId, planId: plan.id, workId: work.id,
        policySnapshot: { version: 'automation-v1', enabledById: plan.enabledById ?? plan.createdById,
          description: work.description, sourceUrl: work.sourceUrl!, goal: plan.goal, blockedWords: plan.blockedWords },
      } });
    });
  }

  private async claim() {
    return this.db.$transaction(async tx => {
      const now = await databaseTime(tx);
      // All state changes lock plan before run. Only one model call per workspace may hold a live lease.
      const [plan] = await tx.$queryRaw<AutomationPlan[]>`
        SELECT * FROM "AutomationPlan" p WHERE enabled AND EXISTS (
          SELECT 1 FROM "AutomationRun" r WHERE r."planId" = p.id AND r."nextAttemptAt" <= ${now}
            AND (r.status = 'queued' OR (r.status = 'running' AND r."leaseUntil" <= ${now})))
          AND NOT EXISTS (SELECT 1 FROM "AutomationRun" r WHERE r."workspaceId" = p."workspaceId"
            AND r.status = 'running' AND r."leaseUntil" > ${now})
        ORDER BY "nextRunAt", id LIMIT 1 FOR UPDATE SKIP LOCKED
      `;
      if (!plan) return;
      // Serialize different plans in the same workspace without blocking another Worker.
      const [workspace] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM "Workspace" WHERE id = ${plan.workspaceId} FOR UPDATE SKIP LOCKED
      `;
      if (!workspace || await tx.automationRun.count({ where: { workspaceId: plan.workspaceId, status: 'running', leaseUntil: { gt: now } } })) return;
      const [run] = await tx.$queryRaw<AutomationRun[]>`
        SELECT * FROM "AutomationRun" WHERE "planId" = ${plan.id} AND "nextAttemptAt" <= ${now}
          AND (status = 'queued' OR (status = 'running' AND "leaseUntil" <= ${now}))
        ORDER BY "createdAt", id LIMIT 1 FOR UPDATE
      `;
      if (!run) return;
      if (run.attempts >= 3) {
        await tx.automationRun.update({ where: { id: run.id }, data: { status: 'blocked', leaseId: null, leaseUntil: null, lastError: '执行次数已达到三次上限，请核对已保存的产物' } });
        return;
      }
      try {
        const snapshot = snapshotSchema.parse(run.policySnapshot);
        await this.requireOwner(tx, plan.workspaceId, snapshot.enabledById);
        await this.requireInputs(tx, plan.workspaceId, plan);
      } catch (error) {
        if (!(error instanceof ConflictException || error instanceof ForbiddenException || error instanceof z.ZodError)) throw error;
        await tx.automationRun.update({ where: { id: run.id }, data: { status: 'blocked', leaseId: null, leaseUntil: null, lastError: '启用人权限、采集来源或账号已不可用，请核对计划后重试' } });
        return;
      }
      const busy = await tx.publishTask.findFirst({ where: { workspaceId: plan.workspaceId,
        accountId: { in: plan.accountIds }, status: { in: ['dispatching', 'handed_off', 'unknown', 'submitted', 'under_review'] },
      }, select: { id: true } });
      if (busy) {
        await tx.automationRun.update({ where: { id: run.id }, data: { status: 'queued', leaseId: null, leaseUntil: null,
          nextAttemptAt: new Date(now.getTime() + 60_000), lastError: '目标账号有未完成的发布任务，完成后自动继续' } });
        return;
      }
      const generated = await tx.automationStep.findUnique({ where: { runId_key: { runId: run.id, key: 'generate' } } });
      if (!generated) {
        const budget = utcBudget(now, plan.budgetDate, plan.callsToday, plan.dailyLimit);
        if (!budget.available) {
          await tx.automationRun.update({ where: { id: run.id }, data: { status: 'queued', leaseId: null, leaseUntil: null,
            nextAttemptAt: new Date(budget.resetAt), lastError: '今日模型调用额度已用完，等待 UTC 次日恢复' } });
          return;
        }
        await tx.automationPlan.update({ where: { id: plan.id }, data: { budgetDate: budget.date, callsToday: budget.used + 1 } });
      }
      return { plan, run: await tx.automationRun.update({ where: { id: run.id }, data: {
        status: 'running', attempts: { increment: 1 }, leaseId: randomUUID(), leaseUntil: new Date(now.getTime() + 180_000), lastError: null,
      } }) };
    });
  }

  private async lockActive(tx: Prisma.TransactionClient, run: AutomationRun) {
    const [plan] = await tx.$queryRaw<AutomationPlan[]>`SELECT * FROM "AutomationPlan" WHERE id = ${run.planId} FOR UPDATE`;
    if (!plan) throw new NotFoundException('自动内容计划不存在');
    const current = await tx.automationRun.findUniqueOrThrow({ where: { id: run.id } });
    const now = await databaseTime(tx);
    if (current.status !== 'running' || current.leaseId !== run.leaseId || !current.leaseUntil || current.leaseUntil <= now) {
      throw new ConflictException('流程租约已失效，当前结果不会覆盖后续执行');
    }
    return { plan, now };
  }

  async runDue(signal?: AbortSignal) {
    if (signal?.aborted) return;
    await this.seed();
    if (signal?.aborted) return;
    const claimed = await this.claim();
    if (!claimed) return;
    const { run } = claimed;
    try {
      const snapshot = snapshotSchema.parse(run.policySnapshot);
      let generated = await this.db.automationStep.findUnique({ where: { runId_key: { runId: run.id, key: 'generate' } } });
      if (!generated) {
        if (signal?.aborted) throw new ConflictException('Worker 正在停止，流程等待重试');
        const result = await this.ai.generateJson(run.workspaceId, automationPrompt, {
          goal: snapshot.goal, source: { description: snapshot.description, url: snapshot.sourceUrl }, blockedWords: snapshot.blockedWords,
        });
        const parsed = automationDraftSchema.safeParse(result.data);
        if (!parsed.success) throw new ConflictException('模型创作结果未通过字段、字数或稿件结构校验');
        const issues = checkAutomationDraft(parsed.data, snapshot.description, snapshot.blockedWords);
        if (issues.length) throw new ConflictException(issues.join('；'));
        generated = await this.db.$transaction(async tx => {
          await this.lockActive(tx, run);
          const step = await tx.automationStep.create({ data: { runId: run.id, key: 'generate', status: 'completed',
            output: { model: result.model, draft: parsed.data } } });
          await tx.automationRun.update({ where: { id: run.id }, data: { stage: 'materialize' } });
          return step;
        });
      }
      const output = generatedSchema.parse(generated.output);
      if (!output.draft.suitable) {
        await this.db.$transaction(async tx => {
          await this.lockActive(tx, run);
          await tx.automationRun.update({ where: { id: run.id }, data: { status: 'skipped', stage: 'done', leaseId: null, leaseUntil: null, lastError: output.draft.reason } });
        });
        return;
      }
      if (signal?.aborted) throw new ConflictException('Worker 正在停止，已保存创作结果');
      // A pause may arrive while the model is running. Keep its output but do not create tasks.
      if (!await this.db.automationPlan.count({ where: { id: run.planId, enabled: true } })) throw new ConflictException('计划已暂停，已保存创作结果');
      let cover = await this.db.automationStep.findUnique({ where: { runId_key: { runId: run.id, key: 'cover' } } });
      if (!cover) {
        const png = await renderAutomationCover(output.draft.bilibili!.title);
        const { key } = await this.storage.save(run.workspaceId, 'automation-cover.png', png);
        cover = await this.db.$transaction(async tx => {
          await this.lockActive(tx, run);
          return tx.automationStep.create({ data: { runId: run.id, key: 'cover', status: 'completed',
            output: { storageKey: key, size: png.length, checksum: createHash('sha256').update(png).digest('hex') } } });
        });
      }
      const image = coverSchema.parse(cover.output);
      await this.db.$transaction(async tx => {
        const { plan, now } = await this.lockActive(tx, run);
        if (!plan.enabled || signal?.aborted) throw new ConflictException('计划已暂停或 Worker 正在停止，已保存产物');
        await this.requireOwner(tx, run.workspaceId, snapshot.enabledById);
        await this.requireInputs(tx, run.workspaceId, plan);
        const issues = checkAutomationDraft(output.draft, snapshot.description, snapshot.blockedWords);
        if (issues.length) throw new ConflictException(issues.join('；'));
        const manuscript = await tx.manuscript.create({ data: { workspaceId: run.workspaceId,
          createdById: snapshot.enabledById, ...output.draft.manuscript!, referenceUrl: snapshot.sourceUrl } });
        const asset = await tx.asset.create({ data: { workspaceId: run.workspaceId, manuscriptId: manuscript.id,
          uploadedById: snapshot.enabledById, kind: 'manuscript_image', filename: '自动模板封面.png', mimeType: 'image/png',
          width: 1200, height: 800, ...image } });
        const variant = await this.content.generateModelDraft(tx, { ...output.draft.bilibili!, workspaceId: run.workspaceId,
          manuscriptId: manuscript.id, userId: snapshot.enabledById, coverAssetId: asset.id, model: output.model, promptVersion: snapshot.version });
        await this.content.confirm({ workspaceId: run.workspaceId, variantId: variant.id, userId: snapshot.enabledById,
          note: '自动内容计划按已启用策略放行；最终发布仍需人工检查并在平台操作',
          policy: { version: snapshot.version, planId: plan.id, runId: run.id, enabledById: snapshot.enabledById,
            checks: ['结构与平台限制', '来源引用逐字匹配', '禁用词', '模板封面', '仅人工发布'] },
        }, tx);
        const items = await this.tasks.schedule(run.workspaceId, snapshot.enabledById, {
          variantIds: [variant.id], accountIds: plan.accountIds, scheduledAt: new Date(now.getTime() + 60_000),
          accountModes: Object.fromEntries(plan.accountIds.map(id => [id, z.enum(['manual_handoff', 'local_browser']).parse(plan.mode)])),
        }, tx);
        await tx.automationStep.create({ data: { runId: run.id, key: 'materialize', status: 'completed',
          output: { manuscriptId: manuscript.id, variantId: variant.id, taskIds: items.map(item => item.id) } } });
        await tx.automationRun.update({ where: { id: run.id }, data: { status: 'ready', stage: 'done', leaseId: null, leaseUntil: null,
          manuscriptId: manuscript.id, variantId: variant.id, taskIds: items.map(item => item.id), lastError: null } });
      }, { timeout: 15_000 });
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 500) : '流程执行失败';
      // CAS prevents an old Worker from changing a recovered run or an ambiguously committed result.
      await this.db.automationRun.updateMany({ where: { id: run.id, status: 'running', leaseId: run.leaseId },
        data: { status: 'blocked', leaseId: null, leaseUntil: null, lastError: message } });
    }
  }
}
