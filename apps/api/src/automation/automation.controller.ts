import { Body, Controller, ForbiddenException, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import type { Role } from '@prisma/client';
import { z } from 'zod';
import { CurrentRole, CurrentUser } from '../auth/decorators';
import type { SessionUser } from '../auth/session.service';
import { parse } from '../common/zod';
import { WorkspaceGuard } from '../workspaces/workspace.guard';
import { automationPlanSchema } from './automation-policy';
import { AutomationService } from './automation.service';

function owner(role: Role) {
  if (role !== 'owner') throw new ForbiddenException('仅工作室负责人可以管理自动内容计划');
}

@Controller('workspaces/:workspaceId/automation')
@UseGuards(WorkspaceGuard)
export class AutomationController {
  constructor(private readonly automation: AutomationService) {}

  @Get('plans')
  plans(@CurrentRole() role: Role, @Param('workspaceId') workspaceId: string) {
    owner(role);
    return this.automation.listPlans(workspaceId);
  }

  @Post('plans')
  create(@CurrentRole() role: Role, @CurrentUser() user: SessionUser, @Param('workspaceId') workspaceId: string, @Body() body: unknown) {
    owner(role);
    return this.automation.create(workspaceId, user.id, parse(automationPlanSchema, body));
  }

  @Patch('plans/:id')
  switchPlan(@CurrentRole() role: Role, @CurrentUser() user: SessionUser, @Param('workspaceId') workspaceId: string,
    @Param('id') id: string, @Body() body: unknown) {
    owner(role);
    const { enabled } = parse(z.object({ enabled: z.boolean() }).strict(), body);
    return this.automation.switchPlan(workspaceId, id, user.id, enabled);
  }

  @Get('runs')
  runs(@CurrentRole() role: Role, @Param('workspaceId') workspaceId: string, @Query() query: unknown) {
    owner(role);
    const { planId } = parse(z.object({ planId: z.string().uuid().optional() }).strict(), query);
    return this.automation.listRuns(workspaceId, planId);
  }

  @Post('runs/:id/retry')
  retry(@CurrentRole() role: Role, @Param('workspaceId') workspaceId: string, @Param('id') id: string, @Body() body: unknown) {
    owner(role);
    parse(z.object({}).strict(), body ?? {});
    return this.automation.retry(workspaceId, id);
  }
}
