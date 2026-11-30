import { readFile } from 'node:fs/promises';
import { PrismaClient } from '@prisma/client';
import { config } from '../config';

export async function isWorkerHealthy(prisma: Pick<PrismaClient, '$queryRaw'>, workerId: string) {
  const [row] = await prisma.$queryRaw<{ healthy: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM "WorkerHeartbeat"
      WHERE "workerId" = ${workerId} AND status = 'running' AND "expiresAt" > clock_timestamp()
    ) AS healthy
  `;
  return row?.healthy === true;
}

async function main() {
  const prisma = new PrismaClient({ datasourceUrl: config.databaseUrl });
  try {
    const file = process.env.WORKER_HEALTH_FILE;
    if (!file) throw new Error('Missing worker identity');
    const workerId = (await readFile(file, 'utf8')).trim();
    if (!workerId || !await isWorkerHealthy(prisma, workerId)) throw new Error('Worker heartbeat unavailable');
  } catch {
    console.error('Worker 心跳不可用');
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) void main();
