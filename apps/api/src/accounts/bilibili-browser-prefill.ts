import { PLATFORM_TAGS } from '@matrixark/shared';

export type BilibiliBrowserDraft = {
  taskId: string;
  kind: 'article' | 'video';
  title: string;
  body: string;
  tags: string[];
  summary?: string;
  imagePaths: string[];
  coverImageIndex?: number;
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

/** 浏览器自动投稿的结果，结构对齐发布回执。 */
export type BrowserPublishResult = {
  status: 'submitted' | 'under_review' | 'published' | 'failed' | 'unknown';
  remoteId?: string;
  remoteUrl?: string;
  message?: string;
};

export type BrowserPublishOptions = {
  /** 点击前最后一次确认（租约是否仍有效）；返回 false 时不再提交。 */
  beforeSubmit?: () => Promise<boolean>;
  /** 视频上传等待上限，默认 15 分钟。 */
  timeoutMs?: number;
};

type LocatorLike = {
  first(): LocatorLike;
  waitFor(options?: { state?: 'attached' | 'visible'; timeout?: number }): Promise<void>;
  fill(value: string, options?: { timeout?: number }): Promise<void>;
  press(key: string, options?: { timeout?: number }): Promise<void>;
  setInputFiles(files: string | string[], options?: { timeout?: number }): Promise<void>;
  click?(options?: { timeout?: number }): Promise<void>;
  innerText?(options?: { timeout?: number }): Promise<string>;
  isVisible?(): Promise<boolean>;
  getAttribute?(name: string): Promise<string | null>;
  inputValue?(options?: { timeout?: number }): Promise<string>;
  evaluate?(expression: (element: any, argument: any) => unknown, argument?: unknown): Promise<unknown>;
};

type FrameLike = {
  locator?(selector: string): LocatorLike;
};

type ResponseLike = {
  url(): string;
  request(): { method(): string };
  status(): number;
  json(): Promise<unknown>;
};

export type PrefillPageLike = {
  goto(url: string, options?: { waitUntil?: 'domcontentloaded' | 'load'; timeout?: number }): Promise<unknown>;
  locator?(selector: string): LocatorLike;
  frames?(): FrameLike[];
  waitForTimeout?(ms: number): Promise<void>;
  url?(): string;
  on?(event: 'response', handler: (response: ResponseLike) => void): unknown;
  off?(event: 'response', handler: (response: ResponseLike) => void): unknown;
  waitForEvent?(event: 'filechooser', options: { timeout: number }): Promise<{
    setFiles(files: string[], options?: { timeout?: number }): Promise<void>;
  }>;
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

  const opusMatch = /^\/opus\/([1-9]\d{0,19})\/?$/u.exec(parsed.pathname);
  if (opusMatch?.[1]) return { detectedUrl: `https://www.bilibili.com/opus/${opusMatch[1]}`, detectedId: `opus:${opusMatch[1]}` };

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

/**
 * 并行探测所有 (frame × selector) 组合；串行探测会把 5 个 frame × 4 个选择器
 * 放大成十几秒。未命中的组合都要等满 timeout，所以整体耗时等于一次探测超时。
 */
async function findAttached(roots: readonly FrameLike[], selectors: readonly string[],
  timeoutMs = PROBE_TIMEOUT_MS): Promise<LocatorLike | null> {
  const hits = await Promise.all(roots.flatMap((root) => selectors.map(
    (selector) => locate(root, selector, timeoutMs),
  )));
  return hits.find((hit) => hit !== null) ?? null;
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
  const target = await findAttached(roots, selectors, timeoutMs);
  if (!target) return false;
  try {
    await target.fill(value, { timeout: timeoutMs });
    return true;
  } catch {
    // Keep fallback intact if a particular element is readonly or detached.
    return false;
  }
}

async function tryFillTags(roots: readonly FrameLike[], selectors: readonly string[], tags: readonly string[]): Promise<boolean> {
  const clean = tags.map((tag) => tag.trim()).filter(Boolean).slice(0, PLATFORM_TAGS.maxCount);
  if (!clean.length) return false;
  const target = await findAttached(roots, selectors);
  if (!target) return false;
  try {
    for (const tag of clean) {
      await target.fill(tag, { timeout: 1_000 });
      await target.press('Enter', { timeout: 1_000 });
    }
    return true;
  } catch {
    // Ignore partial tag input failure; operator can adjust tags before clicking publish.
    return false;
  }
}

async function trySetFiles(roots: readonly FrameLike[], selectors: readonly string[], files: string | string[], timeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
  if ((Array.isArray(files) && files.length === 0) || (!Array.isArray(files) && !files)) return false;
  const target = await findAttached(roots, selectors, timeoutMs);
  if (!target) return false;
  try {
    await target.setInputFiles(files, { timeout: timeoutMs });
    return true;
  } catch {
    // Ignore if file input rejects programmatic attachment.
    return false;
  }
}

const VIDEO_SUBMIT_SELECTORS = ['.submit-container .submit-add', 'span.submit-add',
  "button:has-text('立即投稿')", "div[role='button']:has-text('立即投稿')"] as const;
const ARTICLE_PUBLISH_SELECTORS = ['.submit-container .submit-add', 'span.submit-add',
  'button:text-is("发布")', 'div[role="button"]:text-is("发布")'] as const;
const UPLOAD_STATUS_SELECTORS = ['.upload-queue .file-item .file-item-content-status-text',
  '.file-item-content-status-text', '.file-block-status-text'] as const;
// 提交成功、页面校验失败、需要人工验证，三类文案互斥。
const SUBMIT_SUCCESS_TEXT = ['稿件投递成功', '投稿成功', '已提交审核', '发布成功'] as const;
const SUBMIT_FORM_ERRORS = ['请先上传封面', '请上传封面', '请选择分区', '请添加标签', '请填写标签',
  '请选择创作声明', '请填写标题'] as const;
const SUBMIT_VERIFY_TEXT = ['安全验证', '请完成验证', '拖动滑块', '极验', '验证码', '人机校验'] as const;

const ARTICLE_TITLE_SELECTORS = ['textarea.title-input__inner', 'textarea[placeholder*="标题"]', 'input[placeholder*="标题"]', '.article-title textarea'] as const;
const ARTICLE_BODY_SELECTORS = ['.ProseMirror[contenteditable="true"]', '.ql-editor[contenteditable="true"]', '[contenteditable="true"]'] as const;
const VIDEO_TITLE_SELECTORS = ['input[placeholder*="标题"]', 'input[placeholder*="清晰明了"]', '.video-title input', 'input[maxlength="80"]'] as const;
const VIDEO_TAG_SELECTORS = ['input[placeholder*="回车"]', 'input[placeholder*="标签"]', '.tag-input input'] as const;
const VIDEO_DESC_SELECTORS = ['div[contenteditable="true"][data-placeholder*="简介"]', 'textarea[placeholder*="简介"]', '.ql-editor[contenteditable="true"]'] as const;

function topicSuffix(tags: readonly string[]): string {
  const clean = tags.map((tag) => tag.trim()).filter(Boolean).slice(0, PLATFORM_TAGS.maxCount);
  return clean.map((tag) => `#${tag}#`).join(' ');
}

// 使用编辑器事务写入段落；直接 fill(contenteditable) 会把换行塞进同一个文本节点。
const writeArticle = (element: any, text: string) => {
  const editor = element.editor;
  if (!editor?.commands?.setContent) return false;
  return editor.commands.setContent({ type: 'doc', content: text.split('\n').map(line => ({
    type: 'paragraph', ...(line ? { content: [{ type: 'text', text: line }] } : {})
  })) }, true);
};
const readArticle = (element: any) => {
  const editor = element.editor;
  if (!editor?.getJSON) return null;
  const doc = editor.getJSON(), images: ArticleState['images'] = [];
  const textOf = (node: any): string => node.type === 'text' ? node.text || '' : node.type === 'hardBreak' ? '\n'
    : (node.content || []).map(textOf).join('');
  const walk = (node: any) => {
    if (['image', 'enhancedImage'].includes(node.type)) images.push({
      status: node.attrs?.status ?? 1, url: node.attrs?.['data-url'] || node.attrs?.src || '',
      message: typeof node.attrs?.message === 'string' ? node.attrs.message : ''
    });
    (node.content || []).forEach(walk);
  };
  walk(doc);
  return { text: (doc.content || []).filter((node: any) => node.type === 'paragraph').map(textOf).join('\n').trim(), images };
};
type ArticleState = { text: string; images: { status: number; url: string; message: string }[] };
const uploadedImage = (url: string) => {
  try { const parsed = new URL(url); return ['http:', 'https:'].includes(parsed.protocol)
    && parsed.hostname.endsWith('.hdslb.com') && parsed.pathname.startsWith('/bfs/'); } catch { return false; }
};

async function articleState(editor: LocatorLike): Promise<ArticleState | null> {
  return editor.evaluate ? await editor.evaluate(readArticle) as ArticleState | null : null;
}

// 只移除本轮失败占位，保留已上传的图片、顺序和正文；上传结果不明时禁止重传。
const removeFailedArticleImage = (element: any, { index, uploaded }: { index: number; uploaded: string[] }) => {
  const editor = element.editor, images: { node: any; position: number }[] = [];
  if (!editor?.state?.doc || !editor.view) return false;
  editor.state.doc.descendants((node: any, position: number) => {
    if (['image', 'enhancedImage'].includes(node.type.name)) images.push({ node, position });
  });
  const failed = images[index];
  if (!failed || images.length !== index + 1 || failed.node.attrs.status !== 2
    || images.slice(0, index).some(({ node }, i) => node.attrs.status !== 1
      || (node.attrs['data-url'] || node.attrs.src || '') !== uploaded[i])) return false;
  editor.view.dispatch(editor.state.tr.delete(failed.position, failed.position + failed.node.nodeSize));
  return true;
};

async function prepareArticleImages(page: PrefillPageLike, roots: FrameLike[], editor: LocatorLike,
  draft: BilibiliBrowserDraft): Promise<string | null> {
  try {
    if (!page.waitForEvent || !editor.evaluate) return '投稿页不支持可靠的图片上传，请人工插入后核对';
    for (let index = 0; index < draft.imagePaths.length; index++) {
      const toolbar = await findClickable(roots, ['eva3-toolbar-image']);
      if (!toolbar?.click) return '未找到正文图片上传工具，请人工处理';
      let ready = false, polls = 120;
      for (let attempt = 0; attempt < 3 && !ready; attempt++) {
        await editor.evaluate(element => element.editor.commands.focus('end'));
        // 必须先接住临时文件框；B 站选择文件后立即移除 input，不能靠固定 input 选择器。
        const chooser = page.waitForEvent('filechooser', { timeout: 5_000 });
        void chooser.catch(() => undefined);
        await toolbar.click({ timeout: 3_000 });
        await (await chooser).setFiles([draft.imagePaths[index]!], { timeout: 10_000 });
        while (polls-- > 0) {
          const state = await articleState(editor);
          if (!state) return '无法读取正文图片上传状态，未继续投稿';
          const failed = state.images.find(image => image.status === 2);
          if (failed) {
            const message = failed.message.replace(/\s+/gu, ' ').trim().slice(0, 300);
            const error = `第 ${index + 1} 张正文图片上传失败${message ? `（${message}）` : ''}，请人工核对`;
            if (attempt === 2 || polls <= 0
              || /验证码|captcha|滑块|安全验证|人机|风险校验|登录|授权|不支持|格式|大小|尺寸|分辨率|上限|最多|超出|违规|限制|文件损坏/iu.test(message)
              || !await editor.evaluate(removeFailedArticleImage, {
                index, uploaded: state.images.slice(0, index).map(image => image.url),
              })) return error;
            await page.waitForTimeout?.(1_000);
            break;
          }
          if (state.images.length === index + 1 && state.images.every(image => image.status === 1 && uploadedImage(image.url))) {
            ready = true; break;
          }
          await page.waitForTimeout?.(500);
        }
        if (polls <= 0 && !ready) break;
      }
      if (!ready) return `第 ${index + 1} 张正文图片上传未完成，已停止准备投稿`;
    }
    if (draft.coverImageIndex !== undefined) {
      const toggle = await findClickable(roots, ['.form-item:has(.cover-video-tip) .vui_switch--switch']);
      if (!toggle?.click || !toggle.getAttribute) return '未找到自定义封面设置，请人工核对';
      if (await toggle.getAttribute('aria-checked') !== 'true') await toggle.click();
      for (const selector of ['.select-cover .upload-button', 'text="正文内选择"',
        `.select-img--item:nth-child(${draft.coverImageIndex + 1})`, 'button:text-is("下一步")', 'button:text-is("确定")']) {
        const target = await findClickable(roots, [selector]);
        if (!target?.click) return '封面选择或裁剪未完成，请人工核对';
        await target.click({ timeout: 3_000 });
      }
      const cover = await findAttached(roots, ['.selected-cover img'], 10_000);
      const src = await cover?.getAttribute?.('src');
      if (!src || !uploadedImage(src.startsWith('//') ? `https:${src}` : src)) return '封面上传未完成，请人工核对';
    }
    return null;
  } catch { return '正文图片或封面准备失败，未继续投稿，请检查浏览器中的提示'; }
}

async function verifyArticle(page: PrefillPageLike, draft: BilibiliBrowserDraft): Promise<string | null> {
  const roots = rootsOf(page), editor = await findAttached(roots, ARTICLE_BODY_SELECTORS);
  if (!editor) return null;
  const state = await articleState(editor);
  if (!state) return null;
  const expected = [draft.body.trim(), topicSuffix(draft.tags)].filter(Boolean).join('\n\n').replace(/\r\n?/gu, '\n');
  const title = await findAttached(roots, ARTICLE_TITLE_SELECTORS);
  if (!title?.inputValue || await title.inputValue() !== draft.title.trim() || state.text !== expected) return null;
  if (state.images.length !== draft.imagePaths.length
    || !state.images.every(image => image.status === 1 && uploadedImage(image.url))) return null;
  const cover = await findAttached(roots, ['.selected-cover img']);
  const coverUrl = await cover?.getAttribute?.('src') ?? '';
  if (draft.coverImageIndex !== undefined && !uploadedImage(coverUrl.startsWith('//') ? `https:${coverUrl}` : coverUrl)) return null;
  return JSON.stringify({ images: state.images.map(image => image.url), coverUrl });
}

/**
 * 导航至 B 站创作中心对应投稿页，按最佳努力自动预填稿件字段与本地素材。
 * 绝不自动点击最终发布/提交按钮，也不绕过验证码或平台安全校验。
 */
export async function prefillBilibiliDraft(page: PrefillPageLike, draft: BilibiliBrowserDraft,
  options: { submitHint?: boolean } = {}): Promise<BrowserDraftPrefillResult> {
  const targetUrl = draft.kind === 'video' ? BILIBILI_VIDEO_UPLOAD_URL : BILIBILI_ARTICLE_EDIT_URL;
  await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 15_000 });
  const filled: string[] = [];
  const manualSteps: string[] = [];

  if (typeof page.locator !== 'function') {
    if (options.submitHint !== false) manualSteps.push('请在打开的投稿页面参考下方已审交接包完成填写并手动提交发布');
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

    const videoCover = draft.imagePaths[draft.coverImageIndex ?? 0];
    if (videoCover) {
      if (await trySetFiles(roots, ['input[type="file"][accept*="image"]'], videoCover)) {
        filled.push('视频封面');
      } else {
        manualSteps.push('请手动上传视频封面图片');
      }
    }

    if (options.submitHint !== false) manualSteps.push('请在浏览器中确认分区、等待视频转码与预览无误后，手动点击「立即投稿」');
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
  const body = [draft.body.trim(), topics].filter(Boolean).join('\n\n').replace(/\r\n?/gu, '\n');
  const editor = await findAttached(roots, ARTICLE_BODY_SELECTORS);
  let bodyFilled = false;
  if (editor?.evaluate) {
    try { bodyFilled = await editor.evaluate(writeArticle, body) === true; } catch { /* 旧编辑器保留纯文字回退。 */ }
  }
  if (!bodyFilled) bodyFilled = await tryFill(roots, ARTICLE_BODY_SELECTORS, body, 3_000);
  if (bodyFilled) {
    filled.push('专栏正文');
    if (topics) filled.push('专栏话题标签（正文内 #话题#）');
  } else {
    if (draft.body.trim()) manualSteps.push('请手动粘贴专栏正文');
    if (topics) manualSteps.push('请在正文中输入 #话题# 添加标签');
  }

  if (draft.summary?.trim() && options.submitHint !== false) {
    manualSteps.push('新版专栏编辑器已取消「摘要」字段，平台自动截取正文开头，交接包中的摘要无需再填');
  }

  if (draft.imagePaths.length > 0) {
    const failure = bodyFilled && editor ? await prepareArticleImages(page, roots, editor, draft) : '正文未准备好，未上传图片';
    if (failure) manualSteps.push(failure);
    else {
      filled.push(`专栏正文图片（${draft.imagePaths.length} 张，按已审顺序）`);
      if (draft.coverImageIndex !== undefined) filled.push('专栏封面（平台默认裁剪）');
    }
  }

  if (options.submitHint !== false) manualSteps.push('请在浏览器中核对图文排版与发布设置、处理可能出现的安全验证后，手动点击「发布」');
  return { targetUrl, filled, manualSteps };
}

async function visibleText(roots: readonly FrameLike[], keywords: readonly string[]): Promise<string | null> {
  for (const root of roots) {
    if (typeof root.locator !== 'function') continue;
    try {
      const body = root.locator('body').first();
      if (!body.innerText) continue;
      const text = await body.innerText({ timeout: 1_000 });
      const hit = keywords.find((keyword) => text.includes(keyword));
      if (hit) return hit;
    } catch { /* frame 尚未就绪，继续找下一个 */ }
  }
  return null;
}

async function findClickable(roots: readonly FrameLike[], selectors: readonly string[]): Promise<LocatorLike | null> {
  for (const selector of selectors) {
    for (const root of roots) {
      if (typeof root.locator !== 'function') continue;
      try {
        const first = root.locator(selector).first();
        await first.waitFor({ state: 'visible', timeout: PROBE_TIMEOUT_MS });
        const disabled = first.getAttribute ? await first.getAttribute('aria-disabled') : null;
        if (disabled === 'true') continue;
        return first;
      } catch { /* 继续探测 */ }
    }
  }
  return null;
}

async function waitForUploadDone(page: PrefillPageLike, timeoutMs: number): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const roots = rootsOf(page);
    for (const root of roots) {
      if (typeof root.locator !== 'function') continue;
      for (const selector of UPLOAD_STATUS_SELECTORS) {
        try {
          const status = root.locator(selector).first();
          if (!status.innerText) continue;
          const text = (await status.innerText({ timeout: 800 })).trim();
          if (!text) continue;
          if (/上传失败|转码失败|文件损坏|格式不支持|超出大小限制/u.test(text)) return `上传失败：${text}`;
          if ((text.includes('上传完成') || /complete/iu.test(text)) && !text.includes('上传中') && !text.includes('暂停')) return null;
        } catch { /* 未出现，继续轮询 */ }
      }
    }
    await page.waitForTimeout?.(1_500);
  }
  return '等待视频上传完成超时，请检查网络或视频大小';
}

