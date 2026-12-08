/**
 * Sidepanel Logic
 * Main extension UI: page translation toggle, quick translate, engine picker,
 * feature shortcuts, usage display, subscription footer, history & glossary views
 */

import type { LanguageCode, EngineId, TranslationHistoryEntry, Glossary, UserPreferences, TranslatePagePayload } from '../shared/types';
import { SUPPORTED_LANGUAGES, DEFAULT_PREFERENCES, AI_EXPERTS } from '../shared/types';
import { formatTimestamp, truncateText as truncate, escapeHtml, sleep } from '../shared/utils';
import { availableEngines } from '../shared/engine-settings';
import { mangaLaunch, mangaSettings, IMAGE_SETTINGS_KEYS, type ImageMode, type MangaOcrQuality } from '../shared/image';
import { pagePayload, readSiteSettings, siteSettingsKey, type PageSettings, type PageStatus } from '../shared/page-settings';

// ============ Message Helper ============

async function send<T = unknown>(type: string, payload?: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ type, payload }, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else if (response?.ok) {
        resolve(response.data as T);
      } else {
        reject(new Error(response?.error?.message ?? 'Unknown error'));
      }
    });
  });
}

// ============ State ============

interface PanelState {
  currentTab: chrome.tabs.Tab | null;
  prefs: UserPreferences | null;
  tier: string;
  usage: { characters: number; limit: number } | null;
  view: 'main' | 'history' | 'glossary';
}

const state: PanelState = {
  currentTab: null,
  prefs: null,
  tier: 'free',
  usage: null,
  view: 'main',
};

/** Manga/image settings mirror the dedicated settings page (chrome.storage.local). */
let imageSettings = mangaSettings(undefined);

async function loadImageSettings(): Promise<void> {
  try {
    const saved = await chrome.storage.local.get([...IMAGE_SETTINGS_KEYS]);
    imageSettings = mangaSettings(saved);
    applyMangaSummary();
  } catch {
    /* keep defaults — the buttons still work */
  }
}

function applyMangaSummary(): void {
  const el = $('manga-config-summary');
  if (!el) return;
  const start = imageSettings.autoMode === 'auto' ? '自動'
    : imageSettings.autoMode === 'fast' ? '自動 · 快速' : '手動框選';
  const quality = imageSettings.specialized
    ? (imageSettings.quality === 'fast' ? '快速模型'
      : imageSettings.quality === 'hybrid' ? '混用模型' : '完整模型')
    : 'Tesseract';
  const font = { sourcehan: '思源黑體', sans: '黑體', serif: '明體', kai: '楷體' }[imageSettings.typography.font];
  const size = imageSettings.typography.size ? ` ${imageSettings.typography.size}px` : '';
  const extras = [imageSettings.gpu ? 'GPU' : '', imageSettings.continuous ? '連續' : '']
    .filter(Boolean).join(' · ');
  el.textContent = `${start} · ${quality} · ${font}${size}${extras ? ` · ${extras}` : ''}`;
}

// ============ DOM ============

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

/**
 * Popup vs side panel.
 *
 * The toolbar popup sizes itself from the document's intrinsic width. With a
 * fluid (width:100%) layout it collapses to min-content, and since CJK breaks
 * between any two characters the whole UI degrades to one character per line
 * (and <select> shrinks to just its arrow). The stylesheet therefore enforces
 * a 340px floor — but the side panel is width-driven by Chrome and must stay
 * fluid, so this tags it and the floor is dropped there.
 */
function applyShellContext(): void {
  try {
    const runtime = chrome.runtime as unknown as {
      getContexts?: (filter: { contextTypes: string[] }) => Promise<
        Array<{ contextType?: string; documentUrl?: string }>
      >;
    };
    if (typeof runtime.getContexts !== 'function') return;

    void runtime
      .getContexts({ contextTypes: ['SIDE_PANEL'] })
      .then((contexts) => {
        const herePath = location.pathname;
        const inPanel = contexts.some((c) => {
          if (!c.documentUrl) return false;
          try {
            return new URL(c.documentUrl).pathname === herePath;
          } catch {
            return false;
          }
        });
        document.documentElement.classList.toggle('ctx-panel', inPanel);
      })
      .catch(() => {
        /* keep the popup floor */
      });
  } catch {
    /* older Chrome without runtime.getContexts — keep the popup floor */
  }
}

