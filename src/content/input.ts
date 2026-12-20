/**
 * Input Field Translation Content Script
 * Translates text in input/textarea/contenteditable fields with Ctrl+Enter,
 * shows inline preview that can replace original text
 */

import type { LanguageCode, EngineId } from '../shared/types';
import { sendMessage, injectStyle, readBooleanPreference, onBooleanPreferenceChange } from '../shared/utils';
import { UI } from '../shared/tokens';

// ============ State ============

interface InputTranslationState {
  targetLang: LanguageCode;
  engine: EngineId;
  lastResult: Map<HTMLElement, { original: string; translated: string }>;
}

let inputState: InputTranslationState | null = null;
let activeElement: HTMLInputElement | HTMLTextAreaElement | HTMLElement | null = null;
// Feature flag (options → 功能開關 → 輸入框翻譯). Listeners stay attached,
// but they become no-ops while the feature is disabled so a live toggle does
// not require a page reload. Off until the stored value is read.
let inputFeatureEnabled = false;

// ============ Styles ============

const STYLE_ID = 'it-input-styles';

const CSS = `
.it-input-preview {
  position: absolute;
  z-index: 2147483000;
  background: ${UI.inputPanel};
  color: ${UI.inputText};
  border-radius: 8px;
  padding: 10px 14px;
  font-family: system-ui, -apple-system, sans-serif;
  font-size: 13px;
  line-height: 1.5;
  max-width: 400px;
  box-shadow: 0 8px 24px rgba(0,0,0,0.35);
  animation: it-input-fade 0.15s ease-out;
}
.it-input-preview .it-input-label {
  font-size: 10px;
  opacity: 0.5;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  margin-bottom: 4px;
}
.it-input-preview .it-input-actions {
  margin-top: 8px;
  display: flex;
  gap: 8px;
}
.it-input-preview button {
  padding: 4px 10px;
  border-radius: 5px;
  border: 1px solid rgba(255,255,255,0.2);
  background: rgba(255,255,255,0.1);
  color: white;
  cursor: pointer;
  font-size: 11px;
}
.it-input-preview button.it-primary {
  background: ${UI.success};
  border-color: ${UI.success};
}
.it-input-preview button:hover { opacity: 0.85; }
@keyframes it-input-fade {
  from { opacity: 0; transform: translateY(-4px); }
  to { opacity: 1; transform: translateY(0); }
}
.it-input-icon {
  position: absolute;
  z-index: 2147482999;
  width: 18px;
  height: 18px;
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.15s;
  background: ${UI.brand};
  border-radius: 4px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
  color: white;
  pointer-events: auto;
}
.it-input-icon.it-visible { opacity: 0.9; }
.it-input-icon:hover { opacity: 1; }
`;

// ============ Core ============

function isTranslatableField(el: HTMLElement): boolean {
  const tag = el.tagName;
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    const type = (el as HTMLInputElement).type;
    return ['text', 'search', 'url', 'email'].includes(type);
  }
  if (el.getAttribute('contenteditable') === 'true') return true;
  if (el.isContentEditable) return true;
  return false;
}

function getFieldText(el: HTMLElement): string {
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    return el.value.trim();
  }
  return el.textContent?.trim() ?? '';
}

async function translateField(el: HTMLElement): Promise<void> {
  if (!inputFeatureEnabled) return;
  const text = getFieldText(el);
  if (!text || text.length < 2) return;
  if (!inputState) return;

  try {
    const response = await sendMessage<{ ok: boolean; data?: { translations: Array<{ original: string; translated: string }> }; error?: { message: string; code: string } }>({
      type: 'TRANSLATE_TEXT',
      payload: {
        text,
        targetLang: inputState.targetLang,
        engine: inputState.engine,
      },
    });

    if (response.ok && response.data) {
      const translated = response.data.translations[0]?.translated ?? '';
      showPreview(el, text, translated);
    } else {
      showPreview(el, text, `錯誤：${response.error?.message ?? '翻譯失敗'}`);
    }
  } catch (error) {
    showPreview(el, text, `錯誤：${(error as Error).message}`);
  }
}

