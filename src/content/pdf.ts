/**
 * PDF Translation Content Script
 * Detects PDF pages, extracts text via pdf.js, shows bilingual overlay panel
 */

import type { LanguageCode, EngineId, UserPreferences } from '../shared/types';
import { sendMessage, downloadText, sleep, truncateText as truncate, escapeHtml, readBooleanPreference, onBooleanPreferenceChange } from '../shared/utils';
import { availableEngines } from '../shared/engine-settings';
import { nearbyTranslationContext, readAIContextPreference } from '../shared/page-settings';
import { UI } from '../shared/tokens';

// ============ PDF.js Integration ============

// Chrome's PDF viewer runs in an extension iframe; we detect PDF pages via URL
function isPdfPage(): boolean {
  if (window.location.pathname.toLowerCase().endsWith('.pdf')) return true;
  if (window.location.href.includes('viewer.html') && window.location.href.includes('.pdf')) return true;
  return false;
}

// ============ State ============

interface PdfSegment {
  text: string;
  page: number;
  y: number;
  height: number;
}

interface PdfTranslationPanel {
  container: HTMLElement | null;
  visible: boolean;
  targetLang: LanguageCode;
  engine: EngineId;
  segments: PdfSegment[];
  currentPage: number;
  totalPages: number;
  translations: Map<string, string>;
}

let pdfState: PdfTranslationPanel | null = null;
// Feature flag (options → 功能開關 → PDF 翻譯). Starts DISABLED so the
// MutationObserver below cannot paint the button during the async storage
// read; initPdfFeature() turns it on once the stored value is known
// (readBooleanPreference falls back to true when storage is unreadable).
let pdfFeatureEnabled = false;

// ============ Styles ============

// ============ PDF Text Extraction ============

/**
 * Extracts text from PDF using pdf.js loaded from extension bundle.
 * For Chrome's native viewer, we intercept via text layer when possible,
 * otherwise fall back to pdf.js direct parsing.
 */
async function extractPdfText(): Promise<{ segments: PdfSegment[]; totalPages: number }> {
  // Check if pdf.js is available (either bundled or in page)
  const pdfjs = await loadPdfJs();
  if (!pdfjs) {
    throw new Error('PDF.js not available');
  }

  const pdfUrl = getPdfUrl();
  if (!pdfUrl) throw new Error('No PDF URL found');

  // pdf.js 4+ dropped the bare-string argument; it needs an options object.
  const doc = await pdfjs.getDocument({ url: pdfUrl }).promise;
  const segments: PdfSegment[] = [];

  for (let pageNum = 1; pageNum <= doc.numPages; pageNum++) {
    const page = await doc.getPage(pageNum);
    const content = await page.getTextContent();

    // Group text items into lines/paragraphs by Y position
    const items = content.items as Array<{
      str: string;
      transform: number[];
      height: number;
      width: number;
    }>;

    const lines = groupIntoLines(items);

    for (const line of lines) {
      const text = line.items.map(i => i.str).join(' ').trim();
      if (text.length < 2) continue;
      segments.push({
        text,
        page: pageNum,
        y: line.y,
        height: line.height,
      });
    }
  }

  return { segments, totalPages: doc.numPages };
}

interface PdfLine {
  y: number;
  height: number;
  items: Array<{ str: string }>;
}

function groupIntoLines(items: Array<{ str: string; transform: number[]; height: number }>): PdfLine[] {
  const lines: PdfLine[] = [];
  const tolerance = 3;

  for (const item of items) {
    if (!item.str.trim()) continue;
    const y = item.transform[5];
    const height = item.height;

    const existing = lines.find(l => Math.abs(l.y - y) < tolerance);
    if (existing) {
      existing.items.push({ str: item.str });
    } else {
      lines.push({ y, height, items: [{ str: item.str }] });
    }
  }

  return lines.sort((a, b) => b.y - a.y); // PDF Y axis is inverted
}

let pdfJsPromise: Promise<any> | undefined;

/**
 * Loads pdf.js from the bundle (built from the `pdfjs-dist` dependency) and
 * points it at the worker copied from that same package version.
 *
 * Two things this replaces: the old build copied `assets/pdf/*.js` by hand and
 * never refreshed them, so the shipped copy sat on 3.11.174 — the version range
 * of CVE-2024-4367 (arbitrary JS execution from a malicious PDF). It also
 * injected a <script> into the host page, which any page CSP could block; the
 * module is bundled into the content script instead, so only the worker file is
 * exposed to the page.
 */
