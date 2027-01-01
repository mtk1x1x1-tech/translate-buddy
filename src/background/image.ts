import {
  OCR_LANGUAGES, orderMangaBlocks,
  type ImageBox, type ImageMode, type ImageText, type MangaOcrQuality, type OcrLanguage,
} from '../shared/image';

interface Selection {
  token: string;
  documentId?: string;
  expires: number;
  language: OcrLanguage;
  mode: ImageMode;
  automatic: boolean;
  fastManga?: boolean;
  specializedManga?: boolean;
  mangaQuality?: MangaOcrQuality;
  /** Re-start automatically after the reader opens the next page. */
  continuous?: boolean;
  /** Vertical-scroll webtoon reader (Naver 等)：整頁長圖、橫排文字，
   * 允許連續模式並預先翻譯還沒捲到的圖。 */
  webtoon?: boolean;
}

const selectionKey = (tabId: number) => `image-selection-${tabId}`;
let recognizing = false;
let openingOcr: Promise<void> | undefined;

/**
 * 確保 offscreen 運算文件存在。同一時間只能有一個 offscreen 文件，
 * 漫畫 OCR 與 TinyASR 語音辨識共用同一文件（見 src/asr/engine.ts）。
 */
export function ensureOcrDocument(): Promise<void> {
  openingOcr ??= (async () => {
    const documentUrl = chrome.runtime.getURL('ocr/index.html');
    const exists = chrome.runtime.getContexts
      ? (await chrome.runtime.getContexts({ documentUrls: [documentUrl] })).length > 0
      : await chrome.offscreen.hasDocument?.();
    if (!exists) {
      await chrome.offscreen.createDocument({
        url: 'ocr/index.html',
        reasons: [chrome.offscreen.Reason.WORKERS],
        justification: 'Run OCR and on-device speech recognition locally',
      });
    }
  })().finally(() => { openingOcr = undefined; });
  return openingOcr;
}

async function fetchDisplayedImage(url: string, tabId: number, documentId?: string): Promise<string | undefined> {
  try {
    const source = new URL(url);
    const host = source.hostname;
    if (source.protocol !== 'https:' || source.username || source.password || source.port ||
        !/^[a-z\d.-]+\.[a-z]{2,}$/i.test(host) || /\.(local|internal|localhost|test|invalid)$/i.test(host)) return;
    const [check] = await chrome.scripting.executeScript({
      target: documentId ? { tabId, documentIds: [documentId] } : { tabId },
      args: [source.href],
      func: (href: string) => Array.from(document.images).some(image =>
        image.complete && image.naturalWidth >= 180 && image.currentSrc === href && image.getClientRects().length > 0),
    });
    if (check.result !== true) return;
    const response = await fetch(source, {
      credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(6000),
    });
    const type = response.headers.get('Content-Type')?.split(';')[0];
    const maxBytes = 6_000_000;
    if (!response.ok || !type || !/^image\/(?:avif|webp|png|jpeg|gif)$/i.test(type) ||
        Number(response.headers.get('Content-Length')) > maxBytes) {
      await response.body?.cancel();
      return;
    }
    const reader = response.body?.getReader();
    if (!reader) return;
    const parts: Uint8Array<ArrayBuffer>[] = [];
    let size = 0;
    try {
      for (let i = 0; i < 512; i++) {
        const { done, value } = await reader.read();
        if (done) {
          const bytes = new Uint8Array(size);
          let offset = 0;
          for (const part of parts) {
            bytes.set(part, offset);
            offset += part.length;
          }
          let binary = '';
          for (let i = 0; i < bytes.length; i += 32_768) {
            binary += String.fromCharCode(...bytes.subarray(i, i + 32_768));
          }
          return `data:${type};base64,${btoa(binary)}`;
        }
        size += value.length;
        if (size > maxBytes) return;
        parts.push(value);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  } catch {
    // The viewport capture path covers images the extension cannot download.
  }
  return undefined;
}

export async function startImageSelection(
  tabId: number, language: OcrLanguage, mode: ImageMode, imageUrl?: string, automatic = false, fastManga = false,
  specializedManga = false, mangaQuality?: MangaOcrQuality, continuous = false, webtoon = false,
): Promise<void> {
  if (!Number.isInteger(tabId) || !OCR_LANGUAGES.includes(language) ||
      !['image', 'manga-rtl', 'manga-ltr'].includes(mode)) throw new Error('圖片翻譯設定無效');
  const [injection] = await chrome.scripting.executeScript({
    target: { tabId },
    files: ['content/image.js'],
  });
  const selection: Selection = {
    token: crypto.randomUUID(),
    documentId: injection.documentId,
    expires: Date.now() + (automatic ? 30 * 60_000 : 120_000),
    language,
    mode,
    automatic,
    fastManga: automatic && mode !== 'image' && language === 'jpn_vert' && fastManga,
    specializedManga: mode !== 'image' && language === 'jpn_vert' && specializedManga,
    mangaQuality: mode !== 'image' && language === 'jpn_vert' ? mangaQuality : undefined,
    // Webtoon readers (mode 'image' + kor) also get continuous mode so the
    // scanner can pre-translate images below the viewport.
    continuous: automatic && continuous && (mode !== 'image' ? language === 'jpn_vert' : webtoon),
    webtoon: webtoon && mode === 'image',
  };
  const key = selectionKey(tabId);
  await chrome.storage.session.set({ [key]: selection });
  if (selection.language === 'jpn_vert' && selection.mode !== 'image') {
    void ensureOcrDocument().then(() => chrome.runtime.sendMessage({
      type: 'WARM_MANGA_OCR', specializedManga: selection.specializedManga, mangaQuality: selection.mangaQuality,
    })).catch(() => {});
  }
  await chrome.tabs.sendMessage(tabId, {
    type: 'SELECT_IMAGE_REGION', token: selection.token, mode, imageUrl, automatic, continuous: selection.continuous,
  }, { frameId: 0, documentId: selection.documentId });
}

chrome.tabs.onRemoved.addListener(tabId => void chrome.storage.session.remove(selectionKey(tabId)));

/**
 * Continuous mode: the reader opened another page in the same tab, which wiped
 * the injected content script. Re-inject it, move the selection to the new
 * document and let the page start its automatic scanner again.
 */
async function resumeContinuous(tabId: number): Promise<void> {
  const key = selectionKey(tabId);
  const selection = (await chrome.storage.session.get(key))[key] as Selection | undefined;
  if (!selection?.automatic || !selection.continuous || selection.expires < Date.now()) return;
  const [injection] = await chrome.scripting.executeScript({
    target: { tabId },
    files: ['content/image.js'],
  }).catch(() => []);
  if (!injection?.documentId) return;
  selection.documentId = injection.documentId;
  // Each page gets its own 30-minute window; the user expects continuous mode to
  // keep working for the whole reading session.
  selection.expires = Date.now() + 30 * 60_000;
  await chrome.storage.session.set({ [key]: selection });
  await chrome.tabs.sendMessage(tabId, {
    type: 'RESUME_AUTO_IMAGE', token: selection.token, mode: selection.mode, continuous: true,
  }, { frameId: 0, documentId: injection.documentId }).catch(() => {});
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'complete') void resumeContinuous(tabId).catch(() => {});
});

