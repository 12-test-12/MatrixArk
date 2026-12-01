import { Module } from '@nestjs/common';
import { AutomationController } from './automation.controller';
import { AutomationRuntimeModule } from './automation-runtime.module';

@Module({ imports: [AutomationRuntimeModule], controllers: [AutomationController] })
export class AutomationModule {}
