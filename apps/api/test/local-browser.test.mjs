import 'reflect-metadata';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile, mkdir, symlink, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

process.env.DATABASE_URL = 'postgresql://fixture@127.0.0.1/matrixark_browser_test';
const { LocalBrowserProfiles, BrowserBusyException } = await import('../dist/accounts/local-browser-profiles.js');
const { BilibiliBrowserService } = await import('../dist/accounts/bilibili-browser.service.js');
const { BilibiliBrowserController } = await import('../dist/accounts/bilibili-browser.controller.js');
const { TaskExecutorService } = await import('../dist/tasks/dispatch/task-executor.service.js');
const { TaskPlatformService } = await import('../dist/tasks/infrastructure/task-platform.service.js');
const {
  BILIBILI_ARTICLE_EDIT_URL,
  BILIBILI_VIDEO_UPLOAD_URL,
  extractBilibiliPublishedWork,
  prefillBilibiliDraft,
  bilibiliArticleDraftId,
  bilibiliArticleDraftUrl,
} = await import('../dist/accounts/bilibili-browser-prefill.js');

async function setup(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'matrixark-browser-test-')));
  const options = { root, enabled: true, channel: 'msedge' };
  const profiles = new LocalBrowserProfiles(options);
  const launches = [];
  const contexts = [];
  let reply = { code: 0, data: { isLogin: true, mid: '111', uname: 'Fixture' } };
  profiles.launch = async (directory) => {
    launches.push(directory);
    const context = new EventEmitter();
    context.pages = () => [{ goto: async () => {} }];
    context.request = { get: async () => ({ ok: () => true, json: async () => reply, dispose: async () => {} }) };
    context.close = async () => { context.emit('close'); };
    contexts.push(context);
    return context;
  };
  t.after(async () => { await profiles.onModuleDestroy(); await rm(root, { recursive: true, force: true }); });
  return { root, options, profiles, launches, contexts, setReply: (value) => { reply = value; } };
}

test('任务只能关闭精确绑定的浏览器，账号页窗口及其他任务窗口不受影响', async (t) => {
  const { profiles } = await setup(t);
  const session = await profiles.open('ws-1', 'account-1', '111');
  const unbound = profiles.getTaskStatus('ws-1', 'task-B');
  assert.equal(unbound.opened, true, '仍可提示当前有浏览器，供显式切换操作使用');
  assert.equal(unbound.activeForTask, false);
  assert.equal(unbound.sessionId, null);
  assert.equal((await profiles.closeTask('ws-1', 'task-B')).closed, false);
  assert.equal(profiles.getTaskStatus('ws-1', 'task-B').opened, true);
  await profiles.prepareDraft('ws-1', session.id, {
    taskId: 'task-A', kind: 'article', title: 'Title', body: 'Body', tags: [], imagePaths: [],
  });
  assert.equal(profiles.getTaskStatus('ws-1', 'task-A').sessionId, session.id);
  assert.equal(profiles.getTaskStatus('ws-1', 'task-B').sessionId, null);
  assert.equal((await profiles.closeTask('ws-1', 'task-B')).closed, false);
  assert.equal((await profiles.closeTask('ws-2', 'task-A')).closed, false);
  assert.equal((await profiles.closeTask('ws-1', 'task-A')).closed, true);
  const accountWindow = await profiles.open('ws-1', 'account-1', '111');
  assert.equal((await profiles.close('ws-1', accountWindow.id)).opened, false, '账号管理独立关闭入口仍可用');
});

test('publishing rechecks the bound UID before opening creator center and never submits', async (t) => {
  const { profiles, contexts, setReply, launches } = await setup(t);
  const account = { id: 'account-1', workspaceId: 'ws-1', platform: 'bilibili', channelKind: 'manual',
    externalId: 'bili-web-uid:111', authCheckedAt: new Date(), archivedAt: null };
  const session = await profiles.open('ws-1', account.id, '111');
  await profiles.check('ws-1', session.id, async () => account.id);
  const visited = [];
  contexts[0].pages = () => [{ goto: async (url) => visited.push(url) }];
  const service = new BilibiliBrowserService({ channelAccount: { findFirst: async () => account } }, {}, profiles);
  assert.equal((await service.openPublishing('ws-1', account.id)).sessionId, session.id);
  assert.deepEqual(visited, ['https://member.bilibili.com/']);
  assert.equal(launches.length, 1, 'already-open profile is reused');
  setReply({ code: 0, data: { isLogin: true, mid: '222', uname: 'Wrong' } });
  await assert.rejects(() => service.openPublishing('ws-1', account.id), /不一致/);
  assert.equal(visited.length, 1, 'wrong account never opens creator center');
  assert.equal((await profiles.get('ws-1', session.id)).status, 'mismatch');
  await assert.rejects(() => profiles.requireVerified('ws-1', account.id, '111'), /尚未核验或已失效/);
});

