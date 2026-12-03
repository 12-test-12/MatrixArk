import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  ArrowLeft, ArrowRight, CalendarDays, Check, ChevronRight, ClipboardCheck, Clock3, Copy, ExternalLink, History,
  Images, List, RefreshCw, Search, Send, Table2, X,
} from 'lucide-react';
import {
  api, canEdit, canRecord, cleanAccountName, fileBody, formatPlatformAccount, formatTime, platformLabel, platforms, publishPlatformLabel, post, taskLabel, useAction, useResource,
  type BrowserOpenResult, type BrowserTaskStatus, type Handoff, type Platform, type Role, type Task, type TaskDetail, type TaskStatus, type WorkbenchSummary,
} from './api';
import { copyText } from './clipboard';
import { pushToast } from './toast';
import { Empty, Feedback, Loading, PageHeader, TaskBadge } from './ui';
import { roleView } from './workbench';
import { TaskAssignment, assignmentSummary, canExecuteTask } from './task-assignment';
import type { WorkspaceMember } from './api';

const primaryFilters = [
  { value: '', label: '全部任务', tone: 'neutral' },
  { value: 'scheduled', label: '待执行', tone: 'violet' },
  { value: 'handed_off', label: '待回填', tone: 'amber' },
  { value: 'under_review', label: '平台审核中', tone: 'sky' },
  { value: 'published', label: '已发布', tone: 'green' },
  { value: 'unknown', label: '待核实', tone: 'amber' },
  { value: 'verified', label: '已核实', tone: 'teal' },
] as const;

const secondaryFilters = [
  { value: 'dispatching', label: '处理中' },
  { value: 'submitted', label: '已受理' },
  { value: 'paused', label: '已暂停' },
  { value: 'failed', label: '失败' },
  { value: 'canceled', label: '已取消' },
] as const;

const eventLabels: Record<string, string> = {
  created: '创建排期', claimed: 'Worker 领取任务', handed_off: '完成人工交接', result: '回填发布结果', paused: '暂停任务',
  rescheduled: '调整排期', verified: '核对结果', canceled: '取消任务', retried: '重试任务', corrected: '更正结果',
  late_receipt: '迟到的回执', reminder: '飞书投递记录', circuit_break: '触发验证熔断转交接',
};

const deliveryLabels = { pending: '待投递', sending: '投递中', sent: '已送达', failed: '投递失败', skipped: '已跳过' } as const;

function externalUrl(value: string | null) {
  if (!value || !URL.canParse(value)) return null;
  const url = new URL(value);
  return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password ? url.href : null;
}

function Package({ data }: { data: Handoff }) {
  const copy = useAction();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);
  useEffect(() => () => { if (timerRef.current !== undefined) window.clearTimeout(timerRef.current); }, []);

  return <div className="task-section">
    <div className="section-line">
      <h3><Send size={17} aria-hidden="true" />已审交接包</h3>
      <button type="button" className={`button primary compact copy-action${copied ? ' is-confirmed' : ''}`} disabled={copy.busy} onClick={() => void copy.run(async () => {
        if (!(await copyText(`${data.title}\n\n${data.body}`))) throw new Error('浏览器暂不支持复制，可选中文案手动复制。');
        setCopied(true);
        if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => setCopied(false), 1800);
      }, '已复制标题和正文。')}>
        {copied ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
        {copied ? '已复制' : '复制文案'}
      </button>
    </div>
    <div className="variant-preview">
      <div className="section-line"><h3>{data.title || '未命名文案'}</h3><span className="version">V{data.version}</span></div>
      <p className="content-text">{data.body || '无正文内容'}</p>
      {data.video && <div className="video-asset">
        <video controls preload="none" aria-label="已审交接视频" src={data.video.url} />
        <a className="button compact" href={data.video.url} download={data.video.filename}>下载已审视频</a>
      </div>}
      {data.tags.length > 0 && <div className="tag-row">{data.tags.map((tag, index) => <span key={index}>#{tag}</span>)}</div>}
      {data.assets.length > 0 && <div className="picture-grid">
        {data.assets.map((asset) => <a href={asset.url} className="picture" download key={asset.assetId}>
          <img src={asset.url + '/thumbnail'} alt={`下载第 ${asset.position + 1} 张发布图片`} loading="lazy" decoding="async" />
          {asset.isCover && <span className="picture-label">封面</span>}
        </a>)}
      </div>}
    </div>
    <Feedback error={copy.error} />
  </div>;
}

function useTaskEvidence(path: string) {
  const [attachment, setAttachment] = useState<{ file: File; id?: string }>();
  async function upload() {
    if (!attachment || attachment.id) return attachment?.id;
    const { assetId } = await post<{ assetId: string }>(path + '/evidence', fileBody(attachment.file));
    setAttachment({ ...attachment, id: assetId });
    return assetId;
  }
  return {
    hasFile: Boolean(attachment),
    choose: (file?: File) => setAttachment(file ? { file } : undefined),
    upload,
  };
}

function EvidenceFields({ choose, remoteUrl, onRemoteUrlChange }: {
  choose: (file?: File) => void; remoteUrl?: string; onRemoteUrlChange?: (value: string) => void;
}) {
  return <>
    <label>作品链接或分享文案<input name="remoteUrl" placeholder="粘贴作品链接或含链接的分享文案" maxLength={4096}
      {...(onRemoteUrlChange ? { value: remoteUrl ?? '', onChange: (event) => onRemoteUrlChange(event.currentTarget.value) } : {})} /></label>
    <label>截图证据 <small>JPG、PNG 或 WebP，最大 20 MB</small>
      <input className="file-field" type="file" accept="image/jpeg,image/png,image/webp"
        onChange={(event) => choose(event.currentTarget.files?.[0])} />
    </label>
  </>;
}

function readWorkUrl(fields: FormData) {
  const text = String(fields.get('remoteUrl') ?? '').trim();
  if (!text) return undefined;
  const link = text.match(/https?:\/\/[^\s<>{}「」【】，。！；、（）]+/i)?.[0]?.replace(/[.,;!?)\]]+$/, '');
  if (!link || link.length > 2048 || !externalUrl(link)) throw new Error('没有从粘贴内容识别到有效的作品链接。');
  return link;
}

function RecordResult({ path, saved, action, correction = false, trial = false, suggestedUrl }: {
  path: string; saved: () => void; action: ReturnType<typeof useAction>; correction?: boolean; trial?: boolean; suggestedUrl?: string | null;
}) {
  const [state, setState] = useState<'published' | 'failed' | 'unknown'>('published');
  const [urlDraft, setUrlDraft] = useState('');
  const [appliedSuggestion, setAppliedSuggestion] = useState<string | null>(null);
  const evidence = useTaskEvidence(path);
  useEffect(() => {
    if (suggestedUrl && suggestedUrl !== appliedSuggestion && !urlDraft.trim()) {
      setUrlDraft(suggestedUrl);
      setAppliedSuggestion(suggestedUrl);
    }
  }, [suggestedUrl, appliedSuggestion, urlDraft]);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const note = String(fields.get('note') ?? '').trim();
    const reason = String(fields.get('reason') ?? '').trim();
    void action.run(async () => {
      const demoUrl = trial && state === 'published' && !evidence.hasFile ? 'https://example.invalid/trial-work' : undefined;
      const remoteUrl = readWorkUrl(fields) ?? demoUrl;
      if (state === 'published' && !remoteUrl && !evidence.hasFile) throw new Error('请填写作品链接或上传发布截图。');
      if (correction && !reason) throw new Error('请填写更正原因。');
      const evidenceAssetId = await evidence.upload();
      await post(path + '/result', { state, remoteUrl, note: note || undefined, reason: reason || undefined, evidenceAssetId });
      saved();
    });
  }
  return <form className={correction ? 'form-stack' : 'task-section form-stack'} onSubmit={submit} aria-busy={action.busy}>
    <h3><ClipboardCheck size={17} aria-hidden="true" />{correction ? '更正为已发布' : '回填发布结果'}</h3>
    <fieldset className="form-stack task-action-fields" disabled={action.busy}>
      {!correction && <label>发布结果<select value={state} onChange={(event) => setState(event.target.value as typeof state)}>
        <option value="published">已发布</option><option value="failed">失败</option><option value="unknown">待核实</option>
      </select></label>}
      <EvidenceFields choose={evidence.choose}
        remoteUrl={correction ? undefined : urlDraft}
        onRemoteUrlChange={correction ? undefined : setUrlDraft} />
      {!correction && appliedSuggestion && <p className="muted small" role="status">已从本地浏览器自动捕获作品链接，请核对后点击保存回填。</p>}
      {trial && state === 'published' && <p className="muted small">演练可直接保存，留空时会使用示例作品链接。</p>}
      {correction ? <label>更正原因<textarea name="reason" required rows={3} maxLength={1000} /></label>
        : <label>备注 <small>选填</small><textarea name="note" rows={3} maxLength={1000} placeholder="例如 发布后需要继续观察审核结果" /></label>}
    </fieldset>
    <Feedback error={action.error} />
    <button className="button primary" disabled={action.busy}>{action.busy ? '正在保存…' : correction ? '保存更正' : '保存回填结果'}</button>
  </form>;
}

