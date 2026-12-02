import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { runInNewContext } from 'node:vm';

process.env.DATABASE_URL = 'postgresql://fixture@127.0.0.1/matrixark_browser_test';
const { publishBilibiliDraft } = await import('../dist/accounts/bilibili-browser-prefill.js');
const { NotificationsService } = await import('../dist/notifications/notifications.service.js');
const { TaskPlatformService } = await import('../dist/tasks/infrastructure/task-platform.service.js');

const article = { taskId: 'task', kind: 'article', title: '标题', body: '正文', tags: [], imagePaths: [] };
function page(t, { payload = { code: 0, data: { id: 123 } }, before = '', after = '', missing = '', clickError = false,
  kind = 'article', upload = '上传完成', modern = false, imageFailure = false, imageFailures = {},
  imageMessage = '', imagePending = false, afterImageFailure } = {}) {
  const events = new EventEmitter();
  let clicked = 0, clock = 0, title = '', coverReady = false, doc = { type: 'doc', content: [] };
  const files = [], buttons = [], uploads = new Map();
  const editor = { commands: { setContent(value) { doc = value; return true; }, focus() { return true; } }, getJSON: () => doc,
    state: { doc: { descendants(visit) {
      doc.content.forEach((node, position) => visit({ ...node, type: { name: node.type }, nodeSize: 1 }, position));
    } }, tr: { delete: position => ({ position }) } },
    view: { dispatch: ({ position }) => doc.content.splice(position, 1) },
  };
  t.mock.method(Date, 'now', () => clock);
  return Object.assign(events, {
    goto: async () => {}, frames: () => [],
    waitForTimeout: async (ms) => { clock += ms; },
    clicks: () => clicked,
    files, buttons, document: () => doc, clearCover: () => { coverReady = false; },
    waitForEvent: async () => ({ setFiles: async paths => {
      files.push(...paths);
      const path = paths[0], attempt = (uploads.get(path) ?? 0) + 1;
      uploads.set(path, attempt);
      const failed = imageFailure || attempt <= (imageFailures[path] ?? 0);
      doc.content.push({ type: 'enhancedImage', attrs: { status: failed ? 2 : imagePending ? 0 : 1, message: imageMessage,
        src: `https://i0.hdslb.com/bfs/new_dyn/image-${files.length}.png` } });
      if (failed) afterImageFailure?.(doc);
    } }),
    locator(selector) {
      const target = {
        first: () => target,
        waitFor: async () => { if (selector === missing || (modern && ['.submit-container .submit-add', 'span.submit-add'].includes(selector))) throw new Error('missing'); },
        fill: async value => { if (selector === missing) throw new Error('missing'); if (selector.includes('title')) title = value; },
        inputValue: async () => title,
        evaluate: async (expression, argument) => {
          assert.equal(typeof expression, 'function', 'Locator.evaluate 必须接收可被 Playwright 执行的函数回调');
          return runInNewContext(`(${expression})`)({ editor }, argument);
        },
        press: async () => {}, setInputFiles: async () => {},
        getAttribute: async name => name === 'src' && selector === '.selected-cover img' && coverReady
          ? 'https://i0.hdslb.com/bfs/new_dyn/cover.png' : null,
        innerText: async () => selector === 'body' ? clicked ? after : before : upload,
        click: async () => {
          buttons.push(selector);
          if (!['.submit-container .submit-add', 'span.submit-add', 'button:text-is("发布")'].includes(selector)) {
            if (selector === 'button:text-is("确定")') coverReady = true;
            return;
          }
          clicked++;
          if (payload) events.emit('response', {
            url: () => 'https://api.bilibili.com' + (kind === 'video' ? '/x/vu/web/add/v3'
              : modern ? '/x/dynamic/feed/create/opus' : '/x/article/creative/article/submit'),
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

test('新版带图专栏保留段落和图片顺序，精确点击发布并识别 opus 回执', async t => {
  const fake = page(t, { modern: true, payload: { code: 0, data: { dyn_id_str: '1270000000000000001' } } });
  const result = await publishBilibiliDraft(fake, { ...article, body: '第一段\r\n\r\n第二段', imagePaths: ['one.png', 'two.png'], coverImageIndex: 1 });
  assert.equal(result.status, 'submitted');
  assert.equal(result.remoteId, 'opus:1270000000000000001');
  assert.equal(result.remoteUrl, 'https://www.bilibili.com/opus/1270000000000000001');
  assert.deepEqual(fake.files, ['one.png', 'two.png']);
  assert.deepEqual(Array.from(fake.document().content.slice(0, 3), node => node.content?.[0]?.text ?? ''), ['第一段', '', '第二段']);
  assert.equal(fake.clicks(), 1);
  assert.equal(fake.buttons.at(-1), 'button:text-is("发布")');
  assert.ok(fake.buttons.includes('.select-img--item:nth-child(2)'));
});

test('正文图片短暂失败只重传失败图片，保留正文与前图且只提交一次', async t => {
  const fake = page(t, { imageFailures: { 'two.webp': 1 }, imageMessage: '网络连接失败，请稍后重试' });
  const result = await publishBilibiliDraft(fake, { ...article, body: '第一段\n\n第二段', imagePaths: ['one.png', 'two.webp'] });
  assert.equal(result.status, 'submitted');
  assert.deepEqual(fake.files, ['one.png', 'two.webp', 'two.webp']);
  const doc = fake.document();
  assert.deepEqual(Array.from(doc.content.slice(0, 3), node => node.content?.[0]?.text ?? ''), ['第一段', '', '第二段']);
  assert.deepEqual(Array.from(doc.content.filter(n => n.type === 'enhancedImage'), n => n.attrs.src), [
    'https://i0.hdslb.com/bfs/new_dyn/image-1.png', 'https://i0.hdslb.com/bfs/new_dyn/image-3.png',
  ]);
  assert.equal(fake.clicks(), 1);
});

test('持续失败最多上传三次并保留平台原因，安全验证和无效图片不重试', async t => {
  for (const [message, expectedUploads] of [
    ['网络请求失败，请稍后重试', 3], ['请完成安全验证', 1], ['不支持的图片格式', 1], ['图片超出大小限制', 1],
  ]) {
    const fake = page(t, { imageFailure: true, imageMessage: message });
    const result = await publishBilibiliDraft(fake, { ...article, imagePaths: ['one.webp'] });
    assert.equal(result.status, 'failed');
    assert.ok(result.message.includes(message));
    assert.equal(fake.files.length, expectedUploads);
    assert.equal(fake.document().content.filter(n => n.type === 'enhancedImage').length, 1);
    assert.equal(fake.clicks(), 0);
  }
});

test('上传一直未确认或出现多余图片时不重传，不删除意外内容或提交', async t => {
  const pending = page(t, { imagePending: true });
  const timeout = await publishBilibiliDraft(pending, { ...article, imagePaths: ['one.webp'] });
  assert.match(timeout.message, /上传未完成/);
  assert.equal(pending.files.length, 1);
  assert.equal(pending.clicks(), 0);
  const changed = page(t, { imageFailure: true, afterImageFailure: doc => {
    doc.content.push({ type: 'enhancedImage', attrs: { status: 1, src: 'https://i0.hdslb.com/bfs/new_dyn/manual.png' } });
  } });
  assert.equal((await publishBilibiliDraft(changed, { ...article, imagePaths: ['one.webp'] })).status, 'failed');
  assert.equal(changed.files.length, 1);
  assert.equal(changed.document().content.filter(n => n.type === 'enhancedImage').length, 2);
  assert.equal(changed.clicks(), 0);
});

test('点击前文字或图片顺序被修改时拒绝提交', async t => {
  for (const mutate of [
    doc => { doc.content[0].content[0].text = '被修改'; },
    doc => { const images = doc.content.filter(node => node.type === 'enhancedImage'); [images[0].attrs.src, images[1].attrs.src] = [images[1].attrs.src, images[0].attrs.src]; },
  ]) {
    const fake = page(t);
    const result = await publishBilibiliDraft(fake, { ...article, imagePaths: ['one.png', 'two.png'] }, {
      beforeSubmit: async () => { mutate(fake.document()); return true; },
    });
    assert.equal(result.status, 'failed');
    assert.match(result.message, /点击前/);
    assert.equal(fake.clicks(), 0);
  }
});

test('新版回执的大整数不能从不安全的 JSON number 猜作品号', async t => {
  const fake = page(t, { modern: true, payload: { code: 0, data: { dyn_id: 1270000000000000001 } } });
  const result = await publishBilibiliDraft(fake, article);
  assert.equal(result.status, 'submitted');
  assert.equal(result.remoteId, undefined);
});

test('点击前封面被清除时拒绝提交', async t => {
  const fake = page(t);
  const result = await publishBilibiliDraft(fake, { ...article, imagePaths: ['one.png'], coverImageIndex: 0 }, {
    beforeSubmit: async () => { fake.clearCover(); return true; },
  });
  assert.equal(result.status, 'failed'); assert.equal(fake.clicks(), 0);
});

test('已审稿件图片和封面位置传给浏览器，不默认把首图当封面', async () => {
  const { browserDraft } = await import('../dist/tasks/application/browser-draft.js');
  const db = { variant: { findUniqueOrThrow: async query => {
    assert.equal(query.select.assets.select.isCover, true);
    assert.equal(query.select.assets.orderBy.position, 'asc');
    return { ...article, platformFields: {}, videoAsset: null, assets: [
      { isCover: false, asset: { storageKey: 'one' } }, { isCover: true, asset: { storageKey: 'two' } },
    ] };
  } } };
  const draft = await browserDraft(db, { imagePath: async (_ws, key) => `/images/${key}` }, 'workspace', 'variant', 'task');
  assert.equal(draft.coverImageIndex, 1);
  assert.deepEqual(draft.imagePaths, ['/images/one', '/images/two']);
});

test('租约失效、未填完整或提交前验证码均不点击', async t => {
  const fake = page(t);
  assert.equal((await publishBilibiliDraft(fake, article, { beforeSubmit: async () => false })).status, 'failed');
  assert.equal(fake.clicks(), 0);
  assert.equal((await publishBilibiliDraft(fake, { ...article, title: '长'.repeat(41) })).status, 'failed');
  assert.equal(fake.clicks(), 0, 'never silently truncate approved text');
  const brokenImage = page(t, { imageFailure: true });
  const incomplete = await publishBilibiliDraft(brokenImage, { ...article, imagePaths: ['fixture.png'] });
  assert.equal(incomplete.status, 'failed');
  assert.match(incomplete.message, /未填完整/);
  assert.equal(brokenImage.clicks(), 0);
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
    { id: 'one', workspaceId: 'ws-a', accountId: 'a', selectedMode: 'browser_auto', scheduledAt: new Date(0) },
    { id: 'two', workspaceId: 'ws-b', accountId: 'b', selectedMode: 'browser_auto', scheduledAt: new Date(0) },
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
