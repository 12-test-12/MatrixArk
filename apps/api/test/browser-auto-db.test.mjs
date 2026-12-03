import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { NestFactory } from '@nestjs/core';
import cookieParser from 'cookie-parser';

test('隔离数据库：本人作品自动投稿、飞书结果和人工核对闭环', { timeout: 60_000 }, async t => {
  assert(process.env.DATABASE_URL && new URL(process.env.DATABASE_URL).pathname === '/matrixark_upgrade_test'
    && process.env.STORAGE_LOCAL_DIR, 'Use infra/ci/check-database.sh');
  Object.assign(process.env, { REGISTRATION_ENABLED: 'true', SANDBOX_CHANNEL: 'false' });
  const { AppModule } = await import('../dist/app.module.js');
  const { PrismaService } = await import('../dist/prisma/prisma.service.js');
  const { LocalBrowserProfiles } = await import('../dist/accounts/local-browser-profiles.js');
  const { TaskDispatchService } = await import('../dist/tasks/dispatch/task-dispatch.service.js');
  const { TaskClaimService } = await import('../dist/tasks/dispatch/task-claim.service.js');
  const { TaskLeaseService } = await import('../dist/tasks/dispatch/task-lease.service.js');
  const { NotificationsService } = await import('../dist/notifications/notifications.service.js');
  const { AccountRiskService } = await import('../dist/accounts/account-risk.service.js');
  const { BilibiliBrowserService } = await import('../dist/accounts/bilibili-browser.service.js');
  const app = await NestFactory.create(AppModule, { logger: ['error'] });
  t.after(() => app.close());
  app.setGlobalPrefix('api'); app.use(cookieParser()); await app.listen(0, '127.0.0.1');
  const db = app.get(PrismaService), profiles = app.get(LocalBrowserProfiles);
  const base = `http://127.0.0.1:${app.getHttpServer().address().port}/api`;
  let cookie;
  async function call(path, body, status = 201, method = 'POST') {
    const response = await fetch(base + path, { method,
      headers: { ...(cookie && { cookie }), ...(body !== undefined && { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return { data, cookie: response.headers.getSetCookie()[0]?.split(';')[0] };
  }
  const registration = await call('/auth/register', { name: 'Browser fixture', email: `${randomUUID()}@example.test`, password: 'fixture-password' });
  cookie = registration.cookie;
  const ws = registration.data.workspaces[0].id, userId = registration.data.user.id, scope = `/workspaces/${ws}`;
  const account = await db.channelAccount.create({ data: { workspaceId: ws, platform: 'bilibili', channelKind: 'manual',
    displayName: 'Browser fixture', accessMethod: 'qr_login', externalId: 'bili-web-uid:123456',
    authCheckedAt: new Date(), authStatus: 'active' } });
  const session = { id: randomUUID(), accountId: account.id, expectedUid: '123456', opened: false };
  let published = 0, closed = 0, nextReceipt = { status: 'submitted', remoteId: '12345', remoteUrl: 'https://www.bilibili.com/read/cv12345' };
  // No real browser, platform requests, risk alert or Feishu delivery is used.
  profiles.requireVerified = async () => session;
  profiles.open = async () => session;
  profiles.check = async (_ws, _id, connect) => { await connect({ uid: '123456' }, session); return { status: 'verified' }; };
  profiles.publishDraft = async (_ws, _id, draft, options) => {
    assert.equal(draft.title, '本人作品'); assert.equal(await options.beforeSubmit(), true, 'browser login has no OAuth expiry');
    published++; return nextReceipt;
  };
  profiles.close = async () => { closed++; };
  app.get(AccountRiskService).recordRisk = async () => {};
  const sent = [];
  const notifications = new NotificationsService(new Proxy(db, { get(target, key) {
    if (key === 'notificationDelivery') return {
      findMany: args => db.notificationDelivery.findMany({ ...args, where: { AND: [args.where ?? {}, { workspaceId: ws }] } }),
      findUnique: args => db.notificationDelivery.findUnique(args),
    };
    const value = Reflect.get(target, key);
    return typeof value === 'function' ? value.bind(target) : value;
  } }));
  notifications.send = async (_setting, text) => { sent.push(text); return { status: 'sent' }; };
  await db.notificationSetting.create({ data: { workspaceId: ws, enabled: true, webhookCiphertext: 'fixture', webhookKeyId: 'fixture' } });

  async function schedule() {
    const { data: source } = await call(scope + '/manuscripts', { title: '本人作品', body: '本人作品的已审核正文。'.repeat(80), tags: [] });
    const { data: [generated] } = await call(`${scope}/manuscripts/${source.id}/generate`, { platforms: ['bilibili'] });
    const { data: { variant } } = await call(`${scope}/variants/${generated.id}`,
      { platformFields: { category: 100, summary: '摘要'.repeat(100) } }, 200, 'PATCH');
    await call(`${scope}/variants/${variant.id}/confirm`, {});
    const { data } = await call(scope + '/tasks', { variantIds: [variant.id], accountIds: [account.id],
      accountModes: { [account.id]: 'browser_auto' }, scheduledAt: new Date(Date.now() - 1000).toISOString() });
    return data.items[0];
  }
  const dispatch = app.get(TaskDispatchService);
  const first = await schedule();
  await dispatch.dispatchDue();
  assert.equal(published, 1); assert.equal(closed, 1);
  assert.equal((await db.publishTask.findUniqueOrThrow({ where: { id: first.id } })).status, 'submitted');
  await notifications.deliverDue();
  assert.equal(sent.length, 1); assert.match(sent[0], /待平台审核/); assert.match(sent[0], /cv12345/);
  await notifications.deliverDue(); assert.equal(sent.length, 1, 'same receipt is delivered once');
  await call(`${scope}/tasks/${first.id}/verify`, { outcome: 'not_received', reason: '拒绝重试已受理任务' }, 409);
  await call(`${scope}/tasks/${first.id}/verify`, { outcome: 'published', reason: '核对作品公开可见', remoteUrl: nextReceipt.remoteUrl }, 200);
  assert.equal((await db.publishTask.findUniqueOrThrow({ where: { id: first.id } })).status, 'published');

  nextReceipt = { status: 'unknown', message: '点击后超时，请核对' };
  const second = await schedule(); await dispatch.dispatchDue();
  assert.equal(published, 2);
  await notifications.deliverDue();
  assert.match(sent.at(-1), /待核实/); assert.match(sent.at(-1), /勿重复投稿/);
  await dispatch.dispatchDue(); assert.equal(published, 2, 'unknown result is never automatically retried');
  const browser = app.get(BilibiliBrowserService), openPublishing = browser.openPublishing;
  let reviewOptions;
  browser.openPublishing = async (_ws, _accountId, _draft, options) => {
    reviewOptions = options; return { sessionId: session.id, message: '原稿核对，不预填或提交' };
  };
  try {
    await call(`${scope}/tasks/${second.id}/browser`, { draftUrl: 'https://member.bilibili.com/platform/upload/text/new-edit?aid=123' }, 200);
    assert.equal(reviewOptions.reviewOnly, true);
    assert.match(reviewOptions.draftUrl, /aid=123$/);
    assert.equal(published, 2, '人工打开核对入口不会调用发布执行器');
    assert.equal((await db.publishTask.findUniqueOrThrow({ where: { id: second.id } })).status, 'unknown');
  } finally { browser.openPublishing = openPublishing; }
  await call(`${scope}/tasks/${second.id}/verify`, { outcome: 'published', reason: '确认平台作品', remoteUrl: 'https://www.bilibili.com/read/cv23456' }, 200);

  const retryTask = await schedule();
  await dispatch.dispatchDue();
  await call(`${scope}/tasks/${retryTask.id}/retry`, { scheduledAt: new Date(Date.now() + 60_000).toISOString() }, 409);
  await call(`${scope}/tasks/${retryTask.id}/verify`, { outcome: 'not_received', reason: '只在草稿中，审核中和已发布均无该稿，图片封面核对一致', draftConfirmed: true }, 200);
  await call(`${scope}/tasks/${retryTask.id}/retry`, { scheduledAt: new Date(Date.now() + 60_000).toISOString() }, 200);
  assert.equal((await db.publishTask.findUniqueOrThrow({ where: { id: retryTask.id } })).status, 'scheduled');
  const publishDraft = profiles.publishDraft;
  let retryOptions;
  profiles.publishDraft = async (...args) => { retryOptions = args[3]; return publishDraft(...args); };
  try {
    await db.publishTask.update({ where: { id: retryTask.id }, data: { scheduledAt: new Date(0) } });
    await dispatch.dispatchDue();
    assert.equal(retryOptions.attempt, 2);
    assert.equal(retryOptions.retryOfAttempt, 1);
    assert.equal(retryOptions.draftConfirmed, true, 'Worker 只读取本轮人工核对记录作为草稿重试授权');
  } finally { profiles.publishDraft = publishDraft; }
  await call(`${scope}/tasks/${retryTask.id}/verify`, { outcome: 'published', reason: '完成本轮模拟任务，供后续独立场景使用', remoteUrl: 'https://www.bilibili.com/read/cv45678' }, 200);

  nextReceipt = { status: 'failed', message: '平台要求安全验证，未提交' };
  const third = await schedule(); await dispatch.dispatchDue();
  assert.equal((await db.publishTask.findUniqueOrThrow({ where: { id: third.id } })).status, 'handed_off');
  assert.equal(await db.notificationDelivery.count({ where: { taskId: third.id, kind: 'handoff_ready' } }), 1);
  await call(`${scope}/tasks/${third.id}/result`, { state: 'published', remoteUrl: 'https://www.bilibili.com/read/cv34567' }, 200);

  const fourth = await schedule();
  const candidate = await db.publishTask.findUniqueOrThrow({ where: { id: fourth.id }, include: { variant: { select: { manuscriptId: true } } } });
  const claim = await app.get(TaskClaimService).claim(candidate);
  assert.equal(claim.channel, 'manual'); assert.equal(claim.task.selectedMode, 'browser_auto');
  await db.publishTask.update({ where: { id: fourth.id }, data: { leaseExpiresAt: new Date(0) } });
  await app.get(TaskLeaseService).recoverExpiredClaims();
  assert.equal((await db.publishTask.findUniqueOrThrow({ where: { id: fourth.id } })).status, 'unknown');
  assert.equal(await db.notificationDelivery.count({ where: { taskId: fourth.id, kind: 'publish_unknown' } }), 1);
  // Database guard must reject policy content even if a caller omits requiresHumanPublish.
  const aiSource = await db.manuscript.create({ data: { workspaceId: ws, createdById: userId, title: 'Policy', body: 'Policy' } });
  const aiVariant = await db.variant.create({ data: { workspaceId: ws, manuscriptId: aiSource.id, createdById: userId,
    platform: 'bilibili', version: 1, title: 'Policy', body: 'Policy', contentHash: 'a'.repeat(64),
    approval: { create: { workspaceId: ws, approvedById: userId, snapshotHash: 'a'.repeat(64), source: 'policy', policy: {} } } } });
  await assert.rejects(db.publishTask.create({ data: { workspaceId: ws, variantId: aiVariant.id, accountId: account.id,
    createdById: userId, selectedMode: 'browser_auto', scheduledAt: new Date(), idempotencyKey: randomUUID(),
    variantContentHash: 'a'.repeat(64) } }), /PublishTask_human_publish_check/);
});
