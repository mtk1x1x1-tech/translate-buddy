import { MANGA_FONTS, mangaTypography, uncoveredBand, type ImageBox, type ImageMode, type ImageText } from '../shared/image';
import { UI } from '../shared/tokens';

const hostId = 'it-image-translation';
let closeCurrent: (() => void) | undefined;
let stopAutomatic: (() => void) | undefined;
/** Token of the running automatic session, so a resumed page does not start twice. */
let automaticToken: string | undefined;

const MANGA_FONT_FACE_ID = 'it-manga-font-face';
/** Registers the bundled 思源黑體 (Noto Sans TC variable, weights 100–900) so
 * the manga font option works without the user installing anything. The
 * fontsource CSS uses subset files with unicode-range; only the subsets a
 * bubble actually uses are fetched. */
function ensureMangaFontFace(): void {
  if (document.getElementById(MANGA_FONT_FACE_ID)) return;
  const base = chrome.runtime.getURL('assets/fonts/noto/files/');
  void fetch(chrome.runtime.getURL('assets/fonts/noto/noto.css')).then(async response => {
    if (!response.ok) return;
    const css = await response.text();
    const style = document.createElement('style');
    style.id = MANGA_FONT_FACE_ID;
    style.textContent = css.replace(/url\(\.\//g, `url(${base}`);
    document.documentElement.append(style);
  }).catch(() => { /* system fallback fonts still apply */ });
}

interface MangaOverlayView {
  original: boolean;
  editing: boolean;
  closeEditor?: () => void;
  updates: Set<() => void>;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  return node;
}

/** A rendered bubble label awaiting measured font fitting. */
interface FitTask {
  marker: HTMLElement;
  label: HTMLElement;
  vertical: boolean;
  initial: number;
  available: number;
  maxWidth?: number;
  widen?: number;
}

/** Shrink a bubble label until it fits its OCR box, so the translation covers
 * the original text. Falls back to widening (horizontal) or the readable floor
 * size instead of shrinking into illegibility. */
function fitBubbleText({ marker, vertical, initial, available, maxWidth, widen }: FitTask): void {
  let size = Math.max(9, Math.round(initial));
  marker.style.setProperty('--manga-auto-size', `${size}px`);
  // Horizontal markers grow freely (minHeight only), so compare the grown
  // offsetHeight against the OCR box. Vertical markers wrap into extra columns
  // (block axis is horizontal), so more than one column means overflow.
  const overflow = vertical
    ? () => marker.offsetWidth > size * 1.2 + 10
    : () => marker.offsetHeight > available + 1 ||
        (maxWidth !== undefined && marker.scrollWidth > maxWidth + 1);
  let guard = 0;
  while (size > 9 && overflow() && guard++ < 72) {
    size -= 1;
    marker.style.setProperty('--manga-auto-size', `${size}px`);
  }
  if (overflow() && widen !== undefined && marker.scrollWidth > (maxWidth ?? 0) + 1) {
    marker.style.maxWidth = `${widen}px`;
  }
}

function button(text: string, action: () => void): HTMLButtonElement {
  const node = element('button', text);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}

function visibleBox(x1: number, y1: number, x2: number, y2: number): ImageBox | undefined {
  const x = Math.max(0, Math.min(x1, x2));
  const y = Math.max(0, Math.min(y1, y2));
  const width = Math.min(innerWidth, Math.max(x1, x2)) - x;
  const height = Math.min(innerHeight, Math.max(y1, y2)) - y;
  if (width < 8 || height < 8) return;
  return { x: x / innerWidth, y: y / innerHeight, width: width / innerWidth, height: height / innerHeight };
}

function position(node: HTMLElement, box: ImageBox): void {
  Object.assign(node.style, {
    left: `${box.x * 100}vw`, top: `${box.y * 100}vh`,
    width: `${box.width * 100}vw`, height: `${box.height * 100}vh`,
  });
}

function selectImageRegion(token: string, mode: ImageMode, imageUrl?: string, automaticImage?: {
  image: HTMLImageElement;
  box: ImageBox;
  data?: string;
  imageUrl?: string;
  /** Pre-fetch of an image outside the viewport: never fall back to a
   * viewport screenshot, and ignore scroll-driven "moved" aborts. */
  offscreen?: boolean;
  onWholeImage?: () => void;
  onOcrFallback?: () => void;
  onFirstTranslation?: (count: number, reviewing: boolean) => void;
  onTranslationLocation?: (location: string) => void;
  onTranslationError?: (reason: string) => void;
  closes: Set<() => void>;
  view: MangaOverlayView;
}, supplement?: { view: MangaOverlayView; closes: Set<() => void> }): Promise<number> | void {
  if (!automaticImage) closeCurrent?.();
  const events = new AbortController();
  const { signal } = events;
  const host = element('div');
  if (!automaticImage) host.id = hostId;
  host.style.cssText = 'all:initial!important;position:fixed!important;inset:0!important;pointer-events:none!important;z-index:2147483647!important';
  const shadow = host.attachShadow({ mode: 'closed' });
  const style = element('style', `
    :host { font: 14px/1.5 system-ui, sans-serif; color: white; }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    dialog { position: fixed; inset: 0; margin: 0; border: 0; padding: 0; width: 100%; height: 100%;
      max-width: none; max-height: none; background: transparent; cursor: crosshair; touch-action: none; color: inherit;
      pointer-events: auto; }
    dialog::backdrop { background: rgba(0,0,0,0.16); }
    .hint { position: absolute; top: 12px; left: 50%; transform: translateX(-50%); background: ${UI.panel}; padding: 8px 12px; border-radius: 8px; }
    .box { position: absolute; border: 2px solid ${UI.box}; background: ${UI.box}20; pointer-events: none; }
    aside { position: absolute; right: 12px; bottom: 12px; width: max-content; max-width: min(360px, calc(100% - 24px)); max-height: 55%;
      overflow: auto; padding: 12px; border-radius: 10px; background: ${UI.panel}; box-shadow: 0 4px 18px rgba(0,0,0,0.45); pointer-events: auto; }
    header { display: flex; align-items: center; gap: 6px; }
    header strong { flex: 1; }
    button { font: inherit; cursor: pointer; border: 1px solid ${UI.panelBorder}; background: ${UI.panelButton}; color: white; border-radius: 6px; }
    ol { padding-inline-start: 1.7em; margin-block-end: 0; }
    li { padding-block: 4px; overflow-wrap: anywhere; }
    summary { cursor: pointer; color: ${UI.panelLink}; }
    .marks { position: absolute; transform-origin: top left; }
    .mark { position: absolute; display: grid; place-items: center; width: max-content; padding: 2px 4px; border: 0;
      background: white; color: ${UI.markText}; border-radius: 2px; font: 600 14px/1.2 system-ui, sans-serif;
      text-align: center; overflow-wrap: anywhere; }
    .mark > span { display: block; width: 100%; }
    .mark.vertical { width: max-content; }
    .mark.vertical > span { width: max-content; writing-mode: vertical-rl; text-orientation: mixed;
      line-break: strict; white-space: normal; }
    .mark.manga { font-family: var(--manga-font, system-ui, sans-serif);
      font-size: var(--manga-size, var(--manga-auto-size, 14px)); }
    .mark.sfx { font-style: italic; border: 1px dashed ${UI.markOutline}; }
    .marks.editing .mark.manga { pointer-events: auto; cursor: pointer; outline: 2px solid ${UI.markOutline}; }
    .mark.missing { display: none; }
    .marks.editing .mark.missing { display: grid; background: ${UI.markMissingBg}; }
    textarea { width: 100%; min-height: 5em; margin-block: 8px; font: inherit; }
  `);
  shadow.append(style);
  document.documentElement.append(host);
  const close = () => {
    events.abort();
    host.remove();
    automaticImage?.closes.delete(close);
    supplement?.closes.delete(close);
    if (closeCurrent === close) closeCurrent = undefined;
  };
  if (automaticImage) {
    automaticImage.closes.add(close);
    return translate(automaticImage.box, automaticImage.image);
  }
  closeCurrent = close;
  supplement?.closes.add(close);

  const dialog = element('dialog');
  const hint = element('div', supplement ? '框選漏掉的氣泡，再輸入原文'
    : mode === 'image' ? '拖曳框選圖片區域' : '拖曳框選可見的漫畫頁面');
  hint.className = 'hint';
  hint.append(' · ', button('取消（Esc）', close));
  dialog.setAttribute('aria-label', hint.firstChild?.textContent ?? '圖片框選');
  const selection = element('div');
  let expires: ReturnType<typeof setTimeout> | undefined;
  selection.className = 'box';
  selection.hidden = true;
  dialog.append(hint, selection);
  shadow.append(dialog);
  let start: PointerEvent | undefined;
  dialog.addEventListener('cancel', close);
  dialog.addEventListener('pointerdown', event => {
    if (!event.isTrusted || event.button !== 0 || start || event.composedPath().includes(hint)) return;
    start = event;
    dialog.setPointerCapture(event.pointerId);
  });
  const updateBox = (event: PointerEvent) => {
    if (!event.isTrusted || start?.pointerId !== event.pointerId) return;
    return visibleBox(start.clientX, start.clientY, event.clientX, event.clientY);
  };
  dialog.addEventListener('pointermove', event => {
    const box = updateBox(event);
    selection.hidden = !box;
    if (box) position(selection, box);
  });
  dialog.addEventListener('pointercancel', () => {
    start = undefined;
    selection.hidden = true;
  });
  dialog.addEventListener('pointerup', event => {
    const box = updateBox(event);
    start = undefined;
    if (box) void translate(box);
  });

  // shortcut: a unique visible URL identifies the right-clicked image; ambiguous or framed images use manual selection.
  if (imageUrl) {
    const matches = Array.from(document.images).filter(image => (image.currentSrc || image.src) === imageUrl);
    if (matches.length === 1) {
      const rect = matches[0].getBoundingClientRect();
      const box = visibleBox(rect.left, rect.top, rect.right, rect.bottom);
      if (box) {
        void translate(box, matches[0]);
        return;
      }
    }
  }
  dialog.showModal();
  expires = setTimeout(close, 119_000);
  signal.addEventListener('abort', () => clearTimeout(expires), { once: true });

  async function translate(box: ImageBox, image?: HTMLImageElement): Promise<number> {
    if (!automaticImage) {
      clearTimeout(expires);
      dialog.remove();
    }
    ensureMangaFontFace();
    const markers = element('div');
    markers.className = 'marks';
    // Manga typography applies to webtoon (mode 'image') bubbles too — the
    // reader-facing look is the same overlay, just horizontal text.
    {
      const apply = (saved: Parameters<typeof mangaTypography>[0]) => {
        const { font, size } = mangaTypography(saved);
        markers.style.setProperty('--manga-font', MANGA_FONTS[font]);
        if (size) markers.style.setProperty('--manga-size', `${size}px`);
        else markers.style.removeProperty('--manga-size');
      };
      let changed = false;
      const onStorageChange = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
        if (area !== 'local' || !changes.mangaTypography) return;
        changed = true;
        apply(changes.mangaTypography.newValue);
      };
      chrome.storage.onChanged.addListener(onStorageChange);
      signal.addEventListener('abort', () => chrome.storage.onChanged.removeListener(onStorageChange), { once: true });
      void chrome.storage.local.get('mangaTypography').then(result => {
        if (!changed && !signal.aborted) apply(result.mangaTypography);
      }).catch(() => {});
    }
    const fullRect = automaticImage?.data ? image?.getBoundingClientRect() : undefined;
    let region = fullRect ? { x: fullRect.left, y: fullRect.top, width: fullRect.width, height: fullRect.height } : {
      x: box.x * innerWidth, y: box.y * innerHeight,
      width: box.width * innerWidth, height: box.height * innerHeight,
    };
    markers.style.width = `${region.width}px`;
    const surfaceAt = (x: number, y: number) => document.elementsFromPoint(x, y)
      .map(element => element.closest('img, canvas')).find(Boolean);
    const firstSurface = surfaceAt(region.x + 1, region.y + 1);
    const surface = image ?? (firstSurface === surfaceAt(region.x + region.width - 1, region.y + region.height - 1)
      ? firstSurface : null);
    const originalSource = surface instanceof HTMLImageElement ? surface.currentSrc : undefined;
    // Feature 2: stable per-image key so manual bubble corrections survive a
    // reload of the same image. Manual selections without a discoverable image
    // source get undefined and translate without persisting.
    const imageKey = automaticImage?.imageUrl ?? originalSource;
    const initialRect = surface?.getBoundingClientRect();
    const initialScrollX = scrollX;
    const initialScrollY = scrollY;
    const view = automaticImage?.view ?? supplement?.view;
    let editable = false;
    const placeMarkers = () => {
      const current = surface?.getBoundingClientRect();
      markers.hidden = (view?.original ?? showOriginal) ||
        (!!surface && (!surface.isConnected || !current?.width || !current.height)) ||
        (surface instanceof HTMLImageElement && surface.currentSrc !== originalSource);
      markers.classList.toggle('editing', editable && (view?.editing ?? false));
      for (const marker of markers.querySelectorAll<HTMLButtonElement>('button.mark')) {
        marker.tabIndex = editable && (view?.editing ?? false) ? 0 : -1;
      }
      if (initialRect?.width && initialRect.height && current) {
        const scaleX = current.width / initialRect.width;
        const scaleY = current.height / initialRect.height;
        markers.style.left = `${current.left + (region.x - initialRect.left) * scaleX}px`;
        markers.style.top = `${current.top + (region.y - initialRect.top) * scaleY}px`;
        markers.style.transform = `scale(${scaleX}, ${scaleY})`;
      } else {
        markers.style.left = `${region.x + initialScrollX - scrollX}px`;
        markers.style.top = `${region.y + initialScrollY - scrollY}px`;
      }
    };
    if (view) {
      view.updates.add(placeMarkers);
      signal.addEventListener('abort', () => view.updates.delete(placeMarkers), { once: true });
    }
    let showOriginal = false;
    const original = button('查看原圖', () => {
      showOriginal = !showOriginal;
      placeMarkers();
      original.textContent = showOriginal ? '顯示譯文' : '查看原圖';
    });
    original.hidden = true;
    const panel = element('aside');
    const header = element('header');
    header.append(element('strong', mode === 'image' ? '圖片翻譯' : '漫畫翻譯（試用）'));
    if (!supplement) header.append(original);
    header.append(button('關閉', close));
    const status = element('div', '正在辨識…首次使用會下載 OCR 語言包。');
    status.setAttribute('role', 'status');
    panel.append(header, status);
    let moved = false;
    let captured = false;
    const onViewChange = () => {
      if (!captured && !automaticImage?.data && !automaticImage?.offscreen) moved = true;
      placeMarkers();
    };
    window.addEventListener('scroll', event => {
      if (!event.composedPath().includes(panel)) onViewChange();
    }, { capture: true, signal });
    window.addEventListener('resize', onViewChange, { signal });
    if (surface) {
      const observer = new ResizeObserver(placeMarkers);
      observer.observe(surface);
      surface.addEventListener('load', placeMarkers, { signal });
      signal.addEventListener('abort', () => observer.disconnect(), { once: true });
    }

    type ImageTranslation = {
      blocks: ImageText[]; translations: string[]; translationFailed?: boolean; wholeImage?: boolean;
      ocrFallback?: boolean;
      translationLocation?: string;
      /** 整批失敗的真實原因（背景回傳），如實呈現，不吞掉。 */
      translationError?: string;
      reviewing?: boolean;
    };
    let transcript: HTMLDetailsElement | undefined;
    let closeEditor: (() => void) | undefined;
    function editBubble(data: ImageTranslation, index: number, trigger?: HTMLElement): void {
      if (!editable || signal.aborted) return;
      closeEditor?.();
      view?.closeEditor?.();
      const block = data.blocks[index];
      const editor = element('aside');
      const input = element('textarea');
      input.value = block.text;
      input.maxLength = 1000;
      input.setAttribute('aria-label', '漫畫氣泡原文');
      const direction = element('input');
      direction.type = 'checkbox';
      direction.checked = block.vertical === true;
      const directionLabel = element('label');
      directionLabel.append(direction, ' 直排');
      const feedback = element('div');
      feedback.setAttribute('role', 'status');
      const dismiss = () => {
        editor.remove();
        signal.removeEventListener('abort', dismiss);
        closeEditor = undefined;
        if (view?.closeEditor === cancel) view.closeEditor = undefined;
      };
      const submit = button('只重翻這一格', async () => {
        const text = input.value.trim();
        if (!text) {
          feedback.textContent = '請輸入氣泡原文';
          return;
        }
        input.disabled = direction.disabled = submit.disabled = true;
        feedback.textContent = '正在重翻…';
        try {
          const response = await chrome.runtime.sendMessage({
            type: 'CAPTURE_IMAGE_REGION',
            payload: { correction: { text, vertical: direction.checked, mode }, imageKey },
          });
          if (!editor.isConnected || signal.aborted) return;
          if (!response?.ok || !response.data?.translated) throw new Error(response?.error?.message || '重翻失敗');
          block.text = text;
          block.vertical = direction.checked;
          data.translations[index] = response.data.translated;
          dismiss();
          render({ ...data, wholeImage: false, translationFailed: false }, true);
          if (supplement) {
            panel.remove();
            if (closeCurrent === close) closeCurrent = undefined;
          }
          markers.querySelectorAll<HTMLElement>('.mark')[index]?.focus();
        } catch (error) {
          if (editor.isConnected) feedback.textContent = (error as Error).message;
        } finally {
          input.disabled = direction.disabled = submit.disabled = false;
        }
      });
      const cancel = () => {
        dismiss();
        if (supplement && !data.translations.some(Boolean)) close();
        else trigger?.focus();
      };
      closeEditor = dismiss;
      if (view) view.closeEditor = cancel;
      signal.addEventListener('abort', dismiss, { once: true });
      editor.append(element('strong', '修正漫畫氣泡'), input, directionLabel, ' ',
        submit, ' ', button('取消', cancel), feedback);
      editor.addEventListener('keydown', event => {
        if (event.key === 'Escape') cancel();
      });
      shadow.append(editor);
      input.focus();
      input.select();
    }

    function render(data: ImageTranslation, final = false): number {
      const { blocks, translations, translationFailed, wholeImage, ocrFallback } = data;
      editable = final && mode !== 'image';
      markers.replaceChildren();
      transcript?.remove();
      if (ocrFallback) automaticImage?.onOcrFallback?.();
      if (wholeImage && initialRect) {
        region = { x: initialRect.left, y: initialRect.top, width: initialRect.width, height: initialRect.height };
        markers.style.width = `${region.width}px`;
        moved = false;
        automaticImage?.onWholeImage?.();
      }
      const translatedCount = translations.filter(text => text?.trim()).length;
      status.textContent = !blocks.length ? '沒有辨識出文字。請確認語言或縮小範圍重試。'
        : translationFailed || !translatedCount
          ? `翻譯引擎沒有回傳譯文，以下是辨識到的原文。${data.translationError ? `（${data.translationError}）` : ''}`
        : translatedCount < blocks.length ? '部分區域未取得可用譯文，已保留原文。' : '';
      if (ocrFallback) status.prepend('漫畫專用 OCR 暫時無法使用，本次改用原本的辨識引擎。 ');
      const list = element('ol');
      const fitQueue: FitTask[] = [];
      let labelCount = 0;
      blocks.forEach((block, index) => {
        const translation = translations[index]?.trim();
        const item = element('li');
        if (translation) {
          const details = element('details');
          details.append(element('summary', '查看原文'), element('div', block.text));
          item.append(element('div', translation), details);
        } else {
          item.textContent = block.text;
        }
        if (editable) item.append(' ', button('修正原文', () => editBubble(data, index)));
        list.append(item);

        if ((!translation && !editable) || moved) return;
        const marker = editable ? button('', () => editBubble(data, index, marker)) : element('div');
        marker.className = 'mark';
        if (editable) marker.setAttribute('aria-label', `修正氣泡：${block.text || '漏掉的氣泡'}`);
        if (!translation) marker.classList.add('missing');
        marker.classList.add('manga');
        if (block.sfx) marker.classList.add('sfx');
        const width = region.width * block.width;
        const height = region.height * block.height;
        Object.assign(marker.style, {
          top: `${region.height * block.y}px`, minWidth: `${width}px`, minHeight: `${height}px`,
        });
        const label = element('span', translation || '修正');
        const fit: FitTask = { marker, label, vertical: block.vertical === true, initial: 14, available: height };
        if (block.vertical) {
          marker.classList.add('vertical');
          marker.style.right = `${region.width * (1 - block.x - block.width)}px`;
          const pixelScale = Math.min(devicePixelRatio || 1, 1);
          fit.initial = Math.round(Math.max(11 / pixelScale, Math.min(18 / pixelScale, width * .53)));
          fit.available = Math.max(24, height - 4);
          label.style.height = `max(2em, ${fit.available}px)`;
        } else {
          marker.style.left = `${region.width * block.x}px`;
          fit.available = height;
          fit.maxWidth = Math.max(width, 48);
          fit.widen = Math.max(width, Math.min(280, region.width));
          fit.initial = Math.max(10, Math.min(46, Math.round(height * .92)));
          marker.style.maxWidth = `${fit.maxWidth}px`;
        }
        marker.append(label);
        markers.append(marker);
        if (translation) {
          labelCount++;
          fitQueue.push(fit);
        }
      });
      if (blocks.length) {
        transcript = element('details');
        transcript.open = !labelCount;
        transcript.append(element('summary', '文字對照'), list);
        panel.append(transcript);
      }
      if (moved) {
        if (automaticImage) throw new Error('畫面移動時無法準確定位，請停在圖片上重試');
        status.textContent = '擷取時畫面已移動。請重新框選以在圖上顯示譯文。';
      }
      if (markers.childElementCount) {
        shadow.append(markers);
        placeMarkers();
        // Measured shrink-to-fit: the translated label covers the original
        // text box instead of using a fixed readable size.
        for (const task of fitQueue) fitBubbleText(task);
        original.hidden = !labelCount;
      }
      return labelCount;
    }

    if (supplement) {
      const data = { blocks: [{ text: '', x: 0, y: 0, width: 1, height: 1, vertical: region.height > region.width }], translations: [] };
      captured = true;
      render(data, true);
      shadow.append(panel);
      editBubble(data, 0);
      return 0;
    }

    let firstCount = 0;
    let draft: ImageTranslation | undefined;
    try {
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      if (signal.aborted) return 0;
      if (moved) throw new Error('畫面已移動，請重新框選');
      const progressId = automaticImage && mode !== 'image' ? crypto.getRandomValues(new Uint32Array(4)).join('-') : undefined;
      const showProgress = (
        message: { type?: string; token?: string; count?: number; id?: string; data?: ImageTranslation },
        sender: chrome.runtime.MessageSender,
      ) => {
        if (sender.id !== chrome.runtime.id || message.token !== token || signal.aborted) return;
        if (message.type === 'IMAGE_CAPTURED') {
          captured = true;
          if (!automaticImage) shadow.append(panel);
        } else if (message.type === 'IMAGE_OCR_DONE') {
          status.textContent = `正在翻譯 ${message.count} 段文字…`;
        } else if (message.type === 'MANGA_FIRST_TRANSLATIONS' && progressId && message.id === progressId &&
            message.data && (!moved || message.data.wholeImage) &&
            surface instanceof HTMLImageElement && surface.isConnected && surface.currentSrc === originalSource) {
          draft = message.data;
          firstCount = render(draft);
          if (firstCount) automaticImage?.onFirstTranslation?.(firstCount, message.data.reviewing === true);
        }
      };
      chrome.runtime.onMessage.addListener(showProgress);
      let response;
      try {
        response = await chrome.runtime.sendMessage({
          type: 'CAPTURE_IMAGE_REGION',
          payload: {
            token, box, imageData: automaticImage?.data, imageUrl: automaticImage?.imageUrl, progressId,
            offscreen: automaticImage?.offscreen === true || undefined,
            imageKey,
          },
        });
      } finally {
        chrome.runtime.onMessage.removeListener(showProgress);
      }
      if (signal.aborted) return 0;
      if (!response?.ok) throw new Error(response?.error?.message || '圖片翻譯失敗');
      const data = response.data as ImageTranslation;
      if (data.translationLocation) automaticImage?.onTranslationLocation?.(data.translationLocation);
      if (data.translationError) automaticImage?.onTranslationError?.(data.translationError);
      const result = firstCount && !data.translations.some(Boolean) ? draft ?? data : data;
      const labelCount = render(result, true);
      if (automaticImage) {
        if (!labelCount && (mode === 'image' || !result.blocks.length)) close();
        return labelCount;
      }
    } catch (error) {
      if (automaticImage) {
        if (draft && firstCount) return render(draft, true);
        close();
        throw error;
      }
      status.textContent = error instanceof Error ? error.message : '圖片翻譯失敗';
    }
    if (!signal.aborted) shadow.append(panel);
    return 0;
  }
}

function startAutomatic(token: string, mode: ImageMode, continuous: boolean): void {
  stopAutomatic?.();
  closeCurrent?.();
  automaticToken = token;
  const events = new AbortController();
  const { signal } = events;
  const closes = new Set<() => void>();
  const view: MangaOverlayView = { original: false, editing: false, updates: new Set() };
  const seen = new WeakMap<HTMLImageElement, { src: string; bands?: [number, number][]; full?: boolean }>();
  const translatedSources = new WeakMap<HTMLImageElement, string>();
  const host = element('div');
  host.style.cssText = 'all:initial!important;position:fixed!important;top:12px!important;right:12px!important;z-index:2147483647!important';
  const shadow = host.attachShadow({ mode: 'closed' });
  const toolbar = element('div');
  toolbar.style.cssText = `display:flex;align-items:center;gap:8px;padding:8px;background:${UI.panel};color:white;border-radius:8px;font:14px system-ui`;
  const status = element('span', '等待內容圖片…');
  status.setAttribute('role', 'status');
  const stop = () => {
    events.abort();
    for (const close of closes) close();
    host.remove();
    void chrome.runtime.sendMessage({ type: 'STOP_AUTO_IMAGE', payload: { token } }).catch(() => {});
    if (stopAutomatic === stop) stopAutomatic = undefined;
    if (automaticToken === token) automaticToken = undefined;
  };
  stopAutomatic = stop;
  const original = button('查看原圖', () => {
    view.closeEditor?.();
    view.original = !view.original;
    original.textContent = view.original ? '顯示譯文' : '查看原圖';
    original.setAttribute('aria-pressed', String(view.original));
    for (const update of view.updates) update();
  });
  original.setAttribute('aria-pressed', 'false');
  toolbar.append(status, original);
  if (mode !== 'image') {
    const edit = button('修正氣泡', () => {
      view.editing = !view.editing;
      view.closeEditor?.();
      if (view.editing && view.original) original.click();
      if (!view.editing) closeCurrent?.();
      edit.textContent = view.editing ? '完成修正' : '修正氣泡';
      edit.setAttribute('aria-pressed', String(view.editing));
      add.hidden = !view.editing;
      status.textContent = view.editing ? '點選氣泡修改原文，或框選漏掉的氣泡' : '已恢復自動翻譯';
      for (const update of view.updates) update();
      if (!view.editing) schedule();
    });
    edit.setAttribute('aria-pressed', 'false');
    const add = button('補框', () => selectImageRegion(token, mode, undefined, undefined, { view, closes }));
    add.hidden = true;
    toolbar.append(edit, add);
  }
  toolbar.append(button('關閉自動翻圖', stop));
  shadow.append(toolbar);
  document.documentElement.append(host);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let busy = false;
  let attempts = 0;
  let translated = 0;
  const maxAttempts = mode === 'image' ? 200 : 60;
  const expiry = setTimeout(stop, 30 * 60_000);
  const schedule = () => {
    if (timer !== undefined || signal.aborted || busy || view.editing || document.hidden || attempts >= maxAttempts) return;
    timer = setTimeout(() => {
      timer = undefined;
      void scan();
    }, 150);
  };
  const observer = new MutationObserver(schedule);
  observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['src', 'srcset'] });
  window.addEventListener('scroll', schedule, { capture: true, passive: true, signal });
  window.addEventListener('resize', schedule, { signal });
  window.addEventListener('load', schedule, { capture: true, signal });
  document.addEventListener('visibilitychange', schedule, { signal });
  signal.addEventListener('abort', () => {
    observer.disconnect();
    clearTimeout(expiry);
    clearTimeout(timer);
  }, { once: true });
  schedule();

  async function scan(): Promise<void> {
    if (signal.aborted || busy || view.editing || document.hidden || attempts >= maxAttempts) return;
    const images = Array.from(document.images).slice(0, 1500);
    const candidates: { image: HTMLImageElement; box: ImageBox }[] = [];
    for (const image of images) {
      if (!image.complete || image.naturalWidth < 180 || image.naturalHeight < 100) continue;
      const record = seen.get(image);
      const previous = record?.src === image.currentSrc ? record : undefined;
      if (previous?.full) continue;
      const visible = visibleImageBand(image, previous?.bands);
      if (visible && visible.box.width * innerWidth >= 120 && visible.box.height * innerHeight >= (previous?.bands ? 24 : 75)) {
        candidates.push({ image, box: visible.box });
      }
    }
    candidates.sort((a, b) => b.box.width * b.box.height - a.box.width * a.box.height);
    const candidate = candidates[0];
    if (!candidate) {
      // Nothing in view — catch up on the webtoon images below the viewport.
      if (continuous && mode === 'image' && !document.hidden) await prefetchAhead(images, -1);
      return;
    }
    const { image } = candidate;
    const src = image.currentSrc;
    const previous = seen.get(image);
    const record = previous?.src === src ? previous : { src };
    seen.set(image, record);
    busy = true;
    attempts++;
    const startedAt = performance.now();
    let capturedAt: number | undefined;
    let recognizedAt: number | undefined;
    let firstTranslationAt: number | undefined;
    let ocrFallback = false;
    let translationLocation: string | undefined;
    let translationError: string | undefined;
    status.textContent = '正在讀取圖片…';
    try {
      const data = record.bands ? undefined : readImagePixels(image);
      const imageUrl = record.bands || data ? undefined : src;
      if (signal.aborted || !image.isConnected || image.currentSrc !== src) return;
      const visible = visibleImageBand(image, record.bands);
      if (!visible) return;
      if (data) {
        record.full = true;
      } else {
        (record.bands ??= []).push(visible.band);
        toolbar.style.visibility = 'hidden';
      }
      const showToolbar = (message: { type?: string; token?: string; count?: number }, sender: chrome.runtime.MessageSender) => {
        if (sender.id !== chrome.runtime.id || message.token !== token || signal.aborted) return;
        if (message.type === 'IMAGE_CAPTURED') {
          capturedAt = performance.now();
          toolbar.style.visibility = '';
          status.textContent = '正在辨識圖片文字…';
        } else if (message.type === 'IMAGE_OCR_DONE') {
          recognizedAt = performance.now();
          if (firstTranslationAt === undefined) status.textContent = `正在翻譯 ${message.count} 段文字…`;
        }
      };
      chrome.runtime.onMessage.addListener(showToolbar);
      try {
        const count = await selectImageRegion(token, mode, undefined, {
          image, box: visible.box, data, imageUrl, closes, view,
          onWholeImage: () => { record.full = true; },
          onOcrFallback: () => { ocrFallback = true; },
          onTranslationLocation: location => { translationLocation = location; },
          onTranslationError: reason => { translationError = reason; },
          onFirstTranslation: (count, reviewing) => {
            firstTranslationAt = performance.now();
            status.textContent = reviewing ? `已顯示 ${count} 段本機初譯，正在用原本引擎重翻…`
              : `已顯示 ${count} 段，正在補譯其餘文字…`;
          },
        });
        if (count && translatedSources.get(image) !== src) {
          translatedSources.set(image, src);
          translated++;
        }
        const finishedAt = performance.now();
        const seconds = (ms: number) => (ms / 1000).toFixed(1);
        status.textContent = count
          ? `已翻譯 ${translated} 張 · 本次 ${count} 段／${seconds(finishedAt - startedAt)} 秒`
          : `這張圖未取得可用譯文，保留原文。${translationError ? `（${translationError}）` : ''}`;
        if (ocrFallback) status.textContent += '（已切回原 OCR）';
        if (translationLocation) status.textContent += `（${translationLocation}）`;
        status.title = capturedAt !== undefined && recognizedAt !== undefined
          ? `擷取 ${seconds(capturedAt - startedAt)} 秒｜辨識 ${seconds(recognizedAt - capturedAt)} 秒｜翻譯 ${seconds(finishedAt - recognizedAt)} 秒`
          : '';
        if (firstTranslationAt !== undefined) status.title += `｜首批 ${seconds(firstTranslationAt - startedAt)} 秒`;
        // Only look ahead to the adjacent, already-loaded reader image.
        // Pages that live at another URL resume through RESUME_AUTO_IMAGE.
        if (count && continuous && mode !== 'image' && candidates.length === 1 && !signal.aborted && !document.hidden) {
          const next = images[images.indexOf(image) + 1];
          if (next?.complete && next.naturalWidth >= 180 && next.naturalHeight >= 100 && !seen.has(next)) {
            const rect = next.getBoundingClientRect();
            const current = image.getBoundingClientRect();
            if (rect.top >= innerHeight && rect.top <= innerHeight * 2 &&
                rect.width >= current.width * 0.8 && rect.width <= current.width * 1.2 &&
                rect.height >= rect.width * 0.8) {
              const nextData = readImagePixels(next);
              if (nextData && nextData.length <= 8_000_000) {
                await chrome.runtime.sendMessage({
                  type: 'CAPTURE_IMAGE_REGION',
                  payload: { token, box: { x: 0, y: 0, width: 1, height: 1 }, imageData: nextData, prefetch: true,
                    imageKey: next.currentSrc || next.src || undefined },
                }).catch(() => {});
              }
            }
          }
        }
        // Webtoon readers: translate the images below the viewport so the text
        // is already rendered when the reader scrolls down.
        if (continuous && mode === 'image' && !signal.aborted && !document.hidden) {
          await prefetchAhead(images, images.indexOf(image));
        }
      } finally {
        chrome.runtime.onMessage.removeListener(showToolbar);
        toolbar.style.visibility = '';
      }
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : '這張圖片無法翻譯';
    } finally {
      busy = false;
      if (attempts >= maxAttempts) status.textContent = `已處理 ${maxAttempts} 張圖片，翻譯成功 ${translated} 張`;
      else schedule();
    }
  }

  /** Webtoon readers (Naver-style strips): pre-translate already-loaded images
   * below the viewport so the text is ready when the reader scrolls down.
   * Serialized with the main scanner through `busy`; offscreen overlays ignore
   * the "moved" guard, so scrolling during prefetch does not abort them. */
  async function prefetchAhead(images: HTMLImageElement[], fromIndex: number): Promise<void> {
    if (signal.aborted || document.hidden || view.editing) return;
    let budget = 4;
    let done = 0;
    for (let i = fromIndex + 1; i < images.length && budget > 0; i++) {
      const image = images[i];
      const src = image.currentSrc || image.src;
      if (!image.isConnected || !src) continue;
      const record = seen.get(image);
      if (record?.src === src && (record.full || record.bands)) continue;
      if (image.naturalWidth > 0 && (image.naturalWidth < 180 || image.naturalHeight < 100)) continue;
      if (!(await ensureImageLoaded(image))) continue;
      if (signal.aborted || view.editing || document.hidden) return;
      const nextSrc = image.currentSrc || image.src;
      if (!nextSrc) continue;
      const nextRecord: { src: string; bands?: [number, number][]; full?: boolean } =
        seen.get(image)?.src === nextSrc ? seen.get(image)! : { src: nextSrc };
      seen.set(image, nextRecord);
      budget--;
      status.textContent = '預先翻譯還沒看到的圖…';
      try {
        const count = await selectImageRegion(token, mode, undefined, {
          image, box: { x: 0, y: 0, width: 0.5, height: 0.5 }, imageUrl: nextSrc, offscreen: true, closes, view,
          onWholeImage: () => { nextRecord.full = true; },
        });
        if (count) done++;
        else nextRecord.bands = [[0, 1]];
      } catch {
        // Unreachable or undownloadable image — remember it so the scanner
        // stops revisiting it.
        nextRecord.bands = [[0, 1]];
      }
    }
    if (done) status.textContent = `已預先翻譯 ${done} 張後續圖片`;
  }
}

