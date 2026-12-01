import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

const runtimeUrl = 'postgresql://app:fixture@database:5432/matrixark';
const migrationUrl = 'postgresql://migrator:fixture@database:5432/matrixark';
const env = { ...process.env, MATRIXARK_DATABASE_URL: runtimeUrl, MATRIXARK_MIGRATION_DATABASE_URL: migrationUrl,
  PUBLIC_BASE_URL: 'https://matrixark.example.test', WEB_PORT: '3030', MATRIXARK_IMAGE: 'matrixark-api:fixture',
  MATRIXARK_WEB_IMAGE: 'matrixark-web:fixture', BILIBILI_OFFICIAL_ENABLED: 'false',
  BILIBILI_CLIENT_ID: 'fixture-app', BILIBILI_CLIENT_SECRET: 'fixture-secret',
  BILIBILI_CREDENTIALS_KEY: 'a'.repeat(64), NOTIFICATION_CREDENTIALS_KEY: 'b'.repeat(64),
  XIAOHONGSHU_APP_ID: '', XIAOHONGSHU_APP_SECRET: '', TOPIC_RSS_URLS: '', TOPIC_AI_ALLOWED_ENDPOINTS: '' };
const args = ['compose', '--file', 'docker-compose.yml', '--env-file', 'infra/compose.env.example', 'config'];

test('部署配置共用 API 镜像、数据库、素材和密钥，独立 Worker 只依赖迁移', () => {
  const config = JSON.parse(execFileSync('docker', [...args, '--format', 'json'], { env, encoding: 'utf8', stdio: 'pipe' }));
  const { api, worker, web, migrate } = config.services;
  assert.deepEqual(Object.keys(config.services).sort(), ['api', 'migrate', 'web', 'worker']);
  assert.equal(api.image, 'matrixark-api:fixture');
  assert.equal(worker.image, api.image);
  assert.equal(migrate.image, api.image);
  assert.equal(migrate.environment.DATABASE_URL, migrationUrl);
  for (const service of [api, worker]) {
    assert.equal(service.environment.DATABASE_URL, runtimeUrl);
    assert.equal(service.environment.STORAGE_LOCAL_DIR, '/data/storage');
    assert.equal(service.environment.API_ORIGIN, env.PUBLIC_BASE_URL);
    assert.equal(service.environment.LOCAL_BROWSER_ENABLED, 'false');
    assert.equal(service.environment.REGISTRATION_ENABLED, 'true');
    for (const name of ['BILIBILI_CLIENT_SECRET', 'BILIBILI_CREDENTIALS_KEY', 'NOTIFICATION_CREDENTIALS_KEY']) {
      assert.equal(service.environment[name], env[name]);
    }
    assert.equal(service.depends_on.migrate.condition, 'service_completed_successfully');
  }
  assert.deepEqual(worker.volumes, api.volumes);
  assert.equal(worker.volumes[0].target, '/data/storage');
  assert.equal(worker.depends_on.api, undefined);
  assert.deepEqual(worker.command, ['node', 'apps/api/dist/worker.js']);
  assert.equal(worker.environment.WORKER_HEALTH_FILE, '/tmp/matrixark-worker.id');
  assert.deepEqual(worker.healthcheck.test, ['CMD', 'node', 'apps/api/dist/worker/worker-health.js']);
  for (const service of [api, worker, web]) {
    assert.equal(service.restart, 'unless-stopped');
    assert.equal(service.init, true);
    assert.ok(service.healthcheck.test.length > 0);
    assert.ok(service.healthcheck.timeout);
  }
  assert.equal(migrate.restart, 'no');
  assert.equal(web.depends_on.api.condition, 'service_healthy');
  assert.equal(web.ports[0].host_ip, '127.0.0.1');
  assert.equal(web.ports[0].published, '3030');
  assert.equal(api.ports, undefined);
  assert.equal(worker.ports, undefined);
});

test('缺少应用库连接时拒绝启动，不能误用默认业务库', () => {
  assert.throws(() => execFileSync('docker', [...args, '--quiet'], {
    env: { ...env, MATRIXARK_DATABASE_URL: '' }, encoding: 'utf8', stdio: 'pipe',
  }), (error) => error.status !== 0 && error.stderr.includes('Set MATRIXARK_DATABASE_URL'));
});
