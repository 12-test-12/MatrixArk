'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { Check, FileText, Loader2, Plus, Trash2, X } from 'lucide-react';
import { api, messageOf } from './api';
import { askConfirm } from './confirm-dialog';
import { pushToast, setModalOpen } from './toast';
import { Feedback } from './ui';
import type { TopicAiPromptRow } from './topic-ai';

type Row = {
  serverId: string | null;
  label: string;
  prompt: string;
  savedPrompt: string;
};

/** 任务提示词库管理弹窗：逐条编辑/保存/删除，状态对齐后端 GET/PUT/DELETE ai/prompts。 */
export function PromptManager({ path, open, library, error, refresh, onClose }: {
  path: string;
  open: boolean;
  library: TopicAiPromptRow[];
  error?: string;
  refresh: () => void;
  onClose: () => void;
}) {
  const [rows, setRows] = useState<Row[]>([]);
  const [busy, setBusy] = useState<{ key: string; saving: boolean } | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  // 服务端列表刷新时保留其他行未保存的修改和新任务草稿，不能让一次保存覆盖整张表。
  useEffect(() => {
    setRows((current) => {
      const existing = new Map(current.filter((row) => row.serverId).map((row) => [row.serverId, row]));
      const saved = library.map(({ id, label, prompt }) => {
        const row = existing.get(id);
        return row && row.prompt.trim() !== row.savedPrompt.trim()
          ? { ...row, savedPrompt: prompt }
          : { serverId: id, label, prompt, savedPrompt: prompt };
      });
      const labels = new Set(library.map((row) => row.label));
      const drafts = current.filter((row) => !row.serverId && (row.label || row.prompt) && !labels.has(row.label.trim()));
      return [...saved, ...drafts];
    });
  }, [library]);

  // 管理弹窗打开时隐藏 toast 并让新消息排队，与确认框共用同一全局焦点。
  useEffect(() => {
    setModalOpen('prompt', open);
    return () => setModalOpen('prompt', false);
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) dialog.close();
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    // Esc / 遮罩点击关闭时同步父级状态，保证 open 始终一致。
    const onCancel = (event: Event) => { event.preventDefault(); onClose(); };
    const onCloseEvent = () => { if (open) onClose(); };
    dialog.addEventListener('cancel', onCancel);
    dialog.addEventListener('close', onCloseEvent);
    return () => {
      dialog.removeEventListener('cancel', onCancel);
      dialog.removeEventListener('close', onCloseEvent);
    };
  }, [open, onClose]);

  function patch(index: number, field: 'label' | 'prompt', value: string) {
    setRows((current) => current.map((row, i) => (i === index ? { ...row, [field]: value } : row)));
  }

  function addRow() {
    setRows((current) => [...current, { serverId: null, label: '', prompt: '', savedPrompt: '' }]);
  }

  /** 现有行的任务是身份，名称不可改名；新任务可填名称，保存后即按名称固定。 */
  async function saveRow(index: number) {
    const row = rows[index];
    if (!row) return;
    const label = row.label.trim();
    const prompt = row.prompt.trim();
    if (!label || !prompt) { pushToast('请填写任务名称和任务提示词。', 'warning'); return; }
    setBusy({ key: row.serverId ?? `new-${index}`, saving: true });
    try {
      await api(path, { method: 'PUT', body: { label, prompt } });
      pushToast(`任务「${label}」已保存。`, 'success');
      refresh();
    } catch (failure) {
      pushToast(messageOf(failure), 'error');
    } finally {
      setBusy(null);
    }
  }

  async function removeRow(index: number) {
    const row = rows[index];
    if (!row) return;
    if (!row.serverId) { setRows((current) => current.filter((_, i) => i !== index)); return; }
    const ok = await askConfirm({
      title: '删除这个任务？',
      description: `删除后任务「${row.label}」不再出现在快捷指令中，随选分析将改用内置默认指令。`,
      impacts: ['仅影响本工作室的 AI 随选分析，历史分析记录不受影响。'],
      tone: 'danger',
      confirmLabel: '删除任务',
    });
    if (!ok) return;
    setBusy({ key: row.serverId, saving: false });
    try {
      await api(path + '/' + row.serverId, { method: 'DELETE' });
      pushToast(`已删除「${row.label}」。`, 'success');
      refresh();
    } catch (failure) {
      pushToast(messageOf(failure), 'error');
    } finally {
      setBusy(null);
    }
  }

  function resetRow(index: number) {
    const row = rows[index];
    if (!row) return;
    setRows((current) => row.serverId
      ? current.map((r, i) => (i === index ? { ...r, prompt: r.savedPrompt } : r))
      : current.filter((_, i) => i !== index));
  }

  return (
    <dialog
      ref={dialogRef}
      className="prompt-dialog"
      aria-labelledby={titleId}
      {...({ closedby: 'any' } as Record<string, string>)}
    >
      <div className="prompt-surface">
        <div className="prompt-head">
          <span className="prompt-crest" aria-hidden="true"><FileText size={20} /></span>
          <div className="prompt-head-copy">
            <h2 id={titleId} className="prompt-title">管理任务提示词</h2>
            <p className="muted small">每个任务可以追加一份专属要求。随选分析时选中对应任务，这段要求和内置规则一起交给模型；不选则只用内置规则。</p>
          </div>
          <button type="button" className="icon-button prompt-close" aria-label="关闭管理窗口" onClick={onClose}>
            <X size={18} aria-hidden="true" />
          </button>
        </div>

        <Feedback error={error} />

        {rows.length === 0 ? (
          <p className="muted small">还没有自定义任务。点下方「新增任务」写第一份任务提示词。</p>
        ) : (
          <div className="prompt-rows">
            {rows.map((row, index) => {
              const dirty = row.serverId ? row.prompt.trim() !== row.savedPrompt.trim()
                : Boolean(row.label.trim() || row.prompt.trim());
              const key = row.serverId ?? `new-${index}`;
              const saving = busy?.key === key && busy.saving;
              return (
                <form
                  key={key}
                  className="prompt-row"
                  onSubmit={(event) => { event.preventDefault(); if (dirty && !busy) void saveRow(index); }}
                >
                  <div className="prompt-row-head">
                    {row.serverId
                      ? <span className="prompt-row-name" title={row.label}>{row.label}</span>
                      : <input value={row.label} maxLength={40} placeholder="任务名称，例如：B 站标题优化"
                          aria-label="任务名称" disabled={busy !== null}
                          onChange={(event) => patch(index, 'label', event.target.value)} />}
                    <div className="actions">
                      <button type="submit" className="button compact primary" disabled={!dirty || busy !== null}>
                        {saving ? <Loader2 size={13} aria-hidden="true" /> : <Check size={13} aria-hidden="true" />}
                        {saving ? '保存中…' : '保存'}
                      </button>
                      <button type="button" className="button compact" disabled={!dirty || busy !== null} onClick={() => resetRow(index)}>
                        {row.serverId ? '还原' : '取消'}
                      </button>
                      <button type="button" className="icon-button prompt-row-delete" aria-label="删除此任务"
                        disabled={busy !== null} onClick={() => void removeRow(index)}>
                        <Trash2 size={14} aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                  <textarea rows={4} maxLength={4000} value={row.prompt}
                    aria-label={row.serverId ? `${row.label} 的提示词` : '任务提示词'}
                    placeholder="写下这份任务专属的补充要求，例如：你是资深 B 站运营，优先给出 3 个有依据的选题切入点……"
                    disabled={busy !== null}
                    onChange={(event) => patch(index, 'prompt', event.target.value)} />
                  {dirty && <p className="muted small">有未保存的修改，保存后随选分析才会使用新要求。</p>}
                </form>
              );
            })}
          </div>
        )}

        <div className="prompt-footer">
          <span className="muted small">仅用于补充本次分析的任务要求；输出格式、引用核对与安全规则始终生效，不会发布任何内容。</span>
          <button type="button" className="button" disabled={busy !== null} onClick={addRow}>
            <Plus size={14} aria-hidden="true" />新增任务
          </button>
        </div>
      </div>
    </dialog>
  );
}