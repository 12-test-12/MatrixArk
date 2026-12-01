import assert from 'node:assert/strict';
import { test } from 'node:test';
import sharp from 'sharp';
import { automationPlanSchema, automationDraftSchema, checkAutomationDraft, utcBudget } from '../dist/automation/automation-policy.js';
import { renderAutomationCover } from '../dist/automation/automation-cover.js';

test('自动计划只接受人工模式、有界额度和明确输入', () => {
  const input = { name: '计划', goal: '技术科普', sourceId: '11111111-1111-4111-8111-111111111111', accountIds: ['22222222-2222-4222-8222-222222222222'] };
  assert.equal(automationPlanSchema.parse(input).mode, 'manual_handoff');
  for (const patch of [{ mode: 'official_api' }, { dailyLimit: 11 }, { intervalMinutes: 0 }, { accountIds: [] }, { enabled: true }]) {
    assert.equal(automationPlanSchema.safeParse({ ...input, ...patch }).success, false);
  }
});

test('生成稿须有逐字来源依据，禁用词不能自动放行', () => {
  const text = { title: '标题', body: '公开来源的说明内容足够明确', tags: ['技术'] };
  const draft = automationDraftSchema.parse({ suitable: true, reason: '可整理', quotes: ['公开来源的说明内容'], manuscript: text, bilibili: text });
  assert.deepEqual(checkAutomationDraft(draft, '公开来源的说明内容足够明确', []), []);
  assert.ok(checkAutomationDraft(draft, '不同来源内容', []).some(issue => issue.includes('引用')));
  assert.ok(checkAutomationDraft(draft, text.body, ['明确']).some(issue => issue.includes('禁用词')));
  assert.equal(automationDraftSchema.safeParse({ ...draft, manuscript: null }).success, false);
  assert.equal(automationDraftSchema.safeParse({ ...draft, quotes: [] }).success, false);
});

test('模型额度严格按 UTC 日界恢复', () => {
  const exhausted = utcBudget(new Date('2026-12-01T23:59:59Z'), '2026-12-01', 2, 2);
  assert.equal(exhausted.available, false);
  assert.equal(new Date(exhausted.resetAt).toISOString(), '2026-12-02T00:00:00.000Z');
  assert.equal(utcBudget(new Date('2026-12-02T00:00:00Z'), '2026-12-01', 2, 2).used, 0);
});

test('模板封面输出真实 PNG，标题按文本处理', async () => {
  const bytes = await renderAutomationCover('<script>alert("test")</script>&中文封面');
  const metadata = await sharp(bytes).metadata();
  assert.equal(metadata.format, 'png');
  assert.equal(metadata.width, 1200);
  assert.equal(metadata.height, 800);
});
