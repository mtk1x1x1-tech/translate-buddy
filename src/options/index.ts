/**
 * Options Page Logic
 * Settings management: preferences, engine API keys, glossaries, custom prompts,
 * domain rules, account/subscription, data import/export
 */

import type { LanguageCode, EngineId, UserPreferences, Glossary } from '../shared/types';
import { SUPPORTED_LANGUAGES, DEFAULT_PREFERENCES, AI_EXPERTS } from '../shared/types';
import { escapeHtml } from '../shared/utils';
import { availableEngines } from '../shared/engine-settings';
import { backgroundWithOpacity } from '../shared/subtitle';
import { setupVideoPacks } from './video-packs';
import { renderEngineManager } from './engine-manager';
import {
  IMAGE_SETTINGS_KEYS, MANGA_FONTS, mangaSettings, mangaTypography,
  type ImageTone, type MangaAutoMode, type MangaDirection, type MangaSettings,
} from '../shared/image';
import { CHARSPOT_CACHE, CHARSPOT_SIZES, charspotUrls } from '../ocr/charspot';
import { ortThreads } from '../ocr/runtime';
import { browserTranslator, MANGA_CLOUD_REVIEW_KEY, MANGA_LANGUAGE_PAIR, MANGA_OFFLINE_KEY } from '../shared/manga-offline';

// ============ Helpers ============

async function send<T = unknown>(type: string, payload?: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ type, payload }, (response) => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else if (response?.ok) resolve(response.data as T);
      else reject(new Error(response?.error?.message ?? 'Error'));
    });
  });
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

function toast(message: string, type: 'success' | 'error' = 'success'): void {
  const el = $('toast');
  el.textContent = message;
  el.className = `toast ${type}`;
  setTimeout(() => el.classList.add('hidden'), 2500);
}

// ============ State ============

let prefs: UserPreferences = { ...DEFAULT_PREFERENCES };
let currentGlossaryId: string | null = null;
let glossaries: Glossary[] = [];

// ============ Init ============

async function init(): Promise<void> {
  try {
    prefs = await send<UserPreferences>('GET_PREFERENCES');
    glossaries = await send<Glossary[]>('GET_GLOSSARIES');
  } catch (error) {
    console.error('Failed to load settings:', error);
    prefs = { ...DEFAULT_PREFERENCES };
  }

  $('version').textContent = chrome.runtime.getManifest().version;

  buildNavigation();
  buildLanguageSelects();
  buildEngineSelects();
  buildEngineKeyList();
  buildDomainLists();
  loadPreferenceValues();
  buildGlossaryUI();
  renderReplacementEntries();
  bindEvents();
  setupVideoPacks();
  void loadMangaSettings();
}

// ============ Navigation ============

function buildNavigation(): void {
  const activate = (section: string) => {
    document.querySelectorAll('.nav-item').forEach(i => {
      i.classList.toggle('active', (i as HTMLElement).dataset.section === section);
    });
    document.querySelectorAll('.section').forEach(s => s.classList.remove('active'));
    $(`section-${section}`)?.classList.add('active');
  };

  document.querySelectorAll('.nav-item').forEach(item => {
    item.addEventListener('click', () => activate((item as HTMLElement).dataset.section ?? 'general'));
  });

  // Deep link (side panel opens options/index.html#manga)
  const linked = location.hash.replace('#', '');
  if (linked && $(`section-${linked}`)) activate(linked);
}

// ============ Builds ============

function buildLanguageSelects(): void {
  const targetSelect = $<HTMLSelectElement>('pref-target-lang');
  const sourceSelect = $<HTMLSelectElement>('pref-source-lang');

  for (const lang of SUPPORTED_LANGUAGES) {
    const opt = document.createElement('option');
    opt.value = lang.code;
    opt.textContent = `${lang.flag ?? ''} ${lang.nativeName}`;
    if (lang.code !== 'auto') targetSelect.appendChild(opt);
    sourceSelect.appendChild(opt.cloneNode(true));
  }

  const auto = document.createElement('option');
  auto.value = 'auto';
  auto.textContent = '自動偵測';
  sourceSelect.insertBefore(auto, sourceSelect.firstChild);

  // Video subtitles default to the page target language; an explicit value
  // lets the video flow use a different language than the page.
  const videoTarget = $<HTMLSelectElement>('pref-video-target');
  videoTarget.replaceChildren(new Option('沿用網頁翻譯目標語言', ''));
  for (const lang of SUPPORTED_LANGUAGES) {
    if (lang.code === 'auto') continue;
    videoTarget.append(new Option(`${lang.flag ?? ''} ${lang.nativeName}`, lang.code));
  }
}

function buildEngineSelects(): void {
  const engineSelect = $<HTMLSelectElement>('pref-default-engine');
  engineSelect.replaceChildren();
  const video = $<HTMLSelectElement>('pref-video-cloud');
  video.replaceChildren(new Option('免費・Chrome 本機翻譯', 'local'));

  for (const engine of availableEngines(prefs)) {
    const opt = document.createElement('option');
    opt.value = engine.id;
    opt.textContent = engine.displayName;
    engineSelect.appendChild(opt);
    video.append(new Option(engine.displayName, engine.id));
  }
  video.value = prefs.videoEngine ?? (prefs.videoUseOpenAI ? 'openai' : 'local');
  if (!video.value) video.value = 'local';

  // 備援引擎清單：勾選＝備援、列順序＝備援優先權（最上面先嘗試）。
  // 已勾選的列可用 ↑↓ 調整順序；savePreferences 依 DOM 順序收集 fallbackEngines。
  const fallbackDiv = $('fallback-engines');
  fallbackDiv.replaceChildren();
  engineSelect.value = prefs.defaultEngine;
  const engines = availableEngines(prefs);
  const fbOrder = (prefs.fallbackEngines ?? []).filter(id => engines.some(e => e.id === id));
  const checkedEngines = engines
    .filter(e => fbOrder.includes(e.id))
    .sort((a, b) => fbOrder.indexOf(a.id) - fbOrder.indexOf(b.id));
  for (const engine of [...checkedEngines, ...engines.filter(e => !fbOrder.includes(e.id))]) {
    const isChecked = fbOrder.includes(engine.id);
    const row = document.createElement('div');
    row.className = 'fallback-row';
    if (isChecked) {
      const up = document.createElement('button');
      up.type = 'button';
      up.className = 'btn btn-secondary fallback-move-up';
      up.textContent = '↑';
      up.title = '上移（備援優先權較高）';
      up.onclick = () => {
        const prev = row.previousElementSibling;
        if (prev?.querySelector('input:checked')) {
          fallbackDiv.insertBefore(row, prev);
          syncFallbackMoves();
          void savePreferences();
        }
      };
      const down = document.createElement('button');
      down.type = 'button';
      down.className = 'btn btn-secondary fallback-move-down';
      down.textContent = '↓';
      down.title = '下移（備援優先權較低）';
      down.onclick = () => {
        const next = row.nextElementSibling;
        if (next?.querySelector('input:checked')) {
          fallbackDiv.insertBefore(next, row);
          syncFallbackMoves();
          void savePreferences();
        }
      };
      row.append(up, down);
    }
    const label = document.createElement('label');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.value = engine.id;
    checkbox.checked = isChecked;
    checkbox.addEventListener('change', savePreferences);
    label.appendChild(checkbox);
    label.appendChild(document.createTextNode(engine.displayName));
    row.appendChild(label);
    fallbackDiv.appendChild(row);
  }
  /** 重排後同步 ↑↓ 按鈕的可用狀態（首列 ↑ 停用、最末備援列 ↓ 停用）。 */
  function syncFallbackMoves(): void {
    const rows = Array.from(fallbackDiv.children) as HTMLElement[];
    const checkedRows = rows.filter(r => r.querySelector('input:checked'));
    for (const r of rows) {
      const up = r.querySelector('.fallback-move-up') as HTMLButtonElement | null;
      const down = r.querySelector('.fallback-move-down') as HTMLButtonElement | null;
      if (!up || !down) continue;
      const idx = checkedRows.indexOf(r);
      up.disabled = idx <= 0;
      down.disabled = idx < 0 || idx >= checkedRows.length - 1;
    }
  }
  syncFallbackMoves();
}