function loadPdfJs(): Promise<any> {
  pdfJsPromise ??= import('pdfjs-dist')
    .then(pdfjs => {
      pdfjs.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('assets/pdf/pdf.worker.min.mjs');
      return pdfjs;
    })
    .catch((error: unknown) => {
      pdfJsPromise = undefined;
      console.error('[IT-PDF] Failed to load pdf.js:', error);
      return null;
    });
  return pdfJsPromise;
}

function getPdfUrl(): string | null {
  // A page served as HTML at a *.pdf URL (previewers, embed shells) is NOT the
  // document: parsing that URL yields a parse error instead of text. The
  // embedded document is the real PDF whenever there is one.
  const embed = document.querySelector('embed[type="application/pdf"]') as HTMLEmbedElement;
  if (embed?.src) return embed.src;
  const iframe = document.querySelector('iframe[src*=".pdf"]') as HTMLIFrameElement;
  if (iframe?.src) return iframe.src;
  if (window.location.href.endsWith('.pdf')) return window.location.href;
  return null;
}

// ============ Panel UI ============

function createPanel(): HTMLElement {
  if (pdfState?.container) return pdfState.container;
  const container = document.createElement('div');
  container.id = 'it-pdf-panel';
  container.innerHTML = `
    <div class="it-pdf-header">
      <h3>PDF 雙語翻譯</h3>
      <button class="it-pdf-close" aria-label="關閉">×</button>
    </div>
    <div class="it-pdf-controls">
      <select class="it-pdf-engine" title="翻譯引擎"></select>
      <select class="it-pdf-target-lang" title="目標語言">
        <option value="zh-TW">中文（繁體）</option>
        <option value="zh-CN">中文（简体）</option>
        <option value="en">English</option>
        <option value="ja">日本語</option>
        <option value="ko">한국어</option>
        <option value="es">Español</option>
        <option value="fr">Français</option>
        <option value="de">Deutsch</option>
      </select>
      <button class="it-primary it-pdf-translate-btn">開始翻譯</button>
      <button class="it-pdf-export-btn" disabled>匯出雙語</button>
      <button class="it-pdf-export-srt-btn" disabled>匯出純文字</button>
    </div>
    <div class="it-pdf-progress"></div>
    <div class="it-pdf-content">
      <div class="it-pdf-empty" style="text-align:center;color:${UI.muted};padding:40px 20px;">
        點擊「開始翻譯」提取並翻譯此 PDF
      </div>
    </div>
  `;

  document.body.appendChild(container);

  // Fill the engine picker and preselect the user's saved defaults. Before
  // this existed the panel hard-coded DeepL, so anyone without a DeepL key saw
  // every PDF translation fail even though Google/Bing were configured.
  void hydratePanelSettings(container);

  // Wire events
  container.querySelector('.it-pdf-close')?.addEventListener('click', () => {
    container.classList.remove('it-open');
  });

  container.querySelector('.it-pdf-translate-btn')?.addEventListener('click', async () => {
    const btn = container.querySelector('.it-pdf-translate-btn') as HTMLButtonElement;
    const select = container.querySelector('.it-pdf-target-lang') as HTMLSelectElement;
    btn.disabled = true;
    btn.textContent = '提取中…';
    try {
      await translatePdf(select.value as LanguageCode);
    } catch (error) {
      showPdfError((error as Error).message);
    } finally {
      btn.disabled = false;
      btn.textContent = '開始翻譯';
    }
  });

  container.querySelector('.it-pdf-export-btn')?.addEventListener('click', exportBilingualText);
  container.querySelector('.it-pdf-export-srt-btn')?.addEventListener('click', exportPlainText);

  pdfState = {
    container,
    visible: false,
    targetLang: 'zh-TW',
    engine: 'google',
    segments: [],
    currentPage: 1,
    totalPages: 0,
    translations: new Map(),
  };

  return container;
}

function showFab(): void {
  if (document.getElementById('it-pdf-fab')) return;
  const fab = document.createElement('button');
  fab.id = 'it-pdf-fab';
  fab.textContent = '🌐 PDF 翻譯';
  fab.addEventListener('click', () => {
    const panel = createPanel();
    panel.classList.toggle('it-open');
  });
  document.body.appendChild(fab);
}

/**
 * Loads the real engine list + defaults from preferences. Failure is
 * non-blocking: the picker keeps its fallback (Google) and the panel still
 * works instead of showing a dead dropdown.
 */