const taskActions = {
  schedule: ['调整排期', '已调整计划时间。'],
  cancel: ['取消任务', '任务已取消。'],
  verify: ['核对发布结果', '核对记录已保存。'],
  resume: ['恢复暂停任务', '任务已恢复排期。'],
  retry: ['重新排期重试', '原任务已重新排期。'],
  correct: ['更正为已发布', '已更正发布结果。'],
} as const;
type TaskOperation = keyof typeof taskActions;
type VerifyOutcome = 'unresolved' | 'accepted' | 'published' | 'not_received';

function TaskOperationForm({ mode, path, task, saved, action }: {
  mode: Exclude<TaskOperation, 'correct'>; path: string; task: TaskDetail; saved: (notice?: string) => void; action: ReturnType<typeof useAction>;
}) {
  const evidence = useTaskEvidence(path);
  const browserSubmission = task.selectedMode === 'browser_auto' && ['submitted', 'under_review'].includes(task.status);
  const [retryVerified, setRetryVerified] = useState(false);
  const verifyBeforeRetry = mode === 'retry' && ['unknown', 'failed'].includes(task.status) && !retryVerified;
  const [outcome, setOutcome] = useState<VerifyOutcome>(browserSubmission ? 'published' : task.status === 'failed' || mode === 'retry' ? 'not_received' : 'unresolved');
  const [draftConfirmed, setDraftConfirmed] = useState(false);
  const needsTime = mode === 'schedule' || mode === 'resume' || mode === 'retry';
  const time = new Date(mode === 'schedule' && new Date(task.scheduledAt).getTime() > Date.now()
    ? task.scheduledAt : Date.now() + 5 * 60_000);
  const localTime = new Date(time.getTime() - time.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void action.run(async () => {
      if (needsTime) {
        const date = new Date(String(fields.get('scheduledAt') ?? ''));
        if (!Number.isFinite(date.getTime()) || date.getTime() <= Date.now()) throw new Error('请选择未来的计划时间。');
        if (verifyBeforeRetry) {
          const reason = String(fields.get('reason') ?? '').trim();
          if (!reason) throw new Error('请填写确认尚未提交的核对依据。');
          await post(path + '/verify', { outcome: 'not_received', reason,
            ...(draftConfirmed && task.selectedMode === 'browser_auto' ? { draftConfirmed: true } : {}) });
          setRetryVerified(true);
        }
        await api(path + '/' + mode, { method: mode === 'schedule' ? 'PATCH' : 'POST', body: { scheduledAt: date.toISOString() } });
      } else {
        const reason = String(fields.get('reason') ?? '').trim();
        if (!reason) throw new Error('请填写原因或核对依据。');
        if (mode === 'cancel') {
          const verification = String(fields.get('verification') ?? '').trim();
          if (task.status === 'handed_off' && !verification) throw new Error('请填写确认尚未发布的核对依据。');
          await post(path + '/cancel', { reason, verification: verification || undefined });
        } else {
          const body: { outcome: VerifyOutcome; reason: string; remoteId?: string; remoteUrl?: string; evidenceAssetId?: string; draftConfirmed?: true } = { outcome, reason };
          if (outcome === 'not_received' && draftConfirmed && task.selectedMode === 'browser_auto') body.draftConfirmed = true;
          if (outcome === 'accepted') body.remoteId = String(fields.get('remoteId') ?? '').trim();
          if (outcome === 'published') {
            body.remoteUrl = readWorkUrl(fields);
            if (!body.remoteUrl && !evidence.hasFile) throw new Error('请填写作品链接或上传发布截图。');
            body.evidenceAssetId = await evidence.upload();
          }
          await post(path + '/verify', body);
        }
      }
      saved(mode === 'verify' && outcome === 'not_received' ? '已确认未提交。负责人或编辑现在可以点击「重新排期重试」，请先关闭任务浏览器。' : undefined);
    });
  }
  return <form className="form-stack" onSubmit={submit} aria-busy={action.busy}>
    <fieldset className="form-stack task-action-fields" disabled={action.busy}>
      {needsTime && <label>新计划时间 <small>{Intl.DateTimeFormat().resolvedOptions().timeZone}</small>
        <input name="scheduledAt" type="datetime-local" defaultValue={localTime} required />
      </label>}
      {retryVerified && mode === 'retry' && <p className="muted small" role="status">未提交的核对已保存。若排期保存失败，可直接修改时间重试，无需重复核对。</p>}
      {(mode === 'verify' || verifyBeforeRetry) && <>
        {verifyBeforeRetry && <p className="muted small">重新排期前须确认本次尚未提交。请核对草稿、审核中和已发布记录，再填写依据；保存后复用原任务。</p>}
        <label>核对结论<select value={outcome} onChange={(event) => {
          setOutcome(event.target.value as VerifyOutcome); evidence.choose();
        }}>
          {!verifyBeforeRetry && task.status === 'unknown' && <>
            <option value="unresolved">仍无法确认</option>
            {task.executionChannel === 'official' && <option value="accepted">平台已受理</option>}
          </>}
          {!verifyBeforeRetry && (task.status === 'unknown' || browserSubmission) && <option value="published">确认已发布</option>}
          {!browserSubmission && !(task.selectedMode === 'browser_auto' && task.result?.remoteId)
            && <option value="not_received">{task.executionChannel === 'official' ? '确认平台未受理'
              : task.selectedMode === 'browser_auto' ? '确认未提交（仅有草稿或没有稿件）' : '确认未发布'}</option>}
        </select></label>
        {outcome === 'accepted' && <label>B 站文章 ID
          <input name="remoteId" required inputMode="numeric" pattern="[1-9][0-9]{0,19}" defaultValue={task.result?.remoteId ?? ''} />
        </label>}
        {outcome === 'published' && <EvidenceFields choose={evidence.choose} />}
        {outcome === 'not_received' && task.selectedMode === 'browser_auto' && <>
          <p className="muted small">请同时检查草稿、审核中和已发布记录。仅保存草稿不算投稿成功；有审核中或已发布记录时，请勿选择此项。</p>
          <label className="check-line"><input type="checkbox" checked={draftConfirmed} onChange={event => setDraftConfirmed(event.target.checked)} />
            已核对原草稿与已审版本一致（含图片、封面），允许下次排期复用
          </label>
          <p className="muted small">{verifyBeforeRetry
            ? '旧任务请先在上方绑定草稿编辑链接。填写新时间和核对依据后确认排期；请先关闭浏览器窗口，系统才可接管。'
            : '旧任务请先在上方绑定草稿编辑链接。保存核对后，点击「重新排期重试」选择时间；排期前关闭浏览器窗口，系统才可接管。'}</p>
        </>}
      </>}
      {(!needsTime || verifyBeforeRetry) && <label>{mode === 'cancel' ? '取消原因' : outcome === 'unresolved' ? '已检查内容及下一步' : '核对依据'}
        <textarea name="reason" required rows={3} maxLength={1000} />
      </label>}
      {mode === 'cancel' && task.status === 'handed_off' && <label>确认未发布的依据
        <textarea name="verification" required rows={3} maxLength={1000} />
      </label>}
    </fieldset>
    <Feedback error={action.error} />
    <button className="button primary" disabled={action.busy}>{action.busy ? '正在保存…' : mode === 'cancel' ? '确认取消任务' : '确认' + taskActions[mode][0]}</button>
  </form>;
}

