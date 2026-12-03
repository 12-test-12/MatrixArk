import { useCallback, useEffect, useRef, useState } from 'react';
import { pushToast } from './toast';

export type Role = 'owner' | 'editor' | 'reviewer' | 'operator' | 'viewer';
export type Workspace = { id: string; name: string; role: Role; trial?: boolean };
export type Session = { user: { id: string; name: string; email: string }; workspaces: Workspace[]; trialAvailable?: boolean };
export const platforms = ['xiaohongshu', 'bilibili'] as const;
export type Platform = (typeof platforms)[number];
export const platformLabel: Record<Platform, string> = { xiaohongshu: '小红书', bilibili: 'B 站专栏' };
export function publishPlatformLabel(platform: Platform, hasVideo: boolean) {
  return hasVideo && platform === 'bilibili' ? 'B 站视频' : platformLabel[platform];
}
const redundantPlatformPrefix = /^(?:小红书|B\s*站专栏|B\s*站视频|B\s*站)\s*[·•]\s*/u;
export function cleanAccountName(displayName?: string | null) {
  const raw = displayName?.trim();
  if (!raw) return '未指定账号';
  return raw.replace(redundantPlatformPrefix, '').trim() || raw;
}
export function formatPlatformAccount(platformText: string, displayName?: string | null) {
  return `${platformText} · ${cleanAccountName(displayName)}`;
}
export type AccountAccessMethod = 'manual_uid' | 'qr_login' | 'password' | 'cookie' | 'oauth' | 'sandbox';
export type AccountAuthStatus = 'pending' | 'active' | 'expired' | 'revoked';
export type CapabilityReasonCode =
  | 'missing_external_id'
  | 'auth_unverified'
  | 'rate_limited'
  | 'platform_policy'
  | 'trial_restricted';
export type AccountRiskStatus = 'normal' | 'warning' | 'risk';
export type MatrixGroupColor = 'blue' | 'rose' | 'emerald' | 'amber' | 'violet' | 'cyan' | 'slate';
export type MatrixGroup = {
  id: string; name: string; color: MatrixGroupColor; description: string; sortOrder: number;
  accountCount: number; availableCount: number; riskCount: number;
};
export type AccountRiskEvent = {
  id: string; accountId: string; level: AccountRiskStatus; kind: string; message: string;
  feishuStatus: 'sent' | 'failed' | 'skipped'; feishuError: string | null;
  resolvedAt: string | null; createdAt: string;
  account?: { id: string; displayName: string; alias: string | null; platform: Platform };
  actor?: { id: string; name: string } | null;
  resolvedBy?: { id: string; name: string } | null;
};
export type Account = {
  id: string; platform: Platform; channelKind: 'manual' | 'official' | 'sandbox';
  accessMethod?: AccountAccessMethod;
  displayName: string; alias?: string | null; operator?: string | null;
  tags?: string[]; pinned?: boolean;
  groupId?: string | null; group?: { id: string; name: string; color: string } | null;
  profileUrl?: string | null; platformUid?: string | null;
  loginIdentifier?: string | null; hasPassword?: boolean; hasCookie?: boolean; cookieUpdatedAt?: string | null;
  readAccountId?: string | null; readAccount?: { id: string; displayName: string; alias: string | null } | null;
  hasReadCookie?: boolean; readCookieLabel?: string | null; readCookieUpdatedAt?: string | null;
  readWriteSeparated?: boolean;
  egressIp?: string | null; egressIpCollision?: boolean; profileLabel?: string | null;
  cookieExpiresAt?: string | null; envCheckedAt?: string | null;
  riskStatus?: AccountRiskStatus; riskReason?: string | null; riskDetectedAt?: string | null;
  authStatus?: AccountAuthStatus; authExpiresAt?: string | null; authCheckedAt?: string | null;
  authScope?: string[];
  identityVerified: boolean; identityCheckedAt: string | null;
  availableForHandoff: boolean; availableForOfficial: boolean; availableForMetrics?: boolean;
  capabilityReason?: CapabilityReasonCode | null;
  hasCredentials?: boolean;
  taskCount?: number;
  createdAt?: string;
  archivedAt?: string | null;
};
export type AccountOperationsSummary = {
  accountId: string;
  totalTasks: number;
  pendingTasks: number;
  unknownTasks: number;
  latestResult: {
    taskId: string;
    state: TaskStatus;
    recordedAt: string;
    remoteUrl: string | null;
    title: string | null;
  } | null;
};
export type Approval = {
  approvedAt: string; snapshotHash: string | null; source?: 'human' | 'policy';
  policy?: { version: string; planId: string; runId: string; enabledById: string; checks: string[] } | null;
};
export type Rejection = { id: string; reviewer?: { name: string } | null; reason: string; createdAt: string };
export type Picture = { assetId: string; position: number; isCover: boolean };
export type VideoAsset = { id: string; filename: string; size: number };
export type VariantSummary = {
  id: string; platform: Platform; status: 'draft' | 'approved' | 'superseded'; version: number; returned?: boolean;
};
type VariantText = VariantSummary & { title: string; body: string; tags: string[]; platformFields?: Record<string, unknown> };
export type Variant = VariantText & {
  assets: Picture[]; snapshotVersion: number;
  approval: Approval | null;
  rejections?: Rejection[];
  videoAsset?: VideoAsset | null;
};
export type ManuscriptVariant = VariantText & Partial<Pick<Variant, 'assets' | 'snapshotVersion' | 'approval' | 'rejections' | 'videoAsset'>>;
export type ManuscriptSummary = {
  id: string; title: string; assetCount: number; updatedAt: string; variants: VariantSummary[];
  videoAssetId?: string | null;
};
export type Manuscript = {
  id: string; title: string; body: string; tags: string[]; archivedAt?: string | null;
  referenceUrl?: string | null;
  assets: { id: string; filename: string }[]; variants: ManuscriptVariant[];
  videoAsset?: VideoAsset | null;
};
export type TaskStatus = 'scheduled' | 'dispatching' | 'paused' | 'handed_off' | 'submitted'
  | 'under_review' | 'published' | 'failed' | 'unknown' | 'verified' | 'canceled';
