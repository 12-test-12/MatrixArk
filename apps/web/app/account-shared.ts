import type { MatrixGroupColor, Platform } from './api';

export const accountPlatforms = {
  xiaohongshu: { name: '小红书', description: '支持扫码核验、账号密码托管或 Cookie 接入，统一管理与人工交接。',
    guide: 'https://openaccount.xiaohongshu.com/console/apps' },
  bilibili: { name: 'B 站', description: '支持免开放平台网页扫码、Cookie 导入、账号密码托管及官方 OAuth 专栏投稿。',
    guide: 'https://open.bilibili.com/doc/' },
} satisfies Record<Platform, { name: string; description: string; guide: string }>;

export const groupColors: { value: MatrixGroupColor; label: string }[] = [
  { value: 'blue', label: '海蓝' },
  { value: 'emerald', label: '翠绿' },
  { value: 'violet', label: '靛紫' },
  { value: 'amber', label: '琥珀' },
  { value: 'rose', label: '玫红' },
  { value: 'cyan', label: '青色' },
  { value: 'slate', label: '石板' },
];

export type PlatformSettings = Record<Platform, boolean> & { bilibiliSandbox: boolean; bilibiliOAuthOrigin: string | null };
export type ViewMode = 'platform' | 'group';
export type KpiFilter = 'all' | 'available' | 'pending' | 'risk' | 'unchecked';
export type RiskFilter = 'all' | 'normal' | 'warning' | 'risk';
export type OnboardingTab = 'qr' | 'password' | 'cookie' | 'browser';

export const riskKindLabels: Record<string, string> = {
  manual_flagged: '人工上报风控 / 异常',
  verification_required: '触发安全验证 / 验证码',
  cookie_expired: '登录态 / Cookie 失效',
  cookie_expiring: 'Cookie 即将到期',
  auth_expired: '开放平台授权已过期',
  auth_expiring: '开放平台授权即将到期',
  password_invalid: '密码失效或需要换绑',
  rate_limited: '平台接口限流冷却',
  ip_collision: '同平台出口 IP 冲突',
  read_session_expired: '只读采集会话失效',
  health_check_failed: '环境体检探测失败',
  resolved: '人工确认风险已解除',
};

export type DrawerTab = 'overview' | 'auth' | 'capabilities' | 'environment' | 'risks';
export type DrawerState = { accountId: string; tab: DrawerTab; editingMeta?: boolean; reportingRisk?: boolean };
