import { useId, useState } from 'react';
import { canEdit, canRecord, formatTime, post, useAction, type Role, type Task, type WorkspaceMember } from './api';
import { Feedback } from './ui';

export function canExecuteTask(task: Task, userId: string, role: Role) {
  return canRecord(role) && (canEdit(role) || task.assigneeId === userId);
}

export function assignmentSummary(task: Task) {
  const current = task.assignee?.name;
  if (task.proposedAssignee) return `${current ? `执行人：${current} · ` : ''}待 ${task.proposedAssignee.name} 接单`;
  if (task.assignmentStatus === 'transfer_requested') return `执行人：${current ?? '原执行人'} · 待改派，原执行人继续负责`;
  return current ? `执行人：${current}` : '执行人：未分配';
}

export function TaskAssignment({ task, path, userId, role, members, changed }: {
  task: Task; path: string; userId: string; role: Role; members: WorkspaceMember[]; changed: (action?: string) => void;
}) {
  const action = useAction();
  const id = useId();
  const [target, setTarget] = useState(task.proposedAssigneeId ?? '');
  const [reason, setReason] = useState('');
  const [response, setResponse] = useState<'decline' | 'request_transfer'>();
  const frozen = ['published', 'canceled', 'dispatching'].includes(task.status);
  const candidate = task.proposedAssigneeId === userId;
  const candidates = members.filter((member) => canRecord(member.role));
  async function update(input: Record<string, unknown>) {
    await action.run(async () => {
      try { await post(path + '/assignment', { ...input, version: task.assignmentVersion ?? 0 }); }
      catch (error) { changed(); throw error; }
      setReason(''); setResponse(undefined); changed(input.action as string);
    }, '任务分工已更新。');
  }
  return <section className="task-section form-stack" aria-label="任务分工">
    <h3>任务分工</h3>
    <p>{assignmentSummary(task)}</p>
    {task.selectedMode === 'official_api' && <p className="muted small">官方 API 仍按排期自动执行；执行人负责跟进结果和处理异常。</p>}
    {task.proposedAssignee && task.assignee && <p className="muted small">新执行人接单前，原执行人继续负责。</p>}
    {task.assignmentNote && <p className="muted small">最近分工说明：{task.assignmentNote}</p>}
    {task.assignedBy && <p className="muted small">指派人：{task.assignedBy.name}{task.assignedAt ? ` · ${formatTime(task.assignedAt)}` : ''}</p>}
    {task.acceptedAt && <p className="muted small">接单时间：{formatTime(task.acceptedAt)}</p>}
    {task.status === 'unknown' && <p className="muted small">结果待核实；转交只改变核查责任，不会重新提交稿件。</p>}
    <Feedback error={action.error} />
    {!frozen && canRecord(role) && <>
      <div className="actions">
        {!task.assigneeId && !task.proposedAssigneeId && <button type="button" className="button compact primary" disabled={action.busy}
          onClick={() => void update({ action: 'claim' })}>认领任务</button>}
        {candidate && <>
          <button type="button" className="button compact primary" disabled={action.busy} onClick={() => void update({ action: 'accept' })}>接单</button>
          <button type="button" className="button compact" disabled={action.busy} aria-expanded={response === 'decline'}
            onClick={() => setResponse(response === 'decline' ? undefined : 'decline')}>无法承接</button>
        </>}
        {task.assigneeId === userId && task.assignmentStatus === 'accepted' && <button type="button" className="button compact" disabled={action.busy}
          aria-expanded={response === 'request_transfer'} onClick={() => setResponse(response === 'request_transfer' ? undefined : 'request_transfer')}>请求转交</button>}
      </div>
      {response && <form className="form-stack" onSubmit={(event) => { event.preventDefault(); void update({ action: response, reason }); }}>
        <label htmlFor={id + '-response'}>{response === 'decline' ? '无法承接原因' : '转交原因'}</label>
        <textarea id={id + '-response'} value={reason} required maxLength={1000} rows={2} disabled={action.busy}
          placeholder="例如：缺少账号登录环境、排期冲突或需要其他成员协助" onChange={(event) => setReason(event.target.value)} />
        <button className="button compact" disabled={action.busy}>提交原因</button>
      </form>}
      {canEdit(role) && candidates.length > 0 && <form className="form-stack" onSubmit={(event) => { event.preventDefault();
        void update({ action: 'assign', assigneeId: target || null, reason }); }}>
        <label htmlFor={id + '-target'}>{task.assigneeId || task.proposedAssigneeId ? '改派给' : '指定执行人'}</label>
        <select id={id + '-target'} value={target} disabled={action.busy} onChange={(event) => setTarget(event.target.value)}>
          <option value="" disabled={Boolean(task.assigneeId)}>{task.assigneeId ? '请选择下一位执行人' : '未分配，由团队认领'}</option>
          {candidates.filter((member) => member.user.id !== task.assigneeId).map((member) => <option key={member.user.id} value={member.user.id}>
            {member.user.name}（{member.user.email}）
          </option>)}
        </select>
        <label htmlFor={id + '-reason'}>分工说明</label>
        <input id={id + '-reason'} value={reason} required maxLength={1000} disabled={action.busy} onChange={(event) => setReason(event.target.value)} />
        <button className="button compact" disabled={action.busy || Boolean(task.assigneeId && !target)}>保存指派</button>
      </form>}
      <p className="muted small">本地浏览器在运行 API 的电脑上打开；接单不会复制账号登录凭据到执行人的电脑。</p>
    </>}
  </section>;
}
