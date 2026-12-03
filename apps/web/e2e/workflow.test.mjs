import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { mockWorkspace, scope, workspaceId } from './fixture.mjs';

// 复用 API 已安装的 Playwright；不为同一浏览器再增加一份测试依赖。
const { chromium } = createRequire(new URL('../../api/package.json', import.meta.url))('playwright-core');
let browser;
before(async () => {
  browser = await chromium.launch({ headless: true, ...(process.env.MATRIXARK_E2E_CHANNEL ? { channel: process.env.MATRIXARK_E2E_CHANNEL } : {}) });
});
after(async () => { await browser?.close(); });

async function fixture(t, options) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', serviceWorkers: 'block' });
  await context.tracing.start({ screenshots: true, snapshots: true });
  const api = await mockWorkspace(context, options);
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors = [];
  let passed = false;
  page.on('pageerror', error => errors.push(error.message));
  t.after(async () => {
    try {
      if (!passed) {
        const directory = resolve('test-results/browser');
        await mkdir(directory, { recursive: true });
        const name = t.name.replace(/[^a-z0-9-]/gi, '-');
        await page.screenshot({ path: resolve(directory, `${name}.png`), fullPage: true });
        await context.tracing.stop({ path: resolve(directory, `${name}.zip`) });
      } else await context.tracing.stop();
    } finally { await context.close(); }
  });
  return { page, ...api, assertHealthy() { assert.deepEqual(errors, [], '浏览器不得抛出未捕获异常'); assert.deepEqual(api.unexpected, [], '模拟接口不能掩盖契约变化'); passed = true; } };
}

