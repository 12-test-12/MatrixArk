import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  AlertTriangle, BarChart3, Check, ExternalLink, Pencil, RefreshCw, ShieldAlert, ShieldCheck, X,
} from 'lucide-react';
import {
  api, formatTime, platformLabel, post, taskLabel, useAction, useResource,
  type Account, type AccountOperationsSummary, type AccountRiskEvent, type MatrixGroup,
} from './api';
import {
  accessMethodLabels, authStatusLabels, buildAccountStatusView, statusCategoryLabels,
  type HealthCheckDiagnostics,
} from './account-status';
import { riskKindLabels, type DrawerState, type DrawerTab, type PlatformSettings } from './account-shared';
import { askConfirm } from './confirm-dialog';
import { pushToast } from './toast';
import { Feedback, Loading, PlatformIcon } from './ui';
import { BilibiliBrowserPanel } from './bilibili-browser-panel';
import { BilibiliConnection } from './account-connection-forms';

const drawerTabs: { id: DrawerTab; label: string }[] = [
  { id: 'overview', label: '账号概览' },
  { id: 'auth', label: '授权与接入' },
  { id: 'capabilities', label: '业务能力' },
  { id: 'environment', label: '运行环境' },
  { id: 'risks', label: '风险与事件' },
];

export function AccountDetailsDrawer({
  account, drawer, isMobile, onTabChange, onClose, trial, showArchived, canManage, canReportRisk,
  groups, samePlatformPeers, accountsPath, settings, hasOfficialBili, diag, healthBusy, onRunHealthCheck, onChanged, onMetaSaved, openPerformance,
}: {
  account: Account;
  drawer: DrawerState;
  isMobile: boolean;
  onTabChange: (tab: DrawerTab) => void;
  onClose: () => void;
  trial?: boolean;
  showArchived: boolean;
  canManage: boolean;
  canReportRisk: boolean;
  groups: MatrixGroup[];
  samePlatformPeers: Account[];
  accountsPath: string;
  settings?: PlatformSettings;
  hasOfficialBili: boolean;
  diag?: HealthCheckDiagnostics;
  healthBusy: boolean;
  onRunHealthCheck: (accountId: string) => void;
  onChanged: () => void;
  onMetaSaved: (accountId: string) => void;
  openPerformance: (id: string) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const tablistRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const pressedOutsideRef = useRef(false);
  const activeAccountIdRef = useRef(account.id);
  const titleId = useId();
  const tabPrefix = useId();

  const [editingMeta, setEditingMeta] = useState(Boolean(drawer.editingMeta));
  const [reportingRisk, setReportingRisk] = useState(Boolean(drawer.reportingRisk));
  const [readCookieInput, setReadCookieInput] = useState('');
  const metaAction = useAction();
  const profileAction = useAction();
  const riskAction = useAction();
  const oauthAction = useAction();

  activeAccountIdRef.current = account.id;

  const risksRes = useResource<AccountRiskEvent[]>(
    drawer.tab === 'risks' ? `${accountsPath}/risks?accountId=${encodeURIComponent(account.id)}` : null,
  );
  const opsRes = useResource<AccountOperationsSummary>(
    drawer.tab === 'overview' ? `${accountsPath}/${encodeURIComponent(account.id)}/operations-summary` : null,
  );

  useEffect(() => {
    if (!isMobile) return;
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
  }, [isMobile]);

  useEffect(() => {
    if (isMobile) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (document.querySelector('[popover]:popover-open, dialog[open]')) return;
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isMobile, onClose]);

  useEffect(() => {
    setReadCookieInput('');
    metaAction.reset();
    profileAction.reset();
    riskAction.reset();
    oauthAction.reset();
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account.id]);

  useEffect(() => {
    if (drawer.editingMeta) setEditingMeta(true);
    if (drawer.reportingRisk) setReportingRisk(true);
  }, [drawer.editingMeta, drawer.reportingRisk]);

  useEffect(() => {
    if (!editingMeta) setReadCookieInput('');
  }, [editingMeta]);

  useEffect(() => () => {
    setReadCookieInput('');
  }, []);

  useEffect(() => {
    const tablist = tablistRef.current;
    if (!tablist || 'focusGroup' in HTMLElement.prototype) return;
    tablist.setAttribute('role', 'tablist');
    tablist.querySelectorAll<HTMLElement>('[data-drawer-tab]').forEach((tab) => {
      tab.setAttribute('role', 'tab');
    });
  }, []);

  const statusView = buildAccountStatusView(account, showArchived, diag);
  const methodLabel = account.accessMethod ? accessMethodLabels[account.accessMethod] : '手工接入';
  const accountLabel = account.alias ? `${account.alias}（${account.displayName}）` : account.displayName;
  const effectiveIpCollision = diag?.egressIpCollision ?? Boolean(account.egressIpCollision);
  const effectiveSeparated = diag?.readWriteSeparated ?? Boolean(account.readWriteSeparated);
  const lastChecked = statusView.riskEnv.checkedAt;

  function requestClose() {
    setReadCookieInput('');
    if (isMobile && dialogRef.current?.open) {
      dialogRef.current.close();
      return;
    }
    onClose();
  }

  function selectTab(nextTab: DrawerTab) {
    onTabChange(nextTab);
    const btn = tablistRef.current?.querySelector<HTMLElement>(`[data-drawer-tab="${nextTab}"]`);
    btn?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  function handleTabKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if ('focusGroup' in HTMLElement.prototype) return;
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const tabs = [...(tablistRef.current?.querySelectorAll<HTMLElement>('[data-drawer-tab]') ?? [])];
    if (!tabs.length) return;
    const current = tabs.indexOf(document.activeElement as HTMLElement);
    const nextIdx = event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? tabs.length - 1
        : (current + (event.key === 'ArrowLeft' ? -1 : 1) + tabs.length) % tabs.length;
    event.preventDefault();
    const nextBtn = tabs[nextIdx];
    const nextId = nextBtn?.dataset.drawerTab as DrawerTab | undefined;
    if (nextBtn && nextId) {
      nextBtn.focus({ preventScroll: true });
      selectTab(nextId);
    }
  }

  function saveProfileUrl(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const targetAccountId = account.id;
    const form = event.currentTarget;
    const data = new FormData(form);
    const profileUrl = String(data.get('profileUrl') ?? '').trim() || null;
    void profileAction.run(async () => {
      await api(`${accountsPath}/${targetAccountId}`, { method: 'PATCH', body: { profileUrl } });
      if (activeAccountIdRef.current !== targetAccountId) return;
      form.reset();
      pushToast('平台主页链接已保存。', 'success');
      onChanged();
    });
  }

  function saveMeta(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const targetAccountId = account.id;
    const data = new FormData(event.currentTarget);
    const rawTags = String(data.get('tags') ?? '');
    const tags = rawTags.split(/[,，、\s]+/).map((t) => t.trim()).filter(Boolean);
    const nextGroupId = String(data.get('groupId') ?? '').trim() || null;
    const nextReadAccountId = String(data.get('readAccountId') ?? '').trim() || null;
    const rawReadCookie = readCookieInput.trim();
    const clearReadCookie = data.get('clearReadCookie') === 'on';
    const nextReadLabel = String(data.get('readCookieLabel') ?? '').trim();
    void metaAction.run(async () => {
      await api(`${accountsPath}/${targetAccountId}`, {
        method: 'PATCH',
        body: {
          groupId: nextGroupId,
          alias: String(data.get('alias') ?? '').trim() || null,
          operator: String(data.get('operator') ?? '').trim(),
          tags,
          egressIp: String(data.get('egressIp') ?? '').trim() || null,
          profileLabel: String(data.get('profileLabel') ?? '').trim() || null,
          profileUrl: String(data.get('profileUrl') ?? '').trim() || null,
        },
      });
      if (!trial && (nextReadAccountId !== (account.readAccountId ?? null) || rawReadCookie || clearReadCookie || nextReadLabel !== (account.readCookieLabel ?? ''))) {
        await post(`${accountsPath}/${targetAccountId}/read-session`, {
          readAccountId: nextReadAccountId,
          ...(clearReadCookie ? { readCookie: null } : rawReadCookie ? { readCookie: rawReadCookie } : {}),
          ...(nextReadLabel ? { readCookieLabel: nextReadLabel } : {}),
        });
      }
      // 出口 IP、读会话或分组变化后旧的体检结论可能过期；先失效缓存，再判断是否还停留在该账号。
      onMetaSaved(targetAccountId);
      if (activeAccountIdRef.current !== targetAccountId) return;
      setReadCookieInput('');
      setEditingMeta(false);
      pushToast('账号分组、环境与读写分离配置已保存。', 'success');
    });
  }

  function submitRisk(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const targetAccountId = account.id;
    const form = event.currentTarget;
    const data = new FormData(form);
    void riskAction.run(async () => {
      const res = await post<{ feishuStatus: string }>(`${accountsPath}/${targetAccountId}/risk`, {
        level: String(data.get('level') ?? 'risk'),
        kind: String(data.get('kind') ?? 'manual_flagged'),
        message: String(data.get('message') ?? ''),
        forceNotify: true,
      });
      if (activeAccountIdRef.current !== targetAccountId) return;
      form.reset();
      setReportingRisk(false);
      pushToast(
        res.feishuStatus === 'sent' ? '风险已记录，并已推送飞书机器人告警。' : '风险已记录（未触发飞书或当前环境未启用推送）。',
        'info',
      );
      onChanged();
      risksRes.refresh();
    });
  }

  function resolveRisk() {
    const targetAccountId = account.id;
    void riskAction.run(async () => {
      await post(`${accountsPath}/${targetAccountId}/risk/resolve`, { note: '人工确认风险已处理', notify: true });
      if (activeAccountIdRef.current !== targetAccountId) return;
      setReportingRisk(false);
      pushToast('已解除该账号的风险状态。', 'success');
      onChanged();
      risksRes.refresh();
    });
  }

  const outsideDialog = (clientX: number, clientY: number) => {
    const dialog = dialogRef.current;
    if (!dialog) return false;
    const r = dialog.getBoundingClientRect();
    return clientX < r.left || clientX > r.right || clientY < r.top || clientY > r.bottom;
  };

  const activeTabId = `${tabPrefix}-${drawer.tab}`;
  const activeRiskEvents = (risksRes.data ?? []).filter((ev) => !ev.resolvedAt && ev.level !== 'normal');
  const latestOps = opsRes.data;
  const totalTasksCount = latestOps?.totalTasks ?? account.taskCount ?? 0;

  const content = (
    <>
      <header className="account-drawer-header">
        <div className="account-drawer-title-group">
          <PlatformIcon platform={account.platform} />
          <div className="account-drawer-heading">
            <h2 id={titleId}>{accountLabel}</h2>
            <p className="muted small">
              {platformLabel[account.platform]}
              {account.platformUid ? ` · UID ${account.platformUid}` : ''}
              {account.operator ? ` · 负责人 ${account.operator}` : ''}
            </p>
          </div>
        </div>
        <div className="account-drawer-header-actions">
          <span className={`badge ${statusView.riskEnv.riskTone}`}>{statusView.riskEnv.riskLabel}</span>
          <button
            type="button"
            className="icon-button"
            aria-label="关闭账号详情"
            autoFocus={isMobile}
            onClick={requestClose}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>
      </header>

      <div
        ref={tablistRef}
        {...({ focusgroup: 'tablist nomemory' } as any)}
        aria-label="账号详情分区"
        className="account-drawer-tabs"
        onKeyDown={handleTabKeyDown}
      >
        {drawerTabs.map((item) => {
          const selected = drawer.tab === item.id;
          return (
            <button
              key={item.id}
              id={`${tabPrefix}-${item.id}`}
              type="button"
              data-drawer-tab={item.id}
              aria-selected={selected}
              {...(selected ? { focusgroupstart: '' } : {})}
              className="account-drawer-tab"
              onClick={() => selectTab(item.id)}
            >
              {item.label}
            </button>
          );
        })}
      </div>

      <div ref={bodyRef} className="account-drawer-body">
        {drawer.tab === 'overview' && (
          <div role="tabpanel" aria-labelledby={activeTabId} tabIndex={0} className="account-drawer-panel form-stack">
            <div className="account-drawer-section-head">
              <strong>基础信息</strong>
              {!showArchived && canManage && (
                <button type="button" className="button compact" onClick={() => { setEditingMeta(!editingMeta); metaAction.reset(); }}>
                  <Pencil size={13} aria-hidden="true" />{editingMeta ? '收起编辑' : '编辑'}
                </button>
              )}
            </div>

            <div className="account-drawer-hero">
              <PlatformIcon platform={account.platform} />
              <div className="account-drawer-hero-copy">
                <strong>{account.displayName}</strong>
                <small className="muted">
                  {account.alias ? `内部别名：${account.alias}` : `平台昵称：${account.displayName}`}
                  {account.platformUid ? ` · UID ${account.platformUid}` : ''}
                </small>
                <div className="account-drawer-hero-pills">
                  {account.group && (
                    <span className="group-pill">
                      <span className={`group-dot color-${account.group.color}`} aria-hidden="true" />矩阵组：{account.group.name}
                    </span>
                  )}
                  <span className="badge gray">负责人：{account.operator || '未分配'}</span>
                  {(account.tags ?? []).map((tag) => <span key={tag} className="badge gray">{tag}</span>)}
                </div>
              </div>
            </div>

            <div className="account-drawer-section-head">
              <strong>状态概览</strong>
            </div>
            <div className="account-drawer-status-grid">
              <div className={`account-drawer-status-card tone-${statusView.identity.tone}`} title={statusView.identity.detail}>
                <small>身份核验</small>
                <strong>{statusView.identity.shortLabel}</strong>
              </div>
              <div className={`account-drawer-status-card tone-${statusView.session.tone}`} title={statusView.session.detail}>
                <small>授权与会话</small>
                <strong>{statusView.session.shortLabel}</strong>
              </div>
              <div className={`account-drawer-status-card tone-${statusView.capability.tone}`} title={statusView.capability.detail}>
                <small>业务能力</small>
                <strong>{statusView.capability.shortLabel}</strong>
              </div>
              <div className={`account-drawer-status-card tone-${statusView.riskEnv.tone}`} title={statusView.riskEnv.detail}>
                <small>风险与环境</small>
                <strong>{statusView.riskEnv.envLabel}</strong>
              </div>
            </div>
            <p className="account-drawer-hint" role="note">{statusView.summaryHint}</p>

            <div className="account-drawer-section-head">
              <strong>近期运营</strong>
              {opsRes.loading && <small className="muted">同步中…</small>}
            </div>
            {opsRes.error ? (
              <Feedback error={opsRes.error} />
            ) : (
              <div className="account-drawer-card form-stack">
                <div className="account-ops-grid">
                  <div className="account-ops-metric">
                    <small>关联发布任务</small>
                    <strong>{totalTasksCount}</strong>
                  </div>
                  <div className="account-ops-metric">
                    <small>待执行任务</small>
                    <strong>{latestOps ? latestOps.pendingTasks : '—'}</strong>
                  </div>
                  <div className="account-ops-metric">
                    <small>待核实任务</small>
                    <strong>{latestOps ? latestOps.unknownTasks : '—'}</strong>
                  </div>
                </div>
                <div className="account-ops-latest">
                  <small className="muted">最近一次发布结果</small>
                  {latestOps?.latestResult ? (
                    <div className="account-ops-result-row">
                      <span className={`badge ${latestOps.latestResult.state === 'published' ? 'green' : latestOps.latestResult.state === 'failed' ? 'red' : 'amber'}`}>
                        {taskLabel[latestOps.latestResult.state]}
                      </span>
                      <span className="account-ops-result-title">
                        {latestOps.latestResult.title || '发布任务'}
                      </span>
                      <small className="muted">{formatTime(latestOps.latestResult.recordedAt)}</small>
                      {latestOps.latestResult.remoteUrl && (
                        <a href={latestOps.latestResult.remoteUrl} target="_blank" rel="noreferrer" className="text-button small">
                          查看作品
                        </a>
                      )}
                    </div>
                  ) : (
                    <small className="muted">
                      {opsRes.loading ? '正在查询近期发布记录…' : totalTasksCount === 0 ? '该账号暂无关联发布任务。' : '暂无已记录的发布结果。'}
                    </small>
                  )}
                </div>
              </div>
            )}

            <div className="account-drawer-section-head">
              <strong>关键信息</strong>
            </div>
            <dl className="account-drawer-kv">
              <div><dt>账号登记</dt><dd>{statusView.registration.label}</dd></div>
              <div><dt>接入方式</dt><dd>{methodLabel}</dd></div>
              <div><dt>创建时间</dt><dd>{account.createdAt ? formatTime(account.createdAt) : '未知'}</dd></div>
              <div>
                <dt>最近体检</dt>
                <dd>
                  {lastChecked ? formatTime(lastChecked) : '尚未执行环境体检'}{' '}
                  <button type="button" className="text-button small" onClick={() => selectTab('environment')}>查看环境</button>
                </dd>
              </div>
              <div>
                <dt>Cookie 有效期</dt>
                <dd>
                  {account.cookieExpiresAt
                    ? formatTime(account.cookieExpiresAt)
                    : account.hasCookie ? '已保存（有效期未知）' : '未配置 Cookie'}
                </dd>
              </div>
              <div>
                <dt>读写分离</dt>
                <dd>
                  {account.readAccount
                    ? `已启用（读取账号：${account.readAccount.alias || account.readAccount.displayName}）`
                    : account.hasReadCookie
                      ? `已启用（独立只读 Cookie${account.readCookieLabel ? `：${account.readCookieLabel}` : ''}）`
                      : '未启用'}
                </dd>
              </div>
              <div>
                <dt>平台主页</dt>
                <dd>
                  {account.profileUrl ? (
                    <a href={account.profileUrl} target="_blank" rel="noreferrer" className="account-drawer-link">
                      {account.profileUrl}<ExternalLink size={12} aria-hidden="true" />
                    </a>
                  ) : '未配置主页链接'}
                </dd>
              </div>
            </dl>

            {!account.profileUrl && canManage && !showArchived && !editingMeta && (
              <form className="account-drawer-card form-stack" onSubmit={saveProfileUrl}>
                <strong className="small">补充平台主页链接</strong>
                <div className="account-drawer-inline-form">
                  <input
                    name="profileUrl"
                    required
                    maxLength={1000}
                    aria-label={account.platform === 'bilibili' ? 'B 站主页链接或数字 UID' : '小红书主页链接或 24 位 ID'}
                    placeholder={account.platform === 'bilibili' ? '数字 UID 或 https://space.bilibili.com/...' : '24 位 ID 或 https://www.xiaohongshu.com/user/profile/...'}
                    disabled={profileAction.busy}
                  />
                  <button type="submit" className="button primary compact" disabled={profileAction.busy}>
                    {profileAction.busy ? '保存中…' : '保存主页'}
                  </button>
                </div>
                <Feedback error={profileAction.error} notice={profileAction.notice} />
              </form>
            )}

            {editingMeta && canManage && !showArchived && (
              <form key={account.id} className="account-drawer-card form-stack" onSubmit={saveMeta}>
                <strong className="small">编辑账号配置与读写分离</strong>
                <div className="account-form-fields">
                  <label>所属单一矩阵组
                    <select name="groupId" defaultValue={account.groupId ?? ''}>
                      <option value="">未分组</option>
                      {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
                    </select>
                  </label>
                  <label>内部备注名<input name="alias" maxLength={60} defaultValue={account.alias ?? ''} placeholder="不修改平台原昵称" /></label>
                  <label>运营负责人<input name="operator" maxLength={40} defaultValue={account.operator ?? ''} /></label>
                  <label>标签（空格或逗号分隔）<input name="tags" maxLength={160} defaultValue={(account.tags ?? []).join(' ')} /></label>
                  <label>出口 IP / 代理节点 <small>选填，检测同平台碰撞</small>
                    <input name="egressIp" maxLength={64} defaultValue={account.egressIp ?? ''} placeholder="例如 203.0.113.10" />
                  </label>
                  <label>环境槽位 / Profile 标签 <small>选填</small>
                    <input name="profileLabel" maxLength={64} defaultValue={account.profileLabel ?? ''} placeholder="例如 XHS-Env-01" />
                  </label>
                  <label>{account.platform === 'bilibili' ? 'B 站主页链接 / UID' : '小红书主页链接 / 24 位 ID'} <small>选填</small>
                    <input name="profileUrl" maxLength={1000} defaultValue={account.profileUrl ?? ''}
                      placeholder={account.platform === 'bilibili' ? 'https://space.bilibili.com/123456' : 'https://www.xiaohongshu.com/user/profile/...'} />
                  </label>
                </div>
                {!trial && <div className="form-stack">
                  <strong className="small">读写登录分离（采集成效/查状态优先使用读取会话，降低主号风险）</strong>
                  <div className="account-form-fields">
                    <label>方式一：绑定同平台辅助采集小号
                      <select name="readAccountId" defaultValue={account.readAccountId ?? ''}>
                        <option value="">不绑定采集小号</option>
                        {samePlatformPeers.map((peer) => (
                          <option key={peer.id} value={peer.id}>{peer.alias ? `${peer.alias}（${peer.displayName}）` : peer.displayName}</option>
                        ))}
                      </select>
                    </label>
                    <label>方式二：独立只读 Cookie 标签 <small>选填</small>
                      <input name="readCookieLabel" maxLength={60} defaultValue={account.readCookieLabel ?? ''} placeholder="例如 只读采集 Cookie" />
                    </label>
                  </div>
                  <label>方式二：粘贴或更新独立只读采集 Cookie <small>{account.hasReadCookie ? '已保存，留空则保持不变' : '选填'}</small>
                    <textarea
                      name="readCookie"
                      rows={2}
                      maxLength={32768}
                      spellCheck={false}
                      autoComplete="off"
                      value={readCookieInput}
                      onChange={(e) => setReadCookieInput(e.target.value)}
                      placeholder="粘贴只读小号 Cookie，与主发布凭据隔离加密存储（关闭面板即自动清理）"
                    />
                  </label>
                  {account.hasReadCookie && <label className="checkbox-line">
                    <input type="checkbox" name="clearReadCookie" />
                    <span>清除已保存的独立只读 Cookie</span>
                  </label>}
                </div>}
                <Feedback error={metaAction.error} notice={metaAction.notice} />
                <div className="actions">
                  <button type="submit" className="button primary compact" disabled={metaAction.busy}>保存配置</button>
                  <button type="button" className="button compact" onClick={() => setEditingMeta(false)}>取消</button>
                </div>
              </form>
            )}
          </div>
        )}

        {drawer.tab === 'auth' && (
          <div role="tabpanel" aria-labelledby={activeTabId} tabIndex={0} className="account-drawer-panel form-stack">
            {account.platform === 'bilibili' && account.channelKind === 'manual' && canManage && !trial && !showArchived && (
              <BilibiliBrowserPanel key={account.id} accountsPath={accountsPath} accountId={account.id} onChanged={onChanged} />
            )}
            <div className="account-drawer-card form-stack">
              <div className="account-drawer-section-head">
                <strong>会话与授权状态</strong>
                <span className={`badge ${statusView.session.tone}`}>{statusView.session.label}</span>
              </div>
              <p className="muted small">{statusView.session.detail}</p>
            </div>
            <dl className="account-drawer-kv">
              <div><dt>账号接入方式</dt><dd><span className="badge gray">{methodLabel}</span></dd></div>
              <div>
                <dt>登录凭据保存</dt>
                <dd>
                  {account.hasPassword || account.hasCookie || account.hasCredentials || account.hasReadCookie
                    ? [
                        account.hasPassword && `账号密码${account.loginIdentifier ? `（${account.loginIdentifier}）` : ''}`,
                        account.hasCookie && '主发布 Cookie',
                        account.hasCredentials && '官方 OAuth 令牌',
                        account.hasReadCookie && '独立只读 Cookie',
                      ].filter(Boolean).join(' · ')
                    : '未保存登录凭据'}
                </dd>
              </div>
              <div>
                <dt>身份核验状态</dt>
                <dd>
                  <span className={`badge ${statusView.identity.tone}`}>{statusView.identity.label}</span>
                  <small className="muted account-drawer-sub">{statusView.identity.detail}</small>
                </dd>
              </div>
              <div>
                <dt>身份核验时间</dt>
                <dd>{account.identityCheckedAt ? formatTime(account.identityCheckedAt) : '未核验 / 未知'}</dd>
              </div>
              <div>
                <dt>官方授权状态</dt>
                <dd>{account.channelKind === 'official' ? (account.authStatus ? authStatusLabels[account.authStatus] : '未知') : '未接入官方授权通道'}</dd>
              </div>
              {account.channelKind === 'official' && <div><dt>授权权限</dt><dd>{account.authScope?.join('、') || '未授权 / 未知'}</dd></div>}
              <div>
                <dt>授权到期时间</dt>
                <dd>{account.authExpiresAt ? formatTime(account.authExpiresAt) : '未知 / 未设置'}</dd>
              </div>
              <div>
                <dt>Cookie 更新时间</dt>
                <dd>
                  {account.cookieUpdatedAt ? formatTime(account.cookieUpdatedAt) : '未保存'}
                  {account.hasCookie && (
                    <small className="muted account-drawer-sub">
                      有效期：{account.cookieExpiresAt ? formatTime(account.cookieExpiresAt) : '未知（未标注到期日）'}
                    </small>
                  )}
                </dd>
              </div>
              <div>
                <dt>最近在线验证</dt>
                <dd>{account.authCheckedAt ? formatTime(account.authCheckedAt) : '尚未完成在线验证'}</dd>
              </div>
            </dl>
            <div className="account-drawer-card form-stack">
              <strong>凭据托管边界（只写不读）</strong>
              <p className="muted small">
                托管密码与 Cookie 仅由服务端 AES-256-GCM 加密保存，GET /accounts/:id/credentials 已下线，前端无法查看或复制明文，也不将凭据写入浏览器存储或日志。
              </p>
            </div>
            {account.platform === 'bilibili' && account.channelKind === 'manual' && !showArchived && !trial && canManage && !settings?.bilibiliSandbox && (
              <div className="account-drawer-card form-stack">
                <strong>开通官方自动投稿（OAuth 授权）</strong>
                {settings?.bilibili ? (
                  <>
                    <p className="muted small">
                      可发起官方授权。B 站 openid 与网页登录 UID 尚无可靠映射时，授权会作为独立官方身份保存，保留此账号及历史任务。
                    </p>
                    <BilibiliConnection path={`${accountsPath}/bilibili`} accountId={account.id} hasAccounts={hasOfficialBili} onConnected={onChanged} />
                  </>
                ) : (
                  <p className="muted small">如需开通官方自动投稿，请先在上方「添加账号」中配置 B 站开放平台应用 ID 与密钥。</p>
                )}
              </div>
            )}
            {account.platform === 'bilibili' && account.channelKind === 'official' && !showArchived && !trial && canManage && (
              <div className="account-drawer-card form-stack">
                <strong>官方授权管理</strong>
                <BilibiliConnection key={account.id} path={`${accountsPath}/bilibili`} accountId={account.id}
                  hasAccounts={true} onConnected={onChanged} />
                <p className="muted small">停用会移除 MatrixArk 保存的 Token，待发布任务可能暂停；账号和历史记录保留。B 站侧的应用授权请在 B 站授权管理中撤销。</p>
                <button type="button" className="button compact" disabled={oauthAction.busy || !account.hasCredentials} onClick={() => {
                  void oauthAction.run(async () => {
                    if (!await askConfirm({ title: '停用本系统的官方授权？', description: '移除本系统保存的 Token。账号档案和历史任务会保留，已提交作品仍需核实结果。',
                      confirmLabel: '停用授权', tone: 'danger' })) return;
                    await post(`${accountsPath}/${account.id}/oauth/disable`, {});
                    onChanged();
                  });
                }}>停用本系统授权</button>
                <Feedback error={oauthAction.error} />
              </div>
            )}
          </div>
        )}

        {drawer.tab === 'capabilities' && (
          <div role="tabpanel" aria-labelledby={activeTabId} tabIndex={0} className="account-drawer-panel form-stack">
            <div className="account-drawer-card form-stack">
              <div className="account-drawer-section-head">
                <strong>当前支持通道</strong>
                <span className={`badge ${statusView.capability.tone}`}>{statusView.capability.label}</span>
              </div>
              <p className="small">{statusView.capability.channelText}</p>
              <p className="muted small">{statusView.capability.detail}</p>
            </div>

            <div className="account-drawer-card form-stack">
              <strong>功能边界（服务端判定同步）</strong>
              <dl className="account-drawer-kv">
                <div>
                  <dt>可执行功能</dt>
                  <dd>
                    {statusView.capability.canExecute.length > 0
                      ? statusView.capability.canExecute.join('、')
                      : '暂无可执行发布功能'}
                  </dd>
                </div>
                <div>
                  <dt>未配置 / 限制</dt>
                  <dd>
                    {statusView.capability.missingConfig.length > 0
                      ? statusView.capability.missingConfig.join('；')
                      : '当前平台通道能力已全部配置'}
                  </dd>
                </div>
                <div>
                  <dt>不可执行原因</dt>
                  <dd>
                    {statusView.capability.unavailableReason
                      ? `${statusView.capability.unavailableReason}（${statusCategoryLabels[statusView.capability.category]}）`
                      : account.availableForHandoff
                        ? '仅支持人工交接通道，未授权官方自动投稿能力'
                        : '当前无阻塞原因'}
                  </dd>
                </div>
              </dl>
            </div>
          </div>
        )}

        {drawer.tab === 'environment' && (
          <div role="tabpanel" aria-labelledby={activeTabId} tabIndex={0} className="account-drawer-panel form-stack">
            <div className="account-drawer-section-head">
              <strong>发布前网络与运行环境</strong>
              {!showArchived && canManage && (
                <button type="button" className="button primary compact" onClick={() => onRunHealthCheck(account.id)} disabled={healthBusy}>
                  <ShieldCheck size={13} aria-hidden="true" />{healthBusy ? '体检中…' : '立即联网体检'}
                </button>
              )}
            </div>
            {account.riskStatus && account.riskStatus !== 'normal' && account.riskReason && (
              <p className="risk-reason-line"><AlertTriangle size={13} aria-hidden="true" />{account.riskReason}</p>
            )}
            <div className="account-drawer-card form-stack">
              <div className="account-drawer-kv">
                <div>
                  <dt>环境检查状态</dt>
                  <dd>
                    <span className={`badge ${statusView.riskEnv.envTone}`}>{statusView.riskEnv.envLabel}</span>
                    <small className="muted account-drawer-sub">{statusView.riskEnv.coverage}</small>
                  </dd>
                </div>
                <div>
                  <dt>登录态验证</dt>
                  <dd>
                    <span className={`badge ${statusView.session.tone}`}>{statusView.session.label}</span>
                    <small className="muted account-drawer-sub">{statusView.session.detail}</small>
                  </dd>
                </div>
              </div>
            </div>
            <dl className="account-drawer-kv">
              <div><dt>出口 IP / 节点</dt><dd>{account.egressIp || '未配置出口标识'}</dd></div>
              <div>
                <dt>IP 冲突提示</dt>
                <dd>
                  <span className={`badge ${effectiveIpCollision ? 'amber' : 'gray'}`}>
                    {effectiveIpCollision ? '同平台存在出口 IP 冲突' : '未发现冲突'}
                  </span>
                </dd>
              </div>
              <div><dt>环境槽位</dt><dd>{account.profileLabel || '未配置'}</dd></div>
              <div>
                <dt>读写分离</dt>
                <dd><span className={`badge ${effectiveSeparated ? 'green' : 'gray'}`}>{effectiveSeparated ? '已启用' : '未启用'}</span></dd>
              </div>
              <div><dt>辅助采集账号</dt><dd>{account.readAccount ? (account.readAccount.alias || account.readAccount.displayName) : '未绑定'}</dd></div>
              <div>
                <dt>独立只读 Cookie</dt>
                <dd>{account.hasReadCookie ? `已配置${account.readCookieLabel ? `（${account.readCookieLabel}）` : ''}` : '未配置'}</dd>
              </div>
              <div><dt>最近体检时间</dt><dd>{lastChecked ? formatTime(lastChecked) : '尚无检测结果（未体检）'}</dd></div>
            </dl>
          </div>
        )}

        {drawer.tab === 'risks' && (
          <div role="tabpanel" aria-labelledby={activeTabId} tabIndex={0} className="account-drawer-panel form-stack">
            <div className="account-drawer-section-head">
              <strong>风险状态与事件流水</strong>
              <div className="actions">
                <button type="button" className="button compact" onClick={risksRes.refresh} disabled={risksRes.loading}>
                  <RefreshCw size={13} aria-hidden="true" />刷新
                </button>
                {!showArchived && canReportRisk && (
                  <button type="button" className="button compact" onClick={() => { setReportingRisk(!reportingRisk); riskAction.reset(); }}>
                    <ShieldAlert size={13} aria-hidden="true" />{reportingRisk ? '收起表单' : account.riskStatus && account.riskStatus !== 'normal' ? '处理 / 上报' : '风险上报'}
                  </button>
                )}
              </div>
            </div>

            {(!account.riskStatus || account.riskStatus === 'normal') && activeRiskEvents.length === 0 && (
              <div className="account-drawer-card">
                <p className="muted small">当前没有待处理的风险告警。</p>
              </div>
            )}

            {reportingRisk && !showArchived && (canReportRisk || canManage) && (
              <form className="account-drawer-card form-stack" onSubmit={submitRisk}>
                {canReportRisk && <>
                  <div className="account-form-fields">
                    <label>风险级别
                      <select name="level" defaultValue="risk">
                        <option value="risk">风险异常（立即拦截关注）</option>
                        <option value="warning">预警提醒</option>
                      </select>
                    </label>
                    <label>异常类型
                      <select name="kind" defaultValue="manual_flagged">
                        <option value="manual_flagged">人工上报风控 / 异常</option>
                        <option value="verification_required">触发平台安全验证 / 验证码</option>
                        <option value="cookie_expired">登录态 / Cookie 失效</option>
                        <option value="password_invalid">密码失效或需要换绑</option>
                      </select>
                    </label>
                  </div>
                  <label>情况说明（同步推送飞书群机器人）
                    <input name="message" required maxLength={300} placeholder="例如 小红书发布时触发滑块/短信验证，需主号人员处理" />
                  </label>
                </>}
                <Feedback error={riskAction.error} notice={riskAction.notice} />
                <div className="actions">
                  {canReportRisk && (
                    <button type="submit" className="button primary compact" disabled={riskAction.busy}>上报风险并通知飞书</button>
                  )}
                  {canManage && account.riskStatus && account.riskStatus !== 'normal' && (
                    <button type="button" className="button compact" onClick={resolveRisk} disabled={riskAction.busy}>
                      <Check size={13} aria-hidden="true" />解除当前风险
                    </button>
                  )}
                </div>
              </form>
            )}

            {risksRes.loading ? <Loading /> : risksRes.error ? <Feedback error={risksRes.error} /> : (risksRes.data?.length ?? 0) === 0 ? (
              <p className="muted small">暂无历史风险事件记录。</p>
            ) : (
              <ul className="risk-event-list">
                {risksRes.data!.map((ev) => (
                  <li key={ev.id} className="risk-event-item">
                    <div>
                      <span className={`badge ${ev.level === 'risk' ? 'red' : ev.level === 'warning' ? 'amber' : 'green'}`}>
                        {ev.level === 'risk' ? '风险异常' : ev.level === 'warning' ? '预警提醒' : '已解除'}
                      </span>
                      <span className="badge gray">{riskKindLabels[ev.kind] ?? ev.kind}</span>
                      <span className="badge gray">
                        {ev.feishuStatus === 'sent' ? '飞书已送达' : ev.feishuStatus === 'failed' ? '飞书失败' : '飞书未推送'}
                      </span>
                    </div>
                    <p>{ev.message}{ev.feishuError ? ` · ${ev.feishuError}` : ''}</p>
                    <small className="muted">
                      发生：{formatTime(ev.createdAt)}
                      {ev.actor?.name ? ` · 记录人：${ev.actor.name}` : ''}
                      {ev.resolvedAt ? ` · 已于 ${formatTime(ev.resolvedAt)} 解除` : ' · 尚未解除'}
                      {ev.resolvedBy?.name ? ` · 处理人：${ev.resolvedBy.name}` : ''}
                    </small>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>

      <footer className="account-drawer-footer">
        <div className="actions">
          {!showArchived && canManage && (
            <button type="button" className="button primary compact" onClick={() => onRunHealthCheck(account.id)} disabled={healthBusy}>
              <ShieldCheck size={14} aria-hidden="true" />{healthBusy ? '体检中…' : '环境体检'}
            </button>
          )}
          {!showArchived && canManage && (
            <button type="button" className="button compact" onClick={() => { selectTab('overview'); setEditingMeta(true); }}>
              <Pencil size={14} aria-hidden="true" />编辑配置
            </button>
          )}
          {account.channelKind !== 'sandbox' && (
            <button type="button" className="button compact" onClick={() => { requestClose(); openPerformance(account.id); }}>
              <BarChart3 size={14} aria-hidden="true" />作品成效
            </button>
          )}
          {account.profileUrl && (
            <a className="button compact" href={account.profileUrl} target="_blank" rel="noreferrer">
              <ExternalLink size={14} aria-hidden="true" />查看主页
            </a>
          )}
        </div>
      </footer>
    </>
  );

  if (isMobile) {
    return (
      <dialog
        ref={dialogRef}
        className="account-drawer"
        aria-labelledby={titleId}
        {...({ closedby: 'any' } as any)}
        onClose={() => {
          setReadCookieInput('');
          onClose();
        }}
        onPointerDown={(e) => {
          if ('closedBy' in HTMLDialogElement.prototype) return;
          pressedOutsideRef.current = e.target === dialogRef.current && outsideDialog(e.clientX, e.clientY);
        }}
        onPointerUp={(e) => {
          if ('closedBy' in HTMLDialogElement.prototype) return;
          if (pressedOutsideRef.current && e.target === dialogRef.current && outsideDialog(e.clientX, e.clientY)) {
            dialogRef.current?.close();
          }
          pressedOutsideRef.current = false;
        }}
      >
        {content}
      </dialog>
    );
  }

  return (
    <aside className="account-side-drawer" aria-labelledby={titleId}>
      {content}
    </aside>
  );
}