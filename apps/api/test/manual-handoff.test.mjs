import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import https from 'node:https';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { NestFactory } from '@nestjs/core';
import cookieParser from 'cookie-parser';
import sharp from 'sharp';

test('单账号排期去重、并发交接、回填及截图隔离', async (t) => {
  const url = process.env.DATABASE_URL;
  assert(url && /^\/matrixark_upgrade_test(?:_[a-f0-9]{24})?$/.test(new URL(url).pathname) && process.env.STORAGE_LOCAL_DIR,
    'Use infra/ci/check-database.sh');
  process.env.XIAOHONGSHU_APP_ID = 'identity-fixture';
  process.env.XIAOHONGSHU_APP_SECRET = 'identity-fixture-secret';
  process.env.BILIBILI_OFFICIAL_ENABLED = 'true';
  process.env.BILIBILI_CLIENT_ID = 'bilibili-fixture';
  process.env.BILIBILI_CLIENT_SECRET = 'bilibili-fixture-secret';
  process.env.BILIBILI_CREDENTIALS_KEY = 'a'.repeat(64);
  process.env.NOTIFICATION_CREDENTIALS_KEY = '';
  process.env.REGISTRATION_ENABLED = 'true';
  const { AppModule } = await import('../dist/app.module.js');
  const { PrismaService } = await import('../dist/prisma/prisma.service.js');
  const { TasksService } = await import('../dist/tasks/tasks.service.js');
  const { TasksModule } = await import('../dist/tasks/tasks.module.js');
  const api = await NestFactory.create(AppModule, { logger: ['error'], abortOnError: false });
  t.after(() => api.close());
  api.setGlobalPrefix('api');
  api.use(cookieParser());
  await api.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${api.getHttpServer().address().port}/api`;
  const worker = await NestFactory.createApplicationContext(TasksModule, { logger: ['error'], abortOnError: false });
  t.after(() => worker.close());

  async function call(path, { cookie, body, method = 'GET', status = 200 } = {}) {
    const headers = cookie ? { cookie } : {};
    if (body && !(body instanceof FormData)) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(body);
    }
    const response = await fetch(base + path, { method, headers, body });
    const data = await response.json();
    assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}`);
    return { data, cookie: response.headers.getSetCookie()[0]?.split(';')[0] };
  }
  const register = (name) => call('/auth/register', {
    method: 'POST', status: 201, body: { name, email: `${name}@example.test`, password: 'fixture-password' },
  });
  const { data: owner, cookie } = await register('handoff-owner');
  const { data: other, cookie: otherCookie } = await register('handoff-other');
  const own = `/workspaces/${owner.workspaces[0].id}`;
  const foreign = `/workspaces/${other.workspaces[0].id}`;
  const post = (path, body, status = 201) => call(path, { cookie, method: 'POST', body, status });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j5+0AAAAASUVORK5CYII=', 'base64');
  const sourcePng = await sharp({ create: { width: 640, height: 960, channels: 3, background: '#4839b9' } }).png().toBuffer();
  const file = (bytes = png, filename = 'sample.png') => {
    const form = new FormData();
    form.set('file', new Blob([bytes], { type: 'image/png' }), filename);
    return form;
  };

  const prisma = api.get(PrismaService);
  const workspaceId = owner.workspaces[0].id;
  const fixtureAccount = (platform, channelKind, displayName, verified = true) => prisma.channelAccount.create({
    data: {
      workspaceId, platform, channelKind, displayName,
      externalId: verified ? `fixture-${platform}-${channelKind}` : null,
      authCheckedAt: verified ? new Date() : null,
    },
  });
  const account = await fixtureAccount('xiaohongshu', 'manual', '人工测试账号');
  const unverified = await fixtureAccount('xiaohongshu', 'manual', '旧未核验账号', false);
  const { data: manuscript } = await post(own + '/manuscripts', { title: '审核标题', body: '已审核正文', tags: ['样例'] });
  const source = own + '/manuscripts/' + manuscript.id;
  const filename = '稿件封面 Café 🌿.png';
  const { data: image } = await post(source + '/assets', file(sourcePng, filename));
  assert.equal(image.filename, filename);
  const legacyName = Buffer.from(filename, 'utf8').toString('latin1');
  await prisma.asset.update({ where: { id: image.id }, data: { filename: legacyName } });
  const { data: withLegacyImage } = await call(source, { cookie });
  assert.equal(withLegacyImage.assets[0].filename, filename);
  assert.equal((await prisma.asset.findUniqueOrThrow({ where: { id: image.id } })).filename, legacyName);
  const { data: [variant] } = await post(source + '/generate', { platforms: ['xiaohongshu'] });
  const scheduledAt = new Date(Date.now() - 10_000).toISOString();
  const schedule = { accountIds: [account.id], variantIds: [variant.id], scheduledAt };
  await post(own + '/tasks', schedule, 409);
  await post(own + '/variants/' + variant.id + '/confirm', {});
  await post(own + '/tasks', { ...schedule, accountIds: [unverified.id] }, 409);

  const both = await Promise.all(Array.from({ length: 2 }, () => fetch(base + own + '/tasks', {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(schedule),
  })));
  assert.deepEqual(both.map(({ status }) => status).sort(), [200, 201]);
  const [created, duplicate] = await Promise.all(both.map((response) => response.json()));
  const task = created.items[0];
  assert.equal(duplicate.items[0].id, task.id);
  const { data: repeated } = await post(own + '/tasks', { ...schedule, scheduledAt: '2035-01-01T10:30:00+08:00' }, 200);
  assert.equal(repeated.items[0].scheduledAt, scheduledAt);
  assert.equal(repeated.items[0].disposition, 'existing');

  const path = own + '/tasks/' + task.id;
  await call(path + '/handoff', { cookie, status: 409 });
  await post(path + '/result', { state: 'published', remoteUrl: 'https://example.test/note' }, 409);
  assert.deepEqual((await Promise.all([api.get(TasksService).dispatchDue(), worker.get(TasksService).dispatchDue()])).sort(), [0, 1]);
  const { data: next } = await call(own + '/variants/' + variant.id, {
    method: 'PATCH', cookie, body: { title: '新版标题' },
  });
  assert.equal(next.pausedTaskCount, 0);
  await post(own + '/variants/' + next.variant.id + '/confirm', {});
  const { data: future } = await post(own + '/tasks', {
    ...schedule, variantIds: [next.variant.id], scheduledAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  });

  await t.test('工作台汇总按工作室统计全部任务，待审核数随角色显示', async (summaryTest) => {
    const { data: waiting } = await post(own + '/manuscripts', { title: '角标验收', body: '正文', tags: [] });
    await post(own + '/manuscripts/' + waiting.id + '/generate', { platforms: ['bilibili', 'xiaohongshu'] });
    const route = own + '/workbench-summary';
    const { data: ownerSummary } = await call(route, { cookie });
    assert.deepEqual(ownerSummary, { taskCounts: { scheduled: 1, handed_off: 1 }, pendingReview: 1, riskAccounts: 0 });
    await call(route, { cookie: otherCookie, status: 403 });
    const membership = await prisma.membership.create({ data: { workspaceId, userId: other.user.id, role: 'operator' } });
    summaryTest.after(() => prisma.membership.delete({ where: { id: membership.id } }));
    const { data: operatorSummary } = await call(route, { cookie: otherCookie });
    assert.deepEqual(operatorSummary, { taskCounts: ownerSummary.taskCounts, pendingReview: null, riskAccounts: 0 });
    await prisma.manuscript.update({ where: { id: waiting.id }, data: { archivedAt: new Date() } });
    assert.equal((await call(route, { cookie })).data.pendingReview, 0);
  });

  assert.equal(await worker.get(TasksService).dispatchDue(), 0);
  await call(own + '/tasks/' + future.items[0].id + '/handoff', { cookie, status: 409 });
  const { data: handoff } = await call(path + '/handoff', { cookie });
  assert.equal(handoff.title, '审核标题');
  assert.equal(handoff.variantId, variant.id);
  assert.equal(handoff.assets[0].assetId, image.id);
  assert.equal(handoff.assets[0].isCover, true);
  await call(path + '/handoff', { cookie: otherCookie, status: 403 });
  await call(foreign + '/tasks/' + task.id, { cookie: otherCookie, status: 404 });
  const downloaded = await fetch(new URL(handoff.assets[0].url, base), { headers: { cookie } });
  assert.equal(downloaded.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), sourcePng);
  const thumbnailUrl = new URL(handoff.assets[0].url + '/thumbnail', base);
  const thumbnail = await fetch(thumbnailUrl, { headers: { cookie } });
  assert.equal(thumbnail.status, 200);
  assert.equal(thumbnail.headers.get('content-type'), 'image/webp');
  assert.equal(thumbnail.headers.get('cache-control'), 'private, no-cache');
  const { width, height } = await sharp(Buffer.from(await thumbnail.arrayBuffer())).metadata();
  assert.equal(height, 320);
  assert.ok(width < height);
  await call(own + '/assets/' + image.id + '/thumbnail', { cookie: otherCookie, status: 403 });
  await call(foreign + '/assets/' + image.id + '/thumbnail', { cookie: otherCookie, status: 404 });

  await post(path + '/result', { state: 'published' }, 400);
  await post(path + '/result', { state: 'published', remoteUrl: 'javascript:alert(1)' }, 400);
  await post(path + '/result', { state: 'published', evidenceAssetId: image.id }, 404);
  const mislabeled = new FormData();
  mislabeled.set('file', new Blob(['<svg></svg>'], { type: 'image/png' }), 'fake.png');
  await post(path + '/evidence', mislabeled, 415);
  const evidenceName = '发布回执.png';
  const { data: { assetId } } = await post(path + '/evidence', file(png, evidenceName));
  assert.equal((await prisma.asset.findUniqueOrThrow({ where: { id: assetId } })).filename, evidenceName);
  const { data: result } = await post(path + '/result', { state: 'published', evidenceAssetId: assetId }, 200);
  assert.equal(result.recordedById, owner.user.id);
  assert.equal(result.evidenceAssetId, assetId);
  await post(path + '/result', { state: 'failed' }, 409);
  const { data: detail } = await call(path, { cookie });
  assert.equal(detail.status, 'published');
  assert.equal(detail.isSandbox, false);
  assert.deepEqual(detail.events.map(({ kind }) => kind), ['created', 'claimed', 'handed_off', 'result']);
  assert(detail.events.every(({ id }) => typeof id === 'string'));
  const evidence = await fetch(base + path + '/evidence', { headers: { cookie } });
  assert.equal(evidence.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await evidence.arrayBuffer()), png);
  await call(path + '/evidence', { cookie: otherCookie, status: 403 });
  const { data: list } = await call(own + '/tasks?status=published', { cookie });
  assert.deepEqual(list.items.map(({ id }) => id), [task.id]);
  const { data: firstPage } = await call(own + '/tasks?limit=1', { cookie });
  const { data: lastPage } = await call(own + '/tasks?limit=1&cursor=' + firstPage.nextCursor, { cookie });
  assert.deepEqual(firstPage.items.map(({ id }) => id), [future.items[0].id]);
  assert.deepEqual(lastPage.items.map(({ id }) => id), [task.id]);
  assert.equal(lastPage.nextCursor, null);
  await call(own + '/tasks?status=scheduled&cursor=' + firstPage.nextCursor, { cookie, status: 400 });

  await t.test('作品成效只统计已发布的真实作品，区分零与缺失，并限制写权限', async () => {
    const metricsPath = path + '/metrics';
    const performancePath = own + '/tasks/performance';
    await call(metricsPath, { method: 'PATCH', cookie, body: {}, status: 400 });
    await call(metricsPath, { method: 'PATCH', cookie, body: { views: -1 }, status: 400 });
    await call(own + '/tasks/' + future.items[0].id + '/metrics', { method: 'PATCH', cookie, body: { views: 2 }, status: 409 });
    await call(foreign + '/tasks/' + task.id + '/metrics', { method: 'PATCH', cookie: otherCookie, body: { views: 2 }, status: 404 });
    const membership = await prisma.membership.create({ data: { workspaceId, userId: other.user.id, role: 'viewer' } });
    try {
      await call(metricsPath, { method: 'PATCH', cookie: otherCookie, body: { views: 2 }, status: 403 });
      const { data: metrics } = await call(metricsPath, { method: 'PATCH', cookie, body: { views: 0, likes: 3 } });
      assert.equal(metrics.source, 'manual');
      assert.equal(metrics.views, 0);
      assert.equal(metrics.comments, null);
      assert.equal(metrics.recordedById, owner.user.id);
      const { data: performance } = await call(performancePath + '?platform=xiaohongshu&accountId=' + account.id, { cookie: otherCookie });
      assert.deepEqual(performance.items.map(({ id }) => id), [task.id]);
      assert.equal(performance.items[0].result.metrics.views, 0);
      assert.deepEqual(performance.summary, [
        { content: 'article', published: 1, tracked: 1, views: 0, likes: 3, comments: null, favorites: null, shares: null },
        { content: 'video', published: 0, tracked: 0, views: null, likes: null, comments: null, favorites: null, shares: null },
      ]);
      assert.equal(performance.accountSummary[0].accountId, account.id);
      assert.equal(performance.accountSummary[0].lastRecordedBy.id, owner.user.id);
      assert.equal((await call(performancePath + '?content=video', { cookie })).data.items.length, 0);
      assert.equal((await call(performancePath + '?platform=bilibili', { cookie })).data.items.length, 0);
      assert.deepEqual((await call(performancePath + '?days=7', { cookie })).data.items.map(({ id }) => id), [task.id]);
      await call(performancePath + '?days=0', { cookie, status: 400 });
      await call(metricsPath, { method: 'PATCH', cookie, body: { views: 19, likes: 6 } });
      const threeDaysAgo = new Date(Date.now() - 3 * 86_400_000).toISOString();
      const { data: latestAfterBackfill } = await call(metricsPath, { method: 'PATCH', cookie, body: { views: 5, recordedAt: threeDaysAgo } });
      assert.equal(latestAfterBackfill.views, 19);
      const { data: history } = await call(metricsPath + '/history?days=7', { cookie: otherCookie });
      assert.deepEqual(history.map(({ views, comments, source }) => [views, comments, source]),
        [[5, null, 'manual'], [0, null, 'manual'], [19, null, 'manual']]);
      assert.equal(history[0].recordedBy.id, owner.user.id);
      assert.ok(history[0].recordedAt <= history[1].recordedAt && history[1].recordedAt <= history[2].recordedAt);
      await call(foreign + '/tasks/' + task.id + '/metrics/history', { cookie: otherCookie, status: 404 });
      await post(metricsPath + '/sync', {}, 409);
    } finally {
      await prisma.membership.delete({ where: { id: membership.id } });
    }
  });

  await t.test('待发任务调期与取消保留原 ID，交接后仅负责人凭核对依据可取消和更正', async () => {
    const futurePath = own + '/tasks/' + future.items[0].id;
    const original = await prisma.publishTask.findUniqueOrThrow({ where: { id: future.items[0].id } });
    const newTime = new Date(Date.now() + 2 * 3600_000).toISOString();
    await call(futurePath + '/schedule', { method: 'PATCH', cookie, body: { scheduledAt: scheduledAt }, status: 400 });
    await call(foreign + '/tasks/' + original.id + '/schedule', { method: 'PATCH', cookie: otherCookie,
      body: { scheduledAt: newTime }, status: 404 });
    const change = () => call(futurePath + '/schedule', { method: 'PATCH', cookie, body: { scheduledAt: newTime } });
    const { data: changed } = await change();
    assert.equal(changed.id, original.id);
    assert.equal(changed.idempotencyKey, original.idempotencyKey);
    await change();
    const scheduleEvents = (await call(futurePath, { cookie })).data.events.filter(({ kind }) => kind === 'rescheduled');
    assert.equal(scheduleEvents.length, 1);
    assert.deepEqual(scheduleEvents[0].details, { previousScheduledAt: original.scheduledAt.toISOString(), scheduledAt: newTime });
    assert.equal(scheduleEvents[0].actorId, owner.user.id);

    const membership = await prisma.membership.create({ data: { workspaceId, userId: other.user.id, role: 'editor' } });
    try {
      await prisma.publishTask.update({ where: { id: original.id }, data: { scheduledAt: new Date(scheduledAt) } });
      assert.equal(await worker.get(TasksService).dispatchDue(), 1);
      await call(futurePath + '/cancel', { method: 'POST', cookie: otherCookie,
        body: { reason: '安排有误', verification: '核对尚未发布' }, status: 403 });
      await post(futurePath + '/cancel', { reason: '安排有误' }, 400);
      const { data: canceled } = await post(futurePath + '/cancel', { reason: '安排有误', verification: '查平台后台尚未发布' }, 200);
      assert.equal(canceled.canceledById, owner.user.id);
      await post(futurePath + '/cancel', { reason: '再次提交' }, 409);
      await post(futurePath + '/retry', { scheduledAt: newTime }, 409);
      const evidence = { state: 'published', reason: '运营反馈交接后实际已发布', remoteUrl: 'https://example.test/corrected' };
      await call(futurePath + '/result', { method: 'POST', cookie: otherCookie, body: evidence, status: 403 });
      await post(futurePath + '/result', { ...evidence, reason: ' ' }, 400);
      const { data: { assetId } } = await post(futurePath + '/evidence', file(png, '更正凭证.png'));
      const corrections = await Promise.all(Array.from({ length: 2 }, () => fetch(base + futurePath + '/result', {
        method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ ...evidence, evidenceAssetId: assetId }),
      })));
      assert.deepEqual(corrections.map(({ status }) => status).sort(), [200, 409]);
      const { data: corrected } = await call(futurePath, { cookie });
      assert.equal(corrected.status, 'published');
      assert.equal(corrected.executionChannel, 'manual');
      assert.equal(corrected.idempotencyKey, original.idempotencyKey);
      assert.equal(corrected.canceledAt, null);
      assert.equal(corrected.result.evidenceAssetId, assetId);
      assert.ok(corrected.notificationDeliveries.every((delivery) => delivery.status === 'skipped'));
      const correctionsLogged = corrected.events.filter(({ kind }) => kind === 'corrected');
      assert.equal(correctionsLogged.length, 1);
      assert.equal(correctionsLogged[0].details.previous.cancelReason, '安排有误');
      assert.equal(correctionsLogged[0].details.previous.canceledById, owner.user.id);
      assert.equal(correctionsLogged[0].details.next.evidenceAssetId, assetId);
    } finally {
      await prisma.membership.delete({ where: { id: membership.id } });
    }
  });

  await t.test('结果不明必须先核对，原任务可重试一次并保留旧回执与截图', async () => {
    const { data: draft } = await post(own + '/manuscripts', { title: '核对与重试', body: '待发布内容' });
    const draftPath = own + '/manuscripts/' + draft.id;
    await post(draftPath + '/assets', file(sourcePng));
    const { data: [version] } = await post(draftPath + '/generate', { platforms: ['xiaohongshu'] });
    await post(own + '/variants/' + version.id + '/confirm', {});
    const { data: { items: [item] } } = await post(own + '/tasks',
      { accountIds: [account.id], variantIds: [version.id], scheduledAt });
    const taskPath = own + '/tasks/' + item.id;
    const newTime = new Date(Date.now() + 3 * 3600_000).toISOString();
    const original = await prisma.publishTask.findUniqueOrThrow({ where: { id: item.id } });
    const dispatch = worker.get(TasksService);
    assert.equal(await dispatch.dispatchDue(), 1);
    const { data: { assetId: previousEvidence } } = await post(taskPath + '/evidence', file(png, '首次核对.png'));
    await post(taskPath + '/result', { state: 'unknown', note: '结果未知', evidenceAssetId: previousEvidence }, 200);
    await post(taskPath + '/retry', { scheduledAt: newTime }, 409);
    await post(taskPath + '/verify', { outcome: 'unresolved', reason: '暂未找到原作品，继续查看后台' }, 200);
    assert.equal((await call(taskPath, { cookie })).data.status, 'unknown');
    await post(taskPath + '/verify', { outcome: 'published', reason: '查到作品' }, 400);
    await post(taskPath + '/verify', { outcome: 'not_received', reason: '核对后台和操作记录，确认未发布' }, 200);
    const retries = await Promise.all(Array.from({ length: 2 }, () => fetch(base + taskPath + '/retry', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ scheduledAt: newTime }),
    })));
    assert.deepEqual(retries.map(({ status }) => status).sort(), [200, 409]);
    const { data: retried } = await call(taskPath, { cookie });
    assert.equal(retried.idempotencyKey, original.idempotencyKey);
    assert.equal(retried.handedOffAt, null);
    assert.equal(retried.result.evidenceAssetId, previousEvidence);
    assert.equal(retried.events.filter(({ kind }) => kind === 'retried').length, 1);
    await prisma.publishTask.update({ where: { id: item.id }, data: { scheduledAt: new Date(scheduledAt) } });
    assert.equal(await dispatch.dispatchDue(), 1);
    await post(taskPath + '/result', { state: 'failed', note: '确认第二次失败' }, 200);
    await post(taskPath + '/retry', { scheduledAt: newTime }, 409);
    await post(taskPath + '/result', { state: 'published', reason: '补发成功', remoteUrl: 'https://example.test/published' }, 200);
    const { data: finished } = await call(taskPath, { cookie });
    assert.equal(finished.status, 'published');
    const secondResult = finished.events.filter((event) => event.fromStatus === 'handed_off' && event.kind === 'result').at(-1);
    assert.equal(secondResult.actorId, owner.user.id);
    assert.equal(secondResult.details.previous.evidenceAssetId, previousEvidence);
    const historical = await fetch(base + taskPath + '/evidence?assetId=' + previousEvidence, { headers: { cookie } });
    assert.equal(historical.status, 200);
    assert.deepEqual(Buffer.from(await historical.arrayBuffer()), png);
  });

  await t.test('B 站 UID 不能绑定账号，旧登记无法排期或继续交接', async () => {
    const route = own + '/accounts/bilibili/manual';
    const profileUrl = 'https://space.bilibili.com/246801357';
    const registration = { displayName: '专栏人工账号', profile: profileUrl + '/?from=test', confirmed: true };
    await post(route, registration, 404);
    assert.equal(await prisma.channelAccount.count({ where: { workspaceId, platform: 'bilibili' } }), 0);
    const bilibili = await prisma.channelAccount.create({
      data: { workspaceId, platform: 'bilibili', channelKind: 'manual', displayName: registration.displayName,
        externalId: 'manual-bili-uid:246801357', authStatus: 'active', authCheckedAt: new Date(), authAuthorizedBy: owner.user.id },
    });
    const { data: accounts } = await call(own + '/accounts', { cookie });
    const registered = accounts.find(({ id }) => id === bilibili.id);
    assert.equal(registered.profileUrl, profileUrl);
    assert.equal(registered.identityVerified, false);
    assert.equal(registered.identityCheckedAt, null);
    assert.equal(registered.availableForHandoff, false);
    assert.equal(registered.availableForOfficial, false);
    assert.equal(registered.hasCredentials, false);
    assert.equal(registered.authAuthorizedBy, undefined);
    await call(`${own}/accounts/${bilibili.id}`, {
      method: 'PATCH', cookie, body: { profileUrl: 'https://space.bilibili.com/999999999' }, status: 409,
    });
    const { data: biliPatched } = await call(`${own}/accounts/${bilibili.id}`, {
      method: 'PATCH', cookie, body: { profileUrl: profileUrl + '/?from=edit' },
    });
    assert.equal(biliPatched.profileUrl, profileUrl);
    const official = await fixtureAccount('bilibili', 'official', '专栏官方账号');
    const { data: [article] } = await post(source + '/generate', { platforms: ['bilibili'] });
    await post(own + '/variants/' + article.id + '/confirm', {});
    const articleSchedule = { variantIds: [article.id], accountIds: [bilibili.id], scheduledAt };
    await post(own + '/tasks', { ...articleSchedule, accountIds: [account.id] }, 400);
    await post(own + '/tasks', { ...articleSchedule, accountIds: [official.id] }, 409);
    const blocked = await post(own + '/tasks', articleSchedule, 409);
    assert.match(blocked.data.message, /官方授权/u);
    const { contentHash } = await prisma.variant.findUniqueOrThrow({ where: { id: article.id } });
    const articleTask = await prisma.publishTask.create({
      data: { workspaceId, accountId: bilibili.id, variantId: article.id, variantContentHash: contentHash,
        createdById: owner.user.id, scheduledAt: new Date(scheduledAt), idempotencyKey: randomUUID() },
    });
    const articlePath = own + '/tasks/' + articleTask.id;
    assert.equal(await worker.get(TasksService).dispatchDue(), 0);
    const { data: paused } = await call(articlePath, { cookie });
    assert.equal(paused.status, 'paused');
    assert.match(paused.lastError, /官方授权/u);
    await post(articlePath + '/resume', { scheduledAt: new Date(Date.now() + 60_000).toISOString() }, 409);

    const handedOffAt = new Date();
    await prisma.publishTask.update({ where: { id: articleTask.id },
      data: { status: 'handed_off', executionChannel: 'manual', handedOffAt } });
    await call(articlePath + '/handoff', { cookie, status: 409 });
    await post(articlePath + '/result', { state: 'published', remoteUrl: 'https://example.test/article' }, 409);
    const { NotificationsService } = await import('../dist/notifications/notifications.service.js');
    const notifications = worker.get(NotificationsService);
    await notifications.enqueueHandoff(prisma, workspaceId, articleTask.id, handedOffAt);
    await notifications.deliverDue();
    const legacyReminder = await prisma.notificationDelivery.findFirstOrThrow({
      where: { taskId: articleTask.id, kind: 'handoff_ready' },
    });
    assert.equal(legacyReminder.status, 'skipped');
    assert.equal(legacyReminder.attempts, 0);
    await post(articlePath + '/cancel', { reason: '旧账号停用', verification: '确认尚未发布' }, 200);
  });

  await t.test('标题、正文、话题均为 1 且无图片时仍返回完整版本快照', async () => {
    const { data: textOnly } = await post(own + '/manuscripts', { title: '1', body: '1', tags: ['1'] });
    const textPath = own + '/manuscripts/' + textOnly.id;
    await post(textPath + '/generate', { platforms: ['xiaohongshu', 'bilibili'] });
    const { data } = await call(textPath, { cookie });
    assert.equal(data.variants.length, 2);
    for (const item of data.variants) {
      assert.deepEqual(item.assets, []);
      assert.equal(item.snapshotVersion, 1);
      const { data: check } = await call(own + '/variants/' + item.id + '/check', { cookie });
      assert.deepEqual(check.issues.map(({ code }) => code), item.platform === 'xiaohongshu' ? ['images_missing'] : []);
    }
  });

  await t.test('旧稿可分页审核，退回与确认互斥，作者修改后重新送审', async (reviewTest) => {
    const membership = await prisma.membership.create({
      data: { workspaceId, userId: other.user.id, role: 'viewer' },
    });
    reviewTest.after(() => prisma.membership.delete({ where: { id: membership.id } }));
    const oldTime = new Date('2020-01-01T00:00:00.000Z');
    const draftData = { workspaceId, createdById: owner.user.id, title: '旧待审核稿', body: '待修改正文', createdAt: oldTime };
    const old = await prisma.manuscript.create({ data: draftData });
    const sameTime = await prisma.manuscript.create({ data: { ...draftData, title: '同刻待审核稿' } });
    await prisma.manuscript.createMany({ data: Array.from({ length: 101 }, (_, index) => ({
      ...draftData, createdAt: new Date('2021-01-01T00:00:00.000Z'), title: `新原稿 ${index}`,
    })) });
    const generate = async (id) => (await post(`${own}/manuscripts/${id}/generate`, { platforms: ['bilibili'] })).data[0];
    const version = await generate(old.id);
    const sibling = await generate(sameTime.id);
    const path = own + '/variants/' + version.id;
    const list = (query, session = cookie, status = 200) => call(own + '/manuscripts?' + query, { cookie: session, status });
    assert.ok(!(await list('')).data.some(({ id }) => id === old.id));
    const first = await list('review=pending&limit=1', otherCookie);
    assert.ok(first.data.nextCursor);
    await list('review=returned&cursor=' + first.data.nextCursor, otherCookie, 400);
    await call(foreign + '/manuscripts?review=pending&cursor=' + first.data.nextCursor, { cookie: otherCookie, status: 400 });
    const ids = [];
    let page = first.data;
    while (true) {
      ids.push(...page.items.map(({ id }) => id));
      if (!page.nextCursor) break;
      assert.ok(ids.length < 20);
      page = (await list('review=pending&limit=1&cursor=' + page.nextCursor, otherCookie)).data;
    }
    assert.equal(new Set(ids).size, ids.length);
    assert.deepEqual(ids.slice(-2), [old.id, sameTime.id].sort().reverse());

    const reject = (target, reason, session, status) => call(target + '/reject', {
      cookie: session, method: 'POST', body: { reason }, status,
    });
    await reject(path, '调整标题', otherCookie, 403);
    await prisma.membership.update({ where: { id: membership.id }, data: { role: 'reviewer' } });
    await reject(foreign + '/variants/' + version.id, '跨工作室', otherCookie, 404);
    await reject(path, '  ', otherCookie, 400);
    const { data: rejected } = await reject(path, '  调整标题  ', otherCookie, 201);
    assert.equal(rejected.reason, '调整标题');
    assert.equal(rejected.reviewerId, other.user.id);
    assert.ok(rejected.createdAt);
    await reject(path, '重复退回', otherCookie, 409);
    await post(path + '/confirm', {}, 409);
    assert.ok(!(await list('review=pending')).data.items.some(({ id }) => id === old.id));
    assert.deepEqual((await list('review=returned')).data.items.map(({ id }) => id), [old.id]);
    assert.deepEqual((await list('review=returned', otherCookie)).data.items, []);
    const detail = () => call(own + '/manuscripts/' + old.id, { cookie });
    const { data: returned } = await detail();
    assert.equal(returned.variants[0].returned, true);
    assert.deepEqual(returned.variants[0].rejections, [rejected]);
    const { data: { variant: revised } } = await call(path, { cookie, method: 'PATCH', body: { title: '修订后标题' } });
    assert.ok((await list('review=pending')).data.items.some(({ id }) => id === old.id));
    assert.deepEqual((await list('review=returned')).data.items, []);
    await post(own + '/variants/' + revised.id + '/confirm', {});
    await reject(own + '/variants/' + revised.id, '已确认', otherCookie, 409);
    assert.deepEqual((await detail()).data.variants.find(({ id }) => id === version.id).rejections, [rejected]);

    const siblingPath = base + own + '/variants/' + sibling.id;
    const [confirmed, declined] = await Promise.all([
      fetch(siblingPath + '/confirm', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' }),
      fetch(siblingPath + '/reject', { method: 'POST', headers: { cookie: otherCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ reason: '并发退回' }) }),
    ]);
    assert.deepEqual([confirmed.status, declined.status].sort(), [201, 409]);
    await Promise.all([confirmed.json(), declined.json()]);
  });

  await t.test('对标作品导入去重、选题隔离与原稿来源', async (topicTest) => {
    const membership = await prisma.membership.create({ data: { workspaceId, userId: other.user.id, role: 'reviewer' } });
    topicTest.after(() => prisma.membership.delete({ where: { id: membership.id } }));
    const works = own + '/topics/works';
    const externalId = 'shared-external-id';
    const sourceUrl = 'https://www.bilibili.com/video/BV1example';
    const bilibili = {
      platform: 'bilibili', externalId, sourceUrl, creatorId: 'sample', creator: '示例博主',
      description: '3 个拍摄建议 #视频', mediaType: 'video', publishedOn: '2026-11-20', likes: 0, comments: null,
    };
    const xhs = { ...bilibili, platform: 'xiaohongshu', mediaType: 'images', sourceUrl: null, publishedOn: '2026-11-19' };
    await call(works, { cookie: otherCookie, status: 403 });
    await post(works + '/import', { works: [{ ...bilibili, sourceUrl: 'javascript:alert(1)' }] }, 400);
    assert.deepEqual((await post(works + '/import', { works: [bilibili, bilibili, xhs] })).data, { imported: 2 });
    const result = await call(works + '?platform=bilibili&from=2026-11-20&to=2026-11-20&creator=sample', { cookie });
    const [item] = result.data.items;
    assert.equal(result.data.total, 1);
    assert.equal(item.likes, 0);
    assert.equal(item.comments, null);
    assert.equal(item.publishedOn, '2026-11-20T00:00:00.000Z');
    await call(works + '/' + item.id, { cookie, method: 'PATCH', body: { saved: true, note: '从真实案例切入' } });
    await post(works + '/import', { works: [{ ...bilibili, sourceUrl: null, likes: 30 }] });
    const saved = (await call(works + '?saved=true', { cookie })).data.items;
    assert.deepEqual(saved.map(({ id, likes, note, sourceUrl }) => ({ id, likes, note, sourceUrl })),
      [{ id: item.id, likes: 30, note: '从真实案例切入', sourceUrl }]);
    const itemPath = works + '/' + item.id;
    await call(itemPath, { cookie, method: 'PATCH', body: { note: '先对比两个拍摄角度' } });
    const [edited] = (await call(works + '?saved=true', { cookie })).data.items;
    assert.equal(edited.savedAt, saved[0].savedAt);
    assert.equal(edited.note, '先对比两个拍摄角度');
    await call(itemPath, { cookie, method: 'PATCH', body: { saved: false } });
    await call(itemPath, { cookie, method: 'PATCH', body: { note: '移出后仍可编辑' } });
    const [removed] = (await call(works + '?platform=bilibili', { cookie })).data.items;
    assert.equal(removed.savedAt, null);
    assert.equal(removed.note, '移出后仍可编辑');
    await call(itemPath, { cookie, method: 'PATCH', body: {}, status: 400 });
    const foreignWorks = foreign + '/topics/works';
    assert.equal((await call(foreignWorks, { cookie: otherCookie })).data.total, 0);
    await call(foreignWorks + '/' + item.id, { cookie: otherCookie, method: 'PATCH', body: { saved: true }, status: 404 });
    const draft = { title: '我的创作原稿', body: '这是自己的创作角度和正文。' };
    await call(foreignWorks + '/' + item.id + '/manuscript', { cookie: otherCookie, method: 'POST', body: draft, status: 404 });
    const { data: created } = await post(works + '/' + item.id + '/manuscript', draft);
    const { data: manuscript } = await call(own + '/manuscripts/' + created.id, { cookie });
    assert.equal(manuscript.referenceUrl, sourceUrl);
    assert.equal(manuscript.body, draft.body);
    const [noLink] = (await call(works + '?platform=xiaohongshu', { cookie })).data.items;
    assert.equal(noLink.sourceUrl, null);
    const fromNoLink = (await post(works + '/' + noLink.id + '/manuscript', draft)).data;
    assert.equal((await call(own + '/manuscripts/' + fromNoLink.id, { cookie })).data.referenceUrl, null);
    const { data: [variant] } = await post(own + '/manuscripts/' + created.id + '/generate', { platforms: ['bilibili'] });
    assert.ok(!variant.body.includes(sourceUrl));
  });

  await t.test('按用户条件采集公开来源，手动与定时去重并保留失败状态', async (sourceTest) => {
    const { TopicCollector } = await import('../dist/content/topic-collector.service.js');
    const { matchingEvidence } = await import('../dist/content/topic-feeds.js');
    assert.equal(matchingEvidence('ai', { title: 'Flying a plane', summary: 'See contact details https://example.test/ai' }), null);
    assert.equal(matchingEvidence('ai', { title: '从 AI-powered 工具说起', summary: '' }).field, 'title');
    assert.equal(matchingEvidence('地铁', { title: '地铁接驳怎么骑', summary: '' }).field, 'title');
    const clipped = matchingEvidence('ai', { title: '', summary: 'AI ' + 'x'.repeat(46) + '🚀' });
    assert.equal(clipped.excerpt, 'AI ' + 'x'.repeat(46) + '…');
    const fetch = globalThis.fetch;
    let requests = 0;
    let limited = false;
    let waitingForDelete;
    globalThis.fetch = async (input, options) => {
      if (input instanceof URL && input.origin === 'https://www.youtube.com') {
        assert.equal(input.searchParams.get('channel_id'), 'UCBa659QWEk1AI4Tg--mrJ2A');
        return new Response(`<feed xmlns="http://www.w3.org/2005/Atom" xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/"><entry>
          <yt:videoId>abcdefghijk</yt:videoId><title>我的骑行记录</title>
          <link rel="alternate" href="https://www.youtube.com/watch?v=abcdefghijk" />
          <media:group><media:description>讲一讲地铁接驳的步骤</media:description>
          <media:thumbnail url="https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg" />
          <media:community><media:statistics views="3000000000" /></media:community></media:group>
        </entry><entry><yt:videoId>mnopqrstuvw</yt:videoId><title>地铁换乘地图</title>
          <link rel="alternate" href="https://www.youtube.com/watch?v=mnopqrstuvw" />
          <media:group><media:thumbnail url="https://example.test/untrusted.jpg" /></media:group>
        </entry></feed>`);
      }
      if (!(input instanceof URL) || input.origin !== 'https://mastodon.social') return fetch(input, options);
      assert.equal(input.pathname, '/tags/%E9%AA%91%E8%A1%8C.rss');
      requests++;
      if (waitingForDelete) {
        waitingForDelete.started();
        await waitingForDelete.release;
        return new Response(`<rss version="2.0"><channel><title>骑行</title>
          <item><title>最新地铁接驳</title><link>https://mastodon.social/@other/300</link></item>
        </channel></rss>`);
      }
      if (limited) return new Response(null, { status: 429 });
      return new Response(`<rss version="2.0"><channel><title>骑行</title>
        <item><title>地铁接驳怎么骑</title><link>https://mastodon.social/@other/100</link></item>
        <item><title>周末露营</title><link>https://mastodon.social/@other/200</link></item>
      </channel></rss>`);
    };
    sourceTest.after(() => { globalThis.fetch = fetch; });
    const sources = own + '/topics/sources';
    await post(sources, { provider: 'rss', target: 'https://127.0.0.1/admin' }, 400);
    const { data: source } = await post(sources, { provider: 'mastodon', target: '#骑行', keyword: '地铁' });
    assert.equal((await post(sources, { provider: 'mastodon', target: '#骑行', keyword: '地铁' })).data.id, source.id);
    const sync = sources + '/' + source.id + '/sync';
    const [first, second] = await Promise.all([post(sync, {}), post(sync, {})]);
    assert.deepEqual([first.data.status, second.data.status].sort(), ['busy', 'ok']);
    assert.equal(requests, 1);
    const read = () => call(own + '/topics/works?platform=mastodon', { cookie });
    const { data: { items: [item], total } } = await read();
    assert.equal(total, 1);
    assert.equal(item.description, '地铁接驳怎么骑');
    assert.equal(item.sourceUrl, 'https://mastodon.social/@other/100');
    assert.equal(item.matches[0].field, 'title');
    assert.match(item.matches[0].excerpt, /地铁/);
    assert.equal(item.matches[0].source.id, source.id);
    await call(foreign + '/topics/sources/' + source.id + '/sync', { cookie: otherCookie, method: 'POST', body: {}, status: 404 });
    const rerun = async () => {
      await prisma.topicSource.update({ where: { id: source.id }, data: { nextRunAt: new Date(0) } });
      await worker.get(TopicCollector).runDue(new AbortController().signal);
    };
    await rerun();
    assert.equal(requests, 2);
    const rerunItem = (await read()).data.items[0];
    assert.equal(rerunItem.id, item.id);
    assert.equal(rerunItem.matches.length, 1);
    limited = true;
    await rerun();
    const { data: [status] } = await call(sources, { cookie });
    assert.ok(status.lastSuccessAt);
    assert.match(status.lastError, /请求过多/);
    assert.equal((await read()).data.total, 1);
    await call(sources + '/' + source.id, { cookie, method: 'PATCH', body: { enabled: false } });
    await rerun();
    assert.equal(requests, 3);

    const sourcePath = sources + '/' + source.id;
    await call(foreign + '/topics/sources/' + source.id, { cookie: otherCookie, method: 'DELETE', status: 404 });
    await call(sourcePath, { cookie, method: 'PATCH', body: { enabled: true } });
    const reachedFeed = Promise.withResolvers();
    const releaseFeed = Promise.withResolvers();
    waitingForDelete = { started: reachedFeed.resolve, release: releaseFeed.promise };
    const inFlight = post(sync, {});
    try {
      await Promise.race([reachedFeed.promise, inFlight.then(() => { throw new Error('采集提前结束'); })]);
      await call(sourcePath, { cookie, method: 'DELETE' });
      await call(sourcePath, { cookie, method: 'DELETE' });
    } finally { releaseFeed.resolve(); }
    assert.equal((await inFlight).data.status, 'busy');
    assert.equal((await call(sources, { cookie })).data.length, 0);
    await post(sync, {}, 404);
    await call(sourcePath, { cookie, method: 'PATCH', body: { enabled: true }, status: 404 });
    await rerun();
    assert.equal(requests, 4);
    const retained = (await read()).data;
    assert.equal(retained.total, 1);
    assert.equal(retained.items[0].matches[0].source.id, source.id);
    const history = (await call(sourcePath + '/changes', { cookie })).data;
    const deletions = history.filter(({ action }) => action === 'source_deleted');
    assert.equal(deletions.length, 1);
    assert.equal(deletions[0].actorId, owner.user.id);
    const readded = (await post(sources, { provider: 'mastodon', target: '#骑行', keyword: '地铁' })).data;
    assert.equal(readded.id, source.id);
    assert.equal(readded.enabled, true);
    assert.equal(readded.deletedAt, null);
    await call(sourcePath, { cookie, method: 'DELETE' });

    const youtube = (await post(sources, { provider: 'youtube', target: 'UCBa659QWEk1AI4Tg--mrJ2A', keyword: '地铁' })).data;
    await post(sources + '/' + youtube.id + '/sync', {});
    const { data: { items: videos } } = await call(own + '/topics/works?platform=youtube', { cookie });
    assert.equal(videos.length, 2);
    const video = videos.find((entry) => entry.sourceUrl.endsWith('abcdefghijk'));
    assert.equal(video.coverUrl, 'https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg');
    assert.equal(video.views, 3_000_000_000);
    assert.equal(video.matches[0].field, 'summary');
    assert.equal(video.matches[0].source.keyword, '地铁');
    const otherVideo = videos.find((entry) => entry.sourceUrl.endsWith('mnopqrstuvw'));
    assert.equal(otherVideo.coverUrl, null);
    assert.equal(otherVideo.views, null);
  });

  await t.test('旧规则误命中不再进入作品列表、选题池和原稿入口', async (rejectTest) => {
    const stale = await prisma.topicSource.create({
      data: { workspaceId, provider: 'mastodon', target: '#旧规则误命中', keyword: 'ai' },
    });
    const work = await prisma.topicWork.create({
      data: {
        workspaceId, platform: 'mastodon', externalId: 'legacy-false-positive', origin: 'feed', mediaType: 'text',
        description: 'Flying a plane badly, on purpose.\nSee contact details inside.',
        legacyRuleRejected: null, savedAt: new Date(), note: '保留的备注',
      },
    });
    await prisma.topicMatch.create({
      data: {
        workspaceId, sourceId: stale.id, workId: work.id, field: 'summary',
        excerpt: 'See contact details inside.', seenAt: new Date(),
      },
    });
    rejectTest.after(async () => {
      await prisma.topicMatch.deleteMany({ where: { workspaceId, workId: work.id } });
      await prisma.topicWork.delete({ where: { id: work.id } });
      await prisma.topicSource.delete({ where: { id: stale.id } });
    });

    const list = (query) => call(own + '/topics/works?platform=mastodon' + query, { cookie });
    const before = await list('');
    assert.ok(before.data.items.some(({ description }) => description === '地铁接驳怎么骑'));
    assert.ok(!before.data.items.some(({ id }) => id === work.id));
    assert.ok(!(await list('&saved=true')).data.items.some(({ id }) => id === work.id));
    const rejected = await prisma.topicWork.findUniqueOrThrow({ where: { id: work.id } });
    assert.equal(rejected.legacyRuleRejected, true);
    assert.ok(rejected.savedAt);
    assert.equal(rejected.note, '保留的备注');
    await call(own + '/topics/works/' + work.id, { cookie, method: 'PATCH', body: { saved: false }, status: 404 });
    await call(own + '/topics/works/' + work.id + '/manuscript', {
      cookie, method: 'POST', body: { title: '原稿', body: '正文' }, status: 404,
    });
    await call(own + '/topics/works/' + work.id + '/analyze', {
      cookie, method: 'POST', body: { goal: '测试误命中样本' }, status: 404,
    });
  });

  await t.test('选题表现按同类样本计算，跨平台匹配和操作记录限当前工作室', async () => {
    const works = own + '/topics/works';
    const title = '周末骑行：两小时的城市路线';
    const base = { creatorId: 'cycling-example', creator: '示例作者', mediaType: 'video', publishedOn: '2026-11-23',
      likes: null, comments: null, sourceUrl: null, platform: 'douyin' };
    const tracked = { ...base, externalId: 'riding-primary', description: title, views: 980 };
    await post(works + '/import', { works: [
      tracked, ...[100, 120, 180].map((views, index) => ({ ...base, externalId: 'riding-peer-' + index,
        description: '同作者对照作品 ' + index, views })),
      { ...base, platform: 'kuaishou', externalId: 'riding-possible', description: '周末骑行｜两小时的城市路线', views: 5 },
      { ...base, platform: 'xiaohongshu', externalId: 'riding-old', description: title, publishedOn: '2026-11-10', views: 9 },
    ] });
    await call(foreign + '/topics/works/import', { cookie: otherCookie, method: 'POST', status: 201,
      body: { works: [{ ...tracked, platform: 'instagram', externalId: 'from-another-workspace' }] } });
    const { data: { items } } = await call(works + '?platform=douyin', { cookie });
    const item = items.find(({ externalId }) => externalId === tracked.externalId);
    const itemPath = works + '/' + item.id;
    const { data } = await call(itemPath + '/insights', { cookie });
    assert.equal(data.heat.signal, 'high');
    assert.equal(data.heat.peers, 3);
    assert.equal(data.heat.median, 120);
    assert.deepEqual(data.matches.map(({ platform }) => platform), ['kuaishou']);
    assert.equal((await call(foreign + '/topics/works/' + item.id + '/insights', { cookie: otherCookie, status: 404 })).data.statusCode, 404);
    for (const note of ['初版备注', '更新备注', '更新备注']) {
      await call(itemPath, { cookie, method: 'PATCH', body: { note, saved: true } });
    }
    const { data: history } = await call(itemPath + '/changes', { cookie });
    assert.equal(history.length, 3);
    assert.equal(history[0].actorEmail, owner.user.email);
    assert.deepEqual(history[0].details.note, { before: '初版备注', after: '更新备注' });
    assert.equal(history[1].details.saved.after, true);
    assert.equal(history[2].action, 'report_imported');
    assert.deepEqual((await call(foreign + '/topics/works/' + item.id + '/changes', { cookie: otherCookie })).data, []);
  });

  await t.test('选题 AI 按需求分析、保存并复用结果，隔离成员历史和模型密钥', async (aiTest) => {
    const url = own + '/topics/ai';
    const apiKey = 'sk-unpublished-fixture-key';
    const item = await prisma.topicWork.create({ data: {
      workspaceId, platform: 'youtube', externalId: 'ai-brief-fixture', mediaType: 'video', origin: 'report',
      description: 'Flying a plane badly, on purpose.\nA flight training demonstration https://example.test/?token=ignore',
      note: '私有备注',
    } });
    const endpoint = own + '/topics/works/' + item.id + '/analyze';
    const historyUrl = own + '/topics/works/' + item.id + '/analyses';
    const goal = '为小商家做一期 AI 工具实测';
    const member = await prisma.membership.create({ data: { userId: other.user.id, workspaceId, role: 'editor' } });
    aiTest.after(() => prisma.membership.delete({ where: { id: member.id } }));
    assert.equal((await call(url, { cookie })).data.provider, null);
    assert.deepEqual((await call(historyUrl, { cookie })).data, []);
    await post(endpoint, { goal }, 409);
    await call(url, { cookie: otherCookie, method: 'PATCH', body: { provider: 'deepseek', apiKey }, status: 403 });
    const { data: config } = await call(url, { cookie, method: 'PATCH',
      body: { provider: 'deepseek', endpoint: 'https://api.deepseek.com', apiKey } });
    assert.deepEqual(config, {
      provider: 'deepseek', model: 'deepseek-flash',
      endpoint: 'https://api.deepseek.com/chat/completions', isLocal: false,
    });
    const encrypted = await prisma.topicAiSetting.findUnique({ where: { workspaceId } });
    assert.ok(encrypted.keyCiphertext && !encrypted.keyCiphertext.includes(apiKey));
    const { encryptPlatformSecret } = await import('../dist/accounts/platform-app.js');
    const legacyCiphertext = encryptPlatformSecret(['topic-ai', workspaceId, 'deepseek'], JSON.stringify({
      apiKey, endpoint: 'https://api.deepseek.com', model: config.model,
    }));
    await prisma.topicAiSetting.update({ where: { workspaceId }, data: { keyCiphertext: legacyCiphertext } });
    assert.equal((await call(url, { cookie })).data.endpoint, 'https://api.deepseek.com/chat/completions');
    await call(foreign + '/topics/works/' + item.id + '/analyze', { cookie: otherCookie, method: 'POST', body: { goal }, status: 404 });
    await call(foreign + '/topics/works/' + item.id + '/analyses', { cookie: otherCookie, status: 404 });
    assert.equal((await call(foreign + '/topics/ai', { cookie: otherCookie })).data.provider, null);

    const fetch = globalThis.fetch;
    let hallucination = false;
    let badKey = false;
    let probeStatus = 200;
    let probeCount = 0;
    let analysisRequests = 0;
    let probeBody = { choices: [{ finish_reason: 'stop', message: { content: 'OK, the service is reachable.' } }] };
    const analysisReplies = [];
    globalThis.fetch = async (url, options) => {
      if (url !== 'https://api.deepseek.com/chat/completions') return fetch(url, options);
      assert.equal(options.headers.authorization, 'Bearer ' + apiKey);
      assert.equal(options.redirect, 'error');
      const request = JSON.parse(options.body);
      assert.equal(request.stream, false);
      assert.deepEqual(request.thinking, { type: 'disabled' });
      if (request.messages.length === 1) {
        probeCount++;
        assert.equal(request.max_tokens, 128);
        assert.equal(request.response_format, undefined);
        assert.ok(!options.body.includes(item.note) && !options.body.includes(item.description));
        return probeStatus === 200
          ? Response.json(probeBody)
          : Response.json({ error: { message: 'upstream-internal-marker' } }, { status: probeStatus });
      }
      analysisRequests++;
      const payload = JSON.parse(request.messages[1].content);
      assert.ok(payload.goal.startsWith(goal));
      assert.equal(payload.summary, 'A flight training demonstration');
      assert.ok(!options.body.includes(item.note));
      if (badKey) return new Response(null, { status: 401 });
      const next = analysisReplies.shift();
      assert.deepEqual(request.response_format, next?.plain ? undefined : { type: 'json_object' });
      if (next && 'content' in next) {
        return Response.json({ choices: [{ finish_reason: next.reason ?? 'stop', message: {
          content: next.content, reasoning_content: 'internal-reasoning-marker',
        } }] });
      }
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
        relevance: 'low', judgment: '公开摘要是飞行训练，与 AI 工具实测不相关。',
        evidence: [{ field: 'summary', quote: hallucination ? '这条作品介绍 AI' : 'flight training' }],
        hook: { evidenceIndex: 0, device: '具体场景', effect: '飞行训练点明了场景。' },
        angles: [], nextCheck: '改找摘要明确提到工具名称和实测过程的作品。',
      }) } }] });
    };
    aiTest.after(() => { globalThis.fetch = fetch; });
    const testUrl = url + '/test';
    const probe = { provider: 'deepseek', endpoint: 'https://api.deepseek.com/v1', model: 'deepseek-v4-pro' };
    await call(testUrl, { cookie: otherCookie, method: 'POST', body: probe, status: 403 });
    await post(testUrl, { ...probe, endpoint: 'https://api.deepseek.com/anthropic' }, 400);
    await post(testUrl, { ...probe, endpoint: 'http://127.0.0.1:4000' }, 400);
    assert.equal(probeCount, 0);
    assert.deepEqual((await post(testUrl, probe)).data, { ok: true, model: 'deepseek-v4-pro' });
    assert.equal((await prisma.topicAiSetting.findUnique({ where: { workspaceId } })).keyCiphertext, legacyCiphertext);
    probeBody = { choices: [{ finish_reason: 'stop', message: { content: null } }] };
    assert.match((await post(testUrl, probe)).data.message, /正文为空/);
    probeBody = { output: [] };
    assert.match((await post(testUrl, probe)).data.message, /Chat Completions 格式/);
    probeStatus = 404;
    const missing = (await post(testUrl, probe)).data;
    assert.equal(missing.ok, false);
    assert.match(missing.message, /404.*接口地址和模型标识/);
    assert.ok(!JSON.stringify(missing).includes('upstream-internal-marker'));
    const analyzed = await call(endpoint, { cookie: otherCookie, method: 'POST', body: { goal }, status: 201 });
    assert.equal(analyzed.data.analysis.relevance, 'low');
    assert.equal(analyzed.data.analysis.hook.device, '具体场景');
    assert.deepEqual(analyzed.data.analysis.angles, []);
    const { ok: _ok, ...savedAnalysis } = analyzed.data;
    assert.ok(savedAnalysis.id && savedAnalysis.goal === goal && Date.parse(savedAnalysis.createdAt));
    assert.deepEqual((await call(historyUrl, { cookie: otherCookie })).data, [savedAnalysis]);
    assert.deepEqual((await call(historyUrl, { cookie })).data, []);
    assert.deepEqual((await call(endpoint, { cookie: otherCookie, method: 'POST', body: { goal }, status: 201 })).data, analyzed.data);
    assert.equal(analysisRequests, 1);
    const ownAnalysis = (await post(endpoint, { goal })).data;
    assert.notEqual(ownAnalysis.id, savedAnalysis.id);
    assert.equal(analysisRequests, 2);
    analysisReplies.push({ content: ' \n ' }, { plain: true });
    const fallback = (await post(endpoint, { goal: goal + '，补充画面建议' })).data;
    assert.equal(fallback.ok, true);
    assert.equal(analysisReplies.length, 0);
    analysisReplies.push({ content: null, reason: 'length' });
    const clipped = (await post(endpoint, { goal: goal + '，比较镜头长度' })).data;
    assert.match(clipped.message, /超过长度限制/);
    assert.ok(!JSON.stringify(clipped).includes('internal-reasoning-marker'));
    hallucination = true;
    assert.match((await post(endpoint, { goal: goal + '，核对素材' })).data.message, /引用无法/);
    badKey = true;
    assert.match((await post(endpoint, { goal: goal + '，比较分镜' })).data.message, /拒绝了密钥/);
    const personalHistory = (await call(historyUrl, { cookie })).data;
    assert.deepEqual(personalHistory.map(({ id }) => id), [fallback.id, ownAnalysis.id]);
    assert.equal((await call(url, { cookie })).data.model, 'deepseek-flash');
  });

  await t.test('只能通过小红书官方身份核验新增账号', async (test) => {
    let approved = false;
    let webScanEnabled = false;
    const settingsPath = own + '/accounts/platform-settings';
    const settingsSecret = 'xiaohongshu-workspace-test-secret';
    const application = { appId: process.env.XIAOHONGSHU_APP_ID, appSecret: settingsSecret };
    await call(settingsPath + '/xiaohongshu', { cookie: otherCookie, method: 'PATCH', body: application, status: 403 });
    await call(settingsPath + '/xiaohongshu', { cookie, method: 'PATCH', body: { ...application, appSecret: '' }, status: 400 });
    assert.deepEqual((await call(settingsPath + '/xiaohongshu', { cookie, method: 'PATCH', body: application })).data,
      { configured: true });
    assert.deepEqual((await call(settingsPath, { cookie })).data,
      { xiaohongshu: true, bilibili: true, bilibiliSandbox: false,
        bilibiliOAuthOrigin: process.env.PUBLIC_BASE_URL ? new URL(process.env.PUBLIC_BASE_URL).origin : null });
    const storedApp = await prisma.platformAppSetting.findUniqueOrThrow({
      where: { workspaceId_platform: { workspaceId, platform: 'xiaohongshu' } },
    });
    assert.equal(storedApp.updatedById, owner.user.id);
    assert.ok(!storedApp.secretCiphertext.includes(settingsSecret));
    await call(settingsPath + '/xiaohongshu', {
      cookie, method: 'PATCH', body: { ...application, appId: 'a-different-app' }, status: 409,
    });
    let xiaohongshuOpenId = 'verified-fixture';
    let xhsNickname = '平台返回昵称';
    const localFetch = globalThis.fetch;
    test.mock.method(globalThis, 'fetch', (input, options) => {
      const url = new URL(input);
      if (url.origin !== 'https://openaccount.xiaohongshu.com') return localFetch(input, options);
      const body = JSON.parse(options.body);
      const result = (data) => Response.json({ code: 0, success: true, data });
      switch (url.pathname.split('/').at(-1)) {
        case 'code':
          assert.deepEqual(body.scopes, ['basic_info']);
          assert.equal(body.app_secret, settingsSecret);
          if (!webScanEnabled) return Response.json({ code: 37007, success: false, data: null });
          return result({
            device_code: 'private-device-fixture',
            verification_uri_complete: 'https://openaccount.xiaohongshu.com/device?user_code=ABCD-EFGH',
            user_code: 'ABCD-EFGH', expires_in: 600, interval: 1,
          });
        case 'token':
          assert.equal(body.app_secret, settingsSecret);
          assert.equal(body.device_code, 'private-device-fixture');
          return approved ? result({ access_token: 'private-token-fixture', open_id: xiaohongshuOpenId, scope: ['basic_info'] })
            : Response.json({ code: 37002, success: false, data: null });
        case 'batch_get_min_user_info':
          assert.equal(options.headers.authorization, 'Bearer private-token-fixture');
          return result({ open_id: xiaohongshuOpenId, nickname: xhsNickname });
        default: assert.fail('Unexpected XiaoHongShu request');
      }
    });
    for (const platform of ['bilibili', 'xiaohongshu']) {
      await post(own + '/accounts', { platform, channelKind: 'manual', displayName: '任意账号' }, 409);
    }
    const path = own + '/accounts/xiaohongshu/authorize';
    const otherPath = foreign + '/accounts/xiaohongshu/authorize';
    assert.match((await post(path, {}, 409)).data.message, /尚未开通 Web 扫码/u);
    webScanEnabled = true;
    // 扫码接入也必须遵守「单一矩阵组」：跨工作室的 groupId 在发起授权时就被拒绝。
    const { data: qrGroup } = await post(own + '/accounts/groups', { name: '扫码归属组', color: 'cyan' });
    const { data: foreignQrGroup } = await call(foreign + '/accounts/groups', {
      method: 'POST', cookie: otherCookie, status: 201, body: { name: '外部扫码组' },
    });
    await post(path, { groupId: foreignQrGroup.id }, 404);
    const { data: ticket } = await post(path, { groupId: qrGroup.id });
    assert.deepEqual(Object.keys(ticket).sort(), ['expiresAt', 'id', 'userCode', 'verificationUrl']);
    const poll = (id) => post(`${path}/${id}/poll`, {}, 200);
    await call(`${otherPath}/${ticket.id}/poll`, { method: 'POST', cookie: otherCookie, body: {}, status: 404 });
    await new Promise((resolve) => setTimeout(resolve, 1050));
    assert.equal((await poll(ticket.id)).data.status, 'pending');
    assert.equal(await prisma.channelAccount.count({ where: { workspaceId, externalId: 'verified-fixture' } }), 0);
    approved = true;
    await new Promise((resolve) => setTimeout(resolve, 1050));
    assert.equal((await poll(ticket.id)).data.status, 'connected');
    assert.equal((await poll(ticket.id)).data.status, 'connected');
    const { data: accounts } = await call(own + '/accounts', { cookie });
    const verified = accounts.find(({ displayName }) => displayName === '平台返回昵称');
    assert.equal(verified.identityVerified, true);
    assert.equal(verified.availableForHandoff, true);
    assert.equal(verified.availableForOfficial, false);
    const stored = await prisma.channelAccount.findUniqueOrThrow({ where: { id: verified.id } });
    assert.equal(stored.externalId, 'verified-fixture');
    assert.equal(stored.groupId, qrGroup.id);
    assert.deepEqual(stored.authScope, ['basic_info']);
    assert.equal(stored.credentials, null);
    assert.equal(stored.credentialsCiphertext, null);
    await call(own + '/accounts/' + verified.id, {
      method: 'PATCH', cookie, body: { channelKind: 'manual' }, status: 400,
    });
    await prisma.channelAccount.update({ where: { id: verified.id }, data: { channelKind: 'official', authStatus: 'pending' } });
    const { data: repeated } = await post(path, {});
    await new Promise((resolve) => setTimeout(resolve, 1050));
    assert.equal((await poll(repeated.id)).data.status, 'connected');
    assert.equal(await prisma.channelAccount.count({ where: { workspaceId, externalId: 'verified-fixture' } }), 1);
    assert.equal((await prisma.channelAccount.findUniqueOrThrow({ where: { id: verified.id } })).channelKind, 'manual');
    xiaohongshuOpenId = 'second-verified-fixture';
    const { data: secondTicket } = await post(path, {});
    await new Promise((resolve) => setTimeout(resolve, 1050));
    assert.equal((await poll(secondTicket.id)).data.status, 'connected');
    const { data: linked } = await call(own + '/accounts', { cookie });
    assert.deepEqual(linked.filter(({ displayName }) => displayName.startsWith('平台返回昵称'))
      .map(({ displayName }) => displayName).sort(), ['平台返回昵称', '平台返回昵称 (2)']);

    // 归档后同名账号重新接入：显示名要避开已归档记录，不能撞唯一索引报 500。
    xhsNickname = '归档重名号';
    xiaohongshuOpenId = 'archive-fixture';
    const { data: archivedTicket } = await post(path, {});
    await new Promise((resolve) => setTimeout(resolve, 1050));
    assert.equal((await poll(archivedTicket.id)).data.status, 'connected');
    const archivedAccount = await prisma.channelAccount.findFirstOrThrow({
      where: { workspaceId, externalId: 'archive-fixture' },
    });
    await call(own + '/accounts/' + archivedAccount.id, { method: 'DELETE', cookie });
    xiaohongshuOpenId = 'archive-fixture-2';
    const { data: sameNameTicket } = await post(path, {});
    await new Promise((resolve) => setTimeout(resolve, 1050));
    assert.equal((await poll(sameNameTicket.id)).data.status, 'connected');
    const { data: afterArchive } = await call(own + '/accounts', { cookie });
    assert.ok(afterArchive.some(({ displayName }) => displayName === '归档重名号 (2)'));
  });

  await t.test('B 站官方投稿使用已审快照，领取去重，回执回读及超时恢复', async (t) => {
    const { BilibiliAdapter, SandboxAdapter } = await import('@matrixark/adapters');
    const { encryptBilibiliCredentials, bilibiliCredentials } = await import('../dist/accounts/publish-account.js');
    const id = randomUUID();
    const externalId = 'bili-fixture-open-id';
    const credentials = encryptBilibiliCredentials({ id, workspaceId, externalId }, 'bili-token-fixture');
    let submissionCount = 0;
    let pollCount = 0;
    let lateTaskId;
    let incomplete = false;
    let matchingIdentity = true;
    let appSecret = process.env.BILIBILI_CLIENT_SECRET;
    const token = 'bili-token-fixture';
    const secondToken = 'second-bili-token-fixture';
    const authorizedToken = 'oauth-bili-token-fixture';
    t.mock.method(https, 'request', (input, options, callback) => {
      const url = new URL(input);
      assert.equal(url.origin, 'https://member.bilibili.com');
      const { headers, method } = options;
      const identities = { [token]: externalId, [secondToken]: 'second-bili-fixture-open-id', [authorizedToken]: 'oauth-bili-fixture-open-id' };
      const authorizedId = identities[headers['Access-Token']];
      assert.ok(authorizedId);
      assert.equal(headers['x-bili-content-md5'], 'd41d8cd98f00b204e9800998ecf8427e');
      const signed = Object.keys(headers).filter((key) => key.startsWith('x-bili-')).sort();
      const payload = signed.map((key) => key + ':' + headers[key]).join('\n');
      assert.equal(headers.Authorization, createHmac('sha256', appSecret).update(payload).digest('hex'));
      const req = new EventEmitter();
      req.end = (contents) => {
        void (async () => {
          let data;
          if (!contents) {
            assert.equal(method, 'GET');
            data = url.pathname.endsWith('/info')
              ? { openid: authorizedId, name: 'B 站授权账号' }
              : { openid: matchingIdentity ? authorizedId : 'different-open-id', scopes: ['USER_INFO', 'ATC_BASE', 'ATC_DATA'] };
          } else {
            assert.equal(headers['Content-Length'], contents.length);
            const form = await new Response(contents, { headers: { 'Content-Type': headers['Content-Type'] } }).formData();
            switch (url.pathname) {
              case '/arcopen/fn/article/upload/image':
                assert.equal(method, 'POST');
                assert.equal(form.get('file').type, 'image/png');
                assert.deepEqual(Buffer.from(await form.get('file').arrayBuffer()), sourcePng);
                data = { url: 'https://i0.hdslb.com/bfs/article/fixture.png' };
                break;
              case '/arcopen/fn/article/add':
                assert.equal(method, 'POST');
                assert.equal(form.get('category'), '100');
                assert.equal(form.get('template_id'), '4');
                assert.equal(form.get('image_urls'), 'https://i0.hdslb.com/bfs/article/fixture.png');
                assert.match(form.get('content'), /&lt;script&gt;/u);
                assert.match(form.get('content'), /<img src="https:\/\/i0\.hdslb\.com/u);
                assert.equal(form.has('client_token'), false);
                submissionCount++;
                data = incomplete ? {} : { id: 5467 };
                if (lateTaskId) await prisma.publishTask.update({
                  where: { id: lateTaskId }, data: { leaseExpiresAt: new Date(Date.now() - 1000) },
                });
                break;
              case '/arcopen/fn/data/art/stat':
                assert.equal(method, 'GET');
                assert.equal(form.get('ids'), '5467');
                pollCount++;
                data = { '5467': { id: 5467, state: pollCount === 1 ? 1 : 0, publish_time: pollCount === 1 ? 0 : 1638521942,
                  stats: { view: 1500, reply: 0, like: 12, favorite: 7 } } };
                break;
              default: assert.fail('Unexpected Bilibili request');
            }
          }
          const response = Readable.from([Buffer.from(JSON.stringify({ code: 0, request_id: 'fixture-trace', data }))]);
          response.statusCode = 200;
          callback(response);
        })().catch((error) => req.emit('error', error));
      };
      return req;
    });
    const adapter = new BilibiliAdapter({
      clientId: process.env.BILIBILI_CLIENT_ID, clientSecret: process.env.BILIBILI_CLIENT_SECRET,
    });
    const grant = await adapter.authorizedAccount(token);
    assert.equal(grant.openid, externalId);
    matchingIdentity = false;
    await assert.rejects(adapter.authorizedAccount(token), /身份核验失败/u);
    const biliAccount = await prisma.channelAccount.create({ data: {
      id, workspaceId, platform: 'bilibili', channelKind: 'official', displayName: grant.name, externalId,
      authCheckedAt: new Date(), authExpiresAt: new Date(Date.now() + 3_600_000),
      authStatus: 'active', authScope: grant.scopes, credentialsUpdatedAt: new Date(), ...credentials,
    } });
    assert.equal(bilibiliCredentials({ ...biliAccount, workspaceId: other.workspaces[0].id }), undefined);
    const { data: accounts } = await call(own + '/accounts', { cookie });
    assert.equal(accounts.find((account) => account.id === id).availableForOfficial, true);
    assert.ok(!JSON.stringify(accounts).includes(token));

    async function scheduleArticle(title, accountId = id, selectedMode) {
      const { data: [draft] } = await post(source + '/generate', { platforms: ['bilibili'] });
      const { data: { variant } } = await call(own + '/variants/' + draft.id, {
        method: 'PATCH', cookie, body: { title, body: '已审内容'.repeat(60) + '\n<script>', coverAssetId: image.id,
          platformFields: { category: 100, summary: '已审摘要'.repeat(60) } },
      });
      await post(own + '/variants/' + variant.id + '/confirm', {});
      const payload = { variantIds: [variant.id], accountIds: [accountId], scheduledAt,
        ...(selectedMode ? { accountModes: { [accountId]: selectedMode } } : {}) };
      const { data: { items: [task] } } = await post(own + '/tasks', payload);
      const { data: { items: [duplicate] } } = await post(own + '/tasks', payload, 200);
      assert.equal(duplicate.id, task.id);
      return task;
    }
    const dispatch = worker.get(TasksService);
    const replica = api.get(TasksService);
    const task = await scheduleArticle('官方专栏', id, 'official_api');
    assert.equal(task.selectedMode, 'official_api');
    assert.deepEqual((await Promise.all([dispatch.dispatchDue(), replica.dispatchDue()])).sort(), [0, 1]);
    const path = own + '/tasks/' + task.id;
    const { data: submitted } = await call(path, { cookie });
    assert.equal(submitted.executionChannel, 'official');
    assert.equal(submitted.status, 'submitted');
    assert.equal(submitted.result.remoteId, '5467');
    assert.equal(submitted.result.remoteUrl, null);
    assert.equal(submitted.events.at(-1).details.platform.requestId, 'fixture-trace');
    assert.equal(submissionCount, 1);
    const makePollDue = () => prisma.publishTask.update({ where: { id: task.id }, data: { updatedAt: new Date(0) } });
    await makePollDue();
    await Promise.all([dispatch.pollAutomaticResults(), replica.pollAutomaticResults()]);
    assert.equal(pollCount, 1);
    assert.equal((await call(path, { cookie })).data.status, 'under_review');
    await makePollDue();
    await replica.pollAutomaticResults();
    const { data: published } = await call(path, { cookie });
    assert.equal(published.status, 'published');
    assert.equal(published.result.remoteUrl, 'https://www.bilibili.com/read/cv5467');
    assert.equal(published.result.platformPublishedAt, '2021-12-03T08:59:02.000Z');
    assert.equal(submissionCount, 1);
    await Promise.all([dispatch.syncDueArticleMetrics(), replica.syncDueArticleMetrics()]);
    await dispatch.syncDueArticleMetrics();
    const autoStats = await prisma.publicationMetrics.findUniqueOrThrow({ where: { taskId: task.id } });
    assert.equal(autoStats.recordedById, null);
    assert.equal(autoStats.views, 1500);
    assert.equal(pollCount, 3);
    assert.equal(await prisma.publicationMetricSnapshot.count({ where: { taskId: task.id } }), 1);
    const { data: stats } = await post(path + '/metrics/sync', {}, 200);
    assert.equal(stats.source, 'platform');
    assert.equal(stats.views, 1500);
    assert.equal(stats.comments, 0);
    assert.equal(stats.shares, null);
    assert.equal((await call(path + '/metrics/history', { cookie })).data[0].source, 'platform');
    const { data: performance } = await call(own + '/tasks/performance?platform=bilibili&content=article', { cookie });
    assert.equal(performance.items.find((item) => item.id === task.id).result.metrics.favorites, 7);
    assert.equal(performance.summary[0].views, 1500);

    const unknown = await scheduleArticle('缺少文章 ID');
    incomplete = true;
    assert.equal(await dispatch.dispatchDue(), 1);
    assert.equal(await replica.dispatchDue(), 0);
    const unknownResult = await prisma.publishResult.findUniqueOrThrow({ where: { taskId: unknown.id } });
    assert.equal(unknownResult.state, 'unknown');
    assert.equal(unknownResult.remoteId, null);
    assert.equal(submissionCount, 2);
    const unknownPath = own + '/tasks/' + unknown.id;
    const futureTime = new Date(Date.now() + 3_600_000).toISOString();
    await post(unknownPath + '/retry', { scheduledAt: futureTime }, 409);
    await post(unknownPath + '/verify', { outcome: 'accepted', reason: '在 B 站找到了投稿', remoteId: '5467' }, 200);
    assert.equal((await call(unknownPath, { cookie })).data.result.remoteId, '5467');
    await prisma.publishTask.update({ where: { id: unknown.id }, data: { updatedAt: new Date(0) } });
    await dispatch.pollAutomaticResults();
    assert.equal((await call(unknownPath, { cookie })).data.status, 'published');
    assert.equal(submissionCount, 2);

    const late = await scheduleArticle('迟到回执');
    lateTaskId = late.id;
    incomplete = false;
    assert.equal(await dispatch.dispatchDue(), 1);
    assert.equal(await replica.dispatchDue(), 0);
    const { data: expired } = await call(own + '/tasks/' + late.id, { cookie });
    assert.equal(expired.status, 'unknown');
    assert.deepEqual(expired.events.map(({ kind }) => kind), ['created', 'claimed', 'late_receipt', 'result']);
    assert.equal(expired.events[2].details.remoteId, '5467');
    await post(own + '/tasks/' + late.id + '/verify', { outcome: 'not_received', reason: '尝试核对' }, 409);
    assert.equal(submissionCount, 3);

    appSecret = 'bilibili-workspace-test-secret';
    const { config } = await import('../dist/config.js');
    config.bilibili.enabled = false;
    t.after(() => { config.bilibili.enabled = true; });
    await call(own + '/accounts/platform-settings/bilibili', { cookie, method: 'PATCH',
      body: { appId: process.env.BILIBILI_CLIENT_ID, appSecret } });
    assert.deepEqual((await call(foreign + '/accounts/platform-settings', { cookie: otherCookie })).data,
      { xiaohongshu: true, bilibili: false, bilibiliSandbox: false,
        bilibiliOAuthOrigin: config.publicBaseUrl ? new URL(config.publicBaseUrl).origin : null });
    const bind = own + '/accounts/bilibili/bind';
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    await post(bind, { accessToken: token, expiresAt }, 502);
    matchingIdentity = true;
    assert.deepEqual((await post(bind, { accessToken: token, expiresAt })).data, { id });
    const { data: secondAccount } = await post(bind, { accessToken: secondToken, expiresAt });
    assert.notEqual(secondAccount.id, id);
    assert.deepEqual((await post(bind, { accessToken: secondToken, expiresAt })).data, secondAccount);
    const { data: linked } = await call(own + '/accounts', { cookie });
    assert.deepEqual(linked.filter((account) => [id, secondAccount.id].includes(account.id))
      .map(({ displayName }) => displayName).sort(), ['B 站授权账号', 'B 站授权账号 (2)']);
    const byId = (accountId) => prisma.channelAccount.findUniqueOrThrow({ where: { id: accountId } });
    assert.equal(bilibiliCredentials(await byId(secondAccount.id)).access_token, secondToken);
    const managedAccount = await prisma.channelAccount.findUniqueOrThrow({ where: { id } });
    assert.equal(managedAccount.credentialsKeyId, 'platform-local-v1');
    assert.ok(!managedAccount.credentialsCiphertext.includes(token));
    assert.equal(bilibiliCredentials({ ...managedAccount, workspaceId: other.workspaces[0].id }), undefined);
    assert.equal((await call(own + '/accounts', { cookie })).data.find((account) => account.id === id).availableForOfficial, true);
    const upstreamFetch = globalThis.fetch;
    let exchanges = 0;
    t.mock.method(globalThis, 'fetch', async (input, options) => {
      if (String(input) !== 'https://api.bilibili.com/x/account-oauth2/v1/token') return upstreamFetch(input, options);
      exchanges++;
      assert.equal(options.method, 'POST');
      assert.deepEqual(Object.fromEntries(options.body), { client_id: process.env.BILIBILI_CLIENT_ID,
        client_secret: appSecret, grant_type: 'authorization_code', code: 'oauth-code-fixture' });
      return Response.json({ code: 0, data: { access_token: authorizedToken,
        expires_in: 3600 } });
    });
    const { data: authorization } = await post(own + '/accounts/bilibili/authorize', {});
    const provider = new URL(authorization.authorizationUrl);
    assert.equal(provider.origin + provider.pathname, 'https://account.bilibili.com/pc/account-pc/auth/oauth');
    assert.equal(provider.searchParams.get('client_id'), process.env.BILIBILI_CLIENT_ID);
    assert.equal(provider.searchParams.get('gourl'), new URL('/api/channels/bilibili/oauth/callback',
      config.publicBaseUrl || config.apiOrigin).href);
    const callback = (state, session, code = 'oauth-code-fixture') => fetch(base + '/channels/bilibili/oauth/callback?' +
      new URLSearchParams({ state, ...(code && { code }) }), { headers: { cookie: session }, redirect: 'manual' });
    const state = provider.searchParams.get('state');
    const invalid = await callback(state, otherCookie);
    assert.equal(invalid.status, 303);
    assert.match(invalid.headers.get('location'), /bilibiliAuthorization=expired/);
    assert.equal(exchanges, 0);
    const callbacks = await Promise.all([callback(state, cookie), callback(state, cookie)]);
    const locations = callbacks.map((response) => response.headers.get('location'));
    assert.ok(callbacks.every((response) => response.status === 303 && response.headers.get('cache-control') === 'no-store'));
    assert.ok(locations.includes('/?bilibiliAuthorization=pending&workspace=' + workspaceId));
    assert.ok(locations.includes('/?bilibiliAuthorization=expired'));
    assert.equal(exchanges, 1);
    assert.equal(await prisma.channelAccount.count({ where: { workspaceId, externalId: 'oauth-bili-fixture-open-id' } }), 0,
      'OAuth 回调仅暂存授权，确认前不创建账号');
    const { data: pendingGrants } = await call(own + '/accounts/bilibili/pending', { cookie });
    const pendingGrant = pendingGrants.find((grant) => grant.openid === 'oauth-bili-fixture-open-id');
    assert.ok(pendingGrant);
    assert.ok(!JSON.stringify(pendingGrants).includes(authorizedToken));
    await call(`${foreign}/accounts/bilibili/pending/${pendingGrant.id}/confirm`, {
      method: 'POST', cookie: otherCookie, body: {}, status: 409,
    });
    const confirmations = await Promise.all([201, 409].map(() => fetch(`${base}${own}/accounts/bilibili/pending/${pendingGrant.id}/confirm`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}',
    })));
    assert.deepEqual(confirmations.map((response) => response.status).sort(), [201, 409]);
    const { data: canceled } = await post(own + '/accounts/bilibili/authorize', {});
    assert.match((await callback(new URL(canceled.authorizationUrl).searchParams.get('state'), cookie, '')).headers.get('location'),
      /bilibiliAuthorization=denied/);
    assert.equal(exchanges, 1);
    const oauthAccount = await prisma.channelAccount.findFirstOrThrow({ where: { workspaceId, externalId: 'oauth-bili-fixture-open-id' } });
    assert.equal(bilibiliCredentials(oauthAccount).access_token, authorizedToken);
    lateTaskId = undefined;
    const managedTask = await scheduleArticle('网页授权后的专栏', oauthAccount.id);
    assert.equal(await dispatch.dispatchDue(), 1);
    assert.equal((await call(own + '/tasks/' + managedTask.id, { cookie })).data.status, 'submitted');
    await prisma.publishTask.update({ where: { id: managedTask.id }, data: { updatedAt: new Date(0) } });
    await dispatch.pollAutomaticResults();
    assert.equal((await call(own + '/tasks/' + managedTask.id, { cookie })).data.status, 'published');

    await prisma.platformAppSetting.delete({ where: { workspaceId_platform: { workspaceId, platform: 'bilibili' } } });
    const stranded = await scheduleArticle('应用凭据缺失的专栏');
    assert.equal(await dispatch.dispatchDue(), 0);
    const paused = (await call(own + '/tasks/' + stranded.id, { cookie })).data;
    assert.equal(paused.status, 'paused');
    assert.match(paused.lastError, /应用凭据不可用/u);
    const pausedPath = own + '/tasks/' + stranded.id;
    await post(pausedPath + '/resume', { scheduledAt: futureTime }, 409);
    await call(own + '/accounts/platform-settings/bilibili', { cookie, method: 'PATCH',
      body: { appId: process.env.BILIBILI_CLIENT_ID, appSecret } });
    const { data: resumed } = await post(pausedPath + '/resume', { scheduledAt: futureTime }, 200);
    assert.equal(resumed.id, stranded.id);
    assert.equal(resumed.status, 'scheduled');
    await post(pausedPath + '/cancel', { reason: '结束恢复验收' }, 200);

    const delayed = await scheduleArticle('核对后收到迟到回执');
    const delayedPath = own + '/tasks/' + delayed.id;
    incomplete = true;
    assert.equal(await dispatch.dispatchDue(), 1);
    await post(delayedPath + '/verify', { outcome: 'not_received', reason: '当时后台尚无投稿记录' }, 200);
    await post(delayedPath + '/retry', { scheduledAt: futureTime }, 200);
    await prisma.taskEvent.create({ data: { workspaceId, taskId: delayed.id, kind: 'late_receipt',
      details: { state: 'submitted', remoteId: '5467' } } });
    await prisma.publishTask.update({ where: { id: delayed.id }, data: { scheduledAt: new Date(scheduledAt) } });
    const attempts = submissionCount;
    assert.equal(await dispatch.dispatchDue(), 0);
    assert.equal(submissionCount, attempts);
    assert.equal((await call(delayedPath, { cookie })).data.status, 'unknown');

    const reviewing = await new SandboxAdapter().fetchStatus({ status: 'submitted', remoteId: 'sandbox-1' });
    const simulated = await new SandboxAdapter().fetchStatus(reviewing);
    assert.equal(reviewing.status, 'under_review');
    assert.equal(simulated.status, 'published');
    assert.equal(simulated.remoteUrl, 'https://example.invalid/sandbox-1');
  });

  await t.test('同一原稿跨平台排期 50 个账号，重发去重，任一账号无效时整批拒绝', async () => {
    const { data: draft } = await post(own + '/manuscripts', { title: '批量排期', body: '同一原稿'.repeat(60), tags: [] });
    const draftPath = own + '/manuscripts/' + draft.id;
    await post(draftPath + '/assets', file(sourcePng));
    const { data: generated } = await post(draftPath + '/generate', { platforms: ['xiaohongshu', 'bilibili'] });
    const bilibili = generated.find(({ platform }) => platform === 'bilibili');
    const { data: { variant: article } } = await call(own + '/variants/' + bilibili.id, {
      method: 'PATCH', cookie, body: { platformFields: { category: 100, summary: '专栏摘要'.repeat(60) } },
    });
    const variants = [generated.find(({ platform }) => platform === 'xiaohongshu'), article];
    for (const variant of variants) await post(own + '/variants/' + variant.id + '/confirm', {});
    const { encryptBilibiliCredentials } = await import('../dist/accounts/publish-account.js');
    const targets = await prisma.channelAccount.createManyAndReturn({
      data: Array.from({ length: 51 }, (_, index) => {
        const identity = { id: randomUUID(), workspaceId, externalId: `batch-fixture-${index}` };
        const account = { ...identity, displayName: `批量账号 ${index + 1}`, authCheckedAt: new Date(), authStatus: 'active' };
        return index % 2 === 0 ? { ...account, platform: 'xiaohongshu', channelKind: 'manual' } : {
          ...account, platform: 'bilibili', channelKind: 'official', authScope: ['ATC_BASE', 'ATC_DATA'],
          authExpiresAt: new Date(Date.now() + 86_400_000), ...encryptBilibiliCredentials(identity, 'batch-fixture-token'),
        };
      }),
    });
    const url = own + '/tasks';
    const variantIds = variants.map(({ id }) => id);
    const accountIds = targets.slice(0, 50).map(({ id }) => id);
    const payload = { variantIds, accountIds, scheduledAt: new Date(Date.now() + 3_600_000).toISOString() };
    const first = targets[0];
    const firstVariant = variants.find(({ platform }) => platform === first.platform);
    const firstPair = { ...payload, variantIds: [firstVariant.id], accountIds: [first.id] };
    const { data: { items: [existing] } } = await post(url, firstPair);

    await post(url, { ...payload, accountIds: [...accountIds, unverified.id] }, 409);
    assert.equal(await prisma.publishTask.count({ where: { variantId: { in: variantIds } } }), 1);
    await post(url, { ...payload, variantIds: [firstVariant.id] }, 400);
    const batch = await Promise.all([payload, {
      ...payload, variantIds: [...variantIds].reverse(), accountIds: [...accountIds].reverse(),
    }].map((body) => fetch(base + url, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body),
    })));
    assert.deepEqual(batch.map(({ status }) => status).sort(), [200, 201]);
    const created = await batch.find(({ status }) => status === 201).json();
    const repeated = await batch.find(({ status }) => status === 200).json();
    assert.equal(created.items.length, 50);
    assert.equal(created.items.filter(({ disposition }) => disposition === 'created').length, 49);
    assert.equal(created.items.find(({ disposition }) => disposition === 'existing').id, existing.id);
    assert.deepEqual(new Set(repeated.items.map(({ id }) => id)), new Set(created.items.map(({ id }) => id)));
    for (const task of created.items) {
      assert.equal(variants.find(({ id }) => id === task.variantId).platform,
        targets.find(({ id }) => id === task.accountId).platform);
    }
    const additional = targets[50];
    const { data: { items: [additionalTask] } } = await post(url, {
      ...firstPair, accountIds: [additional.id],
      variantIds: [variants.find(({ platform }) => platform === additional.platform).id],
    });
    assert.equal(additionalTask.accountId, additional.id);
    const { data: accounts } = await call(own + '/accounts', { cookie });
    assert.equal(accounts.find(({ id }) => id === additional.id).availableForHandoff, true);
    assert.equal(await prisma.taskEvent.count({
      where: { kind: 'created', task: { variantId: { in: variantIds } } },
    }), 51);
  });

  await t.test('飞书设置脱敏、两类提醒去重、限流重试和过期回收', async (t) => {
    const { NotificationsService } = await import('../dist/notifications/notifications.service.js');
    const path = own + '/notifications/feishu';
    const webhook = 'https://open.feishu.cn/open-apis/bot/v2/hook/matrixark-test-fixture';
    const secret = 'matrixark-sign-fixture';
    const patch = (body, status = 200) => call(path, { method: 'PATCH', cookie, body, status });
    assert.equal((await call(path, { cookie })).data.enabled, false);
    await call(path, { cookie: otherCookie, status: 403 });
    await prisma.membership.create({ data: { workspaceId, userId: other.user.id, role: 'editor' } });
    await call(path, { method: 'PATCH', cookie: otherCookie, body: { enabled: false }, status: 403 });
    await patch({ enabled: true, webhook: 'https://open.feishu.cn.example.test/open-apis/bot/v2/hook/fixture' }, 400);
    await patch({ enabled: true }, 400);
    assert.deepEqual((await patch({ enabled: true, webhook, signSecret: secret })).data, {
      enabled: true, riskAlertEnabled: true, webhookConfigured: true, signatureConfigured: true,
    });
    const stored = await prisma.notificationSetting.findUniqueOrThrow({ where: { workspaceId } });
    assert.equal(stored.webhookKeyId, 'notification-local-v1');
    assert.equal(stored.signSecretKeyId, 'notification-local-v1');
    for (const value of [webhook, secret]) assert.ok(!JSON.stringify(stored).includes(value));

    const sends = [];
    let behavior = 'success';
    const localFetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', (input, options) => {
      if (new URL(input).hostname !== 'open.feishu.cn') return localFetch(input, options);
      assert.equal(String(input), webhook);
      assert.equal(options.redirect, 'error');
      const { timestamp, sign, content } = JSON.parse(options.body);
      assert.equal(sign, createHmac('sha256', timestamp + '\n' + secret).digest('base64'));
      sends.push(content.text);
      if (behavior === 'throttle') return Promise.resolve(Response.json({ code: 11232 }));
      if (behavior === 'timeout') return Promise.reject(new Error('simulated timeout'));
      return Promise.resolve(Response.json({ code: 0 }));
    });
    const { data: draft } = await post(own + '/manuscripts', { title: '飞书测试稿', body: '提醒正文', tags: [] });
    await post(own + '/manuscripts/' + draft.id + '/assets', file(sourcePng));
    const { data: [variant] } = await post(own + '/manuscripts/' + draft.id + '/generate', { platforms: ['xiaohongshu'] });
    await post(own + '/variants/' + variant.id + '/confirm', {});
    const verified = await prisma.channelAccount.findFirstOrThrow({ where: { workspaceId, externalId: 'verified-fixture' } });
    const { data: { items } } = await post(own + '/tasks', {
      variantIds: [variant.id], accountIds: [verified.id, account.id], scheduledAt,
    });
    assert.equal(await worker.get(TasksService).dispatchDue(), 2);
    const first = items.find(({ accountId }) => accountId === verified.id);
    const second = items.find(({ accountId }) => accountId === account.id);
    const firstPath = own + '/tasks/' + first.id;
    const firstReady = () => prisma.notificationDelivery.findFirstOrThrow({ where: { taskId: first.id, kind: 'handoff_ready' } });
    const firstOverdue = await prisma.notificationDelivery.findFirstOrThrow({ where: { taskId: first.id, kind: 'overdue_reminder' } });
    assert.equal(firstOverdue.scheduledAt - (await firstReady()).scheduledAt, 4 * 60 * 60_000);
    const services = [worker.get(NotificationsService), api.get(NotificationsService)];
    behavior = 'throttle';
    await Promise.all(services.map((service) => service.deliverDue()));
    assert.equal(sends.length, 2);
    const retry = await firstReady();
    assert.equal(retry.status, 'pending');
    assert.equal(retry.attempts, 1);
    assert.ok(retry.nextAttemptAt > new Date(Date.now() + 55_000));
    await services[0].deliverDue();
    assert.equal(sends.length, 2);
    await prisma.notificationDelivery.update({ where: { id: retry.id }, data: { nextAttemptAt: new Date(0) } });
    behavior = 'success';
    await Promise.all(services.map((service) => service.deliverDue()));
    assert.equal(sends.length, 3);
    assert.equal((await firstReady()).status, 'sent');
    assert.match(sends.at(-1), /飞书测试稿/u);
    assert.ok(sends.at(-1).includes(`任务创建人：${owner.user.name}（账号：${owner.user.email}）`));
    assert.ok(sends.at(-1).includes('发布账号负责人：未填写'));
    assert.ok(!sends.at(-1).includes('提醒正文'));

    const past = new Date(Date.now() - 4 * 60 * 60_000 - 1500);
    await prisma.publishTask.update({ where: { id: first.id }, data: { handedOffAt: past } });
    const due = new Date(past.getTime() + 4 * 60 * 60_000);
    await prisma.notificationDelivery.update({ where: { id: firstOverdue.id },
      data: { scheduledAt: due, nextAttemptAt: due, dedupeKey: 'overdue:' + past.toISOString() } });
    await services[0].deliverDue();
    assert.equal(sends.length, 4);
    assert.match(sends.at(-1), /4 小时仍未回填/u);
    assert.ok(sends.at(-1).includes(`任务创建人：${owner.user.name}（账号：${owner.user.email}）`));
    const { data: detail } = await call(firstPath, { cookie });
    assert.deepEqual(detail.notificationDeliveries.map(({ status }) => status).sort(), ['sent', 'sent']);
    assert.ok(!JSON.stringify(detail).includes(webhook));

    const secondReady = await prisma.notificationDelivery.findFirstOrThrow({ where: { taskId: second.id, kind: 'handoff_ready' } });
    await prisma.notificationDelivery.update({ where: { id: secondReady.id }, data: { nextAttemptAt: new Date(0) } });
    behavior = 'timeout';
    await services[0].deliverDue();
    assert.equal(sends.length, 5);
    assert.equal((await prisma.notificationDelivery.findUniqueOrThrow({ where: { id: secondReady.id } })).status, 'failed');
    const secondPath = own + '/tasks/' + second.id;
    await post(secondPath + '/result', { state: 'published', remoteUrl: 'https://example.test/feishu' }, 200);
    assert.equal((await call(secondPath, { cookie })).data.notificationDeliveries
      .find(({ kind }) => kind === 'overdue_reminder').status, 'skipped');
    await services[1].deliverDue();
    assert.equal(sends.length, 5);

    const seed = { taskId: first.id, workspaceId, kind: 'handoff_ready', scheduledAt: new Date(0) };
    const expired = await prisma.notificationDelivery.create({ data: { ...seed, dedupeKey: 'expired', nextAttemptAt: new Date(0) } });
    const interrupted = await prisma.notificationDelivery.create({ data: {
      ...seed, dedupeKey: 'interrupted', status: 'sending', attempts: 1, leaseId: randomUUID(), leaseExpiresAt: new Date(0),
    } });
    await patch({ enabled: false });
    await patch({ enabled: true });
    await services[1].deliverDue();
    assert.equal(sends.length, 5);
    assert.equal((await prisma.notificationDelivery.findUniqueOrThrow({ where: { id: expired.id } })).status, 'skipped');
    const recovered = await prisma.notificationDelivery.findUniqueOrThrow({ where: { id: interrupted.id } });
    assert.equal(recovered.status, 'failed');
    assert.match(recovered.lastError, /投递结果未知/u);

    await call(path + '/test', { method: 'POST', cookie: otherCookie, body: {}, status: 403 });
    await post(path + '/test', {}, 400);
    behavior = 'success';
    assert.deepEqual((await post(path + '/test', {}, 200)).data, { sent: true });
    assert.match(sends.at(-1), /MatrixArk 测试提醒/u);

    // 已核验的 B 站人工账号也要收到交接提醒；历史仅 UID 账号没有交接包，不再提醒。
    const biliManual = await prisma.channelAccount.create({ data: {
      workspaceId, platform: 'bilibili', channelKind: 'manual', displayName: 'B 站人工提醒账号',
      operator: '运营小李',
      externalId: 'bili-web-uid:900001', accessMethod: 'qr_login', authStatus: 'active', authCheckedAt: new Date(),
    } });
    const { data: biliDraft } = await post(own + '/manuscripts', {
      title: 'B 站提醒测试稿', body: '专栏正文'.repeat(80), tags: [],
    });
    await post(own + '/manuscripts/' + biliDraft.id + '/assets', file(sourcePng));
    const { data: [biliVersion] } = await post(own + '/manuscripts/' + biliDraft.id + '/generate', { platforms: ['bilibili'] });
    const { data: { variant: biliArticle } } = await call(own + '/variants/' + biliVersion.id, {
      method: 'PATCH', cookie, body: { platformFields: { category: 100, summary: '专栏摘要'.repeat(60) } },
    });
    await post(own + '/variants/' + biliArticle.id + '/confirm', {});
    const { data: { items: [biliTask] } } = await call(own + '/tasks', {
      method: 'POST', cookie: otherCookie, status: 201,
      body: { variantIds: [biliArticle.id], accountIds: [biliManual.id], scheduledAt },
    });
    assert.equal(await worker.get(TasksService).dispatchDue(), 1);
    const { data: biliHandoff } = await call(own + '/tasks/' + biliTask.id + '/handoff', { cookie });
    assert.equal(biliHandoff.variantId, biliArticle.id);
    assert.equal(biliHandoff.account.displayName, 'B 站人工提醒账号');
    assert.equal(biliHandoff.profileUrl, 'https://space.bilibili.com/900001');
    const biliReady = await prisma.notificationDelivery.findFirstOrThrow({
      where: { taskId: biliTask.id, kind: 'handoff_ready' },
    });
    await prisma.notificationDelivery.update({ where: { id: biliReady.id }, data: { nextAttemptAt: new Date(0) } });
    const beforeBili = sends.length;
    await services[0].deliverDue();
    assert.equal(sends.length, beforeBili + 1);
    assert.match(sends.at(-1), /· B 站 · B 站人工提醒账号/u);
    assert.ok(sends.at(-1).includes(`任务创建人：${other.user.name}（账号：${other.user.email}）`));
    assert.ok(sends.at(-1).includes('发布账号负责人：运营小李'));

    const legacy = await prisma.channelAccount.create({ data: {
      workspaceId, platform: 'bilibili', channelKind: 'manual', displayName: 'B 站旧 UID 账号',
      externalId: 'manual-bili-uid:900002', accessMethod: 'manual_uid', authStatus: 'active', authCheckedAt: new Date(),
    } });
    const legacyHandedOffAt = new Date();
    const legacyTask = await prisma.publishTask.create({ data: {
      workspaceId, accountId: legacy.id, variantId: biliArticle.id, scheduledAt: new Date(0),
      idempotencyKey: 'legacy-reminder-fixture', createdById: owner.user.id, status: 'handed_off',
      executionChannel: 'manual', handedOffAt: legacyHandedOffAt, variantContentHash: biliArticle.contentHash,
    } });
    const legacyDelivery = await prisma.notificationDelivery.create({ data: {
      workspaceId, taskId: legacyTask.id, kind: 'handoff_ready',
      dedupeKey: 'handoff:' + legacyHandedOffAt.toISOString(),
      scheduledAt: legacyHandedOffAt, nextAttemptAt: new Date(0),
    } });
    await services[0].deliverDue();
    assert.equal(sends.length, beforeBili + 1);
    assert.equal((await prisma.notificationDelivery.findUniqueOrThrow({ where: { id: legacyDelivery.id } })).status,
      'skipped');
  });

  await t.test('登录用户可更正姓名和邮箱，换邮箱校验当前密码', async () => {
    await call('/auth/me', { method: 'PATCH', body: { name: '改名', email: owner.user.email }, status: 401 });
    const edit = (body, status = 200) => call('/auth/me', { method: 'PATCH', cookie, body, status });
    const changed = { name: '新的负责人姓名', email: 'changed-owner@example.test' };
    await edit(changed, 400);
    await edit({ ...changed, currentPassword: 'incorrect' }, 400);
    await edit({ ...changed, email: other.user.email, currentPassword: 'fixture-password' }, 409);
    const { data: saved } = await edit({ ...changed, currentPassword: 'fixture-password' });
    assert.deepEqual(saved, { id: owner.user.id, ...changed });
    assert.deepEqual((await call('/auth/me', { cookie })).data.user, saved);
    assert.equal((await call('/auth/me', { cookie: otherCookie })).data.user.email, other.user.email);
  });

  await t.test('稿件和账号归档可恢复，暂停待发任务并保留历史版本及回执', async () => {
    const platform = 'xiaohongshu';
    const archivedCandidate = await prisma.channelAccount.create({
      data: { workspaceId, platform, channelKind: 'manual', displayName: '归档夹具账号',
        externalId: 'archive-account-fixture', authCheckedAt: new Date(), authStatus: 'active' },
    });
    async function createTask(title, at) {
      const { data: draft } = await post(own + '/manuscripts', { title, body: '归档测试正文', tags: [] });
      const path = own + '/manuscripts/' + draft.id;
      const { data: asset } = await post(path + '/assets', file(sourcePng));
      const { data: [variant] } = await post(path + '/generate', { platforms: [platform] });
      await post(own + '/variants/' + variant.id + '/confirm', {});
      const { data: { items: [task] } } = await post(own + '/tasks', {
        variantIds: [variant.id], accountIds: [archivedCandidate.id], scheduledAt: at,
      });
      return { draft, variant, task, asset, path };
    }
    const historical = await createTask('历史发布稿', scheduledAt);
    assert.equal(await worker.get(TasksService).dispatchDue(), 1);
    const historyPath = own + '/tasks/' + historical.task.id;
    await post(historyPath + '/result', { state: 'published', remoteUrl: 'https://example.test/archive-history' }, 200);
    const future = await createTask('放弃待发原稿', new Date(Date.now() + 60_000).toISOString());
    const accountPath = own + '/accounts/' + archivedCandidate.id;
    await call(accountPath, { method: 'DELETE', cookie, status: 409 });
    await call(future.path, { method: 'DELETE', cookie });
    await call(future.path, { method: 'DELETE', cookie });
    const { data: paused } = await call(own + '/tasks/' + future.task.id, { cookie });
    assert.equal(paused.status, 'paused');
    assert.equal(paused.events.filter(({ kind }) => kind === 'paused').length, 1);
    await call(future.path, { method: 'PATCH', cookie, body: { title: '归档稿件不可编辑' }, status: 409 });
    await post(future.path + '/assets', file(sourcePng), 409);
    await call(historical.path, { method: 'DELETE', cookie });
    await call(accountPath, { method: 'DELETE', cookie });
    assert.equal((await call(own + '/accounts', { cookie })).data.some(({ id }) => id === archivedCandidate.id), false);
    assert.equal((await call(own + '/accounts?archived=true', { cookie })).data.some(({ id }) => id === archivedCandidate.id), true);
    const duplicate = await prisma.channelAccount.create({
      data: { workspaceId, platform, channelKind: 'manual', displayName: '归档夹具账号',
        externalId: 'archive-account-duplicate', authCheckedAt: new Date(), authStatus: 'active' },
    });
    await call(accountPath + '/restore', { method: 'PATCH', cookie, status: 409 });
    await prisma.channelAccount.delete({ where: { id: duplicate.id } });
    assert.equal((await call(own + '/manuscripts', { cookie })).data.some(({ id }) => id === historical.draft.id), false);
    assert.equal((await call(own + '/manuscripts?archived=true', { cookie })).data.some(({ id }) => id === historical.draft.id), true);
    assert.equal((await call(historyPath, { cookie })).data.result.remoteUrl, 'https://example.test/archive-history');
    const { data: handoff } = await call(historyPath + '/handoff', { cookie });
    assert.equal(handoff.assets[0].assetId, historical.asset.id);
    await call(future.path + '/restore', { method: 'PATCH', cookie });
    await call(accountPath + '/restore', { method: 'PATCH', cookie });
    assert.equal((await call(own + '/tasks/' + future.task.id, { cookie })).data.status, 'paused');
    assert.equal((await call(future.path, { cookie })).data.archivedAt, null);
    assert.equal((await call(own + '/accounts', { cookie })).data.find(({ id }) => id === archivedCandidate.id).availableForHandoff, true);
  });

  await t.test('一份视频可用于两个平台版本，换片时保留历史交接并暂停旧待发任务', async () => {
    const videoPost = (path, body, status = 201) => call(path, { cookie: otherCookie, method: 'POST', body, status });
    const { data: { id } } = await videoPost('/workspaces/trial', {});
    const trial = '/workspaces/' + id;
    const { data: draft } = await videoPost(trial + '/manuscripts', { title: '共用视频', body: '视频简介', tags: [] });
    const source = trial + '/manuscripts/' + draft.id;
    const { data: cover } = await videoPost(source + '/assets', file(sourcePng));
    function box(type, payload) {
      const header = Buffer.alloc(8);
      header.writeUInt32BE(header.length + payload.length);
      header.write(type, 4, 'ascii');
      return Buffer.concat([header, payload]);
    }
    const video = (value) => Buffer.concat([
      box('ftyp', Buffer.from('isom\0\0\0\0mp42')), box('moov', Buffer.from('fixture')),
      box('mdat', Buffer.alloc(16, value)),
    ]);
    async function upload(bytes, want = 200) {
      const response = await fetch(base + source + '/video?filename=' + encodeURIComponent('共用视频.mp4'), {
        method: 'PUT', headers: { cookie: otherCookie, 'content-type': 'video/mp4', 'x-video-size': String(bytes.length) }, body: bytes,
      });
      const result = await response.json();
      assert.equal(response.status, want, JSON.stringify(result));
      return result;
    }
    await upload(Buffer.from('fake mp4'), 415);
    const uploaded = await upload(video(1));
    assert.equal((await upload(video(1))).changed, false);
    const assetPath = trial + '/assets/' + uploaded.video.id + '/video';
    const bytes = await fetch(base + assetPath, { headers: { cookie: otherCookie, range: 'bytes=0-7' } });
    assert.equal(bytes.status, 206);
    assert.deepEqual(Buffer.from(await bytes.arrayBuffer()), video(1).subarray(0, 8));
    await call(own + '/assets/' + uploaded.video.id + '/video', { cookie, status: 404 });
    const { data: variants } = await videoPost(source + '/generate', { platforms: ['bilibili', 'xiaohongshu'] });
    for (const item of variants) {
      assert.equal(item.videoAsset.id, uploaded.video.id);
      assert.equal(item.assets[0].assetId, cover.id);
      await videoPost(trial + '/variants/' + item.id + '/confirm', {});
    }
    const { data: accounts } = await call(trial + '/accounts', { cookie: otherCookie });
    assert.equal(accounts.length, 2);
    const { data: queued } = await videoPost(trial + '/tasks', { variantIds: variants.map(({ id }) => id),
      accountIds: accounts.map(({ id }) => id), scheduledAt: new Date(Date.now() + 5 * 60_000).toISOString() });
    assert.equal(queued.items.length, 2);
    const handoffVariant = variants.find(({ platform }) => platform === 'xiaohongshu');
    const initialTask = queued.items.find(({ variantId }) => variantId === handoffVariant.id);
    await prisma.publishTask.update({ where: { id: initialTask.id }, data: { scheduledAt: new Date(0) } });
    await worker.get(TasksService).dispatchDue();
    assert.equal((await call(trial + '/tasks/' + initialTask.id, { cookie: otherCookie })).data.status, 'handed_off');
    const replacement = await upload(video(2));
    assert.equal(replacement.pausedTaskCount, 1);
    const { data: revised } = await call(source, { cookie: otherCookie });
    assert.equal(revised.assets.length, 1);
    assert.equal(revised.videoAsset.id, replacement.video.id);
    const drafts = revised.variants.filter(({ status }) => status === 'draft');
    assert.equal(drafts.length, 2);
    assert.ok(drafts.every(({ videoAsset }) => videoAsset.id === replacement.video.id));
    const { data: handoff } = await call(trial + '/tasks/' + initialTask.id + '/handoff', { cookie: otherCookie });
    assert.equal(handoff.video.id, uploaded.video.id);
    await assert.rejects(prisma.variant.update({ where: { id: variants[0].id }, data: { videoAssetId: replacement.video.id } }));
  });

  await t.test('试用工作室无凭证完成审核、模拟交接提醒与沙箱投稿', async (trialTest) => {
    await call('/workspaces/trial', { method: 'POST', status: 401 });
    const entries = await Promise.all([post('/workspaces/trial', {}), post('/workspaces/trial', {})]);
    const { id, manuscriptId } = entries.find(({ data }) => data.manuscriptId).data;
    assert.ok(entries.every(({ data }) => data.id === id && data.trial));
    const trial = '/workspaces/' + id;
    const { data: session } = await call('/auth/me', { cookie });
    assert.equal(session.workspaces.filter((workspace) => workspace.trial).length, 1);
    await call(trial + '/accounts', { cookie: otherCookie, status: 403 });
    await post(trial + '/accounts/xiaohongshu/authorize', {}, 409);
    await post(trial + '/accounts/bilibili/authorize', {}, 409);
    await post(trial + '/accounts/bilibili/manual', {}, 404);
    await post(trial + '/notifications/feishu/test', {}, 400);
    const { data: accounts } = await call(trial + '/accounts', { cookie });
    assert.equal(accounts.length, 2);
    assert.ok(accounts.every(({ identityVerified, hasCredentials }) => !identityVerified && !hasCredentials));
    const manualAccount = accounts.find(({ channelKind }) => channelKind === 'manual');
    assert.equal(manualAccount.availableForHandoff, true);
    assert.equal(accounts.find(({ channelKind }) => channelKind === 'sandbox').availableForOfficial, true);
    const { data: draft } = await call(trial + '/manuscripts/' + manuscriptId, { cookie });
    const [variant] = draft.variants;
    assert.equal(variant.status, 'draft');
    const slot = { accountIds: [manualAccount.id], variantIds: [variant.id], scheduledAt: new Date().toISOString() };
    await post(trial + '/tasks', slot, 409);
    await post(trial + '/variants/' + variant.id + '/confirm', {});
    await post(trial + '/tasks', slot);
    await prisma.notificationSetting.updateMany({ where: { workspaceId: { not: id } }, data: { enabled: false } });

    const realFetch = globalThis.fetch;
    let external = 0;
    globalThis.fetch = (url, options) => {
      if (new URL(url).hostname !== '127.0.0.1') { external++; throw new Error('试用流程不应访问外部服务'); }
      return realFetch(url, options);
    };
    trialTest.after(() => { globalThis.fetch = realFetch; });
    const taskWorker = worker.get(TasksService);
    const { NotificationsService } = await import('../dist/notifications/notifications.service.js');
    const notify = worker.get(NotificationsService);
    await taskWorker.dispatchDue();
    await notify.deliverDue();
    const queue = await prisma.publishTask.findMany({ where: { workspaceId: id } });
    const manual = queue.find((task) => task.variantId === variant.id);
    const automatic = queue.find((task) => task.executionChannel === 'sandbox');
    assert.equal(manual.status, 'handed_off');
    assert.equal(automatic.status, 'submitted');
    assert.equal((await call(trial + '/tasks/' + manual.id + '/handoff', { cookie })).data.assets.length, 1);
    const late = await prisma.notificationDelivery.findFirstOrThrow({ where: { taskId: manual.id, kind: 'overdue_reminder' } });
    assert.equal(late.scheduledAt - manual.handedOffAt, 120_000);
    await prisma.notificationDelivery.update({ where: { id: late.id }, data: { scheduledAt: new Date(), nextAttemptAt: new Date(0) } });
    await notify.deliverDue();
    const manualPath = trial + '/tasks/' + manual.id;
    const { data: handed } = await call(manualPath, { cookie });
    assert.equal(handed.notificationDeliveries.length, 2);
    assert.ok(handed.notificationDeliveries.every(({ status }) => status === 'sent'));
    assert.equal(handed.events.filter(({ kind, details }) => kind === 'reminder' && details.simulated === true).length, 2);
    await post(manualPath + '/result', { state: 'published', remoteUrl: 'https://example.invalid/trial-work' }, 200);
    assert.equal((await call(manualPath, { cookie })).data.status, 'published');
    for (const state of ['under_review', 'published']) {
      await prisma.publishTask.update({ where: { id: automatic.id }, data: { updatedAt: new Date(0) } });
      await taskWorker.pollAutomaticResults();
      const { data: result } = await call(trial + '/tasks/' + automatic.id, { cookie });
      assert.equal(result.status, state);
      assert.equal(result.isSandbox, true);
    }
    const demos = trial + '/accounts/demo';
    await post(own + '/accounts/demo', { platform: 'xiaohongshu' }, 409);
    await call(demos, { method: 'POST', cookie: otherCookie, body: { platform: 'xiaohongshu' }, status: 403 });
    await post(demos, { platform: 'unsupported' }, 400);
    const added = await Promise.all(['xiaohongshu', 'xiaohongshu', 'bilibili'].map((platform) => post(demos, { platform })));
    assert.equal(new Set(added.map(({ data }) => data.id)).size, 3);
    const { data: allAccounts } = await call(trial + '/accounts', { cookie });
    assert.equal(allAccounts.filter(({ availableForHandoff }) => availableForHandoff).length, 3);
    assert.equal(allAccounts.filter(({ availableForOfficial }) => availableForOfficial).length, 2);
    assert.ok(allAccounts.every(({ identityVerified, hasCredentials }) => !identityVerified && !hasCredentials));
    const { data: [biliDraft] } = await post(trial + '/manuscripts/' + manuscriptId + '/generate', { platforms: ['bilibili'] });
    await post(trial + '/variants/' + biliDraft.id + '/confirm', {});
    const { data: batch } = await post(trial + '/tasks', {
      accountIds: allAccounts.map(({ id }) => id), variantIds: [variant.id, biliDraft.id],
      scheduledAt: new Date(Date.now() + 600_000).toISOString(),
    });
    assert.equal(batch.items.length, 5);
    assert.equal(batch.items.filter(({ disposition }) => disposition === 'created').length, 4);
    for (const account of allAccounts) {
      assert.equal(batch.items.find(({ accountId }) => accountId === account.id).variantId,
        account.platform === 'bilibili' ? biliDraft.id : variant.id);
    }
    assert.equal(external, 0);
  });

  await t.test('矩阵组单组约束、三种添加账号方式与飞书风险联动', async (matrixTest) => {
    const webhook = 'https://open.feishu.cn/open-apis/bot/v2/hook/matrixark-test-fixture';
    const secret = 'matrixark-sign-fixture';
    await call(own + '/notifications/feishu', {
      method: 'PATCH',
      cookie,
      body: { enabled: true, riskAlertEnabled: true, webhook, signSecret: secret },
    });

    const { data: groupA } = await post(own + '/accounts/groups', {
      name: '科技评测组',
      description: '数码、AI 工具内容矩阵',
      color: 'blue',
    });
    const { data: groupB } = await post(own + '/accounts/groups', {
      name: '短剧切片组',
      color: 'rose',
    });
    await post(own + '/accounts/groups', { name: '科技评测组' }, 409);
    const { data: foreignGroup } = await call(foreign + '/accounts/groups', {
      method: 'POST', cookie: otherCookie, status: 201, body: { name: '外部工作室组' },
    });

    const { data: viewer, cookie: viewerCookie } = await register('matrix-viewer');
    const viewerMembership = await prisma.membership.create({
      data: { workspaceId, userId: viewer.user.id, role: 'viewer' },
    });
    matrixTest.after(() => prisma.membership.delete({ where: { id: viewerMembership.id } }));

    // 1) 三种接入方式：扫码（B 站 Web QR）、账号密码托管、Cookie 导入（B 站 & 小红书）
    let biliQrHealthy = true;
    const riskFeishuMessages = [];
    const realFetch = globalThis.fetch;
    matrixTest.mock.method(globalThis, 'fetch', (input, options) => {
      const parsed = new URL(input);
      if (parsed.hostname === '127.0.0.1') return realFetch(input, options);
      if (parsed.hostname === 'passport.bilibili.com' && parsed.pathname.endsWith('/qrcode/generate')) {
        return Promise.resolve(Response.json({
          code: 0,
          data: { url: 'https://passport.bilibili.com/h5-app/passport/login/scan?key=mock-qr', qrcode_key: 'mock-bili-qr-key' },
        }));
      }
      if (parsed.hostname === 'passport.bilibili.com' && parsed.pathname.endsWith('/qrcode/poll')) {
        return Promise.resolve(Response.json({
          code: 0,
          data: {
            code: 0,
            message: '',
            url: 'https://passport.biligame.com/x/passport-login/web/crossDomain?SESSDATA=qr_sess_888&bili_jct=qr_jct_999&DedeUserID=99887766',
          },
        }));
      }
      if (parsed.hostname === 'api.bilibili.com' && parsed.pathname.endsWith('/x/web-interface/nav')) {
        if (!biliQrHealthy) return Promise.resolve(Response.json({ code: -101, data: { isLogin: false } }));
        return Promise.resolve(Response.json({
          code: 0,
          data: { isLogin: true, mid: 99887766, uname: '矩阵测试UP主' },
        }));
      }
      if (parsed.hostname === 'open.feishu.cn') {
        riskFeishuMessages.push(JSON.parse(options.body).content.text);
        return Promise.resolve(Response.json({ code: 0 }));
      }
      throw new Error(`Unexpected external fetch in matrixTest: ${input}`);
    });

    const { data: qrTicket } = await post(own + '/accounts/bilibili/qr', { groupId: groupA.id });
    assert.equal(qrTicket.verificationUrl, 'https://passport.bilibili.com/h5-app/passport/login/scan?key=mock-qr');
    assert.equal((await post(`${own}/accounts/bilibili/qr/${qrTicket.id}/poll`, {}, 200)).data.status, 'pending');
    await new Promise((resolve) => setTimeout(resolve, 1600));
    const { data: qrDone } = await post(`${own}/accounts/bilibili/qr/${qrTicket.id}/poll`, {}, 200);
    assert.equal(qrDone.status, 'connected');
    assert.ok(qrDone.accountId);

    const { data: pwdAccount } = await post(own + '/accounts/password', {
      platform: 'xiaohongshu',
      displayName: '矩阵口令测试号',
      loginIdentifier: '13800138000',
      password: 'SecretPassword!23',
      profile: '5f8a1234000000000100abcd',
      groupId: groupA.id,
      alias: 'A组主力口令号',
      tags: ['数码', '主号'],
    });
    const { data: cookieXhs } = await call(own + '/accounts/cookie', {
      method: 'POST',
      cookie,
      status: 200,
      body: {
        platform: 'xiaohongshu',
        displayName: '矩阵Cookie测试号',
        cookie: 'a1=xhs_a1_val; web_session=xhs_sess_val; x-user-id-creator.xiaohongshu.com=609b1234000000000100cafe',
        groupId: groupA.id,
      },
    });
    // 禁止跨工作室引用矩阵组
    await post(own + '/accounts/password', {
      platform: 'xiaohongshu',
      displayName: '越权分组号',
      loginIdentifier: '13900001111',
      password: 'pw',
      groupId: foreignGroup.id,
    }, 404);

    // 校验加密凭据脱敏且不再提供明文导出接口
    const pwdStored = await prisma.channelAccount.findUniqueOrThrow({ where: { id: pwdAccount.id } });
    assert.equal(pwdStored.loginIdentifier, '138****8000');
    assert.ok(!JSON.stringify(pwdStored).includes('SecretPassword!23'));
    assert.equal(pwdStored.passwordKeyId, 'platform-local-v1');
    const qrStored = await prisma.channelAccount.findUniqueOrThrow({ where: { id: qrDone.accountId } });
    assert.ok(qrStored.cookieCiphertext && !JSON.stringify(qrStored).includes('qr_sess_888'));
    await call(`${own}/accounts/${pwdAccount.id}/credentials`, { cookie, status: 404 });

    // 2) 单一矩阵组互斥约束与批量移动、解散分组不影响账号与任务
    const { data: listAfterCreate } = await call(own + '/accounts', { cookie });
    for (const id of [qrDone.accountId, pwdAccount.id, cookieXhs.id]) {
      const row = listAfterCreate.find((item) => item.id === id);
      assert.equal(row.groupId, groupA.id);
      assert.equal(row.availableForHandoff, true);
    }
    assert.equal(
      listAfterCreate.find((item) => item.id === pwdAccount.id).profileUrl,
      'https://www.xiaohongshu.com/user/profile/5f8a1234000000000100abcd',
    );
    assert.equal(
      listAfterCreate.find((item) => item.id === cookieXhs.id).profileUrl,
      'https://www.xiaohongshu.com/user/profile/609b1234000000000100cafe',
    );
    await call(`${own}/accounts/${pwdAccount.id}`, {
      method: 'PATCH', cookie, body: { profileUrl: 'https://evil.example/user/profile/123' }, status: 400,
    });
    const xhsShareProfile = 'https://www.xiaohongshu.com/user/profile/5f8a1234000000000100abcd?xsec_token=demo';
    await call(`${own}/accounts/${pwdAccount.id}`, {
      method: 'PATCH', cookie, body: { groupId: groupB.id, profileUrl: xhsShareProfile },
    });
    await post(own + '/accounts/batch', { accountIds: [cookieXhs.id], action: 'set_group', groupId: groupB.id }, 200);
    await post(own + '/accounts/batch', { accountIds: [cookieXhs.id], action: 'set_pinned', pinned: true }, 200);
    const { data: groupsAfterMove } = await call(own + '/accounts/groups', { cookie });
    assert.equal(groupsAfterMove.find((g) => g.id === groupA.id).accountCount, 1);
    assert.equal(groupsAfterMove.find((g) => g.id === groupB.id).accountCount, 2);

    // 成效页按矩阵组筛选（仅统计已发布回执）
    const { data: matrixDraft } = await post(own + '/manuscripts', {
      title: '矩阵分组测试稿', body: '用于测试矩阵组排期与成效筛选', tags: ['矩阵'],
    });
    await post(`${own}/manuscripts/${matrixDraft.id}/assets`, file(sourcePng));
    const { data: [matrixVariant] } = await post(`${own}/manuscripts/${matrixDraft.id}/generate`, { platforms: ['xiaohongshu'] });
    await post(`${own}/variants/${matrixVariant.id}/confirm`, {});
    const dueSlot = new Date(Date.now() - 10_000).toISOString();
    const { data: perfSchedule } = await post(own + '/tasks', {
      accountIds: [pwdAccount.id], variantIds: [matrixVariant.id], scheduledAt: dueSlot,
    });
    const pwdTaskId = perfSchedule.items[0].id;
    await worker.get(TasksService).dispatchDue();
    const { data: xhsHandoff } = await call(`${own}/tasks/${pwdTaskId}/handoff`, { cookie });
    assert.equal(xhsHandoff.profileUrl, xhsShareProfile);
    await post(`${own}/tasks/${pwdTaskId}/result`, {
      state: 'published',
      remoteUrl: 'https://www.xiaohongshu.com/explore/matrix-group-fixture',
    }, 200);
    const { data: perfGroupB } = await call(`${own}/tasks/performance?groupId=${groupB.id}`, { cookie });
    assert.ok(perfGroupB.items.some((item) => item.account.id === pwdAccount.id));
    assert.ok(perfGroupB.accountSummary.some((item) => item.accountId === pwdAccount.id && item.group?.id === groupB.id));
    const { data: perfGroupA } = await call(`${own}/tasks/performance?groupId=${groupA.id}`, { cookie });
    assert.ok(!perfGroupA.items.some((item) => item.account.id === pwdAccount.id));

    await call(`${own}/accounts/groups/${groupB.id}`, { method: 'DELETE', cookie });
    const { data: listAfterDeleteGroup } = await call(own + '/accounts', { cookie });
    assert.equal(listAfterDeleteGroup.find((item) => item.id === pwdAccount.id).groupId, null);

    // 3) 账号体检、人工风险上报、飞书联动与风险解除
    biliQrHealthy = false;
    const { data: checkRes } = await post(`${own}/accounts/${qrDone.accountId}/health-check`, {}, 200);
    assert.equal(checkRes.status, 'risk');
    assert.equal(checkRes.feishuStatus, 'sent');
    assert.equal(riskFeishuMessages.length, 1);
    assert.match(riskFeishuMessages[0], /矩阵测试UP主/);
    assert.match(riskFeishuMessages[0], /风险/);

    const { data: summaryWithRisk } = await call(own + '/workbench-summary', { cookie });
    assert.equal(summaryWithRisk.riskAccounts, 1);

    const { data: events } = await call(`${own}/accounts/risks?accountId=${qrDone.accountId}`, { cookie });
    assert.equal(events[0].kind, 'cookie_expired');
    assert.equal(events[0].feishuStatus, 'sent');

    // Cookie 恢复后再次体检自动解除风险
    biliQrHealthy = true;
    const { data: recoveredCheck } = await post(`${own}/accounts/${qrDone.accountId}/health-check`, {}, 200);
    assert.equal(recoveredCheck.status, 'normal');
    assert.equal((await call(own + '/workbench-summary', { cookie })).data.riskAccounts, 0);

    // 人工上报风险触发飞书推送并人工解除
    await post(`${own}/accounts/${pwdAccount.id}/risk`, {
      level: 'warning',
      kind: 'manual_flagged',
      message: '触发风控滑块验证，需运营人工处理',
    }, 200);
    assert.equal(riskFeishuMessages.length, 2);
    assert.match(riskFeishuMessages[1], /A组主力口令号/);
    await post(`${own}/accounts/${pwdAccount.id}/risk/resolve`, { note: '已重新验证通过', notify: true }, 200);
    assert.equal(riskFeishuMessages.length, 3);
    assert.match(riskFeishuMessages[2], /风险已解除/);
  });

  await t.test('读写登录分离、环境IP碰撞与Cookie临期体检、排期抖动与验证码熔断', async (hardcoreTest) => {
    const { BilibiliAdapter } = await import('@matrixark/adapters');
    const { encryptBilibiliCredentials } = await import('../dist/accounts/publish-account.js');
    const webhook = 'https://open.feishu.cn/open-apis/bot/v2/hook/matrixark-test-fixture';
    const secret = 'matrixark-sign-fixture';
    await call(own + '/notifications/feishu', {
      method: 'PATCH',
      cookie,
      body: { enabled: true, riskAlertEnabled: true, webhook, signSecret: secret },
    });

    const alerts = [];
    const realFetch = globalThis.fetch;
    hardcoreTest.mock.method(globalThis, 'fetch', (input, options) => {
      const parsed = new URL(input);
      if (parsed.hostname === '127.0.0.1') return realFetch(input, options);
      if (parsed.hostname === 'open.feishu.cn') {
        alerts.push(JSON.parse(options.body).content.text);
        return Promise.resolve(Response.json({ code: 0 }));
      }
      throw new Error(`Unexpected fetch in hardcoreTest: ${input}`);
    });

    // 1) 同平台导出 JSON Cookie 自动提取到期时间 + 出口 IP 碰撞体检
    const expiringEpochSec = Math.floor((Date.now() + 24 * 3600_000) / 1000);
    const { data: xhsMain } = await call(own + '/accounts/cookie', {
      method: 'POST',
      cookie,
      status: 200,
      body: {
        platform: 'xiaohongshu',
        displayName: '环境主号A',
        egressIp: '203.0.113.88',
        profileLabel: 'XHS-Profile-A',
        cookie: JSON.stringify([
          { name: 'a1', value: 'xhs_main_a1', expirationDate: expiringEpochSec },
          { name: 'web_session', value: 'xhs_main_sess' },
        ]),
      },
    });
    const { data: xhsPeer } = await call(own + '/accounts/cookie', {
      method: 'POST',
      cookie,
      status: 200,
      body: {
        platform: 'xiaohongshu',
        displayName: '采集小号B',
        egressIp: '203.0.113.88',
        profileLabel: 'XHS-Profile-B',
        cookie: 'a1=xhs_peer_a1; web_session=xhs_peer_sess',
      },
    });

    // 绑定读写分离：绑定同平台采集小号 + 配置独立读取 Cookie
    await post(`${own}/accounts/${xhsMain.id}/read-session`, { readAccountId: xhsMain.id }, 400);
    const { data: readCfg } = await post(`${own}/accounts/${xhsMain.id}/read-session`, {
      readAccountId: xhsPeer.id,
      readCookie: 'a1=read_only_a1; web_session=read_only_sess',
      readCookieLabel: '红薯只读小号',
    }, 200);
    assert.equal(readCfg.readAccountId, xhsPeer.id);
    const storedMain = await prisma.channelAccount.findUniqueOrThrow({ where: { id: xhsMain.id } });
    assert.ok(storedMain.readCookieCiphertext && !JSON.stringify(storedMain).includes('read_only_sess'));
    assert.equal(storedMain.readCookieLabel, '红薯只读小号');

    // 主号体检先触发 Cookie 临期预警
    const { data: expiringDiag } = await post(`${own}/accounts/${xhsMain.id}/health-check`, {}, 200);
    assert.equal(expiringDiag.status, 'warning');
    assert.equal(expiringDiag.diagnostics.cookieState, 'expiring');
    assert.equal(expiringDiag.diagnostics.readWriteSeparated, true);
    assert.equal(expiringDiag.diagnostics.egressIpCollision, true);

    // 延后 Cookie 到期时间后再次体检，触发同平台 IP 碰撞警告；错开 IP 后自动恢复 normal
    await call(`${own}/accounts/${xhsMain.id}`, {
      method: 'PATCH',
      cookie,
      body: { cookieExpiresAt: new Date(Date.now() + 20 * 86_400_000).toISOString() },
    });
    const { data: ipDiag } = await post(`${own}/accounts/${xhsMain.id}/health-check`, {}, 200);
    assert.equal(ipDiag.status, 'warning');
    assert.equal(ipDiag.diagnostics.egressIpCollision, true);
    assert.match(ipDiag.reason, /共用出口 IP/);

    await call(`${own}/accounts/${xhsPeer.id}`, {
      method: 'PATCH',
      cookie,
      body: { egressIp: '203.0.113.99' },
    });
    const { data: clearDiag } = await post(`${own}/accounts/${xhsMain.id}/health-check`, {}, 200);
    assert.equal(clearDiag.status, 'normal');
    assert.equal(clearDiag.diagnostics.egressIpCollision, false);

    // 2) 排期风控错峰延迟（Jitter）+ 审计事件记录
    const { data: draft } = await post(own + '/manuscripts', {
      title: '抖动与熔断测试稿',
      body: '正文测试内容'.repeat(45),
      tags: ['风控节流'],
    });
    await post(`${own}/manuscripts/${draft.id}/assets`, file(sourcePng));
    const { data: [xhsVariant, biliVariant] } = await post(`${own}/manuscripts/${draft.id}/generate`, {
      platforms: ['xiaohongshu', 'bilibili'],
    });
    const { data: { variant: biliReady } } = await call(`${own}/variants/${biliVariant.id}`, {
      method: 'PATCH',
      cookie,
      body: {
        title: '抖动与熔断测试专栏标题',
        body: '正文测试内容'.repeat(45),
        coverAssetId: (await call(`${own}/manuscripts/${draft.id}`, { cookie })).data.assets[0].id,
        platformFields: { category: 100, summary: '测试摘要字段内容'.repeat(25) },
      },
    });
    await post(`${own}/variants/${xhsVariant.id}/confirm`, {});
    await post(`${own}/variants/${biliReady.id}/confirm`, {});

    const baseSchedule = new Date(Date.now() + 60 * 60_000);
    const { data: jitterBatch } = await post(own + '/tasks', {
      variantIds: [xhsVariant.id],
      accountIds: [xhsMain.id, xhsPeer.id],
      scheduledAt: baseSchedule.toISOString(),
      jitter: { enabled: true, minSeconds: 30, maxSeconds: 60 },
    });
    const times = jitterBatch.items.map((item) => new Date(item.scheduledAt).getTime()).sort((a, b) => a - b);
    assert.equal(times[0], baseSchedule.getTime());
    assert.ok(times[1] - times[0] >= 30_000 && times[1] - times[0] <= 60_000);
    const secondTaskDetail = await call(`${own}/tasks/${jitterBatch.items.find((i) => new Date(i.scheduledAt).getTime() === times[1]).id}`, { cookie });
    assert.ok(secondTaskDetail.data.events[0].details.jitterSeconds >= 30);

    // 3) 官方通道遇平台验证码 -> 绝不自动绕过，自动熔断并流转人工交接 + 飞书告警
    const officialBiliId = randomUUID();
    const officialExt = 'bili-captcha-fixture';
    const officialCreds = encryptBilibiliCredentials({ id: officialBiliId, workspaceId, externalId: officialExt }, 'captcha-token');
    await prisma.channelAccount.create({
      data: {
        id: officialBiliId,
        workspaceId,
        platform: 'bilibili',
        channelKind: 'official',
        accessMethod: 'oauth',
        displayName: 'B站验证码测试号',
        externalId: officialExt,
        authStatus: 'active',
        authCheckedAt: new Date(),
        authExpiresAt: new Date(Date.now() + 3_600_000),
        authScope: ['USER_INFO', 'ATC_BASE', 'ATC_DATA'],
        credentialsUpdatedAt: new Date(),
        ...officialCreds,
      },
    });

    hardcoreTest.mock.method(BilibiliAdapter.prototype, 'publish', async () => ({
      status: 'failed',
      message: '提交触发平台安全滑块验证码，请转人工完成验证后发布',
      raw: { captchaRequired: true, platformCode: -401 },
    }));
    const pastSlot = new Date(Date.now() - 5_000).toISOString();
    const { data: biliTaskRes } = await post(own + '/tasks', {
      variantIds: [biliReady.id],
      accountIds: [officialBiliId],
      scheduledAt: pastSlot,
    });
    const biliTaskId = biliTaskRes.items[0].id;
    assert.equal(await worker.get(TasksService).dispatchDue(), 1);

    const { data: brokenTask } = await call(`${own}/tasks/${biliTaskId}`, { cookie });
    assert.equal(brokenTask.status, 'handed_off');
    assert.equal(brokenTask.executionChannel, 'official');
    const cbEvent = brokenTask.events.find((e) => e.kind === 'circuit_break');
    assert.ok(cbEvent);
    assert.equal(cbEvent.details.circuitBreak, true);
    assert.equal(cbEvent.details.policy, 'never_bypass_captcha');
    assert.equal(cbEvent.details.newChannel, 'manual');
    // 已转人工交接后可直接领取交接包并由运营人工补录回执
    const { data: handoffPkg } = await call(`${own}/tasks/${biliTaskId}/handoff`, { cookie });
    assert.equal(handoffPkg.title, '抖动与熔断测试专栏标题');
    const { NotificationsService } = await import('../dist/notifications/notifications.service.js');
    const notifications = worker.get(NotificationsService);
    await notifications.deliverDue();
    assert.ok(alerts.some((msg) => msg.includes('发布任务待交接处理') && msg.includes(handoffPkg.title)));
    const overdueAt = new Date(Date.now() - 4 * 60 * 60_000 - 1500);
    await prisma.publishTask.update({ where: { id: biliTaskId }, data: { handedOffAt: overdueAt } });
    await prisma.notificationDelivery.updateMany({
      where: { taskId: biliTaskId, kind: 'overdue_reminder' },
      data: { scheduledAt: new Date(overdueAt.getTime() + 4 * 60 * 60_000), nextAttemptAt: new Date(0),
        dedupeKey: 'overdue:' + overdueAt.toISOString() },
    });
    await notifications.deliverDue();
    assert.ok(alerts.some((msg) => msg.includes('4 小时仍未回填') && msg.includes(handoffPkg.title)));
    await post(`${own}/tasks/${biliTaskId}/result`, {
      state: 'published',
      remoteUrl: 'https://www.bilibili.com/read/cv999999',
    }, 200);
    assert.equal((await call(`${own}/tasks/${biliTaskId}`, { cookie })).data.status, 'published');
    // 同步触发飞书风险通知且不会绕过验证
    assert.ok(alerts.some((msg) => msg.includes('B站验证码测试号') && msg.includes('验证码')));
  });

  await t.test('账号巡检按环境体检时间轮转，只配环境标签的账号不会被永久跳过', async (scanTest) => {
    const { AccountRiskService } = await import('../dist/accounts/account-risk.service.js');
    const risks = worker.get(AccountRiskService);
    // 把既有账号的体检时间推到当前，让本轮只看新造的「仅出口 IP」账号。
    await prisma.channelAccount.updateMany({ where: { archivedAt: null }, data: { envCheckedAt: new Date() } });
    const rotationIds = [];
    for (let i = 1; i <= 17; i++) {
      const account = await prisma.channelAccount.create({
        data: {
          workspaceId, platform: 'xiaohongshu', channelKind: 'manual', accessMethod: 'manual_uid',
          displayName: `环境轮转号 ${i}`, externalId: `env-rotation-${i}`, authStatus: 'active',
          authCheckedAt: new Date(), egressIp: `198.51.100.${i}`,
        },
      });
      rotationIds.push(account.id);
    }
    scanTest.after(() => prisma.channelAccount.updateMany({ where: { id: { in: rotationIds } }, data: { envCheckedAt: new Date() } }));
    // 每轮最多 15 个：第一轮取最旧的 15 个，第二轮必须轮到剩下 2 个。
    await risks.scanDueAccountHealth();
    const afterFirst = await prisma.channelAccount.findMany({
      where: { id: { in: rotationIds } }, select: { envCheckedAt: true },
    });
    assert.ok(afterFirst.filter(({ envCheckedAt }) => envCheckedAt).length >= 15);
    await risks.scanDueAccountHealth();
    const afterSecond = await prisma.channelAccount.findMany({
      where: { id: { in: rotationIds } }, select: { envCheckedAt: true },
    });
    assert.equal(afterSecond.filter(({ envCheckedAt }) => !envCheckedAt).length, 0);
  });

  await t.test('任务迁移在事件写入失败时回滚，并原子保存领取租约', async () => {
    const { transitionTask } = await import('../dist/tasks/domain/task-transition.js');
    const { lockRow } = await import('../dist/tasks/infrastructure/task-locks.js');
    const isolatedAccount = await prisma.channelAccount.create({ data: {
      workspaceId, platform: 'xiaohongshu', channelKind: 'manual', displayName: '迁移事务测试账号',
    } });
    const isolatedTask = await prisma.publishTask.create({ data: {
      workspaceId, accountId: isolatedAccount.id, variantId: variant.id, variantContentHash: variant.contentHash,
      scheduledAt: new Date(), createdById: owner.user.id, idempotencyKey: randomUUID(),
    } });
    const leaseId = randomUUID();
    const leaseExpiresAt = new Date(Date.now() + 90_000);
    const claim = (actorId) => prisma.$transaction(async (tx) => {
      assert.equal(await lockRow(tx, 'task', workspaceId, isolatedTask.id), true);
      return transitionTask(tx, isolatedTask, {
        status: 'dispatching', executionChannel: 'manual', claimedAt: new Date(),
        attempts: { increment: 1 }, leaseId, leaseExpiresAt,
      }, { kind: 'claimed', actorId, leaseId });
    });
    await assert.rejects(claim('missing-user'), { code: 'P2003' });
    const rolledBack = await prisma.publishTask.findUniqueOrThrow({ where: { id: isolatedTask.id } });
    assert.equal(rolledBack.status, 'scheduled');
    assert.equal(rolledBack.leaseId, null);
    assert.equal(rolledBack.attempts, 0);
    assert.equal(await prisma.taskEvent.count({ where: { taskId: isolatedTask.id } }), 0);
    const claimed = await claim(owner.user.id);
    assert.equal(claimed.status, 'dispatching');
    assert.equal(claimed.leaseId, leaseId);
    assert.equal(claimed.leaseExpiresAt.getTime(), leaseExpiresAt.getTime());
    const [event] = await prisma.taskEvent.findMany({ where: { taskId: isolatedTask.id } });
    assert.equal(event.fromStatus, 'scheduled');
    assert.equal(event.toStatus, claimed.status);
    assert.equal(event.leaseId, leaseId);
    await assert.rejects(prisma.$transaction(tx => transitionTask(tx, claimed, { status: 'scheduled' }, { kind: 'retried' })),
      { name: 'IllegalTransitionError' });
    await assert.rejects(prisma.$transaction(tx => transitionTask(tx, { ...isolatedTask, workspaceId: other.workspaces[0].id },
      { status: 'paused' }, { kind: 'paused' })), { code: 'P2025' });
    assert.equal((await prisma.publishTask.findUniqueOrThrow({ where: { id: isolatedTask.id } })).status, 'dispatching');
  });

  await t.test('任务按所选方式执行，OAuth 人工兜底与浏览器交接保留幂等和核实边界', async (modeTest) => {
    const { data: modesOwner, cookie: modesCookie } = await register('publish-modes');
    const modeWorkspace = modesOwner.workspaces[0].id;
    const modeScope = `/workspaces/${modeWorkspace}`;
    const send = (path, body, status = 201) => call(modeScope + path, { cookie: modesCookie, method: 'POST', body, status });
    const { data: draft } = await send('/manuscripts', { title: '发布方式验收', body: '发布方式验收正文'.repeat(50), tags: [] });
    await send(`/manuscripts/${draft.id}/assets`, file(sourcePng));
    const { data: [initial] } = await send(`/manuscripts/${draft.id}/generate`, { platforms: ['bilibili'] });
    const { data: { variant: approved } } = await call(modeScope + '/variants/' + initial.id, {
      cookie: modesCookie, method: 'PATCH', body: { platformFields: { category: 100, summary: '发布方式验收摘要'.repeat(50) } },
    });
    await send('/variants/' + approved.id + '/confirm', {});
    const official = await prisma.channelAccount.create({ data: {
      workspaceId: modeWorkspace, platform: 'bilibili', channelKind: 'official', accessMethod: 'oauth',
      displayName: '已停用官方身份', externalId: 'modes-official-openid', authCheckedAt: new Date(), authStatus: 'revoked',
    } });
    const endpoint = modeScope + '/tasks/publish-options?variantIds=' + approved.id;
    await call(endpoint, { cookie: otherCookie, status: 403 });
    const options = (await call(endpoint, { cookie: modesCookie })).data.items.find((item) => item.accountId === official.id);
    assert.equal(options.recommended, 'manual_handoff');
    assert.equal(options.modes.find((item) => item.mode === 'official_api').available, false);
    const accountView = (await call(modeScope + '/accounts', { cookie: modesCookie })).data.find((item) => item.id === official.id);
    assert.equal(accountView.availableForHandoff, options.modes.find((item) => item.mode === 'manual_handoff').available);
    assert.equal(accountView.availableForOfficial, false);
    assert.equal(accountView.identityVerified, true);
    assert.equal(accountView.capabilityReason, null);
    const payload = { variantIds: [approved.id], accountIds: [official.id], scheduledAt: new Date(Date.now() - 1000).toISOString(),
      accountModes: { [official.id]: 'manual_handoff' } };
    const { data: { items: [manual] } } = await send('/tasks', payload);
    assert.equal(manual.selectedMode, 'manual_handoff');
    await send('/tasks', { ...payload, accountModes: {} }, 400);
    await send('/tasks', { ...payload, accountModes: { [official.id]: 'official_api' } }, 409);
    assert.equal(await prisma.publishTask.count({ where: { accountId: official.id, variantId: approved.id } }), 1);
    await assert.rejects(() => prisma.publishTask.update({ where: { id: manual.id }, data: { selectedMode: 'official_api' } }), /MA002|发布方式已确定/);
    const { TaskClaimService } = await import('../dist/tasks/dispatch/task-claim.service.js');
    const { TaskPlatformService } = await import('../dist/tasks/infrastructure/task-platform.service.js');
    assert.equal(await prisma.publishTask.count({ where: { id: manual.id, ...api.get(TaskPlatformService).dispatchScope() } }), 1,
      'official identity with manual choice must be included in Worker scope');
    const claim = (task) => api.get(TaskClaimService).claim({ ...task, workspaceId: modeWorkspace,
      variant: { manuscriptId: draft.id } });
    assert.equal(await claim(manual), true);
    const handed = await prisma.publishTask.findUniqueOrThrow({ where: { id: manual.id } });
    assert.equal(handed.status, 'handed_off');
    assert.equal(handed.executionChannel, 'manual');
    assert.equal(handed.leaseId, null);
    assert.equal((await prisma.channelAccount.findUniqueOrThrow({ where: { id: official.id } })).channelKind, 'official');
    await send(`/tasks/${manual.id}/result`, { state: 'published', remoteUrl: 'https://www.bilibili.com/read/cv123' }, 200);
    const publishedOption = (await call(endpoint, { cookie: modesCookie })).data.items.find((item) => item.accountId === official.id);
    assert.equal(publishedOption.existingTaskId, manual.id);
    assert.ok(publishedOption.modes.every((mode) => !mode.available));

    const correctionAccount = await prisma.channelAccount.create({ data: {
      workspaceId: modeWorkspace, platform: 'bilibili', channelKind: 'official', accessMethod: 'oauth',
      displayName: '人工补录官方身份', externalId: 'modes-correction-openid', authCheckedAt: new Date(), authStatus: 'revoked',
    } });
    const { data: { items: [correction] } } = await send('/tasks', { ...payload, accountIds: [correctionAccount.id],
      accountModes: { [correctionAccount.id]: 'manual_handoff' } });
    await send(`/tasks/${correction.id}/cancel`, { reason: '尚未交接，先核对记录' }, 200);
    await send(`/tasks/${correction.id}/result`, { state: 'published', reason: '已核实用户自行完成了发布', remoteUrl: 'https://www.bilibili.com/read/cv124' }, 200);
    assert.equal((await prisma.publishTask.findUniqueOrThrow({ where: { id: correction.id } })).executionChannel, 'manual',
      'correcting a pre-dispatch canceled task respects the selected mode instead of the account kind');

    const browserAccount = await prisma.channelAccount.create({ data: {
      workspaceId: modeWorkspace, platform: 'bilibili', channelKind: 'manual', accessMethod: 'qr_login',
      displayName: '浏览器 UID 身份', externalId: 'bili-web-uid:12345', authCheckedAt: new Date(), authStatus: 'active',
    } });
    const { LocalBrowserProfiles } = await import('../dist/accounts/local-browser-profiles.js');
    const { BilibiliBrowserService } = await import('../dist/accounts/bilibili-browser.service.js');
    const profiles = api.get(LocalBrowserProfiles), browser = api.get(BilibiliBrowserService);
    const requireVerified = profiles.requireVerified, openPublishing = browser.openPublishing;
    modeTest.after(() => { profiles.requireVerified = requireVerified; browser.openPublishing = openPublishing; });
    profiles.requireVerified = async (ws, accountId, uid) => {
      assert.deepEqual([ws, accountId, uid], [modeWorkspace, browserAccount.id, '12345']);
      return { id: 'fixture-session', status: 'verified' };
    };
    let opens = 0;
    browser.openPublishing = async (ws, accountId) => {
      assert.deepEqual([ws, accountId], [modeWorkspace, browserAccount.id]); opens++;
      return { sessionId: 'fixture-session', message: 'Fixture: opened, no submission' };
    };
    const { data: { items: [local] } } = await send('/tasks', { ...payload, accountIds: [browserAccount.id],
      accountModes: { [browserAccount.id]: 'local_browser' } });
    await send(`/tasks/${local.id}/browser`, {}, 409);
    assert.equal(await claim(local), true);
    assert.equal((await prisma.publishTask.findUniqueOrThrow({ where: { id: local.id } })).leaseId, null);
    await call(modeScope + `/tasks/${local.id}/browser`, { cookie: otherCookie, method: 'POST', body: {}, status: 403 });
    await send(`/tasks/${local.id}/browser`, {}, 200);
    assert.equal(opens, 1);
    assert.equal((await prisma.publishTask.findUniqueOrThrow({ where: { id: local.id } })).status, 'handed_off');
    await send('/tasks', { ...payload, accountIds: [browserAccount.id], accountModes: { [browserAccount.id]: 'manual_handoff' } }, 409);
    await send(`/tasks/${local.id}/result`, { state: 'unknown', note: '平台提交后尚无明确回执' }, 200);
    await send(`/tasks/${local.id}/browser`, {}, 409);
    await send(`/tasks/${local.id}/retry`, { scheduledAt: new Date(Date.now() + 60_000).toISOString() }, 409);
    assert.equal(opens, 1, 'unknown result never opens or switches executor automatically');
    assert.equal((await call(endpoint, { cookie: modesCookie })).data.items.find((item) => item.accountId === browserAccount.id).recommended, null);
  });

  await t.test('任务指派、拒绝、转交和并发认领不改变发布状态，权限及提醒随接单人更新', async () => {
    const { data: manager, cookie: managerCookie } = await register('assignment-owner');
    const { data: alice, cookie: aliceCookie } = await register('assignment-alice');
    const { data: bob, cookie: bobCookie } = await register('assignment-bob');
    const { data: viewer, cookie: viewerCookie } = await register('assignment-viewer');
    const { data: editor, cookie: editorCookie } = await register('assignment-editor');
    const { data: reviewer, cookie: reviewerCookie } = await register('assignment-reviewer');
    const ws = manager.workspaces[0].id, prefix = `/workspaces/${ws}`;
    const send = (path, body, status = 201, actor = managerCookie) => call(prefix + path, { cookie: actor, method: 'POST', body, status });
    const memberA = await prisma.membership.create({ data: { workspaceId: ws, userId: alice.user.id, role: 'operator' } });
    await prisma.membership.create({ data: { workspaceId: ws, userId: bob.user.id, role: 'operator' } });
    await prisma.membership.create({ data: { workspaceId: ws, userId: viewer.user.id, role: 'viewer' } });
    await prisma.membership.create({ data: { workspaceId: ws, userId: editor.user.id, role: 'editor' } });
    await prisma.membership.create({ data: { workspaceId: ws, userId: reviewer.user.id, role: 'reviewer' } });
    const { data: draft } = await send('/manuscripts', { title: '协作发布测试', body: '协作发布正文'.repeat(40), tags: [] });
    await send(`/manuscripts/${draft.id}/assets`, file(sourcePng));
    const { data: [version] } = await send(`/manuscripts/${draft.id}/generate`, { platforms: ['xiaohongshu'] });
    await send(`/variants/${version.id}/confirm`, {});
    const newAccount = (name) => prisma.channelAccount.create({ data: { workspaceId: ws, platform: 'xiaohongshu',
      channelKind: 'manual', accessMethod: 'qr_login', externalId: randomUUID(), displayName: name,
      authCheckedAt: new Date(), authStatus: 'active' } });
    const accountA = await newAccount('指派账号');
    const payload = { variantIds: [version.id], accountIds: [accountA.id], scheduledAt: new Date(Date.now() + 3_600_000).toISOString(),
      accountModes: { [accountA.id]: 'manual_handoff' }, assigneeId: alice.user.id };
    await send('/tasks', { ...payload, assigneeId: other.user.id }, 409);
    await send('/tasks', { ...payload, assigneeId: viewer.user.id }, 409);
    const { data: { items: [first] } } = await send('/tasks', payload);
    const path = `/tasks/${first.id}`, assignment = path + '/assignment';
    const get = async () => (await call(prefix + path, { cookie: managerCookie })).data;
    const readMaterials = async (actor, status = 200) => {
      for (const endpoint of ['handoff', 'browser']) await call(prefix + path + '/' + endpoint, { cookie: actor, status });
    };
    const readScreenshot = async (actor, assetId, status = 200) => {
      const route = prefix + path + '/evidence' + (assetId ? '?assetId=' + assetId : '');
      if (status !== 200) return call(route, { cookie: actor, status });
      const response = await fetch(base + route, { headers: { cookie: actor } });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), sourcePng);
    };
    assert.equal((await get()).assignmentStatus, 'pending');
    assert.equal((await get()).proposedAssignee.id, alice.user.id);
    assert.equal((await get()).assignee, null);
    await readMaterials(aliceCookie, 403);
    await readScreenshot(aliceCookie, undefined, 403);
    await readScreenshot(managerCookie, undefined, 404);
    assert.equal(await prisma.notificationDelivery.count({ where: { taskId: first.id, kind: 'assignment_changed' } }), 2);
    await send('/tasks', { ...payload, assigneeId: bob.user.id }, 200);
    assert.equal((await get()).proposedAssignee.id, alice.user.id, '排期重放不能偷偷改派');
    await call(prefix + path, { cookie: viewerCookie });
    await send(assignment, { action: 'accept', version: 1 }, 403, bobCookie);
    await send(assignment, { action: 'accept', version: 1 }, 403, viewerCookie);
    await send(assignment, { action: 'decline', version: 1, reason: '' }, 400, aliceCookie);
    await send(assignment, { action: 'assign', version: 1, assigneeId: bob.user.id, reason: '试图自行改派' }, 403, aliceCookie);
    await send(path + '/result', { state: 'published', remoteUrl: 'https://example.test/before-accept' }, 403, aliceCookie);
    await send(assignment, { action: 'decline', version: 1, reason: '当前没有对应账号登录环境' }, 200, aliceCookie);
    assert.equal((await get()).assignmentStatus, 'unassigned');
    assert.equal((await get()).status, 'scheduled');
    await send(assignment, { action: 'assign', version: 2, assigneeId: alice.user.id, reason: '环境已准备，请接单' }, 200);
    await send(assignment, { action: 'accept', version: 3 }, 200, aliceCookie);
    await send(assignment, { action: 'accept', version: 3 }, 409, aliceCookie);
    await call(prefix + `/members/${memberA.id}`, { cookie: managerCookie, method: 'PATCH', body: { role: 'viewer' }, status: 409 });
    await call(prefix + `/members/${memberA.id}`, { cookie: managerCookie, method: 'DELETE', status: 409 });
    await assert.rejects(() => prisma.membership.delete({ where: { id: memberA.id } }), /MA002|未完成任务/);
    const mine = (actor) => call(prefix + '/tasks?assignment=mine', { cookie: actor });
    assert.ok((await mine(aliceCookie)).data.items.some((item) => item.id === first.id));
    assert.ok(!(await mine(bobCookie)).data.items.some((item) => item.id === first.id));
    const pagingA = await newAccount('翻页账号 A'), pagingB = await newAccount('翻页账号 B');
    const { data: { items: [paged] } } = await send('/tasks', { ...payload, accountIds: [pagingA.id],
      accountModes: { [pagingA.id]: 'manual_handoff' }, assigneeId: alice.user.id });
    const { data: { items: [pagedOther] } } = await send('/tasks', { ...payload, accountIds: [pagingB.id],
      accountModes: { [pagingB.id]: 'manual_handoff' }, assigneeId: bob.user.id });
    const mineA = await prisma.publishTask.findMany({ where: { workspaceId: ws,
      OR: [{ assigneeId: alice.user.id }, { proposedAssigneeId: alice.user.id }] },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
    assert.deepEqual(mineA.map((task) => task.id).sort(), [first.id, paged.id].sort());
    const firstPage = await call(prefix + '/tasks?assignment=mine&limit=1', { cookie: aliceCookie });
    assert.deepEqual(firstPage.data.items.map((item) => item.id), [mineA[0].id]);
    const secondPage = await call(prefix + '/tasks?assignment=mine&limit=1&cursor=' + firstPage.data.nextCursor, { cookie: aliceCookie });
    assert.deepEqual(secondPage.data.items.map((item) => item.id), [mineA[1].id], '第二页仍要按执行人筛选，游标不能覆盖筛选条件');
    await send(`/tasks/${paged.id}/cancel`, { reason: '翻页断言完成，清理未完成任务' }, 200);
    await send(`/tasks/${pagedOther.id}/cancel`, { reason: '翻页断言完成，清理未完成任务' }, 200);
    const { TaskClaimService } = await import('../dist/tasks/dispatch/task-claim.service.js');
    const handoff = async (task) => {
      await prisma.publishTask.update({ where: { id: task.id }, data: { scheduledAt: new Date(0) } });
      return api.get(TaskClaimService).claim({ ...task, workspaceId: ws, variant: { manuscriptId: draft.id } });
    };
    assert.equal(await handoff(first), true);
    await readMaterials(aliceCookie);
    await readMaterials(managerCookie);
    await readMaterials(editorCookie);
    await readMaterials(bobCookie, 403);
    await readMaterials(viewerCookie, 403);
    await readMaterials(reviewerCookie, 403);
    await readMaterials(otherCookie, 403);
    const { data: firstScreenshot } = await send(path + '/evidence', file(sourcePng), 201, aliceCookie);
    await readScreenshot(aliceCookie, firstScreenshot.assetId);
    for (const actor of [bobCookie, viewerCookie, reviewerCookie, otherCookie]) {
      await readScreenshot(actor, firstScreenshot.assetId, 403);
    }
    await send(assignment, { action: 'request_transfer', version: 4, reason: '排期冲突，需要其他成员接手' }, 200, aliceCookie);
    assert.equal((await get()).assigneeId, alice.user.id);
    assert.equal((await get()).status, 'handed_off');
    await send(assignment, { action: 'assign', version: 5, assigneeId: bob.user.id, reason: '请协助接手' }, 200);
    assert.equal((await get()).assigneeId, alice.user.id, '接单前原执行人继续负责');
    await readMaterials(bobCookie, 403);
    await readMaterials(aliceCookie);
    await readScreenshot(bobCookie, firstScreenshot.assetId, 403);
    await readScreenshot(aliceCookie, firstScreenshot.assetId);
    await send(assignment, { action: 'decline', version: 6, reason: '今天无法完成' }, 200, bobCookie);
    assert.equal((await get()).assigneeId, alice.user.id);
    assert.match((await get()).assignmentNote, /候选人无法承接/);
    await send(assignment, { action: 'assign', version: 7, assigneeId: bob.user.id, reason: '时间已协调，请接手' }, 200);
    await send(assignment, { action: 'accept', version: 8 }, 200, bobCookie);
    await readMaterials(aliceCookie, 403);
    await readMaterials(bobCookie);
    await readScreenshot(aliceCookie, firstScreenshot.assetId, 403);
    for (const actor of [bobCookie, managerCookie, editorCookie]) await readScreenshot(actor, firstScreenshot.assetId);
    const { data: screenshot } = await send(path + '/evidence', file(sourcePng), 201, bobCookie);
    const { data: unreferenced } = await send(path + '/evidence', file(sourcePng), 201, managerCookie);
    await send(path + '/result', { state: 'published', remoteUrl: 'https://example.test/alice' }, 403, aliceCookie);
    await send(path + '/result', { state: 'failed', note: '首次发布失败', evidenceAssetId: firstScreenshot.assetId }, 200, bobCookie);
    await send(path + '/result', { state: 'published', reason: '核对后确认已发布', remoteUrl: 'https://example.test/bob', evidenceAssetId: screenshot.assetId }, 200, bobCookie);
    assert.ok((await get()).events.some((event) => event.details?.previous?.evidenceAssetId === firstScreenshot.assetId));
    for (const actor of [bobCookie, managerCookie, editorCookie]) {
      for (const assetId of [undefined, screenshot.assetId, firstScreenshot.assetId, unreferenced.assetId]) {
        await readScreenshot(actor, assetId);
      }
    }
    for (const actor of [aliceCookie, viewerCookie, reviewerCookie, otherCookie]) {
      for (const assetId of [undefined, screenshot.assetId, firstScreenshot.assetId, unreferenced.assetId]) {
        await readScreenshot(actor, assetId, 403);
      }
    }
    await call(prefix + path + '/evidence', { status: 401 });
    await readScreenshot(managerCookie, randomUUID(), 404);
    await readScreenshot(managerCookie, assetId, 404); // 另一工作室、另一任务的截图。
    const { data: otherTaskScreenshot } = await send(`/tasks/${paged.id}/evidence`, file(sourcePng));
    await readScreenshot(managerCookie, otherTaskScreenshot.assetId, 404);
    const originalImage = await prisma.asset.findFirstOrThrow({ where: { workspaceId: ws, manuscriptId: draft.id, kind: 'manuscript_image' } });
    await readScreenshot(managerCookie, originalImage.id, 404);
    for (const id of [screenshot.assetId, firstScreenshot.assetId, unreferenced.assetId]) {
      for (const suffix of ['', '/thumbnail', '/video']) {
        await call(prefix + '/assets/' + id + suffix, { cookie: managerCookie, status: 404 });
        await call(prefix + '/assets/' + id + suffix, { cookie: viewerCookie, status: 404 });
      }
    }
    for (const suffix of ['', '/thumbnail']) {
      const original = await fetch(base + prefix + '/assets/' + originalImage.id + suffix, { headers: { cookie: viewerCookie } });
      assert.equal(original.status, 200, '只读成员仍可查阅原稿素材');
      await original.arrayBuffer();
    }
    const { data: viewerSummary } = await call(prefix + path, { cookie: viewerCookie });
    assert.equal(viewerSummary.result.state, 'published');
    assert.equal(viewerSummary.result.remoteUrl, 'https://example.test/bob');
    assert.equal((await get()).assignmentStatus, 'accepted');
    assert.equal((await get()).status, 'published');
    assert.equal((await get()).assigneeId, bob.user.id);
    assert.ok((await get()).events.some((event) => event.details?.assignmentAction === 'decline' && event.reason === '今天无法完成'));
    await send(assignment, { action: 'assign', version: 9, assigneeId: alice.user.id, reason: '结束后不能改派' }, 409);
    await call(prefix + `/members/${memberA.id}`, { cookie: managerCookie, method: 'DELETE' });
    await readMaterials(aliceCookie, 403);
    await readScreenshot(aliceCookie, screenshot.assetId, 403);
    await readScreenshot(aliceCookie, firstScreenshot.assetId, 403);

    const currentMember = await prisma.membership.findUniqueOrThrow({ where: { userId_workspaceId: { userId: bob.user.id, workspaceId: ws } } });
    await call(prefix + `/members/${currentMember.id}`, { cookie: managerCookie, method: 'PATCH', body: { role: 'viewer' } });
    await readScreenshot(bobCookie, screenshot.assetId, 403);
    await readScreenshot(bobCookie, firstScreenshot.assetId, 403);
    await readScreenshot(managerCookie);
    await call(prefix + `/members/${currentMember.id}`, { cookie: managerCookie, method: 'PATCH', body: { role: 'operator' } });

    const accountB = await newAccount('认领账号');
    const { data: { items: [pool] } } = await send('/tasks', { ...payload, accountIds: [accountB.id], assigneeId: null,
      accountModes: { [accountB.id]: 'manual_handoff' } });
    const { NotificationsService } = await import('../dist/notifications/notifications.service.js');
    const { TaskAssignmentService } = await import('../dist/tasks/application/task-assignment.service.js');
    const notifications = api.get(NotificationsService), enqueue = notifications.enqueueAssignment;
    notifications.enqueueAssignment = async () => { throw new Error('Fixture notification persistence failure'); };
    try {
      await assert.rejects(() => api.get(TaskAssignmentService).change(ws, pool.id, manager.user.id, {
        action: 'assign', assigneeId: bob.user.id, reason: '验证事务回滚', version: 0,
      }), /Fixture notification persistence failure/);
    } finally { notifications.enqueueAssignment = enqueue; }
    const rolledBack = await prisma.publishTask.findUniqueOrThrow({ where: { id: pool.id } });
    assert.equal(rolledBack.assignmentVersion, 0);
    assert.equal(rolledBack.proposedAssigneeId, null);
    assert.equal(await prisma.taskEvent.count({ where: { taskId: pool.id, kind: 'note' } }), 0);
    const race = await Promise.all([aliceCookie, bobCookie].map((actor) => fetch(base + prefix + `/tasks/${pool.id}/assignment`, {
      method: 'POST', headers: { cookie: actor, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'claim', version: 0 }),
    })));
    // Alice 已退出工作室，不能认领；另建成员恢复后再测试两个合法成员的竞态。
    assert.deepEqual(race.map((response) => response.status).sort(), [200, 403]);
    await prisma.membership.create({ data: { workspaceId: ws, userId: alice.user.id, role: 'operator' } });
    const accountC = await newAccount('并发认领账号');
    const { data: { items: [concurrent] } } = await send('/tasks', { ...payload, accountIds: [accountC.id], assigneeId: null,
      accountModes: { [accountC.id]: 'manual_handoff' } });
    const parallel = await Promise.all([aliceCookie, bobCookie].map((actor) => fetch(base + prefix + `/tasks/${concurrent.id}/assignment`, {
      method: 'POST', headers: { cookie: actor, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'claim', version: 0 }),
    })));
    assert.deepEqual(parallel.map((response) => response.status).sort(), [200, 409]);
    assert.equal(await prisma.taskEvent.count({ where: { taskId: concurrent.id, details: { path: ['assignmentAction'], equals: 'claim' } } }), 1);
    assert.ok(!(await call(prefix + '/tasks?assignment=unassigned', { cookie: managerCookie })).data.items.some((item) => item.id === concurrent.id));
  });

  await t.test('自助注册默认开放，关闭不影响已有用户；登录失败冷却、注册限流与会话退出生效', async () => {
    const { AuthLimitsService } = await import('../dist/auth/auth-limits.service.js');
    const { config } = await import('../dist/config.js');
    const limits = api.get(AuthLimitsService), previousClock = limits.now;
    const previousRegistration = config.registrationEnabled;
    let now = Date.now();
    limits.buckets.clear();
    limits.now = () => now;
    try {
      assert.deepEqual((await call('/auth/options')).data, { registrationEnabled: true });
      const { data: user } = await register('auth-security-user');
      assert.equal(user.workspaces.length, 1, '自助注册仍自动创建工作室');
      const credentials = { email: 'auth-security-user@example.test', password: 'fixture-password' };
      const login = (body, status = 200) => call('/auth/login', { method: 'POST', body, status });
      config.registrationEnabled = false;
      assert.deepEqual((await call('/auth/options')).data, { registrationEnabled: false });
      const usersBefore = await prisma.user.count();
      await call('/auth/register', { method: 'POST', status: 403,
        body: { name: 'Blocked', email: 'auth-security-blocked@example.test', password: 'fixture-password' } });
      assert.equal(await prisma.user.count(), usersBefore);
      const existing = await login(credentials);
      assert.equal((await call('/auth/me', { cookie: existing.cookie })).data.user.id, user.user.id);
      await call('/auth/logout', { method: 'POST', cookie: existing.cookie });
      await call('/auth/me', { cookie: existing.cookie, status: 401 });
      config.registrationEnabled = true;
      for (let index = 0; index < 5; index++) await login({ ...credentials, password: 'wrong-password' }, 401);
      const blocked = await fetch(base + '/auth/login', { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(credentials) });
      assert.equal(blocked.status, 429);
      assert.equal(blocked.headers.get('retry-after'), '60');
      assert.equal((await blocked.json()).retryAfterSeconds, 60);
      await login({ email: other.user.email, password: 'fixture-password' });
      now += 60_000;
      await login(credentials);
      for (let index = 0; index < 4; index++) await login({ ...credentials, password: 'wrong-password' }, 401);
      await login(credentials);
      await login({ ...credentials, password: 'wrong-password' }, 401);
      await login(credentials);
      const absent = { email: 'auth-security-absent@example.test', password: 'fixture-password' };
      for (let index = 0; index < 5; index++) await login(absent, 401);
      await login(absent, 429);
      limits.buckets.clear();
      for (let index = 0; index < 20; index++) await call('/auth/register', { method: 'POST', body: {}, status: 400 });
      const limited = await fetch(base + '/auth/register', { method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Limited', email: 'auth-security-limited@example.test', password: 'fixture-password' }) });
      assert.equal(limited.status, 429);
      assert.equal(limited.headers.get('retry-after'), '900');
      await limited.json();
      assert.equal(await prisma.user.count({ where: { email: 'auth-security-limited@example.test' } }), 0);
    } finally {
      limits.now = previousClock;
      limits.buckets.clear();
      config.registrationEnabled = previousRegistration;
    }
  });

  await t.test('WorkerModule 独立启动、有界并发、租约心跳续期与积压监控', async (workerTest) => {
    const { ModulesContainer } = await import('@nestjs/core');
    const { BilibiliAdapter } = await import('@matrixark/adapters');
    const { encryptBilibiliCredentials } = await import('../dist/accounts/publish-account.js');
    const { WorkerModule } = await import('../dist/worker/worker.module.js');
    const { TaskDispatchService } = await import('../dist/tasks/dispatch/task-dispatch.service.js');
    const { WorkerHeartbeatService } = await import('../dist/worker/worker-heartbeat.service.js');
    const { WorkerRunnerService } = await import('../dist/worker/worker-runner.service.js');
    const { isWorkerHealthy } = await import('../dist/worker/worker-health.js');

    const isolatedWorker = await NestFactory.createApplicationContext(WorkerModule, { logger: ['error'], abortOnError: false });
    workerTest.after(() => isolatedWorker.close());
    const modules = isolatedWorker.get(ModulesContainer);
    const loadedControllers = [];
    for (const mod of modules.values()) {
      for (const ctrl of mod.controllers.values()) loadedControllers.push(ctrl.name);
    }
    assert.deepEqual(loadedControllers, []);

    const { data: workerDraft } = await post(own + '/manuscripts', {
      title: 'Worker 有界并发测试稿',
      body: '并发测试正文内容'.repeat(45),
      tags: ['Worker测试'],
    });
    await post(`${own}/manuscripts/${workerDraft.id}/assets`, file(sourcePng));
    const { data: [biliV] } = await post(`${own}/manuscripts/${workerDraft.id}/generate`, { platforms: ['bilibili'] });
    const coverAssetId = (await call(`${own}/manuscripts/${workerDraft.id}`, { cookie })).data.assets[0].id;
    const { data: { variant: approvedBili } } = await call(`${own}/variants/${biliV.id}`, {
      method: 'PATCH',
      cookie,
      body: {
        title: 'Worker 并发测试专栏',
        body: '并发测试正文内容'.repeat(45),
        coverAssetId,
        platformFields: { category: 100, summary: '测试摘要内容'.repeat(45) },
      },
    });
    await post(`${own}/variants/${approvedBili.id}/confirm`, {});

    const officialAccountIds = [];
    for (let i = 1; i <= 3; i++) {
      const accId = randomUUID();
      const ext = `bili-worker-concurrent-${i}`;
      const creds = encryptBilibiliCredentials({ id: accId, workspaceId, externalId: ext }, `worker-token-${i}`);
      await prisma.channelAccount.create({
        data: {
          id: accId,
          workspaceId,
          platform: 'bilibili',
          channelKind: 'official',
          accessMethod: 'oauth',
          displayName: `Worker并发测试号-${i}`,
          externalId: ext,
          authStatus: 'active',
          authCheckedAt: new Date(),
          authExpiresAt: new Date(Date.now() + 3_600_000),
          authScope: ['USER_INFO', 'ATC_BASE', 'ATC_DATA'],
          credentialsUpdatedAt: new Date(),
          ...creds,
        },
      });
      officialAccountIds.push(accId);
    }

    const pastDue = new Date(Date.now() - 5_000).toISOString();
    const { data: scheduledBatch } = await post(own + '/tasks', {
      variantIds: [approvedBili.id],
      accountIds: officialAccountIds,
      scheduledAt: pastDue,
    });
    const scheduledTaskIds = scheduledBatch.items.map((item) => item.id);

    let maxConcurrent = 0;
    const seenRenewedExpiry = new Map();
    const heartbeats = isolatedWorker.get(WorkerHeartbeatService);
    const dispatch = isolatedWorker.get(TaskDispatchService);
    const runner = isolatedWorker.get(WorkerRunnerService);

    workerTest.mock.method(BilibiliAdapter.prototype, 'publish', async (input) => {
      maxConcurrent = Math.max(maxConcurrent, heartbeats.getActiveCount());
      const taskRow = await prisma.publishTask.findUniqueOrThrow({
        where: { idempotencyKey: input.slot.idempotencyKey },
        select: { id: true, leaseExpiresAt: true },
      });
      const initialExpiry = taskRow.leaseExpiresAt.getTime();
      let renewed = false;
      const deadline = Date.now() + 2_000;
      // 等待真实续租落库，避免 CI/本机调度稍慢时固定 180ms 产生偶发失败。
      while (!renewed && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        const refreshedRow = await prisma.publishTask.findUniqueOrThrow({
          where: { id: taskRow.id },
          select: { leaseExpiresAt: true },
        });
        renewed = refreshedRow.leaseExpiresAt.getTime() > initialExpiry;
      }
      seenRenewedExpiry.set(taskRow.id, renewed);
      return {
        status: 'submitted',
        remoteId: String(9000 + seenRenewedExpiry.size),
        message: 'Worker 并发测试受理',
      };
    });

    const count = await dispatch.dispatchDue({
      concurrency: 2,
      leaseRenewIntervalMs: 50,
      leaseExtendMs: 240_000,
      onActiveChange: heartbeats.trackActive,
    });
    assert.equal(count, 3);
    assert.equal(maxConcurrent, 2);
    assert.equal(heartbeats.getActiveCount(), 0);
    assert.equal(seenRenewedExpiry.size, 3);
    for (const tid of scheduledTaskIds) {
      assert.equal(seenRenewedExpiry.get(tid), true);
      assert.equal((await call(`${own}/tasks/${tid}`, { cookie })).data.status, 'submitted');
    }

    // 自动任务只在有空闲执行位时领取：并发 1 时同一轮只领 1 个，另一个保持待发，
    // 避免领取后排队等执行导致租约在提交前过期、任务被记成需人工核实。
    const pacingAccountIds = [];
    for (let i = 4; i <= 5; i++) {
      const accId = randomUUID();
      const ext = `bili-worker-pacing-${i}`;
      const creds = encryptBilibiliCredentials({ id: accId, workspaceId, externalId: ext }, `worker-token-${i}`);
      await prisma.channelAccount.create({
        data: {
          id: accId, workspaceId, platform: 'bilibili', channelKind: 'official', accessMethod: 'oauth',
          displayName: `Worker并发测试号-${i}`, externalId: ext, authStatus: 'active', authCheckedAt: new Date(),
          authExpiresAt: new Date(Date.now() + 3_600_000), authScope: ['USER_INFO', 'ATC_BASE', 'ATC_DATA'],
          credentialsUpdatedAt: new Date(), ...creds,
        },
      });
      pacingAccountIds.push(accId);
    }
    const { data: pacingBatch } = await post(own + '/tasks', {
      variantIds: [approvedBili.id], accountIds: pacingAccountIds, scheduledAt: pastDue,
    });
    const pacingTaskIds = pacingBatch.items.map((item) => item.id);
    const pacingOrder = [...pacingTaskIds].sort();
    await prisma.publishTask.updateMany({
      where: { status: 'scheduled', scheduledAt: { lte: new Date() }, id: { notIn: pacingTaskIds } },
      data: { scheduledAt: new Date(Date.now() + 3_600_000) },
    });
    let dispatchingDuringFirstPublish;
    workerTest.mock.method(BilibiliAdapter.prototype, 'publish', async (input) => {
      if (dispatchingDuringFirstPublish === undefined) {
        dispatchingDuringFirstPublish = await prisma.publishTask.findMany({
          where: { id: { in: pacingTaskIds }, status: 'dispatching' }, select: { id: true },
        });
      }
      return { status: 'submitted', remoteId: String(9500 + pacingTaskIds.length), message: '执行位限流' };
    });
    const pacingOptions = { concurrency: 1, leaseRenewIntervalMs: 50, onActiveChange: heartbeats.trackActive };
    await dispatch.dispatchDue(pacingOptions);
    // 并发 1 时第二个任务要在第一个提交完成后才领取；先领取再排队会让租约提前开始计时。
    assert.deepEqual(dispatchingDuringFirstPublish.map(({ id }) => id), [pacingOrder[0]]);
    assert.deepEqual((await prisma.publishTask.findMany({
      where: { id: { in: pacingTaskIds } }, select: { status: true },
    })).map(({ status }) => status), ['submitted', 'submitted']);

    // 积压监控与 /api/health/worker 检查
    const backlogAccount = await prisma.channelAccount.create({
      data: {
        workspaceId,
        platform: 'xiaohongshu',
        channelKind: 'manual',
        accessMethod: 'qr_login',
        displayName: '积压监控测试号',
        externalId: `xhs-monitor-${randomUUID()}`,
        authStatus: 'active',
        authCheckedAt: new Date(),
      },
    });
    await prisma.publishTask.create({
      data: {
        workspaceId,
        accountId: backlogAccount.id,
        variantId: variant.id,
        variantContentHash: variant.contentHash,
        scheduledAt: new Date(Date.now() - 700_000),
        createdById: owner.user.id,
        idempotencyKey: randomUUID(),
      },
    });
    heartbeats.recordLoopResult('dispatch', {
      startedAt: new Date(Date.now() - 25),
      completedAt: new Date(),
      ok: true,
    });
    heartbeats.recordLoopResult('topics', {
      startedAt: new Date(Date.now() - 20), completedAt: new Date(), ok: false,
      error: 'Cookie=monitor-secret-token; stack=internal-sensitive-stack',
    });
    for (const status of ['failed', 'unknown']) {
      const monitorAccount = await prisma.channelAccount.create({ data: {
        workspaceId, platform: 'xiaohongshu', channelKind: 'manual', displayName: `监控${status}账号`,
      } });
      const monitorTask = await prisma.publishTask.create({ data: {
        workspaceId, accountId: monitorAccount.id, variantId: variant.id, variantContentHash: variant.contentHash,
        scheduledAt: new Date(), createdById: owner.user.id, idempotencyKey: randomUUID(), status,
        lastError: 'Cookie=monitor-secret-token',
      } });
      await prisma.taskEvent.create({ data: {
        workspaceId, taskId: monitorTask.id, kind: 'result', fromStatus: 'dispatching', toStatus: status,
        reason: 'Token=monitor-secret-token; internal-sensitive-stack',
      } });
    }
    await heartbeats.beat('running');
    assert.equal(await isWorkerHealthy(prisma, heartbeats.workerId), true);
    const identityFile = join(process.env.STORAGE_LOCAL_DIR, 'worker-healthcheck-fixture.id');
    await writeFile(identityFile, heartbeats.workerId);
    workerTest.after(() => unlink(identityFile));
    const probe = () => spawnSync(process.execPath, ['apps/api/dist/worker/worker-health.js'], {
      env: { ...process.env, WORKER_HEALTH_FILE: identityFile }, encoding: 'utf8', timeout: 10_000, windowsHide: true,
    });
    assert.equal(probe().status, 0, '容器健康命令必须能通过身份文件读取当前节点心跳');
    assert.equal(await isWorkerHealthy(prisma, 'missing-' + randomUUID()), false,
      '其他在线 Worker 不能使不存在的当前节点变为健康');
    await heartbeats.beat('draining');
    assert.equal(await isWorkerHealthy(prisma, heartbeats.workerId), false);
    await heartbeats.beat('running');
    await prisma.workerHeartbeat.update({ where: { workerId: heartbeats.workerId }, data: { expiresAt: new Date(0) } });
    assert.equal(await isWorkerHealthy(prisma, heartbeats.workerId), false, '过期心跳不能通过容器健康检查');
    const expiredProbe = probe();
    assert.equal(expiredProbe.status, 1);
    assert.match(expiredProbe.stderr, /Worker 心跳不可用/);
    await heartbeats.beat('running');
    const healthRoot = await call('/health');
    assert.deepEqual(healthRoot.data, { ok: true });
    await call('/health/worker', { status: 404 });
    await call(own + '/worker-health', { status: 401 });
    await call(foreign + '/worker-health', { cookie, status: 403 });

    // 校验角色访问控制：仅负责人(owner)与运营(operator)可查看，编辑/审核/只读均 403
    const { data: monitorViewer, cookie: monViewerCookie } = await register('monitor-viewer');
    const monMembership = await prisma.membership.create({
      data: { workspaceId, userId: monitorViewer.user.id, role: 'operator' },
    });
    workerTest.after(() => prisma.membership.delete({ where: { id: monMembership.id } }));
    await call(own + '/worker-health', { cookie: monViewerCookie, status: 200 });
    for (const deniedRole of ['editor', 'reviewer', 'viewer']) {
      await prisma.membership.update({ where: { id: monMembership.id }, data: { role: deniedRole } });
      await call(own + '/worker-health', { cookie: monViewerCookie, status: 403 });
    }

    const { data: workerHealth } = await call(own + '/worker-health', { cookie });
    assert.equal(workerHealth.workers.activeCount >= 1, true);
    const [selfWorker] = workerHealth.workers.items;
    assert.ok(selfWorker);
    assert.equal(selfWorker.status, 'running');
    assert.equal(selfWorker.stale, false);
    assert.ok(selfWorker.loopStates.dispatch);
    // 工作室视图不返回主机名 / PID / 错误原文，节点标识是脱敏哈希
    assert.match(selfWorker.workerId, /^worker-[0-9a-f]{8}$/u);
    assert.equal(selfWorker.hostname, undefined);
    assert.equal(selfWorker.pid, undefined);
    assert.equal(selfWorker.lastError, null);
    assert.ok(Object.values(selfWorker.loopStates).every((loop) => !('lastError' in loop)));
    assert.ok(!JSON.stringify(workerHealth).includes(heartbeats.workerId));
    assert.ok(workerHealth.backlog.dueScheduledTasks >= 1);
    assert.ok(workerHealth.backlog.oldestDueScheduledAgeSeconds >= 390);
    assert.ok(workerHealth.backlog.failedTasks >= 1);
    assert.ok(workerHealth.backlog.unknownTasks >= 1);
    assert.ok(workerHealth.backlog.longBacklogTasks >= 1);
    assert.ok(Date.parse(selfWorker.startedAt) <= Date.parse(workerHealth.checkedAt));
    assert.equal(selfWorker.loopStates.topics.consecutiveFailures, 1);
    assert.ok(workerHealth.recentTasks.some(task => task.status === 'unknown' && task.needsVerification));
    assert.ok(workerHealth.recentEvents.some(event => event.toStatus === 'unknown'));
    assert.ok(!JSON.stringify(workerHealth).includes('monitor-secret-token'));
    assert.ok(!JSON.stringify(workerHealth).includes('internal-sensitive-stack'));
    // 积压数据按工作室严格隔离：外部工作室只能看到自己的 0 积压
    const { data: foreignHealth } = await call(foreign + '/worker-health', { cookie: otherCookie });
    assert.equal(foreignHealth.backlog.dueScheduledTasks, 0);
    assert.equal(foreignHealth.backlog.failedTasks, 0);
    assert.equal(foreignHealth.backlog.unknownTasks, 0);
    assert.ok(foreignHealth.recentTasks.every(task => !workerHealth.recentTasks.some(ownTask => ownTask.id === task.id)));
    assert.ok(foreignHealth.recentEvents.every(event => !workerHealth.recentEvents.some(ownEvent => ownEvent.id === event.id)));

    const runnerSnapshot = await runner.checkBacklog();
    assert.ok(runnerSnapshot.warnings.some((w) => w.includes('尚未领取的任务')));

    await heartbeats.beat('stopped', 0);
    assert.equal(await isWorkerHealthy(prisma, heartbeats.workerId), false);
    const { data: afterStop } = await call(own + '/worker-health', { cookie });
    assert.equal(afterStop.workers.items[0].status, 'stopped');
  });
});
