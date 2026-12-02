import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

process.env.DATABASE_URL = 'postgresql://fixture@127.0.0.1/matrixark_browser_receipts_test';
const require = createRequire(import.meta.url);
const { TaskReceiptService } = require('../dist/tasks/dispatch/task-receipt.service.js');
const { TasksController } = require('../dist/tasks/tasks.controller.js');
const { TasksService } = require('../dist/tasks/tasks.service.js');
const start = new Date('2026-12-02T10:00:00.000Z');
const ago = (ms) => new Date(start.getTime() - ms);

function task(id = 'task', patch = {}) {
  return { id, workspaceId: 'ws', accountId: 'account', selectedMode: 'browser_auto', executionChannel: 'manual',
    status: 'submitted', assigneeId: 'alice', claimedAt: ago(240_000), createdAt: ago(300_000), updatedAt: ago(180_000),
    leaseId: null, leaseExpiresAt: null, receiptCheckedAt: null, receiptNextCheckAt: null, receiptCheckError: null,
    receiptCheckLeaseId: null, receiptCheckLeaseExpiresAt: null,
    account: { id: 'account', archivedAt: null }, workspace: { trialOwnerId: null }, variant: { videoAssetId: null },
    result: { taskId: id, remoteId: `remote-${id}`, state: 'submitted', recordedAt: ago(180_000), note: '原回执' },
    events: [{ kind: 'result', toStatus: 'submitted', createdAt: ago(180_000) }], ...patch };
}

// Match Prisma predicates so missing CAS conditions fail the race tests.
function matches(row, where) {
  if (where === null || typeof where !== 'object' || where instanceof Date) {
    return row instanceof Date && where instanceof Date ? +row === +where : row === where;
  }
  return Object.entries(where).every(([key, value]) => {
    if (value === undefined) return true;
    if (key === 'AND') return value.every((part) => matches(row, part));
    if (key === 'OR') return value.some((part) => matches(row, part));
    if (key === 'in') return value.includes(row);
    if (key === 'not') return !matches(row, value);
    if (key === 'lte') return row !== null && row <= value;
    if (key === 'gt') return row !== null && row > value;
    return matches(row?.[key], value);
  });
}

function fixture(rows = [task()], query = async (_account, targets) => targets.map(({ taskId, remoteId }) => ({
  taskId, receipt: { status: 'under_review', remoteId },
}))) {
  let clock = start;
  const calls = [], events = [], notifications = [];
  const state = new Map(rows.map((row) => [row.id, structuredClone(row)]));
  const prisma = {
    $queryRaw: async (strings, ...values) => {
      if (strings.join('').includes('clock_timestamp')) return [{ now: clock }];
      // lockRows 把 workspaceId 与 Prisma.join 生成的 Sql 对象分开传值；取 join 的 values 作为行 id。
      const ids = values.flatMap((value) => value && typeof value === 'object' && Array.isArray(value.values)
        ? value.values : [value]);
      return ids.filter((id) => state.has(id)).map((id) => ({ id }));
    },
    $transaction: async (run) => run(prisma),
    publishTask: {
      findMany: async ({ where, take }) => [...state.values()].filter((row) => matches(row, where))
        .slice(0, take).map((row) => structuredClone(row)),
      findUniqueOrThrow: async ({ where }) => structuredClone(state.get(where.id)),
      updateMany: async ({ where, data }) => {
        const found = [...state.values()].filter((row) => matches(row, where));
        for (const row of found) Object.assign(row, structuredClone(data));
        return { count: found.length };
      },
      update: async ({ where, data }) => {
        const row = state.get(where.id);
        assert.ok(matches(row, where));
        Object.assign(row, structuredClone(data));
        return structuredClone(row);
      },
    },
    publishResult: { upsert: async ({ where, update }) => {
      const row = state.get(where.taskId);
      Object.assign(row.result, structuredClone(update));
      return row.result;
    } },
    taskEvent: { create: async ({ data }) => { events.push(data); return data; } },
  };
  const platforms = {
    receiptScope: () => ({ executionChannel: { in: ['official', 'sandbox'] } }),
    fetchStatus: async () => { throw new Error('Official fixture failed'); },
    fetchBrowserStatuses: async (...args) => { calls.push(args); return query(...args); },
  };
  const service = new TaskReceiptService(prisma, platforms, {
    enqueuePublishResult: async (...args) => notifications.push(args),
  });
  return { service, prisma, platforms, state, calls, events, notifications, setTime: (date) => { clock = date; } };
}

