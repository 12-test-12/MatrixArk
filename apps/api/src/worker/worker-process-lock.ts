import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';

/** 本地浏览器模式共享一个桌面与 Profile，领取任务前先取得本机独占锁。 */
export async function acquireLocalWorkerLock(root: string): Promise<() => Promise<void>> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const path = join(root, 'worker.lock');
  const token = JSON.stringify({ pid: process.pid, nonce: randomUUID() });
  try {
    const file = await open(path, 'wx', 0o600);
    try { await file.writeFile(token); } finally { await file.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const previous = await readFile(path, 'utf8');
    let pid: unknown;
    try { pid = JSON.parse(previous).pid; } catch { /* 写入未完成时不能抢占。 */ }
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
      throw new Error('本地 Worker 启动锁异常，请确认 Worker 已退出后检查 worker.lock');
    }
    let exited = false;
    try { process.kill(pid, 0); } catch (probeError) {
      exited = (probeError as NodeJS.ErrnoException).code === 'ESRCH';
    }
    if (!exited) throw new Error(`本地 Worker 已在运行（PID ${pid}），本次启动已取消，请使用原终端`);
    const recoveryPath = join(root, 'worker-recovery.lock');
    const recovery = await open(recoveryPath, 'wx', 0o600).catch(() => {
      throw new Error('正在恢复本地 Worker 启动锁，请稍后重试');
    });
    try { if (await readFile(path, 'utf8') === previous) await unlink(path); }
    finally { await recovery.close(); await unlink(recoveryPath); }
    return acquireLocalWorkerLock(root);
  }
  return async () => {
    try { if (await readFile(path, 'utf8') === token) await unlink(path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  };
}
