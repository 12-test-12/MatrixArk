import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assessWorkspace } from '../scripts/check-platform-readiness.mjs';

const now = new Date('2026-12-01T00:00:00Z');
function ready() {
  return { workspaceId: 'workspace-fixture', sandbox: false, callbackConfigured: true, appReadable: true,
    accounts: [{ id: 'account-fixture', authStatus: 'active', authExpiresAt: '2026-12-02T00:00:00Z',
      authScope: ['USER_INFO', 'ATC_BASE', 'ATC_DATA'], credentialsReadable: true }],
    feishu: { enabled: true, webhookReadable: true, signatureReadable: true } };
}

test('配置齐全也只标记 configuration_ready，不能冒充真实平台验收通过', () => {
  const report = assessWorkspace(ready(), now);
  assert.equal(report.officialArticle.status, 'configuration_ready');
  assert.equal(report.feishu.status, 'configuration_ready');
  assert.ok(report.remainingEvidence.length >= 4);
});

test('缺失配置、权限、令牌、有效期和沙箱环境分别阻塞真实专栏验收', () => {
  for (const change of [
    input => { input.sandbox = true; },
    input => { input.callbackConfigured = false; },
    input => { input.appReadable = false; },
    input => { input.accounts = []; },
    input => { input.accounts[0].authStatus = 'revoked'; },
    input => { input.accounts[0].authScope = ['USER_INFO']; },
    input => { input.accounts[0].authExpiresAt = now.toISOString(); },
    input => { input.accounts[0].authExpiresAt = 'invalid'; },
    input => { input.accounts[0].credentialsReadable = false; },
  ]) {
    const input = ready(); change(input);
    const report = assessWorkspace(input, now);
    assert.equal(report.officialArticle.status, 'blocked');
    assert.ok(report.officialArticle.blockers.length > 0);
  }
});

test('飞书未启用、地址无法解密、签名无法解密均不能标记为配置就绪', () => {
  for (const field of ['enabled', 'webhookReadable', 'signatureReadable']) {
    const input = ready(); input.feishu[field] = false;
    assert.equal(assessWorkspace(input, now).feishu.status, 'blocked');
  }
});
