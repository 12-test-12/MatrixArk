import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Cookie, ExternalLink, KeyRound, RotateCcw, ScanLine, X } from 'lucide-react';
import qrcode from 'qrcode-generator';
import {
  api, ApiError, post, useAction,
  type BilibiliQrStartResult, type MatrixGroup, type Platform, type QrLoginState, type QrPollResult,
} from './api';
import type { OnboardingTab, PlatformSettings } from './account-shared';
import { pushToast } from './toast';
import { Feedback } from './ui';
import { BilibiliBrowserPanel } from './bilibili-browser-panel';
import { AppCredentials, BilibiliConnection } from './account-connection-forms';

function makeQrDataUrl(text: string) {
  const code = qrcode(0, 'M');
  code.addData(text);
  code.make();
  return code.createDataURL(4, 16);
}

const qrPlatforms = {
  bilibili: {
    hint: '无需开放平台审批：直接生成 B 站官方网页登录二维码，手机扫码后自动拉取 UID、昵称并加密保存会话 Cookie。',
    buttonLabel: '生成 B 站网页登录二维码',
    busyLabel: '正在生成二维码…',
    alt: 'B 站网页登录二维码',
    startStatus: '请打开手机 B 站 App 扫描二维码。',
    pendingStatus: '等待使用手机 B 站 App 扫码…',
    scannedStatus: '手机已扫码，请在 B 站 App 点击确认登录。',
    connectedToast: 'B 站账号扫码接入成功。',
    startPath: '/bilibili/qr',
    pollPath: (id: string) => `/bilibili/qr/${id}/poll`,
  },
  xiaohongshu: {
    hint: '使用小红书 App 扫码确认登录与账号核验（开放平台 Web 扫码应用可在下方折叠区配置；未配置开放平台时也可使用「账号密码」或「Cookie 导入」）。',
    buttonLabel: '生成小红书扫码二维码',
    busyLabel: '正在生成二维码…',
    alt: '小红书扫码登录二维码',
    startStatus: '请打开手机小红书 App 扫描二维码。',
    pendingStatus: '等待使用手机小红书 App 扫码…',
    scannedStatus: '手机已扫码，请在小红书 App 点击确认授权。',
    connectedToast: '小红书账号扫码接入成功。',
    startPath: '/xiaohongshu/authorize',
    pollPath: (id: string) => `/xiaohongshu/authorize/${id}/poll`,
  },
} satisfies Record<Platform, {
  hint: string; buttonLabel: string; busyLabel: string; alt: string;
  startStatus: string; pendingStatus: string; scannedStatus: string; connectedToast: string;
  startPath: string; pollPath: (id: string) => string;
}>;

type QrTicketView = {
  platform: Platform;
  id: string;
  image: string;
  userCode?: string;
  expiresAt?: number;
  state: QrLoginState;
  canRetry?: boolean;
};

const QR_BADGES: Record<QrLoginState, { label: string; tone: string }> = {
  WAITING_SCAN: { label: '等待扫码', tone: 'is-waiting' },
  SCANNED: { label: '已扫码', tone: 'is-scanned' },
  VERIFYING: { label: '正在核验', tone: 'is-verifying' },
  NETWORK_ERROR: { label: '网络波动', tone: 'is-warning' },
  RATE_LIMITED: { label: '查询受限', tone: 'is-warning' },
  VERIFY_FAILED: { label: '核验失败', tone: 'is-danger' },
  SAVE_FAILED: { label: '保存失败', tone: 'is-danger' },
  QR_EXPIRED: { label: '已过期', tone: 'is-danger' },
  CANCELED: { label: '已取消', tone: 'is-waiting' },
  CONNECTED: { label: '已接入', tone: 'is-scanned' },
};

function isTerminalQrState(state: QrLoginState): boolean {
  return state === 'CONNECTED' || state === 'QR_EXPIRED' || state === 'CANCELED';
}

