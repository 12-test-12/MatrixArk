import {
  Body,
  BadRequestException,
  ConflictException,
  Controller,
  Get,
  ForbiddenException,
  HttpCode,
  Patch,
  Post,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import type { Response } from 'express';
import { loginSchema, registerSchema } from '@matrixark/shared';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { config } from '../config';
import { parse } from '../common/zod';
import { PrismaService } from '../prisma/prisma.service';
import { WorkspacesService } from '../workspaces/workspaces.service';
import { CurrentUser, Public, type AuthedRequest } from './decorators';
import { hashPassword, verifyPassword } from './password';
import { SESSION_COOKIE, SessionService, type SessionUser } from './session.service';
import { AuthLimitsService } from './auth-limits.service';

const profileSchema = registerSchema.pick({ name: true, email: true }).extend({
  currentPassword: z.string().min(1).max(72).optional(),
}).strict();

@Controller('auth')
export class AuthController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: SessionService,
    private readonly workspaces: WorkspacesService,
    private readonly limits: AuthLimitsService,
  ) {}

  @Public()
  @Get('options')
  options(@Res({ passthrough: true }) res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    return { registrationEnabled: config.registrationEnabled };
  }

  @Public()
  @Post('register')
  async register(@Body() body: unknown, @Res({ passthrough: true }) res: Response, @Req() req: AuthedRequest) {
    this.limits.request('register', req.ip, res);
    if (!config.registrationEnabled) throw new ForbiddenException('当前暂未开放新账号注册，已有账号仍可登录。');
    const input = parse(registerSchema, body);

    const existing = await this.prisma.user.findUnique({ where: { email: input.email } });
    if (existing) throw new UnauthorizedException('该邮箱已注册');

    const passwordHash = await hashPassword(input.password);
    const user = await this.prisma.user.create({
      data: { email: input.email, name: input.name, passwordHash },
    }).catch((error: unknown) => {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('该邮箱已注册');
      }
      throw error;
    });
    await this.workspaces.createForUser(user.id, input.workspaceName ?? `${input.name}的工作室`);

    return this.startSession({ id: user.id, email: user.email, name: user.name }, res);
  }

  @Public()
  @Post('login')
  @HttpCode(200)
  async login(@Body() body: unknown, @Res({ passthrough: true }) res: Response, @Req() req: AuthedRequest) {
    this.limits.request('login', req.ip, res);
    const input = parse(loginSchema, body);
    const finish = this.limits.beginLogin(input.email, res);
    let authenticated: boolean | undefined;
    try {
      const user = await this.prisma.user.findUnique({ where: { email: input.email } });
      authenticated = user ? await verifyPassword(input.password, user.passwordHash) : false;
      if (!user || !authenticated) throw new UnauthorizedException('邮箱或密码不对');
      return await this.startSession({ id: user.id, email: user.email, name: user.name }, res);
    } finally {
      finish(authenticated);
    }
  }

  @Post('logout')
  @HttpCode(200)
  async logout(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response) {
    if (req.sessionToken) await this.sessions.destroy(req.sessionToken);
    res.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  }

  @Get('me')
  async me(@CurrentUser() user: SessionUser) {
    const workspaces = await this.sessions.workspacesOf(user.id);
    return { user, workspaces, trialAvailable: config.trialAvailable };
  }

  @Patch('me')
  async updateProfile(@CurrentUser() user: SessionUser, @Body() body: unknown) {
    const { name, email, currentPassword } = parse(profileSchema, body);
    const stored = await this.prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    if (email !== stored.email && (!currentPassword || !await verifyPassword(currentPassword, stored.passwordHash))) {
      throw new BadRequestException('修改登录邮箱需要输入正确的当前密码');
    }
    try {
      return await this.prisma.user.update({
        where: { id: user.id }, data: { name, email }, select: { id: true, name: true, email: true },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('该邮箱已被使用，请填写其他邮箱');
      }
      throw error;
    }
  }

  private async startSession(user: SessionUser, res: Response) {
    const { token, expiresAt } = await this.sessions.create(user.id);
    res.cookie(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: config.publicBaseUrl.startsWith('https://'),
      path: '/',
      expires: expiresAt,
    });
    const workspaces = await this.sessions.workspacesOf(user.id);
    return { user, workspaces, trialAvailable: config.trialAvailable };
  }
}
