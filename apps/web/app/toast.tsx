'use client';

import { useEffect, useRef, useState } from 'react';
import { AlertCircle, AlertTriangle, CheckCircle2, Info, Loader2, X } from 'lucide-react';

export type ToastTone = 'success' | 'info' | 'warning' | 'error';

export type ToastItem = {
  id: number;
  message: string;
  tone: ToastTone;
  duration: number;
  /** 内容就地更新时递增，驱动倒计时与进度条重建 */
  rev: number;
  closing?: boolean;
  /** 确认框/提示词打开时隐藏并暂停倒计时，关闭后原位恢复 */
  held?: boolean;
};

export type ProgressState = {
  key: string;
  label: string;
  stage: string;
  done: number;
  total: number;
};

export type FeedbackState = {
  items: ToastItem[];
  /** 有确认框打开：toast 排队，关闭后回放 */
  modalOpen: boolean;
  progress: ProgressState | null;
};

const DEFAULT_DURATION = 3600;
const ERROR_DURATION = 4800;
const MAX_QUEUE = 5;

type Listener = (state: FeedbackState) => void;

const listeners = new Set<Listener>();
let state: FeedbackState = { items: [], modalOpen: false, progress: null };
let queue: ToastItem[] = [];
let nextId = 1;

function emit() {
  const snapshot: FeedbackState = { ...state, items: [...state.items] };
  for (const listener of [...listeners]) listener(snapshot);
}

function holdAll() {
  state = { ...state, items: state.items.map((item) => (item.closing ? item : { ...item, held: true })) };
}

function releaseAll() {
  state = { ...state, items: state.items.map((item) => ({ ...item, held: false })) };
}

/** 弹窗关闭后把排队中的 toast 依次顶入空槽位 */
function drain() {
  if (state.modalOpen) return;
  let changed = false;
  while (queue.length > 0) {
    const current = state.items[0];
    if (current && !current.closing) break;
    state = { ...state, items: [queue.shift()!] };
    changed = true;
  }
  if (changed) emit();
}

export function pushToast(message: string, tone: ToastTone = 'success', duration = tone === 'error' ? ERROR_DURATION : DEFAULT_DURATION) {
  const text = message.trim();
  if (!text) return;
  // 全屏焦点打开时：低优先级 toast 入队，绝不弹窗叠弹窗。
  if (state.modalOpen) {
    queue = [...queue, { id: nextId++, message: text, tone, duration, rev: 0 }].slice(-MAX_QUEUE);
    return;
  }
  const current = state.items[0];
  if (current && !current.closing && current.message === text && current.tone === tone) return; // 同内容防抖忽略
  if (current && !current.closing) {
    // 不同内容就地平滑更新，复用 DOM，倒计时重建（旧 timer 由组件 effect 清理）
    state = { ...state, items: [{ ...current, message: text, tone, duration, rev: current.rev + 1 }] };
  } else {
    state = { ...state, items: [{ id: nextId++, message: text, tone, duration, rev: 0 }] };
  }
  emit();
}

export function dismissToast(id: number) {
  const target = state.items.find((item) => item.id === id);
  if (!target || target.closing) return;
  state = { ...state, items: state.items.map((item) => (item.id === id ? { ...item, closing: true } : item)) };
  emit();
  window.setTimeout(() => {
    state = { ...state, items: state.items.filter((item) => item.id !== id) };
    emit();
    drain();
  }, 180);
}

const modals = new Set<string>();

/** 弹窗按名称登记：确认框与管理弹窗嵌套时，只有全部关闭才回放排队中的提示。 */
export function setModalOpen(name: string, open: boolean) {
  if (open) modals.add(name); else modals.delete(name);
  const modalOpen = modals.size > 0;
  if (modalOpen === state.modalOpen) return;
  if (modalOpen) {
    state = { ...state, modalOpen: true };
    holdAll();
  } else {
    state = { ...state, modalOpen: false };
    releaseAll();
    drain();
  }
  emit();
}

/** 确认框打开/关闭时切换全局焦点：打开藏 toast 并把新消息排队，关闭后回放。 */
export function setConfirmOpen(open: boolean) {
  setModalOpen('confirm', open);
}

