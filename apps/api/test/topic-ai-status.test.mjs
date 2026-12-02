import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const storage = await mkdtemp(join(await realpath(tmpdir()), 'matrixark-ai-status-'));
after(async () => {
  assert.equal(dirname(await realpath(storage)), await realpath(tmpdir()));
  await rm(storage, { recursive: true });
});
process.env.DATABASE_URL ??= 'postgresql://fixture@127.0.0.1/matrixark_ai_status_test';
process.env.STORAGE_LOCAL_DIR = storage;
const { TopicAiService } = await import('../dist/content/topic-ai.service.js');
const { encryptPlatformSecret } = await import('../dist/accounts/platform-app.js');

test('AI 状态只接受当前工作室可读的完整配置，不请求模型或回退成默认已配置', async t => {
  let setting = null;
  const service = new TopicAiService({ topicAiSetting: { findUnique: async ({ where }) => {
    assert.equal(where.workspaceId, 'workspace'); return setting;
  } } });
  t.mock.method(globalThis, 'fetch', () => assert.fail('状态查询不得调用模型或产生费用'));
  for (const row of [null, { provider: 'unknown' }, { provider: 'ollama', keyCiphertext: 'invalid' }]) {
    setting = row;
    const status = await service.status('workspace');
    assert.equal(status.provider, null); assert.equal(status.model, null);
    if (row?.provider === 'ollama') assert.match(status.configurationError, /重新保存/);
    if (row?.provider === 'unknown') assert.match(status.configurationError, /无法识别/);
  }
  const stored = (provider, data, workspace = 'workspace') => ({ provider,
    keyCiphertext: encryptPlatformSecret(['topic-ai', workspace, provider], JSON.stringify(data)) });
  for (const row of [
    stored('deepseek', { apiKey: '' }),
    stored('ollama', { apiKey: 'local' }, 'another-workspace'),
    stored('ollama', { apiKey: 'local', endpoint: 'http://example.test/v1/chat/completions' }),
  ]) {
    setting = row;
    const status = await service.status('workspace');
    assert.equal(status.provider, null); assert.equal(status.model, null);
  }
  setting = stored('ollama', { apiKey: 'local', model: 'saved-local-model' });
  assert.equal((await service.status('workspace')).model, 'saved-local-model');
  setting = stored('deepseek', { apiKey: 'fixture-secret', model: 'saved-cloud-model' });
  const status = await service.status('workspace');
  assert.equal(status.model, 'saved-cloud-model');
  assert.ok(!JSON.stringify(status).includes('fixture-secret'));
});

test('任务提示词按标签 upsert，仅列出本工作室并保持创建顺序，删除后不可再删', async t => {
  const rows = [];
  const db = {
    topicAiPrompt: {
      upsert: async ({ where, create, update }) => {
        assert.deepEqual(where, { workspaceId_label: { workspaceId: create.workspaceId, label: create.label } });
        const existing = rows.find((row) => row.workspaceId === create.workspaceId && row.label === create.label);
        if (existing) { existing.prompt = update.prompt; return existing; }
        const row = { id: String(rows.length + 1), workspaceId: create.workspaceId, label: create.label, prompt: update.prompt };
        rows.push(row);
        return row;
      },
      findMany: async ({ where, orderBy }) => {
        assert.deepEqual(orderBy, [{ createdAt: 'asc' }, { id: 'asc' }]);
        return rows.filter((row) => row.workspaceId === where.workspaceId);
      },
      deleteMany: async ({ where }) => {
        const index = rows.findIndex((row) => row.id === where.id && row.workspaceId === where.workspaceId);
        if (index === -1) return { count: 0 };
        rows.splice(index, 1);
        return { count: 1 };
      },
    },
  };
  const service = new TopicAiService(db);

  // 新任务：缺名称或提示词时由校验层拒绝，savePrompt 不落地无效数据。
  let list = await service.savePrompt('workspace', { label: 'b 站标题', prompt: '你是资深 B 站运营，只基于公开标题给 3 个选题点。' });
  assert.equal(list.length, 1); assert.equal(list[0].label, 'b 站标题');
  list = await service.savePrompt('workspace', { label: '小红书清单', prompt: '改成小红书清单型干货的结构。' });
  assert.deepEqual(list.map(({ label }) => label), ['b 站标题', '小红书清单']);

  // 同名任务是身份：更新提示词而不是新增。
  list = await service.savePrompt('workspace', { label: 'b 站标题', prompt: '新指令：优先给钩子。' });
  assert.equal(list.length, 2);
  assert.equal(list.find(({ label }) => label === 'b 站标题').prompt, '新指令：优先给钩子。');
  assert.deepEqual(list.map(({ label }) => label), ['b 站标题', '小红书清单']);

  // 另一个工作室互不可见。
  list = await service.savePrompt('other-workspace', { label: '别的任务', prompt: 'x' });
  assert.deepEqual(list.map(({ label }) => label), ['别的任务']);
  assert.deepEqual(rows.filter((row) => row.workspaceId === 'workspace').map(({ label }) => label), ['b 站标题', '小红书清单']);

  // 删除后再次删除（含跨工作室 id）抛 404。
  const target = rows[0];
  assert.deepEqual(await service.deletePrompt('workspace', target.id), { ok: true });
  await assert.rejects(() => service.deletePrompt('workspace', target.id), error => error.getStatus() === 404);
  await assert.rejects(() => service.deletePrompt('other-workspace', target.id), error => error.getStatus() === 404);
  assert.equal((await service.listPrompts('workspace')).length, 1);
});

test('自定义任务提示词只追加额外要求，内置 JSON 与引用契约仍然生效', async t => {
  const analysis = {
    relevance: 'high', judgment: '标题直接点明主题。',
    evidence: [{ field: 'title', quote: '标题' }],
    hook: null, angles: [], nextCheck: '查看评论区反馈。',
  };
  const writes = [];
  const setting = { provider: 'deepseek',
    keyCiphertext: encryptPlatformSecret(['topic-ai', 'workspace', 'deepseek'],
      JSON.stringify({ apiKey: 'fixture-secret', model: 'fixture-model' })) };
  const service = new TopicAiService({
    topicWork: {
      findMany: async () => [],
      findFirst: async () => ({ description: '标题\n摘要内容', platform: 'bilibili', mediaType: 'text',
        publishedOn: null, views: 10, likes: 1, comments: 0, matches: [] }),
    },
    topicAiSetting: { findUnique: async () => setting },
    topicAiPrompt: { findUnique: async () => ({ prompt: '只补充一个标题角度' }) },
    topicAiAnalysis: {
      findUnique: async () => null,
      createMany: async ({ data }) => { writes.push(data); return { count: 1 }; },
      findUniqueOrThrow: async () => ({ id: 'analysis', goal: '目标', model: 'fixture-model', analysis, createdAt: new Date() }),
    },
  });
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return { ok: () => true, json: async () => ({ choices: [{ finish_reason: 'stop',
      message: { content: JSON.stringify(analysis) } }] }) };
  });

  const result = await service.analyze('workspace', 'work', 'user', '目标', '任务');
  assert.equal(result.ok, true);
  assert.equal(bodies.length, 1);
  assert.match(bodies[0].messages[0].content, /完整 JSON 字段/);
  assert.match(bodies[0].messages[0].content, /只补充一个标题角度/);
  assert.equal(writes.length, 1);
});