test('independent profiles persist across close and service restart; deleting one preserves the other', async (t) => {
  const { profiles, launches, options } = await setup(t);
  const first = await profiles.open('ws-1', 'account-1', '111');
  await writeFile(join(launches[0], 'fixture-cookie'), 'session-one');
  await profiles.check('ws-1', first.id, async () => 'account-1');
  await profiles.close('ws-1', first.id);
  const second = await profiles.open('ws-1', 'account-2', '222');
  await assert.rejects(() => profiles.requireVerified('ws-1', 'account-1', '111'), /其他账号浏览器/);
  await writeFile(join(launches[1], 'fixture-cookie'), 'session-two');
  await profiles.close('ws-1', second.id);
  assert.notEqual(launches[0], launches[1]);

  const restarted = new LocalBrowserProfiles(options);
  restarted.launch = profiles.launch;
  t.after(() => restarted.onModuleDestroy());
  const saved = await restarted.list('ws-1');
  assert.equal(saved.length, 2);
  assert.equal(saved.find((item) => item.id === first.id).verifiedUid, '111');
  assert.ok(saved.every((item) => !item.opened));
  await restarted.open('ws-1', 'account-1', '111', first.id);
  assert.equal(launches[2], launches[0]);
  assert.equal(await readFile(join(launches[2], 'fixture-cookie'), 'utf8'), 'session-one');
  await restarted.close('ws-1', first.id);
  await restarted.remove('ws-1', first.id);
  assert.equal((await restarted.list('ws-1')).length, 1);
  assert.equal(await readFile(join(launches[1], 'fixture-cookie'), 'utf8'), 'session-two');
});

test('wrong UID is rejected before connecting an account; expired and network errors stay distinguishable', async (t) => {
  const { profiles, contexts, setReply } = await setup(t);
  const session = await profiles.open('ws-1', 'account-1', '222');
  let connected = 0;
  const connect = async () => { connected++; return 'account-1'; };
  await assert.rejects(() => profiles.check('ws-1', session.id, connect), /UID 111.*UID 222/);
  assert.equal(connected, 0);
  assert.equal((await profiles.get('ws-1', session.id)).status, 'mismatch');
  setReply({ code: -101, data: null });
  assert.equal((await profiles.check('ws-1', session.id, connect)).status, 'expired');
  setReply({ code: 0, data: { isLogin: false, mid: 0, uname: '' } });
  assert.equal((await profiles.check('ws-1', session.id, connect)).status, 'expired');
  contexts[0].request.get = async () => { throw new Error('network with private details'); };
  await assert.rejects(() => profiles.check('ws-1', session.id, connect), /暂时无法核验/);
  assert.equal((await profiles.get('ws-1', session.id)).status, 'unverified');
  assert.equal(connected, 0);
});

test('global browser lock covers separate manager instances and browser exit releases it', async (t) => {
  const { profiles, options, contexts } = await setup(t);
  const other = new LocalBrowserProfiles(options);
  other.launch = profiles.launch;
  t.after(() => other.onModuleDestroy());
  const first = await profiles.open('ws-1', null, null);
  await assert.rejects(() => other.open('ws-2', null, null), /已有浏览器/);
  await profiles.close('ws-1', first.id);
  const second = await other.open('ws-2', null, null);
  contexts.at(-1).emit('close');
  // 等待 close 事件的异步锁释放，而非依赖固定时间。
  await other.onModuleDestroy();
  const third = await profiles.open('ws-1', null, null);
  await profiles.close('ws-1', third.id);
  await assert.rejects(() => profiles.check('ws-1', first.id, async () => 'unused'), /先打开/);
  assert.equal((await other.get('ws-2', second.id)).accountId, null);
});

