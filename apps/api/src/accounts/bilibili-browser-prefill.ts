export type BilibiliBrowserDraft = {
  taskId: string;
  kind: 'article' | 'video';
  title: string;
  body: string;
  tags: string[];
  summary?: string;
  imagePaths: string[];
  videoPath?: string;
};

export type BrowserDraftPrefillResult = {
  targetUrl: string;
  filled: string[];
  manualSteps: string[];
};

export type BrowserPublishedCapture = {
  taskId: string;
  detectedUrl: string;
  detectedId: string | null;
  detectedAt: string;
};

type LocatorLike = {
  first(): LocatorLike;
  waitFor(options?: { state?: 'attached' | 'visible'; timeout?: number }): Promise<void>;
  fill(value: string, options?: { timeout?: number }): Promise<void>;
  press(key: string, options?: { timeout?: number }): Promise<void>;
  setInputFiles(files: string | string[], options?: { timeout?: number }): Promise<void>;
};

type FrameLike = {
  locator?(selector: string): LocatorLike;
};

export type PrefillPageLike = {
  goto(url: string, options?: { waitUntil?: 'domcontentloaded' | 'load'; timeout?: number }): Promise<unknown>;
  locator?(selector: string): LocatorLike;
  frames?(): FrameLike[];
  waitForTimeout?(ms: number): Promise<void>;
};

export const BILIBILI_VIDEO_UPLOAD_URL = 'https://member.bilibili.com/platform/upload/video/frame';
// 旧地址 upload/text/edit 会 302 到 new-edit，直接使用新地址少一次跳转。
export const BILIBILI_ARTICLE_EDIT_URL = 'https://member.bilibili.com/platform/upload/text/new-edit';

// 单次探测足够短：真正的等待交给 waitForEditor 的轮询，避免每个失效选择器都空等数秒。
const PROBE_TIMEOUT_MS = 800;
const EDITOR_READY_TIMEOUT_MS = 20_000;
const VIDEO_READY_TIMEOUT_MS = 25_000;

export function extractBilibiliPublishedWork(rawUrl: string): { detectedUrl: string; detectedId: string | null } | null {
  if (!URL.canParse(rawUrl)) return null;
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:' || (parsed.hostname !== 'bilibili.com' && !parsed.hostname.endsWith('.bilibili.com'))) {
    return null;
  }

  const videoMatch = /^\/video\/(BV[0-9A-Za-z]{6,32}|av\d{1,16})\/?$/i.exec(parsed.pathname);
  if (videoMatch?.[1]) {
    const id = videoMatch[1];
    return { detectedUrl: `https://www.bilibili.com/video/${id}`, detectedId: id };
  }

  const articleMatch = /^\/read\/cv(\d{1,20})\/?$/i.exec(parsed.pathname);
  if (articleMatch?.[1]) {
    const id = articleMatch[1];
    return { detectedUrl: `https://www.bilibili.com/read/cv${id}`, detectedId: id };
  }

  const bvid = parsed.searchParams.get('bvid')?.trim();
  if (bvid && /^BV[0-9A-Za-z]{6,32}$/.test(bvid)) {
    return { detectedUrl: `https://www.bilibili.com/video/${bvid}`, detectedId: bvid };
  }
  const cvid = parsed.searchParams.get('cvid')?.trim();
  if (cvid && /^[1-9]\d{0,19}$/.test(cvid)) {
    return { detectedUrl: `https://www.bilibili.com/read/cv${cvid}`, detectedId: cvid };
  }
  const aid = parsed.searchParams.get('aid')?.trim();
  if (aid && /^[1-9]\d{0,19}$/.test(aid)) {
    return { detectedUrl: `https://www.bilibili.com/video/av${aid}`, detectedId: `av${aid}` };
  }
  return null;
}

function rootsOf(page: PrefillPageLike): FrameLike[] {
  return [page, ...(typeof page.frames === 'function' ? page.frames() : [])];
}

/**
 * 并行探测所有 (frame × selector) 组合，命中即返回，整体耗时只等于单次探测超时。
 * 串行探测会把 5 个 frame × 4 个选择器放大成 16 秒，这是此前预填要等一分钟的主因。
 */
async function locate(root: FrameLike, selector: string, timeoutMs: number): Promise<LocatorLike | null> {
  if (typeof root.locator !== 'function') return null;
  try {
    const target = root.locator(selector).first();
    await target.waitFor({ state: 'attached', timeout: timeoutMs });
    return target;
  } catch {
    return null;
  }
}

