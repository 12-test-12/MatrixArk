import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
process.env.DATABASE_URL = 'postgresql://fixture@127.0.0.1/matrixark_assignment_test';
const { requireTaskExecutor, assignmentAudit } = await import('../dist/tasks/domain/task-assignment.js');
const { TaskQueryService } = await import('../dist/tasks/application/task-query.service.js');
const { NotificationsService } = await import('../dist/notifications/notifications.service.js');
const { taskAssignmentSchema } = await import('@matrixark/shared');
const { TaskMaterialAccessFilter } = await import('../dist/tasks/task-material-access.filter.js');
const { ForbiddenException } = await import('@nestjs/common');
const { TaskEvidenceService } = await import('../dist/tasks/application/task-evidence.service.js');

test('仅浏览器辅助任务可关闭自己的窗口，终态及待核实状态仍允许清理，执行权限不放宽', async () => {
  const task = { selectedMode: 'local_browser', status: 'handed_off', assigneeId: 'alice' };
  const calls = [];
  const service = new TaskEvidenceService({ publishTask: { findFirst: async () => task } }, {}, {
    closeTaskBrowser: async (...args) => { calls.push(args); return { closed: true }; },
  });
  for (const status of ['handed_off', 'unknown', 'failed', 'published', 'canceled']) {
    task.status = status;
    assert.equal((await service.closeBrowser('ws', 'task', 'alice', 'operator')).closed, true);
  }
  for (const mode of ['manual_handoff', 'official_api', 'sandbox', null]) {
    task.selectedMode = mode;
    await assert.rejects(() => service.closeBrowser('ws', 'task', 'alice', 'operator'), error => error.getStatus() === 409);
  }
  task.selectedMode = 'local_browser';
  await assert.rejects(() => service.closeBrowser('ws', 'task', 'bob', 'operator'), error => error.getStatus() === 403);
  await assert.rejects(() => service.closeBrowser('ws', 'task', 'alice', 'viewer'), error => error.getStatus() === 403);
  assert.deepEqual(calls, Array.from({ length: 5 }, () => ['ws', 'task']));
});

test('任务材料拒绝读取日志只记录路由及标识，不写请求内容或凭据', () => {
  const filter = new TaskMaterialAccessFilter();
  const logs = [];
  filter.logger = { warn: (entry) => logs.push(entry) };
  const userId = randomUUID(), workspaceId = randomUUID(), taskId = randomUUID();
  const request = { route: { path: '/workspaces/:workspaceId/tasks/:id/evidence' },
    user: { id: userId, email: 'private@example.test' }, params: { workspaceId, id: taskId },
    sessionToken: 'private-token', headers: { cookie: 'private-cookie' },
    query: { assetId: 'private-query' }, body: { screenshot: 'private-image' } };
  let status, response;
  const res = { status: (value) => { status = value; return res; }, json: (value) => { response = value; } };
  const error = new ForbiddenException('当前成员没有任务执行权限');
  const host = { switchToHttp: () => ({ getRequest: () => request, getResponse: () => res }) };
  filter.catch(error, host);
  assert.deepEqual(logs, [{ event: 'task_material_access_denied', route: request.route.path,
    userId, workspaceId, taskId }]);
  assert.equal(status, 403);
  assert.deepEqual(response, error.getResponse());
  request.params.workspaceId = 'arbitrary-private-input';
  filter.catch(error, host);
  assert.equal(logs[1].workspaceId, undefined);
});

