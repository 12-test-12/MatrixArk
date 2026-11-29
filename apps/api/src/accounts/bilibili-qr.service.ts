import {
  BadGatewayException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  assertQrTransition,
  QR_STATE_MESSAGES,
  type QrBusinessState,
  type QrPollResult,
} from '@matrixark/shared';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { MatrixGroupsService } from './matrix-groups.service';
import { decryptPlatformSecret, encryptPlatformSecret, platformKeyId } from './platform-app';
import {
  BILI_POLL_INTERVAL_MS,
  BILI_POLL_LOCK_MS,
  BILI_QR_TTL_MS,
  BILI_TERMINAL_RETENTION_MS,
  biliWebHeaders,
  buildQrResult,
  errorName,
  extractCookiesFromResponse,
  isTerminalBusinessState,
  isTimeoutError,
  qrGenerateResponseSchema,
  qrPollResponseSchema,
} from './bilibili-qr-shared';
import { BilibiliQrVerifyService } from './bilibili-qr-verify.service';

/**
 * 扫码票据生命周期：生成、查询、取消、轮询，以及轮询加锁与终态清理。
 * 身份核验和落库交给 BilibiliQrVerifyService。
 */
@Injectable()
export class BilibiliQrService {
  private readonly logger = new Logger(BilibiliQrService.name);
  private readonly startingBiliQr = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly groups: MatrixGroupsService,
    private readonly verify: BilibiliQrVerifyService,
  ) {}

  private async cleanupQrTickets(workspaceId: string, userId: string, now: Date) {
    const retentionCutoff = new Date(now.getTime() - BILI_TERMINAL_RETENTION_MS);
    await this.prisma.bilibiliQrTicket.deleteMany({
      where: {
        OR: [
          { expiresAt: { lte: retentionCutoff } },
          {
            workspaceId,
            userId,
            state: { in: ['CONNECTED', 'QR_EXPIRED', 'CANCELED'] },
            updatedAt: { lte: retentionCutoff },
          },
        ],
      },
    });
  }

  private decryptTicketSecret(scope: string, workspaceId: string, userId: string, ticketId: string, ciphertext: string | null, keyId: string | null) {
    if (!ciphertext || keyId !== platformKeyId) return null;
    try {
      return decryptPlatformSecret([scope, workspaceId, userId, ticketId], ciphertext);
    } catch {
      return null;
    }
  }

  async start(workspaceId: string, userId: string, groupId?: string | null) {
    const key = JSON.stringify([workspaceId, userId]);
    if (this.startingBiliQr.has(key)) {
      throw new ConflictException('正在生成二维码，请稍后重试');
    }
    this.startingBiliQr.add(key);
    try {
      const validGroupId = await this.groups.assertWorkspaceGroup(this.prisma, workspaceId, groupId);
      const now = new Date();
      await this.cleanupQrTickets(workspaceId, userId, now);

      const startedAt = Date.now();
      let response: Response;
      try {
        response = await fetch('https://passport.bilibili.com/x/passport-login/web/qrcode/generate', {
          headers: biliWebHeaders,
          redirect: 'manual',
          signal: AbortSignal.timeout(10_000),
        });
      } catch (error) {
        const durationMs = Date.now() - startedAt;
        if (isTimeoutError(error)) {
          this.logger.warn(`[QR] upstream_timeout ticketId=pending stage=generate durationMs=${durationMs}`);
          throw new BadGatewayException('连接 B 站二维码生成接口超时，请稍后重试');
        }
        this.logger.warn(`[QR] network_error ticketId=pending stage=generate errorType=${errorName(error)} durationMs=${durationMs}`);
        throw new BadGatewayException('暂时无法连接 B 站扫码登录服务，请检查网络后重试');
      }

      const durationMs = Date.now() - startedAt;
      if (response.status === 429 || response.status === 412) {
        this.logger.warn(`[QR] upstream_invalid_response ticketId=pending stage=generate httpStatus=${response.status} durationMs=${durationMs}`);
        throw new BadGatewayException(`B 站二维码服务请求受限（HTTP ${response.status}），请稍后重试`);
      }
      if (!response.ok) {
        this.logger.warn(`[QR] upstream_invalid_response ticketId=pending stage=generate httpStatus=${response.status} durationMs=${durationMs}`);
        throw new BadGatewayException(`B 站二维码服务返回 HTTP ${response.status}`);
      }

      const rawJson = await response.json().catch(() => null);
      const payload = qrGenerateResponseSchema.safeParse(rawJson);
      if (!payload.success) {
        this.logger.warn(`[QR] upstream_invalid_response ticketId=pending stage=generate httpStatus=${response.status} durationMs=${durationMs}`);
        throw new BadGatewayException('B 站二维码返回格式异常，请稍后重试');
      }

      const qrUrl = new URL(payload.data.data.url);
      const urlKey = qrUrl.searchParams.get('qrcode_key');
      if (urlKey && urlKey !== payload.data.data.qrcode_key) {
        this.logger.warn(`[QR] upstream_invalid_response ticketId=pending stage=generate reason=qrcode_key_mismatch durationMs=${durationMs}`);
        throw new BadGatewayException('B 站返回的二维码参数不一致，请重试生成');
      }

      const ticketId = randomUUID();
      const createdAtMs = Date.now();
      const expiresAt = new Date(createdAtMs + BILI_QR_TTL_MS);
      const nextPollAt = new Date(createdAtMs + BILI_POLL_INTERVAL_MS);
      const qrcodeKeyCiphertext = encryptPlatformSecret(
        ['bili-qr', workspaceId, userId, ticketId],
        payload.data.data.qrcode_key,
      );

      // Supersede previous active tickets for the same operator in this workspace.
      await this.prisma.bilibiliQrTicket.updateMany({
        where: {
          workspaceId,
          userId,
          state: { in: ['WAITING_SCAN', 'SCANNED', 'VERIFYING', 'VERIFY_FAILED', 'SAVE_FAILED'] },
        },
        data: {
          state: 'CANCELED',
          lastError: '用户已重新生成二维码',
          qrcodeKeyCiphertext: null,
          qrcodeKeyKeyId: null,
          tempCookieCiphertext: null,
          tempCookieKeyId: null,
          tempMid: null,
          tempUname: null,
          lockedUntil: null,
        },
      });

      await this.prisma.bilibiliQrTicket.create({
        data: {
          id: ticketId,
          workspaceId,
          userId,
          groupId: validGroupId,
          verificationUrl: payload.data.data.url,
          qrcodeKeyCiphertext,
          qrcodeKeyKeyId: platformKeyId,
          state: 'WAITING_SCAN',
          expiresAt,
          nextPollAt,
        },
      });

      this.logger.log(`[QR] ticket_created ticketId=${ticketId} httpStatus=${response.status} durationMs=${durationMs}`);
      return {
        id: ticketId,
        verificationUrl: payload.data.data.url,
        expiresAt: expiresAt.getTime(),
        state: 'WAITING_SCAN' as const,
        businessState: 'WAITING_SCAN' as const,
        status: 'pending' as const,
        code: null,
        message: QR_STATE_MESSAGES.WAITING_SCAN,
      };
    } finally {
      this.startingBiliQr.delete(key);
    }
  }

  async getActive(workspaceId: string, userId: string) {
    const now = new Date();
    const ticket = await this.prisma.bilibiliQrTicket.findFirst({
      where: {
        workspaceId,
        userId,
        expiresAt: { gt: now },
        state: { in: ['WAITING_SCAN', 'SCANNED', 'VERIFYING', 'VERIFY_FAILED', 'SAVE_FAILED'] },
      },
      orderBy: [{ createdAt: 'desc' }],
    });
    if (!ticket) return null;
    const businessState = ticket.state as QrBusinessState;
    return {
      ...buildQrResult({
        id: ticket.id,
        state: businessState,
        businessState,
        code: ticket.lastBiliCode,
        expiresAt: ticket.expiresAt.getTime(),
        message: ticket.lastError || QR_STATE_MESSAGES[businessState],
        accountId: ticket.accountId,
        canRetry: businessState === 'VERIFY_FAILED' || businessState === 'SAVE_FAILED',
      }),
      verificationUrl: ticket.verificationUrl,
    };
  }

  async cancel(workspaceId: string, userId: string, id: string): Promise<QrPollResult> {
    const ticket = await this.prisma.bilibiliQrTicket.findFirst({
      where: { id, workspaceId, userId },
    });
    if (!ticket) throw new NotFoundException('扫码请求不存在或已清理');
    const businessState = ticket.state as QrBusinessState;
    if (isTerminalBusinessState(businessState)) {
      return buildQrResult({
        id: ticket.id,
        state: businessState,
        businessState,
        code: ticket.lastBiliCode,
        expiresAt: ticket.expiresAt.getTime(),
        message: ticket.lastError || QR_STATE_MESSAGES[businessState],
        accountId: ticket.accountId,
      });
    }
    assertQrTransition(businessState, 'CANCELED');
    await this.prisma.bilibiliQrTicket.update({
      where: { id: ticket.id },
      data: {
        state: 'CANCELED',
        lastError: QR_STATE_MESSAGES.CANCELED,
        qrcodeKeyCiphertext: null,
        qrcodeKeyKeyId: null,
        tempCookieCiphertext: null,
        tempCookieKeyId: null,
        tempMid: null,
        tempUname: null,
        lockedUntil: null,
      },
    });
    this.logger.log(`[QR] ticket_canceled ticketId=${id}`);
    return buildQrResult({
      id: ticket.id,
      state: 'CANCELED',
      businessState: 'CANCELED',
      code: ticket.lastBiliCode,
      expiresAt: ticket.expiresAt.getTime(),
    });
  }

  async poll(workspaceId: string, userId: string, id: string, manual = false): Promise<QrPollResult> {
    const ticket = await this.prisma.bilibiliQrTicket.findFirst({
      where: { id, workspaceId, userId },
    });
    if (!ticket) {
      this.logger.warn(`[QR] upstream_invalid_response ticketId=${id} stage=lookup reason=not_found`);
      throw new NotFoundException('扫码会话不存在或已过期，请重新获取二维码');
    }

    const businessState = ticket.state as QrBusinessState;
    const expiresAtMs = ticket.expiresAt.getTime();
    const now = new Date();
    const nowMs = now.getTime();

    if (isTerminalBusinessState(businessState)) {
      return buildQrResult({
        id: ticket.id,
        state: businessState,
        businessState,
        code: ticket.lastBiliCode,
        expiresAt: expiresAtMs,
        message: ticket.lastError || QR_STATE_MESSAGES[businessState],
        accountId: ticket.accountId,
      });
    }

    const hasCachedCookie = Boolean(ticket.tempCookieCiphertext);
    if (!hasCachedCookie && expiresAtMs <= nowMs) {
      assertQrTransition(businessState, 'QR_EXPIRED');
      await this.prisma.bilibiliQrTicket.update({
        where: { id: ticket.id },
        data: {
          state: 'QR_EXPIRED',
          lastError: QR_STATE_MESSAGES.QR_EXPIRED,
          qrcodeKeyCiphertext: null,
          qrcodeKeyKeyId: null,
          lockedUntil: null,
        },
      });
      this.logger.log(`[QR] qr_expired ticketId=${id} reason=local_ttl`);
      return buildQrResult({
        id: ticket.id,
        state: 'QR_EXPIRED',
        businessState: 'QR_EXPIRED',
        code: 86038,
        expiresAt: expiresAtMs,
      });
    }

    if (!manual && !hasCachedCookie && ticket.nextPollAt.getTime() > nowMs) {
      return buildQrResult({
        id: ticket.id,
        state: businessState,
        businessState,
        code: ticket.lastBiliCode,
        expiresAt: expiresAtMs,
        message: ticket.lastError || QR_STATE_MESSAGES[businessState],
      });
    }

    // Atomic concurrency lock across concurrent polls / API restarts.
    const lockUntil = new Date(nowMs + BILI_POLL_LOCK_MS);
    const { count: locked } = await this.prisma.bilibiliQrTicket.updateMany({
      where: {
        id: ticket.id,
        workspaceId,
        userId,
        OR: [{ lockedUntil: null }, { lockedUntil: { lte: now } }],
      },
      data: { lockedUntil: lockUntil },
    });
    if (!locked) {
      return buildQrResult({
        id: ticket.id,
        state: businessState,
        businessState,
        code: ticket.lastBiliCode,
        expiresAt: expiresAtMs,
        message: ticket.lastError || QR_STATE_MESSAGES[businessState],
      });
    }

    this.logger.log(`[QR] poll_started ticketId=${id} state=${businessState}`);
    try {
      // Resume verification/save directly if Bilibili already returned code=0 on an earlier poll.
      if (hasCachedCookie) {
        const cachedCookie = this.decryptTicketSecret(
          'bili-qr-cookie',
          workspaceId,
          userId,
          ticket.id,
          ticket.tempCookieCiphertext,
          ticket.tempCookieKeyId,
        );
        if (!cachedCookie) {
          await this.prisma.bilibiliQrTicket.update({
            where: { id: ticket.id },
            data: {
              state: 'VERIFY_FAILED',
              lastError: '临时登录凭据已失效，请重新扫码',
              tempCookieCiphertext: null,
              tempCookieKeyId: null,
              tempMid: null,
              tempUname: null,
            },
          });
          return buildQrResult({
            id: ticket.id,
            state: 'VERIFY_FAILED',
            businessState: 'VERIFY_FAILED',
            code: 0,
            expiresAt: expiresAtMs,
            canRetry: false,
            message: '临时登录凭据已失效，请重新生成二维码扫码',
          });
        }
        return await this.verify.verifyAndSaveTicket({
          workspaceId,
          userId,
          ticketId: ticket.id,
          groupId: ticket.groupId,
          expiresAtMs,
          cookieHeader: cachedCookie,
          existingMid: ticket.tempMid,
          existingUname: ticket.tempUname,
          currentState: businessState,
        });
      }

      const qrcodeKey = this.decryptTicketSecret(
        'bili-qr',
        workspaceId,
        userId,
        ticket.id,
        ticket.qrcodeKeyCiphertext,
        ticket.qrcodeKeyKeyId,
      );
      if (!qrcodeKey) {
        this.logger.warn(`[QR] upstream_invalid_response ticketId=${id} stage=poll reason=missing_qrcode_key`);
        await this.prisma.bilibiliQrTicket.update({
          where: { id: ticket.id },
          data: { state: 'VERIFY_FAILED', lastError: '扫码票据密钥已失效，请重新生成二维码' },
        });
        return buildQrResult({
          id: ticket.id,
          state: 'VERIFY_FAILED',
          businessState: 'VERIFY_FAILED',
          code: null,
          expiresAt: expiresAtMs,
          canRetry: false,
          message: '扫码票据状态不可恢复，请重新生成二维码',
        });
      }

      const url = new URL('https://passport.bilibili.com/x/passport-login/web/qrcode/poll');
      url.searchParams.set('qrcode_key', qrcodeKey);

      const upstreamStart = Date.now();
      let response: Response;
      try {
        response = await fetch(url, {
          headers: biliWebHeaders,
          redirect: 'manual',
          signal: AbortSignal.timeout(10_000),
        });
      } catch (error) {
        const durationMs = Date.now() - upstreamStart;
        if (isTimeoutError(error)) {
          this.logger.warn(`[QR] upstream_timeout ticketId=${id} stage=poll durationMs=${durationMs}`);
          return buildQrResult({
            id: ticket.id,
            state: 'NETWORK_ERROR',
            businessState,
            code: ticket.lastBiliCode,
            expiresAt: expiresAtMs,
            retryAfterMs: 3000,
            canRetry: true,
            message: '查询 B 站扫码状态超时，二维码仍有效，正在重试…',
          });
        }
        this.logger.warn(`[QR] network_error ticketId=${id} stage=poll errorType=${errorName(error)} durationMs=${durationMs}`);
        return buildQrResult({
          id: ticket.id,
          state: 'NETWORK_ERROR',
          businessState,
          code: ticket.lastBiliCode,
          expiresAt: expiresAtMs,
          retryAfterMs: 3000,
          canRetry: true,
          message: QR_STATE_MESSAGES.NETWORK_ERROR,
        });
      }

      const durationMs = Date.now() - upstreamStart;
      if (response.status === 429 || response.status === 412) {
        this.logger.warn(`[QR] upstream_invalid_response ticketId=${id} stage=poll httpStatus=${response.status} durationMs=${durationMs}`);
        return buildQrResult({
          id: ticket.id,
          state: 'RATE_LIMITED',
          businessState,
          code: ticket.lastBiliCode,
          expiresAt: expiresAtMs,
          retryAfterMs: 5000,
          canRetry: true,
          message: `B 站查询受限（HTTP ${response.status}），将自动放慢重试频率`,
        });
      }
      if (!response.ok) {
        this.logger.warn(`[QR] upstream_invalid_response ticketId=${id} stage=poll httpStatus=${response.status} durationMs=${durationMs}`);
        return buildQrResult({
          id: ticket.id,
          state: 'NETWORK_ERROR',
          businessState,
          code: ticket.lastBiliCode,
          expiresAt: expiresAtMs,
          retryAfterMs: 3500,
          canRetry: true,
          message: `B 站扫码状态接口返回 HTTP ${response.status}，二维码仍有效，将重试查询`,
        });
      }

      const rawJson = await response.json().catch(() => null);
      const payload = qrPollResponseSchema.safeParse(rawJson);
      if (!payload.success) {
        this.logger.warn(`[QR] upstream_invalid_response ticketId=${id} stage=poll httpStatus=${response.status} durationMs=${durationMs} reason=invalid_json`);
        return buildQrResult({
          id: ticket.id,
          state: 'NETWORK_ERROR',
          businessState,
          code: ticket.lastBiliCode,
          expiresAt: expiresAtMs,
          retryAfterMs: 3500,
          canRetry: true,
          message: 'B 站扫码接口返回非预期数据，二维码仍有效，将重试查询',
        });
      }

      const code = payload.data.data.code;
      this.logger.log(`[QR] poll_response ticketId=${id} code=${code} httpStatus=${response.status} durationMs=${durationMs}`);

      if (code === 86101) {
        assertQrTransition(businessState, 'WAITING_SCAN');
        await this.prisma.bilibiliQrTicket.update({
          where: { id: ticket.id },
          data: { state: 'WAITING_SCAN', lastBiliCode: 86101, lastError: null },
        });
        return buildQrResult({
          id: ticket.id,
          state: 'WAITING_SCAN',
          businessState: 'WAITING_SCAN',
          code: 86101,
          expiresAt: expiresAtMs,
        });
      }

      if (code === 86090) {
        assertQrTransition(businessState, 'SCANNED');
        await this.prisma.bilibiliQrTicket.update({
          where: { id: ticket.id },
          data: { state: 'SCANNED', lastBiliCode: 86090, lastError: null },
        });
        return buildQrResult({
          id: ticket.id,
          state: 'SCANNED',
          businessState: 'SCANNED',
          code: 86090,
          expiresAt: expiresAtMs,
        });
      }

      if (code === 86038) {
        assertQrTransition(businessState, 'QR_EXPIRED');
        await this.prisma.bilibiliQrTicket.update({
          where: { id: ticket.id },
          data: {
            state: 'QR_EXPIRED',
            lastBiliCode: 86038,
            lastError: QR_STATE_MESSAGES.QR_EXPIRED,
            qrcodeKeyCiphertext: null,
            qrcodeKeyKeyId: null,
          },
        });
        this.logger.log(`[QR] qr_expired ticketId=${id} code=86038`);
        return buildQrResult({
          id: ticket.id,
          state: 'QR_EXPIRED',
          businessState: 'QR_EXPIRED',
          code: 86038,
          expiresAt: expiresAtMs,
        });
      }

      if (code === -412 || code === -509 || code === -799) {
        return buildQrResult({
          id: ticket.id,
          state: 'RATE_LIMITED',
          businessState,
          code,
          expiresAt: expiresAtMs,
          retryAfterMs: 5000,
          canRetry: true,
          message: payload.data.data.message || `B 站扫码查询受限（${code}），稍后自动重试`,
        });
      }

      if (code !== 0) {
        const msg = payload.data.data.message || `B 站返回异常状态码（${code}）`;
        this.logger.warn(`[QR] upstream_invalid_response ticketId=${id} code=${code}`);
        return buildQrResult({
          id: ticket.id,
          state: 'NETWORK_ERROR',
          businessState,
          code,
          expiresAt: expiresAtMs,
          retryAfterMs: 3500,
          canRetry: true,
          message: msg,
        });
      }

      // code === 0: Login confirmed by Bilibili app!
      const extracted = extractCookiesFromResponse(response, payload.data.data.url);
      if (!extracted.cookieHeader || !extracted.hasSessdata) {
        this.logger.warn(`[QR] cookie_extract_failed ticketId=${id} stage=cookie_extract hasSessdata=${extracted.hasSessdata}`);
        assertQrTransition(businessState, 'VERIFYING');
        await this.prisma.bilibiliQrTicket.update({
          where: { id: ticket.id },
          data: {
            state: 'VERIFY_FAILED',
            lastBiliCode: 0,
            lastError: 'B 站已确认扫码，但未提取到有效登录 Cookie（缺少 SESSDATA），请重新扫码或改用 Cookie 导入',
            qrcodeKeyCiphertext: null,
            qrcodeKeyKeyId: null,
          },
        });
        return buildQrResult({
          id: ticket.id,
          state: 'VERIFY_FAILED',
          businessState: 'VERIFY_FAILED',
          code: 0,
          expiresAt: expiresAtMs,
          canRetry: false,
          message: 'B 站已确认扫码，但未提取到有效登录 Cookie（缺少 SESSDATA），请重新生成二维码或改用 Cookie 导入',
        });
      }

      this.logger.log(
        `[QR] cookie_extract_success ticketId=${id} hasSessdata=${extracted.hasSessdata} hasBiliJct=${extracted.hasBiliJct} hasDedeUserId=${extracted.hasDedeUserId}`,
      );
      assertQrTransition(businessState, 'VERIFYING');
      const tempCookieCiphertext = encryptPlatformSecret(
        ['bili-qr-cookie', workspaceId, userId, ticket.id],
        extracted.cookieHeader,
      );
      await this.prisma.bilibiliQrTicket.update({
        where: { id: ticket.id },
        data: {
          state: 'VERIFYING',
          lastBiliCode: 0,
          lastError: null,
          qrcodeKeyCiphertext: null,
          qrcodeKeyKeyId: null,
          tempCookieCiphertext,
          tempCookieKeyId: platformKeyId,
        },
      });

      return await this.verify.verifyAndSaveTicket({
        workspaceId,
        userId,
        ticketId: ticket.id,
        groupId: ticket.groupId,
        expiresAtMs,
        cookieHeader: extracted.cookieHeader,
        currentState: 'VERIFYING',
      });
    } finally {
      await this.prisma.bilibiliQrTicket.updateMany({
        where: { id: ticket.id, workspaceId, userId },
        data: {
          lockedUntil: null,
          nextPollAt: new Date(Date.now() + BILI_POLL_INTERVAL_MS),
        },
      }).catch(() => {});
    }
  }
}