async function hydratePanelSettings(container: HTMLElement): Promise<void> {
  const engineSelect = container.querySelector('.it-pdf-engine') as HTMLSelectElement | null;
  const langSelect = container.querySelector('.it-pdf-target-lang') as HTMLSelectElement | null;
  try {
    const response = await sendMessage<{ ok: boolean; data?: Partial<UserPreferences> }>({
      type: 'GET_PREFERENCES',
    });
    if (!response.ok || !response.data) return;
    const prefs = response.data;

    if (engineSelect) {
      engineSelect.replaceChildren();
      for (const engine of availableEngines(prefs)) {
        const option = document.createElement('option');
        option.value = engine.id;
        option.textContent = engine.displayName;
        engineSelect.appendChild(option);
      }
      const saved = prefs.defaultEngine;
      if (saved && Array.from(engineSelect.options).some(o => o.value === saved)) {
        engineSelect.value = saved;
      } else if (engineSelect.options.length > 0) {
        engineSelect.selectedIndex = 0;
      }
      if (pdfState) pdfState.engine = engineSelect.value as EngineId;
      engineSelect.addEventListener('change', () => {
        if (pdfState) pdfState.engine = engineSelect.value as EngineId;
      });
    }

    if (langSelect) {
      const savedLang = prefs.targetLanguage;
      if (savedLang && Array.from(langSelect.options).some(o => o.value === savedLang)) {
        langSelect.value = savedLang;
      }
      if (pdfState) pdfState.targetLang = langSelect.value as LanguageCode;
      langSelect.addEventListener('change', () => {
        if (pdfState) pdfState.targetLang = langSelect.value as LanguageCode;
      });
    }
  } catch {
    // Background asleep / prefs unavailable — keep the built-in defaults.
  }
}

async function translatePdf(targetLang: LanguageCode): Promise<void> {
  if (!pdfState) return;

  const content = pdfState.container?.querySelector('.it-pdf-content') as HTMLElement;
  const progress = pdfState.container?.querySelector('.it-pdf-progress') as HTMLElement;

  // Extract text
  progress!.classList.add('it-active');
  progress!.textContent = '正在提取 PDF 文字…';

  const { segments, totalPages } = await extractPdfText();
  const aiContext = await readAIContextPreference(location.href).catch(() => false);
  pdfState.segments = segments;
  pdfState.totalPages = totalPages;
  pdfState.targetLang = targetLang;

  progress!.textContent = `共 ${segments.length} 段，${totalPages} 頁。翻譯中…`;
  progress!.style.color = '';

  // Render skeleton
  content!.innerHTML = segments.map((seg, i) => `
    <div class="it-pdf-segment it-loading" data-idx="${i}">
      <div class="it-pdf-original">${escapeHtml(truncate(seg.text, 300))}</div>
      <div class="it-pdf-translated"></div>
    </div>
  `).join('');

  // Translate in batches. Every batch reports its own real outcome: an
  // engine/API failure must never end as "✓ 翻譯完成" with blank rows.
  const BATCH = 10;
  const markFailed = (idx: number, message: string) => {
    const el = content!.querySelector(`[data-idx="${idx}"]`);
    if (!el) return;
    el.classList.remove('it-loading');
    el.classList.add('it-error');
    const translated = el.querySelector('.it-pdf-translated') as HTMLElement | null;
    if (translated) translated.textContent = `翻譯失敗：${message}`;
  };

  let okCount = 0;
  let failCount = 0;
  let lastError = '';

  for (let i = 0; i < segments.length; i += BATCH) {
    const batch = segments.slice(i, i + BATCH);
    progress!.textContent = `翻譯中 ${Math.min(i + BATCH, segments.length)}/${segments.length}`;

    try {
      const response = await sendMessage<{ ok: boolean; data?: { translations: string[] }; error?: { message: string } }>({
        type: 'TRANSLATE_PDF_TEXT',
        payload: {
          texts: batch.map(s => s.text),
          targetLang,
          engine: pdfState.engine,
          context: aiContext ? nearbyTranslationContext(getPdfFileName(),
            segments[i - 1]?.text, segments[i + batch.length]?.text) : undefined,
        },
      });

      if (!response.ok || !response.data) {
        lastError = response.error?.message ?? '翻譯服務沒有回應';
        batch.forEach((_seg, j) => markFailed(i + j, lastError));
        failCount += batch.length;
        continue;
      }

      const results = response.data.translations;
      batch.forEach((seg, j) => {
        const idx = i + j;
        const translated = results[j] ?? '';
        if (!translated) {
          lastError = lastError || '引擎未回傳此段譯文';
          markFailed(idx, lastError);
          failCount++;
          return;
        }
        const el = content!.querySelector(`[data-idx="${idx}"]`);
        if (el) {
          el.classList.remove('it-loading');
          const target = el.querySelector('.it-pdf-translated') as HTMLElement | null;
          if (target) target.textContent = translated;
        }
        pdfState!.translations.set(`${seg.page}:${seg.y}`, translated);
        okCount++;
      });
    } catch (error) {
      lastError = (error as Error).message || '網路或背景服務錯誤';
      for (let j = 0; j < batch.length; j++) markFailed(i + j, lastError);
      failCount += batch.length;
    }

    await sleep(200); // Rate limit
  }

  const total = segments.length;
  progress!.classList.add('it-active');
  progress!.style.color = failCount > 0 ? UI.danger : '';
  if (okCount === 0 && total > 0) {
    progress!.textContent = `✗ 翻譯失敗：${lastError || '未取得任何譯文'}`;
  } else if (failCount > 0) {
    progress!.textContent = `⚠ 完成 ${okCount}／${total} 段，${failCount} 段失敗${lastError ? `：${lastError}` : ''}`;
  } else {
    progress!.textContent = `✓ 翻譯完成（${okCount} 段）`;
    setTimeout(() => progress!.classList.remove('it-active'), 2000);
  }

  // Exports are only meaningful when at least one segment really translated.
  const exportBtn = pdfState.container?.querySelector('.it-pdf-export-btn') as HTMLButtonElement;
  const srtBtn = pdfState.container?.querySelector('.it-pdf-export-srt-btn') as HTMLButtonElement;
  if (exportBtn) exportBtn.disabled = okCount === 0;
  if (srtBtn) srtBtn.disabled = okCount === 0;
}

