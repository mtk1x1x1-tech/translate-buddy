import { createWorker, OEM, PSM, type Worker } from 'tesseract.js';
import type { ImageBox, ImageMode, ImageText, MangaOcrQuality, OcrLanguage } from '../shared/image';
import { cleanJapaneseOcr, containsCenter, findMangaBubbles, looksLikeSoundEffect } from './bubbles';
import { detectMangaText, overlap, releaseMangaDetector, warmMangaDetector } from './detector';
import { CHARSPOT_CACHE, charspotReader, charspotUrls, readCharspot, releaseCharspot } from './charspot';
import { releaseGpuDetector } from './gpu-bridge';
import { browserTranslator, MANGA_LANGUAGE_PAIR } from '../shared/manga-offline';
import { installTinyAsrEngine } from '../asr/engine';

let cachedWorker: { language: OcrLanguage; worker: Worker } | undefined;
let idle: ReturnType<typeof setTimeout> | undefined;
let busy = false;
const recentPages = new Map<string, ImageText[]>();
let offlineTranslator: ReturnType<NonNullable<ReturnType<typeof browserTranslator>>['create']> | undefined;

async function translateOffline(texts: string[]): Promise<string[] | undefined> {
  const api = browserTranslator();
  if (!api) return undefined;
  if (!offlineTranslator) {
    if (await api.availability(MANGA_LANGUAGE_PAIR) !== 'available') return undefined;
    if (!offlineTranslator) {
      const controller = new AbortController();
      // Chrome binds create's signal to the translator's lifetime. Clear the
      // setup timer after success so the next page can reuse this instance.
      const timeout = setTimeout(() => controller.abort(), 1200);
      offlineTranslator = api.create({ ...MANGA_LANGUAGE_PAIR, signal: controller.signal })
        .catch(error => { offlineTranslator = undefined; throw error; })
        .finally(() => clearTimeout(timeout));
    }
  }
  const translator = await offlineTranslator;
  const signal = AbortSignal.timeout(1200);
  return Promise.all(texts.map(text => translator.translate(text, { signal })));
}

function scheduleRelease(manga: boolean): void {
  clearTimeout(idle);
  idle = setTimeout(() => {
    releaseGpuDetector();
    void Promise.allSettled([releaseWorker(), releaseMangaDetector(), releaseCharspot()]);
  }, manga ? 5 * 60_000 : 90_000);
}

async function releaseWorker(): Promise<void> {
  clearTimeout(idle);
  const current = cachedWorker;
  cachedWorker = undefined;
  await current?.worker.terminate();
}

async function getWorker(language: OcrLanguage): Promise<Worker> {
  clearTimeout(idle);
  if (cachedWorker?.language === language) return cachedWorker.worker;
  await releaseWorker();
  const worker = await createWorker(language, OEM.LSTM_ONLY, {
    workerPath: chrome.runtime.getURL('ocr/worker.min.js'),
    corePath: chrome.runtime.getURL('ocr'),
    workerBlobURL: false,
    errorHandler: () => {}, // Job rejections are handled by the caller.
  });
  cachedWorker = { language, worker };
  return worker;
}

