import assert from 'node:assert/strict';

export const workspaceId = 'workspace-browser-fixture';
export const scope = `/api/workspaces/${workspaceId}`;
const user = { id: 'owner-fixture', name: '回归负责人', email: 'owner@example.test' };
const operator = { id: 'operator-fixture', name: '回归运营', email: 'operator@example.test' };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJ1sAAAAASUVORK5CYII=', 'base64');

// API 的分页对象和成员数组保持与真实接口一致；未知请求必须使测试失败。
export async function mockWorkspace(context, { role = 'owner', loggedIn = false, seeded = false, assigned = true,
  aiStatus = { provider: null, model: null }, aiStatusError = false } = {}) {
  const calls = [];
  const unexpected = [];
  const currentUser = role === 'operator' ? operator : user;
  const session = { user: currentUser, workspaces: [{ id: workspaceId, name: '浏览器回归工作室', role, trial: false }] };
  let authenticated = loggedIn;
  let listFailure = false;
  let manuscript;
  let task;
  const account = { id: 'account-fixture', platform: 'xiaohongshu', channelKind: 'manual', accessMethod: 'qr_login',
    displayName: '回归测试账号', identityVerified: true, identityCheckedAt: new Date().toISOString(),
    availableForHandoff: true, availableForOfficial: false };
  const members = [
    { id: 'member-owner', role: 'owner', user },
    { id: 'member-operator', role: 'operator', user: operator },
  ];
  function createManuscript(body) {
    manuscript = { id: 'manuscript-fixture', ...body, archivedAt: null, assets: [], variants: [] };
  }
  function generate() {
    manuscript.variants = [{ id: 'variant-fixture', platform: 'xiaohongshu', status: 'draft', version: 1,
      title: manuscript.title, body: manuscript.body, tags: manuscript.tags, assets: manuscript.assets.map(asset => ({ assetId: asset.id, position: 0, isCover: true })),
      snapshotVersion: 1, approval: null, rejections: [] }];
  }
  function approve() {
    Object.assign(manuscript.variants[0], { status: 'approved', approval: { approvedAt: new Date().toISOString(), snapshotHash: 'a'.repeat(64), source: 'human' } });
  }
  function createTask(body) {
    const now = new Date().toISOString();
    task = { id: 'task-fixture', status: 'scheduled', scheduledAt: body.scheduledAt, handedOffAt: null, claimedAt: null, lastError: null,
      executionChannel: null, selectedMode: 'manual_handoff', isSandbox: false,
      account, variant: { id: 'variant-fixture', title: manuscript.title, platform: 'xiaohongshu', version: 1 },
      assigneeId: operator.id, assignee: { id: operator.id, name: operator.name }, assignmentStatus: 'accepted', assignmentVersion: 1,
      proposedAssigneeId: null, proposedAssignee: null, result: null, notificationDeliveries: [],
      events: [{ id: 'event-created', kind: 'created', toStatus: 'scheduled', actorId: user.id, createdAt: now }] };
  }
  function handoff() {
    Object.assign(task, { status: 'handed_off', executionChannel: 'manual', handedOffAt: new Date().toISOString() });
  }
  if (seeded) {
    createManuscript({ title: '已审核的回归稿件', body: '用于权限和恢复场景的测试正文。', tags: ['回归'] });
    manuscript.assets.push({ id: 'asset-fixture', filename: 'cover.png' });
    generate(); approve(); createTask({ scheduledAt: new Date().toISOString() }); handoff();
    if (!assigned) Object.assign(task, { assigneeId: user.id, assignee: { id: user.id, name: user.name } });
  }

  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== new URL(process.env.MATRIXARK_E2E_BASE_URL).origin) {
      unexpected.push(`外部请求：${url.origin}${url.pathname}`);
      await route.abort('blockedbyclient');
      return;
    }
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const method = request.method();
    const path = url.pathname;
    const body = request.headers()['content-type']?.includes('application/json') ? request.postDataJSON() : undefined;
    calls.push({ method, path, body });
    const respond = (data, status = 200) => route.fulfill({ status, json: structuredClone(data) });
    if (path === '/api/auth/options' && method === 'GET') return respond({ registrationEnabled: true });
    if (path === '/api/auth/me' && method === 'GET') return respond(authenticated ? session : { message: '请先登录' }, authenticated ? 200 : 401);
    if (path === '/api/auth/login' && method === 'POST') { authenticated = true; return respond(session); }
    if (!authenticated) return respond({ message: '请先登录' }, 401);
    if (path === scope + '/workbench-summary') return respond({ taskCounts: task ? { [task.status]: 1 } : {}, pendingReview: 0, riskAccounts: 0 });
    if (path === scope + '/accounts') return respond([account]);
    if (path === scope + '/accounts/groups') return respond([]);
    if (path === scope + '/members') return respond(members);
    if (path === scope + '/topics/works') return respond({ items: [], total: 0 });
    if (path === scope + '/topics/ai' && method === 'GET') return aiStatusError
      ? respond({ message: '回归模拟：配置读取失败' }, 503) : respond(aiStatus);
    if (path === scope + '/topics/ai/prompts' && method === 'GET') return respond([]);
    if (path === scope + '/topics/sources' && method === 'GET') return respond([]);
    if (path === scope + '/topics/changes' && method === 'GET') return respond([]);
    if (path === scope + '/manuscripts' && method === 'POST') { createManuscript(body); return respond(manuscript, 201); }
    if (path === scope + '/manuscripts' && method === 'GET') return respond({ items: manuscript ? [{ ...manuscript, assetCount: manuscript.assets.length, updatedAt: new Date().toISOString() }] : [], nextCursor: null });
    if (path === scope + '/manuscripts/manuscript-fixture') return respond(manuscript);
    if (path === scope + '/manuscripts/manuscript-fixture/assets' && method === 'POST') {
      manuscript.assets.push({ id: 'asset-fixture', filename: 'cover.png' }); return respond({ id: 'asset-fixture' }, 201);
    }
    if (path === scope + '/manuscripts/manuscript-fixture/assets/asset-fixture' && method === 'DELETE') {
      manuscript.assets = manuscript.assets.filter(asset => asset.id !== 'asset-fixture');
      return respond({ ok: true });
    }
    if (path.startsWith(scope + '/assets/')) return route.fulfill({ contentType: 'image/png', body: png });
    if (path === scope + '/manuscripts/manuscript-fixture/generate' && method === 'POST') { generate(); return respond(manuscript.variants); }
    if (path === scope + '/variants/variant-fixture/check') return respond({ issues: [] });
    if (path === scope + '/variants/variant-fixture/confirm' && method === 'POST') { approve(); return respond(manuscript.variants[0]); }
    if (path === scope + '/tasks/publish-options') return respond({ items: [{ accountId: account.id, variantId: 'variant-fixture', recommended: 'manual_handoff',
      modes: [{ mode: 'manual_handoff', available: true, reason: null }] }] });
    if (path === scope + '/tasks' && method === 'POST') {
      assert.equal(manuscript.variants[0].status, 'approved');
      assert.deepEqual(body.variantIds, ['variant-fixture']);
      assert.deepEqual(body.accountIds, [account.id]);
      assert.deepEqual(body.accountModes, { [account.id]: 'manual_handoff' });
      createTask(body); return respond({ items: [{ id: task.id, disposition: 'created' }] }, 201);
    }
    if (path === scope + '/tasks' && method === 'GET') {
      if (listFailure) return respond({ message: '回归模拟：任务服务暂时不可用' }, 503);
      const status = url.searchParams.get('status');
      return respond({ items: task && (!status || task.status === status) ? [task] : [], nextCursor: null });
    }
    if (path === scope + '/tasks/task-fixture' && method === 'GET') return respond(task);
    if (path === scope + '/tasks/task-fixture/handoff' && method === 'GET') return respond({ ...manuscript.variants[0], assets: [], profileUrl: null });
    if (path === scope + '/tasks/task-fixture/result' && method === 'POST') {
      assert.equal(task.status, 'handed_off');
      assert.equal(body.state, 'published');
      task.status = 'published';
      task.result = { ...body, recordedAt: new Date().toISOString(), recordedById: currentUser.id, remoteId: null, evidenceAssetId: null };
      task.events.push({ id: 'event-result', kind: 'result', toStatus: 'published', actorId: currentUser.id, createdAt: new Date().toISOString() });
      return respond(task);
    }
    unexpected.push(`${method} ${path}`);
    return respond({ message: `未定义的回归接口：${method} ${path}` }, 404);
  });
  return { calls, unexpected, png, handoff, task: () => task, manuscript: () => manuscript, failTaskList: value => { listFailure = value; } };
}