function TaskActions({ task, path, role, executable, changed }: { task: TaskDetail; path: string; role: Role; executable: boolean; changed: (notice: string) => void }) {
  const [mode, setMode] = useState<TaskOperation>();
  const action = useAction();
  const panelId = useId();
  const actions: TaskOperation[] = [];
  if (canEdit(role)) {
    if (task.status === 'scheduled') actions.push('schedule');
    if (task.status === 'paused') actions.push('resume');
    if (task.status === 'scheduled' || task.status === 'paused' || (task.status === 'handed_off' && role === 'owner')) actions.push('cancel');
    if (task.status === 'verified' || (executable && ['unknown', 'failed'].includes(task.status)
      && !task.result?.remoteId && !task.result?.remoteUrl)) actions.push('retry');
  }
  if (executable && (task.status === 'unknown'
    || (task.status === 'failed' && !(task.selectedMode === 'browser_auto' && task.result?.remoteId))
    || (task.selectedMode === 'browser_auto' && ['submitted', 'under_review'].includes(task.status)))) actions.push('verify');
  if ((executable && task.status === 'failed') || (role === 'owner' && task.status === 'canceled')) actions.push('correct');
  if (actions.length === 0) return null;
  const active = mode && actions.includes(mode) ? mode : undefined;
  function saved(notice?: string) {
    if (!active) return;
    setMode(undefined);
    changed(notice ?? taskActions[active][1]);
  }
  return <div className="task-section">
    <h3>任务操作</h3>
    <div className="actions">
      {actions.map((item) => <button type="button" key={item} className="button compact"
        aria-expanded={active === item} aria-controls={panelId} disabled={action.busy}
        onClick={() => { action.reset(); setMode(active === item ? undefined : item); }}>{taskActions[item][0]}</button>)}
    </div>
    <div id={panelId} hidden={!active}>
      {active === 'correct' ? <RecordResult path={path} saved={saved} action={action} correction />
        : active && <TaskOperationForm key={active} mode={active} path={path} task={task} saved={saved} action={action} />}
    </div>
  </div>;
}

function taskChannel(task: Pick<Task, 'executionChannel' | 'selectedMode' | 'status' | 'account'>) {
  return task.executionChannel ?? (task.selectedMode
    ? task.selectedMode === 'official_api' ? 'official' : task.selectedMode === 'sandbox' ? 'sandbox' : 'manual'
    : task.status === 'scheduled' ? task.account.channelKind : null);
}

function channelInfo(task: Pick<Task, 'executionChannel' | 'selectedMode' | 'isSandbox' | 'status' | 'account'>) {
  const channel = taskChannel(task);
  if (task.selectedMode === 'browser_auto') return { label: '浏览器自动投稿', tone: 'violet' as const };
  if (task.selectedMode === 'local_browser') return { label: '本地浏览器辅助', tone: 'amber' as const };
  if (task.isSandbox || channel === 'sandbox') return { label: '沙箱演示', tone: 'gray' as const };
  if (channel === 'official') return { label: '官方自动投稿', tone: 'violet' as const };
  return { label: '人工交接', tone: 'amber' as const };
}

