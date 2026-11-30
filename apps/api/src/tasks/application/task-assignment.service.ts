import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma, Role } from '@prisma/client';
import type { taskAssignmentSchema } from '@matrixark/shared';
import type { z } from 'zod';
import { can } from '../../common/permissions';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { BilibiliBrowserService } from '../../accounts/bilibili-browser.service';
import { databaseTime, lockRow } from '../infrastructure/task-locks';
import { presentTask, taskRelations } from '../domain/task-policy';

@Injectable()
export class TaskAssignmentService {
  constructor(private readonly prisma: PrismaService, private readonly notifications: NotificationsService,
    private readonly browser: BilibiliBrowserService) {}

  async requireCandidate(tx: Prisma.TransactionClient, workspaceId: string, userId: string) {
    const [member] = await tx.$queryRaw<{ role: Role }[]>`SELECT role FROM "Membership"
      WHERE "workspaceId" = ${workspaceId} AND "userId" = ${userId} FOR SHARE`;
    if (!member || !can(member.role, 'task:result')) throw new ConflictException('执行人必须是当前工作室有执行权限的成员');
    return member.role;
  }

  async change(workspaceId: string, id: string, userId: string, input: z.infer<typeof taskAssignmentSchema>) {
    return this.prisma.$transaction(async (tx) => {
      if (!await lockRow(tx, 'task', workspaceId, id)) throw new NotFoundException('任务不存在');
      const task = await tx.publishTask.findUniqueOrThrow({ where: { id } });
      if (task.assignmentVersion !== input.version) throw new ConflictException('任务分工已变化，请刷新后处理');
      if (['published', 'canceled'].includes(task.status)) throw new ConflictException('已结束的任务不再接单或改派');
      if (task.status === 'dispatching') throw new ConflictException('任务正在提交，请等待平台结果后调整分工');
      const role = await this.requireCandidate(tx, workspaceId, userId);
      const now = await databaseTime(tx);
      let data: Prisma.PublishTaskUncheckedUpdateInput;
      let reason: string;
      if (input.action === 'assign') {
        if (!can(role, 'task:manage')) throw new ForbiddenException('仅负责人或编辑可以指派和改派任务');
        if (input.assigneeId) {
          await this.requireCandidate(tx, workspaceId, input.assigneeId);
          if (input.assigneeId === task.assigneeId) throw new ConflictException('该成员已经是当前执行人');
          data = { proposedAssigneeId: input.assigneeId, assignmentStatus: 'pending' };
        } else {
          if (task.assigneeId) throw new ConflictException('已接单任务需指派下一位成员，接单前原执行人继续负责');
          data = { proposedAssigneeId: null, assignmentStatus: 'unassigned' };
        }
        reason = input.reason;
        data = { ...data, assignedById: userId, assignedAt: now };
      } else if (input.action === 'claim') {
        if (task.assigneeId || task.proposedAssigneeId) throw new ConflictException('任务已被认领或已有待接单人');
        data = { assigneeId: userId, proposedAssigneeId: null, assignmentStatus: 'accepted', acceptedAt: now,
          assignedById: userId, assignedAt: now };
        reason = '成员认领任务';
      } else if (input.action === 'accept' || input.action === 'decline') {
        if (task.assignmentStatus !== 'pending' || task.proposedAssigneeId !== userId) throw new ForbiddenException('仅当前待接单人可以接受或拒绝指派');
        if (input.action === 'accept') {
          data = { assigneeId: userId, proposedAssigneeId: null, assignmentStatus: 'accepted', acceptedAt: now };
          reason = '接受任务指派';
        } else {
          data = { proposedAssigneeId: null, assignmentStatus: task.assigneeId ? 'transfer_requested' : 'unassigned' };
          reason = input.reason;
        }
      } else {
        if (task.assigneeId !== userId || task.assignmentStatus !== 'accepted') throw new ForbiddenException('仅当前执行人可以请求转交已接单任务');
        data = { assignmentStatus: 'transfer_requested' };
        reason = input.reason;
      }
      if (task.selectedMode === 'local_browser' && (await this.browser.getTaskStatus(workspaceId, id)).activeForTask) {
        throw new ConflictException('请先关闭此任务的本地浏览器，再调整分工');
      }
      const updated = await tx.publishTask.update({ where: { id }, data: { ...data,
        assignmentVersion: { increment: 1 }, assignmentNote: input.action === 'decline' ? `候选人无法承接：${reason}`
          : input.action === 'request_transfer' ? `执行人请求转交：${reason}` : reason }, include: taskRelations });
      await tx.taskEvent.create({ data: { workspaceId, taskId: id, actorId: userId, kind: 'note',
        fromStatus: task.status, toStatus: task.status, reason,
        details: { assignmentAction: input.action, previous: { assigneeId: task.assigneeId, proposedAssigneeId: task.proposedAssigneeId,
          assignmentStatus: task.assignmentStatus }, next: { assigneeId: updated.assigneeId, proposedAssigneeId: updated.proposedAssigneeId,
          assignmentStatus: updated.assignmentStatus }, assignmentVersion: updated.assignmentVersion } } });
      await this.notifications.enqueueAssignment(tx, [updated], now);
      return presentTask(updated);
    });
  }
}