// ============ Direct Preferences Access ============
//
// Settings live in chrome.storage.local — the popup reads/writes them
// DIRECTLY with zero service-worker dependency. The old path
// (sendMessage → SW → storage) failed whenever the SW misbehaved,
// degrading the user's saved settings to defaults.

function loadPrefsDirect(): Promise<UserPreferences> {
  return new Promise((resolve, reject) => {
    chrome.storage.local.get('preferences', (result) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve((result?.preferences as UserPreferences) ?? { ...DEFAULT_PREFERENCES });
    });
  });
}

async function savePrefsDirect(patch: Partial<UserPreferences>): Promise<UserPreferences> {
  const current = await loadPrefsDirect();
  const merged = { ...current, ...patch };
  await chrome.storage.local.set({ preferences: merged });
  return merged;
}

// ============ Init ============

async function init(): Promise<void> {
  // Size the shell before anything paints (popup floor vs fluid panel)
  applyShellContext();

  // CRITICAL: bind events FIRST. If settings loading fails for ANY reason
  // (SW cold-start race, transient error), the popup must never become a
  // dead UI where clicking anything silently does nothing.
  populateLanguageSelects();
  populateEngineSelect();
  bindEvents();
  updateSubscriptionFooter();
  void loadImageSettings();

  // Load preferences DIRECTLY from storage (no SW dependency) + tier/usage
  // via background (optional, degrade independently)
  let loadError: string | null = null;
  try {
    const [prefs, tierInfo, usageInfo] = await Promise.all([
      loadPrefsDirect(),
      send<{ tier: string }>('GET_TIER').catch(() => ({ tier: 'free' })),
      send<{ usage: { characters: number }; limits: { dailyCharacters: number } }>('GET_DAILY_USAGE').catch(() => null),
    ]);

    state.prefs = {
      ...prefs,
      targetLanguage: prefs.targetLanguage,
      sourceLanguage: prefs.sourceLanguage,
      defaultEngine: prefs.defaultEngine,
      translationDisplayMode: prefs.translationDisplayMode,
    };
    state.tier = tierInfo.tier;
    if (usageInfo) {
      state.usage = {
        characters: usageInfo.usage.characters,
        limit: usageInfo.limits.dailyCharacters,
      };
    }
  } catch (e) {
    loadError = (e as Error).message;
    // Degrade to defaults — the popup stays fully functional
    state.prefs = DEFAULT_PREFERENCES;
  }

  // Apply loaded (or default) prefs to the selects
  populateEngineSelect();
  populateExpertSelect();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.preferences?.newValue) {
      const engine = $<HTMLSelectElement>('engine-select').value;
      state.prefs = changes.preferences.newValue;
      populateEngineSelect();
      if (siteSettingsKey(state.currentTab?.url ?? '') &&
          availableEngines(state.prefs ?? {}).some(option => option.id === engine)) {
        $<HTMLSelectElement>('engine-select').value = engine;
        updateEngineHint();
      }
      updateExpertHint();
    }
    if (IMAGE_SETTINGS_KEYS.some(key => key in changes)) void loadImageSettings();
  });
  if (state.prefs) {
    $<HTMLSelectElement>('source-lang').value = state.prefs.sourceLanguage ?? 'auto';
    $<HTMLSelectElement>('target-lang').value = state.prefs.targetLanguage ?? 'zh-CN';
    $<HTMLSelectElement>('engine-select').value = state.prefs.defaultEngine ?? 'google';
    updateEngineHint();
  }
  updateUsageDisplay();
  if (loadError) {
    $<HTMLElement>('translate-status').textContent = `設定載入失敗，使用預設值：${truncate(loadError, 60)}`;
  }

  await refreshPageSettings();
  chrome.runtime.onMessage.addListener((message, sender) => {
    if (message?.type === 'PAGE_TRANSLATION_PROGRESS' && pageSettingsReady &&
        sender.frameId === 0 && sender.tab?.id === state.currentTab?.id && sender.url === state.currentTab?.url) {
      renderPageStatus(message.data);
    }
  });
  chrome.tabs.onActivated.addListener(() => { void refreshPageSettings(); });
  chrome.tabs.onUpdated.addListener((tabId, changes) => {
    if (tabId === state.currentTab?.id && changes.url) void refreshPageSettings();
  });
}

let pageSettingsLoad = 0;
let pageSettingsReady = false;
let sectionSelector: string | undefined;
let waitingForSection = false;

