import { spawnSync } from 'node:child_process';
import { readFileSync, accessSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canReusePrismaClient } from './prisma-client-state.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const apiDir = join(here, '..');

if (process.argv[2] === 'migrate' && !process.env.DATABASE_URL) {
  console.error('缺少 DATABASE_URL：请在进程环境中提供，或复制 .env.example 为 .env 后使用 pnpm db:migrate');
  process.exit(1);
}

const args = [...process.argv.slice(2), '--schema', 'prisma/schema.prisma'];
const prismaPackage = createRequire(import.meta.url).resolve('prisma/package.json');
const prisma = join(dirname(prismaPackage), 'build/index.js');

// Windows 不允许替换 API/Worker 已加载的 DLL；完全相同的客户端无需重复生成。
const engineOverrides = ['PRISMA_CLIENT_ENGINE_TYPE', 'PRISMA_CLI_QUERY_ENGINE_TYPE', 'PRISMA_GENERATE_NO_ENGINE',
  'PRISMA_QUERY_ENGINE_LIBRARY', 'PRISMA_QUERY_ENGINE_BINARY', 'PRISMA_GENERATE_DATAPROXY', 'PRISMA_GENERATE_ACCELERATE'];
if (process.platform === 'win32' && process.argv.length === 3 && process.argv[2] === 'generate'
  && !engineOverrides.some(name => process.env[name])) {
  try {
    const requireApi = createRequire(import.meta.url);
    const clientPackage = requireApi.resolve('@prisma/client/package.json');
    const generated = dirname(createRequire(clientPackage).resolve('.prisma/client/package.json'));
    const engines = dirname(createRequire(prismaPackage).resolve('@prisma/engines/package.json'));
    for (const file of ['default.js', 'index.js', 'index.d.ts']) accessSync(join(generated, file));
    const current = canReusePrismaClient({
      schema: readFileSync(join(apiDir, 'prisma/schema.prisma'), 'utf8'),
      generatedSchema: readFileSync(join(generated, 'schema.prisma'), 'utf8'),
      cliVersion: requireApi(prismaPackage).version,
      packageVersion: requireApi(clientPackage).version,
      generatedVersion: requireApi('@prisma/client').Prisma.prismaVersion.client,
      engine: readFileSync(join(generated, 'query_engine-windows.dll.node')),
      expectedEngine: readFileSync(join(engines, 'query_engine-windows.dll.node')),
    });
    if (current) {
      console.log('Prisma Client 已与当前 schema、版本和引擎一致，复用现有客户端（避免 Windows DLL 文件锁）。');
      process.exit(0);
    }
  } catch { /* 缺文件、旧版本或无法确认一致时，仍执行完整生成，不掩盖生成失败。 */ }
}

const result = spawnSync(process.execPath, [prisma, ...args], {
  stdio: 'inherit',
  cwd: apiDir,
  env: process.env,
});

if (result.error) throw result.error;
process.exit(result.status ?? 1);