export async function stopImageSelection(token: string, sender: chrome.runtime.MessageSender): Promise<void> {
  if (sender.tab?.id === undefined || sender.frameId !== 0) return;
  const key = selectionKey(sender.tab.id);
  const selection = (await chrome.storage.session.get(key))[key] as Selection | undefined;
  if (selection?.automatic && selection.token === token && selection.documentId === sender.documentId) {
    await chrome.storage.session.remove(key);
  }
}

export async function captureImage(
  payload: { token: string; box: ImageBox; imageData?: string; imageUrl?: string; prefetch?: boolean; offscreen?: boolean },
  sender: chrome.runtime.MessageSender,
  onFirstPass?: (blocks: ImageText[], mode: ImageMode, wholeImage: boolean) => void,
): Promise<{ blocks: ImageText[]; mode: ImageMode; wholeImage?: boolean; ocrFallback?: boolean }> {
  const tabId = sender.tab?.id;
  const windowId = sender.tab?.windowId;
  if (tabId === undefined || windowId === undefined || sender.frameId !== 0) throw new Error('無法擷取此分頁');
  const { box, imageData } = payload;
  if (!box || ![box.x, box.y, box.width, box.height].every(Number.isFinite) ||
      box.x < 0 || box.y < 0 || box.width <= 0 || box.height <= 0 ||
      box.x + box.width > 1.00001 || box.y + box.height > 1.00001) throw new Error('選取範圍無效');
  if (recognizing) throw new Error('另一張圖片正在辨識，請稍後再試');
  recognizing = true;
  let switched = false;
  const onActivated = (active: chrome.tabs.TabActiveInfo) => {
    if (active.windowId === windowId && active.tabId !== tabId) switched = true;
  };
  chrome.tabs.onActivated.addListener(onActivated);
  try {
    const key = selectionKey(tabId);
    const selection = (await chrome.storage.session.get(key))[key] as Selection | undefined;
    if (!selection || selection.token !== payload.token || selection.documentId !== sender.documentId ||
        selection.expires < Date.now()) throw new Error('框選已失效，請重新開始');
    if (payload.prefetch && (!selection.automatic || !selection.continuous || selection.mode === 'image' || !imageData)) {
      throw new Error('此圖片無法預先翻譯');
    }
    if (!selection.automatic) await chrome.storage.session.remove(key);
    const [before] = await chrome.tabs.query({ active: true, windowId });
    if (before?.id !== tabId || before.url !== sender.url || switched) throw new Error('請切回原分頁重新框選');
    if (imageData !== undefined && (!selection.automatic || typeof imageData !== 'string' ||
        !imageData.startsWith('data:image/jpeg;base64,') || imageData.length > 8_000_000)) {
      throw new Error('圖片資料無效');
    }
    const original = imageData ?? (selection.automatic && typeof payload.imageUrl === 'string'
      ? await fetchDisplayedImage(payload.imageUrl, tabId, sender.documentId) : undefined);
    // Offscreen prefetch must never translate a viewport screenshot of the
    // wrong image — fail the image instead of mis-placing its markers.
    let screenshot: string;
    if (original) screenshot = original;
    else if (payload.offscreen) throw new Error('無法下載預翻譯圖片');
    else screenshot = await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
    const [after] = await chrome.tabs.query({ active: true, windowId });
    if (after?.id !== tabId || after.url !== sender.url || switched) throw new Error('擷取時分頁已切換，請重新框選');
    if (!payload.prefetch) void chrome.tabs.sendMessage(tabId, { type: 'IMAGE_CAPTURED', token: selection.token },
      { frameId: 0, documentId: selection.documentId }).catch(() => {});

    await ensureOcrDocument();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const progressId = onFirstPass && selection.automatic && selection.mode !== 'image'
      ? crypto.randomUUID() : undefined;
    const collectFirstPass = (message: { type?: string; id?: string; blocks?: ImageText[] }, source: chrome.runtime.MessageSender) => {
      if (message?.type !== 'MANGA_OCR_FIRST_PASS' || message.id !== progressId ||
          source.id !== chrome.runtime.id || source.url !== chrome.runtime.getURL('ocr/index.html') ||
          !Array.isArray(message.blocks)) return;
      onFirstPass?.(orderMangaBlocks(message.blocks, selection.mode === 'manga-rtl'), selection.mode, Boolean(original));
    };
    if (progressId) chrome.runtime.onMessage.addListener(collectFirstPass);
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('OCR 辨識逾時，請檢查網路或縮小框選範圍後重試')), 45_000);
      });
      let gpu = false;
      try {
        gpu = (await chrome.storage.local.get('mangaGpu')).mangaGpu === true;
      } catch {
        /* no storage (tests) — GPU stays off */
      }
      const result = await Promise.race([
        chrome.runtime.sendMessage({
          type: 'LOCAL_IMAGE_OCR', screenshot,
          box: original ? { x: 0, y: 0, width: 1, height: 1 } : box,
          language: selection.language, mode: selection.mode,
          fastManga: selection.fastManga, wholeImage: Boolean(original),
          specializedManga: selection.specializedManga, mangaQuality: selection.mangaQuality,
          mangaGpu: gpu, progressId,
        }) as Promise<{
          blocks?: ImageText[]; error?: string; ocrFallback?: boolean;
          gpuStatus?: { state: 'ready' | 'cpu'; detail: string };
        }>,
        timeout,
      ]);
      if (!result?.blocks) throw new Error(result?.error || '本機 OCR 無法完成');
      if (gpu && result.gpuStatus) {
        void chrome.storage.session.set({
          mangaGpuState: result.gpuStatus.state, mangaGpuDetail: result.gpuStatus.detail,
        }).catch(() => {});
      }
      if (selection.automatic && (await chrome.storage.session.get(key))[key]?.token !== selection.token) {
        return { blocks: [], mode: selection.mode };
      }
      const blocks = selection.mode === 'image'
        ? result.blocks
        : orderMangaBlocks(result.blocks, selection.mode === 'manga-rtl');
      if (blocks.length && !payload.prefetch) {
        void chrome.tabs.sendMessage(tabId, { type: 'IMAGE_OCR_DONE', token: selection.token, count: blocks.length },
          { frameId: 0, documentId: selection.documentId }).catch(() => {});
      }
      return {
        blocks, mode: selection.mode, ...(original ? { wholeImage: true } : {}),
        ...(result.ocrFallback ? { ocrFallback: true } : {}),
      };
    } catch (error) {
      // A timed-out or unhealthy worker must not block the next image.
      await chrome.offscreen.closeDocument().catch(() => {});
      throw error;
    } finally {
      if (progressId) chrome.runtime.onMessage.removeListener(collectFirstPass);
      clearTimeout(timer);
    }
  } finally {
    chrome.tabs.onActivated.removeListener(onActivated);
    recognizing = false;
  }
}