async function refreshPageSettings(knownTab?: chrome.tabs.Tab): Promise<void> {
  const load = ++pageSettingsLoad;
  pageSettingsReady = false;
  waitingForSection = false;
  const tab = knownTab ?? (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  const url = tab?.url ?? '';
  const [site, { glossaries }, page] = await Promise.all([
    readSiteSettings(url).catch(() => undefined),
    chrome.storage.local.get('glossaries').catch(() => ({ glossaries: [] })),
    tab?.id === undefined ? undefined : sendToTab<{ data?: PageStatus }>(
      tab.id, { type: 'GET_PAGE_STATUS' }, 0,
    ).catch(() => undefined),
  ]);
  if (load !== pageSettingsLoad) return;
  state.currentTab = tab ?? null;
  const payload = pagePayload(state.prefs ?? undefined, page?.data?.section ?? site);
  const glossarySelect = $<HTMLSelectElement>('page-glossary');
  glossarySelect.replaceChildren(new Option('使用全域術語表', ''));
  for (const glossary of (glossaries ?? []) as Glossary[]) {
    glossarySelect.add(new Option(glossary.name, glossary.id));
  }
  glossarySelect.value = payload.glossaryId && Array.from(glossarySelect.options)
    .some(option => option.value === payload.glossaryId) ? payload.glossaryId : '';
  sectionSelector = payload.selector;
  $<HTMLSelectElement>('page-scope').querySelector<HTMLOptionElement>('option[value="section"]')!.disabled = !sectionSelector;
  $<HTMLSelectElement>('page-scope').value = payload.scope === 'section' && !sectionSelector ? 'main' : payload.scope ?? 'main';
  $<HTMLSelectElement>('page-display').value = payload.displayMode ?? 'replace';
  $<HTMLInputElement>('page-ai-context').checked = payload.aiContext === true;
  $<HTMLInputElement>('page-on-demand').checked = payload.onDemand === true;
  const engineSelect = $<HTMLSelectElement>('engine-select');
  engineSelect.value = payload.engine;
  if (Array.from(engineSelect.options).some(option => option.value === page?.data?.engine)) {
    engineSelect.value = page!.data!.engine!;
  }
  updateEngineHint();
  $<HTMLButtonElement>('save-site').disabled = !siteSettingsKey(url);
  $('forget-site').classList.toggle('hidden', !site);
  $('site-status').textContent = site ? `已套用 ${new URL(url).hostname} 的偏好` : '';
  renderPageStatus(page?.data);
  pageSettingsReady = true;
}

function selectedPageSettings(): PageSettings {
  const scope = $<HTMLSelectElement>('page-scope').value as PageSettings['scope'];
  return {
    scope,
    displayMode: $<HTMLSelectElement>('page-display').value as PageSettings['displayMode'],
    engine: $<HTMLSelectElement>('engine-select').value as EngineId,
    glossaryId: $<HTMLSelectElement>('page-glossary').value || null,
    aiContext: $<HTMLInputElement>('page-ai-context').checked,
    onDemand: $<HTMLInputElement>('page-on-demand').checked,
    selector: scope === 'section' ? sectionSelector : undefined,
  };
}

function selectedPagePayload(): TranslatePagePayload {
  return pagePayload(state.prefs ?? undefined, selectedPageSettings());
}

async function saveSiteSettings(forget: boolean): Promise<void> {
  const tab = state.currentTab;
  const key = siteSettingsKey(tab?.url ?? '');
  if (!pageSettingsReady || !tab || !key) return;
  try {
    if (forget) {
      await chrome.storage.local.remove(key);
      if (state.currentTab === tab) await refreshPageSettings();
    } else {
      await chrome.storage.local.set({ [key]: selectedPageSettings() });
      if (state.currentTab !== tab) return;
      $('forget-site').classList.remove('hidden');
      $('site-status').textContent = `已記住 ${new URL(tab.url!).hostname}`;
    }
  } catch (error) {
    if (state.currentTab === tab) $('site-status').textContent = (error as Error).message;
  }
}

function populateLanguageSelects(): void {
  const sourceSelect = $<HTMLSelectElement>('source-lang');
  const targetSelect = $<HTMLSelectElement>('target-lang');

  // Source: includes "auto"
  for (const lang of SUPPORTED_LANGUAGES) {
    const opt = document.createElement('option');
    opt.value = lang.code;
    // No flag emoji: Windows renders regional-indicator pairs as bare
    // letters ("TW", "JP"), which reads as broken. Plain names instead.
    // "auto" is localised to the UI's Traditional Chinese wording.
    opt.textContent = lang.code === 'auto' ? '自動偵測' : lang.nativeName;
    sourceSelect.appendChild(opt.cloneNode(true));
    if (lang.code !== 'auto') targetSelect.appendChild(opt);
  }

  if (state.prefs) {
    sourceSelect.value = state.prefs.sourceLanguage ?? 'auto';
    targetSelect.value = state.prefs.targetLanguage ?? 'zh-CN';
  }
}

function populateEngineSelect(): void {
  const engineSelect = $<HTMLSelectElement>('engine-select');
  engineSelect.replaceChildren();

  for (const engine of availableEngines(state.prefs ?? {})) {
    const opt = document.createElement('option');
    opt.value = engine.id;
    opt.textContent = engine.displayName;
    engineSelect.appendChild(opt);
  }

  if (state.prefs) {
    engineSelect.value = state.prefs.defaultEngine ?? 'google';
  }
  updateEngineHint();
}

function updateEngineHint(): void {
  const engineSelect = $<HTMLSelectElement>('engine-select');
  const hint = $('engine-key-hint');
  const engine = availableEngines(state.prefs ?? {}).find(e => e.id === engineSelect.value);

  if (!engine) return;

  const needsKey = engine.requiresApiKey;
  hint.classList.toggle('hidden', !needsKey);
  if (needsKey) hint.textContent = '此引擎需要 API Key（設定 → API Keys）';
}

/** AI 專家 quick-switch: applies to LLM engines only */
function populateExpertSelect(): void {
  const select = $<HTMLSelectElement>('expert-select');
  select.innerHTML = '';

  for (const expert of AI_EXPERTS) {
    const opt = document.createElement('option');
    opt.value = expert.id;
    opt.textContent = `${expert.icon} ${expert.name}`;
    select.appendChild(opt);
  }

  const custom = document.createElement('option');
  custom.value = 'custom';
  custom.textContent = '✏️ 自訂（設定頁提示詞）';
  select.appendChild(custom);

  select.value = state.prefs?.aiExpert ?? 'general';
  updateExpertHint();

  select.addEventListener('change', async (e) => {
    const value = (e.target as HTMLSelectElement).value;
    // 預填：switching the expert loads its prompt as the editable prompt
    const expert = AI_EXPERTS.find((p) => p.id === value);
    state.prefs = await savePrefsDirect({
      aiExpert: value,
      ...(expert ? { customPrompt: expert.prompt } : {}),
    });
    updateExpertHint();
  });
}

function updateExpertHint(): void {
  const select = $<HTMLSelectElement>('expert-select');
  const hint = $('expert-hint');
  if (!hint) return;
  const expert = AI_EXPERTS.find((p) => p.id === select.value);
  const engine = $<HTMLSelectElement>('engine-select').value as EngineId;
  const llm = engine.startsWith('user-') || ['openai', 'anthropic', 'gemini', 'custom'].includes(engine);
  hint.textContent = expert
    ? `${expert.description}${llm ? '' : ' · 僅對 AI 引擎生效，目前引擎使用術語表'}`
    : '選擇領域專家提示詞';
}

// ============ Events ============

function bindEvents(): void {
  // Translate page toggle
  $('translate-btn').addEventListener('click', toggleTranslation);
  $('retry-page').addEventListener('click', () => void retryPage());
  $('pick-page-section').addEventListener('click', () => void startSectionPicker());
  $('save-site').addEventListener('click', () => void saveSiteSettings(false));
  $('forget-site').addEventListener('click', () => void saveSiteSettings(true));
  for (const id of ['page-scope', 'page-display', 'page-glossary', 'page-ai-context', 'page-on-demand']) {
    $(id).addEventListener('change', async () => {
      const tab = state.currentTab;
      if (!pageSettingsReady || tab?.id === undefined || !$('translate-btn').classList.contains('active')) return;
      try {
        await sendToTab(tab.id, { type: 'TRANSLATE_PAGE', payload: selectedPagePayload() });
      } catch { /* the tab may have navigated */ }
    });
  }

  // Language changes — written directly to storage (no SW dependency)
  $('source-lang').addEventListener('change', async (e) => {
    const value = (e.target as HTMLSelectElement).value;
    state.prefs = await savePrefsDirect({ sourceLanguage: value as LanguageCode });
  });

  $('target-lang').addEventListener('change', async (e) => {
    const value = (e.target as HTMLSelectElement).value;
    state.prefs = await savePrefsDirect({ targetLanguage: value as LanguageCode });
  });

  $('swap-langs').addEventListener('click', swapLanguages);

  // Engine change
  $('engine-select').addEventListener('change', async (e) => {
    const value = (e.target as HTMLSelectElement).value as EngineId;
    // A website's temporary engine stays local to this panel until explicitly saved.
    if (!siteSettingsKey(state.currentTab?.url ?? '')) {
      state.prefs = await savePrefsDirect({ defaultEngine: value });
    }
    updateEngineHint();
  });

  // Quick translate
  let quickTimer: ReturnType<typeof setTimeout>;
  $('quick-input').addEventListener('input', () => {
    clearTimeout(quickTimer);
    quickTimer = setTimeout(quickTranslate, 800);
  });

  // Settings
  $('settings-btn').addEventListener('click', () => chrome.runtime.openOptionsPage());

  // Feature buttons
  $('btn-image').addEventListener('click', () => startImageTranslation('image', imageSettings.language));
  $('btn-auto-image').addEventListener('click', () => startImageTranslation(
    imageSettings.language.startsWith('jpn') ? (imageSettings.direction === 'ltr' ? 'manga-ltr' : 'manga-rtl') : 'image',
    imageSettings.language, true, false, false,
  ));
  $('btn-manga').addEventListener('click', () => startManga());
  $('btn-manga-fast').addEventListener('click', () => startManga(true));
  $('open-manga-settings').addEventListener('click', () => {
    void chrome.tabs.create({ url: chrome.runtime.getURL('options/index.html#manga') });
  });
  $('btn-pdf').addEventListener('click', openPdfTranslation);
  $('btn-subtitles').addEventListener('click', openSubtitlePanel);
  $('btn-epub').addEventListener('click', openEpubPanel);
  $('btn-glossary').addEventListener('click', () => switchView('glossary'));
  $('btn-history').addEventListener('click', () => switchView('history'));

  // Subscription — 已停用付費牆，footer 僅顯示版本
  $('app-version').textContent = `v${chrome.runtime.getManifest().version}`;

  // Views
  document.querySelectorAll('[data-back]').forEach(btn => {
    btn.addEventListener('click', () => switchView('main'));
  });

  $('clear-history')?.addEventListener('click', clearHistory);
  $('add-glossary')?.addEventListener('click', addGlossaryEntry);
}

function isRestrictedUrl(url: string): boolean {
  return (
    /^(chrome|edge|about|devtools|view-source|chrome-extension):/i.test(url) ||
    url.startsWith('https://chrome.google.com/webstore') ||
    url.startsWith('https://chromewebstore.google.com')
  );
}

function isPdfUrl(url: string): boolean {
  return /\.pdf(\?|#|$)/i.test(url);
}

/** Sends a tab message, resolving to the response or rejecting. */
function sendToTab<T = Record<string, unknown>>(
  tabId: number,
  message: Record<string, unknown>,
  frameId?: number,
): Promise<T> {
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, message, frameId === undefined ? {} : { frameId }, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else {
        resolve(response as T);
      }
    });
  });
}