/**
 * 在已预填的投稿页点击最终发布，并按平台回包确认结果。
 * 只用于用户本人的作品自动投稿；遇到人机验证立即放弃，绝不自动绕过。
 */
export async function publishBilibiliDraft(page: PrefillPageLike, draft: BilibiliBrowserDraft,
  options: BrowserPublishOptions = {}): Promise<BrowserPublishResult> {
  if (draft.kind === 'video' && !draft.videoPath) return { status: 'failed', message: '视频文件缺失，未提交' };
  if ([...draft.title.trim()].length > (draft.kind === 'video' ? 80 : 40)
    || (draft.kind === 'video' && [...draft.body.trim()].length > 2000)) {
    return { status: 'failed', message: '已审内容超过浏览器投稿页长度限制，未截断或提交，请调整后重新审核' };
  }
  const prefill = await prefillBilibiliDraft(page, draft, { submitHint: false });
  if (typeof page.locator !== 'function') return { status: 'failed', message: '投稿页无法操作，请人工发布' };
  if (prefill.manualSteps.length) return { status: 'failed', message: `投稿内容未填完整，未提交：${prefill.manualSteps.join('；')}` };
  const preparedArticle = draft.kind === 'article' ? await verifyArticle(page, draft) : null;
  if (draft.kind === 'article' && !preparedArticle) {
    return { status: 'failed', message: '投稿页标题、正文或图片与已审版本不一致，未提交，请人工核对' };
  }

  if (draft.kind === 'video' && draft.videoPath) {
    const uploadError = await waitForUploadDone(page, options.timeoutMs ?? 15 * 60_000);
    if (uploadError) return { status: 'failed', message: uploadError };
  }

  let response: { code: number; message: string; remoteId?: string; remoteUrl?: string } | undefined;
  const onResponse = (raw: ResponseLike) => {
    if (!URL.canParse(raw.url())) return;
    const url = new URL(raw.url());
    if (url.protocol !== 'https:' || !url.hostname.endsWith('.bilibili.com')) return;
    const endpoint = draft.kind === 'video' ? /^\/x\/vu\/web\/add(?:\/v\d+)?\/?$/u
      : /^\/x\/(?:article\/creative\/article\/submit|dynamic\/feed\/create\/opus)\/?$/u;
    if (!endpoint.test(url.pathname) || raw.request().method().toUpperCase() !== 'POST') return;
    void raw.json().then((payload) => {
      if (!payload || typeof payload !== 'object') return;
      const body = payload as Record<string, unknown>;
      const data = body.data && typeof body.data === 'object' ? body.data as Record<string, unknown> : {};
      const opus = String(data.dyn_id_str ?? data.dyn_id ?? '');
      const opusId = draft.kind === 'article' && url.pathname.endsWith('/create/opus')
        && typeof (data.dyn_id_str ?? data.dyn_id) === 'string' && /^[1-9]\d{0,19}$/u.test(opus) ? opus : undefined;
      const bvid = typeof data.bvid === 'string' && /^BV[0-9A-Za-z]{6,32}$/.test(data.bvid) ? data.bvid : undefined;
      const numericId = String(draft.kind === 'video' ? data.aid ?? data.id ?? '' : data.cvid ?? data.id ?? '');
      const id = bvid ?? (/^[1-9]\d{0,19}$/u.test(numericId) ? numericId : undefined);
      response = {
        code: typeof body.code === 'number' ? body.code : -1,
        message: typeof body.message === 'string' ? body.message : `code=${String(body.code)}`,
        remoteId: opusId ? `opus:${opusId}` : id,
        remoteUrl: opusId ? `https://www.bilibili.com/opus/${opusId}` : bvid ? `https://www.bilibili.com/video/${bvid}`
          : id ? draft.kind === 'video' ? `https://www.bilibili.com/video/av${id}` : `https://www.bilibili.com/read/cv${id}` : undefined,
      };
    }).catch(() => undefined);
  };
  page.on?.('response', onResponse);

  try {
    const selectors = draft.kind === 'video' ? VIDEO_SUBMIT_SELECTORS : ARTICLE_PUBLISH_SELECTORS;
    let button = await findClickable(rootsOf(page), selectors);
    for (let round = 0; !button && round < 30; round += 1) {
      await page.waitForTimeout?.(1_000);
      button = await findClickable(rootsOf(page), selectors);
    }
    if (!button || !button.click) return { status: 'failed', message: '未找到可用的发布按钮，请人工发布' };
    const verifyBefore = await visibleText(rootsOf(page), SUBMIT_VERIFY_TEXT);
    if (verifyBefore) return { status: 'failed', message: `平台要求安全验证（${verifyBefore}），未提交，请人工处理` };
    const formBefore = await visibleText(rootsOf(page), SUBMIT_FORM_ERRORS);
    if (formBefore) return { status: 'failed', message: `投稿页校验未通过，未提交：${formBefore}` };
    if (options.beforeSubmit && !(await options.beforeSubmit())) {
      return { status: 'failed', message: '领取已失效，未继续提交' };
    }
    if (draft.kind === 'article' && await verifyArticle(page, draft) !== preparedArticle) {
      return { status: 'failed', message: '点击前图文内容发生变化，未提交，请人工核对' };
    }
    try { await button.click({ timeout: 5_000 }); }
    catch { return { status: 'unknown', message: '点击投稿时中断，请到创作中心核对是否已生成稿件' }; }

    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      if (response) {
        if (response.code === 0) {
          return { status: 'submitted', remoteId: response.remoteId, remoteUrl: response.remoteUrl,
            message: response.remoteId ? 'B 站已受理投稿' : 'B 站已受理投稿，但未返回作品号，请到创作中心核对' };
        }
        // 平台已收到请求但拒绝：稿件可能已生成，禁止自动重试。
        return { status: 'unknown', remoteId: response.remoteId,
          message: `B 站返回拒绝（${response.message}），请先到创作中心核对是否已生成稿件` };
      }
      const roots = rootsOf(page);
      if (await visibleText(roots, SUBMIT_SUCCESS_TEXT)) {
        return { status: 'submitted', message: '页面提示投稿成功，请在创作中心核对作品号' };
      }
      const verify = await visibleText(roots, SUBMIT_VERIFY_TEXT);
      if (verify) return { status: 'unknown', message: `平台要求安全验证（${verify}），已停止自动投稿，请人工完成` };
      const formError = await visibleText(roots, SUBMIT_FORM_ERRORS);
      if (formError) return { status: 'unknown', message: `点击后页面提示：${formError}；请先核对创作中心记录` };
      await page.waitForTimeout?.(1_000);
    }
    return { status: 'unknown', message: '点击后未收到确认回执，请到创作中心核对，勿重复投稿' };
  } finally {
    page.off?.('response', onResponse);
  }
}
