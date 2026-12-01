import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { TaskQueryService } from './application/task-query.service';
import { TaskCommandsModule } from './task-commands.module';
import { TasksController } from './tasks.controller';
import { TasksRuntimeModule } from './tasks-runtime.module';
import { TasksService } from './tasks.service';

@Module({
  imports: [PrismaModule, TaskCommandsModule, TasksRuntimeModule],
  controllers: [TasksController],
  providers: [TaskQueryService, TasksService],
  exports: [TasksService, TasksRuntimeModule],
})
export class TasksModule {}