async function startManga(forceFast = false): Promise<void> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  const launch = mangaLaunch({ ...imageSettings, autoMode: forceFast ? 'fast' : imageSettings.autoMode }, tab?.url);
  await startImageTranslation(
    launch.mode, launch.language, launch.automatic, launch.fastManga, launch.specializedManga, launch.quality, launch.continuous,
    launch.webtoon === true,
  );
}

async function startImageTranslation(
  mode: ImageMode, language: string, automatic = false, fastManga = false, specializedManga = false,
  mangaQuality?: MangaOcrQuality, continuous = false, webtoon = false,
): Promise<void> {
  const status = $('translate-status');
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || isRestrictedUrl(tab.url ?? '')) throw new Error('此分頁無法框選翻譯');
    status.textContent = '正在開啟框選…';
    const result = await chrome.runtime.sendMessage({
      type: 'START_IMAGE_SELECTION', payload: { tabId: tab.id, language, mode, automatic, fastManga, specializedManga, mangaQuality, continuous, webtoon },
    });
    if (!result?.ok) throw new Error(result?.error?.message || '無法開啟框選');
    status.textContent = automatic ? '已開始自動翻譯此頁圖片' : '在網頁上拖曳框選範圍';
    if (chrome.extension.getViews({ type: 'popup' }).includes(window)) window.close();
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : '無法開啟框選';
  }
}