function showPdfError(message: string): void {
  if (!pdfState?.container) return;
  const content = pdfState.container.querySelector('.it-pdf-content') as HTMLElement;
  if (content) {
    content.innerHTML = `<div style="color:${UI.danger};padding:20px;text-align:center;">${escapeHtml(message)}</div>`;
  }
}

// ============ Export ============

function exportBilingualText(): void {
  if (!pdfState) return;

  const lines: string[] = [];
  for (const seg of pdfState.segments) {
    const translated = pdfState.translations.get(`${seg.page}:${seg.y}`) ?? '';
    lines.push(`[Page ${seg.page}]`);
    lines.push(seg.text);
    if (translated) lines.push(translated);
    lines.push('');
  }

  const fileName = getPdfFileName().replace(/\.pdf$/i, '') + '-bilingual.txt';
  downloadText(lines.join('\n'), fileName, 'text/plain');
}

function exportPlainText(): void {
  if (!pdfState) return;
  const lines = pdfState.segments.map(seg => {
    const translated = pdfState!.translations.get(`${seg.page}:${seg.y}`) ?? '';
    return translated || seg.text;
  });
  const fileName = getPdfFileName().replace(/\.pdf$/i, '') + '-translated.txt';
  downloadText(lines.join('\n\n'), fileName, 'text/plain');
}

function getPdfFileName(): string {
  try {
    return decodeURIComponent(new URL(getPdfUrl() ?? window.location.href).pathname.split('/').pop() ?? 'document');
  } catch {
    return 'document.pdf';
  }
}

// ============ Init ============

function removePdfUi(): void {
  document.getElementById('it-pdf-fab')?.remove();
  pdfState?.container?.remove();
  pdfState = null;
}

async function initPdfFeature(): Promise<void> {
  pdfFeatureEnabled = await readBooleanPreference('enablePdfTranslation');
  if (pdfFeatureEnabled && isPdfPage()) showFab();
}

void initPdfFeature();

onBooleanPreferenceChange('enablePdfTranslation', (enabled) => {
  pdfFeatureEnabled = enabled;
  if (!enabled) {
    removePdfUi();
  } else if (isPdfPage() && !document.getElementById('it-pdf-fab')) {
    showFab();
  }
});

// Also detect dynamically loaded PDFs (e.g. Gmail attachments)
const pdfObserver = new MutationObserver(() => {
  if (pdfFeatureEnabled && isPdfPage() && !document.getElementById('it-pdf-fab')) {
    showFab();
  }
});
pdfObserver.observe(document.documentElement, { childList: true, subtree: true });

// ============ Message Listener ============

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === 'IT_PDF_TOGGLE') {
    if (!pdfFeatureEnabled) {
      sendResponse({ ok: false, error: { message: 'PDF 翻譯已在設定中關閉' } });
      return false;
    }
    const panel = createPanel();
    panel.classList.toggle('it-open');
    sendResponse({ ok: true });
  }
  return false;
});
