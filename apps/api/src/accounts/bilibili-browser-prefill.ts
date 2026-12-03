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
  manualRequired?: boolean;
  verification?: { code: number; challengeVisible: boolean; parametersPresent: boolean };
};

export type BrowserDraftOptions = {
  draftId?: string;
  snapshot?: string;
  reviewOnly?: boolean;
  confirmExisting?: boolean;
  onPreparing?: () => Promise<void>;
  onDraftSaved?: (id: string, snapshot?: string) => Promise<void>;
};

export type BrowserPublishOptions = BrowserDraftOptions & {
  /** 点击前最后一次确认（租约是否仍有效）；返回 false 时不再提交。 */
  beforeSubmit?: () => Promise<boolean>;
  /** 视频上传等待上限，默认 15 分钟。 */
  timeoutMs?: number;
  attempt?: number;
  retryOfAttempt?: number;
  draftConfirmed?: boolean;
};

type LocatorLike = {
  first(): LocatorLike;
  waitFor(options?: { state?: 'attached' | 'visible'; timeout?: number }): Promise<void>;
  fill(value: string, options?: { timeout?: number }): Promise<void>;
  press(key: string, options?: { timeout?: number }): Promise<void>;
  setInputFiles(files: string | string[], options?: { timeout?: number }): Promise<void>;
  click?(options?: { timeout?: number; delay?: number }): Promise<void>;
  innerText?(options?: { timeout?: number }): Promise<string>;
  isVisible?(): Promise<boolean>;
  getAttribute?(name: string): Promise<string | null>;
  inputValue?(options?: { timeout?: number }): Promise<string>;
  evaluate?(expression: (element: any, argument: any) => unknown, argument?: unknown): Promise<unknown>;
};

type FrameLike = {
  locator?(selector: string): LocatorLike;
};

// 嵌套编辑器滚动后坐标点击可能落到外层页面，优先触发已定位控件的 DOM 点击；无 .click() 或禁用态时退回 Playwright 点击。
async function clickTarget(target: LocatorLike, timeout = 3_000, fallbackOnEvaluateError = false) {
  if (target.evaluate) {
    try {
      const outcome = await target.evaluate(async (element) => {
        if (typeof element?.click !== 'function') return 'no_click';
        if (element.disabled === true || element.getAttribute?.('aria-disabled') === 'true') return 'disabled';
        try { element.scrollIntoView?.({ block: 'center', inline: 'nearest' }); } catch { /* 忽略不支持滚动的节点 */ }
        await element.click();
        return 'clicked';
      });
      if (outcome === 'clicked') return;
    } catch (error) {
      if (!fallbackOnEvaluateError || !target.click) throw error;
    }
  }
  await target.click!({ timeout });
}

type ResponseLike = {
  url(): string;
  request(): { method(): string };
  status(): number;
  headers?(): Record<string, string>;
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

export function bilibiliArticleDraftUrl(id: string) {
  if (!/^[1-9]\d{0,19}$/u.test(id)) throw new Error('草稿编号无效');
  return `${BILIBILI_ARTICLE_EDIT_URL}?aid=${id}`;
}

export function bilibiliArticleDraftId(raw: string) {
  const url = new URL(raw);
  const id = url.searchParams.get('aid') ?? '';
  if (url.origin !== 'https://member.bilibili.com' || url.pathname !== '/platform/upload/text/new-edit'
    || [...url.searchParams.keys()].some(key => key !== 'aid') || url.hash || !/^[1-9]\d{0,19}$/u.test(id)) {
    throw new Error('请粘贴 B 站原草稿的编辑链接（new-edit?aid=草稿编号）');
  }
  return id;
}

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
  if (parsed.hostname === 'member.bilibili.com' && (parsed.pathname.startsWith('/platform/upload/text/')
    || parsed.pathname.startsWith('/york/read-editor'))) return null;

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
const SUBMIT_VERIFY_TEXT = ['安全验证', '请完成验证', '拖动滑块', '极验', '验证码', '人机校验', '请依次点击', '请按顺序点击'] as const;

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
    : node.type === 'topic' && typeof node.attrs?.label === 'string' ? `#${node.attrs.label}#`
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

function normalizeCoverUrl(raw: string | null | undefined): string {
  if (!raw) return '';
  const value = raw.trim();
  if (!value) return '';
  // 裁剪预览阶段是 blob:，data: 也不会出现在已上传封面里；跳过它们，继续等 hdslb 地址。
  if (/^(blob:|data:)/iu.test(value)) return '';
  return value.startsWith('//') ? `https:${value}` : value;
}

/**
 * 读取已选封面 URL。新版专栏封面是 <picture><img class="cover-image">（VImage 组件），
 * 且封面可能在正文编辑器之后才异步渲染、赋值 src，因此轮询 img 的 src/data-src，
 * 并回退到 .selected-cover 的背景图，直到出现真实的上传地址。
 */
async function readCoverUrl(roots: readonly FrameLike[], page: Pick<PrefillPageLike, 'waitForTimeout'>, timeoutMs = 12_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const img = await findAttached(roots, ['.selected-cover img', '.selected-cover .cover-image'], 500);
    if (img?.getAttribute) {
      for (const attr of ['src', 'data-src']) {
        try {
          const url = normalizeCoverUrl(await img.getAttribute(attr));
          if (url) return url;
        } catch { /* 属性读取失败，继续下一个候选 */ }
      }
    }
    const box = await findAttached(roots, ['.selected-cover'], 500);
    if (box?.getAttribute) {
      try {
        const style = await box.getAttribute('style');
        const url = normalizeCoverUrl(style && /background-image:\s*url\(["']?([^"')]*)["']?\)/iu.exec(style)?.[1]);
        if (url) return url;
      } catch { /* 忽略背景图读取失败 */ }
    }
    if (Date.now() >= deadline || typeof page?.waitForTimeout !== 'function') return '';
    await page.waitForTimeout(300);
  }
}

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

