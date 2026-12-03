import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { runInNewContext } from 'node:vm';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.DATABASE_URL = 'postgresql://fixture@127.0.0.1/matrixark_browser_test';
const { prefillBilibiliDraft, publishBilibiliDraft } = await import('../dist/accounts/bilibili-browser-prefill.js');
const { NotificationsService } = await import('../dist/notifications/notifications.service.js');
const { TaskPlatformService } = await import('../dist/tasks/infrastructure/task-platform.service.js');
const { LocalBrowserProfiles } = await import('../dist/accounts/local-browser-profiles.js');

const article = { taskId: 'task', kind: 'article', title: '标题', body: '正文', tags: [], imagePaths: [] };
function page(t, { payload = { code: 0, data: { id: 123 } }, before = '', after = '', missing = '', clickError = false,
  kind = 'article', upload = '上传完成', modern = false, imageFailure = false, imageFailures = {},
  imageMessage = '', imagePending = false, afterImageFailure, transformContent, imageMenu = false, coordinateClickError = false, bodyReadyAfter = 0,
  draftSavePayload = { code: 0, data: { article_id: '123456' } }, responseHeaders = {}, verificationDelay = 0 } = {}) {
  const events = new EventEmitter();
  let clicked = 0, clock = 0, title = '', coverReady = false, coverReadyAfter = 0, imageChosen = false, doc = { type: 'doc', content: [] };
  const files = [], buttons = [], visited = [], submitClicks = [], uploads = new Map();
  const editor = { commands: { setContent(value) { doc = value; transformContent?.(doc); return true; }, focus() { return true; } }, getJSON: () => doc,
    state: { doc: { descendants(visit) {
      doc.content.forEach((node, position) => visit({ ...node, type: { name: node.type }, nodeSize: 1 }, position));
    } }, tr: { delete: position => ({ position }) } },
    view: { dispatch: ({ position }) => doc.content.splice(position, 1) },
  };
  t.mock.method(Date, 'now', () => clock);
  return Object.assign(events, {
    goto: async url => { visited.push(url); }, frames: () => [], visited,
    waitForTimeout: async (ms) => { clock += ms; },
    clicks: () => clicked,
    files, buttons, submitClicks, document: () => doc, clearCover: () => { coverReady = false; },
    setCoverDelay: ms => { coverReadyAfter = ms; },
    waitForEvent: async () => ({ setFiles: async paths => {
      if (imageMenu) assert.equal(imageChosen, true, '带下拉菜单的图片工具必须点击上传图标才会打开文件框');
      imageChosen = false;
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
        waitFor: async () => { if (selector === missing || (!imageMenu && selector.startsWith('eva3-toolbar-image eva3-icon'))
          || (selector.includes('contenteditable') && clock < bodyReadyAfter)
          || (modern && ['.submit-container .submit-add', 'span.submit-add'].includes(selector))) throw new Error('missing'); },
        fill: async value => { if (selector === missing) throw new Error('missing'); if (selector.includes('title')) title = value; },
        inputValue: async () => title,
        evaluate: async (expression, argument) => {
          assert.equal(typeof expression, 'function', 'Locator.evaluate 必须接收可被 Playwright 执行的函数回调');
          return runInNewContext(`(${expression})`)({ editor, click: () => target.click({ fromDOM: true }) }, argument);
        },
        press: async () => {}, setInputFiles: async () => {},
        getAttribute: async name => name === 'src' && selector === '.selected-cover img' && coverReady && clock >= coverReadyAfter
          ? '//i0.hdslb.com/bfs/archive/cover.png@600w_338h_1c' : null,
        innerText: async () => selector === 'body' ? clicked ? clock >= verificationDelay ? after : '' : before : upload,
        click: async ({ fromDOM = false, ...options } = {}) => {
          const submitting = ['.submit-container .submit-add', 'span.submit-add', 'button:text-is("发布")'].includes(selector);
          if (submitting) submitClicks.push({ fromDOM, ...options });
          if (coordinateClickError && !fromDOM && !submitting) throw new Error('iframe editor coordinate click missed');
          buttons.push(selector);
          if (selector === 'button:text-is("保存为草稿")' && draftSavePayload) events.emit('response', {
            url: () => 'https://api.bilibili.com/x/dynamic/feed/article/draft/add',
            request: () => ({ method: () => 'POST' }), json: async () => draftSavePayload,
          });
          if (selector === 'eva3-toolbar-image eva3-icon[name="fwb/tupian/1"]') imageChosen = true;
          if (!['.submit-container .submit-add', 'span.submit-add', 'button:text-is("发布")'].includes(selector)) {
            if (selector === 'button:text-is("确定")') coverReady = true;
            return;
          }
          clicked++;
          if (payload) events.emit('response', {
            url: () => 'https://api.bilibili.com' + (kind === 'video' ? '/x/vu/web/add/v3'
              : modern ? '/x/dynamic/feed/create/opus' : '/x/article/creative/article/submit'),
            request: () => ({ method: () => 'POST' }), json: async () => payload, headers: () => responseHeaders,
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
  assert.deepEqual(fake.submitClicks, [{ fromDOM: false, timeout: 5000, delay: 80 }]);
  assert.equal(fake.listenerCount('response'), 0);
});

test('首次预填保存并绑定草稿，再打开同一草稿不重新写正文或上传图片', async t => {
  const fake = page(t, { imageMenu: true });
  const draft = { ...article, imagePaths: ['one.png'], coverImageIndex: 0 };
  let preparing = 0, saved;
  const initial = await prefillBilibiliDraft(fake, draft, { onPreparing: async () => { preparing++; },
    onDraftSaved: async (id, snapshot) => { saved = { id, snapshot }; } });
  assert.equal(preparing, 1);
  assert.equal(saved.id, '123456');
  assert.ok(saved.snapshot);
  assert.equal(initial.targetUrl, 'https://member.bilibili.com/platform/upload/text/new-edit?aid=123456');
  const buttonsBefore = fake.buttons.length;
  assert.deepEqual((await prefillBilibiliDraft(fake, draft, { draftId: saved.id, snapshot: saved.snapshot })).manualSteps, []);
  assert.deepEqual(fake.files, ['one.png']);
  assert.equal(fake.buttons.length, buttonsBefore, '复用不重复保存、选封面或上传');
  assert.equal(fake.visited.at(-1), initial.targetUrl);
  fake.document().content[0].content[0].text = '人工已修改';
  const changed = await prefillBilibiliDraft(fake, draft, { draftId: saved.id, snapshot: saved.snapshot });
  assert.match(changed.manualSteps.join(), /正文.*不一致/);
  assert.equal(fake.document().content[0].content[0].text, '人工已修改', '保留人工内容');
  assert.equal(fake.clicks(), 0);
  assert.equal(fake.listenerCount('response'), 0);
});

test('复用原草稿时等待封面异步渲染，不再误报封面未准备完成', async t => {
  const fake = page(t, { imageMenu: true });
  const draft = { ...article, imagePaths: ['one.png'], coverImageIndex: 0 };
  let saved;
  await prefillBilibiliDraft(fake, draft, { onDraftSaved: async (id, snapshot) => { saved = { id, snapshot }; } });
  // 封面在正文编辑器之后才异步渲染并赋值 src：复用原草稿时应轮询等待，而不是一次性 800ms 探测后放弃。
  fake.setCoverDelay(3_000);
  const reuse = await prefillBilibiliDraft(fake, draft, { draftId: saved.id, snapshot: saved.snapshot });
  assert.deepEqual(reuse.manualSteps, []);
});

test('保存草稿未确认或编号精度不安全时停止，不能继续点发布', async t => {
  for (const draftSavePayload of [null, { code: -352 }, { code: 0, data: { article_id: 1234567890123456789 } }]) {
    const fake = page(t, { draftSavePayload });
    let saved = 0;
    const result = await publishBilibiliDraft(fake, article, { onDraftSaved: async () => { saved++; } });
    assert.equal(saved, 0);
    assert.equal(result.manualRequired, true);
    assert.match(result.message, /保存结果未确认/);
    assert.equal(fake.clicks(), 0);
    assert.equal(fake.listenerCount('response'), 0);
  }
});

test('风控 -352 保留人工处理信号且不会再次点击发布', async t => {
  const fake = page(t, { payload: { code: -352, message: '-352' } });
  const result = await publishBilibiliDraft(fake, article);
  assert.equal(result.status, 'unknown');
  assert.equal(result.manualRequired, true);
  assert.match(result.message, /风控校验未通过（-352）.*已保留浏览器/);
  assert.match(result.message, /未检测到页面验证提示/);
  assert.equal(result.message.includes('请人工完成页面验证'), false);
  assert.deepEqual(result.verification, { code: -352, challengeVisible: false, parametersPresent: false });
  assert.equal(fake.clicks(), 1);
});

test('风控等待页面延迟显示验证提示，只记录诊断标记且不保存验证令牌', async t => {
  const fake = page(t, { payload: { code: -352, data: { v_voucher: 'private-body-voucher' } },
    responseHeaders: { 'x-bili-gaia-vvoucher': 'private-header-voucher' }, after: '请依次点击', verificationDelay: 1000 });
  const result = await publishBilibiliDraft(fake, article);
  assert.equal(result.status, 'unknown');
  assert.deepEqual(result.verification, { code: -352, challengeVisible: true, parametersPresent: true });
  assert.match(result.message, /检测到页面验证提示（请依次点击）/);
  assert.equal(JSON.stringify(result).includes('private-'), false);
  assert.equal(fake.clicks(), 1);
  assert.equal(fake.listenerCount('response'), 0);
});

test('人工复核原草稿或无编号的旧任务时不预填、不保存、不发布', async t => {
  const fake = page(t);
  await prefillBilibiliDraft(fake, article, { reviewOnly: true, draftId: '123' });
  assert.equal(fake.visited.at(-1), 'https://member.bilibili.com/platform/upload/text/new-edit?aid=123');
  await prefillBilibiliDraft(fake, article, { reviewOnly: true });
  assert.equal(fake.visited.at(-1), 'https://member.bilibili.com/');
  assert.deepEqual(fake.buttons, []);
  assert.deepEqual(fake.files, []);
});

test('风控回执保留自有窗口并释放预约，正常提交仍关闭窗口', async () => {
  let closed = 0, released = 0, manualRequired = true;
  const profiles = { requireVerified: async () => ({ id: 'session', opened: false }), open: async () => {},
    check: async () => ({ status: 'verified' }), close: async () => { closed++; },
    publishDraft: async () => ({ status: manualRequired ? 'unknown' : 'submitted', manualRequired }) };
  const db = { variant: { findUniqueOrThrow: async () => ({ ...article, assets: [], videoAsset: null }) } };
  const service = new TaskPlatformService(db, {}, [], profiles, {});
  const claim = { task: {}, variant: {}, account: { id: 'account', workspaceId: 'ws', platform: 'bilibili',
    channelKind: 'manual', externalId: 'bili-web-uid:123' }, browserReservation: { release: async () => { released++; } } };
  assert.equal((await service.publishViaBrowser(claim, async () => true)).status, 'unknown');
  assert.equal(closed, 0);
  assert.equal(released, 1);
  manualRequired = false;
  await service.publishViaBrowser(claim, async () => true);
  assert.equal(closed, 1);
  assert.equal(released, 2);
});

test('风控后的原草稿只允许本次人工核对授权的重排尝试，旧授权不能重复使用', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'matrixark-draft-retry-')));
  const profiles = new LocalBrowserProfiles({ root, enabled: true, channel: 'msedge' });
  t.after(async () => { await profiles.onModuleDestroy(); await rm(root, { force: true, recursive: true }); });
  const fake = page(t, { payload: { code: -352 } });
  const context = Object.assign(new EventEmitter(), { pages: () => [fake], close: async () => context.emit('close'),
    request: { get: async () => ({ ok: () => true, json: async () => ({ code: 0, data: { isLogin: true, mid: '111', uname: 'Fixture' } }), dispose: async () => {} }) } });
  profiles.launch = async () => context;
  const session = await profiles.open('ws', 'account', '111');
  await profiles.check('ws', session.id, async () => 'account');
  assert.equal((await profiles.publishDraft('ws', session.id, article, { attempt: 1 })).status, 'unknown');
  assert.equal(fake.clicks(), 1);
  await profiles.publishDraft('ws', session.id, article, { attempt: 1 });
  assert.equal(fake.clicks(), 1, '缺少核对授权不能再次点击发布');
  const retried = await profiles.publishDraft('ws', session.id, article, { attempt: 2, retryOfAttempt: 1 });
  assert.equal(retried.status, 'unknown');
  assert.equal(fake.clicks(), 2, '核对后允许新的尝试');
  assert.match(fake.visited.at(-1), /new-edit\?aid=123456$/);
  assert.equal(fake.buttons.filter(selector => selector === 'button:text-is("保存为草稿")').length, 1, '重排只复用原草稿');
  await profiles.publishDraft('ws', session.id, article, { attempt: 2, retryOfAttempt: 1 });
  assert.equal(fake.clicks(), 2, '再次遇到风控后必须重新核对，不能重用上次授权');
});

test('旧任务草稿缺少图片快照时须明确确认内容，且仍拦截正文不一致', async t => {
  const fake = page(t);
  await prefillBilibiliDraft(fake, article);
  const opts = { draftId: '123456', submitHint: false };
  assert.match((await prefillBilibiliDraft(fake, article, opts)).manualSteps.join(''), /人工核对/);
  let boundSnapshot;
  const verified = await prefillBilibiliDraft(fake, article, { ...opts, confirmExisting: true,
    onDraftSaved: async (id, snapshot) => { assert.equal(id, '123456'); boundSnapshot = snapshot; } });
  assert.deepEqual(verified.manualSteps, []);
  assert.equal(typeof boundSnapshot, 'string');
  const different = await prefillBilibiliDraft(fake, { ...article, body: '改动后的正文' }, { ...opts, confirmExisting: true });
  assert.match(different.manualSteps.join(''), /正文.*不一致/);
  assert.equal(fake.clicks(), 0);
});

test('标题先出现而正文编辑器延迟挂载时，等待正文就绪后再填写和上传图片', async t => {
  const fake = page(t, { bodyReadyAfter: 1_000, imageMenu: true });
  const result = await publishBilibiliDraft(fake, { ...article, imagePaths: ['one.png'] });
  assert.equal(result.status, 'submitted', result.message);
  assert.deepEqual(fake.files, ['one.png']);
  assert.equal(fake.clicks(), 1);
});

test('新版带图专栏保留段落和图片顺序，精确点击发布并识别 opus 回执', async t => {
  const fake = page(t, { modern: true, imageMenu: true, coordinateClickError: true, payload: { code: 0, data: { dyn_id_str: '1270000000000000001' } } });
  const result = await publishBilibiliDraft(fake, { ...article, body: '第一段\r\n\r\n第二段', imagePaths: ['one.png', 'two.png'], coverImageIndex: 1 });
  assert.equal(result.status, 'submitted');
  assert.equal(result.remoteId, 'opus:1270000000000000001');
  assert.equal(result.remoteUrl, 'https://www.bilibili.com/opus/1270000000000000001');
  assert.deepEqual(fake.files, ['one.png', 'two.png']);
  assert.deepEqual(Array.from(fake.document().content.slice(0, 3), node => node.content?.[0]?.text ?? ''), ['第一段', '', '第二段']);
  assert.equal(fake.clicks(), 1);
  assert.equal(fake.buttons.at(-1), 'button:text-is("发布")');
  assert.ok(fake.buttons.includes('.select-img--item:nth-child(2)'));
  assert.equal(fake.buttons.filter(selector => selector === 'eva3-toolbar-image eva3-icon[name="fwb/tupian/1"]').length, 2);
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

test('B 站将文字转换成话题节点后仍与已审正文一致，真实话题改动仍拦截', async t => {
  const draft = { ...article, body: '第一段\n\n第二段', tags: ['独立开发 #程序员副业  #效率工具'], imagePaths: ['one.png'] };
  const transformContent = doc => {
    const paragraph = doc.content.at(-1);
    paragraph.content = [
      { type: 'text', text: '#独立开发 #程序员副业  ' },
      { type: 'topic', attrs: { label: '效率工具' } },
    ];
  };
  const fake = page(t, { transformContent });
  const result = await publishBilibiliDraft(fake, draft);
  assert.equal(result.status, 'submitted', result.message);
  assert.equal(fake.clicks(), 1);
  const changed = page(t, { transformContent });
  const stopped = await publishBilibiliDraft(changed, draft, { beforeSubmit: async () => {
    changed.document().content.filter(node => node.type === 'paragraph').at(-1).content[1].attrs.label = '其他话题';
    return true;
  } });
  assert.equal(stopped.status, 'failed');
  assert.match(stopped.message, /点击前/);
  assert.equal(changed.clicks(), 0);
});

test('投稿前校验明确提示正文或图片数量差异，并且不点击发布', async t => {
  for (const [transformContent, expected] of [
    [doc => { doc.content[0].content[0].text = '错误正文'; }, /正文（含话题标签）与已审版本不一致/],
    [doc => { doc.content.push({ type: 'enhancedImage', attrs: { status: 1, src: 'https://i0.hdslb.com/bfs/new_dyn/unexpected.png' } }); }, /图片数量.*预期 0 张，实际 1 张/],
  ]) {
    const fake = page(t, { transformContent });
    const result = await publishBilibiliDraft(fake, article);
    assert.equal(result.status, 'failed');
    assert.match(result.message, expected);
    assert.equal(fake.clicks(), 0);
  }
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

test('仅封面未完成时仍保留正文图片已填记录，并退回 Playwright 点击无 click 方法的节点', async t => {
  const fake = page(t, { missing: 'button:text-is("确定")' });
  const prefill = await prefillBilibiliDraft(fake, { ...article, imagePaths: ['one.png'], coverImageIndex: 0 });
  assert.ok(prefill.filled.includes('专栏正文图片（1 张，按已审顺序）'));
  assert.ok(prefill.manualSteps.some(step => step.includes('封面选择或裁剪未完成')));
  const noDomClick = page(t, { imageMenu: true });
  const origLocator = noDomClick.locator;
  noDomClick.locator = selector => {
    const loc = origLocator(selector);
    if (!selector.startsWith('eva3-toolbar-image')) return loc;
    const target = loc.first();
    return { first: () => ({ ...target, evaluate: (expression, argument) => runInNewContext(`(${expression})`)({}, argument) }) };
  };
  const fallback = await prefillBilibiliDraft(noDomClick, { ...article, imagePaths: ['one.png'] });
  assert.ok(fallback.filled.includes('专栏正文图片（1 张，按已审顺序）'));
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
  const result = await publishBilibiliDraft(fake, article);
  assert.equal(result.status, 'unknown');
  if (options.clickError) assert.equal(result.manualRequired, true, '点击中断后仍保留浏览器供人工核对');
  assert.equal(fake.clicks(), 1);
  assert.deepEqual(fake.submitClicks, [{ fromDOM: false, timeout: 5000, delay: 80 }], '不能降级 DOM 点击或再次提交');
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
  assert.deepEqual(fake.submitClicks, [{ fromDOM: false, timeout: 5000, delay: 80 }]);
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

test('封面裁剪按钮短暂禁用时等待可用后再点击，evaluate 异常时退回 Playwright 点击', async t => {
  const fake = page(t, { modern: true, payload: { code: 0, data: { dyn_id_str: '1270000000000000002' } } });
  let confirmChecks = 0;
  const origLocator = fake.locator;
  fake.locator = selector => {
    const loc = origLocator(selector);
    const target = loc.first();
    if (selector === 'button:text-is("确定")') {
      const origGetAttr = target.getAttribute;
      return {
        first: () => ({
          ...target,
          getAttribute: async name => {
            if (name === 'disabled') {
              confirmChecks += 1;
              return confirmChecks <= 2 ? '' : null;
            }
            return origGetAttr(name);
          },
        }),
      };
    }
    if (selector === '.select-cover .upload-button') {
      return {
        first: () => ({
          ...target,
          evaluate: async () => { throw new Error('element detached transiently'); },
        }),
      };
    }
    return loc;
  };
  const result = await publishBilibiliDraft(fake, { ...article, imagePaths: ['one.png'], coverImageIndex: 0 });
  assert.equal(result.status, 'submitted', result.message);
  assert.equal(confirmChecks, 3);
  assert.ok(fake.buttons.includes('.select-cover .upload-button'));
  assert.ok(fake.buttons.includes('button:text-is("确定")'));
});

test('本地图片写入或封面操作异常时明确指出失败步骤与安全原因，不泄漏本地路径', async t => {
  const missingFile = page(t);
  missingFile.waitForEvent = async () => ({
    setFiles: async () => {
      throw Object.assign(new Error('ENOENT: no such file or directory C:\\private\\storage\\secret.png'), { code: 'ENOENT' });
    },
  });
  const fileFailure = await publishBilibiliDraft(missingFile, { ...article, imagePaths: ['C:\\private\\storage\\secret.png'] });
  assert.equal(fileFailure.status, 'failed');
  assert.match(fileFailure.message, /第 1 张正文图片写入本地文件失败（本地图片文件不存在或不可读）/);
  assert.equal(fileFailure.message.includes('private'), false);
  assert.equal(fileFailure.message.includes('请检查浏览器中的提示'), false);

  const prefillFileFailure = await prefillBilibiliDraft(missingFile, { ...article, imagePaths: ['C:\\private\\storage\\secret.png'] });
  assert.ok(prefillFileFailure.manualSteps.some(step => step.includes('请检查浏览器中的提示')));

  const coverTimeout = page(t);
  const origLocator = coverTimeout.locator;
  coverTimeout.locator = selector => {
    const loc = origLocator(selector);
    if (selector !== 'button:text-is("下一步")') return loc;
    const target = loc.first();
    return {
      first: () => ({
        ...target,
        evaluate: async () => false,
        click: async () => { throw Object.assign(new Error('Timeout 5000ms exceeded'), { name: 'TimeoutError' }); },
      }),
    };
  };
  const coverFailure = await publishBilibiliDraft(coverTimeout, { ...article, imagePaths: ['one.png'], coverImageIndex: 0 });
  assert.equal(coverFailure.status, 'failed');
  assert.match(coverFailure.message, /封面选择或裁剪未完成（点击「下一步」）（页面元素响应超时）/);
  assert.equal(coverFailure.message.includes('请检查浏览器中的提示'), false);
  assert.equal(coverTimeout.clicks(), 0);
});

test('飞书结果提醒区分自动投稿失败与待核实文案，失败不再提示核对审核结果', async () => {
  const now = new Date('2026-12-03T04:00:00Z');
  const buildDelivery = (kind, status, note) => ({
    id: `del-${kind}`,
    workspaceId: 'ws',
    taskId: 'task',
    kind,
    status: 'pending',
    dedupeKey: `publish:${kind}:${now.toISOString()}`,
    scheduledAt: now,
    nextAttemptAt: now,
    task: {
      status,
      handedOffAt: null,
      executionChannel: 'manual',
      assignmentVersion: 1,
      assignmentStatus: 'unassigned',
      assignee: null,
      proposedAssignee: null,
      assignmentNote: null,
      variant: { title: '测试稿件' },
      result: { recordedAt: now, remoteUrl: null, remoteId: null, note },
      account: { displayName: '小叶分享', operator: '123', platform: 'bilibili', channelKind: 'manual', accessMethod: 'local_browser', externalId: 'bili-web-uid:1' },
      createdBy: { name: '123', email: '123@example.test' },
    },
    workspace: { name: '内容运营工作室', trialOwnerId: null, notificationSetting: { enabled: true, webhookCiphertext: 'enc', signSecretCiphertext: null } },
  });

  const claimText = async (kind, status, note) => {
    const delivery = buildDelivery(kind, status, note);
    const tx = {
      $queryRaw: async () => [{ now }],
      notificationDelivery: {
        findUnique: async () => delivery,
        update: async () => delivery,
      },
    };
    const notifications = new NotificationsService({ $transaction: async fn => fn(tx) });
    const claimed = await notifications.claim({ id: delivery.id, workspaceId: 'ws', taskId: 'task' });
    return claimed.text;
  };

  const failedText = await claimText('publish_failed', 'failed', '投稿内容未填完整，未提交：封面选择或裁剪未完成');
  assert.match(failedText, /本次投稿未提交到平台/);
  assert.equal(failedText.includes('核对平台审核结果'), false);
  assert.equal(failedText.includes('结果未确认时不要重新投稿'), false);

  const unknownText = await claimText('publish_unknown', 'unknown', '点击后未收到确认回执');
  assert.match(unknownText, /结果未确认时不要重新投稿/);

  const succeededText = await claimText('publish_succeeded', 'submitted', 'B 站已受理投稿');
  assert.match(succeededText, /核对平台审核结果/);
});
