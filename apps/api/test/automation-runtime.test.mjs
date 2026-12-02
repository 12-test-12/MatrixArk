import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConflictException, ForbiddenException } from '@nestjs/common';

process.env.DATABASE_URL ??= 'postgresql://fixture@127.0.0.1/matrixark_automation_test';
const { AutomationService } = await import('../dist/automation/automation.service.js');

function fixture(phase, failure) {
  let planReads = 0;
  const writes = [];
  const plan = { id: 'plan', workspaceId: 'workspace', createdById: 'owner', sourceId: 'source', accountIds: ['account'] };
  const tx = {
    $queryRaw: async strings => {
      const sql = strings.join('');
      if (sql.includes('clock_timestamp')) return [{ now: new Date() }];
      if (sql.includes('FROM "AutomationPlan"')) return ++planReads === (phase === 'seed' ? 1 : 2) ? [plan] : [];
      if (sql.includes('FROM "Membership"')) return [{ role: 'owner' }];
      if (sql.includes('FROM "Workspace"')) return [{ id: 'workspace' }];
      if (sql.includes('FROM "AutomationRun"')) return [{ id: 'run', attempts: 0, policySnapshot: {
        version: 'automation-v1', enabledById: 'owner', description: '资料', sourceUrl: 'https://example.test/article', goal: '整理', blockedWords: [],
      } }];
      assert.fail(`Unexpected query: ${sql}`);
    },
    topicSource: { findFirst: async () => { throw failure; } },
    automationPlan: { update: async args => { if ('enabled' in args.data) writes.push(args); } },
    automationRun: { count: async () => 0, update: async args => { writes.push(args); } },
  };
  return { service: new AutomationService({ $transaction: fn => fn(tx) }), writes };
}

for (const phase of ['seed', 'claim']) {
  test(`${phase}: 数据库异常保留原错误，不在失败事务中写业务状态`, async () => {
    const failure = Object.assign(new Error('missing database column'), { code: 'P2022' });
    const { service, writes } = fixture(phase, failure);
    await assert.rejects(service.runDue(), error => error === failure);
    assert.deepEqual(writes, []);
  });

  for (const Exception of [ConflictException, ForbiddenException]) {
    test(`${phase}: ${Exception.name} 仍记录业务阻塞`, async () => {
      const { service, writes } = fixture(phase, new Exception('来源或权限失效'));
      await service.runDue();
      assert.equal(writes.length, 1);
      assert.deepEqual(writes[0].data, phase === 'seed' ? { enabled: false } : {
        status: 'blocked', leaseId: null, leaseUntil: null, lastError: '启用人权限、采集来源或账号已不可用，请核对计划后重试',
      });
    });
  }
}