async function toggleTranslation(): Promise<void> {
  const status = $('translate-status');

  // Always operate on the CURRENT active tab (panel state may be stale)
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) {
    status.textContent = '找不到活動分頁';
    return;
  }
  const url = tab.url ?? '';
  if (isRestrictedUrl(url)) {
    status.textContent = '瀏覽器限制頁（chrome:// 等）無法注入翻譯';
    return;
  }

  if (!pageSettingsReady || state.currentTab?.id !== tab.id || state.currentTab.url !== tab.url) {
    await refreshPageSettings(tab);
  }
  if (!pageSettingsReady || state.currentTab?.id !== tab.id || state.currentTab.url !== tab.url) return;
  const payload = selectedPagePayload();
  const toggle = async () => {
    const tabId = tab.id!;
    const response = await sendToTab<{ data?: { active: boolean } }>(tabId, { type: 'GET_PAGE_STATUS' }, 0);
    const active = !response?.data?.active;
    await sendToTab(tabId, active ? { type: 'TRANSLATE_PAGE', payload } : { type: 'REMOVE_TRANSLATION' });
    if (state.currentTab?.id !== tabId) return;
    await refreshTranslationStatus(tab);
  };

  // 1) Content script already alive? (page loaded after extension install)
  try {
    await toggle();
    return;
  } catch {
    // Not injected → inject below
  }

  // 2) Inject into the MAIN frame only. allFrames:true fails the whole call
  //    when any sandboxed ad iframe (opaque origin) rejects scripting.
  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['content/page.js'],
    });
  } catch (e) {
    status.textContent = `注入失敗：${truncate((e as Error).message, 80)}`;
    return;
  }

  // 3) Toggle via the freshly injected script
  try {
    await sleep(120);
    await toggle();
  } catch (e) {
    if (isPdfUrl(url)) {
      status.textContent = 'PDF 頁面請改用下方「PDF 翻譯」功能';
    } else {
      status.textContent = `注入後仍無法連線：${truncate((e as Error).message, 80)}`;
    }
  }
}

