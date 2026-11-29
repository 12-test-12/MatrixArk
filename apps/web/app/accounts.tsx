import { useEffect, useState, type FormEvent } from 'react';
import {
  Activity, CheckCircle2, ChevronDown, ChevronRight, Clock3, FolderPlus, Layers, Plus,
  Search, ShieldAlert, Trash2, UsersRound,
} from 'lucide-react';
import {
  api, formatTime, platforms, post, useAction, useResource,
  type Account, type AccountRiskEvent, type AccountRiskStatus, type MatrixGroup, type Platform,
} from './api';
import type { HealthCheckDiagnostics } from './account-status';
import {
  accountPlatforms, groupColors, type DrawerState, type KpiFilter, type PlatformSettings, type RiskFilter, type ViewMode,
} from './account-shared';
import { askConfirm } from './confirm-dialog';
import { pushToast } from './toast';
import { Feedback, Loading, PageHeader, PlatformIcon } from './ui';
import { BilibiliOAuthPending } from './bilibili-oauth-pending';
import { OnboardingPanel } from './account-onboarding-panel';
import { AccountRow, AccountListHeader } from './account-row';
import { AccountDetailsDrawer } from './account-details-drawer';
import { BilibiliConnection } from './account-connection-forms';

export function Accounts({ scope, canManage, canConfigure, canReportRisk, trial, resource, openPerformance }: {
  scope: string; canManage: boolean; canConfigure: boolean; canReportRisk: boolean;
  resource: ReturnType<typeof useResource<Account[]>>;
  trial?: boolean;
  openPerformance: (accountId: string) => void;
}) {
  const [viewMode, setViewMode] = useState<ViewMode>('group');
  const [kpiFilter, setKpiFilter] = useState<KpiFilter>('all');
  const [platformFilter, setPlatformFilter] = useState<Platform | 'all'>('all');
  const [riskFilter, setRiskFilter] = useState<RiskFilter>('all');
  const [groupFilter, setGroupFilter] = useState<string>('all');
  const [search, setSearch] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [showRisksPanel, setShowRisksPanel] = useState(false);
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [onboardingGroupId, setOnboardingGroupId] = useState('');
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [editingGroup, setEditingGroup] = useState<MatrixGroup | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [batchGroupId, setBatchGroupId] = useState('');
  const [batchOperator, setBatchOperator] = useState('');
  const [drawer, setDrawer] = useState<DrawerState | null>(null);
  const [isMobileDrawer, setIsMobileDrawer] = useState(false);
  const [diagByAccount, setDiagByAccount] = useState<Record<string, HealthCheckDiagnostics>>({});
  const [checkingAccountId, setCheckingAccountId] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(max-width: 900px)');
    const sync = () => setIsMobileDrawer(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  const archiveAction = useAction();
  const demoAction = useAction();
  const groupAction = useAction();
  const batchAction = useAction();
  const healthAction = useAction();

  const accountsPath = scope + '/accounts';
  const groupsPath = accountsPath + '/groups';
  const risksPath = accountsPath + '/risks';
  const settingsPath = accountsPath + '/platform-settings';

  const groupsRes = useResource<MatrixGroup[]>(groupsPath);
  const risksRes = useResource<AccountRiskEvent[]>(showRisksPanel ? risksPath : null);
  const settings = useResource<PlatformSettings>(canManage && !showArchived && !trial ? settingsPath : null);
  const archived = useResource<Account[]>(showArchived ? accountsPath + '?archived=true' : null);
  const visible = showArchived ? archived : resource;
  const accounts = visible.data ?? [];
  const groups = groupsRes.data ?? [];

  function refreshAll() {
    resource.refresh();
    groupsRes.refresh();
    if (showRisksPanel) risksRes.refresh();
  }

  function forgetDiag(accountId: string) {
    setDiagByAccount((prev) => {
      if (!(accountId in prev)) return prev;
      const next = { ...prev };
      delete next[accountId];
      return next;
    });
  }

  const availableCount = accounts.filter((a) => a.availableForOfficial || a.availableForHandoff).length;
  const pendingCount = accounts.filter((a) => !a.identityVerified || (!a.availableForOfficial && !a.availableForHandoff)).length;
  const warningCount = accounts.filter((a) => a.riskStatus === 'warning').length;
  const riskCount = accounts.filter((a) => a.riskStatus === 'risk').length;
  const warningOrRiskCount = warningCount + riskCount;
  const uncheckedCount = accounts.filter((a) => !a.envCheckedAt && !diagByAccount[a.id]?.checkedAt).length;
  const availablePct = accounts.length ? Math.round((availableCount / accounts.length) * 100) : 0;

  const query = search.trim().toLowerCase();
  const hasActiveFilter = kpiFilter !== 'all' || platformFilter !== 'all' || riskFilter !== 'all' || groupFilter !== 'all' || query !== '';
  const filteredAccounts = accounts.filter((account) => {
    if (platformFilter !== 'all' && account.platform !== platformFilter) return false;
    if (!showArchived && riskFilter !== 'all' && (account.riskStatus ?? 'normal') !== riskFilter) return false;
    if (!showArchived && groupFilter === 'ungrouped' && account.groupId) return false;
    if (!showArchived && groupFilter !== 'all' && groupFilter !== 'ungrouped' && account.groupId !== groupFilter) return false;
    if (!showArchived && kpiFilter === 'available' && !account.availableForOfficial && !account.availableForHandoff) return false;
    if (!showArchived && kpiFilter === 'pending' && account.identityVerified && (account.availableForOfficial || account.availableForHandoff)) return false;
    if (!showArchived && kpiFilter === 'risk' && account.riskStatus !== 'warning' && account.riskStatus !== 'risk') return false;
    if (!showArchived && kpiFilter === 'unchecked' && (account.envCheckedAt || diagByAccount[account.id]?.checkedAt)) return false;
    if (!query) return true;
    return [account.displayName, account.alias, account.operator, account.platformUid, account.loginIdentifier, account.group?.name, ...(account.tags ?? [])]
      .some((value) => value?.toLowerCase().includes(query));
  });

  function clearFilters() {
    setKpiFilter('all');
    setPlatformFilter('all');
    setRiskFilter('all');
    setGroupFilter('all');
    setSearch('');
  }

  function openOnboarding(targetGroupId = '') {
    setOnboardingGroupId(targetGroupId);
    setOnboardingOpen(true);
  }

  function toggleGroupCollapse(key: string, defaultCollapsed = false) {
    setCollapsedGroups((prev) => {
      const current = prev[key] ?? defaultCollapsed;
      return { ...prev, [key]: !current };
    });
  }

  function toggleSelect(id: string) {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  }

  function addDemo(platform: Platform) {
    const name = accountPlatforms[platform].name;
    void demoAction.run(async () => {
      await post(accountsPath + '/demo', { platform });
      setSearch('');
      refreshAll();
    }, `${name}演示账号已添加。`);
  }

  async function archive(account: Account) {
    if (!showArchived) {
      const targetName = account.alias ? `${account.alias}（${account.displayName}）` : account.displayName;
      const ok = await askConfirm({
        tone: 'warning',
        badge: '账号归档',
        title: '归档发布账号？',
        target: targetName,
        description: '归档后该账号会立即从可用排期列表移除，后续不再参与新任务的自动或人工派发。',
        impacts: [
          '历史发布记录、回执与成效统计仍完整保留',
          '若需恢复排期，随时可切到「已归档账号」一键恢复',
        ],
        confirmLabel: '确认归档',
      });
      if (!ok) return;
    }
    void archiveAction.run(async () => {
      const accountPath = accountsPath + '/' + account.id;
      await api(showArchived ? accountPath + '/restore' : accountPath, { method: showArchived ? 'PATCH' : 'DELETE' });
      setSelectedIds((prev) => prev.filter((id) => id !== account.id));
      refreshAll();
      archived.refresh();
    }, showArchived ? '账号已恢复。' : '账号已归档。');
  }

  function saveGroup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const body = {
      name: String(data.get('name') ?? ''),
      color: String(data.get('color') ?? 'blue'),
      description: String(data.get('description') ?? ''),
    };
    void groupAction.run(async () => {
      if (editingGroup) {
        await api(`${groupsPath}/${editingGroup.id}`, { method: 'PATCH', body });
        setEditingGroup(null);
      } else {
        await post(groupsPath, body);
        setCreatingGroup(false);
        form.reset();
      }
      refreshAll();
    }, editingGroup ? '矩阵组已更新。' : '矩阵组已创建。');
  }

  async function deleteGroup(group: MatrixGroup) {
    const ok = await askConfirm({
      tone: 'danger',
      badge: '危险操作',
      title: '删除矩阵组？',
      target: `${group.name}（${group.accountCount} 个账号）`,
      description: '删除矩阵组仅解除分组归属，不会删除或归档组内任何发布账号。',
      impacts: [
        '组内所有账号将自动转为「未分组」',
        '账号原有授权状态与排期任务不受影响',
        '该分组名称与颜色标识将被永久移除',
      ],
      confirmLabel: '确认删除分组',
    });
    if (!ok) return;
    void groupAction.run(async () => {
      await api(`${groupsPath}/${group.id}`, { method: 'DELETE' });
      refreshAll();
    }, `矩阵组「${group.name}」已删除，组内账号已回到未分组。`);
  }

  function applyBatchGroup(targetGroupId: string | null) {
    if (!selectedIds.length) return;
    void batchAction.run(async () => {
      await post(`${accountsPath}/batch`, { accountIds: selectedIds, action: 'set_group', groupId: targetGroupId });
      setSelectedIds([]);
      refreshAll();
    }, targetGroupId ? '已将所选账号移入目标矩阵组（每个账号只保留在单一组内）。' : '已将所选账号移出分组。');
  }

  function applyBatchOperator() {
    if (!selectedIds.length) return;
    void batchAction.run(async () => {
      await post(`${accountsPath}/batch`, { accountIds: selectedIds, action: 'set_operator', operator: batchOperator });
      setSelectedIds([]);
      setBatchOperator('');
      refreshAll();
    }, '已批量更新运营负责人。');
  }

  function runHealthCheck(accountId: string) {
    if (checkingAccountId) return;
    setCheckingAccountId(accountId);
    void healthAction.run(async () => {
      try {
        const res = await post<{
          status: AccountRiskStatus; reason: string; feishuStatus: string; diagnostics?: HealthCheckDiagnostics;
        }>(
          `${accountsPath}/${accountId}/health-check`, {},
        );
        if (res.diagnostics) {
          setDiagByAccount((prev) => ({ ...prev, [accountId]: res.diagnostics! }));
        }
        // 体检期间用户可能已切到别的账号或关闭抽屉，不要抢回关注点。
        setDrawer((prev) => (prev && prev.accountId !== accountId ? prev : { accountId, tab: 'environment' }));
        pushToast(
          res.status === 'normal'
            ? '体检正常：登录态、读写分离与网络环境通过。'
            : `发现${res.status === 'risk' ? '风险' : '预警'}：${res.reason}${res.feishuStatus === 'sent' ? '（已发送飞书通知）' : ''}`,
          res.status === 'normal' ? 'success' : 'info',
          4500,
        );
        refreshAll();
      } finally {
        setCheckingAccountId(null);
      }
    });
  }

  const drawerAccount = drawer ? accounts.find((a) => a.id === drawer.accountId) ?? null : null;

  return <>
    <PageHeader title="发布账号与矩阵组" description={trial
      ? '试用工作室支持按矩阵组整理演示账号，练习跨平台批量排期与风险记录。'
      : '统一管理多平台账号的接入、授权、业务能力与运行状态，支持矩阵化分组与批量运营。'}>
      <div className="actions">
        {!showArchived && <button type="button" className={`button compact${showRisksPanel ? ' active' : ''}`}
          onClick={() => setShowRisksPanel(!showRisksPanel)}>
          <ShieldAlert size={15} aria-hidden="true" />风险告警记录 {warningOrRiskCount > 0 && `(${warningOrRiskCount})`}
        </button>}
        {canManage && !showArchived && <button type="button" className="button compact"
          onClick={() => { setCreatingGroup(!creatingGroup); setEditingGroup(null); groupAction.reset(); }}>
          <FolderPlus size={15} aria-hidden="true" />{creatingGroup ? '收起建组' : '新建矩阵组'}
        </button>}
        {canManage && <button type="button" className="button compact" aria-pressed={showArchived}
          onClick={() => { setShowArchived(!showArchived); setSelectedIds([]); setOnboardingOpen(false); setDrawer(null); archiveAction.reset(); }} disabled={archiveAction.busy}>
          {showArchived ? '返回在用账号' : '查看已归档'}
        </button>}
      </div>
    </PageHeader>

    {!showArchived && <div className="account-kpi-grid" role="group" aria-label="账号运营总览筛选">
      <button type="button" className={`account-kpi-card tone-sky${kpiFilter === 'all' ? ' active' : ''}`}
        onClick={() => setKpiFilter('all')}>
        <div className="account-kpi-head">
          <span className="account-kpi-icon" aria-hidden="true"><UsersRound size={16} /></span>
          <span>全部账号</span>
        </div>
        <strong>{accounts.length}</strong>
        <small>在用矩阵账号</small>
      </button>
      <button type="button" className={`account-kpi-card tone-green${kpiFilter === 'available' ? ' active' : ''}`}
        onClick={() => setKpiFilter(kpiFilter === 'available' ? 'all' : 'available')}>
        <div className="account-kpi-head">
          <span className="account-kpi-icon" aria-hidden="true"><CheckCircle2 size={16} /></span>
          <span>可用账号</span>
        </div>
        <strong>{availableCount}</strong>
        <small>占全部 {availablePct}%</small>
      </button>
      <button type="button" className={`account-kpi-card tone-amber${kpiFilter === 'pending' ? ' active' : ''}`}
        onClick={() => setKpiFilter(kpiFilter === 'pending' ? 'all' : 'pending')}>
        <div className="account-kpi-head">
          <span className="account-kpi-icon" aria-hidden="true"><Clock3 size={16} /></span>
          <span>待处理</span>
        </div>
        <strong>{pendingCount}</strong>
        <small>待核验 / 暂不可用</small>
      </button>
      <button type="button" className={`account-kpi-card tone-red${kpiFilter === 'risk' ? ' active' : ''}`}
        onClick={() => setKpiFilter(kpiFilter === 'risk' ? 'all' : 'risk')}>
        <div className="account-kpi-head">
          <span className="account-kpi-icon" aria-hidden="true"><ShieldAlert size={16} /></span>
          <span>风险异常</span>
        </div>
        <strong>{warningOrRiskCount}</strong>
        <small>有告警或风险记录</small>
      </button>
      <button type="button" className={`account-kpi-card tone-violet${kpiFilter === 'unchecked' ? ' active' : ''}`}
        onClick={() => setKpiFilter(kpiFilter === 'unchecked' ? 'all' : 'unchecked')}>
        <div className="account-kpi-head">
          <span className="account-kpi-icon" aria-hidden="true"><Activity size={16} /></span>
          <span>未体检</span>
        </div>
        <strong>{uncheckedCount}</strong>
        <small>尚未执行环境体检</small>
      </button>
    </div>}

    {showRisksPanel && !showArchived && <section className="card form-card form-stack">
      <div className="card-heading">
        <h2>最近账号风险与飞书推送流水</h2>
        <button type="button" className="button compact" onClick={risksRes.refresh}>刷新流水</button>
      </div>
      {risksRes.loading ? <Loading /> : risksRes.error ? <Feedback error={risksRes.error} /> : (risksRes.data?.length ?? 0) === 0
        ? <p className="muted small">当前工作室暂无风险记录。</p>
        : <ul className="risk-event-list">
          {risksRes.data!.map((ev) => <li key={ev.id} className="risk-event-item">
            <div>
              <strong>{ev.account ? `${ev.account.alias || ev.account.displayName}` : '账号'}</strong>
              <span className={`badge ${ev.level === 'risk' ? 'red' : ev.level === 'warning' ? 'amber' : 'green'}`}>
                {ev.level === 'risk' ? '风险告警' : ev.level === 'warning' ? '预警提醒' : '已解除'}
              </span>
              <span className="badge gray">
                {ev.feishuStatus === 'sent' ? '飞书已送达' : ev.feishuStatus === 'failed' ? '飞书失败' : '飞书未推送'}
              </span>
            </div>
            <p>{ev.message}{ev.feishuError ? ` · ${ev.feishuError}` : ''}</p>
            <small className="muted">{formatTime(ev.createdAt)}{ev.resolvedAt ? ` · 已于 ${formatTime(ev.resolvedAt)} 解除` : ''}</small>
          </li>)}
        </ul>}
    </section>}

    {(creatingGroup || editingGroup) && canManage && <section className="card form-card">
      <form className="form-stack" onSubmit={saveGroup}>
        <div className="card-heading">
          <h2>{editingGroup ? `编辑矩阵组 · ${editingGroup.name}` : '新建矩阵组（跨平台账号单一归属）'}</h2>
        </div>
        <div className="account-form-fields">
          <label>矩阵组名称<input name="name" required maxLength={40} defaultValue={editingGroup?.name ?? ''}
            placeholder="例如 科技测评主号组 / 矩阵 A 组" disabled={groupAction.busy} /></label>
          <label>分组色标
            <select name="color" defaultValue={editingGroup?.color ?? 'blue'} disabled={groupAction.busy}>
              {groupColors.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
            </select>
          </label>
          <label>人设定位 / 说明 <small>选填</small>
            <input name="description" maxLength={160} defaultValue={editingGroup?.description ?? ''}
              placeholder="例如 主攻数码实测图文与视频的跨平台主号矩阵" disabled={groupAction.busy} />
          </label>
        </div>
        <Feedback error={groupAction.error} notice={groupAction.notice} />
        <div className="actions">
          <button type="submit" className="button primary" disabled={groupAction.busy}>
            {groupAction.busy ? '正在保存…' : editingGroup ? '保存修改' : '创建矩阵组'}
          </button>
          <button type="button" className="button" onClick={() => { setCreatingGroup(false); setEditingGroup(null); }}>取消</button>
        </div>
      </form>
    </section>}

    {!showArchived && trial && canManage && <section className="card form-card">
      <div className="card-heading">
        <h2>试用演示账号</h2>
        <div className="actions">
          <button type="button" className="button compact" onClick={() => addDemo('xiaohongshu')} disabled={demoAction.busy}>+ 小红书演示号</button>
          <button type="button" className="button compact" onClick={() => addDemo('bilibili')} disabled={demoAction.busy}>+ B 站沙箱演示号</button>
        </div>
      </div>
      <Feedback error={demoAction.error} notice={demoAction.notice} />
    </section>}

    {!showArchived && !trial && canManage && settings.data?.bilibili && !settings.data?.bilibiliSandbox
      && !accounts.some((a) => a.platform === 'bilibili' && a.channelKind === 'official' && a.identityVerified) && (
      <section className="card form-card form-stack">
        <div className="card-heading">
          <div>
            <h2>B 站开放平台已配置，尚无已完成 OAuth 授权的自动投稿账号</h2>
            <p className="muted small">
              当前列表中通过「网页扫码 / Cookie / 账号密码」添加的 B 站账号仅支持人工交接；完成下方 OAuth 授权即可接入官方自动投稿通道（当前官方适配器支持专栏图文自动投稿与阅读数据回读，视频暂保留人工交接）。
            </p>
          </div>
        </div>
        <BilibiliConnection
          path={`${accountsPath}/bilibili`}
          hasAccounts={false}
          onConnected={() => { setDiagByAccount({}); refreshAll(); settings.refresh(); }}
        />
      </section>
    )}

    <div className="account-toolbar-wrap">
      <div className="account-toolbar">
        <div className="filters" role="group" aria-label="账号分组视图">
          <button type="button" className={viewMode === 'group' ? 'active' : undefined} onClick={() => setViewMode('group')}>
            <Layers size={14} aria-hidden="true" /> 按矩阵组
          </button>
          <button type="button" className={viewMode === 'platform' ? 'active' : undefined} onClick={() => setViewMode('platform')}>
            按平台
          </button>
        </div>
        <div className="account-search-box">
          <Search size={15} className="account-search-icon" aria-hidden="true" />
          <input type="search" aria-label="搜索账号名称、UID、登录标识、标签或负责人"
            placeholder="搜索账号名称、UID、登录标识、标签或负责人…"
            value={search} onChange={(event) => setSearch(event.target.value)} />
        </div>
        {!showArchived && canManage && !trial && (
          <button type="button" className="button primary account-add-btn" aria-expanded={onboardingOpen}
            onClick={() => onboardingOpen ? setOnboardingOpen(false) : openOnboarding('')}>
            <Plus size={16} aria-hidden="true" />添加账号
          </button>
        )}
      </div>

      <div className="account-filter-strip">
        <label className="account-filter-chip">
          <span>平台</span>
          <select value={platformFilter} onChange={(e) => setPlatformFilter(e.target.value as Platform | 'all')}>
            <option value="all">全部</option>
            {platforms.map((p) => <option key={p} value={p}>{accountPlatforms[p].name}</option>)}
          </select>
        </label>
        {!showArchived && (
          <label className="account-filter-chip">
            <span>风险</span>
            <select value={riskFilter} onChange={(e) => setRiskFilter(e.target.value as RiskFilter)}>
              <option value="all">全部</option>
              <option value="normal">暂无风险记录</option>
              <option value="warning">预警提醒</option>
              <option value="risk">风险异常</option>
            </select>
          </label>
        )}
        {!showArchived && (
          <label className="account-filter-chip">
            <span>矩阵组</span>
            <select value={groupFilter} onChange={(e) => setGroupFilter(e.target.value)}>
              <option value="all">全部</option>
              {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
              <option value="ungrouped">未分组账号</option>
            </select>
          </label>
        )}
        <span className="muted small account-filter-count">
          共 {filteredAccounts.length}{hasActiveFilter ? ` / ${accounts.length}` : ''} 个账号
        </span>
        {hasActiveFilter && (
          <button type="button" className="text-button small" onClick={clearFilters}>清空筛选</button>
        )}
      </div>
    </div>

    {!showArchived && canManage && !trial && (
      <OnboardingPanel
        open={onboardingOpen}
        defaultGroupId={onboardingGroupId}
        onClose={() => setOnboardingOpen(false)}
        accountsPath={accountsPath}
        settingsPath={settingsPath}
        settings={settings.data}
        canConfigure={canConfigure}
        groups={groups}
        hasOfficialBili={accounts.some((a) => a.platform === 'bilibili' && a.channelKind === 'official' && a.identityVerified)}
        onDone={() => { setDiagByAccount({}); refreshAll(); settings.refresh(); }}
      />
    )}

    {canManage && !trial && !showArchived && <BilibiliOAuthPending key={accountsPath} accountsPath={accountsPath} onChanged={refreshAll} />}

    {selectedIds.length > 0 && canManage && !showArchived && <section className="card batch-bar" aria-label="批量矩阵操作">
      <strong>已选择 {selectedIds.length} 个账号</strong>
      <div className="batch-bar-controls">
        <select aria-label="选择目标矩阵组" value={batchGroupId} onChange={(e) => setBatchGroupId(e.target.value)}>
          <option value="">选择目标矩阵组…</option>
          {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
        </select>
        <button type="button" className="button primary compact" disabled={!batchGroupId || batchAction.busy}
          onClick={() => applyBatchGroup(batchGroupId)}>移入矩阵组</button>
        <button type="button" className="button compact" disabled={batchAction.busy}
          onClick={() => applyBatchGroup(null)}>移出分组</button>
        <input type="text" aria-label="批量设运营负责人" placeholder="批量设负责人" value={batchOperator}
          onChange={(e) => setBatchOperator(e.target.value)} maxLength={40} />
        <button type="button" className="button compact" disabled={batchAction.busy} onClick={applyBatchOperator}>分配负责人</button>
        <button type="button" className="text-button" onClick={() => setSelectedIds([])}>取消选择</button>
      </div>
      <Feedback error={batchAction.error} notice={batchAction.notice} />
    </section>}

    {showArchived && <p className="muted small" role="status">正在查看已归档账号</p>}
    <Feedback error={visible.error || archiveAction.error || groupAction.error || groupsRes.error || settings.error || healthAction.error}
      notice={archiveAction.notice || groupAction.notice} />

    <div className={`account-workspace-split${drawerAccount && !isMobileDrawer ? ' has-drawer' : ''}`}>
      <div className="account-workspace-main">
        {visible.loading ? <Loading /> : viewMode === 'group' && !showArchived && !groupsRes.error ? (
          <div className="account-groups">
            {groups.map((group) => {
              if (groupFilter !== 'all' && groupFilter !== group.id) return null;
              const items = filteredAccounts.filter((a) => a.groupId === group.id);
              if (query && items.length === 0 && !group.name.toLowerCase().includes(query)) return null;
              const collapsed = Boolean(collapsedGroups[group.id]);
              const pendingInGroup = Math.max(0, group.accountCount - group.availableCount);
              return <section className="card account-group-card" key={group.id}>
                <div className="card-heading account-group-heading">
                  <div className="account-group-head-left">
                    <button
                      type="button"
                      className="account-group-toggle"
                      aria-expanded={!collapsed}
                      onClick={() => toggleGroupCollapse(group.id)}
                    >
                      {collapsed ? <ChevronRight size={16} aria-hidden="true" /> : <ChevronDown size={16} aria-hidden="true" />}
                      <span className={`group-dot color-${group.color}`} aria-hidden="true" />
                      <h2 className="matrix-group-title">{group.name}</h2>
                      <span className="muted small">{group.accountCount} 个账号</span>
                    </button>
                    <div className="account-group-stats">
                      <span><i className="stat-dot green" aria-hidden="true" />可用 {group.availableCount}</span>
                      <span><i className="stat-dot amber" aria-hidden="true" />待处理 {pendingInGroup}</span>
                      <span><i className="stat-dot red" aria-hidden="true" />异常 {group.riskCount}</span>
                      {hasActiveFilter && <span className="badge violet">筛选中 · 匹配 {items.length} 个</span>}
                    </div>
                    {group.description && <p className="muted small account-group-desc">{group.description}</p>}
                  </div>
                  {canManage && <div className="actions">
                    {!trial && (
                      <button type="button" className="button compact" onClick={() => openOnboarding(group.id)}>
                        <Plus size={13} aria-hidden="true" />添加账号
                      </button>
                    )}
                    <button type="button" className="button compact" onClick={() => { setEditingGroup(group); setCreatingGroup(false); }}>编辑组</button>
                    <button type="button" className="button compact" onClick={() => deleteGroup(group)} disabled={groupAction.busy}>
                      <Trash2 size={13} aria-hidden="true" />删组
                    </button>
                  </div>}
                </div>
                {!collapsed && (items.length > 0 ? <div className="account-list-wrap">
                  <AccountListHeader showSelect={canManage} />
                  <ul className="account-group-list">
                    {items.map((account) => <AccountRow key={account.id} account={account} showArchived={false}
                      canManage={canManage} canReportRisk={canReportRisk}
                      accountsPath={accountsPath}
                      selected={selectedIds.includes(account.id)} activeDrawer={drawer?.accountId === account.id}
                      diag={diagByAccount[account.id]} healthBusy={checkingAccountId === account.id}
                      onToggleSelect={toggleSelect} onOpenDrawer={setDrawer} onRunHealthCheck={runHealthCheck}
                      openPerformance={openPerformance} onChanged={refreshAll} onArchive={archive} archiveBusy={archiveAction.busy} />)}
                  </ul>
                </div> : <p className="account-group-empty muted small">该矩阵组下暂无匹配账号，可在上方列表勾选账号移入。</p>)}
              </section>;
            })}
            {groupFilter === 'all' || groupFilter === 'ungrouped' ? (() => {
              const ungrouped = filteredAccounts.filter((a) => !a.groupId);
              const ungroupedAll = accounts.filter((a) => !a.groupId).length;
              const defaultCollapsed = ungroupedAll === 0 && ungrouped.length === 0;
              const collapsed = collapsedGroups.__ungrouped ?? defaultCollapsed;
              return <section className="card account-group-card">
                <div className="card-heading account-group-heading">
                  <div className="account-group-head-left">
                    <button
                      type="button"
                      className="account-group-toggle"
                      aria-expanded={!collapsed}
                      onClick={() => toggleGroupCollapse('__ungrouped', defaultCollapsed)}
                    >
                      {collapsed ? <ChevronRight size={16} aria-hidden="true" /> : <ChevronDown size={16} aria-hidden="true" />}
                      <span className="group-dot color-slate" aria-hidden="true" />
                      <h2 className="matrix-group-title">未分组账号</h2>
                      <span className="muted small">({ungroupedAll})</span>
                      {hasActiveFilter && ungrouped.length !== ungroupedAll && (
                        <span className="badge violet">匹配 {ungrouped.length} 个</span>
                      )}
                    </button>
                  </div>
                  {canManage && !trial && (
                    <div className="actions">
                      <button type="button" className="button compact" onClick={() => openOnboarding('')}>
                        <Plus size={13} aria-hidden="true" />添加账号
                      </button>
                    </div>
                  )}
                </div>
                {!collapsed && (ungrouped.length > 0 ? <div className="account-list-wrap">
                  <AccountListHeader showSelect={canManage} />
                  <ul className="account-group-list">
                    {ungrouped.map((account) => <AccountRow key={account.id} account={account} showArchived={false}
                      canManage={canManage} canReportRisk={canReportRisk}
                      accountsPath={accountsPath}
                      selected={selectedIds.includes(account.id)} activeDrawer={drawer?.accountId === account.id}
                      diag={diagByAccount[account.id]} healthBusy={checkingAccountId === account.id}
                      onToggleSelect={toggleSelect} onOpenDrawer={setDrawer} onRunHealthCheck={runHealthCheck}
                      openPerformance={openPerformance} onChanged={refreshAll} onArchive={archive} archiveBusy={archiveAction.busy} />)}
                  </ul>
                </div> : <p className="account-group-empty muted small">暂无未分组账号。</p>)}
              </section>;
            })() : null}
          </div>
        ) : (
          <div className="account-groups">
            {platforms.filter((platform) => platformFilter === 'all' || platformFilter === platform).map((platform) => {
              const { name, description } = accountPlatforms[platform];
              const matches = filteredAccounts.filter((account) => account.platform === platform);
              return <section className="card" key={platform} aria-labelledby={'accounts-' + platform}>
                <div className="card-heading account-group-heading">
                  <div>
                    <h2 id={'accounts-' + platform}><PlatformIcon platform={platform} />{name}</h2>
                    <p className="muted small">{trial ? (platform === 'xiaohongshu' ? '练习人工交接与回填' : '练习自动投稿与结果回读') : description}</p>
                  </div>
                  <span className="muted small">{matches.length} 个账号</span>
                </div>
                {matches.length > 0 ? <div className="account-list-wrap">
                  <AccountListHeader showSelect={canManage && !showArchived} />
                  <ul className="account-group-list">
                    {matches.map((account) => <AccountRow key={account.id} account={account} showArchived={showArchived}
                      canManage={canManage} canReportRisk={canReportRisk}
                      accountsPath={accountsPath}
                      selected={selectedIds.includes(account.id)} activeDrawer={drawer?.accountId === account.id}
                      diag={diagByAccount[account.id]} healthBusy={checkingAccountId === account.id}
                      onToggleSelect={toggleSelect} onOpenDrawer={setDrawer} onRunHealthCheck={runHealthCheck}
                      openPerformance={openPerformance} onChanged={refreshAll} onArchive={archive} archiveBusy={archiveAction.busy} />)}
                  </ul>
                </div> : <p className="account-group-empty muted small">
                  {query ? '没有匹配的账号。' : showArchived ? '暂时没有已归档账号。' : '该平台暂无账号，请点击上方「添加账号」。'}
                </p>}
              </section>;
            })}
          </div>
        )}
      </div>

      {drawer && drawerAccount && (
        <AccountDetailsDrawer
          key={drawerAccount.id}
          account={drawerAccount}
          drawer={drawer}
          isMobile={isMobileDrawer}
          onTabChange={(tab) => setDrawer((prev) => (prev ? { ...prev, tab, editingMeta: false, reportingRisk: false } : null))}
          onClose={() => setDrawer(null)}
          trial={trial}
          showArchived={showArchived}
          canManage={canManage}
          canReportRisk={canReportRisk}
          groups={groups}
          samePlatformPeers={accounts.filter((peer) => peer.platform === drawerAccount.platform && peer.id !== drawerAccount.id)}
          accountsPath={accountsPath}
          settings={settings.data}
          hasOfficialBili={accounts.some((a) => a.platform === 'bilibili' && a.channelKind === 'official' && a.identityVerified)}
          diag={diagByAccount[drawerAccount.id]}
          healthBusy={checkingAccountId === drawerAccount.id}
          onRunHealthCheck={runHealthCheck}
          onChanged={refreshAll}
          onMetaSaved={(accountId) => { forgetDiag(accountId); refreshAll(); }}
          openPerformance={openPerformance}
        />
      )}
    </div>
  </>;
}