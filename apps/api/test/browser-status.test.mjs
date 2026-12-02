import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readBilibiliPublicationStatuses } from '../dist/accounts/bilibili-browser-status.js';
import { LocalBrowserProfiles } from '../dist/accounts/local-browser-profiles.js';

const article = { taskId: 'article', remoteId: '123', kind: 'article' };
const video = { taskId: 'video', remoteId: 'BV1xx411c7mD', kind: 'video' };

test('新版图文按精确 opus ID 核对创作列表和匿名详情，私密/错误账号/定时稿不误报发表', async () => {
  const id = '1270000000000000001', target = { taskId: 'opus', kind: 'article', remoteId: `opus:${id}` };
  for (const patch of [{}, { group: 1 }, { group: 3 }, { timer: '1' }, { uid: '222' },
    { visible: false }, { publicUid: '222' }, { publicId: '1270000000000000002' }, { pubTs: 9999999999 },
    { pubTs: 'invalid' }, { pubTs: -1 }, { duplicate: true }]) {
    const calls = [];
    const request = { get: async (url, options) => {
      calls.push({ url, ...options });
      const row = { dyn_id: id, uid: patch.uid ?? '111', filter_group: {
        filter_type: patch.group ?? 2, timing_waiting_pub: patch.timer ?? '0', reason: '审核未通过',
      } };
      const data = url.includes('creationlist') ? { items: patch.duplicate ? [row, row] : [row], has_more: false } : {
        item: { id_str: patch.publicId ?? id, visible: patch.visible ?? true,
          modules: { module_author: { mid: patch.publicUid ?? '111', pub_ts: patch.pubTs ?? '1700000000' } } },
      };
      return { ok: () => true, json: async () => ({ code: 0, data }), dispose: async () => {} };
    } };
    const [result] = await readBilibiliPublicationStatuses(request, '111', [target]);
    if (!Object.keys(patch).length) {
      assert.equal(result.receipt.status, 'published');
      assert.equal(result.receipt.remoteUrl, `https://www.bilibili.com/opus/${id}`);
      assert.equal(calls[1].headers.cookie, '', '公开详情不带作者登录 Cookie');
    } else if (patch.group === 1 || patch.timer) {
      assert.equal(result.receipt.status, 'under_review'); assert.equal(calls.length, 1);
    } else if (patch.group === 3) {
      assert.equal(result.receipt.status, 'failed'); assert.equal(result.receipt.remoteId, target.remoteId);
    } else assert.equal(result.receipt, undefined, JSON.stringify(patch));
  }
});
function fixture({ kind = 'article', group = 2, row, detail, invalid = false } = {}) {
  const calls = [];
  let disposed = 0;
  return { calls, disposed: () => disposed, request: { async get(url, options) {
    calls.push({ url, ...options });
    const listing = url.includes('/archives') || url.includes('/creative/article/list');
    const matched = kind === 'article' ? options.params.group === group
      : options.params.status === ['', 'is_pubing', 'pubed', 'not_pubed'][group];
    const rows = matched ? [row ?? (kind === 'article' ? { id: 123 } : { Archive: { aid: 456, bvid: video.remoteId } })] : [];
    const data = listing ? kind === 'article' ? { articles: rows } : { arc_audits: rows }
      : detail ?? (kind === 'article'
        ? { id: 123, author: { mid: 111 }, private_pub: 0, publish_time: 1700000000 }
        : { aid: 456, bvid: video.remoteId, owner: { mid: 111 }, state: 0, pubdate: 1700000000 });
    return { ok: () => true, json: async () => ({ code: invalid ? -352 : 0, data }), dispose: async () => { disposed++; } };
  } } };
}

test('文章与视频必须同时取得账号稿件及公开发表证据，查询仅使用 GET', async () => {
  for (const target of [article, video]) {
    const fake = fixture({ kind: target.kind });
    const [result] = await readBilibiliPublicationStatuses(fake.request, '111', [target]);
    assert.equal(result.receipt.status, 'published');
    assert.equal(result.receipt.remoteId, target.remoteId);
    assert.ok(result.receipt.remoteUrl.includes(target.kind === 'article' ? '/read/cv123' : '/video/'));
    assert.equal(result.receipt.platformPublishedAt, '2023-11-14T22:13:20.000Z');
    assert.equal(fake.disposed(), fake.calls.length);
    assert.ok(fake.calls.every(call => call.maxRedirects === 0));
  }
});

test('已通过列表中的私密、未来发表、作者不符和作品号不符均不能标为已发布', async () => {
  for (const changes of [{ private_pub: 1 }, { publish_time: 9999999999 }, { author: { mid: 222 } }, { id: 999 }]) {
    const fake = fixture({ detail: { id: 123, author: { mid: 111 }, private_pub: 0, publish_time: 1700000000, ...changes } });
    const [result] = await readBilibiliPublicationStatuses(fake.request, '111', [article]);
    assert.equal(result.receipt, undefined);
    assert.match(result.error, /公开发表证据/);
  }
});