async function refreshTranslationStatus(tab: chrome.tabs.Tab): Promise<void> {
  const response = await sendToTab<{ data?: PageStatus }>(tab.id!, { type: 'GET_PAGE_STATUS' }, 0);
  if (state.currentTab?.id === tab.id && state.currentTab?.url === tab.url) renderPageStatus(response?.data);
}

async function startSectionPicker(): Promise<void> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || isRestrictedUrl(tab.url ?? '')) {
    $('translate-status').textContent = '此分頁無法選取翻譯區塊';
    return;
  }
  if (!pageSettingsReady || state.currentTab?.id !== tab.id || state.currentTab.url !== tab.url) await refreshPageSettings(tab);
  if (!pageSettingsReady || state.currentTab?.id !== tab.id || state.currentTab.url !== tab.url) return;
  const message = { type: 'PICK_PAGE_SECTION', payload: selectedPagePayload() };
  try {
    waitingForSection = true;
    try {
      await sendToTab(tab.id, message, 0);
    } catch {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content/page.js'] });
      await sendToTab(tab.id, message, 0);
    }
    if (chrome.extension.getViews({ type: 'popup' }).includes(window)) window.close();
  } catch (error) {
    waitingForSection = false;
    $('translate-status').textContent = `無法選取區塊：${truncate((error as Error).message, 80)}`;
  }
}

async function retryPage(): Promise<void> {
  const tab = state.currentTab;
  if (tab?.id === undefined) return;
  const retry = $<HTMLButtonElement>('retry-page');
  retry.disabled = true;
  try {
    const response = await sendToTab<{ data?: PageStatus }>(tab.id, {
      type: 'RETRY_PAGE_TRANSLATION', payload: { engine: selectedPageSettings().engine },
    }, 0);
    if (state.currentTab === tab) renderPageStatus(response?.data);
  } catch (error) {
    if (state.currentTab === tab) {
      retry.disabled = false;
      $('translate-status').textContent = `無法重試：${truncate((error as Error).message, 80)}`;
    }
  }
}

