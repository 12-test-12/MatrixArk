import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contentHash, BROWSER_WAIT_MESSAGE } from '@matrixark/shared';
import { ConflictException } from '@nestjs/common';
import { identityFixture } from './identity-fixture.mjs';
process.env.DATABASE_URL = 'postgresql://fixture@127.0.0.1/matrixark_browser_queue_test';
const { TaskClaimService } = await import('../dist/tasks/dispatch/task-claim.service.js');
const { TaskDispatchService } = await import('../dist/tasks/dispatch/task-dispatch.service.js');
const { BrowserBusyException } = await import('../dist/accounts/local-browser-profiles.js');
const { presentTask } = await import('../dist/tasks/domain/task-policy.js');

function fixture() {
  const now = new Date();
  const variant = { id: 'variant', workspaceId: 'ws', platform: 'bilibili', title: '测试', body: '正文', tags: [],
    assets: [], platformFields: {}, videoAssetId: null, snapshotVersion: 1, sealedAt: now,
    status: 'approved', manuscript: { archivedAt: null } };
  variant.contentHash = contentHash(variant);
  variant.approval = { workspaceId: 'ws', snapshotHash: variant.contentHash, source: 'human' };
  const task = { id: 'task', workspaceId: 'ws', accountId: 'account', variantId: 'variant', status: 'scheduled',
    scheduledAt: new Date(now.getTime() - 1000), selectedMode: 'browser_auto', attempts: 0, leaseId: null, lastError: null,
    executionChannel: null, publicationIdentityKey: null, variantContentHash: variant.contentHash, workspace: {} };
  const events = [];
  let updates = 0, releases = 0, busy = true, commitFailure = false, readyError;
  const tx = { ...identityFixture(), $queryRaw: async () => [{ id: 'locked', now }],
    channelAccount: { findUniqueOrThrow: async () => ({ id: 'account', workspaceId: 'ws', platform: 'bilibili' }) },
    variant: { findUniqueOrThrow: async () => variant },
    publishTask: { findUniqueOrThrow: async () => ({ ...task }), findFirst: async () => null,
      update: async ({ data }) => { updates++; Object.assign(task, { ...data,
        ...(data.attempts && { attempts: task.attempts + data.attempts.increment }) }); return { ...task }; } },
    taskEvent: { create: async ({ data }) => events.push(data) },
  };
  const db = { $transaction: async callback => { const result = await callback(tx); if (commitFailure) throw new Error('commit failed'); return result; } };
  const platforms = { channelFor: () => 'manual', applicationReady: async () => true, supportsContent: () => true,
    requireReady: async () => { if (readyError) throw readyError; },
    reserveBrowser: async () => {
      if (busy) throw new BrowserBusyException('manual browser is open');
      return { token: 'reservation', release: async () => { releases++; } };
    } };
  return { task, events, platforms, updates: () => updates, releases: () => releases,
    setBusy: value => { busy = value; }, failCommit: () => { commitFailure = true; },
    failReady: error => { readyError = error; },
    service: new TaskClaimService(db, {}, {}, platforms, {}),
    candidate: { ...task, variant: { manuscriptId: 'manuscript' } },
  };
}

test('浏览器占用只标记等待，释放后自动领取，不累加等待期间的尝试次数', async () => {
  const f = fixture();
  assert.equal(await f.service.claim(f.candidate), false);
  assert.equal(f.task.status, 'scheduled');
  assert.equal(f.task.lastError, BROWSER_WAIT_MESSAGE);
  assert.equal(presentTask(f.task).browserWaiting, true);
  assert.equal(f.task.attempts, 0);
  assert.equal(f.task.leaseId, null);
  assert.equal(f.events.length, 0);
  assert.equal(await f.service.claim(f.candidate), false);
  assert.equal(f.updates(), 1, '重复轮询不刷写等待提示');
  f.setBusy(false);
  const claim = await f.service.claim(f.candidate);
  assert.equal(claim.browserReservation.token, 'reservation');
  assert.equal(f.task.status, 'dispatching');
  assert.equal(f.task.attempts, 1);
  assert.equal(f.task.lastError, null);
  assert.equal(presentTask(f.task).browserWaiting, false);
  assert.equal(f.events.length, 1);
  await claim.browserReservation.release();
});

test('预检失败仍暂停，数据库提交失败释放浏览器预约', async () => {
  const invalid = fixture();
  invalid.failReady(new ConflictException('Profile 登录失效'));
  assert.equal(await invalid.service.claim(invalid.candidate), false);
  assert.equal(invalid.task.status, 'paused');
  assert.equal(invalid.task.lastError, 'Profile 登录失效');
  const failed = fixture();
  failed.setBusy(false); failed.failCommit();
  await assert.rejects(failed.service.claim(failed.candidate), /commit failed/);
  assert.equal(failed.releases(), 1);
});

