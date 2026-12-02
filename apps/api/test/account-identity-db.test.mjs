import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { NestFactory } from '@nestjs/core';
import cookieParser from 'cookie-parser';

test('可信身份与发布槽位：隔离 PostgreSQL 并发、历史冲突、撤销及权限', async t => {
  assert(process.env.DATABASE_URL && /^\/matrixark_upgrade_test(?:_[a-f0-9]{24})?$/.test(new URL(process.env.DATABASE_URL).pathname)
    && process.env.STORAGE_LOCAL_DIR, 'Use infra/ci/check-database.sh; never run against a business database');
  Object.assign(process.env, { REGISTRATION_ENABLED: 'true', BILIBILI_OFFICIAL_ENABLED: 'true', BILIBILI_CLIENT_ID: 'identity-app',
    BILIBILI_CLIENT_SECRET: 'identity-app-secret', BILIBILI_CREDENTIALS_KEY: 'a'.repeat(64), SANDBOX_CHANNEL: 'false' });
  const { AppModule } = await import('../dist/app.module.js');
  const { WorkerModule } = await import('../dist/worker/worker.module.js');
  const { PrismaService } = await import('../dist/prisma/prisma.service.js');
  const { TaskClaimService } = await import('../dist/tasks/dispatch/task-claim.service.js');
  const { TaskExecutorService } = await import('../dist/tasks/dispatch/task-executor.service.js');
  const { TaskPlatformService } = await import('../dist/tasks/infrastructure/task-platform.service.js');
  const { recordVerifiedIdentity, requirePublicationTask } = await import('../dist/accounts/account-identity.js');
  const { encryptBilibiliCredentials } = await import('../dist/accounts/publish-account.js');
  const { BilibiliAdapter } = await import('@matrixark/adapters');
  const api = await NestFactory.create(AppModule, { logger: ['error'] });
  t.after(() => api.close());
  api.setGlobalPrefix('api'); api.use(cookieParser()); await api.listen(0, '127.0.0.1');
  const peer = await NestFactory.createApplicationContext(WorkerModule, { logger: ['error'] });
  t.after(() => peer.close());
  const db = api.get(PrismaService);
  const base = `http://127.0.0.1:${api.getHttpServer().address().port}/api`;
  let cookie;
  async function call(path, body, status = 201, method = 'POST', auth = cookie) {
    const response = await fetch(base + path, { method, headers: { ...(auth ? { cookie: auth } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await response.json();
    assert.ok(Array.isArray(status) ? status.includes(response.status) : response.status === status, `${method} ${path}: HTTP ${response.status}, expected ${status}: ${JSON.stringify(data)}`);
    return { data, status: response.status, cookie: response.headers.getSetCookie()[0]?.split(';')[0] };
  }
  const owner = await call('/auth/register', { name: 'Identity owner', email: 'identity-owner@example.test', password: 'fixture-password' });
  cookie = owner.cookie;
  const ownerId = owner.data.user.id;
  const ws = await db.workspace.create({ data: { name: 'Identity isolation fixture', memberships: { create: { userId: ownerId, role: 'owner' } } } });
  const prefix = `/workspaces/${ws.id}`;
  let serial = 10_000;
  const proof = subject => ({ subjectType: 'uid', issuer: 'bilibili-web', subject, source: 'bilibili_nav' });
  async function account(label, uid, externalId = `bili-web-uid:${uid}`) {
    return { ...await db.channelAccount.create({ data: { workspaceId: ws.id, platform: 'bilibili', channelKind: 'manual', displayName: `${label}-${randomUUID()}`,
      externalId, accessMethod: 'qr_login', authStatus: 'active', authCheckedAt: new Date(), authAuthorizedBy: ownerId } }), fixtureUid: uid };
  }
  async function bind(acc, p = proof(acc.fixtureUid)) {
    return db.$transaction(tx => recordVerifiedIdentity(tx, acc, ownerId, p));
  }
  async function pair(label, verified = true) {
    const uid = String(++serial), a = await account(label + '-a', uid), b = await account(label + '-b', uid, `legacy-web-profile:${uid}`);
    if (verified) { await bind(a); await bind(b); }
    return [a, b];
  }
  async function version(label) {
    const { data: manuscript } = await call(prefix + '/manuscripts', { title: label, body: '可信身份发布去重隔离测试正文。'.repeat(60), tags: [] });
    const { data: generated } = await call(`${prefix}/manuscripts/${manuscript.id}/generate`, { platforms: ['bilibili'] });
    const { data: updated } = await call(`${prefix}/variants/${generated[0].id}`, { platformFields: { category: 100, summary: '可信身份摘要'.repeat(50) } }, 200, 'PATCH');
    await call(`${prefix}/variants/${updated.variant.id}/confirm`, {});
    return updated.variant;
  }
  const schedule = (accs, variant, status = [200, 201], modes) => call(prefix + '/tasks', { accountIds: accs.map(acc => acc.id), variantIds: [variant.id],
    accountModes: modes ?? Object.fromEntries(accs.map(acc => [acc.id, 'manual_handoff'])), scheduledAt: new Date(Date.now() - 1_000).toISOString() }, status);
  const candidate = id => db.publishTask.findUniqueOrThrow({ where: { id }, include: { variant: { select: { manuscriptId: true } } } });

  await t.test('迁移不伪造旧账号身份，不改旧任务 ID 和档案级唯一约束', async () => {
    assert.equal(await db.accountIdentityBinding.count({ where: { accountId: 'legacy-account' } }), 0);
    const legacy = await db.publishTask.findUniqueOrThrow({ where: { id: 'legacy-task' } });
    assert.equal(legacy.publicationIdentityKey, null); assert.equal(legacy.idempotencyKey, 'legacy-key');
    const [index] = await db.$queryRaw`SELECT indexname FROM pg_indexes WHERE indexname = 'PublishTask_accountId_variantId_key'`;
    assert.ok(index);
  });

  await t.test('两个档案并发排期只创建一个任务，两个 Worker 仅交接一次', async () => {
    const [a, b] = await pair('concurrent'), v = await version('Concurrent identity');
    const responses = await Promise.all([schedule([a], v), schedule([b], v)]);
    assert.equal(responses[0].data.items[0].id, responses[1].data.items[0].id);
    assert.deepEqual(responses.map(r => r.data.items[0].disposition).sort(), ['created', 'existing']);
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 201]);
    const id = responses[0].data.items[0].id;
    assert.equal(await db.publishTask.count({ where: { variantId: v.id } }), 1);
    assert.equal(await db.taskEvent.count({ where: { taskId: id, kind: 'created' } }), 1);
    const results = await Promise.all([api.get(TaskClaimService).claim(await candidate(id)), peer.get(TaskClaimService).claim(await candidate(id))]);
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal(await db.taskEvent.count({ where: { taskId: id, kind: 'handed_off' } }), 1);
    const options = (await call(`${prefix}/tasks/publish-options?variantIds=${v.id}`, undefined, 200, 'GET')).data.items;
    assert.equal(options.find(row => row.accountId === b.id).existingTaskId, id);
  });

  await t.test('同批次重复身份归并，模式冲突整批回滚', async sub => {
    const [a, b] = await pair('batch'), v = await version('Batch identity');
    const response = await schedule([a, b], v);
    assert.equal(response.data.items.length, 1);
    const [c, d] = await pair('mode-conflict'), other = await version('Mode conflict');
    sub.mock.method(api.get(TaskPlatformService), 'requireReady', async () => 'manual');
    await schedule([c, d], other, 409, { [c.id]: 'manual_handoff', [d.id]: 'local_browser' });
    assert.equal(await db.publishTask.count({ where: { variantId: other.id } }), 0);
    assert.equal(await db.publicationSlot.count({ where: { variantId: other.id } }), 0);
  });

  await t.test('取消任务继续占位，跨档案重复排期返回原任务，不能换模式重发', async () => {
    const [a, b] = await pair('canceled'), v = await version('Canceled slot');
    const id = (await schedule([a], v)).data.items[0].id;
    await call(`${prefix}/tasks/${id}/cancel`, { reason: '隔离测试取消' }, 200);
    assert.equal((await schedule([b], v)).data.items[0].id, id);
    await schedule([b], v, 409, { [b.id]: 'local_browser' });
    assert.equal(await db.publishTask.count({ where: { variantId: v.id } }), 1);
  });

  await t.test('未关联档案保留旧行为；首次核验发现历史重复时阻塞领取与新排期', async () => {
    const [a, b] = await pair('history', false), v = await version('History conflict');
    const aTask = (await schedule([a], v)).data.items[0].id, bTask = (await schedule([b], v)).data.items[0].id;
    assert.notEqual(aTask, bTask);
    await bind(a); await bind(b);
    const slot = await db.publicationSlot.findFirstOrThrow({ where: { variantId: v.id } });
    assert.ok(slot.blockedReason);
    assert.equal(await api.get(TaskClaimService).claim(await candidate(aTask)), false);
    assert.equal((await candidate(aTask)).status, 'paused');
    await schedule([b], v, 409);
    await call(`${prefix}/accounts/${a.id}/identity/resolve-conflict`, { variantId: v.id, taskId: aTask, reason: '没有核实第二条任务' }, 409);
    await call(`${prefix}/tasks/${bTask}/cancel`, { reason: '确认未执行，取消历史重复' }, 200);
    await call(`${prefix}/accounts/${a.id}/identity/resolve-conflict`, { variantId: v.id, taskId: aTask, reason: '第二条从未执行且已取消' }, 200);
    await db.$transaction(tx => requirePublicationTask(tx, a, { id: aTask, variantId: v.id, publicationIdentityKey: slot.identityKey }));
    assert.equal((await db.publicationSlot.findFirstOrThrow({ where: { variantId: v.id } })).blockedReason, null);
    assert.equal(await db.publishTask.count({ where: { variantId: v.id } }), 2);
    assert.equal(await db.taskEvent.count({ where: { taskId: aTask, kind: 'verified' } }), 1);
  });

  await t.test('撤销后禁止新排期与领取，重新核验仍保留原任务和历史证据', async () => {
    const [a, b] = await pair('revocation'), v = await version('Revoked identity');
    const id = (await schedule([a], v)).data.items[0].id;
    await call(`${prefix}/accounts/${a.id}/identity/revoke`, { reason: '隔离测试撤销' }, 200);
    assert.equal(await api.get(TaskClaimService).claim(await candidate(id)), false);
    await schedule([a], await version('Revoked new version'), 409);
    assert.equal((await schedule([b], v)).data.items[0].id, id);
    await bind(a);
    assert.equal((await schedule([a], v)).data.items[0].id, id);
    assert.equal(await db.accountIdentityBinding.count({ where: { accountId: a.id } }), 2);
    assert.equal(await db.accountIdentityBinding.count({ where: { accountId: a.id, revokedAt: null } }), 1);
    assert.equal(await db.publicationSlot.count({ where: { variantId: v.id } }), 1);
  });

  await t.test('历史任务结果未知时不能解除冲突，核实后出现迟到受理证据仍会阻断', async () => {
    const [a, b] = await pair('late-history', false), v = await version('Late historical receipt');
    const aId = (await schedule([a], v)).data.items[0].id, bId = (await schedule([b], v)).data.items[0].id;
    await api.get(TaskClaimService).claim(await candidate(bId));
    await call(`${prefix}/tasks/${bId}/result`, { state: 'unknown', note: '无法确认平台是否受理' }, 200);
    await bind(a); await bind(b);
    const request = { variantId: v.id, taskId: aId, reason: '核对历史冲突' };
    await call(`${prefix}/accounts/${a.id}/identity/resolve-conflict`, request, 409);
    await call(`${prefix}/tasks/${bId}/verify`, { outcome: 'not_received', reason: '已核实平台未受理' }, 200);
    await call(`${prefix}/accounts/${a.id}/identity/resolve-conflict`, request, 200);
    await call(`${prefix}/tasks/${bId}/retry`, { scheduledAt: new Date(Date.now() + 60_000).toISOString() }, 409);
    await db.taskEvent.create({ data: { workspaceId: ws.id, taskId: bId, kind: 'late_receipt', details: { state: 'submitted', remoteId: 'late-fixture-id' } } });
    assert.equal(await api.get(TaskClaimService).claim(await candidate(aId)), false);
    assert.match((await candidate(aId)).lastError, /历史冲突/);
    const status = (await call(`${prefix}/accounts/${a.id}/identity`, undefined, 200, 'GET')).data;
    assert.deepEqual(status.conflicts.find(slot => slot.variantId === v.id).taskIds.sort(), [aId, bId].sort());
  });

  await t.test('旧 OAuth 任务缺少应用来源时不会因一次新授权而自动解除历史阻塞', async () => {
    const v = await version('Unscoped old OAuth'), id = randomUUID();
    const a = await db.channelAccount.create({ data: { id, workspaceId: ws.id, platform: 'bilibili', displayName: 'Old OAuth fixture',
      externalId: 'old-openid-fixture', accessMethod: 'oauth', channelKind: 'official', authStatus: 'active', authCheckedAt: new Date(),
      authScope: ['USER_INFO', 'ATC_BASE', 'ATC_DATA'], authExpiresAt: new Date(Date.now() + 3_600_000),
      ...encryptBilibiliCredentials({ id, workspaceId: ws.id, externalId: 'old-openid-fixture' }, 'fixture-token') } });
    const taskId = (await schedule([a], v, 201, { [id]: 'official_api' })).data.items[0].id;
    await bind(a, { subjectType: 'openid', issuer: 'identity-app', subject: a.externalId, source: 'bilibili_oauth' });
    assert.match((await db.publicationSlot.findFirstOrThrow({ where: { variantId: v.id } })).blockedReason, /历史应用归属/);
    assert.equal(await api.get(TaskClaimService).claim(await candidate(taskId)), false);
    assert.equal(await db.publishTask.count({ where: { variantId: v.id } }), 1);
  });

  await t.test('同昵称不同 UID、不同应用 OpenID、数字 OpenID/UID 都保持独立', async () => {
    const v = await version('Independent identities');
    const accounts = await Promise.all([account('independent', '123'), account('independent', '124'), account('independent', '125'), account('independent', '126')]);
    await db.channelAccount.update({ where: { id: accounts[2].id }, data: { externalId: '123', identityIssuer: 'app-a' } });
    await db.channelAccount.update({ where: { id: accounts[3].id }, data: { externalId: '123', identityIssuer: 'app-b' } });
    await bind(accounts[0], proof('123')); await bind(accounts[1], proof('124'));
    await bind(accounts[2], { subjectType: 'openid', issuer: 'app-a', subject: '123', source: 'bilibili_oauth' });
    await bind(accounts[3], { subjectType: 'openid', issuer: 'app-b', subject: '123', source: 'bilibili_oauth' });
    const response = await schedule(accounts, v);
    assert.equal(response.data.items.length, 4);
    assert.equal(await db.publicationSlot.count({ where: { variantId: v.id } }), 4);
    await assert.rejects(() => bind(accounts[0], proof('999')), /已有任务/);
  });

  await t.test('操作者与工作室边界、伪造身份输入均不能绕过服务端核验', async () => {
    const [a] = await pair('permissions');
    const viewer = await call('/auth/register', { name: 'Identity viewer', email: 'identity-viewer@example.test', password: 'fixture-password' });
    await db.membership.create({ data: { workspaceId: ws.id, userId: viewer.data.user.id, role: 'viewer' } });
    await call(`${prefix}/accounts/${a.id}/identity`, undefined, 403, 'GET', viewer.cookie);
    await call(`${prefix}/accounts/${a.id}/identity/revoke`, { reason: '无权限' }, 403, 'POST', viewer.cookie);
    await call(`${prefix}/accounts/${a.id}/identity/revoke`, { reason: '不能提交身份', subject: '999' }, 400);
    await call(`/workspaces/${viewer.data.workspaces[0].id}/accounts/${a.id}/identity`, undefined, 404, 'GET', viewer.cookie);
    const status = (await call(`${prefix}/accounts/${a.id}/identity`, undefined, 200, 'GET')).data;
    assert.equal(status.status, 'verified');
    assert.equal(status.crossProfileProtected, true);
    assert.equal('subject' in status, false);
  });

  await t.test('数据库拒绝重复有效绑定、身份改写、跨版本占位及历史删除', async () => {
    const [a] = await pair('constraints'), v = await version('Constraint fixture');
    const id = (await schedule([a], v)).data.items[0].id;
    const binding = await db.accountIdentityBinding.findFirstOrThrow({ where: { accountId: a.id, revokedAt: null } });
    const { id: _id, ...copy } = binding;
    await assert.rejects(() => db.accountIdentityBinding.create({ data: copy }));
    await assert.rejects(() => db.accountIdentityBinding.update({ where: { id: binding.id }, data: { subject: '999' } }));
    await assert.rejects(() => db.accountIdentityBinding.delete({ where: { id: binding.id } }));
    await assert.rejects(() => db.publishTask.update({ where: { id }, data: { publicationIdentityKey: null } }));
    const other = await version('Other version');
    await assert.rejects(() => db.publicationSlot.create({ data: { workspaceId: ws.id, platform: 'bilibili', identityKey: binding.identityKey, variantId: other.id, taskId: id } }));
    await assert.rejects(() => db.publicationSlot.deleteMany({ where: { variantId: v.id } }));
  });

  await t.test('领取后撤销身份，提交前检查拒绝外部投稿并保留占位', async sub => {
    const v = await version('Before submit revocation');
    const id = randomUUID();
    const a = await db.channelAccount.create({ data: { id, workspaceId: ws.id, platform: 'bilibili', displayName: 'Official before-submit fixture',
      externalId: 'before-submit-openid', accessMethod: 'oauth', channelKind: 'official', authStatus: 'active', authCheckedAt: new Date(),
      authScope: ['USER_INFO', 'ATC_BASE', 'ATC_DATA'], authExpiresAt: new Date(Date.now() + 3_600_000),
      ...encryptBilibiliCredentials({ id, workspaceId: ws.id, externalId: 'before-submit-openid' }, 'fixture-token') } });
    await bind(a, { subjectType: 'openid', issuer: 'identity-app', subject: a.externalId, source: 'bilibili_oauth' });
    const taskId = (await schedule([a], v, 201, { [a.id]: 'official_api' })).data.items[0].id;
    const claim = await api.get(TaskClaimService).claim(await candidate(taskId));
    assert.equal(typeof claim, 'object');
    sub.mock.method(BilibiliAdapter.prototype, 'preflight', async () => {});
    let checked = false;
    sub.mock.method(BilibiliAdapter.prototype, 'publish', async input => {
      await call(`${prefix}/accounts/${a.id}/identity/revoke`, { reason: '提交前撤销身份' }, 200);
      assert.equal(await input.beforeSubmit(), false); checked = true;
      return { status: 'failed', message: '身份已撤销，未向平台发出投稿' };
    });
    await api.get(TaskExecutorService).submitClaim(claim, { leaseRenewIntervalMs: 0 });
    assert.equal(checked, true);
    assert.equal((await candidate(taskId)).status, 'failed');
    assert.equal((await db.publicationSlot.findFirstOrThrow({ where: { variantId: v.id } })).taskId, taskId);
  });
});