async function recognize(
  screenshot: string, box: ImageBox, language: OcrLanguage, mode: ImageMode, fast: boolean,
  specialized: boolean, quality: MangaOcrQuality, gpu: boolean, onFallback: () => void,
  onFirstPass?: (blocks: ImageText[]) => void,
  onDetectorBackend?: (backend: 'ready' | 'cpu', detail?: string) => void,
): Promise<ImageText[]> {
  const bitmap = await createImageBitmap(await (await fetch(screenshot)).blob());
  const canvas = document.createElement('canvas');
  const left = Math.floor(box.x * bitmap.width);
  const top = Math.floor(box.y * bitmap.height);
  const width = Math.max(1, Math.min(bitmap.width - left, Math.ceil(box.width * bitmap.width)));
  const height = Math.max(1, Math.min(bitmap.height - top, Math.ceil(box.height * bitmap.height)));
  const scale = Math.min(2, 2600 / Math.max(width, height));
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  try {
    canvas.getContext('2d')!.drawImage(bitmap, left, top, width, height, 0, 0, canvas.width, canvas.height);
  } finally {
    bitmap.close();
  }

  const vertical = language === 'jpn_vert';
  if (!vertical) return recognizePage(await getWorker(language), canvas, mode, false);
  const readerLoading = specialized
    ? charspotReader(quality === 'full' ? 'full' : 'fast').catch(() => undefined) : undefined;
  const detected = await detectMangaText(canvas, fast, gpu, onDetectorBackend).catch(() => []);
  const strong = detected.filter(box => box.confidence >= .35);
  const candidates: Array<ImageBox & { spans?: Array<[number, number]>; weak?: boolean }> = [...strong];
  if (specialized || !fast || candidates.length < 8) {
    const sample = document.createElement('canvas');
    const sampleScale = Math.min(1, 1100 / Math.max(canvas.width, canvas.height));
    sample.width = Math.max(1, Math.round(canvas.width * sampleScale));
    sample.height = Math.max(1, Math.round(canvas.height * sampleScale));
    const context = sample.getContext('2d', { willReadFrequently: true })!;
    context.drawImage(canvas, 0, 0, sample.width, sample.height);
    const open = detected.filter(box => box.confidence < .35);
    const bubbles = findMangaBubbles(context.getImageData(0, 0, sample.width, sample.height))
      .filter(bubble => !strong.some(box => overlap(box, bubble) >= .65));
    // Text detected at low confidence still gets priority when a separate bubble detector agrees.
    const agreed = bubbles.filter(bubble => open.some(box => overlap(box, bubble) >= .65));
    const unconfirmed = bubbles.filter(bubble => !agreed.includes(bubble));
    candidates.push(...agreed.slice(0, specialized ? 8 : fast ? 3 : 5));
    if (specialized) {
      candidates.push(...open.filter(box => !agreed.some(bubble => overlap(box, bubble) >= .65))
        .slice(0, fast ? 4 : 6).map(box => ({ ...box, weak: true })));
    }
    candidates.push(...unconfirmed.slice(0, specialized ? 6 : fast ? 2 : 4).map(box => ({ ...box, weak: true })));
  }
  if (!candidates.length) return recognizePage(await getWorker(language), canvas, mode, true);

  let reader = await readerLoading;
  if (specialized && !reader) onFallback();
  let upgrade: Promise<Awaited<typeof reader>> | undefined;
  const retriesWithSmall: typeof candidates = [];
  let worker: Worker | undefined;
  const crop = document.createElement('canvas');
  const cropContext = crop.getContext('2d', { willReadFrequently: true })!;
  const recovered: ImageText[] = [];
  const deadline = performance.now() + (fast ? 5000 : 8500);
  let retries = 0;
  const pad = 12;
  function prepareCrop(bubble: typeof candidates[number]) {
    const w = bubble.width * canvas.width;
    const h = bubble.height * canvas.height;
    const zoom = Math.min(3, 420 / Math.max(w, h));
    const textWidth = Math.max(1, Math.round(w * zoom));
    const textHeight = Math.max(1, Math.round(h * zoom));
    crop.width = textWidth + 2 * pad;
    crop.height = textHeight + 2 * pad;
    cropContext.fillStyle = '#fff';
    cropContext.fillRect(0, 0, crop.width, crop.height);
    cropContext.save();
    if (bubble.spans) {
      cropContext.beginPath();
      const rowHeight = textHeight / bubble.spans.length;
      for (const [index, [left, right]] of bubble.spans.entries()) {
        if (right > left) cropContext.rect(pad + left * textWidth, pad + index * rowHeight, (right - left) * textWidth, rowHeight + .1);
      }
      cropContext.clip();
    }
    cropContext.drawImage(canvas, bubble.x * canvas.width, bubble.y * canvas.height, w, h, pad, pad, textWidth, textHeight);
    cropContext.restore();
    return { textWidth, textHeight };
  }

  function addHit(bubble: ImageBox, hit: ImageText, textWidth: number, textHeight: number): void {
    const x = Math.max(0, (hit.x * crop.width - pad) / textWidth);
    const y = Math.max(0, (hit.y * crop.height - pad) / textHeight);
    const right = Math.min(1, ((hit.x + hit.width) * crop.width - pad) / textWidth);
    const bottom = Math.min(1, ((hit.y + hit.height) * crop.height - pad) / textHeight);
    if (right <= x || bottom <= y) return;
    appendBlock(recovered, {
      ...hit, x: bubble.x + bubble.width * x, y: bubble.y + bubble.height * y,
      width: bubble.width * (right - x), height: bubble.height * (bottom - y),
    });
  }

  for (const bubble of candidates.slice(0, reader ? (fast ? 24 : 36) : (fast ? 16 : 26))) {
    if (performance.now() >= deadline) break;
    const { textWidth, textHeight } = prepareCrop(bubble);
    if (reader) {
      try {
        const hit = await readCharspot(reader, crop, bubble.weak ? .56 : .43);
        if (hit) addHit(bubble, hit, textWidth, textHeight);
        else if (quality === 'hybrid' && retriesWithSmall.length < 8) {
          retriesWithSmall.push(bubble);
          upgrade ??= charspotReader('full').catch(() => undefined);
        }
        continue;
      } catch {
        reader = undefined;
        onFallback();
      }
    }
    if (!worker) {
      worker = await getWorker(language);
      await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_BLOCK_VERT_TEXT });
    }
    let { data: result } = await worker.recognize(crop, {}, { blocks: true });
    if (!bubble.spans && !cleanJapaneseOcr(result.text, result.confidence) &&
        retries < (fast ? 3 : 5) && performance.now() < deadline) {
      retries++;
      const pixels = cropContext.getImageData(0, 0, crop.width, crop.height);
      for (let i = 0; i < pixels.data.length; i += 4) {
        const light = (pixels.data[i] + pixels.data[i + 1] + pixels.data[i + 2]) / 3;
        pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = light < 175 ? 0 : 255;
      }
      cropContext.putImageData(pixels, 0, 0);
      const alternate = (await worker.recognize(crop, {}, { blocks: true })).data;
      if (cleanJapaneseOcr(alternate.text, alternate.confidence)) result = alternate;
    }
    const usable = (result.blocks ?? []).flatMap(block => {
      const text = cleanJapaneseOcr(block.text, block.confidence);
      return text ? [{ text, bbox: block.bbox }] : [];
    });
    const text = cleanJapaneseOcr(result.text, result.confidence) ?? usable.map(block => block.text).join('');
    if (!text) continue;
    // Cover just the original glyph area; using the entire crop obscures the art beside rounded balloons.
    const recognizedBoxes = (usable.length ? usable : (result.blocks ?? []).filter(block => block.text.trim()))
      .map(block => block.bbox);
    if (!recognizedBoxes.length) continue;
    const left = Math.max(0, (Math.min(...recognizedBoxes.map(box => box.x0)) - pad) / textWidth);
    const top = Math.max(0, (Math.min(...recognizedBoxes.map(box => box.y0)) - pad) / textHeight);
    const right = Math.min(1, (Math.max(...recognizedBoxes.map(box => box.x1)) - pad) / textWidth);
    const bottom = Math.min(1, (Math.max(...recognizedBoxes.map(box => box.y1)) - pad) / textHeight);
    if (!(right > left && bottom > top)) continue;
    const entry = {
      x: bubble.x + bubble.width * left,
      y: bubble.y + bubble.height * top,
      width: bubble.width * (right - left),
      height: bubble.height * (bottom - top),
      vertical: true,
      text: text.slice(0, 1500),
    };
    appendBlock(recovered, entry);
  }
  if (upgrade && performance.now() < deadline) {
    if (recovered.length >= 2) onFirstPass?.(recovered.slice());
    const small = await upgrade;
    if (small) {
      for (const bubble of retriesWithSmall) {
        if (performance.now() >= deadline) break;
        const { textWidth, textHeight } = prepareCrop(bubble);
        const hit = await readCharspot(small, crop, bubble.weak ? .56 : .43).catch(() => {
          onFallback();
          return undefined;
        });
        if (hit) addHit(bubble, hit, textWidth, textHeight);
      }
    }
  }
  // Whole-page OCR is only useful as a fallback when the crop results are sparse.
  if (recovered.length < (reader ? 1 : 4) && performance.now() < deadline) {
    const page = await recognizePage(worker ?? await getWorker(language), canvas, mode, vertical);
    recovered.push(...page.filter(block => !recovered.some(entry =>
      containsCenter(entry, block) || overlap(entry, block) >= .3 || overlap(block, entry) >= .3)));
  }
  // Flag sound effects so the translation prompt and UI can treat them
  // differently from dialogue (manga feature 4).
  for (const block of recovered) {
    if (looksLikeSoundEffect(block.text, block.vertical === true)) block.sfx = true;
  }
  return recovered;
}

