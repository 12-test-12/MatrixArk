import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { NestFactory } from '@nestjs/core';
import cookieParser from 'cookie-parser';

const gate = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

test('隔离数据库：自动内容计划生产、额度、恢复和人工发布边界', { timeout: 60_000 }, async t => {
  assert(process.env.DATABASE_URL && new URL(process.env.DATABASE_URL).pathname === '/matrixark_upgrade_test'
    && process.env.STORAGE_LOCAL_DIR, 'Use infra/ci/check-database.sh with isolated storage');
  Object.assign(process.env, { REGISTRATION_ENABLED: 'true', SANDBOX_CHANNEL: 'false', BILIBILI_OFFICIAL_ENABLED: 'false' });
  const { AppModule } = await import('../dist/app.module.js');
  const { WorkerModule } = await import('../dist/worker/worker.module.js');
  const { PrismaService } = await import('../dist/prisma/prisma.service.js');
  const { AutomationService } = await import('../dist/automation/automation.service.js');
  const { TopicAiService } = await import('../dist/content/topic-ai.service.js');
  const { TaskCommandService } = await import('../dist/tasks/application/task-command.service.js');
  const { TaskPlatformService } = await import('../dist/tasks/infrastructure/task-platform.service.js');
  const { TaskDispatchService } = await import('../dist/tasks/dispatch/task-dispatch.service.js');
  const { publishableVariant } = await import('../dist/tasks/domain/task-policy.js');
  const api = await NestFactory.create(AppModule, { logger: ['error'] });
  t.after(() => api.close());
  api.setGlobalPrefix('api'); api.use(cookieParser());
  await api.listen(0, '127.0.0.1');
  const peer = await NestFactory.createApplicationContext(WorkerModule, { logger: ['error'] });
  t.after(() => peer.close());
  const db = api.get(PrismaService), service = api.get(AutomationService), worker = peer.get(AutomationService);
  const base = `http://127.0.0.1:${api.getHttpServer().address().port}/api`;
  let cookie;
  async function call(path, body, status = 201, method = 'POST') {
    const response = await fetch(base + path, { method, headers: { ...(cookie && { cookie }),
      ...(body !== undefined && { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await response.json();
    assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}`);
    return { data, cookie: response.headers.getSetCookie()[0]?.split(';')[0] };
  }
  const registration = await call('/auth/register', { name: 'Automation fixture', email: 'automation-fixture@example.test', password: 'fixture-password' });
  cookie = registration.cookie;
  const userId = registration.data.user.id;
  let calls = 0, generator;
  const description = '公开说明：这个工具可以按来源保存笔记。使用时先选择资料，再整理标题与摘要。本文只介绍上述已知操作，不推断额外效果。';
  const draft = { suitable: true, reason: '来源提供了可整理的操作说明', quotes: ['这个工具可以按来源保存笔记'],
    manuscript: { title: '整理资料的基本步骤', body: description, tags: ['笔记'] },
    bilibili: { title: '按来源整理笔记', body: description, tags: ['笔记'] } };
  const generate = async (...args) => { calls++; return generator ? generator(...args) : { model: 'fixture-model', data: draft }; };
  // All AI work is stubbed, and no Worker loops or notification delivery are started.
  api.get(TopicAiService).generateJson = generate;
  peer.get(TopicAiService).generateJson = generate;
  async function fixture(overrides = {}) {
    const ws = await db.workspace.create({ data: { name: 'Automation test ' + randomUUID(), memberships: { create: { userId, role: 'owner' } } } });
    const source = await db.topicSource.create({ data: { workspaceId: ws.id, provider: 'rss', target: 'https://example.test/feed' } });
    const account = await db.channelAccount.create({ data: { workspaceId: ws.id, platform: 'bilibili', channelKind: 'manual',
      displayName: 'Fixture account', accessMethod: 'qr_login', externalId: 'bili-web-uid:123456', authStatus: 'active', authCheckedAt: new Date() } });
    await db.topicAiSetting.create({ data: { workspaceId: ws.id, provider: 'ollama', keyCiphertext: 'unused-fixture' } });
    const work = await db.topicWork.create({ data: { workspaceId: ws.id, platform: 'rss', externalId: randomUUID(), description,
      mediaType: 'text', sourceUrl: 'https://example.test/article', origin: 'feed', matches: {
        create: { sourceId: source.id, field: 'title', excerpt: description, seenAt: new Date() },
      } } });
    const input = { name: '自动图文', goal: '整理可核查的笔记操作说明', sourceId: source.id, accountIds: [account.id],
      dailyLimit: 3, intervalMinutes: 30, blockedWords: [], mode: 'manual_handoff', ...overrides };
    const path = `/workspaces/${ws.id}/automation`;
    const plan = (await call(path + '/plans', input)).data;
    return { ws, source, account, work, input, path, plan };
  }
  const enable = async f => { await call(`${f.path}/plans/${f.plan.id}`, { enabled: true }, 200, 'PATCH'); };
  const latest = f => db.automationRun.findFirstOrThrow({ where: { planId: f.plan.id }, include: { steps: true }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
  const pause = f => service.switchPlan(f.ws.id, f.plan.id, userId, false);

  await t.test('默认暂停、工作室隔离和负责人权限', async () => {
    const f = await fixture();
    assert.equal(f.plan.enabled, false);
    const before = calls;
    await service.runDue();
    assert.equal(calls, before);
    assert.equal(await db.automationRun.count({ where: { planId: f.plan.id } }), 0);
    const other = await fixture();
    await call(f.path + '/plans', { ...f.input, accountIds: [other.account.id] }, 409);
    await call(f.path + '/plans', { ...f.input, sourceId: other.source.id }, 409);
    await db.membership.update({ where: { userId_workspaceId: { userId, workspaceId: f.ws.id } }, data: { role: 'editor' } });
    await call(f.path + '/plans', undefined, 403, 'GET');
    await call(`${f.path}/plans/${f.plan.id}`, { enabled: true }, 403, 'PATCH');
    await db.membership.update({ where: { userId_workspaceId: { userId, workspaceId: f.ws.id } }, data: { role: 'owner' } });
  });

  await t.test('两个 Worker 不重复生产，生成封面、审批和仅人工任务', async () => {
    const f = await fixture(); await enable(f);
    const before = calls;
    await Promise.all([service.runDue(), worker.runDue()]);
    const run = await latest(f);
    assert.equal(run.status, 'ready');
    assert.equal(calls, before + 1);
    assert.deepEqual(run.steps.map(step => step.key).sort(), ['cover', 'generate', 'materialize']);
    const variant = await db.variant.findUniqueOrThrow({ where: { id: run.variantId }, include: publishableVariant });
    assert.equal(variant.approval.source, 'policy');
    assert.equal(variant.approval.policy.enabledById, userId);
    assert.equal(variant.modelName, 'fixture-model');
    const task = await db.publishTask.findUniqueOrThrow({ where: { id: run.taskIds[0] } });
    assert.equal(task.requiresHumanPublish, true);
    assert.equal(task.selectedMode, 'manual_handoff');
    assert.equal(task.status, 'scheduled');
    const listed = (await call(f.path + '/runs?planId=' + f.plan.id, undefined, 200, 'GET')).data;
    assert.equal(listed[0].id, run.id);
    assert.equal(listed[0].steps.length, 3);
    assert.equal('output' in listed[0].steps[0], false, '轮询不返回完整模型产物');
    const manuscriptDetail = (await call(`/workspaces/${f.ws.id}/manuscripts/${run.manuscriptId}`, undefined, 200, 'GET')).data;
    assert.equal(manuscriptDetail.variants[0].approval.source, 'policy');
    const asset = await db.asset.findFirstOrThrow({ where: { manuscriptId: run.manuscriptId } });
    assert.equal(asset.mimeType, 'image/png');
    assert.equal(asset.width, 1200);
    await assert.rejects(db.publishTask.update({ where: { id: task.id }, data: { selectedMode: 'official_api' } }));
    await assert.rejects(db.publishTask.update({ where: { id: task.id }, data: { requiresHumanPublish: false } }));
    await assert.rejects(db.$executeRaw`UPDATE "Approval" SET source = 'human', policy = NULL WHERE "variantId" = ${variant.id}`,
      /Approval source and policy are immutable/);
    assert.throws(() => api.get(TaskPlatformService).requireAvailableAccount(f.account, variant, new Date(), false, 'official_api'), /人工最终发布/);
    await assert.rejects(api.get(TaskPlatformService).createExecution({ task, variant, account: f.account, channel: 'official', trial: false }, async () => {}), /人工/);
    await assert.rejects(api.get(TaskCommandService).schedule(f.ws.id, userId, {
      variantIds: [variant.id], accountIds: [f.account.id], scheduledAt: new Date(Date.now() + 120000), accountModes: { [f.account.id]: 'official_api' },
    }), /其他发布方式/);
    // Force due in the test database; only the manual adapter may run.
    await db.publishTask.update({ where: { id: task.id }, data: { scheduledAt: new Date(Date.now() - 1000) } });
    await api.get(TaskDispatchService).dispatchDue();
    assert.equal((await db.publishTask.findUniqueOrThrow({ where: { id: task.id } })).status, 'handed_off');
    await db.automationPlan.update({ where: { id: f.plan.id }, data: { nextRunAt: new Date(0) } });
    await service.runDue();
    assert.equal(await db.automationRun.count({ where: { planId: f.plan.id } }), 1);
    assert.equal(calls, before + 1);
    await db.topicWork.create({ data: { workspaceId: f.ws.id, platform: 'rss', externalId: randomUUID(), description,
      mediaType: 'text', sourceUrl: 'https://example.test/second', origin: 'feed', matches: {
        create: { sourceId: f.source.id, field: 'title', excerpt: description, seenAt: new Date() },
      } } });
    await db.automationPlan.update({ where: { id: f.plan.id }, data: { nextRunAt: new Date(0) } });
    await service.runDue();
    const waiting = await latest(f);
    assert.equal(waiting.status, 'queued');
    assert.equal(waiting.attempts, 0);
    assert.equal(calls, before + 1, '人工任务未完成时等待，不浪费模型额度');
    await api.get(TaskCommandService).recordResult(f.ws.id, task.id, userId, 'owner', {
      state: 'published', remoteUrl: 'https://www.bilibili.com/read/cv123456',
    });
    await db.automationRun.update({ where: { id: waiting.id }, data: { nextAttemptAt: new Date(0) } });
    await worker.runDue();
    assert.equal((await latest(f)).status, 'ready');
    assert.equal(calls, before + 2);
    await pause(f);
  });

  await t.test('保存产物后失败，重新启动的 Worker 复用结果而不再次调用模型', async () => {
    const f = await fixture(); await enable(f);
    const tasks = api.get(TaskCommandService), original = tasks.schedule;
    const before = calls;
    tasks.schedule = async () => { throw new Error('fixture schedule unavailable'); };
    try { await service.runDue(); } finally { tasks.schedule = original; }
    const failed = await latest(f);
    assert.equal(failed.status, 'blocked');
    assert.equal(failed.stage, 'materialize');
    assert.equal(failed.steps.length, 2);
    assert.equal(await db.manuscript.count({ where: { workspaceId: f.ws.id } }), 0);
    await service.retry(f.ws.id, failed.id);
    await worker.runDue();
    const recovered = await latest(f);
    assert.equal(recovered.status, 'ready');
    assert.equal(calls, before + 1);
    assert.equal(await db.manuscript.count({ where: { workspaceId: f.ws.id } }), 1);
    await pause(f);
  });

  await t.test('额度包含失败请求，重试不能越过 UTC 当日上限', async () => {
    const f = await fixture({ dailyLimit: 1 }); await enable(f);
    const before = calls;
    generator = async () => { throw new Error('fixture model failure'); };
    try { await service.runDue(); } finally { generator = undefined; }
    const failed = await latest(f);
    assert.equal(failed.status, 'blocked');
    await service.retry(f.ws.id, failed.id); await service.runDue();
    const queued = await latest(f);
    assert.equal(queued.status, 'queued');
    assert.equal(queued.attempts, 1);
    assert.equal(calls, before + 1);
    assert.equal((await db.automationPlan.findUniqueOrThrow({ where: { id: f.plan.id } })).callsToday, 1);
    // Simulate an old budget date; use actual database clock for the next reservation.
    await db.automationPlan.update({ where: { id: f.plan.id }, data: { budgetDate: '2000-01-01' } });
    await db.automationRun.update({ where: { id: queued.id }, data: { nextAttemptAt: new Date(0) } });
    await service.runDue();
    assert.equal((await latest(f)).status, 'ready');
    assert.equal(calls, before + 2);
    await pause(f);
  });

  await t.test('暂停发生在模型执行中时只保存结果，不创建稿件任务', async () => {
    const f = await fixture(); await enable(f);
    const entered = gate(), release = gate();
    generator = async () => { entered.resolve(); await release.promise; return { model: 'fixture-model', data: draft }; };
    const processing = service.runDue();
    try { await entered.promise; await pause(f); }
    finally { release.resolve(); await processing; generator = undefined; }
    const run = await latest(f);
    assert.equal(run.status, 'blocked');
    assert.ok(run.steps.some(step => step.key === 'generate'));
    assert.equal(await db.manuscript.count({ where: { workspaceId: f.ws.id } }), 0);
  });

  await t.test('租约回收后，旧 Worker 的迟到生成不能覆盖新结果', async () => {
    const f = await fixture(); await enable(f);
    const entered = gate(), release = gate(); let first = true;
    generator = async () => { if (first) { first = false; entered.resolve(); await release.promise; } return { model: 'fixture-model', data: draft }; };
    const stale = service.runDue();
    try {
      await entered.promise;
      const running = await latest(f);
      await db.automationRun.update({ where: { id: running.id }, data: { leaseUntil: new Date(0) } });
      await worker.runDue();
      assert.equal((await latest(f)).status, 'ready');
    } finally { release.resolve(); await stale; generator = undefined; }
    assert.equal((await latest(f)).status, 'ready');
    assert.equal(await db.manuscript.count({ where: { workspaceId: f.ws.id } }), 1);
    assert.equal((await db.automationPlan.findUniqueOrThrow({ where: { id: f.plan.id } })).callsToday, 2);
    await pause(f);
  });

  await t.test('执行中权限撤销会阻止最终策略放行', async () => {
    const f = await fixture(); await enable(f);
    const entered = gate(), release = gate();
    generator = async () => { entered.resolve(); await release.promise; return { model: 'fixture-model', data: draft }; };
    const pending = service.runDue();
    try {
      await entered.promise;
      await db.membership.update({ where: { userId_workspaceId: { userId, workspaceId: f.ws.id } }, data: { role: 'editor' } });
    } finally { release.resolve(); await pending; generator = undefined; }
    assert.equal((await latest(f)).status, 'blocked');
    assert.equal(await db.publishTask.count({ where: { workspaceId: f.ws.id } }), 0);
    await db.automationPlan.update({ where: { id: f.plan.id }, data: { enabled: false } });
  });

  await t.test('不适合的选题跳过，伪造引用拒绝入库', async () => {
    const f = await fixture(); await enable(f);
    generator = async () => ({ model: 'fixture-model', data: { suitable: false, reason: '需要全文才能写作', quotes: [], manuscript: null, bilibili: null } });
    try { await service.runDue(); } finally { generator = undefined; }
    assert.equal((await latest(f)).status, 'skipped');
    assert.equal(await db.publishTask.count({ where: { workspaceId: f.ws.id } }), 0);
    await pause(f);
    const invalid = await fixture(); await enable(invalid);
    generator = async () => ({ model: 'fixture-model', data: { ...draft, quotes: ['这是来源中不存在的引用内容'] } });
    try { await service.runDue(); } finally { generator = undefined; }
    assert.equal((await latest(invalid)).status, 'blocked');
    assert.equal(await db.manuscript.count({ where: { workspaceId: invalid.ws.id } }), 0);
    await pause(invalid);
  });
});
