import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  BarChart3, ExternalLink, FileText, MoreHorizontal, Pencil, RotateCcw, ShieldAlert, ShieldCheck, Star, Trash2,
} from 'lucide-react';
import { api, formatTime, useAction, type Account } from './api';
import { accessMethodLabels, buildAccountStatusView, type HealthCheckDiagnostics } from './account-status';
import type { DrawerState } from './account-shared';
import { Feedback, PlatformIcon } from './ui';

type MoreMenuItem =
  | { kind: 'button'; label: string; icon: typeof Pencil; onSelect: () => void; disabled?: boolean; tone?: 'danger' }
  | { kind: 'link'; label: string; icon: typeof ExternalLink; href: string };

export function AccountMoreMenu({ accountName, items }: { accountName: string; items: MoreMenuItem[] }) {
  const triggerId = useId();
  const menuId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const enterOnOpenRef = useRef(false);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const menu = menuRef.current;
    if (!menu || 'focusGroup' in HTMLElement.prototype) return;
    menu.setAttribute('role', 'menu');
    menu.querySelectorAll<HTMLElement>('[data-menu-item]').forEach((item) => {
      item.setAttribute('role', 'menuitem');
    });
  }, [items.length]);

  useEffect(() => {
    const popover = popoverRef.current;
    if (!popover) return;
    const onToggle = (event: Event) => {
      const nextOpen = (event as ToggleEvent).newState === 'open' || popover.matches(':popover-open');
      setOpen(nextOpen);
      if (nextOpen) {
        if (typeof CSS !== 'undefined' && !CSS.supports('position-area: block-end') && triggerRef.current) {
          const rect = triggerRef.current.getBoundingClientRect();
          const menuRect = popover.getBoundingClientRect();
          const pad = 8;
          const width = menuRect.width || 176;
          const height = menuRect.height || 180;
          const left = Math.max(pad, Math.min(rect.right - width, window.innerWidth - width - pad));
          const fitsBelow = rect.bottom + 6 + height <= window.innerHeight - pad;
          const top = fitsBelow ? rect.bottom + 6 : Math.max(pad, rect.top - height - 6);
          popover.style.left = `${left}px`;
          popover.style.top = `${top}px`;
        }
        if (enterOnOpenRef.current) {
          enterOnOpenRef.current = false;
          const first = menuRef.current?.querySelector<HTMLElement>('[data-menu-item]:not(:disabled)');
          first?.focus({ preventScroll: true });
        }
      } else {
        enterOnOpenRef.current = false;
      }
    };
    popover.addEventListener('toggle', onToggle);
    return () => popover.removeEventListener('toggle', onToggle);
  }, []);

  if (items.length === 0) return null;

  function openMenuWithKeyboard() {
    const popover = popoverRef.current as (HTMLDivElement & { showPopover?: () => void }) | null;
    if (!popover) return;
    enterOnOpenRef.current = true;
    try {
      popover.showPopover?.();
    } catch {
      // Fallback for browsers where popover is already open or unsupported.
    }
  }

  function closeMenu(restoreFocus = false) {
    const popover = popoverRef.current as (HTMLDivElement & { hidePopover?: () => void }) | null;
    try {
      popover?.hidePopover?.();
    } catch {
      // Ignore if already closed.
    }
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true });
  }

  function handleTriggerKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>) {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (open) {
        menuRef.current?.querySelector<HTMLElement>('[data-menu-item]:not(:disabled)')?.focus({ preventScroll: true });
      } else {
        openMenuWithKeyboard();
      }
    } else if (event.key === 'Enter' || event.key === ' ') {
      enterOnOpenRef.current = true;
    }
  }

  function handleMenuKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
      return;
    }
    if (event.key === 'Tab') {
      closeMenu(false);
      return;
    }
    if ('focusGroup' in HTMLElement.prototype) return;
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const enabled = [...(menuRef.current?.querySelectorAll<HTMLElement>('[data-menu-item]') ?? [])]
      .filter((item) => !(item as HTMLButtonElement).disabled);
    if (!enabled.length) return;
    const current = enabled.indexOf(document.activeElement as HTMLElement);
    const next = event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? enabled.length - 1
        : (current + (event.key === 'ArrowUp' ? -1 : 1) + enabled.length) % enabled.length;
    event.preventDefault();
    enabled[next]?.focus({ preventScroll: true });
  }

  return <>
    <button
      ref={triggerRef}
      id={triggerId}
      type="button"
      className="icon-button account-more-trigger"
      {...({ popovertarget: menuId } as any)}
      aria-haspopup="menu"
      aria-expanded={open}
      aria-controls={menuId}
      aria-label={`更多操作 · ${accountName}`}
      title="更多操作"
      onPointerDown={() => { enterOnOpenRef.current = false; }}
      onKeyDown={handleTriggerKeyDown}
    >
      <MoreHorizontal size={15} aria-hidden="true" />
    </button>
    <div ref={popoverRef} id={menuId} {...({ popover: 'auto' } as any)} className="account-more-popover">
      <div
        ref={menuRef}
        {...({ focusgroup: 'menu nomemory' } as any)}
        aria-labelledby={triggerId}
        className="account-more-list"
        onKeyDown={handleMenuKeyDown}
      >
        {items.map((item) => {
          const Icon = item.icon;
          if (item.kind === 'link') {
            return (
              <a
                key={item.label}
                data-menu-item=""
                className="account-more-item"
                href={item.href}
                target="_blank"
                rel="noreferrer"
                onClick={() => closeMenu(false)}
                onPointerMove={(e) => {
                  const under = document.elementFromPoint(e.clientX, e.clientY);
                  if (under && e.currentTarget.contains(under)) e.currentTarget.focus({ preventScroll: true });
                }}
              >
                <Icon size={14} aria-hidden="true" />
                <span>{item.label}</span>
              </a>
            );
          }
          return (
            <button
              key={item.label}
              type="button"
              data-menu-item=""
              className={`account-more-item${item.tone === 'danger' ? ' tone-danger' : ''}`}
              disabled={item.disabled}
              onClick={() => {
                closeMenu(false);
                item.onSelect();
              }}
              onPointerMove={(e) => {
                const under = document.elementFromPoint(e.clientX, e.clientY);
                if (under && e.currentTarget.contains(under)) e.currentTarget.focus({ preventScroll: true });
              }}
            >
              <Icon size={14} aria-hidden="true" />
              <span>{item.label}</span>
            </button>
          );
        })}
      </div>
    </div>
  </>;
}

