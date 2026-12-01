import { HttpException, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import type { Response } from 'express';

type Bucket = { count: number; expiresAt: number; pending?: boolean; blockedUntil?: number };
const MINUTE = 60_000;

@Injectable()
export class AuthLimitsService {
  private readonly buckets = new Map<string, Bucket>();
  private nextSweepAt = 0;
  private readonly now = () => Date.now();

  private reject(response: Response, milliseconds: number): never {
    const seconds = Math.max(1, Math.ceil(milliseconds / 1000));
    response.setHeader('Retry-After', String(seconds));
    response.setHeader('Cache-Control', 'no-store');
    throw new HttpException({ statusCode: 429, error: 'Too Many Requests',
      message: `尝试次数过多，请在 ${seconds} 秒后重试。`, retryAfterSeconds: seconds }, 429);
  }

  private bucket(key: string, duration: number, response: Response): Bucket {
    const now = this.now();
    if (now >= this.nextSweepAt) {
      for (const [id, value] of this.buckets) {
        if (value.expiresAt <= now && !value.pending) this.buckets.delete(id);
      }
      this.nextSweepAt = now + MINUTE;
    }
    let value = this.buckets.get(key);
    if (value && value.expiresAt <= now && !value.pending) {
      this.buckets.delete(key);
      value = undefined;
    }
    if (!value) {
      // shortcut: 单 API 实例内计数；多实例部署前改为共享存储，重启会清空。
      if (this.buckets.size >= 10_000) this.reject(response, MINUTE);
      value = { count: 0, expiresAt: now + duration };
      this.buckets.set(key, value);
    }
    return value;
  }

  request(kind: 'login' | 'register', ip: string | undefined, response: Response) {
    const normalized = ip?.replace(/^::ffff:/, '');
    const source = normalized && isIP(normalized) ? normalized : 'unknown';
    const value = this.bucket(`${kind}:${source}`, kind === 'login' ? MINUTE : 15 * MINUTE, response);
    if (value.count >= (kind === 'login' ? 30 : 20)) this.reject(response, value.expiresAt - this.now());
    value.count++;
  }

  beginLogin(email: string, response: Response): (authenticated: boolean | undefined) => void {
    const key = 'account:' + createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
    const value = this.bucket(key, 15 * MINUTE, response);
    if (value.blockedUntil && value.blockedUntil > this.now()) this.reject(response, value.blockedUntil - this.now());
    if (value.pending) this.reject(response, 1000);
    value.pending = true;
    return (authenticated) => {
      value.pending = false;
      if (authenticated) this.buckets.delete(key);
      else if (authenticated === false && ++value.count >= 5) {
        value.blockedUntil = this.now() + MINUTE;
        value.expiresAt = value.blockedUntil;
      }
    };
  }
}
