import { useId, useState, type FormEvent } from 'react';
import { Bot, RefreshCw } from 'lucide-react';
import { api, cleanAccountName, formatTime, post, useAction, useResource, type Account } from './api';
import {
  automationAccountAvailable, automationModes, automationPlanInput, automationRunStatus, automationStageLabel, automationStepStatusLabel,
  type AutomationPlan, type AutomationRun, type TopicSource,
} from './automation-data';
import { askConfirm } from './confirm-dialog';
import { providers, type TopicAiStatus } from './topic-ai';
import { Empty, Feedback, Loading, PageHeader } from './ui';

export function Automation({ scope, onNavigate }: {
  scope: string; onNavigate: (section: 'tasks' | 'manuscripts' | 'topics' | 'accounts', id?: string) => void;
}) {
  const path = scope + '/automation';
  const plans = useResource<AutomationPlan[]>(path + '/plans', 15_000);
  const sources = useResource<TopicSource[]>(scope + '/topics/sources');
  const accounts = useResource<Account[]>(scope + '/accounts');
  const ai = useResource<TopicAiStatus>(scope + '/topics/ai');
  const [planId, setPlanId] = useState('');
  const runs = useResource<AutomationRun[]>(path + '/runs' + (planId ? '?planId=' + encodeURIComponent(planId) : ''), 10_000);
  const action = useAction();
  const formId = useId();
  const eligibleAccounts = (accounts.data ?? []).filter(automationAccountAvailable);
  const enabledSources = (sources.data ?? []).filter((source) => source.enabled);
  const modelConfigured = Boolean(ai.data?.provider && ai.data.model);
  const formUnavailable = action.busy || !plans.data || !enabledSources.length || !eligibleAccounts.length;

  function refresh() {
    plans.refresh(); sources.refresh(); accounts.refresh(); ai.refresh(); runs.refresh();
  }
  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    void action.run(async () => {
      const input = automationPlanInput(fields, sources.data ?? [], accounts.data ?? []);
      await post(path + '/plans', input);
      form.reset();
      plans.refresh();
    }, '计划已创建，当前处于暂停状态。确认配置后可单独启用。');
  }
  function toggle(plan: AutomationPlan) {
    void action.run(async () => {
      if (!plan.enabled) {
        const confirmed = await askConfirm({
          title: '启用自动内容计划？', badge: '可能产生模型调用', target: plan.name,
          description: '启用后，Worker 会读取该采集来源的内容，并使用工作室已配置的模型生成稿件。云端模型可能产生费用。',
          impacts: [
            `每日最多 ${plan.dailyLimit} 次模型调用（UTC 日界）；需要重新调用模型的失败尝试和重试占额度，每 ${plan.intervalMinutes} 分钟检查一次。`,
            '自动生成 → 模板封面 → 策略审批 → 创建排期任务；策略审批不代表人工审核。',
            '最终平台发布由人工完成。本地浏览器预填需从现有发布任务入口手动打开。',
          ],
          confirmLabel: '确认启用计划',
        });
        if (!confirmed) return;
      }
      await api(path + '/plans/' + encodeURIComponent(plan.id), { method: 'PATCH', body: { enabled: !plan.enabled } });
      plans.refresh(); runs.refresh();
    });
  }

  return <>
    <PageHeader title="自动内容计划" description="从采集来源持续生成 B 站图文稿件，经策略审批后生成发布任务，最终由人工完成平台发布。">
      <button type="button" className="button" onClick={refresh} disabled={action.busy}>
        <RefreshCw size={15} aria-hidden="true" />刷新
      </button>
    </PageHeader>
    <Feedback error={action.error} notice={action.notice} />
    <div className="admin-split-grid">
      <section className="card form-card form-stack" aria-labelledby={formId + '-title'}>
        <h2 id={formId + '-title'}>新建计划</h2>
        <p className="muted small">新计划默认暂停。配置创建后不可修改；需要调整时，请暂停旧计划并新建计划。</p>
        {(sources.loading || accounts.loading) && <Loading />}
        <Feedback error={sources.error || accounts.error} />
        {sources.data && !enabledSources.length && <p className="muted small">暂无已启用的采集来源，请先到选题台添加或启用来源。</p>}
        {accounts.data && !eligibleAccounts.length && <p className="muted small">暂无已核验且可交接的 B 站人工账号，请先在发布账号页完成核验。</p>}
        <form className="form-stack" onSubmit={create} aria-busy={action.busy}>
          <fieldset className="auth-fields" disabled={formUnavailable}>
            <label>计划名称<input name="name" required maxLength={80} placeholder="例如 每日工具实测" /></label>
            <label>创作目标<textarea name="goal" required maxLength={600} rows={3}
              placeholder="描述目标受众、内容方向与需要核实的事实" /></label>
            <label>采集来源<select name="sourceId" required defaultValue="">
              <option value="" disabled>选择已启用的采集来源</option>
              {enabledSources.map((source) => <option key={source.id} value={source.id}>
                {source.provider} · {source.target}{source.keyword ? ` · ${source.keyword}` : ''}
              </option>)}
            </select></label>
            <div className="field-group" role="group" aria-labelledby={formId + '-accounts'} aria-describedby={formId + '-accounts-hint'}>
              <span id={formId + '-accounts'}>发布账号</span>
              <small className="muted" id={formId + '-accounts-hint'}>选择 1–10 个已核验且可交接的 B 站人工账号。</small>
              {eligibleAccounts.map((account) => <label className="checkbox-field" key={account.id}>
                <input type="checkbox" name="accountIds" value={account.id} />
                {account.alias || cleanAccountName(account.displayName)}
              </label>)}
            </div>
            <div className="form-row">
              <label>每日模型调用上限（UTC）<input name="dailyLimit" type="number" required min={1} max={10} step={1} defaultValue={1} /></label>
              <label>检查间隔（分钟）<input name="intervalMinutes" type="number" required min={30} max={1440} step={1} defaultValue={60} /></label>
            </div>
            <p className="muted small">UTC 00:00（北京时间 08:00）重置每日额度；需要重新调用模型的失败尝试和重试占额度，不保证产出篇数。复用已保存的生成结果不重复调用模型。</p>
            <label>禁用词 <small>选填，每行一个，最多 30 个，每个最多 40 字。</small>
              <textarea name="blockedWords" rows={3} placeholder={'绝对保证\n全网第一'} />
            </label>
            <label>交接方式<select name="mode" defaultValue="manual_handoff">
              {Object.entries(automationModes).map(([mode, label]) => <option key={mode} value={mode}>{label}</option>)}
            </select></label>
            <p className="muted small">本地浏览器辅助仅准备任务；预填操作仍需从发布任务页打开对应账号浏览器，最终发布与结果回填由人工完成。</p>
            <div className="actions"><button className="button primary">{action.busy ? '正在处理…' : '创建暂停计划'}</button></div>
          </fieldset>
        </form>
      </section>
      <div className="admin-side-stack">
        <section className="card form-card form-stack" aria-labelledby={formId + '-model'}>
          <div className="section-line">
            <h2 id={formId + '-model'}>模型配置状态</h2>
            <span className={`badge ${modelConfigured ? 'green' : 'gray'}`}>{modelConfigured ? '已配置' : ai.loading ? '读取中' : ai.error ? '状态未知' : '未配置'}</span>
          </div>
          {ai.loading && <Loading />}
          <Feedback error={ai.error} />
          {modelConfigured && <p className="muted small">{providers[ai.data!.provider!] ?? ai.data!.provider} · {ai.data!.model}</p>}
          <p className="muted small">这里只显示已保存的模型配置状态，不执行连接测试或模型调用。启用前请在选题台确认模型可用；云端费用由模型服务商计费。</p>
          <div className="actions"><button type="button" className="button compact" onClick={() => onNavigate('topics')}>前往选题台配置</button>
            <button type="button" className="button compact" onClick={() => onNavigate('accounts')}>管理发布账号</button></div>
        </section>
        <section className="card form-card form-stack" aria-labelledby={formId + '-workflow'}>
          <h2 id={formId + '-workflow'}>第一阶段工作流</h2>
          <ol className="notification-steps">
            <li>从指定采集来源选择内容，按目标自动生成稿件。</li>
            <li>生成模板封面，进行禁用词等策略检查并记录策略审批。</li>
            <li>通过策略审批后创建排期发布任务，可在原稿页查看内容及审批来源。</li>
            <li>由人工取用交接包，或从任务入口打开本地浏览器预填；检查内容、完成平台发布并回填结果。</li>
          </ol>
          <p className="muted small">策略审批只代表预设规则通过，不等同人工审核或平台审核。第一阶段不会自动点击最终发布。</p>
          <div className="actions"><button type="button" className="button compact" onClick={() => onNavigate('tasks')}>查看发布任务</button>
            <button type="button" className="button compact" onClick={() => onNavigate('manuscripts')}>查看原稿与审批</button></div>
        </section>
      </div>
    </div>

    <section className="card form-card form-stack" aria-labelledby={formId + '-plans'}>
      <h2 id={formId + '-plans'}>内容计划</h2>
      <p className="muted small">暂停会停止后续自动处理，已生成的内容和发布任务会保留；已有任务可在发布任务页管理。</p>
      <Feedback error={plans.error} />
      {plans.loading && <Loading />}
      {plans.data?.length === 0 && <Empty icon={Bot} title="尚无内容计划" description="创建后先核对配置，再确认启用。" />}
      {plans.data?.map((plan) => <article className="field-group" key={plan.id}>
        <div className="section-line">
          <h3>{plan.name}</h3><span className={`badge ${plan.enabled ? 'green' : 'gray'}`}>{plan.enabled ? '已启用' : '已暂停'}</span>
        </div>
        <p className="content-text">{plan.goal}</p>
        <p className="muted small">来源：{sources.data?.find((source) => source.id === plan.sourceId)?.target ?? plan.sourceId}</p>
        <p className="muted small">账号：{plan.accountIds.map((id) => {
          const account = accounts.data?.find((item) => item.id === id);
          return account ? account.alias || cleanAccountName(account.displayName) : id;
        }).join('、')}</p>
        <p className="muted small">每日模型调用上限 {plan.dailyLimit} 次（UTC） · 每 {plan.intervalMinutes} 分钟检查 · {automationModes[plan.mode]}</p>
        {plan.blockedWords.length > 0 && <p className="muted small">禁用词：{plan.blockedWords.join('、')}</p>}
        <p className="muted small">创建于 {formatTime(plan.createdAt)}{plan.enabled && ` · 下次检查 ${formatTime(plan.nextRunAt)}`}</p>
        <div className="actions">
          <button type="button" className="button compact" disabled={action.busy || (!plan.enabled && !modelConfigured)}
            onClick={() => toggle(plan)} aria-label={`${plan.enabled ? '暂停' : '启用'}计划：${plan.name}`}>{plan.enabled ? '暂停计划' : '启用计划'}</button>
          <button type="button" className="button compact" onClick={() => setPlanId(plan.id)}>查看运行记录</button>
        </div>
        {!plan.enabled && !modelConfigured && <p className="muted small">读取并确认模型配置后才能启用计划。</p>}
      </article>)}
    </section>

    <section className="card form-card form-stack" aria-labelledby={formId + '-runs'}>
      <h2 id={formId + '-runs'}>最近运行</h2>
      <label>按计划筛选<select value={planId} onChange={(event) => setPlanId(event.target.value)}>
        <option value="">全部计划</option>
        {plans.data?.map((plan) => <option key={plan.id} value={plan.id}>{plan.name}</option>)}
      </select></label>
      <p className="muted small">显示最新 50 次运行。阻塞运行最多尝试 3 次；需要重新调用模型的失败尝试和重试占额度，复用已保存的生成结果不重复占用模型调用额度。</p>
      <Feedback error={runs.error} />
      {runs.loading && <Loading />}
      {runs.data?.length === 0 && <Empty icon={Bot} title="暂无运行记录" description="计划启用后，由 Worker 按检查间隔处理来源内容。" />}
      {runs.data?.map((run) => {
        const status = automationRunStatus[run.status];
        return <article className="field-group" key={run.id}>
          <div className="section-line"><h3>{run.plan.name}</h3><span className={`badge ${status.tone}`}>{status.label}</span></div>
          <p className="content-text">{run.work.description || '无作品描述'}</p>
          <p className="muted small">当前阶段：{automationStageLabel[run.stage] ?? '其他阶段'} · 已尝试 {run.attempts} 次 · 更新于 {formatTime(run.updatedAt)}</p>
          {run.lastError && <Feedback error={run.lastError} />}
          {run.steps.length > 0 && <details>
            <summary>查看处理步骤</summary>
            <ol className="notification-steps">{run.steps.map((step, index) => <li key={step.key + ':' + index}>
              {automationStageLabel[step.key] ?? '其他步骤'} · {automationStepStatusLabel[step.status] ?? '状态未知'}{step.completedAt && ` · ${formatTime(step.completedAt)}`}
            </li>)}</ol>
          </details>}
          <div className="actions">
            {run.manuscriptId && <button type="button" className="button compact" onClick={() => onNavigate('manuscripts', run.manuscriptId!)}>查看原稿</button>}
            {run.taskIds.length > 0 && <button type="button" className="button compact" onClick={() => onNavigate('tasks', run.taskIds[0])}>
              查看发布任务{run.taskIds.length > 1 ? `（共 ${run.taskIds.length} 项）` : ''}
            </button>}
            {run.status === 'blocked' && <button type="button" className="button compact" disabled={action.busy || run.attempts >= 3}
              onClick={() => void action.run(async () => {
                await post(path + '/runs/' + encodeURIComponent(run.id) + '/retry', {});
                runs.refresh(); plans.refresh();
              }, '已提交重试，请留意运行记录与调用额度。')}>{run.attempts >= 3 ? '已达尝试上限' : '重试'}</button>}
          </div>
        </article>;
      })}
    </section>
  </>;
}
