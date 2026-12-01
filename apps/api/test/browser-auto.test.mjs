import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';

process.env.DATABASE_URL = 'postgresql://fixture@127.0.0.1/matrixark_browser_test';
const { publishBilibiliDraft } = await import('../dist/accounts/bilibili-browser-prefill.js');
const { NotificationsService } = await import('../dist/notifications/notifications.service.js');
const { TaskPlatformService } = await import('../dist/tasks/infrastructure/task-platform.service.js');

const article = { taskId: 'task', kind: 'article', title: '标题', body: '正文', tags: [], imagePaths: [] };
function page(t, { payload = { code: 0, data: { id: 123 } }, before = '', after = '', missing = '', clickError = false, kind = 'article', upload = '上传完成' } = {}) {
  const events = new EventEmitter();
  let clicked = 0, clock = 0;
  t.mock.method(Date, 'now', () => clock);
  return Object.assign(events, {
    goto: async () => {}, frames: () => [],
    waitForTimeout: async (ms) => { clock += ms; },
    clicks: () => clicked,
    locator(selector) {
      const target = {
        first: () => target,
        waitFor: async () => { if (selector === missing) throw new Error('missing'); },
        fill: async () => { if (selector === missing) throw new Error('missing'); },
        press: async () => {}, setInputFiles: async () => {},
        getAttribute: async () => null,
        innerText: async () => selector === 'body' ? clicked ? after : before : upload,
        click: async () => {
          clicked++;
          if (payload) events.emit('response', {
            url: () => 'https://api.bilibili.com' + (kind === 'video' ? '/x/vu/web/add/v3' : '/x/article/creative/article/submit'),
            request: () => ({ method: () => 'POST' }), json: async () => payload,
          });
          if (clickError) throw new Error('click timeout');
        },
      };
      return target;
    },
  });
}

test('模拟专栏投稿只点击一次，保留平台受理状态和作品链接', async t => {
  const fake = page(t);
  const result = await publishBilibiliDraft(fake, article, { beforeSubmit: async () => true });
  assert.equal(result.status, 'submitted');
  assert.equal(result.remoteUrl, 'https://www.bilibili.com/read/cv123');
  assert.equal(fake.clicks(), 1);
  assert.equal(fake.listenerCount('response'), 0);
});

test('租约失效、未填完整或提交前验证码均不点击', async t => {
  const fake = page(t);
  assert.equal((await publishBilibiliDraft(fake, article, { beforeSubmit: async () => false })).status, 'failed');
  assert.equal(fake.clicks(), 0);
  assert.equal((await publishBilibiliDraft(fake, { ...article, title: '长'.repeat(41) })).status, 'failed');
  assert.equal(fake.clicks(), 0, 'never silently truncate approved text');
  const incomplete = await publishBilibiliDraft(fake, { ...article, imagePaths: ['fixture.png'] });
  assert.equal(incomplete.status, 'failed');
  assert.match(incomplete.message, /未填完整/);
  assert.equal(fake.clicks(), 0);
  const verified = page(t, { before: '安全验证' });
  assert.equal((await publishBilibiliDraft(verified, article)).status, 'failed');
  assert.equal(verified.clicks(), 0);
});

for (const [label, options] of [
  ['平台拒绝', { payload: { code: -400, message: '拒绝' } }],
  ['点击后验证码', { payload: null, after: '安全验证' }],
  ['确认超时', { payload: null }],
  ['点击超时', { clickError: true }],
]) test(`${label}保留待核实，绝不自行重试`, async t => {
  const fake = page(t, options);
  assert.equal((await publishBilibiliDraft(fake, article)).status, 'unknown');
  assert.equal(fake.clicks(), 1);
  assert.equal(fake.listenerCount('response'), 0);
});

test('模拟视频上传完成才投稿，失败不点击，成功保存 BV 链接', async t => {
  const video = { ...article, kind: 'video', videoPath: 'fixture.mp4', tags: ['技术'] };
  const rejected = page(t, { kind: 'video', upload: '上传失败' });
  assert.equal((await publishBilibiliDraft(rejected, video)).status, 'failed');
  assert.equal(rejected.clicks(), 0);
  const fake = page(t, { kind: 'video', payload: { code: 0, data: { bvid: 'BV1xx411c7mD' } } });
  const receipt = await publishBilibiliDraft(fake, video);
  assert.equal(receipt.status, 'submitted');
  assert.equal(receipt.remoteUrl, 'https://www.bilibili.com/video/BV1xx411c7mD');
});

