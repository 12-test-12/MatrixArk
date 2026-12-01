import 'reflect-metadata';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
process.env.DATABASE_URL = 'postgresql://fixture@127.0.0.1/matrixark_auth_test';
process.env.REGISTRATION_ENABLED = 'true';
process.env.API_TRUSTED_PROXIES = '';
const { AuthLimitsService } = await import('../dist/auth/auth-limits.service.js');
const { AuthController } = await import('../dist/auth/auth.controller.js');
const { hashPassword } = await import('../dist/auth/password.js');
const { config } = await import('../dist/config.js');
const { PrismaService } = await import('../dist/prisma/prisma.service.js');
const { SessionService } = await import('../dist/auth/session.service.js');
const { WorkspacesService } = await import('../dist/workspaces/workspaces.service.js');
const { Prisma } = await import('@prisma/client');

function response() {
  return { headers: {}, setHeader(key, value) { this.headers[key.toLowerCase()] = value; }, cookie() {} };
}
function limited(run, res, seconds) {
  assert.throws(run, error => error.getStatus() === 429 && error.getResponse().retryAfterSeconds === seconds);
  assert.equal(res.headers['retry-after'], String(seconds));
}

test('来源登录/注册分别限流，IPv4 映射地址共享额度，窗口到期恢复', () => {
  const service = new AuthLimitsService(), res = response();
  let now = 0;
  service.now = () => now;
  for (let index = 0; index < 30; index++) service.request('login', '127.0.0.1', res);
  limited(() => service.request('login', '::ffff:127.0.0.1', res), res, 60);
  service.request('login', '192.0.2.1', res);
  for (let index = 0; index < 20; index++) service.request('register', '127.0.0.1', res);
  limited(() => service.request('register', '127.0.0.1', res), res, 900);
  now = 60_000;
  service.request('login', '127.0.0.1', res);
  now = 900_000;
  service.request('register', '127.0.0.1', res);
});

test('同一邮箱连续失败五次冷却一分钟，成功登录清除失败计数且不重置来源额度', () => {
  const service = new AuthLimitsService(), res = response();
  let now = 0;
  service.now = () => now;
  for (let index = 0; index < 5; index++) service.beginLogin('User@example.test', res)(false);
  limited(() => service.beginLogin(' user@EXAMPLE.test ', res), res, 60);
  service.beginLogin('another@example.test', res)(true);
  now = 60_000;
  for (let index = 0; index < 4; index++) service.beginLogin('user@example.test', res)(false);
  service.beginLogin('user@example.test', res)(true);
  for (let index = 0; index < 4; index++) service.beginLogin('user@example.test', res)(false);
  const done = service.beginLogin('user@example.test', res);
  limited(() => service.beginLogin('user@example.test', res), res, 1);
  done(undefined); // 数据库异常不应记为密码失败，也不能留下永久“处理中”。
  service.beginLogin('user@example.test', res)(true);
  for (let index = 0; index < 30; index++) service.request('login', '192.0.2.1', res);
  service.beginLogin('user@example.test', res)(true);
  limited(() => service.request('login', '192.0.2.1', res), res, 60);
});

test('失败记录过期清理、总量有界，达到上限时保留有效限制而非逐出绕过', () => {
  const service = new AuthLimitsService(), res = response();
  let now = 0;
  service.now = () => now;
  for (let index = 0; index < 10_000; index++) service.beginLogin(`${index}@example.test`, res)(false);
  assert.equal(service.buckets.size, 10_000);
  limited(() => service.beginLogin('extra@example.test', res), res, 60);
  service.beginLogin('0@example.test', res)(false);
  now = 900_000;
  service.beginLogin('extra@example.test', res)(false);
  assert.equal(service.buckets.size, 1);
});

test('注册默认开放，可通过配置关闭；拒绝非法注册开关及可信代理配置', () => {
  const run = (env) => spawnSync(process.execPath, ['-e', "const c=require('./apps/api/dist/config.js').config;console.log(JSON.stringify({registrationEnabled:c.registrationEnabled,trustedProxies:c.trustedProxies}))"], {
    cwd: new URL('../../..', import.meta.url), encoding: 'utf8',
    env: { ...process.env, REGISTRATION_ENABLED: '', ...env },
  });
  const enabled = run({ REGISTRATION_ENABLED: 'true', API_TRUSTED_PROXIES: '127.0.0.1/32,::1/128' });
  assert.equal(enabled.status, 0);
  assert.equal(JSON.parse(enabled.stdout).registrationEnabled, true);
  assert.deepEqual(JSON.parse(enabled.stdout).trustedProxies, ['127.0.0.1/32', '::1/128']);
  const defaults = spawnSync(process.execPath, ['-e', "delete process.env.REGISTRATION_ENABLED;console.log(require('./apps/api/dist/config.js').config.registrationEnabled)"], {
    cwd: new URL('../../..', import.meta.url), env: process.env, encoding: 'utf8',
  });
  assert.equal(defaults.status, 0);
  assert.equal(defaults.stdout.trim(), 'true');
  for (const value of ['true', '1', '127.0.0.1/33', '::1/129', '127.0.0.1/24/extra']) {
    assert.notEqual(run({ API_TRUSTED_PROXIES: value }).status, 0);
  }
  assert.notEqual(run({ REGISTRATION_ENABLED: 'sometimes' }).status, 0);
  assert.equal(JSON.parse(run({ REGISTRATION_ENABLED: 'false' }).stdout).registrationEnabled, false);
});