function classifyBrowserError(error: unknown): string {
  const name = error instanceof Error ? error.name : '';
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (/ENOENT|no such file|cannot find the path|file not found/iu.test(message)) return '本地图片文件不存在或不可读';
  if (name === 'TimeoutError' || /timeout/iu.test(message)) return '页面元素响应超时';
  if (/not enabled|disabled/iu.test(message)) return '按钮处于不可点击状态';
  if (/intercepts pointer|obscured/iu.test(message)) return '操作按钮被页面浮层遮挡';
  if (/detached|not attached|target closed|execution context|frame was detached/iu.test(message)) return '页面发生刷新或组件已卸载';
  return '浏览器操作异常';
}

function stepFailure(step: string, error: unknown, interactive: boolean): string {
  const reason = error ? `（${classifyBrowserError(error)}）` : '';
  const tail = interactive ? '请检查浏览器中的提示并人工核对' : '未继续投稿，请在工作台核对素材后重试或改用人工交接';
  return `${step}${reason}，${tail}`;
}

async function prepareArticleImages(page: PrefillPageLike, editor: LocatorLike,
  draft: BilibiliBrowserDraft, filled: string[], interactive: boolean): Promise<string | null> {
  if (!page.waitForEvent || !editor.evaluate) return '投稿页不支持可靠的图片上传，请人工插入后核对';
  const tail = interactive ? '请人工核对' : '未继续投稿，请在工作台核对素材后重试或改用人工交接';
  for (let index = 0; index < draft.imagePaths.length; index++) {
    let ready = false, polls = 120;
    for (let attempt = 0; attempt < 3 && !ready; attempt++) {
      const toolbar = await findClickable(() => rootsOf(page), ['eva3-toolbar-image eva3-icon[name="fwb/tupian/1"]', 'eva3-toolbar-image'], 3_000, page);
      if (!toolbar?.click) return '未找到正文图片上传工具，请人工处理';
      let focused = false;
      try {
        focused = await editor.evaluate(element => {
          if (typeof element?.editor?.commands?.focus !== 'function') return false;
          element.editor.commands.focus('end');
          return true;
        }) === true;
      } catch (error) {
        return stepFailure(`第 ${index + 1} 张正文图片聚焦编辑器失败`, error, interactive);
      }
      if (!focused) return '投稿页不支持可靠的图片上传，请人工插入后核对';
      // 必须先接住临时文件框；B 站选择文件后立即移除 input，不能靠固定 input 选择器。
      const chooser = page.waitForEvent('filechooser', { timeout: 5_000 });
      void chooser.catch(() => undefined);
      try {
        await clickTarget(toolbar);
      } catch (error) {
        return stepFailure(`第 ${index + 1} 张正文图片未能触发上传按钮`, error, interactive);
      }
      let dialog;
      try { dialog = await chooser; } catch { return `第 ${index + 1} 张正文图片未能打开文件选择框，${interactive ? '请人工插入后核对' : tail}`; }
      try {
        await dialog.setFiles([draft.imagePaths[index]!], { timeout: 10_000 });
      } catch (error) {
        return stepFailure(`第 ${index + 1} 张正文图片写入本地文件失败`, error, interactive);
      }
      while (polls-- > 0) {
        let state: ArticleState | null;
        try {
          state = await articleState(editor);
        } catch (error) {
          return stepFailure(`第 ${index + 1} 张正文图片读取上传状态失败`, error, interactive);
        }
        if (!state) return '无法读取正文图片上传状态，未继续投稿';
        const failed = state.images.find(image => image.status === 2);
        if (failed) {
          const message = failed.message.replace(/\s+/gu, ' ').trim().slice(0, 300);
          const error = `第 ${index + 1} 张正文图片上传失败${message ? `（${message}）` : ''}，${tail}`;
          const nonRetryable = attempt === 2 || polls <= 0
            || /验证码|captcha|滑块|安全验证|人机|风险校验|登录|授权|不支持|格式|大小|尺寸|分辨率|上限|最多|超出|违规|限制|文件损坏/iu.test(message);
          if (nonRetryable) return error;
          let removed = false;
          try {
            removed = await editor.evaluate(removeFailedArticleImage, {
              index, uploaded: state.images.slice(0, index).map(image => image.url),
            }) === true;
          } catch {
            removed = false;
          }
          if (!removed) return error;
          await page.waitForTimeout?.(1_000).catch(() => undefined);
          break;
        }
        if (state.images.length === index + 1 && state.images.every(image => image.status === 1 && uploadedImage(image.url))) {
          ready = true; break;
        }
        await page.waitForTimeout?.(500).catch(() => undefined);
      }
      if (polls <= 0 && !ready) break;
    }
    if (!ready) return `第 ${index + 1} 张正文图片上传未完成，已停止准备投稿`;
  }
  filled.push(`专栏正文图片（${draft.imagePaths.length} 张，按已审顺序）`);
  if (draft.coverImageIndex !== undefined) {
    const toggle = await findClickable(() => rootsOf(page), ['.form-item:has(.cover-video-tip) .vui_switch--switch'], 5_000, page);
    if (!toggle?.click || !toggle.getAttribute) return '未找到自定义封面设置，请人工核对';
    try {
      if (await toggle.getAttribute('aria-checked') !== 'true') await clickTarget(toggle, 5_000);
    } catch (error) {
      return stepFailure('开启自定义封面开关失败', error, interactive);
    }
    const coverSteps: readonly { selector: string; label: string; timeoutMs: number }[] = [
      { selector: '.select-cover .upload-button', label: '打开封面选择菜单', timeoutMs: 5_000 },
      { selector: 'text="正文内选择"', label: '选择「正文内选择」', timeoutMs: 5_000 },
      { selector: `.select-img--item:nth-child(${draft.coverImageIndex + 1})`, label: `选中第 ${draft.coverImageIndex + 1} 张正文图片`, timeoutMs: 5_000 },
      { selector: 'button:text-is("下一步")', label: '点击「下一步」', timeoutMs: 5_000 },
      { selector: 'button:text-is("确定")', label: '确认封面裁剪', timeoutMs: 10_000 },
    ];
    for (const step of coverSteps) {
      const target = await findClickable(() => rootsOf(page), [step.selector], step.timeoutMs, page);
      if (!target?.click) return `封面选择或裁剪未完成（未找到或不可点击：${step.label}），${tail}`;
      try {
        await clickTarget(target, step.timeoutMs, true);
      } catch (error) {
        return stepFailure(`封面选择或裁剪未完成（${step.label}）`, error, interactive);
      }
    }
    const coverUrl = await readCoverUrl(rootsOf(page), page);
    if (!uploadedImage(coverUrl)) return `封面上传未完成，${tail}`;
    filled.push('专栏封面（平台默认裁剪）');
  }
  return null;
}

