import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const requiredScopes = ['USER_INFO', 'ATC_BASE', 'ATC_DATA'];

export function assessWorkspace({ workspaceId, sandbox, callbackConfigured, appReadable, accounts, feishu }, now = new Date()) {
  const blockers = [];
  if (sandbox) blockers.push('SANDBOX_CHANNEL 已开启，不能作为真实官方投稿验收。');
  if (!callbackConfigured) blockers.push('未确认 OAuth 回调地址；还需与开放平台登记地址逐字核对。');
  if (!appReadable) blockers.push('缺少可读取的 B 站开放平台应用凭据。');
  const candidates = accounts.map(account => {
    const reasons = [];
    if (account.authStatus !== 'active') reasons.push('账号授权不是 active。');
    if (!account.authExpiresAt || new Date(account.authExpiresAt) <= now || !Number.isFinite(new Date(account.authExpiresAt).getTime())) reasons.push('账号授权未配置有效期或已到期。');
    const missingScopes = requiredScopes.filter(scope => !account.authScope.includes(scope));
    if (missingScopes.length) reasons.push(`缺少权限：${missingScopes.join('、')}。`);
    if (!account.credentialsReadable) reasons.push('账号令牌缺失或无法解密。');
    return { accountId: account.id, configurationReady: reasons.length === 0, blockers: reasons };
  });
  if (!candidates.some(account => account.configurationReady)) blockers.push('没有满足权限、有效期和令牌读取条件的官方专栏测试账号。');
  const feishuBlockers = [];
  if (!feishu.enabled) feishuBlockers.push('工作室未启用真实飞书提醒。');
  if (!feishu.webhookReadable) feishuBlockers.push('飞书机器人地址缺失或无法解密。');
  if (!feishu.signatureReadable) feishuBlockers.push('已配置的飞书签名密钥无法解密。');
  return {
    workspaceId,
    officialArticle: { status: blockers.length ? 'blocked' : 'configuration_ready', blockers, accounts: candidates },
    feishu: { status: feishuBlockers.length ? 'blocked' : 'configuration_ready', blockers: feishuBlockers },
    remainingEvidence: ['测试账号与低风险稿件的确认', '真实授权及投稿受理 ID', '审核状态回读与真实发表链接',
      '至少一次真实成效同步及平台对照', '飞书测试、交接和逾期提醒的群内送达核对'],
  };
}

async function main() {
  const args = process.argv.slice(2);
  const options = {};
  while (args.length) {
    const name = args.shift();
    if (!['--workspace', '--output'].includes(name) || !args[0] || args[0].startsWith('--')) throw new Error('参数仅支持 --workspace ID 和 --output FILE。');
    options[name.slice(2)] = args.shift();
  }
  const require = createRequire(import.meta.url);
  const { PrismaClient } = require('@prisma/client');
  const { config } = require('../dist/config.js');
  const { bilibiliCredentials } = require('../dist/accounts/publish-account.js');
  const { readPlatformApp } = require('../dist/accounts/platform-app.js');
  const { decryptFeishu, feishuWebhook } = require('../dist/notifications/feishu.js');
  const connection = new URL(config.databaseUrl);
  connection.searchParams.set('connect_timeout', '5');
  connection.searchParams.set('pool_timeout', '5');
  const prisma = new PrismaClient({ datasourceUrl: connection.href, log: [] });
  const workspaces = [];
  try {
    await prisma.$transaction(async tx => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      await tx.$executeRaw`SET LOCAL statement_timeout = '5s'`;
      const teams = await tx.workspace.findMany({ where: { trialOwnerId: null, ...(options.workspace ? { id: options.workspace } : {}) }, select: { id: true } });
      for (const team of teams) {
        let managedApp;
        let appReadable = false;
        try {
          managedApp = await readPlatformApp(tx, team.id, 'bilibili');
          appReadable = Boolean(managedApp?.appId && managedApp?.appSecret
            || (!managedApp && config.bilibili.enabled && config.bilibili.clientId && config.bilibili.clientSecret));
        } catch {}
        const accounts = await tx.channelAccount.findMany({
          where: { workspaceId: team.id, platform: 'bilibili', channelKind: 'official', archivedAt: null },
          select: { id: true, workspaceId: true, externalId: true, authStatus: true, authExpiresAt: true,
            authScope: true, credentialsCiphertext: true, credentialsKeyId: true },
        });
        const setting = await tx.notificationSetting.findUnique({ where: { workspaceId: team.id } });
        let webhookReadable = false;
        let signatureReadable = !setting?.signSecretCiphertext;
        try {
          if (setting?.webhookCiphertext) webhookReadable = feishuWebhook.test(decryptFeishu(team.id, 'webhook', setting.webhookCiphertext, setting.webhookKeyId));
        } catch {}
        try {
          if (setting?.signSecretCiphertext) signatureReadable = Boolean(decryptFeishu(team.id, 'signSecret', setting.signSecretCiphertext, setting.signSecretKeyId));
        } catch {}
        const assessment = assessWorkspace({ workspaceId: team.id, sandbox: config.sandboxChannel,
          callbackConfigured: Boolean(config.publicBaseUrl || config.apiOrigin), appReadable,
          accounts: accounts.map(account => ({ id: account.id, authStatus: account.authStatus, authExpiresAt: account.authExpiresAt,
            authScope: account.authScope, credentialsReadable: Boolean(bilibiliCredentials(account)) })),
          feishu: { enabled: setting?.enabled ?? false, webhookReadable, signatureReadable } });
        assessment.feishu.serverRecordedDeliveries = await tx.notificationDelivery.groupBy({
          by: ['kind'], where: { workspaceId: team.id, status: 'sent' }, _count: { _all: true }, _max: { sentAt: true },
        }).then(groups => groups.map(group => ({ kind: group.kind, count: group._count._all, lastSentAt: group._max.sentAt })));
        assessment.feishu.evidenceNotice = '服务端 sent 记录只证明曾取得投递成功响应，仍需群内确认；没有记录也不能据此推断从未手动发送测试消息。';
        workspaces.push(assessment);
      }
    }, { timeout: 15_000, maxWait: 5_000 });
  } finally { await prisma.$disconnect(); }
  const report = { checkedAt: new Date().toISOString(), mode: 'read_only_local_configuration',
    notice: '仅检查本地配置与解密条件；未访问平台、未投稿、未发送消息，不构成真实验收通过。',
    status: workspaces.length ? 'inspected' : 'blocked',
    ...(!workspaces.length && { blockers: ['没有匹配的正式工作室；试用工作室不计入真实验收。'] }), workspaces };
  const json = JSON.stringify(report, null, 2) + '\n';
  if (options.output) await writeFile(options.output, json, { encoding: 'utf8', mode: 0o600 });
  process.stdout.write(json);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    // Prisma 和网络错误可能带连接信息，CLI 不打印原始错误或堆栈。
    console.error(JSON.stringify({ status: 'blocked', reason: '预检未完成，请检查 DATABASE_URL、API 构建和数据库可达性。',
      code: /^[A-Z][A-Z0-9_]{1,40}$/.test(error.code ?? '') ? error.code : 'PRECHECK_FAILED' }));
    process.exitCode = 1;
  });
}