test('owner-creates-reviews-schedules-and-records-a-manual-task', { timeout: 120_000 }, async t => {
  const f = await fixture(t);
  const { page } = f;
  await page.addInitScript(({ workspaceId }) => {
    if (!localStorage.getItem('matrixark-navigation:owner-fixture')) {
      localStorage.setItem('matrixark-navigation:owner-fixture', JSON.stringify({ workspaceId, locations: { [workspaceId]: { section: 'manuscripts' } } }));
    }
  }, { workspaceId });
  await page.goto(process.env.MATRIXARK_E2E_BASE_URL);
  await page.getByRole('button', { name: '登录工作台', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('邮箱', { exact: true }).fill('owner@example.test');
  await dialog.getByLabel('密码', { exact: true }).fill('browser-fixture-password');
  await dialog.getByRole('button', { name: '登录', exact: true }).click();
  await page.getByRole('navigation').getByRole('button', { name: '原稿与审核', exact: true }).click();
  await page.getByRole('button', { name: '新建原稿', exact: true }).first().click();
  await page.getByLabel('标题', { exact: true }).fill('浏览器关键流程回归稿件');
  await page.getByLabel('正文', { exact: true }).fill('这是一篇只存在于模拟 API 中的回归稿件，用于验证审核、排期与回填流程。');
  await page.getByRole('button', { name: '创建原稿', exact: true }).click();
  await page.getByLabel('上传原稿配图').setInputFiles({ name: 'cover.png', mimeType: 'image/png', buffer: f.png });
  await page.getByRole('button', { name: '查看完整图片：cover.png', exact: true }).waitFor();
  await page.getByRole('button', { name: '生成小红书版本', exact: true }).click();
  await page.getByRole('button', { name: '移除原稿图片：cover.png', exact: true }).click();
  const removeDialog = page.getByRole('dialog', { name: '移除原稿图片？', exact: true });
  await removeDialog.getByRole('button', { name: '取消', exact: true }).click();
  assert.equal(f.manuscript().assets.length, 1);
  await page.getByRole('button', { name: '移除原稿图片：cover.png', exact: true }).click();
  await removeDialog.getByRole('button', { name: '确认移除图片', exact: true }).click();
  await page.getByText('暂无配图。小红书图文至少需要 1 张。', { exact: true }).waitFor();
  assert.equal(f.manuscript().assets.length, 0);
  assert.equal(f.manuscript().variants[0].assets.length, 1, '已生成版本继续保留图片快照');
  await page.getByRole('button', { name: '确认人工审核', exact: true }).click();
  await page.getByText('人工审核通过 ·', { exact: false }).waitFor();
  await page.getByRole('checkbox', { name: /回归测试账号/ }).check();
  await page.getByRole('button', { name: '为 1 个账号排期', exact: true }).click();
  await page.getByRole('heading', { name: '发布任务', exact: true }).waitFor();
  assert.equal(f.task().status, 'scheduled');
  assert.equal(f.calls.filter(call => call.method === 'POST' && call.path === scope + '/tasks').length, 1);

  // 到点交接由 Worker 的数据库集成测试覆盖；这里模拟其已完成交接的 API 快照。
  f.handoff();
  await page.getByRole('button', { name: '刷新任务', exact: true }).click();
  await page.getByRole('heading', { name: '回填发布结果', exact: true }).waitFor();
  await page.getByRole('heading', { name: /已审交接包/ }).waitFor();
  await page.getByLabel('作品链接或分享文案').fill('https://www.xiaohongshu.com/explore/0123456789abcdef01234567');
  await page.getByRole('button', { name: '保存回填结果', exact: true }).click();
  await page.getByRole('link', { name: '打开作品', exact: true }).waitFor();
  assert.equal(f.task().status, 'published');
  assert.equal(f.task().result.remoteUrl, 'https://www.xiaohongshu.com/explore/0123456789abcdef01234567');
  await page.reload();
  await page.getByRole('heading', { name: '发布任务', exact: true }).waitFor();
  await page.getByRole('link', { name: '打开作品', exact: true }).waitFor();
  f.assertHealthy();
});

test('operator-can-read-own-handoff-but-cannot-create-or-review', { timeout: 60_000 }, async t => {
  const f = await fixture(t, { role: 'operator', loggedIn: true, seeded: true });
  await f.page.goto(process.env.MATRIXARK_E2E_BASE_URL);
  await f.page.getByRole('heading', { name: '回填发布结果', exact: true }).waitFor();
  await f.page.getByRole('heading', { name: /已审交接包/ }).waitFor();
  await f.page.getByRole('navigation').getByRole('button', { name: '原稿与审核', exact: true }).click();
  await f.page.getByRole('heading', { name: '原稿与审核', exact: true }).waitFor();
  assert.equal(await f.page.getByRole('button', { name: '新建原稿', exact: true }).count(), 0);
  assert.equal(await f.page.getByRole('button', { name: '确认人工审核', exact: true }).count(), 0);
  assert.equal(await f.page.getByRole('button', { name: /^移除原稿图片：/ }).count(), 0);
  assert.ok(f.calls.some(call => call.path.endsWith('/handoff')));
  f.assertHealthy();
});

test('archive-confirmation-keeps-long-target-within-dialog', { timeout: 60_000 }, async t => {
  const f = await fixture(t, { loggedIn: true });
  const { page } = f;
  await page.addInitScript(({ workspaceId }) => {
    localStorage.setItem('matrixark-navigation:owner-fixture', JSON.stringify({ workspaceId, locations: { [workspaceId]: { section: 'manuscripts' } } }));
  }, { workspaceId });
  await page.goto(process.env.MATRIXARK_E2E_BASE_URL);
  await page.getByRole('heading', { name: '原稿与审核', exact: true }).waitFor();
  await page.getByRole('button', { name: '新建原稿', exact: true }).first().click();
  await page.getByLabel('标题', { exact: true }).fill('1'.repeat(200));
  await page.getByLabel('正文', { exact: true }).fill('仅存在于模拟 API 中的弹窗布局测试稿。');
  await page.getByRole('button', { name: '创建原稿', exact: true }).click();
  for (const viewport of [{ width: 1584, height: 960 }, { width: 390, height: 844 }, { width: 390, height: 400 }]) {
    await page.setViewportSize(viewport);
    await page.getByRole('button', { name: '归档稿件', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '归档当前原稿？', exact: true });
    await dialog.waitFor();
    await page.waitForFunction(() => document.querySelector('dialog.confirm-dialog')?.getAnimations({ subtree: true }).every(animation => animation.playState === 'finished'));
    const layout = await dialog.evaluate(element => {
      const rect = element.getBoundingClientRect();
      return {
        width: element.clientWidth, scrollWidth: element.scrollWidth, scrollLeft: element.scrollLeft,
        contained: ['.confirm-head', '.confirm-title', '.confirm-body', '.confirm-footer'].every(selector => {
          const child = element.querySelector(selector).getBoundingClientRect();
          return child.left >= rect.left && child.right <= rect.right;
        }),
      };
    });
    assert.ok(layout.scrollWidth <= layout.width + 1 && layout.scrollLeft === 0 && layout.contained,
      `弹窗不应横向溢出或被焦点滚动裁切：${JSON.stringify({ viewport, ...layout })}`);
    await mkdir(resolve('test-results/browser'), { recursive: true });
    await dialog.screenshot({ path: resolve(`test-results/browser/confirm-fixed-${viewport.width}x${viewport.height}.png`) });
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
  }
  assert.equal(f.calls.some(call => call.method === 'DELETE'), false, '取消不能触发归档');
  f.assertHealthy();
});

test('topic-ai-card-distinguishes-saved-settings-from-model-readiness', { timeout: 60_000 }, async t => {
  for (const scenario of [
    { label: '待配置', aiStatus: { provider: null, model: null } },
    { label: '待配置', aiStatus: { provider: null, model: null, configurationError: '配置不可读取，请重新保存' } },
    { label: '已保存配置', aiStatus: { provider: 'ollama', model: 'qwen2.5:7b', isLocal: true } },
    { label: '读取失败', aiStatusError: true },
  ]) {
    const f = await fixture(t, { loggedIn: true, ...scenario });
    await f.page.addInitScript(({ workspaceId }) => {
      localStorage.setItem('matrixark-navigation:owner-fixture', JSON.stringify({ workspaceId, locations: { [workspaceId]: { section: 'topics' } } }));
    }, { workspaceId });
    await f.page.goto(process.env.MATRIXARK_E2E_BASE_URL);
    const card = f.page.locator('.stat-card').filter({ has: f.page.getByText('AI 拆解模型', { exact: true }) });
    await card.getByText(scenario.label, { exact: true }).waitFor();
    assert.ok(!(await card.innerText()).includes('已就绪'));
    if (scenario.aiStatus?.provider) await card.getByText(/连接测试确认/).waitFor();
    else assert.ok(!(await card.innerText()).includes('qwen2.5:7b'), '无配置或失败时不能展示默认模型');
    await mkdir(resolve('test-results/browser'), { recursive: true });
    await card.screenshot({ path: resolve(`test-results/browser/ai-status-${scenario.label}.png`) });
    f.assertHealthy();
  }
});

test('task-list-service-failure-is-visible-and-retry-recovers', { timeout: 60_000 }, async t => {
  const f = await fixture(t, { loggedIn: true, seeded: true });
  // 从已保存的导航恢复到任务页，覆盖刷新恢复后的首次加载失败。
  await f.page.addInitScript(({ workspaceId }) => {
    localStorage.setItem('matrixark-navigation:owner-fixture', JSON.stringify({ workspaceId, locations: { [workspaceId]: { section: 'tasks', itemId: 'task-fixture' } } }));
  }, { workspaceId });
  f.failTaskList(true);
  await f.page.goto(process.env.MATRIXARK_E2E_BASE_URL);
  await f.page.getByText('回归模拟：任务服务暂时不可用', { exact: true }).waitFor();
  f.failTaskList(false);
  await f.page.getByRole('button', { name: '重试加载', exact: true }).click();
  await f.page.getByRole('heading', { name: '回填发布结果', exact: true }).waitFor();
  f.assertHealthy();
});

test('unassigned-operator-does-not-request-sensitive-task-materials', { timeout: 60_000 }, async t => {
  const f = await fixture(t, { role: 'operator', loggedIn: true, seeded: true, assigned: false });
  await f.page.goto(process.env.MATRIXARK_E2E_BASE_URL);
  await f.page.getByRole('heading', { name: '任务分工', exact: true }).waitFor();
  assert.equal(await f.page.getByRole('heading', { name: '已审交接包', exact: true }).count(), 0);
  assert.equal(await f.page.getByRole('heading', { name: '回填发布结果', exact: true }).count(), 0);
  assert.equal(f.calls.filter(call => /\/(handoff|browser|evidence)$/.test(call.path)).length, 0);
  f.assertHealthy();
});

test('browser-busy-task-remains-scheduled-and-shows-waiting-without-error-alert', { timeout: 60_000 }, async t => {
  const f = await fixture(t, { loggedIn: true, seeded: true });
  const waiting = '等待本机浏览器空闲，释放后将自动继续';
  Object.assign(f.task(), { status: 'scheduled', handedOffAt: null, executionChannel: null,
    selectedMode: 'browser_auto', browserWaiting: true, lastError: waiting });
  await f.page.addInitScript(({ workspaceId }) => {
    localStorage.setItem('matrixark-navigation:owner-fixture', JSON.stringify({ workspaceId, locations: { [workspaceId]: { section: 'tasks', itemId: 'task-fixture' } } }));
  }, { workspaceId });
  await f.page.goto(process.env.MATRIXARK_E2E_BASE_URL);
  await f.page.getByText(waiting, { exact: true }).waitFor();
  assert.equal(await f.page.getByRole('alert').filter({ hasText: waiting }).count(), 0);
  assert.equal(f.calls.filter(call => call.method === 'POST' && /\/browser/.test(call.path)).length, 0);
  assert.equal(f.task().status, 'scheduled');
  f.assertHealthy();
});

test('unknown-browser-task-opens-bound-draft-and-keeps-manual-verification-window', { timeout: 60_000 }, async t => {
  const f = await fixture(t, { loggedIn: true, seeded: true });
  Object.assign(f.task(), { status: 'unknown', handedOffAt: null, executionChannel: 'browser', selectedMode: 'browser_auto' });
  const draftUrl = 'https://member.bilibili.com/platform/upload/text/new-edit?aid=123456';
  let opened = false;
  const opens = [];
  await f.page.context().route(`**${scope}/tasks/task-fixture/browser`, async route => {
    if (route.request().method() === 'POST') {
      opens.push(route.request().postDataJSON());
      opened = true;
      return route.fulfill({ json: { sessionId: 'session-fixture', targetUrl: draftUrl, filled: [], manualSteps: [] } });
    }
    return route.fulfill({ json: { enabled: true, opened, managedByWorker: opened, draftUrl: opened ? draftUrl : null,
      filled: [], manualSteps: [], capture: null, manualRequired: true } });
  });
  await f.page.addInitScript(({ workspaceId }) => {
    localStorage.setItem('matrixark-navigation:owner-fixture', JSON.stringify({ workspaceId, locations: { [workspaceId]: { section: 'tasks', itemId: 'task-fixture' } } }));
  }, { workspaceId });
  await f.page.goto(process.env.MATRIXARK_E2E_BASE_URL);
  await f.page.getByRole('heading', { name: '原草稿与人工处理', exact: true }).waitFor();
  assert.deepEqual(opens, [], '打开任务详情不能自动新建草稿或投稿');
  await f.page.getByLabel('已有草稿编辑链接（选填）', { exact: true }).fill(draftUrl);
  await f.page.getByRole('button', { name: '打开原草稿核对（不重新预填）', exact: true }).click();
  await f.page.getByText('Worker 已保留浏览器，请直接在原窗口查看验证并核对结果。处理完后关闭窗口，其他排队任务才能继续使用浏览器。', { exact: true }).waitFor();
  assert.deepEqual(opens, [{ draftUrl }]);
  assert.equal(f.task().status, 'unknown', '打开草稿不能把待核实任务标成发布成功');
  assert.equal(await f.page.getByRole('button', { name: '关闭任务浏览器', exact: true }).count(), 0);
  await mkdir(resolve('test-results/browser'), { recursive: true });
  await f.page.screenshot({ path: resolve('test-results/browser/original-draft-review.png'), fullPage: true });
  f.assertHealthy();
});

test('draft-only-verification-enables-rescheduling-the-original-task', { timeout: 60_000 }, async t => {
  const f = await fixture(t, { loggedIn: true, seeded: true });
  Object.assign(f.task(), { status: 'unknown', handedOffAt: null, executionChannel: 'manual', selectedMode: 'browser_auto' });
  Object.assign(f.task().account, { platform: 'bilibili' });
  Object.assign(f.task().variant, { platform: 'bilibili' });
  const actions = [];
  await f.page.context().route(`**${scope}/tasks/task-fixture/browser`, route => route.fulfill({ json: {
    enabled: true, opened: false, draftUrl: 'https://member.bilibili.com/platform/upload/text/new-edit?aid=123456',
    filled: [], manualSteps: [], capture: null, manualRequired: true,
  } }));
  for (const action of ['verify', 'retry']) await f.page.context().route(`**${scope}/tasks/task-fixture/${action}`, route => {
    const body = route.request().postDataJSON();
    actions.push({ action, body });
    if (action === 'verify') f.task().status = 'verified';
    else {
      assert.equal(f.task().status, 'verified');
      Object.assign(f.task(), { status: 'scheduled', scheduledAt: body.scheduledAt });
    }
    return route.fulfill({ json: f.task() });
  });
  await f.page.addInitScript(({ workspaceId }) => {
    localStorage.setItem('matrixark-navigation:owner-fixture', JSON.stringify({ workspaceId, locations: { [workspaceId]: { section: 'tasks', itemId: 'task-fixture' } } }));
  }, { workspaceId });
  await f.page.goto(process.env.MATRIXARK_E2E_BASE_URL);
  await f.page.getByRole('button', { name: '重新排期重试', exact: true }).waitFor();
  await f.page.getByRole('button', { name: '核对发布结果', exact: true }).click();
  await f.page.getByLabel('核对结论').selectOption('not_received');
  await f.page.getByLabel('已核对原草稿与已审版本一致（含图片、封面），允许下次排期复用').check();
  await f.page.getByLabel('核对依据', { exact: true }).fill('确认仅在草稿中，审核中和已发布无该稿，原草稿内容一致');
  await f.page.getByRole('button', { name: '确认核对发布结果', exact: true }).click();
  await f.page.getByRole('button', { name: '重新排期重试', exact: true }).click();
  await f.page.getByRole('button', { name: '确认重新排期重试', exact: true }).click();
  await f.page.getByText('到计划时间后，系统将通过本机浏览器自动填写并提交已审版本；提交成功后仍需核对平台审核与发布状态。', { exact: true }).waitFor();
  assert.equal(actions[0].body.outcome, 'not_received');
  assert.equal(actions[0].body.draftConfirmed, true);
  assert.equal(actions[1].action, 'retry');
  assert.ok(new Date(actions[1].body.scheduledAt) > new Date());
  assert.equal(f.task().status, 'scheduled');
  assert.equal(f.calls.filter(call => call.method === 'POST' && call.path.endsWith('/tasks')).length, 0, '重排不创建新任务');
  f.assertHealthy();
});

test('task-selection-survives-list-refresh-and-page-reload', { timeout: 60_000 }, async t => {
  const f = await fixture(t, { loggedIn: true, seeded: true });
  Object.assign(f.task(), { status: 'scheduled', handedOffAt: null, executionChannel: null });
  const second = structuredClone(f.task());
  second.id = 'task-second';
  second.variant.title = '需要保持选中的第二条任务';
  let includeSecond = true;
  await f.page.context().route(`**${scope}/tasks?*`, route => route.fulfill({ json: {
    items: includeSecond ? [f.task(), second] : [f.task()], nextCursor: null,
  } }));
  await f.page.context().route(`**${scope}/tasks/task-second`, route => route.fulfill({ json: second }));
  await f.page.addInitScript(({ workspaceId }) => {
    if (!localStorage.getItem('matrixark-navigation:owner-fixture')) localStorage.setItem('matrixark-navigation:owner-fixture',
      JSON.stringify({ workspaceId, locations: { [workspaceId]: { section: 'tasks', itemId: 'task-fixture' } } }));
  }, { workspaceId });
  await f.page.goto(process.env.MATRIXARK_E2E_BASE_URL);
  await f.page.getByRole('button').filter({ hasText: second.variant.title }).click();
  await f.page.getByRole('heading', { name: second.variant.title, exact: true }).waitFor();
  await f.page.waitForFunction(({ workspaceId }) => JSON.parse(localStorage.getItem('matrixark-navigation:owner-fixture'))
    ?.locations?.[workspaceId]?.itemId === 'task-second', { workspaceId });
  includeSecond = false;
  await f.page.getByRole('button', { name: '刷新任务', exact: true }).click();
  await f.page.getByRole('button').filter({ hasText: second.variant.title }).waitFor({ state: 'hidden' });
  assert.equal(await f.page.getByRole('heading', { name: second.variant.title, exact: true }).count(), 1,
    '当前任务不在列表页中时，刷新仍保留它的详情');
  await f.page.reload();
  await f.page.getByRole('heading', { name: second.variant.title, exact: true }).waitFor();
  assert.equal(await f.page.getByRole('heading', { name: f.task().variant.title, exact: true }).count(), 0);
  f.assertHealthy();
});

test('unknown-task-can-verify-and-reschedule-without-losing-a-partial-success', { timeout: 60_000 }, async t => {
  const f = await fixture(t, { loggedIn: true, seeded: true });
  Object.assign(f.task(), { status: 'unknown', handedOffAt: null, executionChannel: 'manual', selectedMode: 'browser_auto' });
  const actions = [];
  let retries = 0;
  await f.page.context().route(`**${scope}/tasks/task-fixture/browser`, route => route.fulfill({ json: {
    enabled: true, opened: false, filled: [], manualSteps: [], capture: null,
  } }));
  for (const action of ['verify', 'retry']) await f.page.context().route(`**${scope}/tasks/task-fixture/${action}`, route => {
    const body = route.request().postDataJSON();
    actions.push({ action, body });
    if (action === 'verify') f.task().status = 'verified';
    else if (++retries === 1) return route.fulfill({ status: 503, json: { message: '模拟排期保存失败，请重试' } });
    else Object.assign(f.task(), { status: 'scheduled', scheduledAt: body.scheduledAt });
    return route.fulfill({ json: f.task() });
  });
  await f.page.addInitScript(({ workspaceId }) => {
    localStorage.setItem('matrixark-navigation:owner-fixture', JSON.stringify({ workspaceId, locations: {
      [workspaceId]: { section: 'tasks', itemId: 'task-fixture' },
    } }));
  }, { workspaceId });
  await f.page.goto(process.env.MATRIXARK_E2E_BASE_URL);
  await f.page.getByRole('button', { name: '重新排期重试', exact: true }).click();
  await f.page.getByLabel('核对依据', { exact: true }).fill('已确认只有草稿，没有审核中或已发布记录');
  await f.page.getByLabel('已核对原草稿与已审版本一致（含图片、封面），允许下次排期复用').check();
  await f.page.getByRole('button', { name: '确认重新排期重试', exact: true }).click();
  await f.page.getByRole('alert').filter({ hasText: '模拟排期保存失败，请重试' }).waitFor();
  await f.page.getByRole('button', { name: '刷新任务', exact: true }).click();
  // 详情轮询读到 verified 后，重排表单及错误仍须保留。
  await f.page.waitForResponse(response => response.url().endsWith(`${scope}/tasks/task-fixture`) && response.request().method() === 'GET');
  await f.page.getByRole('button', { name: '确认重新排期重试', exact: true }).click();
  await f.page.getByText('到计划时间后，系统将通过本机浏览器自动填写并提交已审版本；提交成功后仍需核对平台审核与发布状态。', { exact: true }).waitFor();
  assert.deepEqual(actions.map(({ action }) => action), ['verify', 'retry', 'retry']);
  assert.equal(actions[0].body.draftConfirmed, true);
  assert.equal(actions[0].body.outcome, 'not_received');
  assert.equal(f.task().status, 'scheduled');
  f.assertHealthy();
});
