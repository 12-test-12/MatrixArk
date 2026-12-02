import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
const moduleUrl = new URL('../dist/worker/worker-process-lock.js', import.meta.url).href;
const { acquireLocalWorkerLock } = await import(moduleUrl);

async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), 'matrixark-worker-lock-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('本机同时启动只允许一个 Worker，退出后可重新取得锁', async t => {
  const root = await directory(t);
  const attempts = await Promise.allSettled([acquireLocalWorkerLock(root), acquireLocalWorkerLock(root)]);
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
  assert.match(attempts.find(result => result.status === 'rejected').reason.message, /已在运行|启动锁异常/);
  await attempts.find(result => result.status === 'fulfilled').value();
  await (await acquireLocalWorkerLock(root))();
});

test('第二个正式 Worker 入口在加载 Nest 和领取任务前退出', async t => {
  const root = await directory(t), release = await acquireLocalWorkerLock(root);
  t.after(release);
  const child = spawn(process.execPath, [fileURLToPath(new URL('../dist/worker.js', import.meta.url))], {
    env: { ...process.env, DATABASE_URL: 'postgresql://fixture@127.0.0.1:1/matrixark_lock_test',
      LOCAL_BROWSER_ENABLED: 'true', LOCAL_BROWSER_DATA_DIR: root }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 1);
  assert.ok(output.includes(`PID ${process.pid}`));
  assert.equal(output.includes('Starting Nest application'), false);
});

test('强制退出留下的旧锁可恢复，存活进程的锁不能抢占', async t => {
  const root = await directory(t);
  const source = `const { acquireLocalWorkerLock } = await import(${JSON.stringify(moduleUrl)});
    await acquireLocalWorkerLock(${JSON.stringify(root)});
    process.send('locked'); setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', source], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  await once(child, 'message');
  await assert.rejects(acquireLocalWorkerLock(root), /已在运行/);
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
  await (await acquireLocalWorkerLock(root))();
});

test('损坏的锁不抢占，清理时不删除已被替换的锁', async t => {
  const root = await directory(t), path = join(root, 'worker.lock');
  const release = await acquireLocalWorkerLock(root);
  await writeFile(path, 'replaced-token');
  await release();
  assert.equal(await readFile(path, 'utf8'), 'replaced-token');
  await assert.rejects(acquireLocalWorkerLock(root), /启动锁异常/);
});