export type WorkbenchSummary = { taskCounts: Partial<Record<TaskStatus, number>>; pendingReview: number | null; riskAccounts?: number };
export type Result = {
  state: TaskStatus; remoteUrl: string | null; remoteId: string | null; recordedById: string | null; recordedAt: string;
  platformPublishedAt: string | null;
  note: string | null; evidenceAssetId: string | null;
};
export type Task = {
  assigneeId?: string | null; proposedAssigneeId?: string | null;
  assignee?: { id: string; name: string } | null; proposedAssignee?: { id: string; name: string } | null;
  assignedBy?: { id: string; name: string } | null; assignedAt?: string | null; acceptedAt?: string | null;
  assignmentStatus?: 'unassigned' | 'pending' | 'accepted' | 'transfer_requested';
  assignmentVersion?: number; assignmentNote?: string | null;
  id: string; status: TaskStatus; scheduledAt: string; handedOffAt: string | null; claimedAt: string | null; lastError: string | null;
  executionChannel: string | null; isSandbox: boolean | null;
  selectedMode?: PublishMode | null;
  browserWaiting?: boolean;
  receiptCheckedAt?: string | null; receiptNextCheckAt?: string | null; receiptCheckError?: string | null;
  account: Pick<Account, 'id' | 'platform' | 'displayName' | 'operator' | 'channelKind' | 'accessMethod'>;
  variant: Pick<Variant, 'id' | 'title' | 'platform' | 'version'> & { videoAssetId?: string | null };
  result: Result | null;
};
export type PublishMode = 'official_api' | 'local_browser' | 'browser_auto' | 'manual_handoff' | 'sandbox';
export type WorkspaceMember = { id: string; role: Role; user: { id: string; name: string; email: string } };
export const publishModeLabel: Record<PublishMode, string> = {
  official_api: '官方 API', local_browser: '本地浏览器辅助', browser_auto: '浏览器自动投稿',
  manual_handoff: '人工交接', sandbox: '沙箱模拟',
};
export type PublishOption = { accountId: string; variantId: string; recommended: PublishMode | null; existingTaskId?: string;
  existingTaskStatus?: TaskStatus; existingTaskMode?: PublishMode | null;
  modes: { mode: PublishMode; available: boolean; reason: string | null }[] };
export type TaskDetail = Task & {
  notificationDeliveries?: {
    id: string; kind: 'handoff_ready' | 'overdue_reminder' | 'assignment_changed' | 'publish_succeeded' | 'publish_failed' | 'publish_unknown';
    status: 'pending' | 'sending' | 'sent' | 'failed' | 'skipped';
    attempts: number; scheduledAt: string; sentAt: string | null; lastError: string | null;
  }[];
  events: { id: string; kind: string; toStatus: TaskStatus | null; actorId: string | null;
    createdAt: string; reason: string | null;
    details?: {
      assignmentAction?: 'assign' | 'claim' | 'accept' | 'decline' | 'request_transfer';
      assignment?: { managerOverride?: boolean };
      outcome?: string; verification?: string; previousScheduledAt?: string; scheduledAt?: string;
      remoteId?: string | null;
      previous?: { evidenceAssetId?: string | null; remoteUrl?: string | null };
    } }[];
};
export type Handoff = Pick<Variant, 'title' | 'body' | 'tags' | 'version'> & {
  assets: (Picture & { url: string })[];
  profileUrl?: string | null;
  video?: (VideoAsset & { url: string }) | null;
};
export type BrowserTaskCapture = {
  taskId: string;
  detectedUrl: string;
  detectedId: string | null;
  detectedAt: string;
};
export type BrowserTaskStatus = {
  draftUrl?: string | null;
  manualRequired?: boolean;
  managedByWorker?: boolean;
  enabled: boolean;
  opened: boolean;
  activeForTask: boolean;
  sessionId: string | null;
  targetUrl: string | null;
  filled: string[];
  manualSteps: string[];
  capture: BrowserTaskCapture | null;
};
export type BrowserOpenResult = {
  sessionId: string;
  targetUrl?: string;
  filled?: string[];
  manualSteps?: string[];
  message: string;
};