function visibleImageBand(
  image: HTMLImageElement, covered?: readonly [number, number][],
): { box: ImageBox; band: [number, number] } | undefined {
  const rect = image.getBoundingClientRect();
  if (!rect.height) return;
  const top = Math.max(0, -rect.top / rect.height);
  const bottom = Math.min(1, (innerHeight - rect.top) / rect.height);
  if (top >= bottom) return;
  const band: [number, number] = covered ? uncoveredBand(top, bottom, covered) : [top, bottom];
  const box = visibleBox(rect.left, rect.top + rect.height * band[0], rect.right, rect.top + rect.height * band[1]);
  return box ? { box, band } : undefined;
}

function readImagePixels(image: HTMLImageElement): string | undefined {
  const canvas = element('canvas');
  const scale = Math.min(1, 2600 / Math.max(image.naturalWidth, image.naturalHeight));
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  try {
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) return;
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.92);
  } catch {
    // A cross-origin image without CORS can only be read from the visible tab.
    return undefined;
  }
}

/** Force a lazy image to load (native loading=lazy or JS data-src) and wait
 * for it. Returns true when the image is complete and decodable. */
function ensureImageLoaded(image: HTMLImageElement, timeout = 8000): Promise<boolean> {
  if (image.complete && image.naturalWidth > 0) return Promise.resolve(true);
  const deferred = image.getAttribute('data-src') || image.dataset?.src || undefined;
  if (deferred && !image.getAttribute('src')) image.src = deferred;
  if (image.loading === 'lazy') image.loading = 'eager';
  if (image.complete) return Promise.resolve(image.naturalWidth > 0);
  return new Promise(resolve => {
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      image.removeEventListener('load', onLoad);
      image.removeEventListener('error', onError);
      resolve(ok);
    };
    const onLoad = () => finish(image.naturalWidth > 0);
    const onError = () => finish(false);
    const timer = setTimeout(() => finish(false), timeout);
    image.addEventListener('load', onLoad);
    image.addEventListener('error', onError);
  });
}

const contentState = globalThis as typeof globalThis & { itImageTranslationReady?: boolean };
if (!contentState.itImageTranslationReady) {
  contentState.itImageTranslationReady = true;
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id) return;
    if (message?.type === 'RESUME_AUTO_IMAGE') {
      // Injected by the background after the reader navigated to another page.
      if (!automaticToken) startAutomatic(message.token, message.mode, message.continuous === true);
      respond(true);
      return;
    }
    if (message?.type !== 'SELECT_IMAGE_REGION') return;
    if (message.automatic) startAutomatic(message.token, message.mode, message.continuous === true);
    else {
      stopAutomatic?.();
      selectImageRegion(message.token, message.mode, message.imageUrl);
    }
    respond(true);
  });
}