function buildEngineKeyList(): void {
  renderEngineManager(prefs, send, next => {
    prefs = next;
    buildEngineSelects();
    buildEngineKeyList();
  }, toast);
}

// ============ Video subtitle helpers ============

function videoTestTarget(): LanguageCode {
  return ($<HTMLSelectElement>('pref-video-target').value || prefs.targetLanguage || 'zh-TW') as LanguageCode;
}

/** Mirrors Chrome's own naming: zh-TW is served by the zh-Hant pack. */
function chromeTarget(language: LanguageCode): string {
  if (language === 'zh-TW') return 'zh-Hant';
  if (language === 'zh-CN') return 'zh-Hans';
  return language;
}

/**
 * Paints the options preview with the exact values the content script uses, so
 * the user can judge contrast without starting a video.
 */
function updateVideoPreview(): void {
  const preview = $('video-style-preview');
  if (!preview) return;
  const original = preview.querySelector<HTMLElement>('.vp-original');
  const translated = preview.querySelector<HTMLElement>('.vp-translated');
  if (!original || !translated) return;

  const scale = Number($<HTMLInputElement>('pref-video-font-size').value) || 1;
  const originalOpacity = Number($<HTMLInputElement>('pref-video-original-bg-opacity').value);
  const translatedOpacity = Number($<HTMLInputElement>('pref-video-translated-bg-opacity').value);
  const order = $<HTMLSelectElement>('pref-video-order').value;
  const mode = $<HTMLSelectElement>('pref-video-display-mode').value;

  $('video-font-size-value').textContent = scale.toFixed(1);
  $('video-original-bg-value').textContent = String(originalOpacity);
  $('video-translated-bg-value').textContent = String(translatedOpacity);
  const originalBg = backgroundWithOpacity($<HTMLInputElement>('pref-video-original-bg').value, originalOpacity);
  const translatedBg = backgroundWithOpacity($<HTMLInputElement>('pref-video-translated-bg').value, translatedOpacity);
  original.style.fontSize = `${1.1 * scale}em`;
  translated.style.fontSize = `${1 * scale}em`;
  original.style.color = $<HTMLInputElement>('pref-video-original-color').value;
  original.style.background = originalBg;
  original.style.padding = originalBg === 'transparent' ? '0' : '2px 10px';
  translated.style.color = $<HTMLInputElement>('pref-video-translated-color').value;
  translated.style.background = translatedBg;
  translated.style.padding = translatedBg === 'transparent' ? '0' : '3px 10px';
  translated.style.textShadow = translatedBg === 'transparent' ? '0 1px 3px rgba(0,0,0,.85)' : 'none';
  original.style.order = order === 'translated-first' ? '2' : '1';
  translated.style.order = order === 'translated-first' ? '1' : '2';

  // Both styles are always editable. In "只顯示譯文" the original line stays
  // in the preview, dimmed and outlined, so its colour/background can still be
  // judged — the real overlay hides it but keeps the saved values.
  const translatedOnly = mode === 'translated';
  original.classList.toggle('vp-muted', translatedOnly);
  const note = $('video-style-note');
  if (note) {
    note.textContent = translatedOnly
      ? '預覽：僅顯示譯文（原文以虛線呈現，實際播放時隱藏；原文樣式仍會保留，切回雙語立即套用）。'
      : `預覽：雙語字幕（${order === 'translated-first' ? '譯文在上、原文在下' : '原文在上、譯文在下'}）。`;
  }
}

async function testVideoEngine(): Promise<void> {
  const result = $('video-test-result');
  const engine = $<HTMLSelectElement>('pref-video-cloud').value as UserPreferences['videoEngine'];
  const target = videoTestTarget();
  result.textContent = '測試中…';
  try {
    if (engine === 'local') {
      const api = (globalThis as typeof globalThis & { Translator?: {
        availability(pair: { sourceLanguage: string; targetLanguage: string }): Promise<string>;
        create(pair: { sourceLanguage: string; targetLanguage: string }): Promise<{
          translate(text: string): Promise<string>; destroy(): void;
        }>;
      } }).Translator;
      if (!api) throw new Error('此 Chrome 未提供 Translator API');
      const pair = { sourceLanguage: 'en', targetLanguage: chromeTarget(target) };
      const state = await api.availability(pair);
      if (state === 'unavailable') throw new Error('本機不支援 en → ' + target);
      const translator = await api.create(pair);
      const translated = await translator.translate('This is a subtitle translation test.');
      translator.destroy();
      result.textContent = `✓ ${translated}`;
      return;
    }
    const data = await send<{ translations: Array<{ translated: string }> }>('TRANSLATE_SUBTITLES', {
      cues: [{ id: 'test', text: 'This is a subtitle translation test.' }],
      targetLang: target,
      engine,
      selectedEngineOnly: true,
    });
    result.textContent = `✓ ${data.translations[0]?.translated ?? ''}`;
  } catch (error) {
    result.textContent = `✗ ${(error as Error).message}`;
  }
}

function showSupportedSites(): void {
  $('video-supported-result').textContent =
    'YouTube、Netflix、Bilibili、Vimeo、X、Google Meet、Microsoft Teams、Zoom 網頁版；其他網站需開啟「自動適配字幕」。';
}