export function AccountListHeader({ showSelect }: { showSelect: boolean }) {
  return (
    <div className={`account-list-header${showSelect ? '' : ' no-select'}`} aria-hidden="true">
      {showSelect && <span className="account-col-select">选 / 顶</span>}
      <span>账号信息</span>
      <span>接入方式</span>
      <span>状态 (身份 / 业务能力 / 风险 / 环境)</span>
      <span className="account-col-checked">最后体检</span>
      <span className="account-col-actions">操作</span>
    </div>
  );
}

export function AccountRow({
  account, showArchived, canManage, canReportRisk, accountsPath, selected, activeDrawer,
  diag, healthBusy, onToggleSelect, onOpenDrawer, onRunHealthCheck,
  openPerformance, onChanged, onArchive, archiveBusy,
}: {
  account: Account; showArchived: boolean; canManage: boolean; canReportRisk: boolean;
  accountsPath: string; selected: boolean; activeDrawer: boolean;
  diag?: HealthCheckDiagnostics; healthBusy: boolean;
  onToggleSelect: (id: string) => void;
  onOpenDrawer: (config: DrawerState) => void;
  onRunHealthCheck: (accountId: string) => void;
  openPerformance: (id: string) => void; onChanged: () => void; onArchive: (account: Account) => void; archiveBusy: boolean;
}) {
  const action = useAction();

  const statusView = buildAccountStatusView(account, showArchived, diag);
  const methodLabel = account.accessMethod ? accessMethodLabels[account.accessMethod] : '手工接入';
  const accountLabel = account.alias ? `${account.alias}（${account.displayName}）` : account.displayName;
  const showSelect = canManage && !showArchived;

  function togglePin() {
    void action.run(async () => {
      await api(`${accountsPath}/${account.id}`, { method: 'PATCH', body: { pinned: !account.pinned } });
      onChanged();
    });
  }

  const effectiveIpCollision = diag?.egressIpCollision ?? Boolean(account.egressIpCollision);
  const effectiveSeparated = diag?.readWriteSeparated ?? Boolean(account.readWriteSeparated);
  const lastChecked = statusView.riskEnv.checkedAt;

  const moreItems: MoreMenuItem[] = [];
  if (!showArchived && canManage) {
    moreItems.push({
      kind: 'button',
      label: '编辑账号配置',
      icon: Pencil,
      onSelect: () => onOpenDrawer({ accountId: account.id, tab: 'overview', editingMeta: true }),
    });
  }
  if (!showArchived && canReportRisk) {
    moreItems.push({
      kind: 'button',
      label: account.riskStatus && account.riskStatus !== 'normal' ? '处理 / 解除风险' : '风险上报',
      icon: ShieldAlert,
      onSelect: () => onOpenDrawer({ accountId: account.id, tab: 'risks', reportingRisk: true }),
    });
  }
  if (account.profileUrl) {
    moreItems.push({
      kind: 'link',
      label: '查看平台主页',
      icon: ExternalLink,
      href: account.profileUrl,
    });
  }
  if (account.channelKind !== 'sandbox') {
    moreItems.push({
      kind: 'button',
      label: '查看作品成效',
      icon: BarChart3,
      onSelect: () => openPerformance(account.id),
    });
  }
  if (canManage) {
    moreItems.push({
      kind: 'button',
      label: showArchived ? '恢复账号' : '归档账号',
      icon: showArchived ? RotateCcw : Trash2,
      disabled: archiveBusy,
      tone: showArchived ? undefined : 'danger',
      onSelect: () => onArchive(account),
    });
  }

  return <li className={`account-row-shell${activeDrawer ? ' is-active' : ''}${account.riskStatus === 'risk' ? ' has-risk' : account.riskStatus === 'warning' ? ' has-warning' : ''}`}>
    <div className={`account-management-row${showSelect ? '' : ' no-select'}`}>
      {showSelect && <div className="account-col-select">
        <label className="row-checkbox" aria-label={`勾选账号 ${account.displayName}`}>
          <input type="checkbox" checked={selected} onChange={() => onToggleSelect(account.id)} />
        </label>
        <button type="button" className={`icon-button pin-btn${account.pinned ? ' pinned' : ''}`}
          title={account.pinned ? '取消置顶' : '置顶账号'} aria-label={`${account.pinned ? '取消置顶' : '置顶'} ${account.displayName}`}
          onClick={togglePin} disabled={action.busy}>
          <Star size={14} fill={account.pinned ? 'currentColor' : 'none'} aria-hidden="true" />
        </button>
      </div>}

      <div className="account-main-info">
        <div className="account-title-line">
          <PlatformIcon platform={account.platform} />
          <button
            type="button"
            className="account-name-btn"
            aria-expanded={activeDrawer}
            title={accountLabel}
            onClick={() => onOpenDrawer({ accountId: account.id, tab: 'overview' })}
          >
            <strong>{accountLabel}</strong>
          </button>
          {account.group && <span className="group-pill">
            <span className={`group-dot color-${account.group.color}`} aria-hidden="true" />{account.group.name}
          </span>}
        </div>
        <div className="account-subline">
          {account.platformUid && <span className="account-meta-item">UID: {account.platformUid}</span>}
          <span className="account-meta-item">负责人: {account.operator || '未分配'}</span>
          <span className="account-meta-item account-meta-access-inline">{methodLabel}</span>
          {account.egressIp && <span className="account-meta-item">节点: {account.egressIp}</span>}
          {(account.tags?.length ?? 0) > 0 && (
            <span className="account-meta-item">标签: {account.tags!.join(' / ')}</span>
          )}
          <span className="account-meta-item account-meta-checked-inline">
            体检: {lastChecked ? formatTime(lastChecked) : '未体检'}
          </span>
        </div>
      </div>

      <div className="account-col-access">
        <span className="badge gray">{methodLabel}</span>
        {effectiveSeparated && <small className="account-access-note">读写分离</small>}
        {!effectiveSeparated && account.loginIdentifier && <small className="account-access-note">{account.loginIdentifier}</small>}
      </div>

      <div className="account-badges">
        <span className={`badge ${statusView.identity.tone}`} title={statusView.identity.detail}>
          <span className="badge-dot" aria-hidden="true" />{statusView.identity.shortLabel}
        </span>
        <span className={`badge ${statusView.capability.tone}`} title={statusView.capability.detail}>
          {statusView.capability.shortLabel}
        </span>
        {!showArchived && account.availableForMetrics && (
          <span className="badge sky" title="支持自动同步作品成效">成效读取</span>
        )}
        {!showArchived && (
          <button type="button" className={`badge ${statusView.riskEnv.riskTone}`} title={statusView.riskEnv.detail}
            onClick={() => onOpenDrawer({ accountId: account.id, tab: 'risks' })}>
            {statusView.riskEnv.riskLabel}
          </button>
        )}
        {!showArchived && (
          <span className={`badge ${statusView.riskEnv.envTone}`} title={statusView.riskEnv.detail}>
            {statusView.riskEnv.envLabel}
          </span>
        )}
        {!showArchived && effectiveIpCollision && <span className="badge amber" title="同平台存在相同出口 IP">IP 同网</span>}
      </div>

      <div className="account-col-checked">
        <small className={lastChecked ? undefined : 'muted'} title={lastChecked ? `最近体检时间：${formatTime(lastChecked)}` : '尚未执行环境体检'}>
          {lastChecked ? formatTime(lastChecked) : '-'}
        </small>
      </div>

      <div className="actions account-row-actions">
        <button type="button" className={`button compact${activeDrawer ? ' active' : ''}`}
          aria-expanded={activeDrawer}
          onClick={() => onOpenDrawer({ accountId: account.id, tab: 'overview' })}>
          <FileText size={13} aria-hidden="true" />详情
        </button>
        {!showArchived && canManage && <button type="button" className="button compact"
          onClick={() => onRunHealthCheck(account.id)} disabled={healthBusy}>
          <ShieldCheck size={13} aria-hidden="true" />{healthBusy ? '体检中…' : '体检'}
        </button>}
        <AccountMoreMenu accountName={account.displayName} items={moreItems} />
      </div>
    </div>

    {action.error && <Feedback error={action.error} />}
  </li>;
}