test('处理中保留审核状态，明确未通过保存原作品号，视频草稿不误报审核失败', async () => {
  const pending = fixture({ group: 1 });
  assert.equal((await readBilibiliPublicationStatuses(pending.request, '111', [article]))[0].receipt.status, 'under_review');
  const rejected = fixture({ group: 3, row: { id: 123, reason: '审核不通过：正文格式问题' } });
  const result = (await readBilibiliPublicationStatuses(rejected.request, '111', [article]))[0];
  assert.equal(result.receipt.status, 'failed'); assert.equal(result.receipt.remoteId, '123');
  assert.match(result.receipt.message, /不自动重投/);
  const draft = fixture({ kind: 'video', group: 3, row: { Archive: { bvid: video.remoteId, state: -40, state_desc: '草稿' } } });
  assert.equal((await readBilibiliPublicationStatuses(draft.request, '111', [video]))[0].receipt, undefined);
});

test('查不到作品不猜标题，验证码/平台错误及网络错误只返回查询异常', async () => {
  const notFound = fixture({ row: { id: 999, title: '相同标题' } });
  const missing = (await readBilibiliPublicationStatuses(notFound.request, '111', [article]))[0];
  assert.equal(missing.receipt, undefined);
  const denied = fixture({ invalid: true });
  const error = (await readBilibiliPublicationStatuses(denied.request, '111', [article]))[0];
  assert.equal(error.receipt, undefined); assert.match(error.error, /暂不可读取/);
  const network = { get: async () => { throw new Error('cookie=private-value'); } };
  assert.ok(!(await readBilibiliPublicationStatuses(network, '111', [article]))[0].error.includes('private-value'));
});

test('按账号批量查询复用列表，不逐任务重复拉列表，视频数值ID亦可核对', async () => {
  const fake = fixture({ kind: 'video' });
  const targets = [video, { ...video, taskId: 'numeric', remoteId: '456' }];
  const results = await readBilibiliPublicationStatuses(fake.request, '111', targets);
  assert.ok(results.every(result => result.receipt?.status === 'published'));
  assert.equal(fake.calls.filter(call => call.url.includes('/archives')).length, 3);
});

test('核对使用无界面自有Profile并核验UID；不抢人工窗口，异常收尾释放自身锁', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'matrixark-status-')));
  const profiles = new LocalBrowserProfiles({ root, enabled: true, channel: 'msedge' });
  let loginUid = 111, closed = 0;
  const launches = [];
  profiles.launch = async (_directory, headless) => {
    launches.push(headless);
    const fake = fixture();
    const context = new EventEmitter();
    context.pages = () => [{ goto: async () => {} }];
    context.request = { get: async (url, options) => url.endsWith('/nav')
      ? { ok: () => true, json: async () => ({ code: 0, data: { isLogin: true, mid: loginUid, uname: 'Fixture' } }), dispose: async () => {} }
      : fake.request.get(url, options) };
    context.close = async () => { closed++; context.emit('close'); };
    return context;
  };
  t.after(async () => { await profiles.onModuleDestroy(); await rm(root, { recursive: true, force: true }); });
  const session = await profiles.open('ws', 'account', '111');
  await profiles.check('ws', session.id, async () => 'account');
  await assert.rejects(() => profiles.readPublicationStatuses('ws', 'account', '111', [article]), /正在使用/);
  assert.equal(closed, 0);
  await profiles.close('ws', session.id);
  const result = await profiles.readPublicationStatuses('ws', 'account', '111', [article]);
  assert.equal(result[0].receipt.status, 'published'); assert.equal(launches.at(-1), true);
  loginUid = 222;
  await assert.rejects(() => profiles.readPublicationStatuses('ws', 'account', '111', [article]), /UID 不一致/);
  loginUid = 111;
  assert.equal((await profiles.readPublicationStatuses('ws', 'account', '111', [article]))[0].receipt.status, 'published');
  assert.equal(closed, 4);
});

test('浏览器关闭抛错也要释放本地锁，状态核对与手动关闭都不会卡死后续操作', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'matrixark-status-')));
  const profiles = new LocalBrowserProfiles({ root, enabled: true, channel: 'msedge' });
  let closeError = false;
  profiles.launch = async () => {
    const fake = fixture();
    const context = new EventEmitter();
    context.pages = () => [{ goto: async () => {} }];
    context.request = { get: async (url, options) => url.endsWith('/nav')
      ? { ok: () => true, json: async () => ({ code: 0, data: { isLogin: true, mid: 111, uname: 'Fixture' } }), dispose: async () => {} }
      : fake.request.get(url, options) };
    // 浏览器进程已消失时 Playwright 的 close() 会拒绝；此时锁仍必须释放。
    context.close = async () => { if (closeError) throw new Error('browser already disconnected'); context.emit('close'); };
    return context;
  };
  t.after(async () => { await profiles.onModuleDestroy(); await rm(root, { recursive: true, force: true }); });
  const session = await profiles.open('ws', 'account', '111');
  await profiles.check('ws', session.id, async () => 'account');
  closeError = true;
  assert.equal((await profiles.close('ws', session.id)).opened, false);
  closeError = false;
  await profiles.open('ws', 'account', '111', session.id);
  await profiles.close('ws', session.id);
  closeError = true;
  assert.equal((await profiles.readPublicationStatuses('ws', 'account', '111', [article]))[0].receipt.status, 'published');
  closeError = false;
  assert.equal((await profiles.readPublicationStatuses('ws', 'account', '111', [article]))[0].receipt.status, 'published');
});