function renderPageStatus(data?: PageStatus): void {
  const active = data?.active === true;
  $('translate-btn').classList.toggle('active', active);
  $('translate-btn-text').textContent = active ? '恢復原文' : '翻譯此頁面';
  const retry = $<HTMLButtonElement>('retry-page');
  retry.classList.toggle('hidden', !data?.failed);
  retry.disabled = data?.busy === true;
  if (data?.section?.selector && (waitingForSection || data.section.selector !== sectionSelector)) {
    waitingForSection = false;
    sectionSelector = data.section.selector;
    const scope = $<HTMLSelectElement>('page-scope');
    scope.querySelector<HTMLOptionElement>('option[value="section"]')!.disabled = false;
    scope.value = 'section';
  }
  const engines = availableEngines(state.prefs ?? {});
  const names = data?.engines?.map(id => engines.find(engine => engine.id === id)?.displayName ?? id).join('、');
  const details = data?.active ? [
    `主頁：已翻 ${data.translatedCount} 段`,
    data.pending ? `待處理 ${data.pending} 段` : data.busy ? '處理中' : '',
    data.failed ? `${data.failed} 段失敗` : '',
    names ? `引擎：${names}${data.usedFallback ? '（曾用備援）' : ''}` : '',
    data.lastError ? `⚠ ${truncate(data.lastError, 100)}` : '',
  ].filter(Boolean).join(' · ') : data ? '已恢復原文' : '';
  const status = $('translate-status');
  if (status.textContent !== details) status.textContent = details;
}

async function swapLanguages(): Promise<void> {
  const sourceSelect = $<HTMLSelectElement>('source-lang');
  const targetSelect = $<HTMLSelectElement>('target-lang');

  const newSource = targetSelect.value;
  const newTarget = sourceSelect.value === 'auto' ? targetSelect.value : sourceSelect.value;

  sourceSelect.value = newSource;
  targetSelect.value = newTarget;

  state.prefs = await savePrefsDirect({
    sourceLanguage: newSource as LanguageCode,
    targetLanguage: newTarget as LanguageCode,
  });
}

async function quickTranslate(): Promise<void> {
  const input = $<HTMLTextAreaElement>('quick-input');
  const result = $('quick-result');
  const text = input.value.trim();

  if (!text) {
    result.classList.add('hidden');
    return;
  }

  result.classList.remove('hidden');
  result.textContent = '⋯ 翻譯中';

  try {
    const response = await send<{ translations: Array<{ translated: string }> }>('TRANSLATE_TEXT', {
      text,
      sourceLang: $<HTMLSelectElement>('source-lang').value,
      targetLang: $<HTMLSelectElement>('target-lang').value,
      engine: $<HTMLSelectElement>('engine-select').value,
    });

    result.textContent = response.translations[0]?.translated ?? '';
  } catch (error) {
    result.textContent = `✗ ${(error as Error).message}`;
    result.classList.add('error');
  }
}

// ============ Feature Launchers ============

async function openPdfTranslation(): Promise<void> {
  if (!state.currentTab) return;
  // If current page is a PDF, toggle panel; otherwise explain
  const isPdf = state.currentTab.url?.toLowerCase().endsWith('.pdf');
  if (isPdf) {
    await chrome.tabs.sendMessage(state.currentTab.id!, { type: 'IT_PDF_TOGGLE' }).catch(() => {
      alert('請先重新載入此 PDF 頁面');
    });
  } else {
    alert('請先開啟 PDF 檔案，再使用 PDF 翻譯功能。');
  }
}

async function openSubtitlePanel(): Promise<void> {
  if (!state.currentTab?.id) return;
  try {
    const response = await chrome.tabs.sendMessage(state.currentTab.id, { type: 'IT_VIDEO_TOGGLE' });
    if (response?.ok === false) alert(response.error.message);
  } catch {
    alert('請在有影片的頁面使用（YouTube、Netflix、Bilibili、Vimeo、X、Google Meet、Teams、Zoom，或任何有字幕軌的 HTML5 影片）');
  }
}

async function openEpubPanel(): Promise<void> {
  if (!state.currentTab?.id) return;
  try {
    const res = await chrome.tabs.sendMessage(state.currentTab.id, { type: 'IT_EPUB_CHECK' });
    if (res?.data?.isEpub) {
      await chrome.tabs.sendMessage(state.currentTab.id, { type: 'IT_EPUB_TOGGLE' });
    } else {
      alert('請開啟 EPUB 電子書閱讀頁面');
    }
  } catch {
    alert('請開啟 EPUB 電子書閱讀頁面');
  }
}

// ============ Footer & Usage ============

function updateSubscriptionFooter(): void {
  // ★ 付費牆已停用：無需訂閱狀態處理
}

