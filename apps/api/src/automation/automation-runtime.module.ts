import { Module } from '@nestjs/common';
import { ContentRuntimeModule } from '../content/content-runtime.module';
import { PrismaModule } from '../prisma/prisma.module';
import { TaskCommandsModule } from '../tasks/task-commands.module';
import { AutomationService } from './automation.service';

@Module({
  imports: [PrismaModule, ContentRuntimeModule, TaskCommandsModule],
  providers: [AutomationService],
  exports: [AutomationService],
})
export class AutomationRuntimeModule {}