test('浏览器查询推进回执与通知；同状态只更新查询时间，重启仍按持久化时间等待', async () => {
  const f = fixture();
  assert.equal(await f.service.pollAutomaticResults(), 1);
  const row = f.state.get('task');
  assert.equal(row.status, 'under_review');
  assert.equal(row.result.state, 'under_review');
  assert.equal(f.notifications.length, 1);
  assert.equal(f.events.length, 1);
  assert.equal(+row.receiptCheckedAt, +start);
  assert.equal(+row.receiptNextCheckAt, +start + 120_000);
  assert.equal(row.receiptCheckLeaseId, null);
  const recordedAt = row.result.recordedAt;
  await f.service.pollAutomaticResults();
  assert.equal(f.calls.length, 1);
  f.setTime(new Date(+start + 120_000));
  const replica = new TaskReceiptService(f.prisma, f.platforms, {
    enqueuePublishResult: async () => assert.fail('相同状态不能重复通知'),
  });
  assert.equal(await replica.pollAutomaticResults(), 0);
  assert.equal(f.calls.length, 2);
  assert.equal(+row.result.recordedAt, +recordedAt);
  assert.equal(f.events.length, 1);
});

test('筛选排除首次不足2分钟、未来排队、有效租约、trial、归档、人工模式和缺作品号', async () => {
  const patches = [
    { result: { remoteId: 'recent', recordedAt: ago(119_999) } },
    { receiptNextCheckAt: new Date(+start + 1) },
    { receiptCheckLeaseId: 'busy', receiptCheckLeaseExpiresAt: new Date(+start + 1) },
    { workspace: { trialOwnerId: 'trial' } }, { account: { archivedAt: start } },
    { selectedMode: 'local_browser' }, { selectedMode: 'manual_handoff' },
    { result: { remoteId: null, recordedAt: ago(180_000) } }, { status: 'published' },
    { receiptCheckedAt: ago(60_000), receiptNextCheckAt: null },
  ];
  const f = fixture([...patches.map((patch, i) => task(`skip-${i}`, patch)), task('due')]);
  await f.service.pollAutomaticResults();
  assert.deepEqual(f.calls[0][1], [{ taskId: 'due', remoteId: 'remote-due', kind: 'article' }]);
});

test('整体查询与单条异常保持状态及回执，清除租约并按阶段退避，账号间不中断', async () => {
  for (const throwAll of [false, true]) {
    const f = fixture([task(), task('later', { accountId: 'other', account: { id: 'other', archivedAt: null },
      events: [{ createdAt: ago(900_000) }] })], async (account, targets) => {
      if (account.id === 'account') {
        if (throwAll) throw new Error('Cookie=secret https://example.test/?token=secret');
        return targets.map(({ taskId }) => ({ taskId, error: 'Cookie=secret' }));
      }
      return targets.map(({ taskId }) => ({ taskId, receipt: { status: 'submitted' } }));
    });
    const before = structuredClone(f.state.get('task').result);
    assert.equal(await f.service.pollAutomaticResults(), 0);
    const row = f.state.get('task');
    assert.deepEqual(row.result, before);
    assert.equal(row.status, 'submitted');
    assert.match(row.receiptCheckError, /查询失败/);
    assert.ok(!row.receiptCheckError.includes('secret'));
    assert.equal(row.receiptCheckLeaseId, null);
    assert.equal(+row.receiptNextCheckAt, +start + 120_000);
    assert.equal(+f.state.get('later').receiptNextCheckAt, +start + 600_000);
    assert.equal(f.calls.length, 2);
    assert.equal(f.events.length, 0);
    assert.equal(f.notifications.length, 0);
  }
});

