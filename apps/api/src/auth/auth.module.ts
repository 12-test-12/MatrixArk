import { Module } from '@nestjs/common';
import { WorkspacesModule } from '../workspaces/workspaces.module';
import { AuthController } from './auth.controller';
import { SessionService } from './session.service';
import { AuthLimitsService } from './auth-limits.service';

@Module({
  imports: [WorkspacesModule],
  controllers: [AuthController],
  providers: [SessionService, AuthLimitsService],
  exports: [SessionService],
})
export class AuthModule {}
