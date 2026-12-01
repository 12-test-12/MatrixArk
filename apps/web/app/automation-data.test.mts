import assert from 'node:assert/strict';
import { test } from 'node:test';
import { automationAccountAvailable, automationPlanInput, type TopicSource } from './automation-data.ts';
import type { Account } from './api.ts';

const account: Account = {
  id: 'a4510273-15cb-47f7-a24e-03165469dacf', platform: 'bilibili', channelKind: 'manual',
  displayName: '测试账号', identityVerified: true, identityCheckedAt: null, availableForHandoff: true, availableForOfficial: false,
};
const source: TopicSource = {
  id: '41659f25-2fe7-4bb1-bc77-94d6fb0d1bba', provider: 'rss', target: 'https://example.com/feed', keyword: '',
  enabled: true, nextRunAt: '2026-12-01T00:00:00Z', leaseUntil: null, lastSuccessAt: null, lastError: null, lastCount: 0,
};
function fields() {
  const data = new FormData();
  for (const [key, value] of Object.entries({
    name: ' 测试计划 ', goal: ' 面向新手的实测内容 ', sourceId: source.id, accountIds: account.id,
    dailyLimit: '1', intervalMinutes: '30', blockedWords: ' 保证成功 \r\n\n全网第一 ', mode: 'manual_handoff',
  })) data.set(key, value);
  return data;
}

test('automation only offers verified, available, unarchived Bilibili manual accounts', () => {
  assert.equal(automationAccountAvailable(account), true);
  for (const change of [
    { platform: 'xiaohongshu' }, { channelKind: 'official' }, { channelKind: 'sandbox' },
    { identityVerified: false }, { availableForHandoff: false }, { archivedAt: '2026-12-01T00:00:00Z' },
  ] as Partial<Account>[]) assert.equal(automationAccountAvailable({ ...account, ...change }), false);
});

test('automation creation trims text and excludes enablement from its immutable config payload', () => {
  const data = fields();
  data.set('enabled', 'true');
  assert.deepEqual(automationPlanInput(data, [source], [account]), {
    name: '测试计划', goal: '面向新手的实测内容', sourceId: source.id, accountIds: [account.id],
    dailyLimit: 1, intervalMinutes: 30, blockedWords: ['保证成功', '全网第一'], mode: 'manual_handoff',
  });
  data.set('dailyLimit', '10'); data.set('intervalMinutes', '1440'); data.set('mode', 'local_browser');
  assert.equal(automationPlanInput(data, [source], [account]).mode, 'local_browser');
});

test('automation creation validates quotas, interval, text limits, account selection and source membership', () => {
  for (const [key, value] of [
    ['name', '  '], ['name', '字'.repeat(81)], ['goal', ''], ['goal', '字'.repeat(601)],
    ['sourceId', 'missing'], ['accountIds', 'missing'], ['dailyLimit', '0'], ['dailyLimit', '11'],
    ['dailyLimit', '1.5'], ['intervalMinutes', '29'], ['intervalMinutes', '1441'], ['intervalMinutes', '30.5'],
    ['blockedWords', '字'.repeat(41)], ['blockedWords', Array(31).fill('词').join('\n')], ['mode', 'official_api'],
  ]) {
    const data = fields(); data.set(key!, value!);
    assert.throws(() => automationPlanInput(data, [source], [account]), undefined, `${key}=${value}`);
  }
  const empty = fields(); empty.delete('accountIds');
  assert.throws(() => automationPlanInput(empty, [source], [account]));
  const duplicate = fields(); duplicate.append('accountIds', account.id);
  assert.throws(() => automationPlanInput(duplicate, [source], [account]));
  assert.throws(() => automationPlanInput(fields(), [source], [{ ...account, identityVerified: false }]));
  const many = Array.from({ length: 11 }, (_, index) => ({ ...account, id: `account-${index}` }));
  const data = fields(); data.delete('accountIds');
  for (const item of many.slice(0, 10)) data.append('accountIds', item.id);
  assert.equal(automationPlanInput(data, [source], many).accountIds.length, 10);
  data.append('accountIds', many[10]!.id);
  assert.throws(() => automationPlanInput(data, [source], many));
});
