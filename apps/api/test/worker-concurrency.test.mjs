import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

process.env.DATABASE_URL ??= 'postgresql://fixture@127.0.0.1/matrixark_worker_test';
process.env.SANDBOX_CHANNEL ??= 'false';

const { runBounded } = await import('../dist/worker/concurrency.js');
const { WorkerModule } = await import('../dist/worker/worker.module.js');
const { TaskDispatchService } = await import('../dist/tasks/dispatch/task-dispatch.service.js');

const gate = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
const candidates = count => Array.from({ length: count }, (_, index) => ({
  id: String(index).padStart(3, '0'), workspaceId: 'ws', accountId: `account-${index}`, variantId: `variant-${index}`,
  scheduledAt: new Date('2026-12-01T00:00:00Z'), variant: { manuscriptId: `manuscript-${index}` },
}));
function dispatcher(rows, claim, execute) {
  const prisma = { $queryRaw: async () => [{ now: new Date() }], publishTask: { findMany: async ({ where, take }) => {
    const after = where.AND?.flatMap(condition => condition.OR ?? []).find(condition => condition.id?.gt);
    return rows.filter(row => !after || row.scheduledAt > after.scheduledAt
      || (row.scheduledAt.getTime() === after.scheduledAt.getTime() && row.id > after.id.gt)).slice(0, take);
  } } };
  return new TaskDispatchService(prisma, { claim }, { submitClaim: execute },
    { recoverExpiredClaims: async () => {} }, { dispatchScope: () => ({}) });
}

test('最早 50 条领取受阻时继续扫描，第 51 条及之后的可执行任务仍能派发', async () => {
  const rows = candidates(62), seen = [];
  const service = dispatcher(rows, async row => {
    seen.push(row.id);
    return Number(row.id) >= 60;
  });
  assert.equal(await service.dispatchDue({ concurrency: 4 }), 2);
  assert.equal(seen.length, 62);
  assert.equal(new Set(seen).size, 62, '每轮向后推进，不重复扫描受阻候选');
});

test('慢任务未结束时，空闲执行位继续领取下一条，且不提前领取超过并发数', async () => {
  const slow = gate(), fifth = gate(), initial = gate(), rows = candidates(5);
  let active = 0, maximum = 0, slowFinished = false;
  const service = dispatcher(rows, async row => {
    active++;
    maximum = Math.max(maximum, active);
    if (active === 4) initial.resolve();
    return { task: row };
  }, async ({ task }) => {
    try {
      if (task.id === '000') { await slow.promise; slowFinished = true; }
      else await initial.promise;
      if (task.id === '004') fifth.resolve();
    } finally { active--; }
  });
  const running = service.dispatchDue({ concurrency: 4 });
  try {
    await Promise.race([fifth.promise, delay(500).then(() => { throw new Error('空闲执行位被慢任务阻塞'); })]);
    assert.equal(slowFinished, false);
    assert.equal(maximum, 4);
  } finally { slow.resolve(); await running; }
});

test('每轮成功派发最多 50 条，扫描阻塞项不占派发额度', async () => {
  let submitted = 0;
  const service = dispatcher(candidates(80), async row => ({ task: row }), async () => { submitted++; });
  assert.equal(await service.dispatchDue({ concurrency: 4 }), 50);
  assert.equal(submitted, 50);
});

test('最后一个预占额度领取受阻后，不能丢弃其他执行位已读出的候选', async () => {
  const seen = [];
  const service = dispatcher(candidates(51), async row => {
    seen.push(row.id);
    if (row.id === '048') { await new Promise(setImmediate); return false; }
    return true;
  });
  assert.equal(await service.dispatchDue({ concurrency: 4 }), 50);
  assert.ok(seen.includes('050'), '领取受阻返还额度后，第 51 条应在本轮派发');
  assert.equal(new Set(seen).size, seen.length);
});

test('同账号前一候选仍在校验时不丢弃后一候选，保留历史人工任务的领取规则', async () => {
  const rows = candidates(2), seen = [];
  rows[1].accountId = rows[0].accountId;
  const service = dispatcher(rows, async row => {
    seen.push(row.id);
    if (row.id === '000') { await delay(10); return false; }
    return true;
  });
  assert.equal(await service.dispatchDue({ concurrency: 2 }), 1);
  assert.deepEqual(seen.sort(), ['000', '001']);
});

test('领取失败先停止新领取并等待已领取任务完成，再向外层报告错误', async () => {
  const entered = gate(), failed = gate(), release = gate();
  let settled = false, completed = false;
  const service = dispatcher(candidates(3), async row => {
    if (row.id === '001') { await entered.promise; failed.resolve(); throw new Error('fixture claim failure'); }
    return { task: row };
  }, async () => { entered.resolve(); await release.promise; completed = true; });
  const running = service.dispatchDue({ concurrency: 2 });
  running.then(() => { settled = true; }, () => { settled = true; });
  try {
    await failed.promise;
    await delay(10);
    assert.equal(settled, false, '不能让外层提前开始下一轮并叠加执行位');
  } finally { release.resolve(); }
  await assert.rejects(running, /fixture claim failure/);
  assert.equal(completed, true);
});

test('退出信号停止新领取，已经领取的任务继续安全收尾', async () => {
  const controller = new AbortController(), claimed = [], executed = [];
  const service = dispatcher(candidates(10), async row => { claimed.push(row.id); return { task: row }; },
    async ({ task }) => { controller.abort(); executed.push(task.id); await delay(5); });
  const count = await service.dispatchDue({ concurrency: 2, signal: controller.signal });
  assert.ok(count > 0 && count <= 2);
  assert.deepEqual(executed.sort(), claimed.sort());
  assert.equal(await service.dispatchDue({ signal: controller.signal }), 0);
});

test('runBounded 严格限制最大并发数并保持结果顺序', async () => {
  let active = 0;
  let maxActive = 0;
  const results = await runBounded([10, 20, 30, 40, 50], 2, async (item, index) => {
    active++;
    maxActive = Math.max(maxActive, active);
    await delay(15);
    active--;
    return `${index}:${item}`;
  });
  assert.equal(maxActive, 2);
  assert.deepEqual(results, ['0:10', '1:20', '2:30', '3:40', '4:50']);
  assert.deepEqual(await runBounded([], 4, async () => 1), []);
});

test('WorkerModule 模块图中不包含任何 HTTP Controller', () => {
  const visited = new Set();
  const controllers = [];
  function walk(mod) {
    if (!mod || typeof mod !== 'function' || visited.has(mod)) return;
    visited.add(mod);
    const modControllers = Reflect.getMetadata('controllers', mod) ?? [];
    for (const ctrl of modControllers) controllers.push(ctrl.name);
    const imports = Reflect.getMetadata('imports', mod) ?? [];
    for (const imp of imports) walk(imp?.module ?? imp);
  }
  walk(WorkerModule);
  assert.deepEqual(controllers, []);
  assert.ok(visited.size >= 6);
});