function showPreview(el: HTMLElement, original: string, translated: string | null): void {
  removePreview();

  if (!inputState) return;
  inputState.lastResult.set(el, { original, translated: translated ?? '' });

  const rect = el.getBoundingClientRect();
  const preview = document.createElement('div');
  preview.className = 'it-input-preview';
  preview.id = 'it-input-preview';

  // Security: build with DOM APIs + textContent — engine output is untrusted
  // and must never be interpolated into innerHTML.
  const label = document.createElement('div');
  label.className = 'it-input-label';
  label.textContent = '譯文（Enter 應用 / Esc 關閉）';

  const translationDiv = document.createElement('div');
  translationDiv.className = 'it-input-translation';
  translationDiv.textContent = translated ?? '⋯';

  const actions = document.createElement('div');
  actions.className = 'it-input-actions';

  const applyBtn = document.createElement('button');
  applyBtn.className = 'it-apply-btn it-primary';
  applyBtn.textContent = '應用';
  applyBtn.addEventListener('click', () => {
    if (translated) applyTranslation(el, translated);
  });

  const copyBtn = document.createElement('button');
  copyBtn.className = 'it-copy-btn';
  copyBtn.textContent = '複製';
  copyBtn.addEventListener('click', async () => {
    if (translated) {
      await navigator.clipboard.writeText(translated).catch(() => {});
    }
  });

  actions.append(applyBtn, copyBtn);
  preview.append(label, translationDiv, actions);

  // Position below field
  preview.style.left = `${rect.left}px`;
  preview.style.top = `${rect.bottom + window.scrollY + 6}px`;
  document.body.appendChild(preview);
}

function applyTranslation(el: HTMLElement, translated: string): void {
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    // Keep original for undo
    const original = el.value;
    el.value = translated;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dataset.itOriginal = original;
  } else if (el.isContentEditable) {
    const original = el.textContent ?? '';
    el.textContent = translated;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dataset.itOriginal = original;
  }
  removePreview();
}

function removePreview(): void {
  document.getElementById('it-input-preview')?.remove();
}

// ============ Event Listeners ============

document.addEventListener('focusin', (event) => {
  if (!inputFeatureEnabled) return;
  const target = event.target as HTMLElement;
  if (isTranslatableField(target)) {
    activeElement = target;
    positionIcon(target);
  }
});

document.addEventListener('focusout', () => {
  // Delay to allow clicks on preview
  setTimeout(() => {
    if (!document.getElementById('it-input-preview')) {
      activeElement = null;
      hideIcon();
    }
  }, 200);
});

document.addEventListener('keydown', (event) => {
  // Ctrl+Enter to translate
  if (inputFeatureEnabled && (event.ctrlKey || event.metaKey) && event.key === 'Enter') {
    const target = event.target as HTMLElement;
    if (isTranslatableField(target) && !event.shiftKey) {
      event.preventDefault();
      translateField(target);
    }
  }
  if (event.key === 'Escape') {
    removePreview();
  }
});

// Icon positioning
let iconEl: HTMLElement | null = null;

function positionIcon(el: HTMLElement): void {
  if (!inputFeatureEnabled || !inputState) return;
  injectStyle(STYLE_ID, CSS);

  if (!iconEl) {
    iconEl = document.createElement('div');
    iconEl.className = 'it-input-icon';
    iconEl.textContent = '譯';
    iconEl.title = '翻譯輸入內容 (Ctrl+Enter)';
    iconEl.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (activeElement) translateField(activeElement);
    });
    document.body.appendChild(iconEl);
  }

  const rect = el.getBoundingClientRect();
  iconEl.style.left = `${rect.right - 24}px`;
  iconEl.style.top = `${rect.top + window.scrollY + 4}px`;
  iconEl.classList.add('it-visible');
}

function hideIcon(): void {
  iconEl?.classList.remove('it-visible');
}

// Click outside closes preview
document.addEventListener('mousedown', (event) => {
  const preview = document.getElementById('it-input-preview');
  if (preview && !preview.contains(event.target as Node)) {
    removePreview();
  }
}, true);

// ============ Init ============

async function initInputTranslation(): Promise<void> {
  inputFeatureEnabled = await readBooleanPreference('enableInputTranslation');
  if (!inputFeatureEnabled) return;
  try {
    const response = await sendMessage<{ ok: boolean; data?: { targetLanguage?: LanguageCode; defaultEngine?: EngineId } }>({ type: 'GET_PREFERENCES' });
    if (response.ok && response.data) {
      inputState = {
        targetLang: response.data.targetLanguage ?? 'zh-CN',
        engine: response.data.defaultEngine ?? 'google',
        lastResult: new Map(),
      };
    }
  } catch {
    inputState = { targetLang: 'zh-CN', engine: 'google', lastResult: new Map() };
  }
}

onBooleanPreferenceChange('enableInputTranslation', (enabled) => {
  inputFeatureEnabled = enabled;
  if (!enabled) {
    removePreview();
    hideIcon();
    activeElement = null;
    return;
  }
  // Enabled mid-session: the initial read returned early, so the language /
  // engine state was never loaded. Fetch it now instead of asking for a reload.
  if (!inputState) void initInputTranslation();
});

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initInputTranslation);
} else {
  initInputTranslation();
}