test('我的任务翻页时游标条件不能覆盖执行人筛选', async () => {
  const calls = [];
  const row = (id, createdAt) => ({ id, createdAt, status: 'scheduled', claimedAt: null, handedOffAt: null,
    attempts: 0, result: null, executionChannel: null });
  const prisma = { publishTask: { findMany: async (args) => {
    calls.push(args);
    return calls.length === 1
      ? [row('t1', new Date('2026-11-28T10:00:00.000Z')), row('t2', new Date('2026-11-28T09:00:00.000Z'))]
      : [row('t3', new Date('2026-11-28T08:00:00.000Z'))];
  } } };
  const service = new TaskQueryService(prisma);
  const page1 = await service.list('ws', { limit: 1, assignedUserId: 'alice' });
  assert.ok(page1.nextCursor, '第一页应返回下一页游标');
  await service.list('ws', { limit: 1, assignedUserId: 'alice', cursor: page1.nextCursor });
  const where = calls[1].where;
  assert.deepEqual(where.OR, [{ assigneeId: 'alice' }, { proposedAssigneeId: 'alice' }],
    '第二页仍要保留“本人执行或待本人接单”的筛选');
  assert.equal(where.AND.length, 1, '游标条件应并入 AND');
  assert.ok(where.AND[0].OR, '游标条件不能丢失');
});

test('只有已接单执行人或管理角色可回填，指派不会授予只读成员执行权限', () => {
  const task = { assigneeId: 'alice', assignmentVersion: 3 };
  assert.doesNotThrow(() => requireTaskExecutor(task, 'alice', 'operator'));
  assert.throws(() => requireTaskExecutor(task, 'bob', 'operator'), /先接单/);
  assert.throws(() => requireTaskExecutor({ assigneeId: null }, 'alice', 'operator'), /先接单/);
  assert.throws(() => requireTaskExecutor(task, 'alice', 'viewer'), /没有任务执行权限/);
  assert.throws(() => requireTaskExecutor(task, 'alice', 'reviewer'), /没有任务执行权限/);
  for (const role of ['owner', 'editor']) assert.doesNotThrow(() => requireTaskExecutor(task, 'manager', role));
  assert.equal(assignmentAudit(task, 'manager').managerOverride, true);
  assert.equal(assignmentAudit(task, 'alice').managerOverride, false);
});

test('分工写入必须带版本，拒绝和转交必须有原因', () => {
  for (const input of [{ action: 'accept' }, { action: 'claim', version: -1 }, { action: 'decline', version: 1, reason: '' },
    { action: 'request_transfer', version: 1 }, { action: 'assign', assigneeId: 'outside', version: 1, reason: '协调' }]) {
    assert.equal(taskAssignmentSchema.safeParse(input).success, false);
  }
  assert.equal(taskAssignmentSchema.safeParse({ action: 'assign', assigneeId: randomUUID(), version: 1, reason: '请协助' }).success, true);
});

test('分工提醒按版本失效，已接单或任务结束后不会继续催接单', () => {
  const service = new NotificationsService({});
  const task = { status: 'scheduled', assignmentVersion: 3, assignmentStatus: 'pending' };
  const delivery = { kind: 'assignment_changed', dedupeKey: 'assignment:3:now' };
  assert.equal(service.isStillWaiting(delivery, task), true);
  assert.equal(service.isStillWaiting({ ...delivery, dedupeKey: 'assignment:2:now' }, task), false);
  const reminder = { ...delivery, dedupeKey: 'assignment:3:reminder' };
  assert.equal(service.isStillWaiting(reminder, task), true);
  assert.equal(service.isStillWaiting(reminder, { ...task, assignmentStatus: 'accepted' }), false);
  for (const status of ['published', 'canceled']) assert.equal(service.isStillWaiting(delivery, { ...task, status }), false);
});

test('待接单和待改派产生半小时提醒，已接单仅通知一次', async () => {
  const batches = [];
  const tx = { notificationDelivery: { createMany: async (input) => batches.push(input) } };
  const service = new NotificationsService({});
  const at = new Date();
  const task = { id: 'task', workspaceId: 'ws', assignmentVersion: 2, assignmentStatus: 'pending' };
  await service.enqueueAssignment(tx, [task], at);
  assert.equal(batches[0].data.length, 2);
  assert.equal(batches[0].data[1].scheduledAt - at, 30 * 60_000);
  assert.equal(batches[0].data[1].dedupeKey, 'assignment:2:reminder');
  await service.enqueueAssignment(tx, [{ ...task, assignmentStatus: 'accepted' }], at);
  assert.equal(batches[1].data.length, 1);
  await service.enqueueAssignment(tx, [task, { ...task, id: 'task2' }], at);
  assert.equal(batches[2].data.length, 4, '批量排期一次写入所有任务的提醒');
});

