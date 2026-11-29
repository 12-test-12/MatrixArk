import { useId, useState, type FormEvent } from 'react';
import { api, post, useAction, type Platform } from './api';
import { accountPlatforms } from './account-shared';
import { Feedback } from './ui';

export function AppCredentials({ path, platform, configured, onSaved }: {
  path: string; platform: Platform; configured: boolean; onSaved: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const action = useAction();
  const { name, guide } = accountPlatforms[platform];
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    void action.run(async () => {
      await api(path, { method: 'PATCH', body: { appId: fields.get('appId'), appSecret: fields.get('appSecret') } });
      form.reset();
      setEditing(false);
      onSaved();
    }, name + '应用凭据已保存。');
  }
  return <>
    <div className="actions">
      <button type="button" className="button compact" aria-expanded={editing} aria-controls={platform + '-credentials'}
        onClick={() => { setEditing(!editing); action.reset(); }} disabled={action.busy}>
        {editing ? '收起凭据设置' : configured ? '更新开放平台凭据' : '配置开放平台凭据'}
      </button>
    </div>
    <Feedback notice={action.notice} />
    <div id={platform + '-credentials'} hidden={!editing}>
      {editing && <form className="form-stack account-form" onSubmit={save}>
        <p className="muted small">{platform === 'xiaohongshu' ? '在开放平台创建应用，申请 Web 扫码授权和用户基本信息权限。'
          : '在开放平台创建应用，申请用户信息、专栏投稿及专栏数据权限。'}
          {' '}<a href={guide} target="_blank" rel="noreferrer">打开{name}开放平台</a></p>
        {configured && <p className="muted small">更新时请填写原应用 ID 和新密钥。</p>}
        <label>应用 ID<input name="appId" required maxLength={256} autoComplete="off" spellCheck={false} disabled={action.busy} /></label>
        <label>应用密钥<input name="appSecret" type="password" required maxLength={512} autoComplete="new-password" disabled={action.busy} /></label>
        <Feedback error={action.error} />
        <button className="button primary" disabled={action.busy}>{action.busy ? '正在保存…' : '保存应用凭据'}</button>
      </form>}
    </div>
  </>;
}

export function BilibiliConnection({ path, hasAccounts, onConnected, accountId }: {
  path: string; hasAccounts: boolean; onConnected: () => void; accountId?: string;
}) {
  const grantId = useId();
  const [editing, setEditing] = useState(false);
  const action = useAction();
  const oauth = useAction();
  function connect() {
    void oauth.run(async () => {
      const { authorizationUrl } = await post<{ authorizationUrl: string }>(path + '/authorize', accountId ? { accountId } : {});
      window.location.assign(authorizationUrl);
    });
  }
  function bind(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    void action.run(async () => {
      const expiresAt = new Date(String(fields.get('expiresAt')));
      if (!Number.isFinite(expiresAt.getTime()) || expiresAt <= new Date()) throw new Error('请选择尚未到期的授权截止时间。');
      await post(path + '/bind', { accessToken: fields.get('accessToken'), expiresAt: expiresAt.toISOString(), ...(accountId && { accountId }) });
      form.reset();
      setEditing(false);
      onConnected();
    }, 'B 站账号已核验，可排期自动投稿专栏。');
  }
  return <>
    <div className="actions">
      <button type="button" className="button compact primary" onClick={connect} disabled={oauth.busy || action.busy}>
        {oauth.busy ? '正在打开授权页…' : hasAccounts ? '开放平台 OAuth 授权' : '连接 B 站官方专栏'}
      </button>
      <button type="button" className="button compact" aria-expanded={editing} aria-controls={grantId}
        onClick={() => { setEditing(!editing); action.reset(); }} disabled={action.busy || oauth.busy}>
        {editing ? '收起令牌绑定' : '使用已有 OAuth 令牌'}
      </button>
    </div>
    <Feedback error={oauth.error} />
    <Feedback notice={action.notice} />
    <div id={grantId} hidden={!editing}>
      {editing && <form className="form-stack account-form" onSubmit={bind}>
        <p className="muted small">使用同一个开放平台应用，填写目标账号授权返回的访问令牌和有效期。</p>
        <label>账号访问令牌<input name="accessToken" required type="password" maxLength={4096}
          autoComplete="new-password" disabled={action.busy} /></label>
        <label>授权截止时间 <small>按当前设备时区填写</small>
          <input name="expiresAt" required type="datetime-local" disabled={action.busy} /></label>
        <Feedback error={action.error} />
        <button className="button primary" disabled={action.busy}>{action.busy ? '正在核验…' : '核验并绑定账号'}</button>
      </form>}
    </div>
  </>;
}