test('原草稿绑定跨服务重启保留，隔离账号和工作室且禁止覆盖不同内容', async t => {
  const { profiles, options } = await setup(t);
  const visited = [];
  const launch = profiles.launch;
  profiles.launch = async (...args) => { const context = await launch(...args); context.pages = () => [{ goto: async url => visited.push(url) }]; return context; };
  const draft = { taskId: 'task', kind: 'article', title: '已审稿件', body: '正文', tags: [], imagePaths: [] };
  const session = await profiles.open('ws', 'account', '111');
  await profiles.check('ws', session.id, async () => 'account');
  const url = bilibiliArticleDraftUrl('123456');
  await profiles.prepareDraft('ws', session.id, draft, { reviewOnly: true, draftUrl: url });
  assert.equal(visited.at(-1), url);
  assert.equal((await profiles.savedTaskStatus('ws', draft.taskId, 'other-account')), null);
  assert.equal((await profiles.savedTaskStatus('other-ws', draft.taskId, 'account')), null);
  await assert.rejects(profiles.prepareDraft('ws', session.id, { ...draft, body: '不同正文' }), /不一致/);
  await profiles.close('ws', session.id);
  const restarted = new LocalBrowserProfiles(options);
  restarted.launch = profiles.launch;
  t.after(() => restarted.onModuleDestroy());
  assert.equal((await restarted.savedTaskStatus('ws', draft.taskId, 'account')).draftUrl, url);
  await restarted.open('ws', 'account', '111', session.id);
  const result = await restarted.prepareDraft('ws', session.id, draft);
  assert.equal(result.targetUrl, url);
  assert.equal(visited.at(-1), url);
  assert.equal(result.filled.length, 0, '人工复核不自动重填');
  for (const invalid of ['https://example.com/?aid=1', url + '&type=update', 'http://member.bilibili.com/platform/upload/text/new-edit?aid=1', url + '#x']) {
    assert.throws(() => bilibiliArticleDraftId(invalid));
  }
  assert.throws(() => bilibiliArticleDraftUrl('../escape'));
  assert.equal(extractBilibiliPublishedWork(url), null, '草稿 aid 不能被误判为视频作品号');
});

test('待人工处理窗口的归属可由另一服务读取，关闭后不遗留占用且重开不新建草稿', async t => {
  const { profiles, options, contexts } = await setup(t);
  const session = await profiles.open('ws', 'account', '111');
  await profiles.check('ws', session.id, async () => 'account');
  const visited = [];
  const page = new EventEmitter();
  Object.assign(page, { goto: async url => visited.push(url), frames: () => [], waitForTimeout: async () => {},
    locator: () => ({ first: () => ({ waitFor: async () => { throw new Error('editor unavailable'); } }) }) });
  contexts.at(-1).pages = () => [page];
  const draft = { taskId: 'pending-task', kind: 'article', title: '标题', body: '正文', tags: [], imagePaths: [] };
  const result = await profiles.publishDraft('ws', session.id, draft);
  assert.equal(result.manualRequired, true);
  const peer = new LocalBrowserProfiles(options);
  t.after(() => peer.onModuleDestroy());
  const visible = await peer.savedTaskStatus('ws', draft.taskId, 'account');
  assert.equal(visible.opened, true);
  assert.equal(visible.managedByWorker, true);
  await assert.rejects(peer.reservePublishing('other-ws', 'other-account'), BrowserBusyException);
  await profiles.closeTask('ws', draft.taskId);
  assert.equal((await peer.savedTaskStatus('ws', draft.taskId, 'account')).opened, false);
  peer.launch = profiles.launch;
  await peer.open('ws', 'account', '111', session.id);
  const reopened = await peer.prepareDraft('ws', session.id, draft);
  assert.equal(reopened.targetUrl, 'https://member.bilibili.com/', '未取得编号时引导查找旧稿，禁止再进新建页');
});

