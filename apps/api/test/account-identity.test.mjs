import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifiedIdentityKey } from '../dist/accounts/account-identity.js';

const uid = { subjectType: 'uid', issuer: 'bilibili-web', subject: '123', source: 'bilibili_nav' };
const openid = (issuer, subject) => ({ subjectType: 'openid', issuer, subject, source: 'bilibili_oauth' });
test('身份键保留类型、平台与应用命名空间，不把数字 OpenID 当作 UID', () => {
  assert.notEqual(verifiedIdentityKey('bilibili', uid), verifiedIdentityKey('bilibili', openid('app', '123')));
  assert.notEqual(verifiedIdentityKey('bilibili', openid('app-a', '123')), verifiedIdentityKey('bilibili', openid('app-b', '123')));
  assert.notEqual(verifiedIdentityKey('bilibili', openid('a:b', 'c')), verifiedIdentityKey('bilibili', openid('a', 'b:c')));
  assert.equal(verifiedIdentityKey('bilibili', uid), verifiedIdentityKey('bilibili', { ...uid }));
});
test('不允许未知来源、手填 UID 或跨平台核验来源创建身份键', () => {
  for (const proof of [{ ...uid, source: 'manual' }, { ...uid, subject: '00123' }, { ...uid, issuer: 'user-input' }, openid('', '123')]) {
    assert.throws(() => verifiedIdentityKey('bilibili', proof), /类型、来源或发行方/);
  }
  assert.throws(() => verifiedIdentityKey('xiaohongshu', uid), /类型、来源或发行方/);
});
