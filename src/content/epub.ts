/**
 * EPUB Translation Content Script
 * Detects EPUB reader pages (e.g., web readers serving .epub or readium-style),
 * extracts chapter HTML, injects bilingual paragraphs
 */

import type { LanguageCode } from '../shared/types';
import { sendMessage, readBooleanPreference, onBooleanPreferenceChange } from '../shared/utils';
import { nearbyTranslationContext, readAIContextPreference } from '../shared/page-settings';

// ============ EPUB Detection ============

function isEpubPage(): boolean {
  // Common web EPUB readers
  const host = window.location.hostname;
  const path = window.location.pathname.toLowerCase();

  if (path.endsWith('.epub')) return true;
  if (host.includes('readium')) return true;
  if (document.querySelector('iframe[id*="epub"], .epub-view, .epubjs-viewer, [data-type="epub"]')) return true;

  return false;
}

// ============ State ============

interface EpubState {
  targetLang: LanguageCode;
  enabled: boolean;
  panel: HTMLElement | null;
  processedParagraphs: Set<string>;
}

let epubState: EpubState | null = null;
// Off until the stored value is read (readBooleanPreference falls back to true).
let epubFeatureEnabled = false;

// ============ Styles ============

// ============ Core ============

function isTranslatableParagraph(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (!['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'li'].includes(tag)) return false;
  // Never translate the extension's own panel (its <h4> matches the selector).
  if (el.closest('#it-epub-panel')) return false;
  if (el.querySelector('.it-epub-translation')) return false;
  if (el.getAttribute('data-it-epub-translated')) return false;

  const text = el.textContent?.trim() ?? '';
  return text.length >= 10 && text.length <= 8000;
}

async function translateVisibleParagraphs(targetLang: LanguageCode): Promise<void> {
  const paragraphs = Array.from(document.querySelectorAll('p, h1, h2, h3, h4, h5, h6, blockquote, li'))
    .filter(isTranslatableParagraph)
    .filter(isElementVisible);
  const texts = paragraphs.map(p => (p.textContent ?? '').trim());
  const aiContext = await readAIContextPreference(location.href).catch(() => false);

  const BATCH = 6;
  let okCount = 0;
  let failCount = 0;
  let lastError = '';

  const failBatch = (batch: Element[], message: string) => {
    batch.forEach(p => {
      const span = p.querySelector('.it-epub-translation') as HTMLElement | null;
      if (span) {
        span.textContent = `✗ ${message}`;
        span.classList.remove('it-loading');
        span.classList.add('it-translation-error');
        span.style.color = '#ef4444';
      }
      // Mark as error (never "true") so the failure is visible and auditable.
      p.setAttribute('data-it-epub-translated', 'error');
    });
    failCount += batch.length;
  };

  for (let i = 0; i < paragraphs.length; i += BATCH) {
    const batch = paragraphs.slice(i, i + BATCH);

    // Mark loading
    batch.forEach(p => {
      p.setAttribute('data-it-epub-translated', 'loading');
      const span = document.createElement('span');
      span.className = 'it-epub-translation it-loading';
      p.appendChild(span);
    });

    try {
      // DOM-free protocol: the service worker cannot use DOMParser, so the
      // page sends plain paragraph text and receives plain translations.
      // (The old handler parsed HTML inside the SW and always threw.)
      const response = await sendMessage<{ ok: boolean; data?: { translations: string[] }; error?: { message: string; code: string } }>({
        type: 'TRANSLATE_BATCH',
        payload: {
          texts: texts.slice(i, i + batch.length),
          targetLang,
          context: aiContext ? nearbyTranslationContext(document.title,
            texts[i - 1], texts[i + batch.length]) : undefined,
        },
      });

      if (!response.ok || !response.data) {
        lastError = response.error?.message ?? '翻譯服務沒有回應';
        failBatch(batch, lastError);
      } else {
        batch.forEach((p, idx) => {
          const span = p.querySelector('.it-epub-translation') as HTMLElement | null;
          if (span) {
            const text = (response.data!.translations[idx] ?? '').trim();
            if (text) {
              span.textContent = text;
              span.classList.remove('it-loading');
              p.setAttribute('data-it-epub-translated', 'true');
              okCount++;
            } else {
              span.textContent = '✗ 未取得譯文';
              span.classList.remove('it-loading');
              span.classList.add('it-translation-error');
              span.style.color = '#ef4444';
              p.setAttribute('data-it-epub-translated', 'error');
              failCount++;
              lastError = lastError || '引擎未回傳譯文';
            }
          } else {
            okCount++;
            p.setAttribute('data-it-epub-translated', 'true');
          }
        });
      }
    } catch (error) {
      lastError = (error as Error).message || '網路或背景服務錯誤';
      failBatch(batch, lastError);
    }

    updateStatus(`翻譯中 ${Math.min(i + BATCH, paragraphs.length)}/${paragraphs.length}`);
  }

  const total = paragraphs.length;
  if (failCount === 0) {
    updateStatus(`✓ 本頁翻譯完成（${okCount} 段）`);
  } else if (okCount === 0) {
    updateStatus(`✗ 翻譯失敗：${lastError || '未取得任何譯文'}`);
  } else {
    updateStatus(`⚠ 完成 ${okCount}／${total} 段，${failCount} 段失敗${lastError ? `：${lastError}` : ''}`);
  }
}

function isElementVisible(el: Element): boolean {
  const rect = el.getBoundingClientRect();
  return rect.top < window.innerHeight && rect.bottom > 0;
}

// ============ Panel ============

function createEpubPanel(): HTMLElement {
  const panel = document.createElement('div');
  panel.id = 'it-epub-panel';
  panel.innerHTML = `
    <h4>📚 電子書雙語翻譯</h4>
    <div class="it-epub-row">
      <label>目標語言</label>
      <select class="it-epub-lang">
        <option value="zh-TW">中文（繁體）</option>
        <option value="zh-CN">中文（简体）</option>
        <option value="en">English</option>
        <option value="ja">日本語</option>
        <option value="ko">한국어</option>
      </select>
    </div>
    <button class="it-epub-translate-btn">翻譯當前頁面</button>
    <button class="it-epub-auto-btn" style="background:#10b981;">自動翻譯（滾動時）</button>
    <div class="it-epub-status"></div>
  `;

  document.body.appendChild(panel);

  panel.querySelector('.it-epub-translate-btn')?.addEventListener('click', async () => {
    const btn = panel.querySelector('.it-epub-translate-btn') as HTMLButtonElement;
    const langSelect = panel.querySelector('.it-epub-lang') as HTMLSelectElement;
    btn.disabled = true;
    btn.textContent = '翻譯中…';
    try {
      await translateVisibleParagraphs(langSelect.value as LanguageCode);
    } catch (error) {
      updateStatus(`錯誤：${(error as Error).message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = '翻譯當前頁面';
    }
  });

  panel.querySelector('.it-epub-auto-btn')?.addEventListener('click', (e) => {
    const btn = e.target as HTMLButtonElement;
    const langSelect = panel.querySelector('.it-epub-lang') as HTMLSelectElement;
    if (btn.getAttribute('data-auto') === 'on') {
      btn.removeAttribute('data-auto');
      btn.textContent = '自動翻譯（滾動時）';
      btn.style.background = '#10b981';
      autoObserver?.disconnect();
      autoObserver = null;
    } else {
      btn.setAttribute('data-auto', 'on');
      btn.textContent = '停止自動翻譯';
      btn.style.background = '#ef4444';
      startAutoTranslate(langSelect.value as LanguageCode);
    }
  });

  return panel;
}

let autoObserver: MutationObserver | null = null;

function startAutoTranslate(targetLang: LanguageCode): void {
  autoObserver = new MutationObserver(
    debounce(() => translateVisibleParagraphs(targetLang), 1500)
  );
  autoObserver.observe(document.body, { childList: true, subtree: true });
  translateVisibleParagraphs(targetLang);
}

function updateStatus(text: string): void {
  const status = document.querySelector('.it-epub-status') as HTMLElement;
  if (status) status.textContent = text;
}

function debounce(fn: (...args: unknown[]) => void, waitMs: number): (...args: unknown[]) => void {
  let timer: ReturnType<typeof setTimeout>;
  return (...args: unknown[]) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), waitMs);
  };
}

// ============ Init ============

async function initEpub(): Promise<void> {
  if (!isEpubPage()) return;
  epubFeatureEnabled = await readBooleanPreference('enableEpubTranslation');
  if (!epubFeatureEnabled) return;
  epubState = { targetLang: 'zh-CN', enabled: false, panel: null, processedParagraphs: new Set() };

  const fab = document.createElement('button');
  fab.id = 'it-epub-fab';
  fab.style.cssText = 'position:fixed;bottom:80px;right:20px;z-index:2147483000;padding:10px 18px;background:#4f46e5;color:white;border:none;border-radius:24px;cursor:pointer;font-size:14px;box-shadow:0 4px 16px rgba(79,70,229,0.4);';
  fab.textContent = '📚 電子書翻譯';
  fab.addEventListener('click', () => {
    if (!epubState!.panel) epubState!.panel = createEpubPanel();
    epubState!.panel.classList.toggle('it-open');
  });
  document.body.appendChild(fab);
}

onBooleanPreferenceChange('enableEpubTranslation', (enabled) => {
  epubFeatureEnabled = enabled;
  if (!enabled) {
    document.getElementById('it-epub-fab')?.remove();
    epubState?.panel?.remove();
    if (epubState) epubState.panel = null;
  } else if (isEpubPage() && !document.getElementById('it-epub-fab')) {
    void initEpub();
  }
});

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => { void initEpub(); });
} else {
  void initEpub();
}

// ============ Message Listener ============

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === 'IT_EPUB_TOGGLE') {
    if (!epubFeatureEnabled) {
      sendResponse({ ok: false, error: { message: '電子書翻譯已在設定中關閉' } });
      return false;
    }
    if (!epubState) {
      epubState = { targetLang: 'zh-CN', enabled: false, panel: null, processedParagraphs: new Set() };
    }
    if (!epubState.panel) epubState.panel = createEpubPanel();
    epubState.panel.classList.toggle('it-open');
    sendResponse({ ok: true });
  }
  if (message.type === 'IT_EPUB_CHECK') {
    sendResponse({ ok: true, data: { isEpub: isEpubPage() } });
  }
  return false;
});
