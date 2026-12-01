import type { Account } from './api';

export type AutomationMode = 'manual_handoff' | 'local_browser';
export type AutomationPlanInput = {
  name: string; goal: string; sourceId: string; accountIds: string[]; dailyLimit: number;
  intervalMinutes: number; blockedWords: string[]; mode: AutomationMode;
};
export type AutomationPlan = AutomationPlanInput & {
  id: string; enabled: boolean; nextRunAt: string; createdAt: string; createdById: string;
};
export type AutomationRun = {
  id: string; planId: string; workId: string; status: 'queued' | 'running' | 'blocked' | 'ready' | 'skipped';
  stage: string; attempts: number; lastError: string | null; manuscriptId: string | null; variantId: string | null;
  taskIds: string[]; createdAt: string; updatedAt: string;
  plan: { name: string }; work: { description: string; sourceUrl: string };
  steps: { key: string; status: string; completedAt: string | null }[];
};
export type TopicSource = {
  id: string; provider: string; target: string; keyword: string; enabled: boolean;
  nextRunAt: string; leaseUntil: string | null; lastSuccessAt: string | null;
  lastError: string | null; lastCount: number;
};

export const automationModes: Record<AutomationMode, string> = {
  manual_handoff: '人工交接', local_browser: '本地浏览器辅助',
};
export const automationRunStatus = {
  queued: { label: '等待处理', tone: 'gray' },
  running: { label: '处理中', tone: 'violet' },
  blocked: { label: '已阻塞', tone: 'red' },
  ready: { label: '任务已就绪', tone: 'green' },
  skipped: { label: '已跳过', tone: 'amber' },
};

export const automationStageLabel: Record<string, string> = {
  generate: '生成稿件', cover: '生成模板封面', materialize: '生成原稿与发布任务', done: '处理完成',
};
export const automationStepStatusLabel: Record<string, string> = {
  pending: '等待处理', queued: '等待处理', running: '处理中', completed: '已完成',
  blocked: '已阻塞', failed: '失败', skipped: '已跳过',
};

export function automationAccountAvailable(account: Account) {
  return account.platform === 'bilibili' && account.channelKind === 'manual'
    && account.identityVerified && account.availableForHandoff && !account.archivedAt;
}

export function automationPlanInput(fields: FormData, sources: TopicSource[], accounts: Account[]): AutomationPlanInput {
  const name = String(fields.get('name') ?? '').trim();
  const goal = String(fields.get('goal') ?? '').trim();
  const sourceId = String(fields.get('sourceId') ?? '');
  const accountIds = fields.getAll('accountIds').map(String);
  const dailyLimit = Number(fields.get('dailyLimit'));
  const intervalMinutes = Number(fields.get('intervalMinutes'));
  const blockedWords = String(fields.get('blockedWords') ?? '').split(/\r?\n/).map((word) => word.trim()).filter(Boolean);
  const mode = fields.get('mode');
  if (!name || name.length > 80) throw new Error('计划名称须为 1–80 字。');
  if (!goal || goal.length > 600) throw new Error('创作目标须为 1–600 字。');
  if (!sources.some((source) => source.id === sourceId && source.enabled)) throw new Error('请选择已启用的采集来源。');
  if (accountIds.length < 1 || accountIds.length > 10 || new Set(accountIds).size !== accountIds.length
    || accountIds.some((id) => !accounts.some((account) => account.id === id && automationAccountAvailable(account)))) {
    throw new Error('请选择 1–10 个已核验、可交接的 B 站人工账号。');
  }
  if (!Number.isInteger(dailyLimit) || dailyLimit < 1 || dailyLimit > 10) throw new Error('每日模型调用上限须为 1–10 次。');
  if (!Number.isInteger(intervalMinutes) || intervalMinutes < 30 || intervalMinutes > 1440) throw new Error('检查间隔须为 30–1440 分钟的整数。');
  if (blockedWords.length > 30 || blockedWords.some((word) => word.length > 40)) throw new Error('禁用词最多 30 个，每个最多 40 字，请每行填写一个。');
  if (mode !== 'manual_handoff' && mode !== 'local_browser') throw new Error('请选择有效的交接方式。');
  return { name, goal, sourceId, accountIds, dailyLimit, intervalMinutes, blockedWords, mode };
}