function TaskDetails({ id, scope, role, userId, members, onAssignmentChanged, onRecorded, people, trial, nextBrowserTaskId, onSelectTask }: {
  id: string; scope: string; role: Role; onRecorded: (title: string) => void; people: Map<string, string>; trial?: boolean;
  nextBrowserTaskId?: string; onSelectTask?: (id: string) => void;
  userId: string; members: WorkspaceMember[];
  onAssignmentChanged: (claimedId?: string) => void;
}) {
  const path = scope + '/tasks/' + id;
  const detail = useResource<TaskDetail>(path, 5_000);
  const recordAction = useAction();
  const browserAction = useAction();
  const receiptAction = useAction();
  const [browserResult, setBrowserResult] = useState<BrowserOpenResult | null>(null);
  const [originalDraftUrl, setOriginalDraftUrl] = useState('');
  const task = detail.data;
  const recordable = Boolean(task && canExecuteTask(task, userId, role));
  const isLocalBrowserHandoff = Boolean((task?.selectedMode === 'local_browser' || task?.selectedMode === 'browser_auto')
    && task.status === 'handed_off' && !trial && recordable);
  const isBrowserReview = Boolean(task?.selectedMode === 'browser_auto' && ['unknown', 'failed', 'verified'].includes(task.status)
    && !trial && recordable);
  const browserStatus = useResource<BrowserTaskStatus>(isLocalBrowserHandoff || isBrowserReview ? path + '/browser' : null, 2_500);
  // 只拦截后端认定为「仅 UID 历史账号」的 B 站人工任务；扫码 / Cookie 接入的 B 站账号可以正常交接与回填。
  const blockedHandoff = task?.status === 'handed_off' && task.account.platform === 'bilibili'
    && task.account.channelKind === 'manual' && task.account.accessMethod === 'manual_uid';
  const handoff = useResource<Handoff>(recordable && !blockedHandoff && task?.handedOffAt && (task.executionChannel === 'manual' || task.status === 'handed_off')
    ? path + '/handoff' : null);
  if (!task) return <section className="card detail-pane">
    {detail.loading ? <Loading /> : <Feedback error={detail.error} />}
  </section>;

  const result = task.result;
  const browserWaiting = task.browserWaiting === true;
  const resultUrl = externalUrl(result?.remoteUrl ?? null);
  const channel = taskChannel(task);
  const channelMeta = channelInfo(task);
  const automated = channel === 'official' || channel === 'sandbox' || task.selectedMode === 'browser_auto';
  function actorName(actorId: string | null) {
    return actorId ? people.get(actorId) ?? '工作室成员' : '系统';
  }
  function eventDotTone(event: TaskDetail['events'][number]): string {
    if (event.toStatus === 'failed' || event.toStatus === 'canceled') return 'red';
    if (event.toStatus === 'published' || event.toStatus === 'verified' || event.kind === 'result') return 'green';
    if (event.toStatus === 'paused' || event.toStatus === 'unknown') return 'amber';
    return 'violet';
  }
  return <section className="card detail-pane task-detail">
    <div className="detail-heading">
      <div className="detail-icon"><CalendarDays size={22} aria-hidden="true" /></div>
      <div>
        <h2>{task.variant.title?.trim() || '未命名任务'}</h2>
        <p>{formatPlatformAccount(publishPlatformLabel(task.variant.platform, Boolean(task.variant.videoAssetId)), task.account.displayName)} · V{task.variant.version}</p>
      </div>
      <div className="actions">
        <span className={`badge ${channelMeta.tone}`}>{channelMeta.label}</span>
        <TaskBadge status={task.status} label={task.browserWaiting ? '等待浏览器' : undefined} />
      </div>
    </div>
    <div className="detail-content">
      <TaskAssignment key={task.assignmentVersion ?? 0} task={task} path={path} userId={userId} role={role} members={members}
        changed={(action) => { detail.refresh(); onAssignmentChanged(action === 'claim' ? task.id : undefined); }} />
      {canEdit(role) && task.assigneeId !== userId && !['published', 'canceled'].includes(task.status)
        && <p className="muted small">你可以作为负责人／编辑代办此任务，回填和核对会记录代办信息。</p>}
      {canRecord(role) && !recordable && !['published', 'canceled'].includes(task.status) && <p className="feedback" role="status">
        {task.status === 'dispatching' ? '任务正在自动提交，等待平台结果后再处理接单。'
          : '请先认领任务或接受指派，再打开浏览器、发布和回填。其他成员仍可查看任务进度。'}</p>}
      <Feedback error={detail.error || (!browserWaiting && task.lastError) || undefined} />
      {browserWaiting && <p className="muted small" role="status">{task.lastError}</p>}
      {task.status === 'unknown' && <div className="feedback" role="status">
        <span>平台回执尚未确认，请先核对创作中心的草稿、审核中和已发布记录，再到下方「核对发布结果」更新状态；系统不会自动重投。</span>
      </div>}
      {isBrowserReview && <div className="task-section form-stack">
        <h3><ExternalLink size={17} aria-hidden="true" />原草稿与人工处理</h3>
        <p className="muted small">这里仅打开原稿核对，不重新预填、上传或自动发布。草稿已保存不代表已提交审核。</p>
        {task.status === 'verified' ? <p className="feedback" role="status">已确认本次未提交。负责人或编辑可在下方点击「重新排期重试」选择新时间；到点后核对并复用原草稿。请先关闭任务浏览器窗口。</p>
          : <ol className="muted small">
            <li>找到这条任务的原草稿，核对标题、正文、图片和封面，并绑定其编辑链接。</li>
            <li>若仅有草稿，且审核中、已发布均无该稿：点击下方「重新排期重试」，填写新时间、核对依据，并确认草稿内容一致。</li>
            <li>若在浏览器中手动发布成功：在下方「核对发布结果」选择「确认已发布」，填写公开作品链接或上传发布截图。</li>
          </ol>}
        {browserStatus.data?.managedByWorker && <p className="feedback" role="status">
          Worker 已保留浏览器，请直接在原窗口查看验证并核对结果。处理完后关闭窗口，其他排队任务才能继续使用浏览器。
        </p>}
        {browserStatus.data?.draftUrl && <p className="muted small">已记录原草稿链接，重新打开会复用这份草稿。</p>}
        {!browserStatus.data?.opened && <>
          <label>已有草稿编辑链接（选填）
            <input type="url" value={originalDraftUrl} onChange={event => setOriginalDraftUrl(event.target.value)}
              aria-describedby={`draft-help-${id} draft-error-${id}`}
              aria-invalid={Boolean(browserAction.error)}
              placeholder="https://member.bilibili.com/platform/upload/text/new-edit?aid=…" disabled={browserAction.busy} />
          </label>
          <p id={`draft-help-${id}`} className="muted small">旧任务没有记录编号时，在 B 站找到原草稿，点击「编辑」，复制完整编辑链接粘贴到这里。</p>
          <button type="button" className="button compact" disabled={browserAction.busy || browserStatus.loading}
            onClick={() => void browserAction.run(async () => {
              const opened = await post<BrowserOpenResult>(path + '/browser', {
                ...(originalDraftUrl.trim() && { draftUrl: originalDraftUrl.trim() }),
              });
              setBrowserResult(opened);
              browserStatus.refresh();
            })}>
            <ExternalLink size={15} aria-hidden="true" />
            {browserAction.busy ? '正在打开核对入口…' : browserStatus.data?.draftUrl || originalDraftUrl.trim()
              ? '打开原草稿核对（不重新预填）' : '打开创作中心查找原草稿'}
          </button>
        </>}
        {browserStatus.data?.opened && !browserStatus.data.managedByWorker && <button type="button" className="button compact" disabled={browserAction.busy}
          onClick={() => void browserAction.run(async () => {
            await post(path + '/browser/close', {}); browserStatus.refresh();
          }, '已关闭任务浏览器。')}>关闭任务浏览器</button>}
        {(browserStatus.data?.manualSteps ?? browserResult?.manualSteps ?? []).map((step, index) => <p key={index} className="muted small">{step}</p>)}
        <div id={`draft-error-${id}`} aria-live="polite"><Feedback error={browserStatus.error || browserAction.error} /></div>
        {browserAction.notice && <p className="muted small" role="status">{browserAction.notice}</p>}
      </div>}
      {task.isSandbox && <p className="feedback">沙箱演示任务：仅用于流程演练，不会向真实平台发布，也不计入作品成效。</p>}
      <dl className="task-meta">
        <div><dt>计划时间</dt><dd>{formatTime(task.scheduledAt)}</dd></div>
        {automated
          ? <div><dt>开始处理</dt><dd>{task.claimedAt ? formatTime(task.claimedAt) : '待执行'}</dd></div>
          : <div><dt>实际交接</dt><dd>{task.handedOffAt ? formatTime(task.handedOffAt) : task.status === 'published' ? '已直接补录回执' : '待交接'}</dd></div>}
        <div><dt>发布账号</dt><dd title={task.account.displayName}>{cleanAccountName(task.account.displayName)}</dd></div>
        <div><dt>版本规格</dt><dd>V{task.variant.version} · {publishPlatformLabel(task.variant.platform, Boolean(task.variant.videoAssetId))}</dd></div>
      </dl>
      {(task.status === 'scheduled' || task.status === 'dispatching') && <div className="sub-empty">
        <Clock3 size={19} aria-hidden="true" /><p>{task.selectedMode === 'browser_auto'
          ? '到计划时间后，系统将通过本机浏览器自动填写并提交已审版本；提交成功后仍需核对平台审核与发布状态。'
          : automated ? '到计划时间后，系统将提交已审版本，并查询平台回执。'
            : '到计划时间后，系统将生成已审交接包。'}</p>
      </div>}
      {task.selectedMode === 'browser_auto' && ['submitted', 'under_review'].includes(task.status) && <div className="task-section form-stack">
        <h3><RefreshCw size={17} aria-hidden="true" />平台状态核对</h3>
        <p className="muted small">投稿已提交，系统会在本机浏览器空闲时自动核对审核结果。查询异常不会重新投稿；也可在平台确认后凭链接或截图人工核对。</p>
        <dl className="task-meta">
          <div><dt>最近核对</dt><dd>{task.receiptCheckedAt ? formatTime(task.receiptCheckedAt) : '尚未核对'}</dd></div>
          <div><dt>下次核对</dt><dd>{task.receiptNextCheckAt ? formatTime(task.receiptNextCheckAt)
            : !task.result?.remoteId ? '缺少作品号，请人工核对' : task.receiptCheckedAt ? '自动核对已停止，可手动请求核对' : '等待首次核对'}</dd></div>
        </dl>
        {task.receiptCheckError && <p className="feedback" role="status">{task.receiptCheckError}</p>}
        {recordable && !trial && task.result?.remoteId && <button type="button" className="button compact" disabled={receiptAction.busy}
          onClick={() => void receiptAction.run(async () => {
            await post(path + '/receipt-check', {});
            detail.refresh();
          }, '已排入状态核对队列，浏览器空闲时执行。')}>
          {receiptAction.busy ? '正在请求…' : '立即核对平台状态'}
        </button>}
        <Feedback error={receiptAction.error} />
        {receiptAction.notice && <p className="muted small" role="status">{receiptAction.notice}</p>}
      </div>}
      {task.selectedMode === 'browser_auto' && task.status === 'handed_off' && <p className="feedback" role="status">
        自动投稿在提交前转为人工处理；请核对浏览器中的提示，完成验证后人工确认投稿并回填结果。
      </p>}
      <Feedback error={handoff.error} />
      {task.status === 'handed_off' && <Feedback error={browserAction.error} />}
      {task.status === 'handed_off' && browserAction.notice && <p className="feedback" role="status">{browserAction.notice}</p>}
      {blockedHandoff && <Feedback error="该 B 站账号尚未通过官方授权。请连接已授权账号后重新安排发布。" />}
      {handoff.data && task.status === 'handed_off' && !trial && <div className="actions">
        {handoff.data.profileUrl && <a className="button compact" href={handoff.data.profileUrl} target="_blank" rel="noreferrer">
          <ExternalLink size={15} aria-hidden="true" />核对{platformLabel[task.variant.platform]}账号主页
        </a>}
        {isLocalBrowserHandoff ? <>
          <button type="button" className="button primary compact" disabled={browserAction.busy}
            onClick={() => void browserAction.run(async () => {
              const result = await post<BrowserOpenResult>(path + '/browser', { switchAccount: true });
              setBrowserResult(result);
              browserStatus.refresh();
            })}>
            <ExternalLink size={15} aria-hidden="true" />
            {browserAction.busy
              ? '正在核验登录并预填…'
              : browserStatus.data?.activeForTask
                ? '重新打开投稿页并预填'
                : browserStatus.data?.opened
                  ? '切换账号并自动预填'
                  : '打开浏览器并自动预填'}
          </button>
          {browserStatus.data?.activeForTask && <button type="button" className="button compact" disabled={browserAction.busy}
            onClick={() => void browserAction.run(async () => {
              await post(path + '/browser/close', {});
              setBrowserResult(null);
              browserStatus.refresh();
            }, '已关闭本账号浏览器会话。')}>
            <X size={15} aria-hidden="true" />关闭浏览器
          </button>}
          {nextBrowserTaskId && onSelectTask && <button type="button" className="button compact" disabled={browserAction.busy}
            onClick={() => onSelectTask(nextBrowserTaskId)}>
            <ArrowRight size={15} aria-hidden="true" />切到下一条待发
          </button>}
        </> : <a className="button compact" href={task.variant.platform === 'xiaohongshu' ? 'https://creator.xiaohongshu.com/' : 'https://member.bilibili.com/'}
          target="_blank" rel="noreferrer"><ExternalLink size={15} aria-hidden="true" />打开平台创作中心</a>}
      </div>}
      {isLocalBrowserHandoff && (browserStatus.data?.activeForTask || browserResult) && (() => {
        const filled = browserStatus.data?.activeForTask ? browserStatus.data.filled : browserResult?.filled ?? [];
        const manualSteps = browserStatus.data?.activeForTask ? browserStatus.data.manualSteps : browserResult?.manualSteps ?? [];
        const capture = browserStatus.data?.capture;
        return <div className="task-section form-stack">
          <div className="section-line">
            <h3><Send size={17} aria-hidden="true" />本地浏览器辅助状态</h3>
            <span className={`badge ${capture ? 'green' : 'amber'}`}>{capture ? '已捕获作品链接' : '等待浏览器确认发布'}</span>
          </div>
          {filled.length > 0 && <p className="small"><strong>已自动预填：</strong>{filled.join('、')}</p>}
          {manualSteps.map((step, index) => <p key={index} className="muted small">· {step}</p>)}
          {capture && <p className="small" role="status"><strong>已捕获链接：</strong>{capture.detectedUrl}</p>}
        </div>;
      })()}
      {handoff.loading ? <Loading /> : handoff.data && <Package data={handoff.data} />}
      {recordable && !blockedHandoff && task.status === 'handed_off' && <RecordResult path={path} action={recordAction} trial={trial}
        suggestedUrl={browserStatus.data?.capture?.detectedUrl ?? null} saved={() => {
        detail.refresh();
        onRecorded(`「${task.variant.title}」的发布结果已保存。`);
      }} />}
      <TaskActions task={task} path={path} role={role} executable={recordable} changed={(notice) => {
        detail.refresh();
        onRecorded(notice);
      }} />
      {result && <div className="task-section">
        <div className="section-line"><h3><ClipboardCheck size={17} aria-hidden="true" />发布回执</h3><TaskBadge status={result.state} /></div>
        <p className="muted small">{actorName(result.recordedById)} · {formatTime(result.recordedAt)}</p>
        {result.note && <p className="content-text">{result.note}</p>}
        {result.remoteId && automated && <p className="muted small">作品 ID {result.remoteId}</p>}
        {result.platformPublishedAt && <p className="muted small">发表时间 {formatTime(result.platformPublishedAt)}</p>}
        <div className="actions">
          {resultUrl && !task.isSandbox && !trial && <a href={resultUrl} target="_blank" rel="noreferrer" className="button compact"><ExternalLink size={15} aria-hidden="true" />打开作品</a>}
          {recordable && result.evidenceAssetId && <a href={'/api' + path + '/evidence'} target="_blank" rel="noreferrer" className="button compact">
            <Images size={15} aria-hidden="true" />查看截图
          </a>}
        </div>
        {!recordable && result.evidenceAssetId && <p className="muted small">回执截图仅当前执行人、负责人和编辑可查看。</p>}
      </div>}
      {!!task.notificationDeliveries?.length && <div className="task-section">
        <h3><Send size={17} aria-hidden="true" />{trial ? '飞书提醒演练' : '飞书提醒'}</h3>
        <dl className="task-meta">
          {task.notificationDeliveries.map((delivery) => <div key={delivery.id}>
            <dt>{delivery.kind === 'assignment_changed' ? '任务分工提醒'
              : delivery.kind === 'handoff_ready' ? '交接提醒'
                : delivery.kind === 'publish_succeeded' ? '自动投稿结果提醒（已提交／已发布）'
                  : delivery.kind === 'publish_failed' ? '自动投稿失败提醒'
                    : delivery.kind === 'publish_unknown' ? '自动投稿待核实提醒'
                      : trial ? '2 分钟未回填提醒' : '4 小时未回填提醒'}</dt>
            <dd>{trial && delivery.status === 'sent' ? '已模拟投递' : deliveryLabels[delivery.status]} · {delivery.status === 'sent'
              ? formatTime(delivery.sentAt ?? delivery.scheduledAt)
              : delivery.status === 'pending'
                ? `预计 ${formatTime(delivery.scheduledAt)}`
                : delivery.status === 'skipped'
                  ? `原计划 ${formatTime(delivery.scheduledAt)}`
                  : formatTime(delivery.scheduledAt)}</dd>
            {delivery.lastError && <dd className="muted small">{delivery.lastError}</dd>}
          </div>)}
        </dl>
      </div>}
      {task.events.length > 0 && <div className="task-section">
        <h3><History size={17} aria-hidden="true" />操作记录</h3>
        <ol className="timeline">
          {task.events.map((event) => <li key={event.id}>
            <span className={`timeline-dot ${eventDotTone(event)}`} />
            <div className="timeline-content">
              <div className="timeline-header">
                <strong>{event.details?.assignmentAction ? ({ assign: '指派／改派任务', claim: '成员认领任务', accept: '接受任务', decline: '无法承接', request_transfer: '请求转交' }[event.details.assignmentAction])
                  : automated && event.kind === 'result' && event.toStatus ? taskLabel[event.toStatus]
                  : eventLabels[event.kind] ?? (event.toStatus ? taskLabel[event.toStatus] : '任务更新')}</strong>
                <time className="muted small">{formatTime(event.createdAt)}</time>
              </div>
              <div className="timeline-actor">{actorName(event.actorId)}</div>
              {event.details?.assignment?.managerOverride && <p className="muted small">负责人／编辑代办</p>}
              {event.reason && <p className="timeline-reason">{event.reason}</p>}
              {event.details?.verification && <p className="muted small">核对依据 · {event.details.verification}</p>}
              {event.details?.previousScheduledAt && event.details.scheduledAt && <p className="timeline-shift">
                {formatTime(event.details.previousScheduledAt)} → {formatTime(event.details.scheduledAt)}
              </p>}
              {event.details?.remoteId && <p className="muted small">作品 ID {event.details.remoteId}</p>}
              {recordable && event.details?.previous?.evidenceAssetId && <a className="text-button"
                href={'/api' + path + '/evidence?assetId=' + encodeURIComponent(event.details.previous.evidenceAssetId)}
                target="_blank" rel="noreferrer">查看原回执截图</a>}
            </div>
          </li>)}
        </ol>
      </div>}
    </div>
  </section>;
}