test('HTTP 入口忽略不可信转发头；显式可信代理按最近不可信来源分流，返回 Retry-After', async (t) => {
  class FixtureModule {}
  Module({ controllers: [AuthController], providers: [AuthLimitsService,
    { provide: PrismaService, useValue: {} }, { provide: SessionService, useValue: {} },
    { provide: WorkspacesService, useValue: {} },
  ] })(FixtureModule);
  const app = await NestFactory.create(FixtureModule, { logger: false });
  t.after(() => app.close());
  app.setGlobalPrefix('api');
  const express = app.getHttpAdapter().getInstance();
  express.set('trust proxy', false);
  await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${app.getHttpServer().address().port}/api/auth`;
  const options = await fetch(base + '/options');
  assert.equal(options.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await options.json(), { registrationEnabled: true });
  const attempt = async (ip) => {
    const response = await fetch(base + '/login', { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': ip }, body: '{}' });
    const data = await response.json();
    return { response, data };
  };
  for (let index = 0; index < 30; index++) assert.equal((await attempt(`192.0.2.${index + 1}`)).response.status, 400);
  const blocked = await attempt('198.51.100.1');
  assert.equal(blocked.response.status, 429, '伪造转发头不能刷新直连来源额度');
  assert.ok(Number(blocked.response.headers.get('retry-after')) > 0);
  assert.equal(blocked.response.headers.get('cache-control'), 'no-store');
  assert.ok(blocked.data.retryAfterSeconds > 0);
  app.get(AuthLimitsService).buckets.clear();
  express.set('trust proxy', ['127.0.0.1/32']);
  for (let index = 0; index < 30; index++) assert.equal((await attempt('198.51.100.8')).response.status, 400);
  assert.equal((await attempt('203.0.113.5, 198.51.100.8')).response.status, 429,
    '从右向左取最近不可信来源，不能直接取用户可伪造的最左值');
  assert.equal((await attempt('198.51.100.9')).response.status, 400, '其他来源仍有独立额度');
});

test('关闭注册拒绝写库但已有用户仍可登录，数据库异常释放账号处理中状态', async () => {
  const hash = await hashPassword('fixture-password');
  let reads = 0;
  const prisma = { user: { findUnique: async () => { reads++; return { id: 'user', email: 'user@example.test', name: 'User', passwordHash: hash }; } } };
  const sessions = { create: async () => ({ token: 'fixture', expiresAt: new Date() }), workspacesOf: async () => [] };
  const limits = new AuthLimitsService();
  const controller = new AuthController(prisma, sessions, {}, limits), res = response(), req = { ip: '127.0.0.1' };
  const previous = config.registrationEnabled;
  config.registrationEnabled = false;
  try {
    assert.deepEqual(controller.options(res), { registrationEnabled: false });
    assert.equal(res.headers['cache-control'], 'no-store');
    await assert.rejects(() => controller.register({ email: 'new@example.test', name: 'New', password: 'fixture-password' }, res, req), error => error.getStatus() === 403);
    assert.equal(reads, 0);
    assert.equal((await controller.login({ email: 'user@example.test', password: 'fixture-password' }, res, req)).user.id, 'user');
    prisma.user.findUnique = async () => { throw new Error('fixture database failure'); };
    await assert.rejects(() => controller.login({ email: 'user@example.test', password: 'fixture-password' }, res, req), /database failure/);
    assert.doesNotThrow(() => limits.beginLogin('user@example.test', res)(undefined));
  } finally {
    config.registrationEnabled = previous;
  }
});

test('并发注册命中邮箱唯一约束时返回冲突，不泄露数据库错误', async () => {
  const prisma = { user: { findUnique: async () => null, create: async () => {
    throw new Prisma.PrismaClientKnownRequestError('private database detail', { code: 'P2002', clientVersion: 'fixture' });
  } } };
  const controller = new AuthController(prisma, {}, {}, new AuthLimitsService());
  await assert.rejects(() => controller.register({ email: 'race@example.test', name: 'Race', password: 'fixture-password' },
    response(), { ip: '127.0.0.1' }), error => error.getStatus() === 409 && !error.message.includes('private'));
});