function formatQrCountdown(ms: number): string {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

export function OnboardingPanel({
  open, defaultGroupId, onClose, accountsPath, settingsPath, settings, canConfigure, groups, hasOfficialBili, onDone,
}: {
  open: boolean; defaultGroupId: string; onClose: () => void;
  accountsPath: string; settingsPath: string; settings?: PlatformSettings; canConfigure: boolean;
  groups: MatrixGroup[]; hasOfficialBili: boolean; onDone: () => void;
}) {
  const [tab, setTab] = useState<OnboardingTab>('qr');
  const [platform, setPlatform] = useState<Platform>('bilibili');
  const [groupId, setGroupId] = useState(defaultGroupId);
  const [qrTicket, setQrTicket] = useState<QrTicketView>();
  const [qrStatus, setQrStatus] = useState('');
  const [qrNoticeError, setQrNoticeError] = useState<string>();
  const [autoPaused, setAutoPaused] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [xhsSettingsOpen, setXhsSettingsOpen] = useState(false);

  const qrAction = useAction();
  const pwdAction = useAction();
  const cookieAction = useAction();

  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  const qrTicketRef = useRef<QrTicketView | undefined>(qrTicket);
  qrTicketRef.current = qrTicket;

  const inFlightPollRef = useRef<AbortController | null>(null);
  const pollGenerationRef = useRef(0);
  const skipRestoreRef = useRef(false);

  function cancelBiliTicketRemote(id: string) {
    void post(`${accountsPath}/bilibili/qr/${encodeURIComponent(id)}/cancel`, {}).catch(() => {});
  }

  function closeQrTicket(options: { cancelRemote?: boolean; suppressRestore?: boolean; statusText?: string } = {}) {
    pollGenerationRef.current += 1;
    inFlightPollRef.current?.abort();
    inFlightPollRef.current = null;
    const current = qrTicketRef.current;
    if (options.cancelRemote && current?.platform === 'bilibili' && !isTerminalQrState(current.state)) {
      cancelBiliTicketRemote(current.id);
    }
    if (options.suppressRestore) {
      skipRestoreRef.current = true;
    }
    setQrTicket(undefined);
    setQrStatus(options.statusText ?? '');
    setQrNoticeError(undefined);
    setAutoPaused(false);
    qrAction.reset();
  }

  useEffect(() => {
    if (open) {
      setGroupId(defaultGroupId);
    } else {
      pollGenerationRef.current += 1;
      inFlightPollRef.current?.abort();
      inFlightPollRef.current = null;
      skipRestoreRef.current = false;
    }
  }, [open, defaultGroupId]);

  useEffect(() => {
    if (!open || tab !== 'qr' || platform !== 'bilibili' || qrTicket || skipRestoreRef.current) return;
    const controller = new AbortController();
    void api<(BilibiliQrStartResult) | null>(`${accountsPath}/bilibili/qr/active`, {
      signal: controller.signal,
      timeoutMs: 8000,
    }).then((active) => {
      if (!active || controller.signal.aborted) return;
      if (active.expiresAt <= Date.now() && active.state !== 'SAVE_FAILED' && active.state !== 'VERIFY_FAILED') return;
      setNowMs(Date.now());
      setAutoPaused(false);
      setQrNoticeError(undefined);
      setQrTicket({
        platform: 'bilibili',
        id: active.id,
        image: makeQrDataUrl(active.verificationUrl),
        expiresAt: active.expiresAt,
        state: active.state,
        canRetry: active.canRetry,
      });
      setQrStatus(active.message);
    }).catch(() => {});
    return () => controller.abort();
  }, [open, tab, platform, qrTicket, accountsPath]);

  useEffect(() => {
    if (!open || tab !== 'qr' || !qrTicket?.expiresAt || isTerminalQrState(qrTicket.state)) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [open, tab, qrTicket?.id, qrTicket?.expiresAt, qrTicket?.state]);

  async function executePoll(
    ticket: QrTicketView,
    manual: boolean,
    signal: AbortSignal,
  ): Promise<{ continuePolling: boolean; nextDelayMs: number; transientFailure: boolean }> {
    const cfg = qrPlatforms[ticket.platform];

    if (ticket.platform === 'bilibili') {
      const res = await post<QrPollResult>(
        `${accountsPath}${cfg.pollPath(ticket.id)}${manual ? '?manual=true' : ''}`,
        {},
        { signal, timeoutMs: 12000 },
      );
      if (signal.aborted) return { continuePolling: false, nextDelayMs: 0, transientFailure: false };

      setQrStatus(res.message);
      setQrNoticeError(undefined);

      if (res.state === 'CONNECTED') {
        setQrTicket(undefined);
        setQrStatus('');
        setAutoPaused(false);
        skipRestoreRef.current = false;
        pushToast(cfg.connectedToast, 'success');
        onDoneRef.current();
        return { continuePolling: false, nextDelayMs: 0, transientFailure: false };
      }

      if (res.state === 'QR_EXPIRED' || res.state === 'CANCELED') {
        skipRestoreRef.current = true;
        setAutoPaused(false);
        setQrTicket((prev) => (prev && prev.id === ticket.id ? { ...prev, state: res.state, canRetry: false } : prev));
        return { continuePolling: false, nextDelayMs: 0, transientFailure: false };
      }

      if (res.state === 'VERIFY_FAILED' || res.state === 'SAVE_FAILED') {
        setAutoPaused(false);
        setQrTicket((prev) => (
          prev && prev.id === ticket.id
            ? { ...prev, state: res.state, canRetry: Boolean(res.canRetry) }
            : prev
        ));
        return { continuePolling: false, nextDelayMs: 0, transientFailure: false };
      }

      if (res.state === 'NETWORK_ERROR' || res.state === 'RATE_LIMITED') {
        setQrTicket((prev) => (
          prev && prev.id === ticket.id
            ? { ...prev, state: res.state, canRetry: true }
            : prev
        ));
        return {
          continuePolling: true,
          nextDelayMs: res.retryAfterMs ?? (res.state === 'RATE_LIMITED' ? 5000 : 3500),
          transientFailure: true,
        };
      }

      setQrTicket((prev) => (
        prev && prev.id === ticket.id
          ? { ...prev, state: res.state, expiresAt: res.expiresAt, canRetry: false }
          : prev
      ));
      return {
        continuePolling: true,
        nextDelayMs: res.state === 'SCANNED' || res.state === 'VERIFYING' ? 1500 : 2000,
        transientFailure: false,
      };
    }

    const res = await post<{ status: 'pending' | 'scanned' | 'expired' | 'denied' | 'connected' }>(
      `${accountsPath}${cfg.pollPath(ticket.id)}`,
      {},
      { signal, timeoutMs: 12000 },
    );
    if (signal.aborted) return { continuePolling: false, nextDelayMs: 0, transientFailure: false };

    if (res.status === 'scanned') {
      setQrStatus(cfg.scannedStatus);
      setQrTicket((prev) => (prev && prev.id === ticket.id ? { ...prev, state: 'SCANNED' } : prev));
      return { continuePolling: true, nextDelayMs: 1500, transientFailure: false };
    }
    if (res.status === 'pending') {
      setQrStatus(cfg.pendingStatus);
      setQrTicket((prev) => (prev && prev.id === ticket.id ? { ...prev, state: 'WAITING_SCAN' } : prev));
      return { continuePolling: true, nextDelayMs: 2000, transientFailure: false };
    }
    if (res.status === 'expired' || res.status === 'denied') {
      setQrTicket(undefined);
      const msg = res.status === 'denied' ? '授权未通过，请重新生成二维码。' : '二维码已过期，请重新生成。';
      setQrStatus(msg);
      return { continuePolling: false, nextDelayMs: 0, transientFailure: false };
    }

    setQrTicket(undefined);
    setQrStatus('');
    pushToast(cfg.connectedToast, 'success');
    onDoneRef.current();
    return { continuePolling: false, nextDelayMs: 0, transientFailure: false };
  }

  useEffect(() => {
    if (
      !open
      || tab !== 'qr'
      || !qrTicket
      || qrTicket.platform !== platform
      || autoPaused
      || isTerminalQrState(qrTicket.state)
      || qrTicket.state === 'VERIFY_FAILED'
      || qrTicket.state === 'SAVE_FAILED'
    ) {
      return;
    }

    const activeTicket = qrTicket;
    const generation = ++pollGenerationRef.current;
    let timerId: number | undefined;
    let consecutiveFailures = 0;
    let unmounted = false;

    async function scheduleNext(delayMs: number) {
      if (unmounted || pollGenerationRef.current !== generation) return;
      timerId = window.setTimeout(async () => {
        if (unmounted || pollGenerationRef.current !== generation) return;
        if (inFlightPollRef.current) {
          void scheduleNext(1000);
          return;
        }
        const controller = new AbortController();
        inFlightPollRef.current = controller;
        try {
          const outcome = await executePoll(activeTicket, false, controller.signal);
          if (inFlightPollRef.current === controller) inFlightPollRef.current = null;
          if (unmounted || pollGenerationRef.current !== generation) return;

          if (!outcome.continuePolling) return;
          if (outcome.transientFailure) {
            consecutiveFailures += 1;
            if (consecutiveFailures >= 6) {
              setAutoPaused(true);
              setQrNoticeError('连续多次查询未收到有效响应，已暂停自动轮询。若二维码仍在有效期内，可点击「立即重试」。');
              return;
            }
          } else {
            consecutiveFailures = 0;
            setQrNoticeError(undefined);
          }
          void scheduleNext(outcome.nextDelayMs);
        } catch (error) {
          if (inFlightPollRef.current === controller) inFlightPollRef.current = null;
          if (controller.signal.aborted || unmounted || pollGenerationRef.current !== generation) return;

          if (error instanceof ApiError && error.status === 404) {
            skipRestoreRef.current = true;
            setQrTicket(undefined);
            setQrStatus('');
            setQrNoticeError('扫码会话不存在或已被服务端清理，请重新生成二维码。');
            return;
          }

          consecutiveFailures += 1;
          const message = error instanceof ApiError
            ? error.message
            : '查询扫码状态时出现临时网络异常，二维码仍有效。';
          setQrTicket((prev) => (
            prev && prev.id === activeTicket.id ? { ...prev, state: 'NETWORK_ERROR', canRetry: true } : prev
          ));
          setQrNoticeError(message);

          if (consecutiveFailures >= 6) {
            setAutoPaused(true);
            setQrStatus('自动轮询已暂停，可点击「立即重试」恢复检查或重新生成二维码。');
            return;
          }
          void scheduleNext(Math.min(6000, 2500 + consecutiveFailures * 1000));
        }
      }, delayMs);
    }

    void scheduleNext(1500);

    return () => {
      unmounted = true;
      pollGenerationRef.current += 1;
      if (timerId !== undefined) window.clearTimeout(timerId);
      inFlightPollRef.current?.abort();
      inFlightPollRef.current = null;
    };
  }, [open, tab, qrTicket?.id, qrTicket?.platform, platform, autoPaused]);

  function startQr() {
    skipRestoreRef.current = false;
    setQrStatus('');
    setQrNoticeError(undefined);
    setAutoPaused(false);
    const target = platform;
    const cfg = qrPlatforms[target];
    void qrAction.run(async () => {
      try {
        if (target === 'bilibili') {
          const current = qrTicketRef.current;
          if (current?.platform === 'bilibili' && !isTerminalQrState(current.state)) {
            cancelBiliTicketRemote(current.id);
          }
          const ticket = await post<BilibiliQrStartResult>(
            `${accountsPath}${cfg.startPath}`,
            { groupId: groupId || null },
            { timeoutMs: 12000 },
          );
          setNowMs(Date.now());
          setQrTicket({
            platform: 'bilibili',
            id: ticket.id,
            image: makeQrDataUrl(ticket.verificationUrl),
            expiresAt: ticket.expiresAt,
            state: ticket.state,
          });
          setQrStatus(ticket.message || cfg.startStatus);
          return;
        }
        const ticket = await post<{ id: string; verificationUrl: string; userCode?: string; expiresAt?: number }>(
          `${accountsPath}${cfg.startPath}`,
          { groupId: groupId || null },
          { timeoutMs: 12000 },
        );
        setNowMs(Date.now());
        setQrTicket({
          platform: target,
          id: ticket.id,
          userCode: ticket.userCode,
          expiresAt: ticket.expiresAt,
          image: makeQrDataUrl(ticket.verificationUrl),
          state: 'WAITING_SCAN',
        });
        setQrStatus(cfg.startStatus);
      } catch (failure) {
        if (target === 'xiaohongshu') setXhsSettingsOpen(true);
        throw failure;
      }
    });
  }

  function pollQrOnce() {
    const activeTicket = qrTicketRef.current;
    if (!activeTicket || isTerminalQrState(activeTicket.state)) return;
    pollGenerationRef.current += 1;
    inFlightPollRef.current?.abort();
    inFlightPollRef.current = null;
    setAutoPaused(false);
    setQrNoticeError(undefined);
    void qrAction.run(async () => {
      const controller = new AbortController();
      inFlightPollRef.current = controller;
      try {
        await executePoll(activeTicket, true, controller.signal);
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && error.status === 404) {
          skipRestoreRef.current = true;
          setQrTicket(undefined);
          setQrStatus('');
        }
        throw error;
      } finally {
        if (inFlightPollRef.current === controller) inFlightPollRef.current = null;
      }
    });
  }

  function submitPassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const rawTags = String(data.get('tags') ?? '');
    const tags = rawTags.split(/[,，、\s]+/).map((t) => t.trim()).filter(Boolean);
    void pwdAction.run(async () => {
      await post(`${accountsPath}/password`, {
        platform,
        displayName: String(data.get('displayName') ?? ''),
        loginIdentifier: String(data.get('loginIdentifier') ?? ''),
        password: String(data.get('password') ?? ''),
        profile: String(data.get('profile') ?? '').trim() || undefined,
        operator: String(data.get('operator') ?? '').trim() || undefined,
        alias: String(data.get('alias') ?? '').trim() || undefined,
        groupId: groupId || null,
        tags,
        egressIp: String(data.get('egressIp') ?? '').trim() || undefined,
        profileLabel: String(data.get('profileLabel') ?? '').trim() || undefined,
      });
      form.reset();
      pushToast('账号密码凭据已加密保存并加入发布列表。', 'success');
      onDone();
    }, '账号已通过账号密码方式安全登记。');
  }

  function submitCookie(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const rawTags = String(data.get('tags') ?? '');
    const tags = rawTags.split(/[,，、\s]+/).map((t) => t.trim()).filter(Boolean);
    void cookieAction.run(async () => {
      await post(`${accountsPath}/cookie`, {
        platform,
        cookie: String(data.get('cookie') ?? ''),
        displayName: String(data.get('displayName') ?? '').trim() || undefined,
        profileUrl: String(data.get('profileUrl') ?? '').trim() || undefined,
        operator: String(data.get('operator') ?? '').trim() || undefined,
        alias: String(data.get('alias') ?? '').trim() || undefined,
        groupId: groupId || null,
        tags,
        egressIp: String(data.get('egressIp') ?? '').trim() || undefined,
        profileLabel: String(data.get('profileLabel') ?? '').trim() || undefined,
      });
      form.reset();
      pushToast('Cookie 校验通过并已加密导入。', 'success');
      onDone();
    }, 'Cookie 已核验并加密保存，账号可用于排期与定期体检。');
  }

  const biliConfigured = Boolean(settings?.bilibili);
  const xhsConfigured = Boolean(settings?.xiaohongshu);
  const biliOAuthOrigin = settings?.bilibiliOAuthOrigin ?? (typeof window !== 'undefined' ? window.location.origin : '');
  const activeQr = qrPlatforms[platform];

  if (!open) return null;

  return <section className="card account-onboarding-card">
    <div className="card-heading">
      <div>
        <h2>添加发布账号</h2>
        <p className="muted small">通过扫码、账号密码、Cookie 或本地浏览器接入账号。</p>
      </div>
      <button type="button" className="button compact" onClick={onClose}>
        <X size={15} aria-hidden="true" />收起面板
      </button>
    </div>
    <div className="onboarding-body">
      <div className="onboarding-controls">
        <div className="filters" role="tablist" aria-label="接入方式">
          <button type="button" role="tab" aria-selected={tab === 'qr'} className={tab === 'qr' ? 'active' : undefined}
            onClick={() => setTab('qr')}>
            <ScanLine size={15} aria-hidden="true" /> 1. 扫码接入
          </button>
          <button type="button" role="tab" aria-selected={tab === 'password'} className={tab === 'password' ? 'active' : undefined}
            onClick={() => setTab('password')}>
            <KeyRound size={15} aria-hidden="true" /> 2. 账号密码
          </button>
          <button type="button" role="tab" aria-selected={tab === 'cookie'} className={tab === 'cookie' ? 'active' : undefined}
            onClick={() => setTab('cookie')}>
            <Cookie size={15} aria-hidden="true" /> 3. Cookie 导入
          </button>
          <button type="button" role="tab" aria-selected={tab === 'browser'} className={tab === 'browser' ? 'active' : undefined}
            onClick={() => setTab('browser')}>
            <ExternalLink size={15} aria-hidden="true" /> 4. 本地浏览器
          </button>
        </div>
        <div className="onboarding-target-row">
          <label>目标平台
            <select value={platform} disabled={qrAction.busy} onChange={(e) => {
              const next = e.target.value as Platform;
              closeQrTicket({ cancelRemote: true, suppressRestore: false });
              setPlatform(next);
              setXhsSettingsOpen(false);
            }}>
              <option value="bilibili">B 站</option>
              <option value="xiaohongshu">小红书</option>
            </select>
          </label>
          {tab !== 'browser' && <label>归属单一矩阵组 <small>选填</small>
            <select value={groupId} onChange={(e) => setGroupId(e.target.value)}>
              <option value="">暂不分组（未分组）</option>
              {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
            </select>
          </label>}
        </div>
      </div>

      {tab === 'browser' && <div className="onboarding-panel">
        {platform === 'bilibili' ? <BilibiliBrowserPanel accountsPath={accountsPath} onChanged={onDone} />
          : <p className="muted small">本地浏览器会话目前支持 B 站，请切换目标平台。</p>}
      </div>}
      {tab === 'qr' && <div className="onboarding-panel">
        <div className="form-stack">
          <p className="muted small">{activeQr.hint}</p>
          {qrTicket ? (() => {
            const badge = QR_BADGES[qrTicket.state];
            const remainingMs = qrTicket.expiresAt ? Math.max(0, qrTicket.expiresAt - nowMs) : null;
            const terminal = isTerminalQrState(qrTicket.state);
            const needRegenerate = qrTicket.state === 'QR_EXPIRED' || qrTicket.state === 'CANCELED' || qrTicket.state === 'VERIFY_FAILED';
            const primaryPollLabel = qrTicket.state === 'SAVE_FAILED'
              ? '重试保存账号'
              : autoPaused || qrTicket.state === 'NETWORK_ERROR' || qrTicket.state === 'RATE_LIMITED'
                ? '立即重试'
                : '检查扫码结果';
            return <div className="qr-box">
              <img src={qrTicket.image} width={188} height={188}
                alt={qrTicket.userCode ? `${activeQr.alt}，授权码 ${qrTicket.userCode}` : activeQr.alt} />
              <div className="form-stack">
                <div className="qr-status-head">
                  <span className={`qr-state-badge ${badge.tone}`}>{badge.label}</span>
                  {remainingMs !== null && !terminal && (
                    <span className={`qr-countdown${remainingMs <= 30_000 ? ' is-urgent' : ''}`}>
                      {remainingMs > 0 ? `有效倒计时 ${formatQrCountdown(remainingMs)}` : '正在确认二维码有效期…'}
                    </span>
                  )}
                </div>
                <p role="status">{qrStatus}</p>
                {qrNoticeError && <p className="muted small" role="alert">{qrNoticeError}</p>}
                {qrTicket.userCode && <p className="muted small">授权确认码：<code>{qrTicket.userCode}</code></p>}
                <div className="actions">
                  {!terminal && qrTicket.state !== 'VERIFY_FAILED' && (
                    <button type="button" className="button primary compact" onClick={pollQrOnce} disabled={qrAction.busy}>
                      {primaryPollLabel}
                    </button>
                  )}
                  {(needRegenerate || qrTicket.state === 'NETWORK_ERROR') && (
                    <button type="button" className={`button compact${needRegenerate ? ' primary' : ''}`} onClick={startQr} disabled={qrAction.busy}>
                      <RotateCcw size={14} aria-hidden="true" />重新生成二维码
                    </button>
                  )}
                  <button
                    type="button"
                    className="button compact"
                    onClick={() => closeQrTicket({ cancelRemote: true, suppressRestore: true })}
                  >
                    关闭二维码
                  </button>
                </div>
              </div>
            </div>;
          })() : <div className="actions">
            <button type="button" className="button primary" onClick={startQr} disabled={qrAction.busy}>
              <ScanLine size={16} aria-hidden="true" />{qrAction.busy ? activeQr.busyLabel : activeQr.buttonLabel}
            </button>
          </div>}
          <Feedback error={qrAction.error ?? qrNoticeError} notice={qrTicket ? undefined : qrStatus} />
          {platform === 'bilibili' ? (
            biliConfigured && !settings?.bilibiliSandbox ? (
              <div className="account-drawer-card form-stack">
                <div className="account-drawer-section-head">
                  <strong>开放平台官方自动投稿（OAuth 授权通道）</strong>
                  <span className="badge violet">已配置开放平台凭据</span>
                </div>
                <p className="muted small">
                  上方的「B 站网页登录二维码」仅用于账号登记与人工交接（<code>manual</code>）；若要让 B 站账号进入「官方自动投稿（<code>official</code>）」通道（当前支持专栏图文自动投稿与成效回读），请使用下方 OAuth 授权连接真实账号：
                </p>
                {canConfigure && <label>B 站授权回调地址
                  <input readOnly value={biliOAuthOrigin + '/api/channels/bilibili/oauth/callback'}
                    onFocus={(e) => e.currentTarget.select()} />
                </label>}
                <BilibiliConnection path={`${accountsPath}/bilibili`} hasAccounts={hasOfficialBili} onConnected={onDone} />
                {canConfigure && <details className="source">
                  <summary>更新开放平台应用 ID / 密钥</summary>
                  <div className="form-stack">
                    <AppCredentials path={`${settingsPath}/bilibili`} platform="bilibili" configured={biliConfigured} onSaved={onDone} />
                  </div>
                </details>}
              </div>
            ) : <details className="source" open={canConfigure}>
              <summary>开放平台专栏自动投稿与授权设置</summary>
              <div className="form-stack">
                {canConfigure && !settings?.bilibiliSandbox && <label>B 站授权回调地址
                  <input readOnly value={biliOAuthOrigin + '/api/channels/bilibili/oauth/callback'}
                    onFocus={(e) => e.currentTarget.select()} />
                </label>}
                {canConfigure && <AppCredentials path={`${settingsPath}/bilibili`} platform="bilibili" configured={biliConfigured} onSaved={onDone} />}
                {settings?.bilibiliSandbox ? <p className="muted small">当前为沙箱模式。</p>
                  : biliConfigured && <BilibiliConnection path={`${accountsPath}/bilibili`} hasAccounts={hasOfficialBili} onConnected={onDone} />}
              </div>
            </details>
          ) : <details className="source" open={xhsSettingsOpen} onToggle={(e) => setXhsSettingsOpen(e.currentTarget.open)}>
            <summary>开放平台扫码与身份核验设置</summary>
            <div className="form-stack">
              {canConfigure
                ? <AppCredentials path={`${settingsPath}/xiaohongshu`} platform="xiaohongshu" configured={xhsConfigured} onSaved={onDone} />
                : <p className="muted small">{xhsConfigured
                    ? '当前工作室已配置小红书开放平台扫码凭据，可直接点击上方生成二维码。'
                    : '尚未配置小红书开放平台扫码凭据；需由工作室负责人配置，或改用「2. 账号密码」「3. Cookie 导入」。'}</p>}
            </div>
          </details>}
        </div>
      </div>}

      {tab === 'password' && <form className="form-stack onboarding-panel" onSubmit={submitPassword}>
        <p className="muted small">密码与登录账号均由服务端 AES-256-GCM 加密托管（列表只显示脱敏标识），不在页面中明文回显或导出，不自动绕过平台验证码。</p>
        <div className="account-form-fields">
          <label>账号显示名称<input name="displayName" required maxLength={60} placeholder="例如 测评主号" disabled={pwdAction.busy} /></label>
          <label>登录账号（手机号 / 邮箱 / 用户名）<input name="loginIdentifier" required maxLength={120} autoComplete="off" disabled={pwdAction.busy} /></label>
          <label>登录密码<input name="password" type="password" required maxLength={256} autoComplete="new-password" disabled={pwdAction.busy} /></label>
          <label>{platform === 'bilibili' ? 'B 站 UID 或空间链接' : '小红书主页链接或用户 ID'} <small>选填</small>
            <input name="profile" maxLength={1000}
              placeholder={platform === 'bilibili' ? '例如 123456' : '例如 https://www.xiaohongshu.com/user/profile/...'}
              disabled={pwdAction.busy} />
          </label>
          <label>运营负责人 <small>选填</small><input name="operator" maxLength={40} placeholder="例如 林舟" disabled={pwdAction.busy} /></label>
          <label>内部备注名 <small>选填</small><input name="alias" maxLength={60} placeholder="如 科技测评-大号" disabled={pwdAction.busy} /></label>
        </div>
        <label>标签 <small>逗号或空格分隔，最多 12 个</small><input name="tags" maxLength={160} placeholder="主号 科技测评" disabled={pwdAction.busy} /></label>
        <details className="source">
          <summary>网络与环境隔离标签（选填，用于 IP 碰撞与体检）</summary>
          <div className="account-form-fields">
            <label>出口 IP / 代理节点 <small>同平台同 IP 将触发冲突提醒</small>
              <input name="egressIp" maxLength={64} placeholder="例如 203.0.113.10 或 HK-住宅-01" disabled={pwdAction.busy} />
            </label>
            <label>浏览器 Profile / 设备槽位 <small>选填</small>
              <input name="profileLabel" maxLength={64} placeholder={platform === 'bilibili' ? '例如 Bili-Env-01' : '例如 XHS-Env-01'} disabled={pwdAction.busy} />
            </label>
          </div>
        </details>
        <Feedback error={pwdAction.error} notice={pwdAction.notice} />
        <div className="actions">
          <button type="submit" className="button primary" disabled={pwdAction.busy}>{pwdAction.busy ? '正在加密保存…' : '加密保存账号密码'}</button>
        </div>
      </form>}

      {tab === 'cookie' && <form className="form-stack onboarding-panel" onSubmit={submitCookie}>
        <p className="muted small">
          {platform === 'bilibili'
            ? '粘贴浏览器登录后包含 SESSDATA 的 Cookie（文本或 JSON 数组），服务端会自动调用 B 站接口核验有效性与昵称，并解析过期时间。'
            : '粘贴小红书网页版 / 创作平台包含 web_session 或 a1 的 Cookie（文本或 JSON 数组），服务端加密保存并纳入状态巡检。'}
        </p>
        <label>Cookie 内容<textarea name="cookie" rows={3} required maxLength={32768} spellCheck={false}
          placeholder={platform === 'bilibili'
            ? '例如 SESSDATA=...; bili_jct=...; 或浏览器导出的 JSON Cookie 数组'
            : '例如 a1=...; web_session=...; 或浏览器导出的 JSON Cookie 数组'}
          disabled={cookieAction.busy} /></label>
        <div className="account-form-fields">
          <label>账号显示名称 {platform === 'bilibili' ? <small>选填，留空自动获取昵称</small> : <small>必填</small>}
            <input name="displayName" required={platform === 'xiaohongshu'} maxLength={60} placeholder="输入便于区分的账号名" disabled={cookieAction.busy} />
          </label>
          {platform === 'xiaohongshu' && <label>小红书主页链接或用户 ID <small>选填，含创作者 ID 时自动补全</small>
            <input name="profileUrl" maxLength={1000} placeholder="https://www.xiaohongshu.com/user/profile/..." disabled={cookieAction.busy} />
          </label>}
          <label>运营负责人 <small>选填</small><input name="operator" maxLength={40} disabled={cookieAction.busy} /></label>
          <label>内部备注名 <small>选填</small><input name="alias" maxLength={60} disabled={cookieAction.busy} /></label>
          <label>标签 <small>选填</small><input name="tags" maxLength={160} placeholder="主号 图文" disabled={cookieAction.busy} /></label>
        </div>
        <details className="source">
          <summary>网络与环境隔离标签（选填，用于 IP 碰撞与体检）</summary>
          <div className="account-form-fields">
            <label>出口 IP / 代理节点 <small>同平台同 IP 将触发冲突提醒</small>
              <input name="egressIp" maxLength={64} placeholder="例如 203.0.113.10 或 SH-静态-02" disabled={cookieAction.busy} />
            </label>
            <label>浏览器 Profile / 设备槽位 <small>选填</small>
              <input name="profileLabel" maxLength={64} placeholder={platform === 'bilibili' ? '例如 Bili-Env-02' : '例如 XHS-Env-02'} disabled={cookieAction.busy} />
            </label>
          </div>
        </details>
        <Feedback error={cookieAction.error} notice={cookieAction.notice} />
        <div className="actions">
          <button type="submit" className="button primary" disabled={cookieAction.busy}>{cookieAction.busy ? '正在校验导入…' : '校验并导入 Cookie'}</button>
        </div>
      </form>}
    </div>
  </section>;
}