async function verifyArticle(page: PrefillPageLike, draft: BilibiliBrowserDraft): Promise<{ fingerprint: string } | { error: string }> {
  const roots = rootsOf(page), editor = await findAttached(roots, ARTICLE_BODY_SELECTORS);
  if (!editor) return { error: '未找到投稿页正文编辑器' };
  const state = await articleState(editor);
  if (!state) return { error: '无法读取投稿页正文编辑器内容' };
  const expected = [draft.body.trim(), topicSuffix(draft.tags)].filter(Boolean).join('\n\n').replace(/\r\n?/gu, '\n');
  const title = await findAttached(roots, ARTICLE_TITLE_SELECTORS);
  if (!title?.inputValue) return { error: '无法读取投稿页标题' };
  if (await title.inputValue() !== draft.title.trim()) return { error: '投稿页标题与已审版本不一致' };
  if (state.text !== expected) return { error: '投稿页正文（含话题标签）与已审版本不一致' };
  if (state.images.length !== draft.imagePaths.length) return { error: `投稿页正文图片数量与已审版本不一致（预期 ${draft.imagePaths.length} 张，实际 ${state.images.length} 张）` };
  if (!state.images.every(image => image.status === 1 && uploadedImage(image.url))) return { error: '投稿页正文图片尚未全部上传成功' };
  const coverUrl = draft.coverImageIndex !== undefined ? await readCoverUrl(roots, page) : '';
  if (draft.coverImageIndex !== undefined && !uploadedImage(coverUrl)) return { error: '投稿页封面尚未准备完成' };
  return { fingerprint: JSON.stringify({ images: state.images.map(image => image.url), coverUrl }) };
}