test('回退状态、错作品号与无效状态均保留原回执', async () => {
  for (const receipt of [{ status: 'submitted' }, { status: 'published', remoteId: 'other-work' }, { status: 'handed_off' }]) {
    const f = fixture([task('task', { status: 'under_review' })], async () => [{ taskId: 'task', receipt }]);
    const before = structuredClone(f.state.get('task').result);
    assert.equal(await f.service.pollAutomaticResults(), 0);
    const row = f.state.get('task');
    assert.equal(row.status, 'under_review');
    assert.deepEqual(row.result, before);
    assert.ok(row.receiptCheckError);
    assert.equal(f.notifications.length, 0);
  }
});

test('过期租约、接管token、人工核对与相同状态的新回执都让旧查询结果失效', async () => {
  for (const change of [
    (f) => f.setTime(new Date(+start + 120_000)),
    (f) => { f.state.get('task').receiptCheckLeaseId = 'another-worker'; },
    (f) => { f.state.get('task').status = 'published'; },
    (f) => { f.state.get('task').result.remoteId = 'corrected-work'; },
    (f) => { f.state.get('task').result.recordedAt = start; },
  ]) {
    const f = fixture([task()], async () => {
      const lease = f.state.get('task');
      assert.match(lease.receiptCheckLeaseId, /^[0-9a-f-]{36}$/);
      assert.equal(+lease.receiptCheckLeaseExpiresAt, +start + 120_000);
      change(f);
      return [{ taskId: 'task', receipt: { status: 'failed' } }];
    });
    assert.equal(await f.service.pollAutomaticResults(), 0);
    const row = f.state.get('task');
    assert.equal(row.result.state, 'submitted');
    assert.equal(row.receiptCheckedAt, null);
    assert.equal(f.notifications.length, 0);
    assert.equal(f.events.length, 0);
  }
});

test('两Worker竞争仅一个取得token，过期租约可重新占用', async () => {
  const f = fixture([task('task', { receiptCheckLeaseId: 'expired', receiptCheckLeaseExpiresAt: ago(1) })]);
  const replica = new TaskReceiptService(f.prisma, f.platforms, {
    enqueuePublishResult: async () => assert.fail('竞争失败的Worker不应写回'),
  });
  assert.deepEqual((await Promise.all([f.service.pollAutomaticResults(), replica.pollAutomaticResults()])).sort(), [0, 1]);
  assert.equal(f.calls.length, 1);
  assert.equal(f.state.get('task').receiptCheckLeaseId, null);
});

test('首次受理审计锚定24小时，状态回执刷新不延长自动查询，超龄可手动再查一次', async () => {
  const f = fixture([task('task', { events: [{ createdAt: ago(86_400_000) }],
    receiptNextCheckAt: ago(1), result: { state: 'submitted', remoteId: 'remote-task', recordedAt: ago(1) } })]);
  const row = f.state.get('task');
  await f.service.pollAutomaticResults();
  assert.equal(f.calls.length, 0);
  assert.equal(row.receiptNextCheckAt, null);
  assert.match(row.receiptCheckError, /24 小时/);
  f.setTime(new Date(+start + 31_000));
  await f.service.queueReceiptCheck('ws', 'task', 'alice', 'operator');
  assert.equal(f.calls.length, 0, 'API只排队，不打开浏览器');
  await f.service.pollAutomaticResults();
  assert.equal(f.calls.length, 1);
  assert.equal(row.status, 'under_review');
  assert.equal(row.receiptNextCheckAt, null);
  assert.match(row.receiptCheckError, /24 小时/);
  f.setTime(new Date(+start + 900_000));
  await f.service.pollAutomaticResults();
  assert.equal(f.calls.length, 1);
});

test('官方轮询出错也执行浏览器轮询，官方仍通过原fetchStatus查询', async () => {
  const f = fixture([task(), task('official', { executionChannel: 'official', selectedMode: 'official_api' })]);
  await assert.rejects(() => f.service.pollAutomaticResults(), /Official fixture failed/);
  assert.equal(f.calls.length, 1);
  assert.equal(f.state.get('task').status, 'under_review');
});