function buildDomainLists(): void {
  renderDomainList('domain-exclude-list', prefs.excludedDomains);
  renderDomainList('domain-include-list', prefs.includedDomains);
}

function renderDomainList(containerId: string, domains: string[]): void {
  const container = $(containerId);
  container.innerHTML = '';

  for (const domain of domains) {
    const tag = document.createElement('span');
    tag.className = 'domain-tag';
    tag.innerHTML = `<span>${escapeHtml(domain)}</span><button title="移除">×</button>`;
    tag.querySelector('button')?.addEventListener('click', async () => {
      if (containerId === 'domain-exclude-list') {
        await send('REMOVE_EXCLUDED_DOMAIN', { domain });
      } else {
        await send('REMOVE_INCLUDED_DOMAIN', { domain });
      }
      domains.splice(domains.indexOf(domain), 1);
      renderDomainList(containerId, domains);
    });
    container.appendChild(tag);
  }
}

function loadPreferenceValues(): void {
  // General
  $<HTMLSelectElement>('pref-target-lang').value = prefs.targetLanguage;
  $<HTMLSelectElement>('pref-source-lang').value = prefs.sourceLanguage;
  $<HTMLInputElement>('pref-translate-on-select').checked = prefs.translateOnSelect;
  $<HTMLInputElement>('pref-translate-on-hover').checked = prefs.translateOnHover;
  $<HTMLInputElement>('pref-hover-delay').value = String(prefs.hoverDelay);
  $<HTMLSelectElement>('pref-page-scope').value = prefs.pageScope === 'all' ? 'all' : 'main';
  $<HTMLInputElement>('pref-ai-context').checked = prefs.aiContext === true;
  $<HTMLInputElement>('pref-on-demand').checked = prefs.translationOnDemand === true;
  $<HTMLInputElement>('pref-page-cache').checked = prefs.pageCache !== false;
  $<HTMLInputElement>('pref-auto-terms').checked = prefs.autoTerms !== false;
  $<HTMLInputElement>('pref-enable-pdf').checked = prefs.enablePdfTranslation;
  $<HTMLInputElement>('pref-enable-video').checked = prefs.enableVideoSubtitles;
  $<HTMLSelectElement>('pref-video-target').value = prefs.videoTargetLanguage || '';
  $<HTMLInputElement>('pref-video-auto').checked = prefs.videoAutoEnable === true;
  $<HTMLInputElement>('pref-video-shortcut').checked = prefs.videoShowShortcut !== false;
  $<HTMLInputElement>('pref-video-auto-youtube').checked = prefs.videoAutoYouTube === true;
  $<HTMLInputElement>('pref-video-auto-meeting').checked = prefs.videoAutoMeeting === true;
  $<HTMLInputElement>('pref-video-adapt').checked = prefs.videoAutoAdapt === true;
  $<HTMLSelectElement>('pref-video-display-mode').value = prefs.videoDisplayMode ?? 'bilingual';
  $<HTMLSelectElement>('pref-video-order').value = prefs.videoOrder ?? 'original-first';
  $<HTMLInputElement>('pref-video-learning').checked = prefs.videoLearningMode === true;
  $<HTMLInputElement>('pref-video-hide-native').checked = prefs.videoHideNativeCaptions !== false;
  $<HTMLInputElement>('pref-video-karaoke').checked = prefs.videoKaraokeEffect !== false;
  $<HTMLInputElement>('pref-video-karaoke-detect').checked = prefs.videoKaraokeAutoDetect !== false;
  $<HTMLInputElement>('pref-video-human').checked = prefs.videoPreferHumanCaptions !== false;
  $<HTMLInputElement>('pref-video-filter-sound').checked = prefs.videoFilterSoundTags !== false;
  $<HTMLInputElement>('pref-video-audio-capture').checked = prefs.videoAllowAudioCapture === true;
  $<HTMLSelectElement>('pref-video-asr-engine').value = prefs.videoAsrEngine === 'tinyasr' ? 'tinyasr' : 'chrome';
  $<HTMLSelectElement>('pref-video-asr-language').value = prefs.videoAsrLanguage ?? '';
  $<HTMLInputElement>('pref-video-youtube').checked = prefs.videoYouTubeTranslate !== false;
  $<HTMLInputElement>('pref-video-youtube-segment').checked = prefs.videoYouTubeSegment !== false;
  $<HTMLInputElement>('pref-video-youtube-smart').checked = prefs.videoYouTubeSmartSegment === true;
  const videoFontSize = prefs.videoFontSize ?? 1;
  $<HTMLInputElement>('pref-video-font-size').value = String(videoFontSize);
  $('video-font-size-value').textContent = videoFontSize.toFixed(1);
  $<HTMLInputElement>('pref-video-original-color').value = prefs.videoOriginalColor ?? '#ffffff';
  $<HTMLInputElement>('pref-video-translated-color').value = prefs.videoTranslatedColor ?? '#ffffff';
  const translatedBg = prefs.videoTranslatedBg ?? '#4f46e5';
  $<HTMLInputElement>('pref-video-translated-bg').value = translatedBg === 'transparent' ? '#4f46e5' : translatedBg;
  $<HTMLInputElement>('pref-video-translated-bg-opacity').value = String(
    prefs.videoTranslatedBgOpacity ?? (translatedBg === 'transparent' ? 0 : 85));
  const originalBg = prefs.videoOriginalBg ?? 'transparent';
  $<HTMLInputElement>('pref-video-original-bg').value = originalBg === 'transparent' ? '#000000' : originalBg;
  $<HTMLInputElement>('pref-video-original-bg-opacity').value = String(
    prefs.videoOriginalBgOpacity ?? (originalBg === 'transparent' ? 0 : 100));
  updateVideoPreview();
  $<HTMLInputElement>('pref-enable-epub').checked = prefs.enableEpubTranslation;
  $<HTMLInputElement>('pref-enable-input').checked = prefs.enableInputTranslation;
  $<HTMLInputElement>('pref-enable-context').checked = prefs.enableContextMenu;
  $<HTMLInputElement>('pref-enable-shortcuts').checked = prefs.enableShortcuts;

  // Engines
  $<HTMLSelectElement>('pref-default-engine').value = prefs.defaultEngine;

  // Appearance
  $<HTMLSelectElement>('pref-display-mode').value = prefs.translationDisplayMode;
  $<HTMLInputElement>('pref-show-original').checked = prefs.showOriginalText;
  $<HTMLInputElement>('pref-font-size').value = String(prefs.fontSize);
  $('font-size-value').textContent = String(prefs.fontSize);
  $<HTMLSelectElement>('pref-theme').value = prefs.theme;
  $<HTMLInputElement>('pref-show-pill').checked = !!prefs.showPill;

  // Prompts
  // Visual prefill: empty custom prompt shows the active expert's prompt text
  const textarea = $<HTMLTextAreaElement>('pref-custom-prompt');
  if (!prefs.customPrompt && prefs.aiExpert) {
    const expert = AI_EXPERTS.find((p) => p.id === prefs.aiExpert);
    if (expert) textarea.value = expert.prompt;
  }
  const expertSelect = $<HTMLSelectElement>('pref-ai-expert');
  expertSelect.innerHTML = '';
  for (const expert of AI_EXPERTS) {
    const opt = document.createElement('option');
    opt.value = expert.id;
    opt.textContent = `${expert.icon} ${expert.name} — ${expert.description}`;
    expertSelect.appendChild(opt);
  }
  expertSelect.value = prefs.aiExpert ?? 'general';
  updateAiExpertDesc();
  if (prefs.customPrompt) {
    textarea.value = prefs.customPrompt;
  }
}