/**
 * 导航至 B 站创作中心对应投稿页，按最佳努力自动预填稿件字段与本地素材。
 * 绝不自动点击最终发布/提交按钮，也不绕过验证码或平台安全校验。
 */
export async function prefillBilibiliDraft(page: PrefillPageLike, draft: BilibiliBrowserDraft,
  options: BrowserDraftOptions & { submitHint?: boolean } = {}): Promise<BrowserDraftPrefillResult> {
  let targetUrl = draft.kind === 'video' ? BILIBILI_VIDEO_UPLOAD_URL
    : options.draftId ? bilibiliArticleDraftUrl(options.draftId)
      : options.reviewOnly ? 'https://member.bilibili.com/' : BILIBILI_ARTICLE_EDIT_URL;
  await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 15_000 });
  const filled: string[] = [];
  const manualSteps: string[] = [];

  if (options.reviewOnly) return { targetUrl, filled,
    manualSteps: [options.draftId ? '已打开原草稿，未重新填写或上传。请处理页面验证，并先核对创作中心记录再人工决定是否发布。'
      : '尚未记录原草稿编号。请从创作中心选择已有草稿，并将编辑链接粘贴回工作台；不会自动新建草稿。'] };
  if (options.draftId) {
    await waitForEditor(page, ARTICLE_BODY_SELECTORS, EDITOR_READY_TIMEOUT_MS);
    const checked = await verifyArticle(page, draft);
    if ('error' in checked) manualSteps.push(`${checked.error}，已保留原草稿，请人工核对`);
    else if (options.snapshot ? checked.fingerprint !== options.snapshot : !options.confirmExisting) {
      manualSteps.push('原草稿图片或封面需要人工核对，请核对后勾选「原草稿与已审版本一致」，未覆盖或重新投稿');
    } else {
      await options.onDraftSaved?.(options.draftId, checked.fingerprint);
      filled.push('复用原草稿（未重新填写或上传图片）');
    }
    return { targetUrl, filled, manualSteps };
  }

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

  // 标题会早于正文编辑器出现；等正文挂载后再固定 frame 列表，避免提前跳过图片上传。
  const roots = await waitForEditor(page, ARTICLE_BODY_SELECTORS, EDITOR_READY_TIMEOUT_MS);
  await options.onPreparing?.();

  const title = [...draft.title.trim()].slice(0, 40).join('');
  if (await tryFill(roots, ARTICLE_TITLE_SELECTORS, title)) {
    filled.push('专栏标题');
  } else if (title) {
    manualSteps.push('请手动填写专栏标题');
  }

  // 新版专栏编辑器取消了独立的标签输入框，标签在正文里以 #话题# 的形式输入，平台会自动转成话题链接。
  const topics = topicSuffix(draft.tags);
  const body = [draft.body.trim(), topics].filter(Boolean).join('\n\n').replace(/\r\n?/gu, '\n');
  const editor = await findAttached(roots, ARTICLE_BODY_SELECTORS, 3_000);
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
    const failure = bodyFilled && editor
      ? await prepareArticleImages(page, editor, draft, filled, options.submitHint !== false)
      : '正文未准备好，未上传图片';
    if (failure) manualSteps.push(failure);
  }

  if (bodyFilled && options.onDraftSaved) {
    try {
      const id = await saveArticleDraft(page);
      const checked = await verifyArticle(page, draft);
      await options.onDraftSaved(id, 'fingerprint' in checked && !manualSteps.length ? checked.fingerprint : undefined);
      targetUrl = bilibiliArticleDraftUrl(id);
      filled.push('已保存并绑定原草稿');
    } catch {
      manualSteps.push('原草稿保存结果未确认，请从创作中心查找已有草稿，勿重新新建');
    }
  }

  if (options.submitHint !== false) manualSteps.push('请在浏览器中核对图文排版与发布设置、处理可能出现的安全验证后，手动点击「发布」');
  return { targetUrl, filled, manualSteps };
}