async function findAttached(roots: readonly FrameLike[], selectors: readonly string[],
  timeoutMs = PROBE_TIMEOUT_MS): Promise<{ root: FrameLike; target: LocatorLike } | null> {
  const candidates = roots.flatMap((root) => selectors.map((selector) => ({ root, selector })));
  const hits = await Promise.all(candidates.map(async ({ root, selector }) => ({
    root, target: await locate(root, selector, timeoutMs),
  })));
  const found = hits.find((hit) => hit.target !== null);
  return found?.target ? { root: found.root, target: found.target } : null;
}

/**
 * 投稿页的编辑器挂在同源 iframe 里，且 domcontentloaded 之后才挂载。
 * 每轮都重新解析 frame 列表，避免使用早已失效的旧 frame 句柄。
 */
async function waitForEditor(page: PrefillPageLike, markers: readonly string[], timeoutMs: number): Promise<FrameLike[]> {
  const deadline = Date.now() + timeoutMs;
  for (let round = 0; round < 80; round += 1) {
    const current = rootsOf(page);
    if (await findAttached(current, markers, 500)) return current;
    if (Date.now() >= deadline || typeof page.waitForTimeout !== 'function') break;
    await page.waitForTimeout(250);
  }
  return rootsOf(page);
}

async function tryFill(roots: readonly FrameLike[], selectors: readonly string[], value: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
  if (!value) return false;
  const hit = await findAttached(roots, selectors, timeoutMs);
  if (!hit?.target) return false;
  try {
    await hit.target.fill(value, { timeout: timeoutMs });
    return true;
  } catch {
    // Keep fallback intact if a particular element is readonly or detached.
    return false;
  }
}

async function tryFillTags(roots: readonly FrameLike[], selectors: readonly string[], tags: readonly string[]): Promise<boolean> {
  const clean = tags.map((tag) => tag.trim()).filter(Boolean).slice(0, 10);
  if (!clean.length) return false;
  const hit = await findAttached(roots, selectors);
  if (!hit?.target) return false;
  try {
    for (const tag of clean) {
      await hit.target.fill(tag, { timeout: 1_000 });
      await hit.target.press('Enter', { timeout: 1_000 });
    }
    return true;
  } catch {
    // Ignore partial tag input failure; operator can adjust tags before clicking publish.
    return false;
  }
}

async function trySetFiles(roots: readonly FrameLike[], selectors: readonly string[], files: string | string[], timeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
  if ((Array.isArray(files) && files.length === 0) || (!Array.isArray(files) && !files)) return false;
  const hit = await findAttached(roots, selectors, timeoutMs);
  if (!hit?.target) return false;
  try {
    await hit.target.setInputFiles(files, { timeout: timeoutMs });
    return true;
  } catch {
    // Ignore if file input rejects programmatic attachment.
    return false;
  }
}

const ARTICLE_TITLE_SELECTORS = ['textarea.title-input__inner', 'textarea[placeholder*="标题"]', 'input[placeholder*="标题"]', '.article-title textarea'] as const;
const ARTICLE_BODY_SELECTORS = ['.ProseMirror[contenteditable="true"]', '.ql-editor[contenteditable="true"]', '[contenteditable="true"]'] as const;
const VIDEO_TITLE_SELECTORS = ['input[placeholder*="标题"]', 'input[placeholder*="清晰明了"]', '.video-title input', 'input[maxlength="80"]'] as const;
const VIDEO_TAG_SELECTORS = ['input[placeholder*="回车"]', 'input[placeholder*="标签"]', '.tag-input input'] as const;
const VIDEO_DESC_SELECTORS = ['div[contenteditable="true"][data-placeholder*="简介"]', 'textarea[placeholder*="简介"]', '.ql-editor[contenteditable="true"]'] as const;

function topicSuffix(tags: readonly string[]): string {
  const clean = tags.map((tag) => tag.trim()).filter(Boolean).slice(0, 10);
  return clean.map((tag) => `#${tag}#`).join(' ');
}

/**
 * 导航至 B 站创作中心对应投稿页，按最佳努力自动预填稿件字段与本地素材。
 * 绝不自动点击最终发布/提交按钮，也不绕过验证码或平台安全校验。
 */