function appendBlock(blocks: ImageText[], entry: ImageText): void {
  if (!blocks.some(block => overlap(entry, block) >= .75 || overlap(block, entry) >= .75)) blocks.push(entry);
}

async function recognizePage(worker: Worker, canvas: HTMLCanvasElement, mode: ImageMode, vertical: boolean) {
  const sparse = mode !== 'image' && !vertical;
  await worker.setParameters({ tessedit_pageseg_mode: sparse ? PSM.SPARSE_TEXT : PSM.AUTO });
  let { data } = await worker.recognize(canvas, {}, { blocks: true });
  if (!data.blocks?.length && !sparse && !vertical) {
    await worker.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT });
    ({ data } = await worker.recognize(canvas, {}, { blocks: true }));
  }
  return (data.blocks ?? []).flatMap(({ text, bbox, confidence }) => {
    const clean = vertical ? cleanJapaneseOcr(text, confidence) : text.trim();
    if (!clean || bbox.x1 <= bbox.x0 || bbox.y1 <= bbox.y0) return [];
    return [{
      text: clean.slice(0, 1500),
      vertical,
      confidence,
      x: bbox.x0 / canvas.width,
      y: bbox.y0 / canvas.height,
      width: (bbox.x1 - bbox.x0) / canvas.width,
      height: (bbox.y1 - bbox.y0) / canvas.height,
    }];
  }).slice(0, 100);
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || sender.tab) return;
  if (message?.type === 'LOCAL_MANGA_TRANSLATE') {
    if (!Array.isArray(message.texts) || message.texts.length > 100 ||
        message.texts.some((text: unknown) => typeof text !== 'string' || text.length > 1500)) return;
    void translateOffline(message.texts).then(translations => respond({ translations }), () => respond({}));
    return true;
  }
  if (message?.type === 'WARM_MANGA_OCR') {
    if (!busy) {
      scheduleRelease(true);
      void warmMangaDetector().catch(() => {});
      if (message.specializedManga === true) {
        const small = message.mangaQuality === 'full';
        void charspotReader(small ? 'full' : 'fast').catch(() => {});
        if (message.mangaQuality === 'hybrid') {
          // Warm Small only if it was already downloaded; Nano may read everything.
          void Promise.all(charspotUrls('small').map(url => caches.match(url, { cacheName: CHARSPOT_CACHE })))
            .then(assets => assets.every(Boolean) ? charspotReader('full') : undefined).catch(() => {});
        }
      }
    }
    respond(true);
    return false;
  }
  if (message?.type !== 'LOCAL_IMAGE_OCR') return;
  if (busy) {
    respond({ error: '另一張圖片正在辨識，請稍後再試' });
    return false;
  }
  busy = true;
  clearTimeout(idle);
  void (async () => {
    try {
      const fast = message.language === 'jpn_vert' && message.fastManga === true;
      const specialized = message.language === 'jpn_vert' && message.specializedManga === true;
      const quality: MangaOcrQuality = message.mangaQuality === 'fast' || message.mangaQuality === 'hybrid' ||
        message.mangaQuality === 'full'
        ? message.mangaQuality
        : fast ? 'fast' : 'full';
      let key: string | undefined;
      if (message.wholeImage && message.mode !== 'image') {
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(message.screenshot));
        const identity = new Uint8Array(digest).join('.');
        key = `${message.language}/${fast}/${specialized}/${quality}/${identity}`;
      }
      let ocrFallback = false;
      let gpuStatus: { state: 'ready' | 'cpu'; detail: string } | undefined;
      const blocks = (key ? recentPages.get(key) : undefined) ??
        await recognize(message.screenshot, message.box, message.language, message.mode, fast, specialized, quality,
          message.mangaGpu === true, () => { ocrFallback = true; },
          typeof message.progressId === 'string' ? blocks => {
            void chrome.runtime.sendMessage({ type: 'MANGA_OCR_FIRST_PASS', id: message.progressId, blocks }).catch(() => {});
           } : undefined,
           (state, detail = '') => { gpuStatus = { state, detail }; });
      if (key && blocks.length && !ocrFallback && !recentPages.has(key)) {
        if (recentPages.size >= 12) recentPages.delete(recentPages.keys().next().value!);
        recentPages.set(key, blocks);
      }
      respond({ blocks, ocrFallback, gpuStatus });
    } catch {
      respond({ error: '本機 OCR 無法完成。首次辨識需下載語言包，請檢查網路後重試。' });
      await releaseWorker().catch(() => {});
    } finally {
      busy = false;
      scheduleRelease(message.mode !== 'image');
    }
  })();
  return true;
});

// 同一個 offscreen 文件兼做本機運算：除了 OCR，也承載 TinyASR 語音辨識
// （無字幕影片的可选引擎）。ASR 有自己独立的訊息監聽，不影響上面的 OCR 路由。
installTinyAsrEngine();
