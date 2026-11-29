import { QR_STATE_MESSAGES, toLegacyQrStatus, type QrBusinessState, type QrLoginState, type QrPollResult } from '@matrixark/shared';
import { z } from 'zod';

export const BILI_QR_TTL_MS = 180_000;
export const BILI_POLL_INTERVAL_MS = 1500;
export const BILI_POLL_LOCK_MS = 25_000;
export const BILI_TERMINAL_RETENTION_MS = 10 * 60_000;

export const biliWebHeaders = {
  accept: 'application/json, text/plain, */*',
  'accept-language': 'zh-CN,zh;q=0.9',
  referer: 'https://www.bilibili.com/',
  origin: 'https://www.bilibili.com',
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
} as const;

export const qrGenerateResponseSchema = z.object({
  code: z.literal(0),
  data: z.object({
    url: z.string().url(),
    qrcode_key: z.string().min(1).max(256),
  }),
});

export const qrPollResponseSchema = z.object({
  code: z.literal(0),
  data: z.object({
    url: z.string().nullish(),
    code: z.number().int(),
    message: z.string().nullish(),
  }),
});

export const biliNavResponseSchema = z.object({
  code: z.number().int(),
  data: z.object({
    isLogin: z.boolean().nullish(),
    mid: z.union([z.number().int().positive(), z.string().regex(/^[1-9]\d{0,19}$/)]).nullish(),
    uname: z.string().nullish(),
  }).nullish(),
});

export function splitCombinedSetCookieHeader(raw: string): string[] {
  // Split combined Set-Cookie header only at boundaries before "<name>=" (ignoring commas inside Expires=Wed, ...)
  return raw.split(/,(?=\s*[^;=,\s]+=)/g).map((part) => part.trim()).filter(Boolean);
}

export function extractCookiesFromResponse(response: Response, callbackUrl?: string | null) {
  const entries: Record<string, string> = {};
  let setCookies: string[] = [];
  if (typeof response.headers.getSetCookie === 'function') {
    setCookies = response.headers.getSetCookie();
  }
  if (!setCookies.length) {
    const rawHeader = response.headers.get('set-cookie');
    if (rawHeader) setCookies = splitCombinedSetCookieHeader(rawHeader);
  }
  for (const raw of setCookies) {
    const first = raw.split(';')[0]?.trim();
    if (!first) continue;
    const eq = first.indexOf('=');
    if (eq > 0) {
      const name = first.slice(0, eq).trim();
      const value = first.slice(eq + 1).trim();
      if (name && value) entries[name] = value;
    }
  }
  if (callbackUrl && URL.canParse(callbackUrl)) {
    const parsed = new URL(callbackUrl);
    for (const key of ['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid', 'bili_ticket']) {
      const val = parsed.searchParams.get(key)?.trim();
      if (val && !entries[key]) entries[key] = val;
    }
  }
  return {
    cookieHeader: Object.entries(entries).map(([k, v]) => `${k}=${v}`).join('; '),
    hasSessdata: Boolean(entries.SESSDATA),
    hasBiliJct: Boolean(entries.bili_jct),
    hasDedeUserId: Boolean(entries.DedeUserID),
  };
}

export function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

export function errorName(error: unknown): string {
  if (error instanceof Error) return error.name || 'Error';
  return typeof error;
}

export type NavProbeOutcome =
  | { kind: 'ok'; mid: string; uname: string }
  | { kind: 'invalid'; message: string; biliCode?: number }
  | { kind: 'rate_limited'; httpStatus: number }
  | { kind: 'timeout'; durationMs: number }
  | { kind: 'network'; errorType: string; durationMs: number }
  | { kind: 'upstream_http'; httpStatus: number; durationMs: number }
  | { kind: 'invalid_json'; durationMs: number };

/** 票据终态：连接成功、过期或已取消，不再接受上游轮询。 */
export function isTerminalBusinessState(state: QrBusinessState): boolean {
  return state === 'CONNECTED' || state === 'QR_EXPIRED' || state === 'CANCELED';
}

/** 统一拼装轮询结果：状态、旧版兼容 status、提示文案都从这里出，避免各处口径不一。 */
export function buildQrResult(params: {
  id: string;
  state: QrLoginState;
  businessState: QrBusinessState;
  code: number | null;
  expiresAt: number;
  message?: string;
  retryAfterMs?: number;
  accountId?: string | null;
  canRetry?: boolean;
}): QrPollResult {
  return {
    id: params.id,
    state: params.state,
    businessState: params.businessState,
    status: toLegacyQrStatus(params.state, params.businessState),
    code: params.code,
    message: params.message ?? QR_STATE_MESSAGES[params.state],
    expiresAt: params.expiresAt,
    ...(params.retryAfterMs !== undefined && { retryAfterMs: params.retryAfterMs }),
    ...(params.accountId ? { accountId: params.accountId } : {}),
    ...(params.canRetry !== undefined && { canRetry: params.canRetry }),
  };
}