test('飞书结果提醒按本次回执时间防重，未知结果明确提醒核实', async () => {
  const rows = [];
  const tx = { notificationDelivery: { createMany: async input => rows.push(...input.data) } };
  const notifications = new NotificationsService({});
  const at = new Date('2026-12-01T01:00:00Z');
  for (const state of ['submitted', 'failed', 'unknown']) await notifications.enqueuePublishResult(tx, 'ws', 'task', at, state);
  assert.deepEqual(rows.map(row => row.kind), ['publish_succeeded', 'publish_failed', 'publish_unknown']);
  const task = { status: 'unknown', result: { recordedAt: at } };
  assert.equal(notifications.isStillWaiting(rows[2], task), true);
  assert.equal(notifications.isStillWaiting(rows[2], { ...task, result: { recordedAt: new Date(at.getTime() + 1) } }), false);
  await notifications.enqueuePublishResult(tx, 'ws', 'task', new Date(at.getTime() + 1000), 'failed');
  assert.notEqual(rows[1].dedupeKey, rows[3].dedupeKey);
});

test('打开后的 UID 检查失败会释放自己的窗口，不关闭人工已打开的窗口', async () => {
  let closes = 0, opened = false;
  const profiles = {
    requireVerified: async () => ({ id: 'session', opened }),
    open: async () => {}, check: async () => ({ status: 'expired' }),
    close: async () => { closes++; }, publishDraft: async () => assert.fail('must not submit'),
  };
  const db = { variant: { findUniqueOrThrow: async () => ({ ...article, assets: [], videoAsset: null }) } };
  const service = new TaskPlatformService(db, {}, [], profiles, {});
  const claim = { task: {}, variant: {}, account: { id: 'account', workspaceId: 'ws', platform: 'bilibili',
    channelKind: 'manual', externalId: 'bili-web-uid:123' } };
  assert.equal((await service.publishViaBrowser(claim, async () => true)).status, 'failed');
  assert.equal(closes, 1);
  opened = true;
  assert.equal((await service.publishViaBrowser(claim, async () => true)).status, 'failed');
  assert.equal(closes, 1);
});

test('多账号浏览器串行领取，其他自动通道继续执行', async () => {
  const { TaskDispatchService } = await import('../dist/tasks/dispatch/task-dispatch.service.js');
  const tasks = [
    { id: 'one', accountId: 'a', selectedMode: 'browser_auto', scheduledAt: new Date(0) },
    { id: 'two', accountId: 'b', selectedMode: 'browser_auto', scheduledAt: new Date(0) },
    { id: 'three', accountId: 'c', selectedMode: 'sandbox', scheduledAt: new Date(0) },
  ];
  const done = new Set(), executed = [];
  let active = 0, max = 0;
  const service = new TaskDispatchService({
    $queryRaw: async () => [{ now: new Date() }], publishTask: { findMany: async () => tasks.filter(task => !done.has(task.id)) },
  }, { claim: async task => ({ task }) }, { submitClaim: async ({ task }) => {
    if (task.selectedMode === 'browser_auto') { active++; max = Math.max(max, active); }
    await new Promise(resolve => setImmediate(resolve));
    done.add(task.id); executed.push(task.id);
    if (task.selectedMode === 'browser_auto') active--;
  } }, { recoverExpiredClaims: async () => {} }, { dispatchScope: () => ({}) });
  assert.equal(await service.dispatchDue({ concurrency: 3 }), 2);
  assert.deepEqual(executed.sort(), ['one', 'three']);
  assert.equal(await service.dispatchDue({ concurrency: 3 }), 1);
  assert.equal(done.size, 3); assert.equal(max, 1);
});

test('AI 策略稿在浏览器执行入口被拦截，不接触 Profile', async () => {
  const service = new TaskPlatformService({}, {}, [], { requireVerified: () => assert.fail('must not open') }, {});
  const receipt = await service.publishViaBrowser({ task: {}, variant: { approval: { source: 'policy' } }, account: {} }, async () => true);
  assert.equal(receipt.status, 'failed');
  assert.match(receipt.message, /人工/);
});
