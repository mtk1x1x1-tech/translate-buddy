/**
 * Sidepanel / popup logic
 * Page translation toggle + progress, and the manga translation launchers.
 * All settings (languages, engine, display mode, glossary, AI expert, features…)
 * live in the options page.
 */

import type { UserPreferences } from '../shared/types';
import { DEFAULT_PREFERENCES } from '../shared/types';
import { truncateText as truncate, sleep } from '../shared/utils';
import { availableEngines } from '../shared/engine-settings';
import { mangaLaunch, mangaSettings, IMAGE_SETTINGS_KEYS, type ImageMode, type MangaOcrQuality } from '../shared/image';
import { pagePayload, readSiteSettings, type PageSettings, type PageStatus } from '../shared/page-settings';

// ============ State ============

interface PanelState {
  currentTab: chrome.tabs.Tab | null;
  prefs: UserPreferences | null;
}

const state: PanelState = {
  currentTab: null,
  prefs: null,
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
// Settings live in chrome.storage.local — the popup reads them DIRECTLY with
// zero service-worker dependency.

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

// ============ Init ============

async function init(): Promise<void> {
  // Size the shell before anything paints (popup floor vs fluid panel)
  applyShellContext();

  // CRITICAL: bind events FIRST. If settings loading fails for ANY reason
  // (SW cold-start race, transient error), the popup must never become a
  // dead UI where clicking anything silently does nothing.
  bindEvents();
  void loadImageSettings();

  // Load preferences DIRECTLY from storage (no SW dependency)
  let loadError: string | null = null;
  try {
    state.prefs = await loadPrefsDirect();
  } catch (e) {
    loadError = (e as Error).message;
    // Degrade to defaults — the popup stays fully functional
    state.prefs = DEFAULT_PREFERENCES;
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.preferences?.newValue) state.prefs = changes.preferences.newValue;
    if (IMAGE_SETTINGS_KEYS.some(key => key in changes)) void loadImageSettings();
  });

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
/** Saved per-site overrides (from prior versions / options) — honoured, never edited here. */
let currentSite: PageSettings | undefined;

async function refreshPageSettings(knownTab?: chrome.tabs.Tab): Promise<void> {
  const load = ++pageSettingsLoad;
  pageSettingsReady = false;
  const tab = knownTab ?? (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  const url = tab?.url ?? '';
  if (!state.prefs) state.prefs = await loadPrefsDirect().catch(() => DEFAULT_PREFERENCES);
  const [site, page] = await Promise.all([
    readSiteSettings(url).catch(() => undefined),
    tab?.id === undefined ? undefined : sendToTab<{ data?: PageStatus }>(
      tab.id, { type: 'GET_PAGE_STATUS' }, 0,
    ).catch(() => undefined),
  ]);
  if (load !== pageSettingsLoad) return;
  state.currentTab = tab ?? null;
  currentSite = page?.data?.section ?? site;
  renderPageStatus(page?.data);
  pageSettingsReady = true;
}

function selectedPagePayload() {
  return pagePayload(state.prefs ?? undefined, currentSite);
}

// ============ Events ============

function bindEvents(): void {
  // Translate page toggle
  $('translate-btn').addEventListener('click', toggleTranslation);
  $('retry-page').addEventListener('click', () => void retryPage());

  // Manga translation launchers (settings live in options/index.html#manga)
  $('btn-manga').addEventListener('click', () => startManga());
  $('btn-manga-fast').addEventListener('click', () => startManga(true));
  $('open-manga-settings').addEventListener('click', () => {
    void chrome.tabs.create({ url: chrome.runtime.getURL('options/index.html#manga') });
  });

  // Settings
  $('settings-btn').addEventListener('click', () => chrome.runtime.openOptionsPage());

  // Subscription — 已停用付費牆，footer 僅顯示版本
  $('app-version').textContent = `v${chrome.runtime.getManifest().version}`;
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
      status.textContent = 'PDF 頁面請改用「PDF 翻譯」功能';
    } else {
      status.textContent = `注入後仍無法連線：${truncate((e as Error).message, 80)}`;
    }
  }
}

async function refreshTranslationStatus(tab: chrome.tabs.Tab): Promise<void> {
  const response = await sendToTab<{ data?: PageStatus }>(tab.id!, { type: 'GET_PAGE_STATUS' }, 0);
  if (state.currentTab?.id === tab.id && state.currentTab?.url === tab.url) renderPageStatus(response?.data);
}

async function retryPage(): Promise<void> {
  const tab = state.currentTab;
  if (tab?.id === undefined) return;
  const retry = $<HTMLButtonElement>('retry-page');
  retry.disabled = true;
  try {
    const response = await sendToTab<{ data?: PageStatus }>(tab.id, {
      type: 'RETRY_PAGE_TRANSLATION', payload: { engine: selectedPagePayload().engine },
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

// ============ Boot ============

document.addEventListener('DOMContentLoaded', init);