/** 后台自动化步骤合并进单个动态状态胶囊；null 收起，同内容去重。 */
export function pushProgress(next: ProgressState | null) {
  const before = state.progress;
  if (next === null) {
    if (!before) return;
    state = { ...state, progress: null };
  } else {
    if (before && before.key === next.key && before.label === next.label && before.stage === next.stage
      && before.done === next.done && before.total === next.total) return;
    state = { ...state, progress: next };
  }
  emit();
}

export function subscribeFeedback(listener: Listener) {
  listeners.add(listener);
  listener(state);
  return () => { listeners.delete(listener); };
}

export function currentFeedback() {
  return state;
}

function ToastCard({ item }: { item: ToastItem }) {
  const remainingRef = useRef(item.duration);
  const startedAtRef = useRef(0);
  const timerRef = useRef<number | undefined>(undefined);
  const prevRevRef = useRef(item.rev);
  const [paused, setPaused] = useState(false);
  const inactive = paused || Boolean(item.held) || Boolean(item.closing);

  useEffect(() => {
    if (item.rev !== prevRevRef.current) {
      prevRevRef.current = item.rev;
      remainingRef.current = item.duration; // 内容变化：倒计时从新的时长重新开始
    }
    if (inactive) return;
    startedAtRef.current = Date.now();
    timerRef.current = window.setTimeout(() => dismissToast(item.id), Math.max(200, remainingRef.current));
    return () => {
      if (timerRef.current !== undefined) {
        window.clearTimeout(timerRef.current);
        timerRef.current = undefined;
        remainingRef.current = Math.max(200, remainingRef.current - (Date.now() - startedAtRef.current));
      }
    };
  }, [item.id, item.rev, item.duration, inactive]);

  const Icon = item.tone === 'error' ? AlertCircle : item.tone === 'warning' ? AlertTriangle : item.tone === 'info' ? Info : CheckCircle2;

  return (
    <div
      role={item.tone === 'error' ? 'alert' : 'status'}
      hidden={item.held ? true : undefined}
      className={`toast-card tone-${item.tone}${item.closing ? ' closing' : ''}${paused ? ' paused' : ''}`}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      <span className="toast-icon" aria-hidden="true"><Icon size={18} pathLength={1} /></span>
      <span className="toast-message">{item.message}</span>
      <button
        type="button"
        className="toast-close"
        aria-label="关闭通知"
        onClick={() => dismissToast(item.id)}
      >
        <X size={14} aria-hidden="true" />
      </button>
      <span
        key={item.rev}
        className="toast-progress"
        aria-hidden="true"
        style={{ animationDuration: `${item.duration}ms` }}
      />
    </div>
  );
}

export function ToastViewport() {
  const [feedback, setFeedback] = useState<FeedbackState>(() => state);
  const viewportRef = useRef<HTMLDivElement>(null);

  useEffect(() => subscribeFeedback(setFeedback), []);

  const hasToast = feedback.items.length > 0;
  const hasProgress = !feedback.modalOpen && feedback.progress !== null;
  const visible = hasToast || hasProgress;

  useEffect(() => {
    const el = viewportRef.current as (HTMLDivElement & {
      showPopover?: () => void;
      hidePopover?: () => void;
    }) | null;
    if (!el || typeof el.showPopover !== 'function') return;
    try {
      if (visible && !el.matches(':popover-open')) el.showPopover();
      else if (!visible && el.matches(':popover-open')) el.hidePopover();
    } catch {
      // Ignore popover state transitions when browser hides layer.
    }
  }, [visible]);

  const progress = feedback.progress;
  const percent = progress && progress.total > 0 ? Math.min(100, Math.round((progress.done / progress.total) * 100)) : 0;

  return (
    <div
      ref={viewportRef}
      {...({ popover: 'manual' } as any)}
      className="toast-viewport"
      aria-live="polite"
      aria-label="操作提醒"
    >
      {hasProgress && progress && (
        <div className="progress-capsule" role="status">
          <span className="progress-spinner" aria-hidden="true"><Loader2 size={15} /></span>
          <span className="progress-label">{progress.label}</span>
          <span className="progress-stage">{progress.stage}</span>
          {progress.total > 1 && <span className="progress-meter" aria-hidden="true">
            <span className="progress-fill" style={{ width: `${percent}%` }} />
          </span>}
        </div>
      )}
      {feedback.items.map((item) => <ToastCard key={item.id} item={item} />)}
    </div>
  );
}