test('跨工作室人工窗口占用时只能等待，关闭后预约可以无竞争地打开对应 Profile', async t => {
  const { profiles, options } = await setup(t);
  const a = await profiles.open('ws-a', 'account-a', '111');
  await profiles.check('ws-a', a.id, async () => 'account-a');
  await profiles.close('ws-a', a.id);
  const b = await profiles.open('ws-b', 'account-b', '111');
  await profiles.check('ws-b', b.id, async () => 'account-b');
  await profiles.close('ws-b', b.id);
  const peer = new LocalBrowserProfiles(options);
  peer.launch = profiles.launch;
  t.after(() => peer.onModuleDestroy());
  await profiles.open('ws-a', 'account-a', '111', a.id);
  assert.equal((await profiles.requireVerified('ws-b', 'account-b', '111', { allowBusy: true })).id, b.id);
  await assert.rejects(peer.reservePublishing('ws-b', 'account-b'), BrowserBusyException);
  assert.equal(profiles.getTaskStatus('ws-a', 'any').opened, true, '不关闭人工窗口');
  await profiles.close('ws-a', a.id);
  const reservation = await peer.reservePublishing('ws-b', 'account-b');
  await assert.rejects(profiles.open('ws-a', 'account-a', '111', a.id), BrowserBusyException);
  await assert.rejects(peer.open('ws-a', 'account-a', '111', a.id, { reservationToken: reservation.token }), /预约/);
  const opened = await peer.open('ws-b', 'account-b', '111', b.id, { reservationToken: reservation.token });
  assert.equal(opened.id, b.id);
  await reservation.release();
  await assert.rejects(profiles.reservePublishing('ws-a', 'account-a'), BrowserBusyException, '消费后的预约不能释放活动窗口的锁');
  await peer.close('ws-b', b.id);
  await (await profiles.reservePublishing('ws-a', 'account-a')).release();
});

test('执行器保留浏览器预约，打开和核验自有 Profile 后收尾释放锁', async t => {
  const { profiles, launches } = await setup(t);
  const account = { id: 'account', workspaceId: 'ws', platform: 'bilibili',
    channelKind: 'manual', externalId: 'bili-web-uid:111' };
  const session = await profiles.open('ws', account.id, '111');
  await profiles.check('ws', session.id, async () => account.id);
  await profiles.close('ws', session.id);
  const now = new Date();
  const task = { id: 'task', workspaceId: 'ws', selectedMode: 'browser_auto', status: 'dispatching',
    leaseId: 'lease', leaseExpiresAt: new Date(now.getTime() + 60_000) };
  const variant = { title: '标题', body: '正文', tags: [], assets: [] };
  const db = { $queryRaw: async () => [{ id: task.id, now }],
    variant: { findUniqueOrThrow: async () => variant },
    publishTask: { findUniqueOrThrow: async () => task } };
  db.$transaction = async run => run(db);
  let submitted = 0, stored;
  // 只模拟平台提交；预约、打开、UID 核验和关闭均使用真实 Profile 管理逻辑。
  profiles.publishDraft = async () => { submitted++; return { status: 'submitted', remoteId: '123' }; };
  const platforms = new TaskPlatformService(db, {}, [], profiles, {});
  const executor = new TaskExecutorService(db, {}, { recordRisk: async () => {} },
    { storeAutomaticResult: async (_tx, _task, receipt) => { stored = receipt; } }, platforms, {});
  const browserReservation = await platforms.reserveBrowser('ws', account.id);
  await executor.submitClaim({ task, variant, account, channel: 'manual', leaseId: task.leaseId,
    trial: false, browserReservation }, { leaseRenewIntervalMs: 0 });
  assert.equal(stored.status, 'submitted', stored.message);
  assert.equal(submitted, 1);
  assert.equal(launches.length, 2, '执行器使用预约成功重新打开已登录 Profile');
  assert.equal((await profiles.list('ws'))[0].opened, false);
  await (await profiles.reservePublishing('ws', account.id)).release();
});

test('预约后放弃领取和启动失败均释放锁，服务退出也释放未消费的预约', async t => {
  const { profiles, options } = await setup(t);
  const session = await profiles.open('ws', 'account', '111');
  await profiles.close('ws', session.id);
  const reservation = await profiles.reservePublishing('ws', 'account');
  await reservation.release();
  await reservation.release();
  const next = await profiles.reservePublishing('ws', 'account');
  profiles.launch = async () => { throw new Error('launch failed'); };
  await assert.rejects(profiles.open('ws', 'account', '111', session.id, { reservationToken: next.token }));
  await next.release();
  await profiles.reservePublishing('ws', 'account');
  await profiles.onModuleDestroy();
  const peer = new LocalBrowserProfiles(options);
  t.after(() => peer.onModuleDestroy());
  await (await peer.reservePublishing('other-workspace', 'other-account')).release();
});