function updateAiExpertDesc(): void {
  const desc = $('ai-expert-desc');
  if (!desc) return;
  const expert = AI_EXPERTS.find((p) => p.id === ($('pref-ai-expert') as HTMLSelectElement).value);
  desc.textContent = expert?.description ?? '';
}

function buildGlossaryUI(): void {
  const select = $<HTMLSelectElement>('glossary-select');
  select.innerHTML = '';

  for (const g of glossaries) {
    const opt = document.createElement('option');
    opt.value = g.id;
    const isActive = prefs.activeGlossaryId === g.id;
    opt.textContent = `${isActive ? '★ ' : ''}${g.name} (${g.entries.length})${isActive ? ' · 使用中' : ''}`;
    select.appendChild(opt);
  }

  currentGlossaryId = glossaries[0]?.id ?? null;
  if (currentGlossaryId) select.value = currentGlossaryId;

  renderGlossaryEntries();
  updateGlossaryActiveHint();
}

function updateGlossaryActiveHint(): void {
  const hint = $('glossary-active-hint');
  if (!hint) return;
  const active = glossaries.find(g => g.id === prefs.activeGlossaryId);
  if (active) {
    hint.textContent = `★ 使用中：「${active.name}」（${active.entries.length} 條）— 所有翻譯流程自動套用此術語表。`;
  } else {
    hint.textContent = '目前未啟用任何術語表 — 所有翻譯不會套用術語。';
  }
}

function renderGlossaryEntries(): void {
  const tbody = $('glossary-entries');
  tbody.innerHTML = '';

  const glossary = glossaries.find(g => g.id === currentGlossaryId);
  if (!glossary) return;

  glossary.entries.forEach((entry, idx) => {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td><input type="text" value="${escapeHtml(entry.source)}" data-idx="${idx}" data-field="source"></td>
      <td><input type="text" value="${escapeHtml(entry.target)}" data-idx="${idx}" data-field="target"></td>
      <td><input type="checkbox" ${entry.caseSensitive ? 'checked' : ''} data-idx="${idx}" data-field="caseSensitive"></td>
      <td><button class="btn btn-danger delete-entry" data-idx="${idx}">×</button></td>
    `;
    tbody.appendChild(tr);
  });

  // Bind edit
  tbody.querySelectorAll('input').forEach(input => {
    input.addEventListener('change', saveGlossaryEntry);
  });
  tbody.querySelectorAll('.delete-entry').forEach(btn => {
    btn.addEventListener('click', deleteGlossaryEntry);
  });
}

// ============ Replacement rules（前置／後置替換字典） ============

/** 列級編輯各自存 patch，不走 savePreferences 全量（與術語表同一紀律）。 */
function renderReplacementEntries(): void {
  const tbody = $('replacement-entries');
  if (!tbody) return;
  tbody.innerHTML = '';

  (prefs.replacementRules ?? []).forEach((rule, idx) => {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td><input type="text" value="${escapeHtml(rule.pattern)}" data-idx="${idx}" data-field="pattern" placeholder="例如：l33t|1337"></td>
      <td><input type="text" value="${escapeHtml(rule.replacement)}" data-idx="${idx}" data-field="replacement" placeholder="例如：leet"></td>
      <td><select data-idx="${idx}" data-field="phase">
        <option value="pre"${rule.phase === 'pre' ? ' selected' : ''}>前置（原文）</option>
        <option value="post"${rule.phase === 'post' ? ' selected' : ''}>後置（譯文）</option>
      </select></td>
      <td><button class="btn btn-danger delete-replacement" data-idx="${idx}">×</button></td>
    `;
    tbody.appendChild(tr);
  });

  tbody.querySelectorAll('input, select').forEach(el => {
    el.addEventListener('change', saveReplacementEntry);
  });
  tbody.querySelectorAll('.delete-replacement').forEach(btn => {
    btn.addEventListener('click', deleteReplacementEntry);
  });
}

async function saveReplacementEntry(event: Event): Promise<void> {
  const el = event.target as HTMLInputElement | HTMLSelectElement;
  const idx = Number(el.dataset.idx);
  const field = el.dataset.field;
  const rules = [...(prefs.replacementRules ?? [])];
  if (!rules[idx]) return;
  if (field === 'pattern') rules[idx].pattern = el.value;
  else if (field === 'replacement') rules[idx].replacement = el.value;
  else if (field === 'phase') rules[idx].phase = el.value === 'post' ? 'post' : 'pre';
  prefs.replacementRules = rules;
  try {
    await send('UPDATE_PREFERENCES', { replacementRules: rules });
  } catch (error) {
    toast(`儲存失敗：${(error as Error).message}`, 'error');
  }
}

async function deleteReplacementEntry(event: Event): Promise<void> {
  const idx = Number((event.target as HTMLElement).dataset.idx);
  const rules = (prefs.replacementRules ?? []).filter((_, i) => i !== idx);
  prefs.replacementRules = rules;
  renderReplacementEntries();
  try {
    await send('UPDATE_PREFERENCES', { replacementRules: rules });
  } catch (error) {
    toast(`刪除失敗：${(error as Error).message}`, 'error');
  }
}