async function saveArticleDraft(page: PrefillPageLike): Promise<string> {
  let id: string | undefined;
  let rejected = false;
  const listener = (response: ResponseLike) => {
    if (!URL.canParse(response.url())) return;
    const url = new URL(response.url());
    if (url.origin !== 'https://api.bilibili.com' || url.pathname !== '/x/dynamic/feed/article/draft/add'
      || response.request().method().toUpperCase() !== 'POST') return;
    void response.json().then((body: any) => {
      const value = body?.data?.article_id;
      if (body?.code !== 0 || (typeof value !== 'string' && !(typeof value === 'number' && Number.isSafeInteger(value)))
        || !/^[1-9]\d{0,19}$/u.test(String(value))) { rejected = true; return; }
      id = String(value);
    }).catch(() => { rejected = true; });
  };
  page.on?.('response', listener);
  try {
    const button = await findClickable(() => rootsOf(page), ['button:text-is("保存为草稿")'], 5_000, page);
    if (!button?.click) throw new Error('未找到保存草稿按钮');
    await clickTarget(button, 5_000);
    for (let round = 0; round < 40 && !id && !rejected; round++) await page.waitForTimeout?.(250);
    if (!id || rejected) throw new Error('草稿保存未确认');
    return id;
  } finally { page.off?.('response', listener); }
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

async function isElementDisabled(target: LocatorLike): Promise<boolean> {
  if (!target.getAttribute) return false;
  try {
    const [ariaDisabled, disabled] = await Promise.all([
      target.getAttribute('aria-disabled'),
      target.getAttribute('disabled'),
    ]);
    return ariaDisabled === 'true' || disabled !== null;
  } catch {
    return false;
  }
}

async function findClickable(
  rootsSource: readonly FrameLike[] | (() => readonly FrameLike[]),
  selectors: readonly string[],
  timeoutMs = PROBE_TIMEOUT_MS,
  page?: Pick<PrefillPageLike, 'waitForTimeout'>,
): Promise<LocatorLike | null> {
  const getRoots = typeof rootsSource === 'function' ? rootsSource : () => rootsSource;
  for (const selector of selectors) {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const remaining = Math.max(200, deadline - Date.now());
      const hits = await Promise.all(getRoots().map(async (root) => {
        if (typeof root.locator !== 'function') return null;
        try {
          const first = root.locator(selector).first();
          await first.waitFor({ state: 'visible', timeout: remaining });
          return { locator: first, disabled: await isElementDisabled(first) };
        } catch {
          return null;
        }
      }));
      const enabled = hits.find((hit) => hit && !hit.disabled);
      if (enabled) return enabled.locator;
      if (!hits.some((hit) => hit?.disabled) || Date.now() >= deadline || typeof page?.waitForTimeout !== 'function') break;
      await page.waitForTimeout(150);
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
  const prefill = await prefillBilibiliDraft(page, draft, { ...options, submitHint: false });
  if (typeof page.locator !== 'function') return { status: 'failed', message: '投稿页无法操作，请人工发布' };
  if (prefill.manualSteps.length) return { status: 'failed', manualRequired: true, message: `投稿内容未填完整，未提交：${prefill.manualSteps.join('；')}` };
  const preparedArticle = draft.kind === 'article' ? await verifyArticle(page, draft) : null;
  if (preparedArticle && 'error' in preparedArticle) {
    return { status: 'failed', message: `${preparedArticle.error}，未提交，请人工核对` };
  }

  if (draft.kind === 'video' && draft.videoPath) {
    const uploadError = await waitForUploadDone(page, options.timeoutMs ?? 15 * 60_000);
    if (uploadError) return { status: 'failed', message: uploadError };
  }

  let response: { code: number; message: string; remoteId?: string; remoteUrl?: string; parametersPresent: boolean } | undefined;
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
        parametersPresent: Boolean((typeof data.v_voucher === 'string' && data.v_voucher)
          || (data.ga_data && typeof data.ga_data === 'object') || raw.headers?.()['x-bili-gaia-vvoucher']),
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
    let button = await findClickable(() => rootsOf(page), selectors, PROBE_TIMEOUT_MS, page);
    for (let round = 0; !button && round < 30; round += 1) {
      await page.waitForTimeout?.(1_000);
      button = await findClickable(() => rootsOf(page), selectors, PROBE_TIMEOUT_MS, page);
    }
    if (!button || !button.click) return { status: 'failed', message: '未找到可用的发布按钮，请人工发布' };
    const verifyBefore = await visibleText(rootsOf(page), SUBMIT_VERIFY_TEXT);
    if (verifyBefore) return { status: 'failed', manualRequired: true, message: `平台要求安全验证（${verifyBefore}），未提交，已保留浏览器，请人工处理` };
    const formBefore = await visibleText(rootsOf(page), SUBMIT_FORM_ERRORS);
    if (formBefore) return { status: 'failed', message: `投稿页校验未通过，未提交：${formBefore}` };
    if (options.beforeSubmit && !(await options.beforeSubmit())) {
      return { status: 'failed', message: '领取已失效，未继续提交' };
    }
    if (preparedArticle) {
      const current = await verifyArticle(page, draft);
      if ('error' in current || current.fingerprint !== preparedArticle.fingerprint) {
        return { status: 'failed', message: `点击前图文内容发生变化${'error' in current ? `（${current.error}）` : ''}，未提交，请人工核对` };
      }
    }
    // 最终提交必须走浏览器鼠标输入；异常时可能已发出请求，禁止再用 DOM 点击补投。
    try { await button.click({ timeout: 5_000, delay: 80 }); }
    catch { return { status: 'unknown', manualRequired: true,
      message: '点击投稿时中断，已保留浏览器，请到创作中心核对是否已生成稿件；系统不会再次点击发布' }; }

    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      if (response) {
        if (response.code === 0) {
          return { status: 'submitted', remoteId: response.remoteId, remoteUrl: response.remoteUrl,
            message: response.remoteId ? 'B 站已受理投稿' : 'B 站已受理投稿，但未返回作品号，请到创作中心核对' };
        }
        if ([-352, -401].includes(response.code)) {
          let challenge = await visibleText(rootsOf(page), SUBMIT_VERIFY_TEXT);
          // 风控响应先于页面弹窗，给官方页面时间加载验证；不再次点击投稿。
          for (let probe = 0; !challenge && probe < 4; probe++) {
            await page.waitForTimeout?.(500);
            if (response.code === 0) return { status: 'submitted', remoteId: response.remoteId, remoteUrl: response.remoteUrl,
              message: 'B 站页面已确认受理投稿，请核对创作中心记录' };
            challenge = await visibleText(rootsOf(page), SUBMIT_VERIFY_TEXT);
          }
          return { status: 'unknown', remoteId: response.remoteId, manualRequired: true,
            verification: { code: response.code, challengeVisible: Boolean(challenge), parametersPresent: response.parametersPresent },
            message: `B 站风控校验未通过（${response.code}），已保留浏览器；${challenge
              ? `检测到页面验证提示（${challenge}），请在原窗口人工处理并核对原草稿`
              : '未检测到页面验证提示，请核对原草稿和创作中心记录；仅凭此错误码不能确定是图片验证码'}；系统不会自动重发` };
        }
        // 平台已收到请求但拒绝：稿件可能已生成，禁止自动重试。
        return { status: 'unknown', remoteId: response.remoteId, manualRequired: true,
          message: `B 站返回拒绝（${response.message}），已保留浏览器，请先到创作中心核对是否已生成稿件` };
      }
      const roots = rootsOf(page);
      if (await visibleText(roots, SUBMIT_SUCCESS_TEXT)) {
        return { status: 'submitted', message: '页面提示投稿成功，请在创作中心核对作品号' };
      }
      const verify = await visibleText(roots, SUBMIT_VERIFY_TEXT);
      if (verify) return { status: 'unknown', manualRequired: true, message: `平台要求安全验证（${verify}），已保留浏览器并停止自动投稿，请人工完成` };
      const formError = await visibleText(roots, SUBMIT_FORM_ERRORS);
      if (formError) return { status: 'unknown', message: `点击后页面提示：${formError}；请先核对创作中心记录` };
      await page.waitForTimeout?.(1_000);
    }
    return { status: 'unknown', message: '点击后未收到确认回执，请到创作中心核对，勿重复投稿' };
  } finally {
    page.off?.('response', onResponse);
  }
}