test('parallel opens, unsafe IDs and cross-workspace access are rejected', async (t) => {
  const { profiles } = await setup(t);
  const results = await Promise.allSettled([profiles.open('ws-1', null, null), profiles.open('ws-1', null, null)]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  const session = results.find((result) => result.status === 'fulfilled').value;
  await assert.rejects(() => profiles.get('ws-2', session.id), /不存在/);
  await assert.rejects(() => profiles.close('ws-2', session.id), /不存在/);
  await assert.rejects(() => profiles.remove('ws-2', session.id), /不存在/);
  await assert.rejects(() => profiles.get('ws-1', '../outside'), /ID 无效/);
  await assert.rejects(() => profiles.remove('ws-1', session.id), /先关闭/);
});

test('a failed launch preserves a retryable session and does not leak browser errors or keep the lock', async (t) => {
  const { profiles } = await setup(t);
  const launch = profiles.launch;
  profiles.launch = async () => { throw new Error('secret absolute profile path'); };
  await assert.rejects(() => profiles.open('ws-1', null, null), (error) => error.getStatus() === 502 && !error.message.includes('secret'));
  const [session] = await profiles.list('ws-1');
  profiles.launch = launch;
  await profiles.open('ws-1', null, null, session.id);
});

test('browser launch timeout, missing executable and page navigation failure have distinct errors', async t => {
  const { profiles, contexts } = await setup(t);
  const launch = profiles.launch;
  for (const [failure, expected] of [
    [Object.assign(new Error('Timeout 20000ms exceeded. private profile path'), { name: 'TimeoutError' }), /浏览器启动超时/],
    [new Error("Executable doesn't exist at private profile path"), /未找到本机 Edge/],
  ]) {
    profiles.launch = async () => { throw failure; };
    await assert.rejects(profiles.open('ws-1', null, null), error => {
      assert.equal(error.getStatus(), 502);
      assert.match(error.message, expected);
      assert.equal(error.message.includes('private profile path'), false);
      return true;
    });
  }
  profiles.launch = async (...args) => {
    const context = await launch(...args);
    context.pages = () => [{ goto: async () => { throw new Error('navigation failed'); } }];
    return context;
  };
  await assert.rejects(profiles.open('ws-1', null, null), /已启动.*登录页加载失败/);
  assert.equal(profiles.getTaskStatus('ws-1', 'task').opened, false);
  profiles.launch = launch;
  const session = await profiles.open('ws-1', null, null);
  assert.equal(session.opened, true, '所有失败路径释放锁，后续可以重新打开');
  assert.equal(contexts.length, 2);
});

test('profile directory links cannot escape the local data directory', async (t) => {
  const { profiles, launches, root } = await setup(t);
  const session = await profiles.open('ws-1', null, null);
  await profiles.close('ws-1', session.id);
  const outside = join(root, 'outside');
  await mkdir(outside);
  await writeFile(join(outside, 'keep'), 'unrelated');
  await rm(launches[0], { recursive: true });
  await symlink(outside, launches[0], process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(() => profiles.open('ws-1', null, null, session.id), /不安全/);
  assert.equal(await readFile(join(outside, 'keep'), 'utf8'), 'unrelated');
});

test('service reuses an account profile and refuses duplicate verified UID profiles without changing the account', async (t) => {
  const { profiles } = await setup(t);
  const account = { id: 'account-1', workspaceId: 'ws-1', platform: 'bilibili', channelKind: 'manual', externalId: 'bili-web-uid:111' };
  const db = { channelAccount: { findFirst: async () => account } };
  let binds = 0;
  const onboarding = { connectBilibiliBrowserAccount: async () => { binds++; return account.id; } };
  const service = new BilibiliBrowserService(db, onboarding, profiles);
  const first = await service.open('ws-1', { accountId: account.id });
  await service.check('ws-1', 'user-1', first.id);
  assert.equal(binds, 1);
  await service.close('ws-1', first.id);
  assert.equal((await service.open('ws-1', { accountId: account.id })).id, first.id);
  await service.close('ws-1', first.id);
  const duplicate = await service.open('ws-1', {});
  await assert.rejects(() => service.check('ws-1', 'user-1', duplicate.id), /已有独立浏览器会话/);
  assert.equal(binds, 1);
});

test('browser endpoints require account management permission and reject trial, arbitrary paths and ambiguous targets', async () => {
  let called = false;
  const controller = new BilibiliBrowserController({ open: async () => { called = true; } });
  assert.throws(() => controller.open('ws-1', { role: 'viewer' }, false, {}), (error) => error.getStatus() === 403);
  assert.throws(() => controller.open('ws-1', { role: 'owner' }, true, {}), /试用/);
  assert.throws(() => controller.open('ws-1', { role: 'owner' }, false, { path: 'C:/Users' }));
  assert.throws(() => controller.open('ws-1', { role: 'owner' }, false, { accountId: 'one', sessionId: 'b9741826-f895-4f55-945a-a723d3def3da' }));
  assert.equal(called, false);
});

test('an exited API process lock can be recovered; disabled mode never opens a browser', async (t) => {
  const { profiles, root, options } = await setup(t);
  await writeFile(join(root, 'browser.lock'), JSON.stringify({ pid: 2147483647, nonce: 'stale-process' }));
  const session = await profiles.open('ws-1', null, null);
  await profiles.close('ws-1', session.id);
  options.enabled = false;
  assert.deepEqual(await profiles.list('ws-1'), []);
  await assert.rejects(() => profiles.open('ws-1', null, null), /未启用/);
});

test('damaged metadata is visible and removable without touching another session', async (t) => {
  const { profiles, launches } = await setup(t);
  const session = await profiles.open('ws-1', null, null);
  await writeFile(join(launches[0], '..', 'session.json'), '{broken');
  const [damaged] = await profiles.list('ws-1');
  assert.match(damaged.error, /记录损坏/);
  assert.equal(damaged.opened, true);
  await profiles.close('ws-1', session.id);
  await profiles.remove('ws-1', session.id);
  assert.deepEqual(await profiles.list('ws-1'), []);
});

test('prefillBilibiliDraft fills article and video fields without ever clicking submit', async () => {
  const actions = [];
  const makePage = (matchedSelectors) => {
    const page = {
      async goto(url) { actions.push(['goto', url]); },
      locator(selector) {
        return {
          first() {
            return {
              async waitFor() {
                if (!matchedSelectors.includes(selector)) throw new Error('not found');
              },
              async fill(value) { actions.push(['fill', selector, value]); },
              async press(key) { actions.push(['press', selector, key]); },
              async setInputFiles(files) { actions.push(['files', selector, files]); },
            };
          },
        };
      },
      frames() { return []; },
      async waitForTimeout() {},
    };
    return page;
  };

  const articleResult = await prefillBilibiliDraft(
    makePage(['textarea.title-input__inner', '.ProseMirror[contenteditable="true"]']),
    {
      taskId: 'task-art',
      kind: 'article',
      title: '专栏测试标题',
      body: '专栏正文内容',
      tags: ['科技'],
      summary: '专栏摘要',
      imagePaths: ['C:/tmp/cover.png'],
    },
  );
  assert.equal(articleResult.targetUrl, BILIBILI_ARTICLE_EDIT_URL);
  // 新版专栏编辑器没有摘要字段，标签改为正文内的 #话题#，图片必须人工在正文中插入。
  assert.deepEqual(articleResult.filled, ['专栏标题', '专栏正文', '专栏话题标签（正文内 #话题#）']);
  assert.ok(actions.some(([op, sel, val]) => op === 'fill' && sel === 'textarea.title-input__inner' && val === '专栏测试标题'));
  assert.ok(actions.some(([op, sel, val]) => op === 'fill' && sel === '.ProseMirror[contenteditable="true"]'
    && val === '专栏正文内容\n\n#科技#'));
  assert.ok(articleResult.manualSteps.some((step) => step.includes('摘要')));
  assert.ok(!actions.some(([op]) => op === 'click'));

  actions.length = 0;
  const videoResult = await prefillBilibiliDraft(
    makePage(['input[type="file"][accept*="mp4"]', 'input[placeholder*="标题"]', 'input[placeholder*="回车"]', 'textarea[placeholder*="简介"]']),
    {
      taskId: 'task-vid',
      kind: 'video',
      title: '视频测试标题',
      body: '视频简介',
      tags: ['测评', '数码'],
      imagePaths: [],
      videoPath: 'C:/tmp/demo.mp4',
    },
  );
  assert.equal(videoResult.targetUrl, BILIBILI_VIDEO_UPLOAD_URL);
  assert.deepEqual(videoResult.filled, ['视频文件（已加入上传队列）', '视频标题', '视频标签', '视频简介']);
  assert.ok(actions.some(([op, , files]) => op === 'files' && files === 'C:/tmp/demo.mp4'));
  assert.ok(actions.some(([op, , key]) => op === 'press' && key === 'Enter'));
});

test('prefill waits for the editor iframe instead of giving up on the first frame snapshot', async () => {
  // 真实投稿页的编辑器挂载在同源 iframe 里，且 domcontentloaded 之后才出现。
  const actions = [];
  let framesReady = false;
  let polls = 0;
  const editorFrame = {
    locator(selector) {
      return {
        first() {
          return {
            async waitFor() {
              if (!framesReady || !['textarea.title-input__inner', '.ProseMirror[contenteditable="true"]'].includes(selector)) {
                throw new Error('not found');
              }
            },
            async fill(value) { actions.push(['fill', selector, value]); },
          };
        },
      };
    },
  };
  const page = {
    async goto(url) { actions.push(['goto', url]); },
    locator() { return { first() { return { async waitFor() { throw new Error('not found'); } }; } }; },
    frames() { return framesReady ? [editorFrame] : []; },
    async waitForTimeout() { polls += 1; framesReady = true; },
  };

  const result = await prefillBilibiliDraft(page, {
    taskId: 'task-late', kind: 'article', title: '晚挂载标题', body: '晚挂载正文', tags: [], imagePaths: [],
  });
  assert.ok(polls > 0, 'keeps polling until the editor frame exists');
  assert.deepEqual(result.filled, ['专栏标题', '专栏正文']);
  assert.equal(result.targetUrl, BILIBILI_ARTICLE_EDIT_URL);
});

test('video upload only reports success once the metadata form actually appears', async () => {
  // 文件被选中但平台拒绝/转码失败时，页面停留在选择页，不能谎报「已加入上传队列」。
  const actions = [];
  const page = {
    async goto(url) { actions.push(['goto', url]); },
    locator(selector) {
      return {
        first() {
          return {
            async waitFor() { if (selector !== 'input[type="file"][accept*="mp4"]') throw new Error('not found'); },
            async setInputFiles(files) { actions.push(['files', selector, files]); },
            async fill() { throw new Error('no form'); },
          };
        },
      };
    },
    frames() { return []; },
    async waitForTimeout() {},
  };

  const result = await prefillBilibiliDraft(page, {
    taskId: 'task-vid-fail', kind: 'video', title: '标题', body: '简介', tags: [],
    imagePaths: [], videoPath: 'C:/tmp/demo.mp4',
  });
  assert.ok(!result.filled.some((item) => item.includes('视频文件')));
  assert.ok(result.manualSteps.some((step) => step.includes('上传未在浏览器内确认成功')));
});

test('extractBilibiliPublishedWork parses canonical video and article URLs and ignores editor URLs', () => {
  assert.deepEqual(extractBilibiliPublishedWork('https://www.bilibili.com/opus/1270000000000000001?from=creator'), {
    detectedUrl: 'https://www.bilibili.com/opus/1270000000000000001', detectedId: 'opus:1270000000000000001',
  });
  assert.deepEqual(extractBilibiliPublishedWork('https://www.bilibili.com/video/BV1xx411c7mD/?spm_id_from=333'), {
    detectedUrl: 'https://www.bilibili.com/video/BV1xx411c7mD',
    detectedId: 'BV1xx411c7mD',
  });
  assert.deepEqual(extractBilibiliPublishedWork('https://www.bilibili.com/read/cv12345678'), {
    detectedUrl: 'https://www.bilibili.com/read/cv12345678',
    detectedId: '12345678',
  });
  assert.equal(extractBilibiliPublishedWork('https://member.bilibili.com/platform/upload/video/frame'), null);
  assert.equal(extractBilibiliPublishedWork('https://example.com/video/BV1xx411c7mD'), null);
});

test('openPublishing supports prefill, passive result URL capture, and sequential account switching', async (t) => {
  const { profiles, contexts, setReply } = await setup(t);
  const visited = [];
  const origLaunch = profiles.launch;
  profiles.launch = async (directory) => {
    const context = await origLaunch(directory);
    const page = new EventEmitter();
    let currentUrl = 'https://member.bilibili.com/platform/upload/text/new-edit';
    const mainFrame = { url: () => currentUrl };
    page.url = () => currentUrl;
    page.mainFrame = () => mainFrame;
    page.goto = async (url) => { currentUrl = url; visited.push(url); };
    context.pages = () => [page];
    return context;
  };

  const accounts = new Map([
    ['acc-1', { id: 'acc-1', workspaceId: 'ws-1', platform: 'bilibili', channelKind: 'manual', externalId: 'bili-web-uid:111', authCheckedAt: new Date(), archivedAt: null }],
    ['acc-2', { id: 'acc-2', workspaceId: 'ws-1', platform: 'bilibili', channelKind: 'manual', externalId: 'bili-web-uid:222', authCheckedAt: new Date(), archivedAt: null }],
  ]);
  const db = { channelAccount: { findFirst: async ({ where }) => accounts.get(where.id) ?? null } };
  const service = new BilibiliBrowserService(db, {}, profiles);

  const s1 = await profiles.open('ws-1', 'acc-1', '111');
  await profiles.check('ws-1', s1.id, async () => 'acc-1');
  await profiles.close('ws-1', s1.id);

  setReply({ code: 0, data: { isLogin: true, mid: '222', uname: 'Second' } });
  const s2 = await profiles.open('ws-1', 'acc-2', '222');
  await profiles.check('ws-1', s2.id, async () => 'acc-2');
  await profiles.close('ws-1', s2.id);

  setReply({ code: 0, data: { isLogin: true, mid: '111', uname: 'First' } });
  const firstOpen = await service.openPublishing('ws-1', 'acc-1', {
    taskId: 'task-1', kind: 'article', title: 'T1', body: 'B1', tags: [], imagePaths: [],
  }, { switchAccount: true });
  assert.equal(firstOpen.targetUrl, BILIBILI_ARTICLE_EDIT_URL);
  assert.equal(visited.at(-1), BILIBILI_ARTICLE_EDIT_URL);

  // Simulate user clicking publish in Bilibili browser and navigating to published article URL.
  const activePage = contexts.at(-1).pages()[0];
  activePage.emit('framenavigated', { url: () => 'https://www.bilibili.com/video/BVignoreSubframe' });
  assert.equal(service.getTaskStatus('ws-1', 'task-1').capture, null);
  await activePage.goto('https://www.bilibili.com/read/cv987654');
  activePage.emit('framenavigated', activePage.mainFrame());
  const status1 = service.getTaskStatus('ws-1', 'task-1');
  assert.equal(status1.activeForTask, true);
  assert.equal(status1.capture?.detectedUrl, 'https://www.bilibili.com/read/cv987654');

  // Switch directly to account 2 without manual close first.
  setReply({ code: 0, data: { isLogin: true, mid: '222', uname: 'Second' } });
  const secondOpen = await service.openPublishing('ws-1', 'acc-2', {
    taskId: 'task-2', kind: 'video', title: 'T2', body: 'B2', tags: [], imagePaths: [],
  }, { switchAccount: true });
  assert.equal(secondOpen.targetUrl, BILIBILI_VIDEO_UPLOAD_URL);
  assert.equal(service.getTaskStatus('ws-1', 'task-1').activeForTask, false);
  assert.equal(service.getTaskStatus('ws-1', 'task-2').activeForTask, true);

  const closed = await service.closeTaskBrowser('ws-1', 'task-2');
  assert.equal(closed.closed, true);
  assert.equal(service.getTaskStatus('ws-1', 'task-2').opened, false);
});