test('通知操作记录按实际类型区分分工、交接和超时，正式与模拟投递均正确', async () => {
  const now = new Date('2026-12-01T02:41:00Z');
  const events = [], updates = [];
  const tx = {
    notificationDelivery: { update: async (input) => updates.push(input) },
    taskEvent: { create: async ({ data }) => events.push(data) },
  };
  const service = new NotificationsService({});
  const delivery = { id: 'delivery', workspaceId: 'ws', taskId: 'task', attempts: 1, scheduledAt: now };
  for (const [kind, sentReason, simulatedReason] of [
    ['assignment_changed', '任务分工提醒已送达', '已模拟任务分工提醒'],
    ['handoff_ready', '交接提醒已送达', '已模拟交接提醒'],
    ['overdue_reminder', '4 小时未回填提醒已送达', '已模拟 2 分钟未回填提醒'],
  ]) {
    for (const simulated of [false, true]) {
      await service.record(tx, { ...delivery, kind }, { status: 'sent' }, now, simulated);
      assert.deepEqual(events.at(-1), {
        workspaceId: 'ws', taskId: 'task', kind: 'reminder', reason: simulated ? simulatedReason : sentReason,
        details: { deliveryId: 'delivery', kind, status: 'sent', ...(simulated && { simulated: true }) },
      });
      assert.equal(updates.at(-1).data.status, 'sent');
      assert.equal(updates.at(-1).data.sentAt, now);
      assert.equal(updates.at(-1).data.lastError, null);
    }
  }
});

test('未送达的分工提醒保留失败或跳过原因，等待重试时不提前记作送达', async () => {
  const now = new Date('2026-12-01T02:41:00Z');
  const events = [], updates = [];
  const tx = {
    notificationDelivery: { update: async ({ data }) => updates.push(data) },
    taskEvent: { create: async ({ data }) => events.push(data) },
  };
  const service = new NotificationsService({});
  const delivery = { id: 'delivery', workspaceId: 'ws', taskId: 'task', kind: 'assignment_changed',
    attempts: 1, scheduledAt: now };
  for (const [status, reason] of [['failed', '飞书投递结果未知'], ['skipped', '任务已处理或交接轮次已变更']]) {
    await service.record(tx, delivery, { status, reason }, now);
    assert.equal(events.at(-1).reason, reason);
    assert.equal(events.at(-1).details.status, status);
    assert.equal(updates.at(-1).lastError, reason);
    assert.equal(updates.at(-1).sentAt, null);
  }
  await service.record(tx, delivery, { status: 'retry', reason: '飞书限流' }, now);
  assert.equal(events.length, 2, '等待重试不能产生已送达记录');
  assert.equal(updates.at(-1).status, 'pending');
  assert.equal(updates.at(-1).nextAttemptAt.getTime(), now.getTime() + 60_000);
  await service.record(tx, { ...delivery, attempts: 4 }, { status: 'retry', reason: '飞书限流' }, now);
  assert.equal(events.at(-1).reason, '飞书限流');
  assert.equal(events.at(-1).details.status, 'failed');
});

