import type { APIRequestContext } from 'playwright-core';
import type { PublishReceipt } from '@matrixark/adapters';

export type BrowserStatusTarget = { taskId: string; remoteId: string; kind: 'video' | 'article' };
export type BrowserStatusResult = { taskId: string; receipt?: PublishReceipt; error?: string };
type RecordData = Record<string, unknown>;
const record = (value: unknown): RecordData | undefined => value !== null && typeof value === 'object' && !Array.isArray(value)
  ? value as RecordData : undefined;
const positiveId = (value: unknown) => typeof value === 'number' && !Number.isSafeInteger(value) ? ''
  : /^[1-9]\d{0,19}$/u.test(String(value ?? '')) ? String(value) : '';

function matches(row: RecordData, target: BrowserStatusTarget) {
  if (target.kind === 'article') return positiveId(row.id) === target.remoteId;
  return row.bvid === target.remoteId || positiveId(row.aid) === target.remoteId.replace(/^av/u, '');
}

/** Only GETs account-owned archive lists and public details; never submits, edits or refreshes credentials. */
export async function readBilibiliPublicationStatuses(request: Pick<APIRequestContext, 'get'>, expectedUid: string,
  targets: readonly BrowserStatusTarget[]): Promise<BrowserStatusResult[]> {
  const deadline = Date.now() + 60_000;
  async function get(url: string, params: Record<string, string | number>, anonymous = false) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('状态查询超时，请稍后核对');
    let response;
    try {
      response = await request.get(url, { params, timeout: Math.min(8_000, remaining), maxRedirects: 0,
        headers: { referer: 'https://member.bilibili.com/', ...(anonymous && { cookie: '' }) } });
      const body = record(await response.json());
      if (!response.ok() || body?.code !== 0 || !record(body.data)) throw new Error('invalid_response');
      return record(body.data)!;
    } catch {
      throw new Error('平台状态暂不可读取，请检查登录、安全验证或网络后重试');
    } finally { await response?.dispose().catch(() => undefined); }
  }

  const found = new Map<string, { row: RecordData; group: number }[]>();
  const errors = new Map<string, string>();
  for (const kind of ['video', 'article'] as const) {
    const wanted = targets.filter(target => target.kind === kind && !target.remoteId.startsWith('opus:'));
    if (!wanted.length) continue;
    try {
      for (const group of [1, 2, 3]) {
        // shortcut: inspect at most 150 entries per status bucket; older unmatched work requires manual verification.
        for (let pn = 1; pn <= 3; pn++) {
          const data = kind === 'video'
            ? await get('https://member.bilibili.com/x/web/archives', {
              status: ['', 'is_pubing', 'pubed', 'not_pubed'][group]!, pn, ps: 50, coop: 1, interactive: 1,
            })
            : await get('https://api.bilibili.com/x/article/creative/article/list', { group, sort: 1, pn, ps: 50, mobi_app: 'pc' });
          const rows = kind === 'video' ? data.arc_audits : data.articles;
          if (!Array.isArray(rows)) throw new Error('稿件列表格式发生变化，请人工核对');
          for (const item of rows) {
            const wrapper = record(item);
            const row = kind === 'video' ? record(wrapper?.Archive) ?? record(wrapper?.archive) : wrapper;
            if (!row) continue;
            for (const target of wanted.filter(target => matches(row, target))) {
              const entries = found.get(target.taskId) ?? [];
              if (!entries.some(entry => entry.group === group)) entries.push({ row, group });
              found.set(target.taskId, entries);
            }
          }
          if (rows.length < 50) break;
        }
      }
    } catch (error) {
      for (const target of wanted) errors.set(target.taskId, error instanceof Error ? error.message : '状态查询暂不可用');
    }
  }

  const opusTargets = targets.filter(target => target.kind === 'article' && target.remoteId.startsWith('opus:'));
  if (opusTargets.length) {
    try {
      // 与创作中心新版图文管理一致；不按标题或发表时间猜测作品归属。
      for (let pn = 1; pn <= 3; pn++) {
        const data = await get('https://api.bilibili.com/x/polymer/web-dynamic/v1/opus/creationlist', {
          ps: 50, pn, classification_type: 0, creation_type: 0,
        });
        if (!Array.isArray(data.items)) throw new Error('图文稿件列表格式发生变化，请人工核对');
        for (const item of data.items) {
          const row = record(item), filter = record(row?.filter_group);
          if (!row || !filter || ![1, 2, 3].includes(Number(filter.filter_type))) continue;
          for (const target of opusTargets.filter(target => positiveId(row.dyn_id) === target.remoteId.slice(5))) {
            const entries = found.get(target.taskId) ?? [];
            entries.push({ row, group: Number(filter.filter_type) });
            found.set(target.taskId, entries);
          }
        }
        if (data.has_more === false || data.items.length < 50) break;
      }
    } catch (error) {
      for (const target of opusTargets) errors.set(target.taskId, error instanceof Error ? error.message : '图文状态查询暂不可用');
    }
  }

  const results: BrowserStatusResult[] = [];
  const fail = (taskId: string, error: string) => results.push({ taskId, error });
  for (const target of targets) {
    const entries = found.get(target.taskId) ?? [];
    if (errors.has(target.taskId) || entries.length !== 1) {
      results.push({ taskId: target.taskId, error: errors.get(target.taskId)
        ?? (entries.length ? '稿件状态信息不一致，请稍后核对' : '未在已查询的稿件列表中找到作品号，请人工核对') });
      continue;
    }
    const { row, group } = entries[0]!;
    const isOpus = target.remoteId.startsWith('opus:');
    const owner = row.uid ?? row.mid ?? record(row.author)?.mid;
    if (isOpus && positiveId(owner) !== expectedUid) { fail(target.taskId, '图文账号与任务账号不一致，请人工核对'); continue; }
    if (owner !== undefined && positiveId(owner) !== expectedUid) { fail(target.taskId, '稿件账号与任务账号不一致，请人工核对'); continue; }
    const url = isOpus ? `https://www.bilibili.com/opus/${target.remoteId.slice(5)}` : target.kind === 'article' ? `https://www.bilibili.com/read/cv${target.remoteId}`
      : `https://www.bilibili.com/video/${typeof row.bvid === 'string' && /^BV[0-9A-Za-z]{6,32}$/u.test(row.bvid) ? row.bvid : `av${positiveId(row.aid)}`}`;
    const receipt: PublishReceipt = { status: 'under_review', remoteId: target.remoteId, remoteUrl: url,
      message: '创作中心显示稿件处理中，尚未确认公开发布' };
    if (group === 1 || (isOpus && String(record(row.filter_group)?.timing_waiting_pub) === '1')) {
      results.push({ taskId: target.taskId, receipt }); continue;
    }
    if (group === 3) {
      const reason = String(record(row.filter_group)?.reason ?? row.reject_reason ?? row.reason ?? row.state_desc ?? '').replace(/[\r\n\t]/gu, ' ').slice(0, 300);
      // The video's not_pubed bucket also includes drafts/deleted work; only explicit rejection is final.
      if (target.kind === 'video' && !/审核.*(?:不通过|未通过|失败)|转码失败|投稿失败/u.test(reason)) {
        fail(target.taskId, '稿件未公开，但平台未给出明确审核失败结论，请人工核对'); continue;
      }
      results.push({ taskId: target.taskId, receipt: { ...receipt, status: 'failed',
        message: `创作中心显示稿件未通过${reason ? `：${reason}` : '，请到平台查看原因'}；保留原作品号，不自动重投` } });
      continue;
    }
    try {
      if (isOpus) {
        // 匿名详情必须可见，不能把作者登录后可读的私密稿当作公开发表。
        const data = await get('https://api.bilibili.com/x/polymer/web-dynamic/v1/detail', { id: target.remoteId.slice(5) }, true);
        const item = record(data.item), author = record(record(item?.modules)?.module_author);
        const publishedAt = Number(positiveId(author?.pub_ts));
        if (positiveId(item?.id_str) !== target.remoteId.slice(5) || positiveId(author?.mid) !== expectedUid
          || item?.visible !== true || !Number.isSafeInteger(publishedAt)
          || publishedAt <= 0 || publishedAt * 1000 > Date.now()) {
          fail(target.taskId, '平台尚未提供与账号及作品号一致的公开图文证据，请稍后核对'); continue;
        }
        results.push({ taskId: target.taskId, receipt: { ...receipt, status: 'published',
          platformPublishedAt: new Date(publishedAt * 1000).toISOString(), message: '已核对创作中心及匿名公开图文详情，确认发表' } });
        continue;
      }
      const data = target.kind === 'video'
        ? await get('https://api.bilibili.com/x/web-interface/view', /^BV/u.test(target.remoteId)
          ? { bvid: target.remoteId } : { aid: target.remoteId.replace(/^av/u, '') })
        : await get('https://api.bilibili.com/x/article/view', { id: target.remoteId });
      const authorUid = positiveId(record(data.owner)?.mid ?? record(data.author)?.mid);
      const publishedAt = target.kind === 'video' ? data.pubdate : data.publish_time;
      const visible = target.kind === 'video' ? data.state === 0 : data.private_pub === 0;
      if (!matches(data, target) || authorUid !== expectedUid || !visible
        || typeof publishedAt !== 'number' || !Number.isSafeInteger(publishedAt) || publishedAt <= 0
        || publishedAt * 1000 > Date.now()) {
        fail(target.taskId, '平台尚未提供与账号及作品号一致的公开发表证据，请稍后核对'); continue;
      }
      results.push({ taskId: target.taskId, receipt: { ...receipt, status: 'published',
        platformPublishedAt: new Date(publishedAt * 1000).toISOString(), message: '已核对创作中心及公开作品详情，确认发表' } });
    } catch (error) { fail(target.taskId, error instanceof Error ? error.message : '状态查询暂不可用'); }
  }
  return results;
}
