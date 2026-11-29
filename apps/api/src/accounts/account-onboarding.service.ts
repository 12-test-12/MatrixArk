import { Injectable } from '@nestjs/common';
import type { QrPollResult } from '@matrixark/shared';
import { PrismaService } from '../prisma/prisma.service';
import { MatrixGroupsService } from './matrix-groups.service';
import { BilibiliAccountWriter } from './bilibili-account-writer.service';
import { BilibiliQrVerifyService } from './bilibili-qr-verify.service';
import { BilibiliQrService } from './bilibili-qr.service';
import {
  AccountCredentialsService,
  cookieImportSchema,
  passwordAccountSchema,
  readSessionSchema,
} from './account-credentials.service';
import { extractCookiesFromResponse } from './bilibili-qr-shared';

export { cookieImportSchema, passwordAccountSchema, readSessionSchema, extractCookiesFromResponse };

/**
 * 账号接入门面：对外保持既有方法签名，内部按职责拆给扫码票据、扫码核验、账号落库、凭据接入四个服务。
 * 调用方（controller / bilibili-browser）不需要知道拆分细节。
 */
@Injectable()
export class AccountOnboardingService {
  private readonly writer: BilibiliAccountWriter;
  private readonly verify: BilibiliQrVerifyService;
  private readonly qr: BilibiliQrService;
  private readonly credentials: AccountCredentialsService;

  constructor(prisma: PrismaService, groups: MatrixGroupsService) {
    this.writer = new BilibiliAccountWriter(prisma, groups);
    this.verify = new BilibiliQrVerifyService(prisma, this.writer);
    this.qr = new BilibiliQrService(prisma, groups, this.verify);
    this.credentials = new AccountCredentialsService(prisma, groups, this.writer, this.verify);
  }

  startBilibiliWebQr(workspaceId: string, userId: string, groupId?: string | null) {
    return this.qr.start(workspaceId, userId, groupId);
  }

  getActiveBilibiliWebQr(workspaceId: string, userId: string) {
    return this.qr.getActive(workspaceId, userId);
  }

  cancelBilibiliWebQr(workspaceId: string, userId: string, id: string): Promise<QrPollResult> {
    return this.qr.cancel(workspaceId, userId, id);
  }

  pollBilibiliWebQr(workspaceId: string, userId: string, id: string, manual = false): Promise<QrPollResult> {
    return this.qr.poll(workspaceId, userId, id, manual);
  }

  async connectBilibiliBrowserAccount(workspaceId: string, userId: string,
    identity: { uid: string; name: string }, accountId?: string, groupId?: string | null) {
    return this.writer.save(workspaceId, userId, {
      mid: identity.uid, uname: identity.name, accessMethod: 'qr_login', accountId, groupId,
    });
  }

  addPasswordAccount(workspaceId: string, userId: string, input: Parameters<AccountCredentialsService['addPasswordAccount']>[2]) {
    return this.credentials.addPasswordAccount(workspaceId, userId, input);
  }

  importCookieAccount(workspaceId: string, userId: string, input: Parameters<AccountCredentialsService['importCookieAccount']>[2]) {
    return this.credentials.importCookieAccount(workspaceId, userId, input);
  }

  configureReadSession(workspaceId: string, accountId: string, input: Parameters<AccountCredentialsService['configureReadSession']>[2]) {
    return this.credentials.configureReadSession(workspaceId, accountId, input);
  }
}