function updateUsageDisplay(): void {
  if (!state.usage) return;
  const fill = $('usage-fill');
  const text = $('usage-text');

  if (state.usage.limit === -1) {
    text.textContent = `${state.usage.characters.toLocaleString()} 字元 · 無限制`;
    fill.style.width = '0%';
    return;
  }

  const pct = Math.min((state.usage.characters / state.usage.limit) * 100, 100);
  fill.style.width = `${pct}%`;
  fill.classList.toggle('warning', pct > 70);
  fill.classList.toggle('danger', pct > 90);
  text.textContent = `${state.usage.characters.toLocaleString()} / ${state.usage.limit.toLocaleString()} 字元`;
}

// ============ Views ============

function switchView(view: 'main' | 'history' | 'glossary'): void {
  state.view = view;

  $('view-history').classList.toggle('hidden', view !== 'history');
  $('view-glossary').classList.toggle('hidden', view !== 'glossary');
  document.querySelector('.header')?.parentElement?.classList.toggle('hidden', view !== 'main');
  document.querySelector('.content')?.classList.toggle('hidden', view !== 'main');
  $('footer').classList.toggle('hidden', view !== 'main');

  if (view === 'history') loadHistory();
  if (view === 'glossary') loadGlossary();
}

// ============ History ============

async function loadHistory(): Promise<void> {
  const list = $('history-list');
  list.innerHTML = '<div class="empty-state">載入中…</div>';

  try {
    const history = await send<TranslationHistoryEntry[]>('GET_HISTORY', { limit: 50 });
    if (!history || history.length === 0) {
      list.innerHTML = '<div class="empty-state">尚無翻譯記錄</div>';
      return;
    }

    list.innerHTML = history.map(h => `
      <div class="history-item">
        <div class="original">${escapeHtml(truncate(h.sourceText, 120))}</div>
        <div class="translated">${escapeHtml(truncate(h.translatedText, 200))}</div>
        <div class="meta">
          <span>${h.engine}</span>
          <span>${h.sourceLang} → ${h.targetLang}</span>
          <span>${formatTimestamp(h.timestamp)}</span>
          ${h.domain ? `<span>${escapeHtml(h.domain)}</span>` : ''}
        </div>
      </div>
    `).join('');
  } catch {
    list.innerHTML = '<div class="empty-state">無法載入歷史記錄</div>';
  }
}

async function clearHistory(): Promise<void> {
  if (!confirm('確定要清除所有歷史記錄？')) return;
  await send('CLEAR_HISTORY');
  loadHistory();
}

// ============ Glossary ============

async function loadGlossary(): Promise<void> {
  const list = $('glossary-list');
  list.innerHTML = '<div class="empty-state">載入中…</div>';

  try {
    const glossaries = await send<Glossary[]>('GET_GLOSSARIES');
    const entries = glossaries?.flatMap(g => g.entries) ?? [];

    if (entries.length === 0) {
      list.innerHTML = '<div class="empty-state">尚無術語。點擊右上角 ＋ 新增</div>';
      return;
    }

    list.innerHTML = entries.slice(0, 50).map((e, i) => `
      <div class="glossary-item">
        <div class="pair">
          <span>${escapeHtml(e.source)}</span>
          <span class="arrow">→</span>
          <span>${escapeHtml(e.target)}</span>
        </div>
        <button class="delete-btn" data-idx="${i}" title="刪除" aria-label="刪除術語"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13M10 11v6M14 11v6"/></svg></button>
      </div>
    `).join('');

    // Bind deletes
    list.querySelectorAll('.delete-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const idx = Number((btn as HTMLElement).dataset.idx);
        // Simplified: remove from first glossary containing it
        const gs = await send<Glossary[]>('GET_GLOSSARIES');
        const target = gs?.find(g => g.entries.some(e => e.source === entries[idx].source));
        if (target) {
          await send('DELETE_GLOSSARY_ENTRY', {
            glossaryId: target.id,
            source: entries[idx].source,
          });
          loadGlossary();
        }
      });
    });

    // Show entry count
    const hint = $('glossary-limit-hint');
    hint.classList.add('hidden');
  } catch {
    list.innerHTML = '<div class="empty-state">無法載入術語表</div>';
  }
}

async function addGlossaryEntry(): Promise<void> {
  const source = prompt('原文術語：');
  if (!source) return;
  const target = prompt('譯文：');
  if (!target) return;

  try {
    await send('ADD_GLOSSARY_ENTRY', { source, target });
    loadGlossary();
  } catch (error) {
    alert((error as Error).message);
  }
}

// ============ Utils ============

// escapeHtml imported from shared/utils (quote-safe version)

// ============ Boot ============

document.addEventListener('DOMContentLoaded', init);