export const roleLabel: Record<Role, string> = {
  owner: '负责人', editor: '编辑', reviewer: '审核员', operator: '运营', viewer: '只读成员',
};
export const taskLabel: Record<TaskStatus, string> = {
  scheduled: '待执行', dispatching: '处理中', paused: '已暂停', handed_off: '待回填', submitted: '已受理',
  under_review: '平台审核中', published: '已发布', failed: '失败', unknown: '待核实', verified: '已核实', canceled: '已取消',
};
export type WorkerMonitorLoopState = {
  lastStartedAt: string | null;
  lastCompletedAt: string | null;
  lastDurationMs: number | null;
  consecutiveFailures: number;
  lastError: string | null;
};

export type WorkerMonitorSnapshot = {
  checkedAt: string;
  status: 'healthy' | 'warning' | 'degraded';
  warnings: string[];
  workers: {
    activeCount: number;
    staleCount: number;
    items: {
      workerId: string;
      /** 工作室接口已脱敏，不返回主机名与 PID */
      hostname?: string;
      pid?: number;
      status: 'running' | 'draining' | 'stopped';
      stale: boolean;
      maxConcurrency: number;
      activeTasks: number;
      lastHeartbeatAt: string;
      startedAt: string;
      expiresAt: string;
      lastError: string | null;
      loopStates: Record<string, WorkerMonitorLoopState>;
    }[];
  };
  backlog: {
    dueScheduledTasks: number;
    dispatchingTasks: number;
    expiredLeaseTasks: number;
    overdueHandoffTasks: number;
    dueNotifications: number;
    dueTopicSources: number;
    oldestDueScheduledAgeSeconds: number | null;
    failedTasks: number;
    unknownTasks: number;
    longBacklogTasks: number;
    overdueReceiptTasks: number;
  };
  thresholds: { longBacklogSeconds: number; receiptWaitingSeconds: number };
  recentTasks: {
    id: string; title: string; status: TaskStatus; scheduledAt: string; updatedAt: string;
    handedOffAt: string | null; leaseExpiresAt: string | null; needsVerification: boolean; receiptRecordedAt: string | null;
    account: { id: string; displayName: string; platform: Platform; operator: string | null };
    latestEvent: { kind: string; createdAt: string } | null;
  }[];
  recentEvents: { id: string; taskId: string; title: string; kind: string;
    toStatus: TaskStatus | null; createdAt: string }[];
};

export const canEdit = (role: Role) => role === 'owner' || role === 'editor';
export const canReview = (role: Role) => canEdit(role) || role === 'reviewer';
export const canRecord = (role: Role) => canEdit(role) || role === 'operator';
export const canMonitorWorker = (role: Role) => role === 'owner' || role === 'operator';

export type QrLoginState =
  | 'WAITING_SCAN'
  | 'SCANNED'
  | 'VERIFYING'
  | 'QR_EXPIRED'
  | 'VERIFY_FAILED'
  | 'SAVE_FAILED'
  | 'NETWORK_ERROR'
  | 'RATE_LIMITED'
  | 'CONNECTED'
  | 'CANCELED';

export type QrBusinessState =
  | 'WAITING_SCAN'
  | 'SCANNED'
  | 'VERIFYING'
  | 'QR_EXPIRED'
  | 'VERIFY_FAILED'
  | 'SAVE_FAILED'
  | 'CONNECTED'
  | 'CANCELED';

export type LegacyQrStatus = 'pending' | 'scanned' | 'expired' | 'denied' | 'connected';

export type QrPollResult = {
  id: string;
  state: QrLoginState;
  businessState: QrBusinessState;
  status: LegacyQrStatus;
  code: number | null;
  message: string;
  expiresAt: number;
  retryAfterMs?: number;
  accountId?: string;
  canRetry?: boolean;
};

export type BilibiliQrStartResult = QrPollResult & {
  verificationUrl: string;
};

export class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export type ApiRequestOptions = {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  keepalive?: boolean;
  timeoutMs?: number;
};