test('提醒分别列出创建人、实际执行人、待接单人和拒绝转交原因，不把账号负责人当执行人', async () => {
  const now = new Date();
  const task = { status: 'handed_off', assignmentVersion: 3, assignmentStatus: 'pending', assignmentNote: '原执行人排期冲突',
    assignee: { name: 'Alice' }, proposedAssignee: { name: 'Bob' }, createdBy: { name: 'Creator', email: 'creator@example.test' },
    variant: { title: '协作测试' }, account: { displayName: '发布账号', platform: 'bilibili', operator: 'Account owner' } };
  const delivery = { id: 'delivery', workspaceId: 'ws', taskId: 'task', kind: 'assignment_changed',
    dedupeKey: 'assignment:3:now', status: 'pending', nextAttemptAt: now, scheduledAt: now,
    task, workspace: { name: 'Workspace', trialOwnerId: null, notificationSetting: { enabled: true } } };
  const tx = { $queryRaw: async () => [{ now }], notificationDelivery: {
    findUnique: async () => delivery, update: async () => ({ ...delivery, status: 'sending' }),
  } };
  const service = new NotificationsService({ $transaction: async (run) => run(tx) });
  const result = await service.claim(delivery);
  for (const text of ['任务创建人：Creator', '发布账号负责人：Account owner', '当前执行人：Alice', '待接单人：Bob',
    '原执行人排期冲突', '新执行人接单前，原执行人继续负责']) assert.ok(result.text.includes(text), text);
});

test('人工交接提醒保留回填指引，不混入分工说明', async () => {
  const now = new Date();
  const task = { status: 'handed_off', handedOffAt: now, executionChannel: 'manual', assignmentVersion: 0, assignmentStatus: 'unassigned',
    assignee: null, proposedAssignee: null, assignmentNote: null,
    variant: { title: '交接测试' }, account: { displayName: '发布账号', platform: 'bilibili', operator: null,
      channelKind: 'manual', accessMethod: 'qr_login', externalId: null },
    createdBy: { name: 'Creator', email: 'creator@example.test' } };
  const delivery = { id: 'delivery', workspaceId: 'ws', taskId: 'task', kind: 'handoff_ready',
    dedupeKey: `handoff:${now.toISOString()}`, status: 'pending', nextAttemptAt: now, scheduledAt: now,
    task, workspace: { name: 'Workspace', trialOwnerId: null, notificationSetting: { enabled: true } } };
  const tx = { $queryRaw: async () => [{ now }], notificationDelivery: {
    findUnique: async () => delivery, update: async () => ({ ...delivery, status: 'sending' }),
  } };
  const service = new NotificationsService({ $transaction: async (run) => run(tx) });
  const result = await service.claim(delivery);
  assert.ok(result.text.includes('待回填'), '交接提醒仍要告诉成员去回填结果');
  assert.ok(!result.text.includes('承接状态'), '交接提醒不应显示分工信息');
});

test('候选人拒绝改派后的提醒不能归因于原执行人请求转交', async () => {
  const now = new Date();
  const task = { status: 'handed_off', assignmentVersion: 7, assignmentStatus: 'transfer_requested',
    assignmentNote: '候选人无法承接：今天无法完成', assignee: { name: 'Alice' }, proposedAssignee: null,
    createdBy: { name: 'Creator', email: 'creator@example.test' }, variant: { title: '拒绝改派' },
    account: { displayName: '发布账号', platform: 'bilibili', operator: null } };
  const delivery = { id: 'delivery', workspaceId: 'ws', taskId: 'task', kind: 'assignment_changed',
    dedupeKey: 'assignment:7:now', status: 'pending', nextAttemptAt: now, scheduledAt: now,
    task, workspace: { name: 'Workspace', trialOwnerId: null, notificationSetting: { enabled: true } } };
  const tx = { $queryRaw: async () => [{ now }], notificationDelivery: {
    findUnique: async () => delivery, update: async () => ({ ...delivery, status: 'sending' }),
  } };
  const service = new NotificationsService({ $transaction: async (run) => run(tx) });
  const { text } = await service.claim(delivery);
  assert.match(text, /当前执行人：Alice/);
  assert.match(text, /待改派.*原执行人继续负责/);
  assert.match(text, /候选人无法承接：今天无法完成/);
  assert.doesNotMatch(text, /执行人请求转交/);
  assert.equal(service.isStillWaiting({ ...delivery, dedupeKey: 'assignment:7:reminder' }, task), true,
    '等待重新协调仍需提醒，不能把拒绝改派当成任务已经承接完成');
});
