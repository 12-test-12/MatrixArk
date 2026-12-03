import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { publishBilibiliDraft, BILIBILI_ARTICLE_EDIT_URL } from '../dist/accounts/bilibili-browser-prefill.js';

test('浏览器投稿输入：滚动 iframe 中的可信鼠标事件，以及遮挡后禁止 DOM 补投', { timeout: 60_000 }, async t => {
  const browser = await chromium.launch({ headless: true,
    ...(process.env.MATRIXARK_E2E_CHANNEL ? { channel: process.env.MATRIXARK_E2E_CHANNEL } : {}) });
  t.after(() => browser.close());
  for (const blocked of [false, true]) await t.test(blocked ? '遮挡时保留窗口且不绕过遮挡' : '自动滚动后只发送一次可信点击', async t => {
    const context = await browser.newContext({ viewport: { width: 900, height: 650 }, serviceWorkers: 'block' });
    t.after(() => context.close());
    const requests = [];
    await context.route('**/*', route => { requests.push(route.request().url()); return route.abort(); });
    const page = await context.newPage();
    const responses = new EventEmitter();
    await page.exposeFunction('reportFixtureSubmit', trusted => responses.emit('response', {
      url: () => 'https://api.bilibili.com/x/article/creative/article/submit',
      request: () => ({ method: () => 'POST' }), json: async () => ({ code: trusted ? 0 : -400, data: { id: 123 } }),
    }));
    // 纯本机 srcdoc 页面，不导航到 B 站；编辑器只模拟文章数据，鼠标事件由真实浏览器生成。
    const inner = `<textarea class="title-input__inner"></textarea><div class="ProseMirror" contenteditable="true"></div>
      <div style="height:1100px"></div><button style="margin:12px 40px">发布</button>
      <script>
      const editor = document.querySelector('.ProseMirror');
      let doc = {type:'doc', content:[]};
      editor.editor = { commands: { setContent(value) { doc = value; editor.textContent = 'fixture'; return true; } }, getJSON: () => doc };
      window.inputEvents = [];
      const button = document.querySelector('button');
      for (const type of ['mousedown','mouseup','click']) button.addEventListener(type, event => {
        window.inputEvents.push({type, trusted:event.isTrusted});
        if (type === 'click') window.top.reportFixtureSubmit(event.isTrusted);
      });
      </script>`;
    const fixture = {
      goto: async url => {
        assert.equal(url, BILIBILI_ARTICLE_EDIT_URL);
        await page.setContent('<div style="height:900px"></div><iframe style="width:650px;height:260px"></iframe>');
        await page.locator('iframe').evaluate((frame, html) => { frame.srcdoc = html; }, inner);
        await page.frameLocator('iframe').locator('.ProseMirror').waitFor();
      },
      locator: selector => page.locator(selector), frames: () => page.frames(),
      on: (...args) => responses.on(...args), off: (...args) => responses.off(...args),
      waitForTimeout: ms => page.waitForTimeout(ms),
    };
    const result = await publishBilibiliDraft(fixture, {
      taskId: 'local-input-fixture', kind: 'article', title: '测试标题', body: '测试正文', tags: [], imagePaths: [],
    }, { beforeSubmit: async () => {
      if (blocked) await page.frameLocator('iframe').locator('body').evaluate(body => {
        const cover = document.createElement('div');
        cover.style.cssText = 'position:fixed;inset:0;z-index:9999;background:white';
        body.appendChild(cover);
      });
      return true;
    } });
    const input = await page.frameLocator('iframe').locator('body').evaluate(() => window.inputEvents);
    if (blocked) {
      assert.equal(result.status, 'unknown');
      assert.equal(result.manualRequired, true);
      assert.deepEqual(input, [], '遮挡时既不 force 点击，也不通过 DOM 点击补投');
    } else {
      assert.equal(result.status, 'submitted', result.message);
      assert.deepEqual(input, ['mousedown', 'mouseup', 'click'].map(type => ({ type, trusted: true })));
    }
    assert.deepEqual(requests, [], '浏览器输入回归不得向平台发出真实请求');
    assert.equal(responses.listenerCount('response'), 0);
  });
});