export async function api<T>(path: string, options: ApiRequestOptions = {}): Promise<T> {
  const form = options.body instanceof FormData;
  const blob = options.body instanceof Blob ? options.body : undefined;
  const timeoutController = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onCallerAbort = () => {
    timeoutController.abort(options.signal?.reason);
  };
  if (options.signal) {
    if (options.signal.aborted) {
      timeoutController.abort(options.signal.reason);
    } else {
      options.signal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }
  if (options.timeoutMs && options.timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      timeoutController.abort();
    }, options.timeoutMs);
  }
  let response: Response;
  try {
    const defaultHeaders: Record<string, string> = {};
    if (blob) {
      defaultHeaders['content-type'] = blob.type || 'video/mp4';
      defaultHeaders['x-video-size'] = String(blob.size);
    } else if (options.body !== undefined && !form) {
      defaultHeaders['content-type'] = 'application/json';
    }
    response = await fetch(`/api${path}`, {
      method: options.method ?? 'GET',
      headers: options.headers ? { ...defaultHeaders, ...options.headers } : (Object.keys(defaultHeaders).length ? defaultHeaders : undefined),
      body: blob ?? (form ? options.body as FormData : JSON.stringify(options.body)),
      signal: timeoutController.signal,
      keepalive: options.keepalive,
      cache: 'no-store',
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    if (timedOut) throw new ApiError(408, '请求超时，请检查网络连接或服务端状态后重试。');
    throw new ApiError(0, '无法连接服务，请确认 API 已启动或检查网络后重试。');
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    options.signal?.removeEventListener('abort', onCallerAbort);
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 401 && !path.startsWith('/auth/')) window.dispatchEvent(new Event('matrixark-session-expired'));
    const issue = Array.isArray(data?.issues) ? data.issues[0]?.message : undefined;
    const message = issue || (typeof data?.message === 'string' ? data.message : null);
    const method = (options.method ?? 'GET').toUpperCase();
    if (response.status === 404 && typeof message === 'string' && message.toUpperCase().startsWith(`CANNOT ${method} /`)) {
      throw new ApiError(404, '当前 API 未提供此功能。请启动与工作台同版本的 API，再重试。');
    }
    if (response.status >= 502 && response.status <= 504 && message && message !== 'Bad Gateway') {
      throw new ApiError(response.status, message);
    }
    throw new ApiError(response.status, response.status >= 500
      ? 'API 暂时不可用，请稍后重试。' : message ?? (response.status === 404 ? '当前 API 未提供此功能或服务未启动。' : '请求未能完成'));
  }
  if (data === null) throw new ApiError(response.status, 'API 返回了无法读取的数据');
  return data as T;
}

export const post = <T,>(
  path: string,
  body: unknown,
  options: Omit<ApiRequestOptions, 'method' | 'body'> = {},
) => api<T>(path, { ...options, method: 'POST', body });
export const fileBody = (file: File) => {
  const body = new FormData();
  body.set('file', file);
  return body;
};
export const scopeFor = (id: string) => `/workspaces/${encodeURIComponent(id)}`;
export const imageUrl = (scope: string, id: string) => `/api${scope}/assets/${encodeURIComponent(id)}`;

export function formatTime(value: string) {
  return new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short', hourCycle: 'h23' }).format(new Date(value));
}

export function useResource<T>(path: string | null, pollMs = 0) {
  const [record, setRecord] = useState<{ path: string; data?: T; error?: string }>();
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    let inProgress = false;
    async function load() {
      if (inProgress) return;
      inProgress = true;
      try {
        const data = await api<T>(path!, { signal: controller.signal });
        if (!controller.signal.aborted) setRecord({ path: path!, data });
      } catch (error) {
        if (!controller.signal.aborted) {
          setRecord((current) => ({ path: path!, data: current?.path === path ? current.data : undefined, error: messageOf(error) }));
        }
      } finally {
        inProgress = false;
      }
    }
    void load();
    const timer = pollMs ? setInterval(load, pollMs) : undefined;
    return () => { controller.abort(); clearInterval(timer); };
  }, [path, pollMs, revision]);
  const current = record?.path === path ? record : undefined;
  return { data: current?.data, error: current?.error, loading: Boolean(path && !current), refresh };
}

export function messageOf(error: unknown) {
  return error instanceof Error ? error.message : '操作未能完成';
}

export function useAction() {
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  function reset() { setError(''); setNotice(''); }
  async function run(work: () => Promise<void>, success = '') {
    if (running.current) return;
    running.current = true;
    reset();
    setBusy(true);
    try { await work(); if (success) { setNotice(success); pushToast(success, 'success'); } }
    catch (failure) { setError(messageOf(failure)); }
    finally { running.current = false; setBusy(false); }
  }
  return { busy, error, notice, reset, run };
}
