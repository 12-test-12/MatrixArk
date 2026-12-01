import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { NestFactory } from '@nestjs/core';
import cookieParser from 'cookie-parser';
import sharp from 'sharp';

const gate = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
async function until(check, message) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(20);
  }
  assert.fail(message);
}

test('隔离数据库：50 任务混合派发、候选推进、同账号串行和退出恢复', async (t) => {
  assert(process.env.DATABASE_URL && /^\/matrixark_upgrade_test(?:_[a-f0-9]{24})?$/.test(new URL(process.env.DATABASE_URL).pathname)
    && process.env.STORAGE_LOCAL_DIR, 'Use infra/ci/check-database.sh');
  Object.assign(process.env, { REGISTRATION_ENABLED: 'true', BILIBILI_OFFICIAL_ENABLED: 'true',
    BILIBILI_CLIENT_ID: 'fairness-fixture', BILIBILI_CLIENT_SECRET: 'fairness-fixture-secret',
    BILIBILI_CREDENTIALS_KEY: 'a'.repeat(64), NOTIFICATION_CREDENTIALS_KEY: '' });
  const { AppModule } = await import('../dist/app.module.js');
  const { WorkerModule } = await import('../dist/worker/worker.module.js');
  const { PrismaService } = await import('../dist/prisma/prisma.service.js');
  const { TaskDispatchService } = await import('../dist/tasks/dispatch/task-dispatch.service.js');
  const { TaskClaimService } = await import('../dist/tasks/dispatch/task-claim.service.js');
  const { TaskExecutorService } = await import('../dist/tasks/dispatch/task-executor.service.js');
  const { TaskLeaseService } = await import('../dist/tasks/dispatch/task-lease.service.js');
  const { TaskPlatformService } = await import('../dist/tasks/infrastructure/task-platform.service.js');
  const { encryptBilibiliCredentials } = await import('../dist/accounts/publish-account.js');
  const { BilibiliAdapter } = await import('@matrixark/adapters');
  const api = await NestFactory.create(AppModule, { logger: ['error'] });
  t.after(() => api.close());
  api.setGlobalPrefix('api');
  api.use(cookieParser());
  await api.listen(0, '127.0.0.1');
  const peer = await NestFactory.createApplicationContext(WorkerModule, { logger: ['error'] });
  t.after(() => peer.close());
  const prisma = api.get(PrismaService), reports = [];
  const base = `http://127.0.0.1:${api.getHttpServer().address().port}/api`;
  let cookie;
  async function call(path, body, status = 201, method = 'POST') {
    const headers = cookie ? { cookie } : {};
    if (body !== undefined && !(body instanceof FormData)) headers['content-type'] = 'application/json';
    const response = await fetch(base + path, { method, headers,
      body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body) });
    const data = await response.json();
    assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}`);
    return { data, cookie: response.headers.getSetCookie()[0]?.split(';')[0] };
  }
  const registered = await call('/auth/register', { name: 'Fairness owner', email: 'fairness-owner@example.test', password: 'fixture-password' });
  cookie = registered.cookie;
  const ownerId = registered.data.user.id;
  const png = await sharp({ create: { width: 640, height: 960, channels: 3, background: '#4839b9' } }).png().toBuffer();
  async function workspace(name) {
    return prisma.workspace.create({ data: { name, memberships: { create: { userId: ownerId, role: 'owner' } } } });
  }
  async function versions(ws, name, platforms = ['xiaohongshu']) {
    const prefix = `/workspaces/${ws.id}`;
    const { data: draft } = await call(prefix + '/manuscripts', { title: name, body: '隔离调度测试正文'.repeat(50), tags: [] });
    const form = new FormData();
    form.set('file', new Blob([png], { type: 'image/png' }), 'fixture.png');
    await call(`${prefix}/manuscripts/${draft.id}/assets`, form);
    const { data: generated } = await call(`${prefix}/manuscripts/${draft.id}/generate`, { platforms });
    const result = [];
    for (let variant of generated) {
      if (variant.platform === 'bilibili') {
        const { data } = await call(`${prefix}/variants/${variant.id}`,
          { platformFields: { category: 100, summary: '调度摘要'.repeat(60) } }, 200, 'PATCH');
        variant = data.variant;
      }
      await call(`${prefix}/variants/${variant.id}/confirm`, {});
      result.push(variant);
    }
    return result;
  }
  async function accounts(ws, count, mixed = false) {
    return prisma.channelAccount.createManyAndReturn({ data: Array.from({ length: count }, (_, i) => {
      const official = mixed && i % 2 === 1;
      const identity = { id: randomUUID(), workspaceId: ws.id, externalId: `fairness-${randomUUID()}` };
      return { ...identity, displayName: `Fixture ${i} ${identity.id.slice(0, 8)}`, platform: official ? 'bilibili' : 'xiaohongshu',
        channelKind: official ? 'official' : 'manual', accessMethod: official ? 'oauth' : 'qr_login',
        authStatus: 'active', authCheckedAt: new Date(),
        ...(official ? { authScope: ['USER_INFO', 'ATC_BASE', 'ATC_DATA'], authExpiresAt: new Date(Date.now() + 3_600_000),
          credentialsUpdatedAt: new Date(), ...encryptBilibiliCredentials(identity, 'fairness-token') } : {}),
      };
    }) });
  }
  async function schedule(ws, variants, targets, at = new Date(Date.now() - 5_000)) {
    const { data } = await call(`/workspaces/${ws.id}/tasks`, { variantIds: variants.map(v => v.id),
      accountIds: targets.map(a => a.id), scheduledAt: at.toISOString(),
      accountModes: Object.fromEntries(targets.map(a => [a.id, a.channelKind === 'official' ? 'official_api' : 'manual_handoff'])) });
    return data.items;
  }
  function dispatch(ws, context = api) {
    const platforms = context.get(TaskPlatformService);
    return new TaskDispatchService(context.get(PrismaService), context.get(TaskClaimService), context.get(TaskExecutorService),
      context.get(TaskLeaseService), { dispatchScope: () => ({ ...platforms.dispatchScope(), workspaceId: ws.id }) });
  }
  async function record(name, ws, startedAt, extra = {}) {
    const rows = await prisma.publishTask.findMany({ where: { workspaceId: ws.id }, include: {
      result: true, events: { where: { kind: { in: ['claimed', 'result', 'handed_off', 'late_receipt'] } }, orderBy: { id: 'asc' } },
    } });
    const tasks = rows.map(row => ({ taskId: row.id, accountId: row.accountId, state: row.status, attempts: row.attempts,
      scheduledAt: row.scheduledAt, claimedAt: row.claimedAt, handedOffAt: row.handedOffAt,
      submittedAt: row.events.find(e => e.toStatus === 'submitted')?.createdAt ?? null,
      resultRecordedAt: row.result?.recordedAt ?? null,
      waitMs: row.claimedAt && row.claimedAt.getTime() >= startedAt ? row.claimedAt.getTime() - startedAt : null,
      plannedDelayMs: row.claimedAt ? row.claimedAt.getTime() - row.scheduledAt.getTime() : null,
      executionMs: row.claimedAt && (row.result?.recordedAt || row.handedOffAt)
        ? Math.max(0, (row.result?.recordedAt ?? row.handedOffAt).getTime() - row.claimedAt.getTime()) : null,
      claimCount: row.events.filter(e => e.kind === 'claimed').length,
      lateReceiptCount: row.events.filter(e => e.kind === 'late_receipt').length,
    }));
    const waits = tasks.map(row => row.waitMs).filter(value => value !== null).sort((a, b) => a - b);
    const percentile = p => waits[Math.max(0, Math.ceil(waits.length * p) - 1)] ?? null;
    const summary = { name, total: tasks.length, waitSamples: waits.length, p50WaitMs: percentile(.5), p95WaitMs: percentile(.95),
      p99WaitMs: percentile(.99), unknown: tasks.filter(row => row.state === 'unknown').length,
      duplicateClaims: tasks.filter(row => row.claimCount > 1).length, ...extra };
    reports.push({ summary, tasks });
    console.log(JSON.stringify(summary));
  }

  await t.test('50 个混合任务由两个 Worker 竞争，慢任务不挡其他 49 条，超时只记待核实', async (phase) => {
    const ws = await workspace('Mixed fairness'), variants = await versions(ws, 'Mixed', ['xiaohongshu', 'bilibili']);
    const targets = await accounts(ws, 50, true), tasks = await schedule(ws, variants, targets);
    const official = targets.filter(a => a.channelKind === 'official'), slow = gate(), entered = gate();
    const slowId = official[0].id, timeoutId = official[1].id;
    await prisma.publishTask.updateMany({ where: { workspaceId: ws.id, accountId: slowId }, data: { scheduledAt: new Date(Date.now() - 10_000) } });
    const submitted = new Map();
    let active = 0, maximum = 0;
    phase.mock.method(BilibiliAdapter.prototype, 'publish', async input => {
      submitted.set(input.account.id, (submitted.get(input.account.id) ?? 0) + 1);
      assert.equal(await input.beforeSubmit(), true);
      active++;
      maximum = Math.max(maximum, active);
      try {
        if (input.account.id === slowId) { entered.resolve(); await slow.promise; }
        else await delay(15);
        if (input.account.id === timeoutId) throw new Error('fixture platform timeout');
        return { status: 'submitted', remoteId: String(500000 + official.findIndex(a => a.id === input.account.id)) };
      } finally { active--; }
    });
    const first = dispatch(ws), second = dispatch(ws, peer), startedAt = Date.now();
    const usage = Array.from({ length: 2 }, () => ({ active: 0, maximum: 0, activeSlotMs: 0, lastAt: startedAt, events: [] }));
    const track = index => delta => {
      const state = usage[index], now = Date.now();
      state.activeSlotMs += state.active * (now - state.lastAt);
      state.lastAt = now;
      state.active += delta;
      state.maximum = Math.max(state.maximum, state.active);
      state.events.push({ at: now, active: state.active });
      assert.ok(state.active >= 0 && state.active <= 4);
    };
    const running = Promise.all([first.dispatchDue({ concurrency: 4, leaseRenewIntervalMs: 50, onActiveChange: track(0) }),
      second.dispatchDue({ concurrency: 4, leaseRenewIntervalMs: 50, onActiveChange: track(1) })]);
    try {
      await Promise.race([entered.promise, delay(10_000).then(() => assert.fail('慢任务未开始'))]);
      await until(async () => await prisma.publishTask.count({ where: { workspaceId: ws.id,
        status: { in: ['handed_off', 'submitted', 'unknown'] } } }) === 49, '慢任务持有执行位时，其他 49 条必须完成交接或返回结果');
      assert.equal(active, 1);
    } finally { slow.resolve(); }
    assert.equal((await running).reduce((a, b) => a + b, 0), 50);
    assert.equal(maximum > 1 && maximum <= 8, true);
    assert.equal(submitted.size, 25);
    assert.ok([...submitted.values()].every(count => count === 1));
    const stored = await prisma.publishTask.findMany({ where: { id: { in: tasks.map(row => row.id) } }, include: { result: true } });
    assert.equal(stored.filter(row => row.status === 'handed_off').length, 25);
    assert.equal(stored.filter(row => row.status === 'submitted').length, 24);
    assert.equal(stored.filter(row => row.status === 'unknown').length, 1);
    assert.ok(stored.every(row => row.attempts === 1 && !row.leaseId));
    assert.equal(await first.dispatchDue(), 0, '未知与已受理任务不能自动重发');
    const finishedAt = Date.now();
    await record('mixed-50-two-workers', ws, startedAt, { maxAdapterConcurrency: maximum,
      automaticSlotUsage: usage.map(state => ({ maximum: state.maximum, activeSlotMs: state.activeSlotMs,
        idleSlotMs: 4 * (finishedAt - startedAt) - state.activeSlotMs, events: state.events })),
      duplicateSubmissions: [...submitted.values()].filter(count => count > 1).length,
      slowGate: 'released after other 49 results; no artificial 60-second sleep' });
  });

  await t.test('前 50 条被人工交接阻塞时，第 51 条仍可领取', async () => {
    const ws = await workspace('Blocked candidates');
    const variants = [...await versions(ws, 'Blocked v1'), ...await versions(ws, 'Blocked v2')];
    const targets = await accounts(ws, 50), service = dispatch(ws);
    await schedule(ws, variants, targets);
    assert.equal(await service.dispatchDue(), 50);
    assert.equal(await prisma.publishTask.count({ where: { workspaceId: ws.id, status: 'scheduled' } }), 50);
    const ready = await accounts(ws, 1), next = await schedule(ws, [variants[0]], ready, new Date(Date.now() - 1_000));
    const startedAt = Date.now();
    assert.equal(await service.dispatchDue(), 1);
    assert.equal((await prisma.publishTask.findUniqueOrThrow({ where: { id: next[0].id } })).status, 'handed_off');
    assert.equal(await prisma.publishTask.count({ where: { workspaceId: ws.id, status: 'scheduled' } }), 50);
    await record('blocked-first-50', ws, startedAt, { blockedReason: 'account has an unfinished manual handoff' });
  });

  await t.test('10 个账号各 5 个不同已审版本，同账号分轮串行且无重复交接', async () => {
    const ws = await workspace('Account serial queue'), variants = [];
    for (let i = 0; i < 5; i++) variants.push(...await versions(ws, `Serial ${i}`));
    const targets = await accounts(ws, 10), service = dispatch(ws);
    await schedule(ws, variants, targets);
    const startedAt = Date.now();
    for (let round = 0; round < 5; round++) {
      assert.equal(await service.dispatchDue(), 10);
      const active = await prisma.publishTask.findMany({ where: { workspaceId: ws.id, status: 'handed_off' } });
      assert.equal(active.length, 10);
      assert.equal(new Set(active.map(row => row.accountId)).size, 10);
      for (const task of active) await call(`/workspaces/${ws.id}/tasks/${task.id}/result`,
        { state: 'published', remoteUrl: `https://example.test/work/${task.id}` }, 200);
    }
    assert.equal(await prisma.publishTask.count({ where: { workspaceId: ws.id, status: 'published', attempts: 1 } }), 50);
    await record('10-accounts-5-versions', ws, startedAt);
  });

  await t.test('退出停止新领取；旧实例租约过期后的迟到回执不能触发重复投稿', async (phase) => {
    const ws = await workspace('Shutdown recovery'), variants = await versions(ws, 'Recovery', ['bilibili']);
    const targets = await accounts(ws, 4, true), official = targets.filter(a => a.channelKind === 'official');
    const tasks = await schedule(ws, variants, official), slow = gate(), entered = gate(), stop = new AbortController();
    let submitted = 0;
    phase.mock.method(BilibiliAdapter.prototype, 'publish', async input => {
      assert.equal(await input.beforeSubmit(), true);
      submitted++;
      entered.resolve();
      await slow.promise;
      return { status: 'submitted', remoteId: '900001' };
    });
    const old = dispatch(ws), next = dispatch(ws, peer), startedAt = Date.now();
    const running = old.dispatchDue({ concurrency: 1, leaseRenewIntervalMs: 0, signal: stop.signal });
    try {
      await Promise.race([entered.promise, delay(10_000).then(() => assert.fail('退出场景未领取任务'))]);
      stop.abort();
      const claimed = await prisma.publishTask.findFirstOrThrow({ where: { workspaceId: ws.id, status: 'dispatching' } });
      await prisma.publishTask.update({ where: { id: claimed.id }, data: { leaseExpiresAt: new Date(Date.now() - 1000) } });
      assert.equal(await peer.get(TaskLeaseService).recoverExpiredClaims(), 1);
      assert.equal((await prisma.publishTask.findUniqueOrThrow({ where: { id: claimed.id } })).status, 'unknown');
    } finally { slow.resolve(); }
    assert.equal(await running, 1);
    assert.equal(submitted, 1);
    assert.equal(await prisma.taskEvent.count({ where: { workspaceId: ws.id, kind: 'late_receipt' } }), 1);
    assert.equal(await prisma.publishTask.count({ where: { workspaceId: ws.id, status: 'scheduled' } }), tasks.length - 1);
    assert.equal(await next.dispatchDue({ concurrency: 1 }), 1);
    assert.equal(submitted, 2);
    assert.equal(await next.dispatchDue(), 0);
    await record('shutdown-expired-lease', ws, startedAt, { totalSubmissions: submitted });
  });

  await writeFile(join(process.env.STORAGE_LOCAL_DIR, 'worker-fairness-metrics.json'), JSON.stringify(reports, null, 2));
});