export function Tasks({ scope, role, currentUserId, initialId, onSelect, counts, refreshSummary, openManuscripts, trial }: {
  scope: string; role: Role; initialId: string; counts?: WorkbenchSummary['taskCounts']; trial?: boolean;
  refreshSummary: () => void; openManuscripts: () => void;
  currentUserId: string;
  onSelect: (id: string) => void;
}) {
  const [status, setStatus] = useState<'' | TaskStatus>(initialId ? '' : roleView[role].taskStatus ?? '');
  const [selected, setSelected] = useState(initialId);
  const [pages, setPages] = useState<string[]>([]);
  const [recordedTitle, setRecordedTitle] = useState('');
  const [keyword, setKeyword] = useState('');
  const [platformFilter, setPlatformFilter] = useState<string>('all');
  const [tableView, setTableView] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [assignmentFilter, setAssignmentFilter] = useState<'all' | 'mine' | 'unassigned'>('all');
  const cursor = pages.at(-1);
  const search = new URLSearchParams({ limit: '20' });
  if (status) search.set('status', status);
  if (cursor) search.set('cursor', cursor);
  if (assignmentFilter !== 'all') search.set('assignment', assignmentFilter);
  const list = useResource<{ items: Task[]; nextCursor: string | null }>(scope + '/tasks?' + search, 5_000);
  const members = useResource<WorkspaceMember[]>(scope + '/members');
  const people = new Map(members.data?.map(({ user }) => [user.id, user.name]));
  const items = list.data?.items ?? [];
  const listUnavailable = Boolean(list.error && !list.data);

  const total = counts ? Object.values(counts).reduce((sum, value) => sum + value, 0) : undefined;

  const filteredItems = useMemo(() => {
    return items.filter((task) => {
      if (platformFilter !== 'all' && task.variant.platform !== platformFilter) return false;
      if (keyword.trim()) {
        const query = keyword.trim().toLowerCase();
        const titleMatch = (task.variant.title || '').toLowerCase().includes(query);
        const accountMatch = (task.account.displayName || '').toLowerCase().includes(query);
        return titleMatch || accountMatch;
      }
      return true;
    });
  }, [items, keyword, platformFilter]);

  const pendingBrowserTasks = useMemo(() => {
    return filteredItems.filter((task) => (task.selectedMode === 'local_browser' || task.selectedMode === 'browser_auto')
      && task.status === 'handed_off' && canExecuteTask(task, currentUserId, role));
  }, [filteredItems, currentUserId, role]);

  const narrowing = Boolean(keyword.trim()) || platformFilter !== 'all' || assignmentFilter !== 'all';
  const active = selected || filteredItems[0]?.id || '';
  useEffect(() => {
    if (!active) return;
    if (!selected) setSelected(active);
    if (active !== initialId) onSelect(active);
  }, [active, selected, initialId, onSelect]);
  const nextBrowserTaskId = useMemo(() => {
    if (!pendingBrowserTasks.length) return undefined;
    const index = pendingBrowserTasks.findIndex((task) => task.id === active);
    if (index === -1) return pendingBrowserTasks[0]?.id;
    return pendingBrowserTasks.length > 1 ? pendingBrowserTasks[(index + 1) % pendingBrowserTasks.length]?.id : undefined;
  }, [pendingBrowserTasks, active]);
  function changePage(next: string[]) { setPages(next); setSelected(''); setRecordedTitle(''); }
  function chooseTask(id: string) { setSelected(id); setRecordedTitle(''); }
  const empty = <Empty icon={CalendarDays} title={narrowing ? '本页未找到符合条件的任务' : status ? '暂无该状态的任务' : '暂无发布任务'}>
    {narrowing ? <button type="button" className="button" onClick={() => { setKeyword(''); setPlatformFilter('all'); setAssignmentFilter('all'); changePage([]); }}>清除筛选，查看全部任务</button>
      : status ? <button type="button" className="button" onClick={() => { setStatus(''); changePage([]); }}>查看全部任务</button>
        : !cursor && canEdit(role) && <button type="button" className="button primary" onClick={openManuscripts}>前往原稿与审核</button>}
  </Empty>;

  return <>
    <PageHeader title="发布任务" description={role === 'operator' ? roleView.operator.description
      : canRecord(role) ? '查看交接进度、取得已审文案并记录发布结果。' : '查阅发布进度和回执。'}>
      <button type="button" className="button" onClick={() => {
        list.refresh();
        refreshSummary();
        setRefreshing(true);
        window.setTimeout(() => setRefreshing(false), 460);
        pushToast(listUnavailable ? '正在重试加载任务列表…' : '任务列表已刷新', 'info', 2200);
      }}><RefreshCw size={16} aria-hidden="true" className={refreshing ? 'is-spinning' : undefined} />
        {listUnavailable ? '重试加载' : '刷新任务'}</button>
    </PageHeader>
    <div className="filters" role="group" aria-label="按执行人筛选">
      {(['all', 'mine', 'unassigned'] as const).map((value) => <button type="button" key={value} aria-pressed={assignmentFilter === value}
        className={assignmentFilter === value ? 'active' : undefined} onClick={() => { setAssignmentFilter(value); setStatus(''); changePage([]); }}>
        {{ all: '全部任务', mine: '我的任务', unassigned: '未分配' }[value]}
      </button>)}
    </div>
    <div className="kpi-strip scroll-fade-x" role="group" aria-label="按任务状态筛选">
      {primaryFilters.map((filter) => {
        const count = assignmentFilter !== 'all' ? undefined : filter.value ? counts && (counts[filter.value] ?? 0) : total;
        const selectedTab = status === filter.value;
        return (
          <button
            type="button"
            className={`kpi-pill tone-${filter.tone}${selectedTab ? ' active' : ''}`}
            key={filter.value}
            aria-pressed={selectedTab}
            disabled={listUnavailable}
            onClick={() => { setStatus(filter.value); changePage([]); }}
          >
            {count !== undefined && <strong className="kpi-count">{count.toLocaleString('zh-CN')}</strong>}
            <span className="kpi-meta">
              <span className="kpi-dot" aria-hidden="true" />
              <span className="kpi-label">{filter.label}</span>
            </span>
          </button>
        );
      })}
      <div className="kpi-more">
        <select
          className={`filter-select${secondaryFilters.some((f) => f.value === status) ? ' active' : ''}`}
          aria-label="更多状态筛选"
          value={secondaryFilters.some((f) => f.value === status) ? status : ''}
          onChange={(e) => {
            const val = e.target.value as TaskStatus | '';
            if (val) {
              setStatus(val);
              changePage([]);
            }
          }}
        >
          <option value="" disabled>更多状态…</option>
          {secondaryFilters.map((f) => (
            <option key={f.value} value={f.value}>
              {f.label}{assignmentFilter === 'all' && counts ? `（${counts[f.value] ?? 0}）` : ''}
            </option>
          ))}
        </select>
      </div>
    </div>
    <Feedback error={list.error} notice={recordedTitle || undefined} />
    {members.error && <><Feedback error={members.error} /><button type="button" className="text-button" onClick={members.refresh}>重试加载成员</button></>}
    {!listUnavailable && !trial && canRecord(role) && pendingBrowserTasks.length > 0 && <div className="feedback" role="status">
      <span>本地浏览器待发送队列：本页有 {pendingBrowserTasks.length} 条任务可自动预填投稿内容并逐个切换处理。</span>
      {nextBrowserTaskId && active !== nextBrowserTaskId && <button type="button" className="button compact"
        onClick={() => chooseTask(nextBrowserTaskId)}>跳到下一条待发</button>}
    </div>}
    {!listUnavailable && <div className={tableView ? 'task-table-layout' : 'split-panel'}>
      <section className="card item-list">
        <div className="card-heading">
          <div className="card-heading-title">
            <span className="card-heading-icon"><CalendarDays size={16} aria-hidden="true" /></span>
            <div>
              <h2>任务明细</h2>
              <p className="card-heading-sub">按排期顺序查看各平台交接与回执状态</p>
            </div>
          </div>
          <div className="actions">
            <span className="count" aria-label={`本页 ${filteredItems.length} 条`}>{filteredItems.length}</span>
            <button type="button" className="button compact" aria-pressed={tableView} onClick={() => setTableView(!tableView)}>
              {tableView ? <List size={15} aria-hidden="true" /> : <Table2 size={15} aria-hidden="true" />}
              {tableView ? '列表视图' : '表格视图'}
            </button>
          </div>
        </div>
        <div className="list-toolbar">
          <label className="toolbar-field toolbar-search">
            <span className="toolbar-label">搜索</span>
            <span className="search-box">
              <Search size={14} className="search-icon" aria-hidden="true" />
              <input
                type="text"
                placeholder="任务标题或发布账号…"
                value={keyword}
                onChange={(e) => { setKeyword(e.target.value); setSelected(''); }}
                aria-label="搜索任务或账号"
              />
              {keyword && (
                <button
                  type="button"
                  className="clear-btn"
                  onClick={() => { setKeyword(''); setSelected(''); }}
                  aria-label="清除搜索"
                >
                  <X size={13} aria-hidden="true" />
                </button>
              )}
            </span>
          </label>
          <label className="toolbar-field toolbar-platform">
            <span className="toolbar-label">平台范围</span>
            <select
              className="platform-select"
              value={platformFilter}
              onChange={(e) => { setPlatformFilter(e.target.value); setSelected(''); }}
              aria-label="按发布平台筛选"
            >
              <option value="all">全部平台</option>
              {platforms.map((platform) => <option key={platform} value={platform}>{platform === 'bilibili' ? 'B 站' : platformLabel[platform]}</option>)}
            </select>
          </label>
        </div>
        {list.loading ? <Loading /> : !filteredItems.length ? empty : tableView ? <div className="table-well"><div className="table-scroll scroll-fade-x" tabIndex={0}
          role="region" aria-label="可横向滚动的任务明细">
          <table className="task-table" aria-label="发布任务明细">
            <thead><tr>{['任务', '平台', '执行通道', '账号', '执行人', '计划时间', '状态', '异常'].map((label) => <th scope="col" key={label}>{label}</th>)}</tr></thead>
            <tbody>{filteredItems.map((task) => {
              const title = task.variant.title?.trim() || '未命名任务';
              const meta = channelInfo(task);
              return <tr key={task.id} className={active === task.id ? 'selected' : ''}>
              <th scope="row"><button type="button" className="task-table-title" title={title} aria-pressed={active === task.id}
                onClick={() => chooseTask(task.id)}>{title}</button></th>
              <td>{publishPlatformLabel(task.variant.platform, Boolean(task.variant.videoAssetId))}</td>
              <td><span className={`badge ${meta.tone}`}>{meta.label}</span></td>
              <td>{cleanAccountName(task.account.displayName)}</td>
              <td>{assignmentSummary(task)}</td>
              <td>{formatTime(task.scheduledAt)}</td>
              <td><TaskBadge status={task.status} label={task.browserWaiting ? '等待浏览器' : undefined} /></td>
              <td className="task-table-error">{task.lastError || '—'}</td>
            </tr>;
            })}</tbody>
          </table>
        </div></div> : <div className="list-well scroll-shadow-y">{filteredItems.map((task) => {
          const title = task.variant.title?.trim() || '未命名任务';
          const meta = channelInfo(task);
          return <button key={task.id} type="button" className={`list-item ${active === task.id ? 'selected' : ''}`}
          aria-pressed={active === task.id} onClick={() => chooseTask(task.id)}>
          <span className="list-icon"><CalendarDays size={17} aria-hidden="true" /></span>
          <span className="list-copy"><strong title={title}>{title}</strong><small>{formatPlatformAccount(publishPlatformLabel(task.variant.platform, Boolean(task.variant.videoAssetId)), task.account.displayName)} · {meta.label} · {formatTime(task.scheduledAt)}</small><small>{assignmentSummary(task)}</small></span>
          <TaskBadge status={task.status} label={task.browserWaiting ? '等待浏览器' : undefined} /><ChevronRight className="row-chevron" size={14} aria-hidden="true" />
        </button>;
        })}</div>}
        {(cursor || list.data?.nextCursor) && <div className="pagination">
          <button className="icon-button" aria-label="上一页" disabled={!cursor} onClick={() => changePage(pages.slice(0, -1))}><ArrowLeft size={17} aria-hidden="true" /></button>
          <small>第 {pages.length + 1} 页</small>
          <button className="icon-button" aria-label="下一页" disabled={!list.data?.nextCursor}
            onClick={() => { if (list.data?.nextCursor) changePage([...pages, list.data.nextCursor]); }}><ArrowRight size={17} aria-hidden="true" /></button>
        </div>}
      </section>
      {active ? <TaskDetails key={active} id={active} scope={scope} role={role} userId={currentUserId} members={members.data ?? []} people={people} trial={trial}
        onAssignmentChanged={(claimedId) => {
          if (claimedId && assignmentFilter === 'unassigned') { setAssignmentFilter('mine'); setSelected(claimedId); }
          list.refresh(); refreshSummary();
        }}
        nextBrowserTaskId={nextBrowserTaskId} onSelectTask={chooseTask} onRecorded={(title) => {
        setRecordedTitle(title);
        pushToast(title, 'success');
        list.refresh();
        refreshSummary();
      }} />
        : <section className="card detail-pane empty-detail">{list.loading ? <Loading />
          : <Empty icon={CalendarDays} title="在这里查看发布进度" description="为已审核的平台版本排期后，可以在这里查看交接与回执。" />}</section>}
    </div>}
  </>;
}
