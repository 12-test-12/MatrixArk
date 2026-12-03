import { describe, expect, it } from 'vitest';
import { loginSchema, recordResultSchema, scheduleTasksSchema, verifyTaskSchema } from '../src/schemas.js';

it('登录校验保留短密码兼容，拒绝超过注册上限的输入并统一邮箱格式', () => {
  expect(loginSchema.parse({ email: ' User@Example.test ', password: 'a' }).email).toBe('user@example.test');
  expect(loginSchema.safeParse({ email: 'user@example.test', password: 'a'.repeat(72) }).success).toBe(true);
  expect(loginSchema.safeParse({ email: 'user@example.test', password: 'a'.repeat(73) }).success).toBe(false);
});

describe('任务与回执校验规则', () => {
  it('原草稿内容确认只属于确认未提交，不能代替已发布的作品证据', () => {
    expect(verifyTaskSchema.safeParse({ outcome: 'not_received', reason: '核对仅有草稿', draftConfirmed: true }).success).toBe(true);
    expect(verifyTaskSchema.safeParse({ outcome: 'not_received', reason: '核对仅有草稿', draftConfirmed: 'true' }).success).toBe(false);
    expect(verifyTaskSchema.safeParse({ outcome: 'published', reason: '仅有草稿', draftConfirmed: true }).success).toBe(false);
  });
  it('排期时间必须是带时区的合法 ISO 字符串', () => {
    const valid = {
      variantIds: ['a1b2c3d4-e5f6-7a8b-9c0d-1e2f3a4b5c6d'],
      accountIds: ['b1b2c3d4-e5f6-7a8b-9c0d-1e2f3a4b5c6e'],
      scheduledAt: '2026-11-21T12:00:00+08:00',
    };
    expect(scheduleTasksSchema.safeParse(valid).success).toBe(true);
    expect(scheduleTasksSchema.safeParse({ ...valid, scheduledAt: 'invalid' }).success).toBe(false);
    expect(scheduleTasksSchema.safeParse({ ...valid, variantIds: [] }).success).toBe(false);
    expect(scheduleTasksSchema.safeParse({ ...valid, accountIds: ['not-a-uuid'] }).success).toBe(false);
  });

  it('已发布必须提供作品链接或截图', () => {
    const evidenceAssetId = 'c1b2c3d4-e5f6-7a8b-9c0d-1e2f3a4b5c6f';
    expect(recordResultSchema.safeParse({ state: 'published' }).success).toBe(false);
    expect(recordResultSchema.safeParse({
      state: 'published',
      remoteUrl: 'https://www.xiaohongshu.com/discovery/item/12345',
    }).success).toBe(true);
    expect(recordResultSchema.safeParse({
      state: 'published',
      evidenceAssetId,
    }).success).toBe(true);
  });

  it('作品链接带有空白时正常修剪，仅传空白链接加截图时不应报错', () => {
    const evidenceAssetId = 'c1b2c3d4-e5f6-7a8b-9c0d-1e2f3a4b5c6f';
    const parsed = recordResultSchema.safeParse({
      state: 'published',
      remoteUrl: '   ',
      evidenceAssetId,
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.remoteUrl).toBe('');
    }
  });

  it('拒绝非 HTTP/HTTPS 协议及凭据伪装链接', () => {
    expect(recordResultSchema.safeParse({
      state: 'published',
      remoteUrl: 'javascript:alert(1)',
    }).success).toBe(false);
    expect(recordResultSchema.safeParse({
      state: 'published',
      remoteUrl: 'https://user:pass@example.com',
    }).success).toBe(false);
  });

  it('失败与待核实允许不提供链接和截图', () => {
    expect(recordResultSchema.safeParse({ state: 'failed', note: '账号受限' }).success).toBe(true);
    expect(recordResultSchema.safeParse({ state: 'unknown', note: '发布超时待查' }).success).toBe(true);
  });
});
