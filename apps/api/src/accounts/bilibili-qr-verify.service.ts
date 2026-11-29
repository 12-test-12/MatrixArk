import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  Logger,
} from '@nestjs/common';
import {
  canQrTransition,
  QR_STATE_MESSAGES,
  type QrBusinessState,
  type QrPollResult,
} from '@matrixark/shared';
import { PrismaService } from '../prisma/prisma.service';
import { BilibiliAccountWriter } from './bilibili-account-writer.service';
import {
  biliNavResponseSchema,
  biliWebHeaders,
  buildQrResult,
  errorName,
  isTimeoutError,
  type NavProbeOutcome,
} from './bilibili-qr-shared';

/**
 * 扫码/ Cookie 核验：用 nav 接口确认登录身份，并把结果落到账号表与票据状态。
 */
@Injectable()
export class BilibiliQrVerifyService {
  private readonly logger = new Logger(BilibiliQrVerifyService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly writer: BilibiliAccountWriter,
  ) {}

  async probeBilibiliNavCookie(cookieHeader: string): Promise<NavProbeOutcome> {
    const startedAt = Date.now();
    let response: Response;
    try {
      response = await fetch('https://api.bilibili.com/x/web-interface/nav', {
        headers: {
          ...biliWebHeaders,
          cookie: cookieHeader,
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      if (isTimeoutError(error)) return { kind: 'timeout', durationMs };
      return { kind: 'network', errorType: errorName(error), durationMs };
    }
    const durationMs = Date.now() - startedAt;
    if (response.status === 429 || response.status === 412) {
      return { kind: 'rate_limited', httpStatus: response.status };
    }
    if (!response.ok) {
      return { kind: 'upstream_http', httpStatus: response.status, durationMs };
    }
    const json = await response.json().catch(() => null);
    const parsed = biliNavResponseSchema.safeParse(json);
    if (!parsed.success) {
      return { kind: 'invalid_json', durationMs };
    }
    if (parsed.data.code === -412 || parsed.data.code === -509 || parsed.data.code === -799) {
      return { kind: 'rate_limited', httpStatus: response.status };
    }
    if (parsed.data.code === -101 || !parsed.data.data?.isLogin || !parsed.data.data.mid) {
      return {
        kind: 'invalid',
        biliCode: parsed.data.code,
        message: 'B 站 Cookie 无效或尚未通过登录核验，请重新扫码或确认已复制最新的 SESSDATA',
      };
    }
    return {
      kind: 'ok',
      mid: String(parsed.data.data.mid),
      uname: parsed.data.data.uname?.trim() || `B站用户 ${parsed.data.data.mid}`,
    };
  }

  async verifyBilibiliCookie(cookieHeader: string) {
    const outcome = await this.probeBilibiliNavCookie(cookieHeader);
    if (outcome.kind === 'ok') return { mid: outcome.mid, uname: outcome.uname };
    if (outcome.kind === 'invalid') throw new BadRequestException(outcome.message);
    if (outcome.kind === 'timeout' || outcome.kind === 'network') {
      throw new BadGatewayException('暂时无法连接 B 站核验接口，请检查网络后重试');
    }
    if (outcome.kind === 'rate_limited') {
      throw new BadGatewayException(`B 站核验接口触发限流（HTTP ${outcome.httpStatus}），请稍后重试`);
    }
    if (outcome.kind === 'upstream_http') {
      throw new BadGatewayException(`B 站核验接口返回 HTTP ${outcome.httpStatus}`);
    }
    throw new BadGatewayException('B 站核验接口返回格式异常，请稍后重试');
  }

  async verifyAndSaveTicket(params: {
    workspaceId: string;
    userId: string;
    ticketId: string;
    groupId: string | null;
    expiresAtMs: number;
    cookieHeader: string;
    existingMid?: string | null;
    existingUname?: string | null;
    currentState: QrBusinessState;
  }): Promise<QrPollResult> {
    const { workspaceId, userId, ticketId, groupId, expiresAtMs, cookieHeader } = params;
    let mid = params.existingMid ?? null;
    let uname = params.existingUname ?? null;

    if (!mid || !uname) {
      const verifyStart = Date.now();
      const probe = await this.probeBilibiliNavCookie(cookieHeader);
      const verifyDuration = Date.now() - verifyStart;

      if (probe.kind === 'timeout') {
        this.logger.warn(`[QR] upstream_timeout ticketId=${ticketId} stage=cookie_verify durationMs=${verifyDuration}`);
        return buildQrResult({
          id: ticketId,
          state: 'NETWORK_ERROR',
          businessState: 'VERIFYING',
          code: 0,
          expiresAt: expiresAtMs,
          retryAfterMs: 3000,
          canRetry: true,
          message: 'B 站已确认扫码，但连接用户信息核验接口超时，正在重试核验…',
        });
      }
      if (probe.kind === 'network' || probe.kind === 'upstream_http' || probe.kind === 'invalid_json') {
        this.logger.warn(
          `[QR] network_error ticketId=${ticketId} stage=cookie_verify kind=${probe.kind} durationMs=${verifyDuration}`,
        );
        return buildQrResult({
          id: ticketId,
          state: 'NETWORK_ERROR',
          businessState: 'VERIFYING',
          code: 0,
          expiresAt: expiresAtMs,
          retryAfterMs: 3000,
          canRetry: true,
          message: 'B 站已确认扫码，但核验接口网络暂不可用，正在重试…',
        });
      }
      if (probe.kind === 'rate_limited') {
        this.logger.warn(`[QR] upstream_invalid_response ticketId=${ticketId} stage=cookie_verify httpStatus=${probe.httpStatus}`);
        return buildQrResult({
          id: ticketId,
          state: 'RATE_LIMITED',
          businessState: 'VERIFYING',
          code: 0,
          expiresAt: expiresAtMs,
          retryAfterMs: 5000,
          canRetry: true,
          message: 'B 站核验接口限流，稍后将自动继续核验。',
        });
      }
      if (probe.kind === 'invalid') {
        this.logger.warn(
          `[QR] cookie_verify_failed ticketId=${ticketId} stage=cookie_verify biliCode=${probe.biliCode ?? 'unknown'} durationMs=${verifyDuration}`,
        );
        if (canQrTransition(params.currentState, 'VERIFY_FAILED')) {
          await this.prisma.bilibiliQrTicket.update({
            where: { id: ticketId },
            data: {
              state: 'VERIFY_FAILED',
              lastError: probe.message,
              tempCookieCiphertext: null,
              tempCookieKeyId: null,
              tempMid: null,
              tempUname: null,
            },
          });
        }
        return buildQrResult({
          id: ticketId,
          state: 'VERIFY_FAILED',
          businessState: 'VERIFY_FAILED',
          code: 0,
          expiresAt: expiresAtMs,
          canRetry: false,
          message: probe.message,
        });
      }

      mid = probe.mid;
      uname = probe.uname;
      this.logger.log(`[QR] cookie_verify_success ticketId=${ticketId} durationMs=${verifyDuration}`);
      await this.prisma.bilibiliQrTicket.update({
        where: { id: ticketId },
        data: { tempMid: mid, tempUname: uname },
      });
    }

    const saveStart = Date.now();
    try {
      const accountId = await this.writer.save(workspaceId, userId, {
        mid,
        uname,
        cookieHeader,
        accessMethod: 'qr_login',
        groupId,
      });
      const saveDuration = Date.now() - saveStart;
      this.logger.log(`[QR] account_save_success ticketId=${ticketId} accountId=${accountId} durationMs=${saveDuration}`);

      await this.prisma.bilibiliQrTicket.update({
        where: { id: ticketId },
        data: {
          state: 'CONNECTED',
          accountId,
          lastError: null,
          qrcodeKeyCiphertext: null,
          qrcodeKeyKeyId: null,
          tempCookieCiphertext: null,
          tempCookieKeyId: null,
          tempMid: null,
          tempUname: null,
        },
      });
      this.logger.log(`[QR] connected ticketId=${ticketId} accountId=${accountId}`);
      return buildQrResult({
        id: ticketId,
        state: 'CONNECTED',
        businessState: 'CONNECTED',
        code: 0,
        expiresAt: expiresAtMs,
        accountId,
      });
    } catch (error) {
      const saveDuration = Date.now() - saveStart;
      const reason = error instanceof Error ? error.message : '数据库写入失败';
      this.logger.error(
        `[QR] account_save_failed ticketId=${ticketId} stage=account_save errorType=${errorName(error)} durationMs=${saveDuration}`,
      );
      await this.prisma.bilibiliQrTicket.update({
        where: { id: ticketId },
        data: {
          state: 'SAVE_FAILED',
          lastError: reason,
        },
      });
      return buildQrResult({
        id: ticketId,
        state: 'SAVE_FAILED',
        businessState: 'SAVE_FAILED',
        code: 0,
        expiresAt: expiresAtMs,
        canRetry: true,
        message: `账号核验已通过，但保存失败：${reason}`,
      });
    }
  }
}