test('手动排队复用执行人权限、拒绝不适用任务、有效租约与30秒内查询，并记录actor审计', async () => {
  for (const [user, role, allowed] of [
    ['alice', 'operator', true], ['bob', 'operator', false], ['alice', 'viewer', false],
    ['alice', 'reviewer', false], ['manager', 'owner', true], ['manager', 'editor', true],
  ]) {
    const f = fixture();
    if (allowed) {
      assert.deepEqual(await f.service.queueReceiptCheck('ws', 'task', user, role), { id: 'task', receiptNextCheckAt: start });
      assert.equal(f.events.length, 1);
      assert.equal(f.events[0].kind, 'note');
      assert.equal(f.events[0].actorId, user);
      assert.equal(f.calls.length, 0);
      assert.equal(f.state.get('task').result.state, 'submitted');
    } else {
      await assert.rejects(() => f.service.queueReceiptCheck('ws', 'task', user, role), (error) => error.getStatus() === 403);
      assert.equal(f.events.length, 0);
    }
  }
  for (const patch of [
    { selectedMode: 'local_browser' }, { executionChannel: 'official' }, { status: 'unknown' },
    { result: { remoteId: null } }, { workspace: { trialOwnerId: 'trial' } }, { account: { archivedAt: start } },
    { receiptCheckLeaseId: 'busy', receiptCheckLeaseExpiresAt: new Date(+start + 1) },
    { receiptCheckedAt: ago(29_999) },
  ]) {
    const f = fixture([task('task', patch)]);
    await assert.rejects(() => f.service.queueReceiptCheck('ws', 'task', 'alice', 'operator'), (error) => error.getStatus() === 409);
    assert.equal(f.events.length, 0);
  }
  const f = fixture([task('task', { receiptCheckedAt: ago(30_000) })]);
  await f.service.queueReceiptCheck('ws', 'task', 'alice', 'operator');
  await assert.rejects(() => f.service.queueReceiptCheck('ws', 'missing', 'alice', 'operator'), (error) => error.getStatus() === 404);
});

test('Controller检查task:result并转发身份，TasksService包装转发不执行浏览器', () => {
  const calls = [];
  const receipts = { queueReceiptCheck: (...args) => { calls.push(args); return 'queued'; } };
  const service = new TasksService(null, null, null, null, null, receipts, null);
  const controller = new TasksController(service);
  assert.equal(controller.queueReceiptCheck('operator', { id: 'alice' }, 'ws', 'task'), 'queued');
  assert.deepEqual(calls, [['ws', 'task', 'alice', 'operator']]);
  assert.throws(() => controller.queueReceiptCheck('viewer', { id: 'alice' }, 'ws', 'task'), (error) => error.getStatus() === 403);
  assert.equal(calls.length, 1);
  assert.equal(Reflect.getMetadata('path', controller.queueReceiptCheck), ':id/receipt-check');
  assert.equal(Reflect.getMetadata('__httpCode__', controller.queueReceiptCheck), 200);
});

test('每次最多10条，按账号串行批量查询，视频与文章分别传kind', async () => {
  let active = 0;
  const rows = Array.from({ length: 12 }, (_, i) => task(`t${i}`, {
    accountId: `a${i % 2}`, account: { id: `a${i % 2}`, archivedAt: null },
    variant: { videoAssetId: i % 2 ? 'video' : null },
  }));
  const f = fixture(rows, async (_account, targets) => {
    assert.equal(active++, 0);
    await Promise.resolve();
    active--;
    return targets.map(({ taskId }) => ({ taskId, receipt: { status: 'published' } }));
  });
  assert.equal(await f.service.pollAutomaticResults(), 10);
  assert.equal(f.calls.length, 2);
  assert.ok(f.calls[0][1].every((target) => target.kind === 'article'));
  assert.ok(f.calls[1][1].every((target) => target.kind === 'video'));
  assert.ok([...f.state.values()].slice(0, 10).every((row) => row.receiptNextCheckAt === null));
});
