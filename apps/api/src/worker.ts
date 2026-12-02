import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { unlink, writeFile } from 'node:fs/promises';
import { NestFactory } from '@nestjs/core';
import { config } from './config';
import { WorkerModule } from './worker/worker.module';
import { WorkerRunnerService } from './worker/worker-runner.service';
import { WorkerHeartbeatService } from './worker/worker-heartbeat.service';
import { acquireLocalWorkerLock } from './worker/worker-process-lock';

const logger = new Logger('PublishWorker');

async function main() {
  const release = config.localBrowser.enabled ? await acquireLocalWorkerLock(config.localBrowser.root) : undefined;
  try { await runWorker(); } finally { await release?.(); }
}

async function runWorker() {
  const stopped = new AbortController();
  process.once('SIGINT', () => stopped.abort());
  process.once('SIGTERM', () => stopped.abort());
  const app = await NestFactory.createApplicationContext(WorkerModule, { abortOnError: false });
  const runner = app.get(WorkerRunnerService);
  const healthFile = process.env.WORKER_HEALTH_FILE;
  logger.log(`发布任务 Worker 已启动（并发上限=${config.worker.dispatchConcurrency}，租约续期=${config.worker.leaseRenewIntervalMs}ms）`);
  try {
    if (healthFile) await writeFile(healthFile, app.get(WorkerHeartbeatService).workerId, { mode: 0o600 });
    await runner.run(stopped.signal);
  } finally {
    if (healthFile) await unlink(healthFile).catch(() => undefined);
    await app.close();
  }
}

main().catch((error: unknown) => {
  logger.error('发布任务 Worker 启动失败', error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
});
