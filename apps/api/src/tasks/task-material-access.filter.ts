import { ArgumentsHost, Catch, ForbiddenException, Logger, type ExceptionFilter } from '@nestjs/common';
import type { Response } from 'express';
import type { AuthedRequest } from '../auth/decorators';

@Catch(ForbiddenException)
export class TaskMaterialAccessFilter implements ExceptionFilter {
  private readonly logger = new Logger(TaskMaterialAccessFilter.name);

  catch(error: ForbiddenException, host: ArgumentsHost) {
    const http = host.switchToHttp();
    const request = http.getRequest<AuthedRequest>();
    const id = (value: unknown) => typeof value === 'string' && /^[\da-f-]{36}$/i.test(value) ? value : undefined;
    this.logger.warn({
      event: 'task_material_access_denied',
      route: request.route?.path,
      userId: id(request.user?.id),
      workspaceId: id(request.params.workspaceId),
      taskId: id(request.params.id),
    });
    http.getResponse<Response>().status(error.getStatus()).json(error.getResponse());
  }
}
