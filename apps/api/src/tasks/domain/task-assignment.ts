import { ForbiddenException } from '@nestjs/common';
import type { PublishTask, Role } from '@prisma/client';
import { can } from '../../common/permissions';

export function requireTaskExecutor(task: Pick<PublishTask, 'assigneeId'>, userId: string, role: Role) {
  if (!can(role, 'task:result')) throw new ForbiddenException('当前成员没有任务执行权限');
  if (can(role, 'task:manage')) return;
  if (task.assigneeId !== userId) throw new ForbiddenException('请先接单；其他成员的任务需由负责人或编辑改派');
}

export function assignmentAudit(task: Pick<PublishTask, 'assigneeId' | 'assignmentVersion'>, userId: string) {
  return { assigneeId: task.assigneeId, assignmentVersion: task.assignmentVersion,
    managerOverride: task.assigneeId !== userId };
}