export async function prefillBilibiliDraft(page: PrefillPageLike, draft: BilibiliBrowserDraft): Promise<BrowserDraftPrefillResult> {
  const targetUrl = draft.kind === 'video' ? BILIBILI_VIDEO_UPLOAD_URL : BILIBILI_ARTICLE_EDIT_URL;
  await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 15_000 });
  const filled: string[] = [];
  const manualSteps: string[] = [];

  if (typeof page.locator !== 'function') {
    manualSteps.push('请在打开的投稿页面参考下方已审交接包完成填写并手动提交发布');
    return { targetUrl, filled, manualSteps };
  }

  if (draft.kind === 'video') {
    let formReady = false;
    if (draft.videoPath) {
      const uploadRoots = await waitForEditor(page, ['input[type="file"][accept*="mp4"]', 'input[type="file"]'], EDITOR_READY_TIMEOUT_MS);
      const uploaded = await trySetFiles(
        uploadRoots,
        ['input[type="file"][accept*="mp4"]', 'input[type="file"][accept*="video"]', '.bcc-upload input[type="file"]', 'input[type="file"]'],
        draft.videoPath,
        3_500,
      );
      // 选中文件不等于上传成功：B 站会在上传被拒时停留在选择页，所以以「标题输入框出现」作为表单就绪信号。
      if (uploaded) {
        const formRoots = await waitForEditor(page, VIDEO_TITLE_SELECTORS, VIDEO_READY_TIMEOUT_MS);
        formReady = Boolean(await findAttached(formRoots, VIDEO_TITLE_SELECTORS));
      }
      if (formReady) {
        filled.push('视频文件（已加入上传队列）');
        await page.waitForTimeout?.(800);
      } else if (uploaded) {
        manualSteps.push('视频上传未在浏览器内确认成功（可能被平台拒绝或仍在转码），请手动选择文件并等待上传完成');
      } else {
        manualSteps.push('未能自动选中视频上传框，请手动选择已下载的视频文件');
      }
    }

    const roots = rootsOf(page);
    const title = [...draft.title.trim()].slice(0, 80).join('');
    if (await tryFill(roots, VIDEO_TITLE_SELECTORS, title)) {
      filled.push('视频标题');
    } else if (title) {
      manualSteps.push('请手动填写视频标题');
    }

    if (await tryFillTags(roots, VIDEO_TAG_SELECTORS, draft.tags)) {
      filled.push('视频标签');
    } else if (draft.tags.length > 0) {
      manualSteps.push('请手动添加视频标签');
    }

    const desc = [...draft.body.trim()].slice(0, 2000).join('');
    if (await tryFill(roots, VIDEO_DESC_SELECTORS, desc)) {
      filled.push('视频简介');
    } else if (desc) {
      manualSteps.push('请手动粘贴视频简介');
    }

    if (draft.imagePaths[0]) {
      if (await trySetFiles(roots, ['input[type="file"][accept*="image"]'], draft.imagePaths[0])) {
        filled.push('视频封面');
      } else {
        manualSteps.push('请手动上传视频封面图片');
      }
    }

    manualSteps.push('请在浏览器中确认分区、等待视频转码与预览无误后，手动点击「立即投稿」');
    return { targetUrl, filled, manualSteps };
  }

  const roots = await waitForEditor(page, [...ARTICLE_TITLE_SELECTORS.slice(0, 2), ...ARTICLE_BODY_SELECTORS.slice(0, 1)], EDITOR_READY_TIMEOUT_MS);

  const title = [...draft.title.trim()].slice(0, 40).join('');
  if (await tryFill(roots, ARTICLE_TITLE_SELECTORS, title)) {
    filled.push('专栏标题');
  } else if (title) {
    manualSteps.push('请手动填写专栏标题');
  }

  // 新版专栏编辑器取消了独立的标签输入框，标签在正文里以 #话题# 的形式输入，平台会自动转成话题链接。
  const topics = topicSuffix(draft.tags);
  const body = [draft.body.trim(), topics].filter(Boolean).join('\n\n');
  const bodyFilled = await tryFill(roots, ARTICLE_BODY_SELECTORS, body, 3_000);
  if (bodyFilled) {
    filled.push('专栏正文');
    if (topics) filled.push('专栏话题标签（正文内 #话题#）');
  } else {
    if (draft.body.trim()) manualSteps.push('请手动粘贴专栏正文');
    if (topics) manualSteps.push('请在正文中输入 #话题# 添加标签');
  }

  if (draft.summary?.trim()) {
    manualSteps.push('新版专栏编辑器已取消「摘要」字段，平台自动截取正文开头，交接包中的摘要无需再填');
  }

  if (draft.imagePaths.length > 0) {
    manualSteps.push('专栏正文图片需在编辑器内插入：请从下方交接包下载图片后，在正文对应位置上传或粘贴');
  }

  manualSteps.push('请在浏览器中核对专栏分类与排版、处理可能出现的安全验证后，手动点击「发布」');
  return { targetUrl, filled, manualSteps };
}
