import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const root = fileURLToPath(new URL('../../', import.meta.url));
const web = fileURLToPath(new URL('../../apps/web/', import.meta.url));
const requireWeb = createRequire(new URL('../../apps/web/package.json', import.meta.url));
let server;
let serverLog = '';

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  await Promise.race([exited, delay(5_000)]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await exited;
  }
}

try {
  let baseURL = process.env.MATRIXARK_E2E_BASE_URL;
  if (!baseURL) {
    const portServer = createServer();
    portServer.listen(0, '127.0.0.1');
    await once(portServer, 'listening');
    const port = portServer.address().port;
    await new Promise((resolve, reject) => portServer.close(error => error ? reject(error) : resolve()));
    baseURL = `http://127.0.0.1:${port}`;
    server = spawn(process.execPath, [requireWeb.resolve('next/dist/bin/next'), 'start', '--hostname', '127.0.0.1', '--port', String(port)], {
      cwd: web,
      env: { ...process.env, NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (const stream of [server.stdout, server.stderr]) stream.on('data', chunk => { serverLog = (serverLog + chunk).slice(-12_000); });
    let startupError;
    server.on('error', error => { startupError = error; });
    const deadline = Date.now() + 60_000;
    let ready = false;
    while (Date.now() < deadline) {
      if (startupError || server.exitCode !== null) throw new Error('浏览器回归 Web 服务启动失败，请先运行 pnpm build。');
      try {
        const response = await fetch(baseURL, { signal: AbortSignal.timeout(2_000) });
        if (response.ok) { ready = true; break; }
      } catch {}
      await delay(250);
    }
    if (!ready) throw new Error('浏览器回归 Web 服务启动超时。');
  }
  const url = new URL(baseURL);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !['http:', 'https:'].includes(url.protocol)
    || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('MATRIXARK_E2E_BASE_URL 仅接受本机回环地址，不能对真实部署运行模拟 API。');
  }
  const tests = spawn(process.execPath, ['--test', '--test-concurrency=1', 'apps/api/test/browser-input.e2e.mjs', 'apps/web/e2e/workflow.test.mjs'], {
    cwd: root, env: { ...process.env, MATRIXARK_E2E_BASE_URL: url.origin }, stdio: 'inherit',
  });
  const [code] = await once(tests, 'exit');
  process.exitCode = code ?? 1;
} catch (error) {
  console.error(error.message);
  if (serverLog) console.error(serverLog);
  process.exitCode = 1;
} finally {
  await stop(server);
}