function addReplacementRow(): void {
  const rules = [...(prefs.replacementRules ?? [])];
  rules.push({
    id: `rule-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    pattern: '',
    replacement: '',
    phase: 'pre',
  });
  prefs.replacementRules = rules;
  renderReplacementEntries();
}

// ============ Manga ============

let manga: MangaSettings = mangaSettings(undefined);

async function loadMangaSettings(): Promise<void> {
  let saved: Record<string, unknown> = {};
  try {
    saved = await chrome.storage.local.get([...IMAGE_SETTINGS_KEYS]);
  } catch {
    /* fall back to defaults below */
  }
  manga = mangaSettings(saved);

  $<HTMLSelectElement>('image-ocr-language').value = manga.language;
  $<HTMLInputElement>('manga-specialized-ocr').checked = manga.specialized;
  for (const radio of document.querySelectorAll<HTMLInputElement>('input[name="manga-ocr-quality"]')) {
    radio.checked = radio.value === manga.quality;
  }
  $<HTMLSelectElement>('manga-auto-mode').value = manga.autoMode;
  $<HTMLSelectElement>('manga-direction').value = manga.direction;
  $<HTMLInputElement>('manga-gpu').checked = manga.gpu;
  $<HTMLInputElement>('manga-continuous').checked = manga.continuous;
  $<HTMLSelectElement>('image-tone').value = manga.tone;
  $<HTMLSelectElement>('manga-font').value = manga.typography.font;
  $<HTMLInputElement>('manga-font-size').value = String(manga.typography.size);

  updateMangaPreview();
  void refreshModelStatus();
  void refreshOfflineTranslation();
  showAcceleration();
}

async function refreshOfflineTranslation(): Promise<void> {
  const button = $<HTMLButtonElement>('manga-offline-toggle');
  const status = $('manga-offline-status');
  const api = browserTranslator();
  const saved = await chrome.storage.local.get([MANGA_OFFLINE_KEY, MANGA_CLOUD_REVIEW_KEY])
    .catch(() => ({} as Record<string, unknown>));
  const enabled = saved[MANGA_OFFLINE_KEY] === true;
  const availability = await api?.availability(MANGA_LANGUAGE_PAIR).catch(() => 'unavailable');
  button.disabled = !enabled && (!availability || availability === 'unavailable');
  button.dataset.enabled = String(enabled);
  button.textContent = enabled ? '停用本機翻譯' : '啟用本機翻譯';
  const review = $<HTMLInputElement>('manga-cloud-review');
  review.checked = saved[MANGA_CLOUD_REVIEW_KEY] === true;
  review.disabled = !enabled;
  status.textContent = availability === 'available'
    ? enabled ? '已啟用：漫畫日翻繁中優先使用 Chrome 語言包，失敗時使用雲端備援。' : '語言包已就緒。'
    : !availability || availability === 'unavailable' ? '此版本的 Chrome 不支援本機日翻繁中。'
    : '首次啟用需下載 Chrome 語言包，完成前維持原本的翻譯方式。';
}

async function toggleOfflineTranslation(): Promise<void> {
  const button = $<HTMLButtonElement>('manga-offline-toggle');
  const status = $('manga-offline-status');
  const api = browserTranslator();
  button.disabled = true;
  try {
    if (button.dataset.enabled === 'true') {
      await chrome.storage.local.set({ [MANGA_OFFLINE_KEY]: false });
    } else if (api) {
      status.textContent = '正在準備 Chrome 語言包…';
      // Call create in the click handler: Chrome requires user activation for downloads.
      const translator = await api.create({
        ...MANGA_LANGUAGE_PAIR,
        monitor: events => events.addEventListener('downloadprogress', event => {
          const progress = event as ProgressEvent;
          status.textContent = `正在準備 Chrome 語言包… ${Math.round(100 * progress.loaded)}%`;
        }),
      });
      translator.destroy();
      await chrome.storage.local.set({ [MANGA_OFFLINE_KEY]: true });
    }
    await refreshOfflineTranslation();
  } catch {
    button.disabled = false;
    status.textContent = '無法準備 Chrome 語言包，目前維持原本的翻譯方式。';
  }
}

/** Reports whether the multi-threaded runtime is actually active — it silently
 * falls back to one thread when the page is not cross-origin isolated — plus the
 * real GPU state the OCR worker last reported. */
function showAcceleration(): void {
  const el = $('manga-acceleration');
  const threads = ortThreads();
  const base = threads > 1
    ? `辨識加速：${threads} 執行緒（多核心 CPU）`
    : '辨識加速：單執行緒（多執行緒未啟用，速度約慢 5 倍）';
  el.textContent = base;
  if (!manga.gpu) return;
  void chrome.storage.session.get(['mangaGpuState', 'mangaGpuDetail']).then(result => {
    if (!manga.gpu) return;
    const state = result.mangaGpuState;
    const detail = typeof result.mangaGpuDetail === 'string' ? result.mangaGpuDetail : '';
    el.textContent = base + (state === 'ready'
      ? '｜上次文字偵測：WebGPU'
      : state === 'cpu'
        ? `｜上次文字偵測：CPU${detail ? `（${detail}）` : ''}`
        : '｜GPU 文字偵測：尚未執行');
  }).catch(() => {});
}

function updateMangaPreview(): void {
  const preview = $('manga-preview');
  const font = $<HTMLSelectElement>('manga-font').value;
  const size = $<HTMLInputElement>('manga-font-size').valueAsNumber;
  preview.style.fontFamily = MANGA_FONTS[font as keyof typeof MANGA_FONTS] ?? MANGA_FONTS.sans;
  preview.style.fontSize = `${size > 0 ? size : 16}px`;
}

async function saveMangaSettings(): Promise<void> {
  const quality = document.querySelector<HTMLInputElement>('input[name="manga-ocr-quality"]:checked')?.value;
  manga = {
    language: $<HTMLSelectElement>('image-ocr-language').value as MangaSettings['language'],
    specialized: $<HTMLInputElement>('manga-specialized-ocr').checked,
    quality: quality === 'fast' || quality === 'full' ? quality : 'hybrid',
    autoMode: $<HTMLSelectElement>('manga-auto-mode').value as MangaAutoMode,
    direction: $<HTMLSelectElement>('manga-direction').value as MangaDirection,
    gpu: $<HTMLInputElement>('manga-gpu').checked,
    continuous: $<HTMLInputElement>('manga-continuous').checked,
    tone: $<HTMLSelectElement>('image-tone').value as ImageTone,
    typography: mangaTypography({
      font: $<HTMLSelectElement>('manga-font').value,
      size: $<HTMLInputElement>('manga-font-size').valueAsNumber,
    }),
  };
  updateMangaPreview();

  try {
    await chrome.storage.local.set({
      imageOcrLanguage: manga.language,
      specializedMangaOcr: manga.specialized,
      mangaOcrQuality: manga.quality,
      mangaAutoMode: manga.autoMode,
      mangaDirection: manga.direction,
      mangaGpu: manga.gpu,
      mangaContinuous: manga.continuous,
      imageTone: manga.tone,
      mangaTypography: manga.typography,
    });
    toast('漫畫設定已儲存');
  } catch (error) {
    toast(`儲存失敗：${(error as Error).message}`, 'error');
  }
}

/** Reads Cache Storage directly — the same origin the offscreen OCR page uses. */
async function cachedModels(): Promise<{ fast: boolean; full: boolean }> {
  try {
    const store = await caches.open(CHARSPOT_CACHE);
    const keys = new Set((await store.keys()).map(request => request.url));
    return {
      fast: keys.has(charspotUrls('nano')[0]),
      full: keys.has(charspotUrls('small')[0]),
    };
  } catch {
    return { fast: false, full: false };
  }
}

async function refreshModelStatus(): Promise<void> {
  const el = $('manga-model-status');
  const { fast, full } = await cachedModels();
  const mb = (bytes: number) => `${Math.round(bytes / 1_000_000)} MB`;
  const states = [
    fast ? `快速模型已下載（${mb(CHARSPOT_SIZES.nano)}）` : '快速模型尚未下載（首次使用時下載）',
    full ? `完整模型已下載（${mb(CHARSPOT_SIZES.small)}）` : '完整模型尚未下載（首次使用時下載）',
  ];
  el.textContent = states.join('｜');
}

async function clearModels(): Promise<void> {
  if (!confirm('清除已下載的漫畫 OCR 模型？下次使用時會重新下載。')) return;
  try {
    const store = await caches.open(CHARSPOT_CACHE);
    await Promise.all([...charspotUrls('nano'), ...charspotUrls('small')].map(url => store.delete(url)));
    toast('已清除漫畫 OCR 模型');
  } catch (error) {
    toast(`清除失敗：${(error as Error).message}`, 'error');
  }
  await refreshModelStatus();
}

// ============ Events ============

function bindEvents(): void {
  // Preference changes
  document.querySelectorAll('input, select, textarea').forEach(el => {
    if (el.closest('.engine-key-item') || el.closest('.glossary-table') ||
        el.closest('.domain-input-row') || el.closest('.auth-box') ||
        el.closest('#section-manga, #video-language-packs') ||
        el.id === 'data-import-file') return;
    el.addEventListener('change', savePreferences);
    el.addEventListener('input', (e) => {
      if ((e.target as HTMLInputElement).id === 'pref-font-size') {
        $('font-size-value').textContent = (e.target as HTMLInputElement).value;
      }
    });
  });

  // Manga settings live in their own storage keys, not in UserPreferences
  document.querySelectorAll('#section-manga input, #section-manga select').forEach(el => {
    el.addEventListener('change', saveMangaSettings);
    el.addEventListener('input', () => {
      if ((el as HTMLInputElement).type === 'number') updateMangaPreview();
    });
  });
  $('manga-clear-models').addEventListener('click', clearModels);
  $('manga-offline-toggle').addEventListener('click', toggleOfflineTranslation);
  $('manga-cloud-review').addEventListener('change', event => {
    const input = event.target as HTMLInputElement;
    void chrome.storage.local.set({ [MANGA_CLOUD_REVIEW_KEY]: input.checked }).catch(() => {
      void refreshOfflineTranslation();
      toast('無法儲存翻譯模式', 'error');
    });
  });
  $('manga-gpu').addEventListener('change', showAcceleration);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && (changes.mangaGpuState || changes.mangaGpuDetail)) showAcceleration();
  });

  // AI expert select — prefill the textarea with the expert's prompt
  // (user: 先填好預設，讓人可以改) then save
  $('pref-ai-expert').addEventListener('change', (e) => {
    const expert = AI_EXPERTS.find((p) => p.id === (e.target as HTMLSelectElement).value);
    if (expert) {
      $<HTMLTextAreaElement>('pref-custom-prompt').value = expert.prompt;
    }
    updateAiExpertDesc();
    savePreferences();
  });

  // Preset prompts
  document.querySelectorAll('.preset-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      $<HTMLTextAreaElement>('pref-custom-prompt').value = (btn as HTMLElement).dataset.prompt ?? '';
      savePreferences();
    });
  });

  // Video subtitle preview + engine test
  for (const id of [
    'pref-video-font-size', 'pref-video-original-color', 'pref-video-original-bg',
    'pref-video-original-bg-opacity', 'pref-video-translated-color', 'pref-video-translated-bg',
    'pref-video-translated-bg-opacity',
  ]) $(id).addEventListener('input', updateVideoPreview);
  $('pref-video-order').addEventListener('change', updateVideoPreview);
  $('pref-video-display-mode').addEventListener('change', updateVideoPreview);
  $('video-test-engine').addEventListener('click', () => void testVideoEngine());
  $('video-supported-sites').addEventListener('click', showSupportedSites);

  // Shortcuts
  buildShortcutList();
  $('open-shortcuts').addEventListener('click', () => {
    chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
  });

  // Domain adds
  $('domain-exclude-add').addEventListener('click', () => addDomain('exclude'));
  $('domain-exclude-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') addDomain('exclude');
  });
  $('domain-include-add').addEventListener('click', () => addDomain('include'));
  $('domain-include-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') addDomain('include');
  });

  // Glossary
  $('glossary-select').addEventListener('change', (e) => {
    currentGlossaryId = (e.target as HTMLSelectElement).value;
    renderGlossaryEntries();
  });
  $('glossary-set-active').addEventListener('click', setActiveGlossary);
  $('glossary-new').addEventListener('click', createGlossary);
  $('glossary-add-row').addEventListener('click', addGlossaryRow);
  $('glossary-import').addEventListener('click', importGlossaryCsv);
  $('glossary-export').addEventListener('click', exportGlossaryCsv);
  $('replacement-add-row').addEventListener('click', addReplacementRow);

  // Data
  $('data-export').addEventListener('click', exportData);
  $('data-import').addEventListener('click', () => $('data-import-file').click());
  $('data-import-file').addEventListener('change', importData);
  $('data-clear-history').addEventListener('click', clearHistory);
  $('clear-page-cache').addEventListener('click', async () => {
    const { clearPageCache } = await import('../shared/page-cache');
    await clearPageCache();
    toast('已清除網頁翻譯快取');
  });
  $('data-reset-all').addEventListener('click', resetAll);
}

// ============ Save ============

async function savePreferences(): Promise<void> {
  prefs = {
    ...prefs,
    targetLanguage: $<HTMLSelectElement>('pref-target-lang').value as LanguageCode,
    sourceLanguage: $<HTMLSelectElement>('pref-source-lang').value as LanguageCode,
    translateOnSelect: $<HTMLInputElement>('pref-translate-on-select').checked,
    translateOnHover: $<HTMLInputElement>('pref-translate-on-hover').checked,
    hoverDelay: Number($<HTMLInputElement>('pref-hover-delay').value) || 500,
    pageScope: $<HTMLSelectElement>('pref-page-scope').value as UserPreferences['pageScope'],
    aiContext: $<HTMLInputElement>('pref-ai-context').checked,
    translationOnDemand: $<HTMLInputElement>('pref-on-demand').checked,
    pageCache: $<HTMLInputElement>('pref-page-cache').checked,
    autoTerms: $<HTMLInputElement>('pref-auto-terms').checked,
    enablePdfTranslation: $<HTMLInputElement>('pref-enable-pdf').checked,
    enableVideoSubtitles: $<HTMLInputElement>('pref-enable-video').checked,
    videoTargetLanguage: $<HTMLSelectElement>('pref-video-target').value as UserPreferences['videoTargetLanguage'],
    videoUseOpenAI: $<HTMLSelectElement>('pref-video-cloud').value === 'openai',
    videoEngine: $<HTMLSelectElement>('pref-video-cloud').value as UserPreferences['videoEngine'],
    videoAutoEnable: $<HTMLInputElement>('pref-video-auto').checked,
    videoShowShortcut: $<HTMLInputElement>('pref-video-shortcut').checked,
    videoAutoYouTube: $<HTMLInputElement>('pref-video-auto-youtube').checked,
    videoAutoMeeting: $<HTMLInputElement>('pref-video-auto-meeting').checked,
    videoAutoAdapt: $<HTMLInputElement>('pref-video-adapt').checked,
    videoDisplayMode: $<HTMLSelectElement>('pref-video-display-mode').value as NonNullable<UserPreferences['videoDisplayMode']>,
    videoOrder: $<HTMLSelectElement>('pref-video-order').value as NonNullable<UserPreferences['videoOrder']>,
    videoLearningMode: $<HTMLInputElement>('pref-video-learning').checked,
    videoHideNativeCaptions: $<HTMLInputElement>('pref-video-hide-native').checked,
    videoKaraokeEffect: $<HTMLInputElement>('pref-video-karaoke').checked,
    videoKaraokeAutoDetect: $<HTMLInputElement>('pref-video-karaoke-detect').checked,
    videoPreferHumanCaptions: $<HTMLInputElement>('pref-video-human').checked,
    videoFilterSoundTags: $<HTMLInputElement>('pref-video-filter-sound').checked,
    videoAllowAudioCapture: $<HTMLInputElement>('pref-video-audio-capture').checked,
    videoAsrEngine: $<HTMLSelectElement>('pref-video-asr-engine').value as UserPreferences['videoAsrEngine'],
    videoAsrLanguage: $<HTMLSelectElement>('pref-video-asr-language').value,
    videoYouTubeTranslate: $<HTMLInputElement>('pref-video-youtube').checked,
    videoYouTubeSegment: $<HTMLInputElement>('pref-video-youtube-segment').checked,
    videoYouTubeSmartSegment: $<HTMLInputElement>('pref-video-youtube-smart').checked,
    videoFontSize: Number($<HTMLInputElement>('pref-video-font-size').value) || 1,
    videoOriginalColor: $<HTMLInputElement>('pref-video-original-color').value,
    videoOriginalBg: $<HTMLInputElement>('pref-video-original-bg').value,
    videoOriginalBgOpacity: Number($<HTMLInputElement>('pref-video-original-bg-opacity').value),
    videoTranslatedColor: $<HTMLInputElement>('pref-video-translated-color').value,
    videoTranslatedBg: $<HTMLInputElement>('pref-video-translated-bg').value,
    videoTranslatedBgOpacity: Number($<HTMLInputElement>('pref-video-translated-bg-opacity').value),
    enableEpubTranslation: $<HTMLInputElement>('pref-enable-epub').checked,
    enableInputTranslation: $<HTMLInputElement>('pref-enable-input').checked,
    enableContextMenu: $<HTMLInputElement>('pref-enable-context').checked,
    enableShortcuts: $<HTMLInputElement>('pref-enable-shortcuts').checked,
    defaultEngine: $<HTMLSelectElement>('pref-default-engine').value as EngineId,
    fallbackEngines: Array.from(document.querySelectorAll('#fallback-engines input:checked'))
      .map(i => (i as HTMLInputElement).value) as EngineId[],
    translationDisplayMode: $<HTMLSelectElement>('pref-display-mode').value as UserPreferences['translationDisplayMode'],
    showOriginalText: $<HTMLInputElement>('pref-show-original').checked,
    fontSize: Number($<HTMLInputElement>('pref-font-size').value),
    theme: $<HTMLSelectElement>('pref-theme').value as UserPreferences['theme'],
    customPrompt: $<HTMLTextAreaElement>('pref-custom-prompt').value || undefined,
    aiExpert: $<HTMLSelectElement>('pref-ai-expert').value,
  };

  try {
    await send('UPDATE_PREFERENCES', prefs);
    toast('設定已儲存');
  } catch (error) {
    toast(`儲存失敗：${(error as Error).message}`, 'error');
  }
}

// ============ Shortcuts ============

/**
 * Shows the CURRENT browser-assigned shortcuts. Chrome only allows users to
 * rebind extension shortcuts at chrome://extensions/shortcuts — programs can
 * read but not write them, so this view links there instead.
 */
async function buildShortcutList(): Promise<void> {
  const container = $('shortcut-list');
  if (!container) return;

  try {
    const commands = await chrome.commands.getAll();
    const descriptions: Record<string, string> = {
      toggleTranslation: '切換網頁翻譯',
      openSidePanel: '開啟側邊欄',
      openOptions: '開啟設定',
      translateManga: '翻譯此頁漫畫',
    };

    container.innerHTML = '';
    if (!prefs.enableShortcuts) {
      const note = document.createElement('p');
      note.className = 'hint';
      note.textContent = '快捷鍵目前為停用狀態（可在「功能開關」開啟）。';
      container.appendChild(note);
    }
    for (const cmd of commands) {
      // Chrome reports the action's own "_execute_action" command, which has no
      // default key and only adds a confusing "未設定" row.
      if (!cmd.name || cmd.name.startsWith('_')) continue;
      const row = document.createElement('div');
      row.className = 'shortcut-row';

      const name = document.createElement('span');
      name.className = 'sc-name';
      name.textContent = descriptions[cmd.name] ?? cmd.name;

      const key = document.createElement('span');
      key.className = cmd.shortcut ? 'sc-key' : 'sc-key unset';
      key.textContent = cmd.shortcut || '未設定';

      row.append(name, key);
      container.appendChild(row);
    }
  } catch (error) {
    container.textContent = `無法讀取快捷鍵：${(error as Error).message}`;
  }
}

// ============ Domains ============

async function addDomain(type: 'exclude' | 'include'): Promise<void> {
  const inputId = type === 'exclude' ? 'domain-exclude-input' : 'domain-include-input';
  const input = $<HTMLInputElement>(inputId);
  const domain = input.value.trim().toLowerCase();

  if (!domain) return;
  if (!/^[a-z0-9*.-]+\.[a-z]{2,}$/.test(domain.replace('*.', ''))) {
    toast('請輸入有效網域，例如 example.com', 'error');
    return;
  }

  try {
    if (type === 'exclude') {
      await send('ADD_EXCLUDED_DOMAIN', { domain });
      prefs.excludedDomains.push(domain);
      renderDomainList('domain-exclude-list', prefs.excludedDomains);
    } else {
      await send('ADD_INCLUDED_DOMAIN', { domain });
      prefs.includedDomains.push(domain);
      renderDomainList('domain-include-list', prefs.includedDomains);
    }
    input.value = '';
    toast(`已新增 ${domain}`);
  } catch (error) {
    toast(`失敗：${(error as Error).message}`, 'error');
  }
}

// ============ Glossary ============

async function createGlossary(): Promise<void> {
  const name = prompt('術語表名稱：');
  if (!name) return;

  try {
    const created = await send<Glossary>('CREATE_GLOSSARY', {
      name,
      sourceLang: prefs.sourceLanguage,
      targetLang: prefs.targetLanguage,
    });
    glossaries.push(created);
    currentGlossaryId = created.id;
    buildGlossaryUI();
    toast(`已建立「${name}」`);
  } catch (error) {
    toast(`失敗：${(error as Error).message}`, 'error');
  }
}

async function setActiveGlossary(): Promise<void> {
  if (!currentGlossaryId) {
    toast('請先建立或選擇術語表', 'error');
    return;
  }

  // Toggle: clicking on the active glossary deactivates it
  const deactivating = prefs.activeGlossaryId === currentGlossaryId;
  prefs.activeGlossaryId = deactivating ? null : currentGlossaryId;
  // If the user dismissed the BUILT-IN glossary, remember it — the startup
  // self-heal must not silently re-enable what the user turned off (bug B)
  const patch: Partial<UserPreferences> = { activeGlossaryId: prefs.activeGlossaryId };
  if (currentGlossaryId === 'builtin-itsec') {
    patch.builtinGlossaryDismissed = deactivating;
  }

  try {
    await send('UPDATE_PREFERENCES', patch);
    buildGlossaryUI();
    if (prefs.activeGlossaryId) {
      const active = glossaries.find(g => g.id === prefs.activeGlossaryId);
      toast(`已啟用術語表「${active?.name}」— 所有翻譯自動套用`);
    } else {
      toast('已停用術語表');
    }
  } catch (error) {
    toast(`失敗：${(error as Error).message}`, 'error');
  }
}

async function addGlossaryRow(): Promise<void> {
  if (!currentGlossaryId) {
    toast('請先建立或選擇術語表', 'error');
    return;
  }

  try {
    await send('ADD_GLOSSARY_ENTRY', {
      glossaryId: currentGlossaryId,
      source: '新術語',
      target: '新譯文',
    });
    glossaries = await send<Glossary[]>('GET_GLOSSARIES');
    renderGlossaryEntries();
  } catch (error) {
    toast(`失敗：${(error as Error).message}`, 'error');
  }
}

async function saveGlossaryEntry(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const idx = Number(input.dataset.idx);
  const field = input.dataset.field as string;

  const glossary = glossaries.find(g => g.id === currentGlossaryId);
  if (!glossary || !glossary.entries[idx]) return;

  if (field === 'source') glossary.entries[idx].source = input.value;
  else if (field === 'target') glossary.entries[idx].target = input.value;
  else if (field === 'caseSensitive') glossary.entries[idx].caseSensitive = input.checked;

  try {
    await send('UPDATE_GLOSSARY', { glossaryId: glossary.id, updates: glossary });
  } catch (error) {
    toast(`儲存失敗：${(error as Error).message}`, 'error');
  }
}

async function deleteGlossaryEntry(event: Event): Promise<void> {
  const btn = event.target as HTMLElement;
  const idx = Number(btn.dataset.idx);

  try {
    await send('DELETE_GLOSSARY_ENTRY', {
      glossaryId: currentGlossaryId,
      index: idx,
    });
    glossaries = await send<Glossary[]>('GET_GLOSSARIES');
    renderGlossaryEntries();
  } catch (error) {
    toast(`失敗：${(error as Error).message}`, 'error');
  }
}

function importGlossaryCsv(): void {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.csv';
  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    if (!file) return;
    const text = await file.text();
    const lines = text.split('\n').filter(l => l.trim());
    const entries = lines.slice(1).map(line => {
      const [source, target] = line.split(',').map(s => s.trim().replace(/^"|"$/g, ''));
      return { source, target };
    }).filter(e => e.source && e.target);

    // TODO: bulk add via background
    toast(`已解析 ${entries.length} 條術語（匯入功能開發中）`);
  });
  input.click();
}

function exportGlossaryCsv(): void {
  const glossary = glossaries.find(g => g.id === currentGlossaryId);
  if (!glossary) return;

  // CSV formula-injection guard: neutralize cells that spreadsheet apps
  // (Excel / Google Sheets) would evaluate as formulas.
  const safeCell = (v: string): string =>
    /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;

  let csv = 'source,target\n';
  for (const e of glossary.entries) {
    csv += `"${safeCell(e.source)}","${safeCell(e.target)}"\n`;
  }

  const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${glossary.name}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

// ============ Data ============

async function exportData(): Promise<void> {
  try {
    const json = await send<string>('EXPORT_DATA');
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `translation-helper-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    toast('已匯出');
  } catch (error) {
    toast(`匯出失敗：${(error as Error).message}`, 'error');
  }
}

async function importData(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;

  try {
    const json = await file.text();
    await send('IMPORT_DATA', { json });
    toast('匯入成功，即將重新載入…');
    setTimeout(() => location.reload(), 1200);
  } catch (error) {
    toast(`匯入失敗：${(error as Error).message}`, 'error');
  }
}

async function clearHistory(): Promise<void> {
  if (!confirm('確定清除所有歷史記錄？')) return;
  await send('CLEAR_HISTORY');
  toast('已清除');
}

async function resetAll(): Promise<void> {
  if (!confirm('將重設所有設定（不影響 API Keys 與訂閱）。確定？')) return;
  await send('UPDATE_PREFERENCES', DEFAULT_PREFERENCES);
  location.reload();
}

// ============ Utils ============

// escapeHtml imported from shared/utils (quote-safe version)

// ============ Boot ============

document.addEventListener('DOMContentLoaded', init);
