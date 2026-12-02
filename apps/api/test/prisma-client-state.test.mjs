import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canReusePrismaClient } from '../scripts/prisma-client-state.mjs';

const generator = 'generator client { provider = "prisma-client-js" }\n';
const current = {
  schema: generator + 'model Item {\n  id String @id\n  note String @default("two words")\n}',
  generatedSchema: generator + 'model Item {\r\n  id   String @id\r\n  note String @default("two words")\r\n}',
  cliVersion: '6.19.3', packageVersion: '6.19.3', generatedVersion: '6.19.3',
  engine: Buffer.from('same library'), expectedEngine: Buffer.from('same library'),
};

test('排版和换行差异不触发 Windows 客户端重复生成', () => {
  assert.equal(canReusePrismaClient(current), true);
});

test('schema、字符串、标识符、版本或引擎变化时必须完整生成', () => {
  for (const patch of [
    { schema: current.schema.replace('String @id', 'Int @id') },
    { schema: current.schema.replace('two words', 'twowords') },
    { schema: current.schema.replace('id String', 'idString') },
    { schema: current.schema + '\nmodel Other { id String @id }' },
    { cliVersion: '6.20.0' }, { packageVersion: '6.20.0' }, { generatedVersion: '6.20.0' },
    { generatedVersion: undefined }, { engine: Buffer.from('older library') },
  ]) assert.equal(canReusePrismaClient({ ...current, ...patch }), false, JSON.stringify(patch));
});

test('字符串中的空格、URL 和注释标记不能被当作布局或注释移除', () => {
  const schema = generator + 'model Item { id String @id note String @default("https://example.test/a b/* literal */") }';
  assert.equal(canReusePrismaClient({ ...current, schema, generatedSchema: schema }), true);
  for (const replacement of ['https://example.test/ab/* literal */', 'https://example.test/a b']) {
    assert.equal(canReusePrismaClient({ ...current, schema, generatedSchema: schema.replace('https://example.test/a b/* literal */', replacement) }), false);
  }
});

test('自定义生成器配置不能套用默认 Windows 客户端复用规则', () => {
  for (const declaration of [
    'generator client { provider = "prisma-client-js" output = "../custom-client" }\n',
    'generator client { provider = "prisma-client-js" binaryTargets = ["native", "linux-musl"] }\n',
    generator + 'generator docs { provider = "custom-generator" }\n',
  ]) {
    const schema = current.schema.replace(generator, declaration);
    assert.equal(canReusePrismaClient({ ...current, schema, generatedSchema: schema }), false);
  }
});