test('多个工作室轮转执行浏览器任务，同时继续处理非浏览器任务', async () => {
  const tasks = ['a1', 'a2', 'b1', 'b2', 'c1'].map(id => ({ id, accountId: id, workspaceId: id[0], selectedMode: 'browser_auto', scheduledAt: new Date(0) }));
  tasks.push({ id: 'official', accountId: 'official', workspaceId: 'a', selectedMode: 'official_api', scheduledAt: new Date(0) });
  const done = new Set(), order = [];
  let released = 0;
  const service = new TaskDispatchService({ $queryRaw: async () => [{ now: new Date() }],
    publishTask: { findMany: async () => tasks.filter(task => !done.has(task.id)) } },
  { claim: async task => ({ task, browserReservation: task.selectedMode === 'browser_auto'
    ? { release: async () => { released++; } } : undefined }) },
  { submitClaim: async ({ task }) => { done.add(task.id); order.push(task.id); } },
  { recoverExpiredClaims: async () => {} }, { dispatchScope: () => ({}) });
  for (let round = 0; done.size < tasks.length && round < 10; round++) await service.dispatchDue({ concurrency: 3 });
  assert.equal(done.size, tasks.length);
  assert.deepEqual(order.filter(id => id !== 'official'), ['a1', 'b1', 'c1', 'a2', 'b2']);
  assert.ok(order.indexOf('official') < order.indexOf('b1'));
  assert.equal(released, 5);
});

test('同一工作室连续新任务立即执行，其他工作室受阻时不空等且共享 50 条派发额度', async () => {
  const task = (id, workspaceId = 'a', selectedMode = 'browser_auto') => ({ id, workspaceId, selectedMode, accountId: id, scheduledAt: new Date(0) });
  const tasks = [task('a1')], done = new Set(), claimed = [];
  const service = new TaskDispatchService({ $queryRaw: async () => [{ now: new Date() }],
    publishTask: { findMany: async ({ where, take }) => {
      const after = where.AND.find(item => item.OR)?.OR[1].id.gt;
      return tasks.filter(item => !done.has(item.id) && (!after || item.id > after))
        .sort((a, b) => a.id.localeCompare(b.id)).slice(0, take);
    } } },
  { claim: async item => { claimed.push(item.id); return item.id === 'blocked' ? false : { task: item }; } },
  { submitClaim: async ({ task }) => { done.add(task.id); } },
  { recoverExpiredClaims: async () => {} }, { dispatchScope: () => ({}) });
  assert.equal(await service.dispatchDue(), 1);
  tasks.push(task('a2'));
  assert.equal(await service.dispatchDue(), 1, '只有原工作室时，下一次轮询直接领取');
  tasks.push(task('a3'), task('blocked', 'b'));
  assert.equal(await service.dispatchDue(), 1, '其他工作室受阻时，原工作室仍可继续');
  assert.ok(claimed.indexOf('blocked') < claimed.indexOf('a3'), '先给其他工作室执行机会');
  tasks.push(task('a4'), ...Array.from({ length: 49 }, (_, index) => task(`official-${index}`, 'c', 'official_api')));
  assert.equal(await service.dispatchDue({ concurrency: 4 }), 50, '回退扫描沿用同一轮剩余额度');
  assert.ok(done.has('a4'));
  assert.equal(done.size, 53);
});

test('浏览器领取等待期间收到退出信号，只收尾已经领取的任务并释放预约', async () => {
  const tasks = ['a', 'b'].map(id => ({ id, workspaceId: id, accountId: id, selectedMode: 'browser_auto', scheduledAt: new Date(0) }));
  const stopped = new AbortController(), claimed = [], executed = [];
  let start, resume, released = 0;
  const started = new Promise(resolve => { start = resolve; });
  const claimGate = new Promise(resolve => { resume = resolve; });
  const service = new TaskDispatchService({ $queryRaw: async () => [{ now: new Date() }], publishTask: { findMany: async () => tasks } },
    { claim: async task => { claimed.push(task.id); start(); await claimGate;
      return { task, browserReservation: { release: async () => { released++; } } }; } },
    { submitClaim: async ({ task }) => { executed.push(task.id); } },
    { recoverExpiredClaims: async () => {} }, { dispatchScope: () => ({}) });
  const dispatching = service.dispatchDue({ concurrency: 2, signal: stopped.signal });
  await started;
  stopped.abort(); resume();
  assert.equal(await dispatching, 1);
  assert.deepEqual(claimed, ['a']);
  assert.deepEqual(executed, ['a']);
  assert.equal(released, 1);
});

test('执行器异常也释放浏览器预约和并发计数', async () => {
  const task = { id: 'task', workspaceId: 'ws', accountId: 'account', selectedMode: 'browser_auto', scheduledAt: new Date(0) };
  let releases = 0, active = 0;
  const service = new TaskDispatchService({ $queryRaw: async () => [{ now: new Date() }], publishTask: { findMany: async () => [task] } },
    { claim: async task => ({ task, browserReservation: { release: async () => { releases++; } } }) },
    { submitClaim: async () => { throw new Error('executor failed'); } },
    { recoverExpiredClaims: async () => {} }, { dispatchScope: () => ({}) });
  service.logger = { error() {} };
  assert.equal(await service.dispatchDue({ onActiveChange: delta => { active += delta; } }), 1);
  assert.equal(releases, 1);
  assert.equal(active, 0);
});
