import { Module } from '@nestjs/common';
import { AccountsRuntimeModule } from '../accounts/accounts-runtime.module';
import { ContentRuntimeModule } from '../content/content-runtime.module';
import { NotificationsRuntimeModule } from '../notifications/notifications-runtime.module';
import { PrismaModule } from '../prisma/prisma.module';
import { TaskCommandService } from './application/task-command.service';
import { TaskAssignmentService } from './application/task-assignment.service';
import { TaskEvidenceService } from './application/task-evidence.service';
import { TasksRuntimeModule } from './tasks-runtime.module';

@Module({
  imports: [PrismaModule, AccountsRuntimeModule, ContentRuntimeModule, NotificationsRuntimeModule, TasksRuntimeModule],
  providers: [TaskCommandService, TaskAssignmentService, TaskEvidenceService],
  exports: [TaskCommandService, TaskAssignmentService, TaskEvidenceService],
})
export class TaskCommandsModule {}
