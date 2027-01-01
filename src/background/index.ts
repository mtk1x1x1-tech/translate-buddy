/**
 * Background Service Worker
 * Central message router: translation requests, subscription checks, context menus, alarms
 */

import type {
  TranslationRequest,
  TranslationResponse,
  LanguageCode,
  EngineId,
  GlossaryEntry,
  UserPreferences,
} from '../shared/types';
import { DEFAULT_PREFERENCES, resolveSystemPrompt, AI_EXPERTS, ENGINE_CONFIGS, NVIDIA_ANY_TO_ANY_MODEL } from '../shared/types';
import { applyGlossaryReplacements } from '../shared/utils';
import { pagePayload, readSiteSettings } from '../shared/page-settings';
import { initStorage, getPreferences, updatePreferences, addHistoryEntry, incrementEngineUsage, incrementEngineError, getUser, getGlossaries } from '../shared/storage';
import { translateWithFallback } from '../shared/engines';
import { initSubscription, recordCharacterUsage, getCurrentTier } from '../shared/subscription';
import { generateId, extractDomain } from '../shared/utils';
import { captureImage, ensureOcrDocument, startImageSelection, stopImageSelection } from './image';
import { MANGA_CLOUD_REVIEW_KEY, MANGA_OFFLINE_KEY } from '../shared/manga-offline';
import {
  MANGA_CORRECTIONS_KEY, applyMangaCorrections, correctionBlockKey, trimMangaCorrectionStore,
  type MangaCorrectionStore,
} from '../shared/manga-corrections';
import {
  cleanMangaTranslation, describeMangaLayout, mangaLaunch, mangaSettings, IMAGE_SETTINGS_KEYS, KDRAMA_TONE_PROMPT,
  type ImageMode, type ImageText, type ImageTone, type MangaOcrQuality, type OcrLanguage,
} from '../shared/image';
// ★ 付費牆已停用：hasPremiumEngine / getCurrentTier 一律回傳「開放」，僅保留 API 相容性。

// ============ Glossary Auto-Attach ============

/**
 * Resolves the glossary entries to apply for a translation request.
 * Priority: explicit payload.glossaryId > prefs.activeGlossaryId > none.
 * Applied to ALL translation flows (page, selection, quick, PDF, subtitles,
 * EPUB, input) so terminology stays consistent everywhere.
 */
async function loadActiveGlossary(explicitId?: string | null): Promise<GlossaryEntry[] | undefined> {
  try {
    const prefs = await getPreferences();
    const id = explicitId ?? prefs.activeGlossaryId ?? null;
    if (!id) return undefined;
    const glossary = (await getGlossaries()).find(g => g.id === id);
    return glossary?.entries.length ? glossary.entries : undefined;
  } catch (error) {
    console.warn('[IT] Failed to load glossary, continuing without:', error);
    return undefined;
  }
}

// ============ Initialization ============

/**
 * Seeds the built-in IT/security glossary and makes it the active default.
 * Idempotent: creates only when the builtin id is absent — user edits are
 * never overwritten. Runs on install AND every startup (self-healing).
 */
async function ensureBuiltInGlossary(): Promise<void> {
  try {
    const { getGlossaries, addGlossary } = await import('../shared/storage');
    const { BUILTIN_GLOSSARY, BUILTIN_ITSEC_GLOSSARY_ID } = await import('../shared/glossary-builtin');
    const { updatePreferences } = await import('../shared/storage');

    const existing = await getGlossaries();
    if (!existing.some((g) => g.id === BUILTIN_ITSEC_GLOSSARY_ID)) {
      await addGlossary(BUILTIN_GLOSSARY);
      console.log('[IT] built-in IT/security glossary seeded');
    }

    const prefs = await getPreferences();
    // Auto-activate only on first run — if the user explicitly dismissed the
    // builtin glossary, respect that permanently (bug B fix)
    if (!prefs.activeGlossaryId && !prefs.builtinGlossaryDismissed) {
      await updatePreferences({ activeGlossaryId: BUILTIN_ITSEC_GLOSSARY_ID });
    }
  } catch (e) {
    console.warn('[IT] builtin glossary seed failed:', e);
  }
}

chrome.runtime.onInstalled.addListener(async (details) => {
  console.log('[翻譯小助手] Installed:', details.reason);

  // Initialize storage with defaults
  await initStorage();
  await initSubscription();
  await ensureBuiltInGlossary();

  // AI prompt prefill (user: 先填好預設，讓人可以改):
  // on first run the textarea is pre-filled with the active expert's prompt.
  // promptPrefilled marker ensures a user-cleared prompt stays cleared.
  try {
    const prefs = await getPreferences();
    if (!prefs.promptPrefilled && !prefs.customPrompt?.trim()) {
      const expert = AI_EXPERTS.find((p) => p.id === (prefs.aiExpert ?? 'general'));
      if (expert) {
        await updatePreferences({ customPrompt: expert.prompt, promptPrefilled: true });
      }
    }
  } catch (e) {
    console.warn('[IT] prompt prefill failed:', e);
  }

  // Set default preferences on fresh install
  if (details.reason === 'install') {
    const prefs = await getPreferences();
    if (!prefs.engineConfigs || Object.keys(prefs.engineConfigs).length === 0) {
      await updatePreferences(DEFAULT_PREFERENCES);
    }
  }

  // Create context menus
  setupContextMenus();
});

chrome.runtime.onStartup.addListener(async () => {
  await initStorage();
  await initSubscription();
  await ensureBuiltInGlossary();
  setupContextMenus();
  // Self-heal prompt prefill for installs created before the prefill existed
  try {
    const prefs = await getPreferences();
    if (!prefs.promptPrefilled && !prefs.customPrompt?.trim()) {
      const expert = AI_EXPERTS.find((p) => p.id === (prefs.aiExpert ?? 'general'));
      if (expert) {
        await updatePreferences({ customPrompt: expert.prompt, promptPrefilled: true });
      }
    }
  } catch {
    // non-critical
  }
});

// ============ Context Menus ============

// ============ Manga launcher ============
//
// One entry point for every "quick" trigger — Alt+M, the right-click menu and
// the side panel buttons — so all of them honour the settings page.

async function startMangaTranslation(tab: chrome.tabs.Tab): Promise<void> {
  if (!tab.id || !tab.url || /^(chrome|edge|about|devtools|view-source|chrome-extension):/i.test(tab.url)) return;
  const saved = await chrome.storage.local.get([...IMAGE_SETTINGS_KEYS]);
  const launch = mangaLaunch(mangaSettings(saved), tab.url);
  await startImageSelection(
    tab.id, launch.language, launch.mode, undefined,
    launch.automatic, launch.fastManga, launch.specializedManga, launch.quality, launch.continuous,
    launch.webtoon === true,
  );
}

async function setupContextMenus(): Promise<void> {
  // The "右鍵選單" option used to be write-only: the menu was always created.
  // Read it here so disabling the toggle actually removes the menus, including
  // on the very next browser start.
  const prefs = await getPreferences().catch(() => null);
  const enabled = prefs?.enableContextMenu !== false;

  chrome.contextMenus.removeAll(() => {
    if (!enabled) return;

    chrome.contextMenus.create({
      id: 'it-translate-selection',
      title: 'Translate "%s"',
      contexts: ['selection'],
    });

    chrome.contextMenus.create({
      id: 'it-translate-page',
      title: 'Translate this page',
      contexts: ['page'],
    });

    chrome.contextMenus.create({
      id: 'it-translate-image',
      title: '翻譯這張圖片',
      contexts: ['image'],
      documentUrlPatterns: ['http://*/*', 'https://*/*', 'file:///*'],
    });

    chrome.contextMenus.create({
      id: 'it-translate-manga',
      title: '翻譯此頁漫畫',
      contexts: ['page'],
      documentUrlPatterns: ['http://*/*', 'https://*/*', 'file:///*'],
    });

    chrome.contextMenus.create({
      id: 'it-open-sidepanel',
      title: 'Open Immersive Translator',
      contexts: ['page', 'selection'],
    });

    chrome.contextMenus.create({
      id: 'it-separator',
      type: 'separator',
      contexts: ['page'],
    });

    chrome.contextMenus.create({
      id: 'it-options',
      title: 'Settings',
      contexts: ['page', 'selection'],
    });
  });
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (!tab?.id) return;

  const prefs = await getPreferences();
  if (!prefs.enableContextMenu) return; // toggle turned off mid-session

  switch (info.menuItemId) {
    case 'it-translate-selection':
      await chrome.tabs.sendMessage(tab.id, {
        type: 'TRANSLATE_SELECTION',
        payload: { text: info.selectionText },
      });
      break;

    case 'it-translate-page':
      await togglePageTranslation(tab.id, tab.url);
      break;

    case 'it-translate-image': {
      const saved = await chrome.storage.local.get('imageOcrLanguage');
      const { language } = mangaSettings(saved);
      await startImageSelection(tab.id, language, 'image', info.frameId ? undefined : info.srcUrl)
        .catch(error => console.warn('[IT] Image menu unavailable:', error));
      break;
    }

    case 'it-translate-manga':
      await startMangaTranslation(tab)
        .catch(error => console.warn('[IT] Manga menu unavailable:', error));
      break;

    case 'it-open-sidepanel':
      await chrome.sidePanel.open({ tabId: tab.id });
      break;

    case 'it-options':
      await chrome.runtime.openOptionsPage();
      break;
  }
});

// Rebuild (or clear) the menus the moment the option changes.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.preferences) return;
  type FlagPrefs = { enableContextMenu?: boolean };
  const before = (changes.preferences.oldValue as FlagPrefs | undefined)?.enableContextMenu;
  const after = (changes.preferences.newValue as FlagPrefs | undefined)?.enableContextMenu;
  if (before !== after) void setupContextMenus();
});

// ============ Keyboard Commands ============

function setupCommands(): void {
  chrome.commands.onCommand.addListener(async (command) => {
    // The shortcuts checkbox used to be stored but never enforced. Chrome
    // cannot unregister a manifest command, so gating here is the only way.
    const prefs = await getPreferences();
    if (!prefs.enableShortcuts) return;

    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) return;

    switch (command) {
      case 'toggleTranslation':
        await togglePageTranslation(tab.id, tab.url);
        break;
      case 'openSidePanel':
        await chrome.sidePanel.open({ tabId: tab.id });
        break;
      case 'openOptions':
        await chrome.runtime.openOptionsPage();
        break;
      case 'translateManga':
        await startMangaTranslation(tab);
        break;
    }
  });
}

// MV3 CRITICAL: command listeners must be registered synchronously at the
// TOP LEVEL of every service-worker start. Registering inside onInstalled
// left Alt+Q dead after any SW cold start (browser restart) — the exact
// "shortcut has no response" bug the user reported.
setupCommands();

/**
 * Robust toggle used by keyboard shortcut + context menu: reads fresh prefs,
 * pings the content script, injects it if the tab predates the extension
 * (stale-tab), then toggles. Restricted pages and PDFs are skipped safely.
 */
async function togglePageTranslation(tabId: number, url?: string): Promise<void> {
  try {
    if (url) {
      const restricted = /^(chrome|edge|about|devtools|view-source|chrome-extension):/i.test(url) ||
        url.startsWith('https://chrome.google.com/webstore') ||
        url.startsWith('https://chromewebstore.google.com');
      if (restricted) return;
    }

    const [prefs, site] = await Promise.all([
      getPreferences(), readSiteSettings(url ?? '').catch(() => undefined),
    ]);
    const toggle = async () => {
      const status = await chrome.tabs.sendMessage(tabId, { type: 'GET_PAGE_STATUS' }, { frameId: 0 });
      await chrome.tabs.sendMessage(tabId, status?.data?.active
        ? { type: 'REMOVE_TRANSLATION' }
        : { type: 'TRANSLATE_PAGE', payload: pagePayload(prefs, site) });
    };

    try {
      await toggle();
    } catch {
      // Content script not injected (stale tab) → inject main frame, retry
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ['content/page.js'],
      });
      await new Promise((r) => setTimeout(r, 150));
      await toggle();
    }
  } catch (error) {
    console.error('[IT] togglePageTranslation failed:', error);
  }
}

// ============ Action Button ============

chrome.action.onClicked.addListener(async (tab) => {
  // Default action when popup is disabled: open sidepanel
  if (tab.id) {
    await chrome.sidePanel.open({ tabId: tab.id });
  }
});

// ============ Message Router ============

type MessageHandler = (payload: any, sender: chrome.runtime.MessageSender) => Promise<unknown>;

const messageHandlers: Record<string, MessageHandler> = {
  // Translation
  'TRANSLATE_TEXT': handleTranslateText,
  'TRANSLATE_BATCH': payload => handleTranslateBatch(payload),
  'DETECT_LANGUAGE': handleDetectLanguage,
  'APPLY_PICKED_PAGE_SECTION': async (payload, sender) => {
    if (sender.tab?.id === undefined || sender.frameId !== 0 || !sender.documentId ||
        typeof payload?.selector !== 'string' || payload.selector.length > 1500) return;
    // Address the document that initiated the picker; a navigation must not start a new translation.
    await chrome.tabs.sendMessage(sender.tab.id, {
      type: 'TRANSLATE_PAGE', payload: { ...payload, scope: 'section' },
    }, { documentId: sender.documentId });
    await chrome.tabs.sendMessage(sender.tab.id, { type: 'REMOVE_FRAME_TRANSLATIONS' }).catch(() => {});
  },

  // History
  'RECORD_HISTORY': handleRecordHistory,

  // Preferences
  'GET_PREFERENCES': handleGetPreferences,
  'UPDATE_PREFERENCES': handleUpdatePreferences,

  // Glossary
  'GET_GLOSSARIES': handleGetGlossaries,
  'GET_GLOSSARY': handleGetGlossary,
  'CREATE_GLOSSARY': handleCreateGlossary,
  'UPDATE_GLOSSARY': handleUpdateGlossary,
  'ADD_GLOSSARY_ENTRY': handleAddGlossaryEntry,
  'DELETE_GLOSSARY_ENTRY': handleDeleteGlossaryEntry,

  // History
  'GET_HISTORY': handleGetHistory,
  'CLEAR_HISTORY': handleClearHistory,

  // Domains
  'ADD_EXCLUDED_DOMAIN': handleAddExcludedDomain,
  'REMOVE_EXCLUDED_DOMAIN': handleRemoveExcludedDomain,
  'ADD_INCLUDED_DOMAIN': handleAddIncludedDomain,
  'REMOVE_INCLUDED_DOMAIN': handleRemoveIncludedDomain,

  // Entitlements（付費牆已停用，僅保留額度統計供用量顯示）
  'GET_TIER': handleGetTier,
  'GET_DAILY_USAGE': handleGetDailyUsage,
  'GET_USER': handleGetUser,

  // Glossary auto-attach（content script 直接翻譯路徑使用）
  'GET_ACTIVE_GLOSSARY': handleGetActiveGlossary,

  // PDF
  'TRANSLATE_PDF_TEXT': handleTranslatePdfText,

  // Video
  'TRANSLATE_SUBTITLES': handleTranslateSubtitles,

  'START_IMAGE_SELECTION': async (payload: {
    tabId: number; language: OcrLanguage; mode: ImageMode; automatic?: boolean; fastManga?: boolean; specializedManga?: boolean;
    mangaQuality?: MangaOcrQuality; continuous?: boolean; webtoon?: boolean;
  }) => {
    await startImageSelection(payload.tabId, payload.language, payload.mode, undefined,
      payload.automatic === true, payload.fastManga === true, payload.specializedManga === true, payload.mangaQuality,
      payload.continuous === true, payload.webtoon === true);
    // Manga always uses jpn_vert internally — don't let it overwrite the generic image language.
    if (payload.mode === 'image') await chrome.storage.local.set({ imageOcrLanguage: payload.language });
  },
  'STOP_AUTO_IMAGE': (payload, sender) => stopImageSelection(payload.token, sender),
  'CAPTURE_IMAGE_REGION': async (payload, sender) => {
    const [prefs, offlineSettings] = await Promise.all([
      getPreferences(), chrome.storage.local.get([MANGA_OFFLINE_KEY, MANGA_CLOUD_REVIEW_KEY, 'imageTone', MANGA_CORRECTIONS_KEY]),
    ]);
    const preferOffline = offlineSettings[MANGA_OFFLINE_KEY] === true && prefs.targetLanguage === 'zh-TW';
    const cloudReview = preferOffline && offlineSettings[MANGA_CLOUD_REVIEW_KEY] === true;
    const tone: ImageTone = offlineSettings.imageTone === 'kdrama' ? 'kdrama' : 'off';
    // Manual bubble corrections remembered for this image (feature 2). Only
    // images with a stable source URL (automatic readers) can persist; manual
    // selections translate without persisting.
    const corrections = (offlineSettings[MANGA_CORRECTIONS_KEY] as MangaCorrectionStore | undefined);
    // 韓劇語氣只有 LLM 引擎（支援 system prompt）做得到：預設引擎是純機器翻譯時，
    // 改送第一個已設定好的 LLM 引擎；找不到就維持原引擎（語氣要求會被忽略）。
    const toneEngine = tone === 'kdrama' && !isLlmEngine(prefs.defaultEngine)
      ? await resolveLlmEngine(prefs) : undefined;
    let usedOffline = false;
    let usedCloud = false;
    const translate = async (
      blocks: ImageText[], mode: ImageMode, skipEngines?: EngineId[], engine: 'auto' | 'local' | 'cloud' = 'auto',
    ): Promise<string[]> => {
      if (!blocks.length) return [];
      const texts = blocks.map(block => block.text.replace(/\s*\n\s*/g, block.vertical ? '' : ' '));
      const sourceLang = blocks.every(block => block.vertical) ? 'ja' : 'auto';
      let translations: string[] | undefined;
      if (engine !== 'cloud' && preferOffline && mode !== 'image' && sourceLang === 'ja') {
        const local = await chrome.runtime.sendMessage({ type: 'LOCAL_MANGA_TRANSLATE', texts }).catch(() => undefined);
        if (Array.isArray(local?.translations) && local.translations.length === texts.length &&
            local.translations.every((text: unknown) => typeof text === 'string' && !!text.trim())) {
          const glossary = await loadActiveGlossary();
          translations = local.translations.map((text: string) => applyGlossaryReplacements(text, glossary ?? []));
          usedOffline = true;
        }
      }
      if (!translations && engine === 'local') return [];
      if (!translations) {
        usedCloud = true;
        const batch = await handleTranslateBatch({
          texts, sourceLang, targetLang: prefs.targetLanguage, skipEngines,
          // Spatial context (feature 1): reading order + coordinates + direction +
          // SFX marks, so the engine can use nearby lines without seeing the art.
          context: describeMangaLayout(blocks),
          ...(engine === 'auto' && toneEngine ? { engine: toneEngine } : {}),
        }, [
          resolveSystemPrompt(prefs),
          'Translate manga dialogue into natural, concise speech. Keep one output line per bubble, in order. The reference data lists each line in reading order with its page position (x%,y%), direction (豎/橫) and 音效 marks — use it for context (pronoun and speaker resolution); render 音效 lines as sound descriptions, not speaker dialogue. Do not invent extra dialogue or explanations.',
          tone === 'kdrama' ? KDRAMA_TONE_PROMPT : '',
        ].filter(Boolean).join('\n'));
        ({ translations } = batch);
        // 診斷（CONTRIBUTING.md §5 不吞例外）：記錄引擎實際回傳，釐清「整批空譯但沒丟例外」
        // 的真因（引擎未被打到、回傳空、或-cleanMangaTranslation 洗掉）。
        console.error('[IT] DIAG batch:', JSON.stringify({
          engine: batch.engine, sourceLang, n: batch.translations.length,
          nonEmpty: batch.translations.filter(t => t.trim()).length,
          textsSample: texts.slice(0, 3), outSample: batch.translations.slice(0, 3),
        }));
      }
      const results = blocks.map((block, i) => block.vertical
        ? cleanMangaTranslation(translations[i], block.text, prefs.targetLanguage)
        : translations[i]);
      const final = applyMangaCorrections(corrections, payload.imageKey, blocks, results).translations;
      console.error('[IT] DIAG final:', JSON.stringify({
        n: final.length, nonEmpty: final.filter(t => t.trim()).length,
        cleaned: results.filter(t => t.trim()).length, sample: final.slice(0, 2),
      }));
      return final;
    };

    if (payload.correction !== undefined) {
      const { text, vertical, mode } = payload.correction ?? {};
      if (sender.frameId !== 0 || sender.tab?.id === undefined ||
          typeof text !== 'string' || !text.trim() || text.length > 1000 ||
          typeof vertical !== 'boolean' || (mode !== 'manga-rtl' && mode !== 'manga-ltr')) {
        throw new Error('漫畫修正資料無效');
      }
      const block: ImageText = { text: text.trim(), vertical, x: 0, y: 0, width: 1, height: 1 };
      const reviewed = cloudReview ? await translate([block], mode, undefined, 'cloud').catch(() => []) : [];
      const translated = reviewed[0] || (await translate([block], mode))[0];
      if (!translated?.trim()) throw new Error('翻譯引擎未回傳譯文');
      // Persist the correction keyed to this image (feature 2) so a reload of
      // the same image re-applies it. No imageKey (manual selection) = no store.
      const imageKey = typeof payload.imageKey === 'string' ? payload.imageKey.trim() : '';
      if (imageKey) {
        const store: MangaCorrectionStore = { ...(corrections ?? {}) };
        // Re-insert so this image counts as most recently corrected when trimming.
        delete store[imageKey];
        store[imageKey] = {
          ...(store[imageKey] ?? {}),
          [correctionBlockKey(text.trim(), vertical)]: { text: text.trim(), vertical, translated },
        };
        await chrome.storage.local.set({ [MANGA_CORRECTIONS_KEY]: trimMangaCorrectionStore(store) });
      }
      return { translated };
    }

    // Overlap OCR with cloud requests. The local pack is already fast, and
    // running it during OCR just makes both engines compete for the CPU.
    const simpleEngine = (engine: EngineId) => engine === 'google' || engine === 'bing';
    const tabId = sender.tab?.id;
    const publishDraft = (blocks: ImageText[], translations: string[], wholeImage: boolean | undefined, reviewing = false) => {
      if (tabId === undefined || !payload.progressId || !translations.some(Boolean)) return;
      void chrome.tabs.sendMessage(tabId, {
        type: 'MANGA_FIRST_TRANSLATIONS', token: payload.token, id: payload.progressId,
        data: { blocks, translations, wholeImage, reviewing },
      }, { frameId: 0, documentId: sender.documentId }).catch(() => {});
    };
    // 不無聲吞例外（CONTRIBUTING.md §5）：自動漫畫流程走 firstPass，各次 translate 都包了
    // .catch(() => [])，整批失敗時真正原因（例如 429 限流、回聲）會被吞掉，狀態列
    // 只剩「未取得譯文」。此處記錄真實原因，於整批空譯時附到 translationError。
    let engineError: string | undefined;
    const swallow = (p: Promise<string[]>): Promise<string[]> => p.catch((error) => {
      const detail = error && typeof error === 'object' && 'message' in error
        ? String((error as { message?: unknown }).message) : String(error);
      engineError = detail;
      console.error('[IT] 圖片批次翻譯失敗：', detail);
      return [];
    });
    // 整批空譯時，把記錄到的真實原因附到回報，讓內容腳本狀態列能說明理由。
    const errorForEmpty = (translations: string[]): string | undefined =>
      translations.length > 0 && translations.every(t => !t.trim()) ? engineError : undefined;
    let firstPass: { blocks: ImageText[]; translations: Promise<string[]> } | undefined;
    const onFirstPass = !preferOffline && !payload.prefetch && typeof payload.progressId === 'string' &&
      tabId !== undefined && simpleEngine(prefs.defaultEngine)
      ? (blocks: ImageText[], mode: ImageMode, wholeImage: boolean) => {
        const translations = swallow(
          translate(blocks, mode, prefs.fallbackEngines.filter(engine => !simpleEngine(engine))),
        );
        firstPass = { blocks, translations };
        void translations.then(text => publishDraft(blocks, text, wholeImage));
      } : undefined;
    const { blocks, mode, wholeImage, ocrFallback } = await captureImage(payload, sender, onFirstPass);
    const engineLabel = () => preferOffline && mode !== 'image'
      ? usedOffline ? usedCloud ? '本機＋雲端' : '本機' : usedCloud ? '雲端備援' : undefined
      : undefined;
    try {
      if (cloudReview && mode !== 'image' && blocks.length) {
        const reviewed = swallow(translate(blocks, mode, undefined, 'cloud'));
        if (payload.prefetch) return { blocks, translations: await reviewed, wholeImage, ocrFallback };
        const draft = await swallow(translate(blocks, mode, undefined, 'local'));
        const hasDraft = draft.some(Boolean);
        if (hasDraft) publishDraft(blocks, draft, wholeImage, true);
        let deadline: ReturnType<typeof setTimeout> | undefined;
        const review = hasDraft ? await Promise.race([
          reviewed,
          new Promise<string[]>(resolve => { deadline = setTimeout(() => resolve([]), 4000); }),
        ]).finally(() => clearTimeout(deadline)) : await reviewed;
        const translations = blocks.map((_, index) => review[index] || draft[index] || '');
        const translationLocation = review.some(Boolean)
          ? review.every(Boolean) && review.length === blocks.length ? '雲端重翻' : '雲端＋本機初譯'
          : hasDraft ? '本機初譯' : undefined;
        return { blocks, translations, wholeImage, ocrFallback, translationLocation, translationError: errorForEmpty(translations) };
      }
      if (!firstPass || !blocks.length) {
        const translations = await translate(blocks, mode);
        return { blocks, translations, wholeImage, ocrFallback, translationLocation: engineLabel() };
      }

      // The first pass objects also occur in the final OCR result. Match the
      // entire block (including coordinates), since different bubbles can repeat a line.
      const sources = new Map(firstPass.blocks.map((block, index) => [JSON.stringify(block), index]));
      const sourceIndices = blocks.map(block => sources.get(JSON.stringify(block)));
      const added = blocks.filter((_, index) => sourceIndices[index] === undefined);
      const [early, late] = await Promise.all([firstPass.translations, swallow(translate(added, mode))]);
      let next = 0;
      const translations = sourceIndices.map(index => index === undefined ? late[next++] ?? '' : early[index] ?? '');
      const missing = blocks.filter((_, index) => !translations[index]);
      if (missing.length) {
        const retry = await swallow(translate(missing, mode));
        next = 0;
        translations.forEach((text, i) => { if (!text) translations[i] = retry[next++] ?? ''; });
      }
      return { blocks, translations, wholeImage, ocrFallback, translationLocation: engineLabel(), translationError: errorForEmpty(translations) };
    } catch (error) {
      // 不吞錯誤（CONTRIBUTING.md §5）：記錄真實原因並交給內容腳本，讓狀態列能說明
      // 整批失敗的真正理由（例如 429 限流），而不是只顯示「未取得譯文」。
      const detail = error && typeof error === 'object' && 'message' in error
        ? String((error as { message?: unknown }).message) : String(error);
      console.error('[IT] 圖片翻譯失敗：', detail);
      return { blocks, translations: [], translationFailed: true, translationError: detail, wholeImage, ocrFallback };
    }
  },

  // Misc
  'GET_API_KEY': handleGetApiKey,
  'SAVE_API_KEY': handleSaveApiKey,
  'TEST_ENGINE': handleTestEngine,
  'EXPORT_DATA': handleExportData,
  'IMPORT_DATA': handleImportData,
  'PING': async () => ({ pong: true }),
  'ASR_START': handleAsrStart,
  'ASR_STOP': handleAsrStop,
};

// ============ TinyASR（本機語音辨識）============
//
// 控制訊息（start/stop）由背景確保 offscreen 運算文件存在後轉送；
// 音訊chunk與辨識事件不經過背景（見 onMessage 的 early return）。

async function handleAsrStart(payload: { sessionId?: unknown; lang?: unknown }): Promise<{ started: boolean }> {
  const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : '';
  const lang = typeof payload?.lang === 'string' ? payload.lang : '';
  if (!sessionId || !lang) throw new Error('ASR 啟動參數無效');
  await ensureOcrDocument();
  await chrome.runtime.sendMessage({ type: 'ASR_CONTROL', payload: { action: 'start', sessionId, lang } });
  return { started: true };
}

async function handleAsrStop(payload: { sessionId?: unknown }): Promise<{ stopped: boolean }> {
  const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : '';
  if (!sessionId) throw new Error('ASR 停止參數無效');
  // 文件可能已被 OCR 的錯誤路徑關閉：停不掉也當成功，內容腳本會自行收尾。
  await chrome.runtime.sendMessage({ type: 'ASR_CONTROL', payload: { action: 'stop', sessionId } })
    .catch(() => undefined);
  return { stopped: true };
}

// ============ Sender Validation ============

/**
 * Handlers that mutate sensitive state (preferences, API keys, imported data,
 * auth). Only our own extension pages (sidepanel / options) may call them —
 * never content scripts, which run adjacent to untrusted web pages.
 */
const PRIVILEGED_MESSAGE_TYPES = new Set([
  'UPDATE_PREFERENCES',
  'SAVE_API_KEY',
  'TEST_ENGINE',
  'GET_API_KEY',
  'IMPORT_DATA',
  'EXPORT_DATA',
  'CLEAR_HISTORY',
  'START_IMAGE_SELECTION',
]);

function isPrivilegedSender(sender: chrome.runtime.MessageSender): boolean {
  // Extension pages have a chrome-extension:// URL and no content-script tab.
  return typeof sender.url === 'string' && sender.url.startsWith('chrome-extension://');
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'PAGE_TRANSLATION_PROGRESS') return false;
  // TinyASR：音訊chunk由內容腳本直送 offscreen 文件；事件／進度由 offscreen
  // 廣播回內容腳本。背景一律不回話——回話會讓不用 callback 的 send 端收到
  // 「message port closed」的 lastError。
  if (message.type === 'ASR_AUDIO_CHUNK' || message.type === 'ASR_EVENTS' ||
      message.type === 'ASR_PROGRESS' || message.type === 'ASR_ERROR') return false;
  const handler = messageHandlers[message.type] as MessageHandler | undefined;

  // Security: reject privileged operations originating from content scripts
  if (handler && PRIVILEGED_MESSAGE_TYPES.has(message.type) && !isPrivilegedSender(sender)) {
    console.warn('[IT] Blocked privileged message from content script:', message.type);
    sendResponse({ ok: false, error: { code: 'FORBIDDEN', message: 'This operation is restricted to extension pages' } });
    return false;
  }

  if (!handler) {
    sendResponse({ error: `Unknown message type: ${message.type}` });
    return false;
  }

  // Async handler pattern
  (async () => {
    try {
      const result = await handler(message.payload, sender);
      sendResponse({ ok: true, data: result });
    } catch (error) {
      const detail = error && typeof error === 'object' && 'message' in error
        ? String((error as { message?: unknown }).message)
        : String(error);
      const code = (error as { code?: string } | null)?.code ?? 'UNKNOWN_ERROR';
      console.error(`[IT] Handler ${message.type} error [${code}]: ${detail}`);
      sendResponse({
        ok: false,
        error: { message: detail, code },
      });
    }
  })();

  return true; // Keep channel open for async response
});

// ============ Translation Handlers ============

async function handleTranslateText(
  payload: {
    text: string;
    sourceLang?: LanguageCode;
    targetLang: LanguageCode;
    engine: EngineId;
    engineConfig?: Record<string, unknown>;
    glossaryId?: string | null;
    context?: string;
    recordUsage?: boolean;
  }
): Promise<TranslationResponse> {
  const prefs = await getPreferences();

  // Auto-attach the active glossary (terminology consistency)
  const glossary = await loadActiveGlossary(payload.glossaryId);

  const request: TranslationRequest = {
    text: payload.text,
    sourceLang: payload.sourceLang ?? prefs.sourceLanguage,
    targetLang: payload.targetLang ?? prefs.targetLanguage,
    engine: payload.engine,
    // Security: never trust engineConfig from content scripts — API keys are
    // loaded from encrypted storage inside engine.initialize().
    engineConfig: undefined,
    glossary,
    context: payload.context,
  };

  try {
    const response = await translateWithFallback({ ...request, priority: 0 }, prefs.fallbackEngines);

    // Record usage
    const chars = Array.isArray(payload.text) ? payload.text.join('').length : payload.text.length;
    await incrementEngineUsage(response.engine, chars);
    await recordCharacterUsage(chars);

    return response;
  } catch (error) {
    await incrementEngineError(payload.engine);
    throw error;
  }
}

// ============ LLM Engine Resolution (韓劇語氣) ============

/** Engines that honour system prompts — the only ones that can apply a tone. */
const LLM_PROTOCOLS: readonly string[] = ['gemini', 'custom', 'nvidia'];

function isLlmEngine(id: EngineId | undefined): boolean {
  return !!id && (LLM_PROTOCOLS.includes(id) || id.startsWith('user-'));
}

/** First configured, visible LLM engine. Builtin engines only count when their
 * API key is present; user profiles (Ollama / LM Studio) treat keys as optional. */
function resolveLlmEngine(prefs: UserPreferences): EngineId | undefined {
  const keyNeeded = (id: EngineId): boolean =>
    (ENGINE_CONFIGS as Record<string, { requiresApiKey?: boolean } | undefined>)[id]?.requiresApiKey === true;
  const usable = (id: EngineId): boolean => {
    if (!(prefs.hiddenEngines ?? []).includes(id)) {
      if (!keyNeeded(id) || (prefs.engineConfigs?.[id] as { apiKey?: string } | undefined)?.apiKey) return true;
    }
    return false;
  };
  for (const id of [prefs.defaultEngine, ...(prefs.fallbackEngines ?? [])]) {
    if (isLlmEngine(id) && usable(id)) return id;
  }
  for (const id of Object.keys(prefs.engineConfigs ?? {}) as EngineId[]) {
    if (isLlmEngine(id) && usable(id)) return id;
  }
  return undefined;
}

async function handleTranslateBatch(
  payload: {
    texts: string[];
    sourceLang?: LanguageCode;
    targetLang: LanguageCode;
    engine?: EngineId;
    engineConfig?: Record<string, unknown>;
    glossaryId?: string | null;
    /** Engines the page already proved unusable for this request (e.g. its own fetch was blocked). */
    skipEngines?: EngineId[];
    priority?: number;
    keepTerms?: string[];
    context?: string;
  },
  mangaPrompt?: string,
): Promise<{ translations: string[]; engine: EngineId }> {
  const prefs = await getPreferences();
  // Callers that have no engine picker of their own (EPUB) omit it and get
  // the user's default engine instead of an undefined lookup.
  const engine = payload.engine ?? prefs.defaultEngine;

  // Auto-attach the active glossary (terminology consistency)
  const saved = await loadActiveGlossary(payload.glossaryId);
  const keep = Array.isArray(payload.keepTerms) ? payload.keepTerms.slice(0, 32)
    .filter(term => typeof term === 'string' && /^[A-Za-z0-9]{2,32}(?: [A-Za-z]{2,21}){0,2}$/.test(term)
      && payload.texts.some(text => text.includes(term)))
    .map(source => ({ source, target: source, caseSensitive: true, matchWholeWord: true })) : [];
  const glossary = keep.length ? [...(saved ?? []), ...keep] : saved;

  const sourceLang = payload.sourceLang ?? prefs.sourceLanguage;
  const request: TranslationRequest = {
    text: payload.texts,
    priority: payload.priority === 3 || payload.priority === 2 ? payload.priority : 1,
    sourceLang,
    targetLang: payload.targetLang ?? prefs.targetLanguage,
    engine,
    // User-owned engine config from prefs (endpoint override etc.) — never
    // from page data.
    engineConfig: prefs.engineConfigs[engine],
    glossary,
    context: typeof payload.context === 'string' ? payload.context.slice(0, 900) : undefined,
    systemPrompt: mangaPrompt,
    batchByPage: Boolean(mangaPrompt),
    // 漫畫／Webtoon（非英語源，含 auto 偵測）提示 NVIDIA 強制改用通用 LLM 模型：
    // 僅對 en↔X-only 的模型生效（目前清單無此類模型，等於照使用者選擇）。其他引擎忽略此欄位。
    ...(mangaPrompt && sourceLang !== 'en' ? { modelOverride: NVIDIA_ANY_TO_ANY_MODEL } : {}),
  };

  // The same line can mean something different in a different bubble or page.
  const cacheKey = mangaPrompt ? JSON.stringify([
    request, prefs.fallbackEngines, prefs.hiddenEngines, prefs.engineConfigs, prefs.customEngines, payload.skipEngines,
  ]) : undefined;
  if (cacheKey) {
    const hit = mangaTranslations.get(cacheKey);
    if (hit) return hit;
  }
  const response = await translateWithFallback(request, prefs.fallbackEngines, payload.skipEngines ?? []);
  const chars = payload.texts.join('').length;
  await incrementEngineUsage(response.engine, chars);
  await recordCharacterUsage(chars);
  const result = {
    translations: response.translations.map(({ translated }) =>
      glossary?.length ? applyGlossaryReplacements(translated, glossary) : translated),
    engine: response.engine,
  };
  if (cacheKey && result.translations.length === payload.texts.length &&
      result.translations.length > 0 && result.translations.every(text => text.trim())) {
    if (mangaTranslations.size >= 24) mangaTranslations.delete(mangaTranslations.keys().next().value!);
    mangaTranslations.set(cacheKey, result);
  }
  return result;
}

const mangaTranslations = new Map<string, { translations: string[]; engine: EngineId }>();

async function handleDetectLanguage(
  payload: { text: string; engine?: EngineId }
): Promise<{ language: LanguageCode }> {
  const { getEngine } = await import('../shared/engines');
  const prefs = await getPreferences();
  const profile = prefs.customEngines?.find(p => p.id === payload.engine);
  const engine = getEngine(profile?.protocol ?? payload.engine ?? 'google');
  const language = await engine.detectLanguage(payload.text);
  return { language };
}

async function handleTranslatePdfText(
  payload: {
    texts: string[];         // segments from PDF page
    targetLang: LanguageCode;
    sourceLang?: LanguageCode;
    engine?: EngineId;
    glossaryId?: string;
    context?: string;
  }
): Promise<{ translations: string[] }> {
  const prefs = await getPreferences();
  const engine = payload.engine ?? prefs.defaultEngine;
  const glossary = await loadActiveGlossary(payload.glossaryId);

  const response = await translateWithFallback({
    text: payload.texts,
    sourceLang: payload.sourceLang ?? 'auto',
    targetLang: payload.targetLang,
    engine,
    engineConfig: prefs.engineConfigs[engine],
    systemPrompt: resolveSystemPrompt(prefs),
    glossary,
    context: typeof payload.context === 'string' ? payload.context.slice(0, 900) : undefined,
  }, prefs.fallbackEngines);

  return { translations: response.translations.map(t => t.translated) };
}

async function handleTranslateSubtitles(
  payload: {
    cues: Array<{ id: string; text: string }>;
    targetLang: LanguageCode;
    sourceLang?: LanguageCode;
    engine?: EngineId;
    videoDurationMin?: number;
    selectedEngineOnly?: boolean;
    prefetch?: boolean;
    context?: string;
  }
): Promise<{ translations: Array<{ id: string; translated: string }> }> {
  const prefs = await getPreferences();
  const engine = payload.engine ?? prefs.defaultEngine;
  const glossary = await loadActiveGlossary();

  // Subtitles benefit from context - translate in batches with surrounding context
  const response = await translateWithFallback({
    text: payload.cues.map(c => c.text),
    priority: payload.prefetch ? 2 : 0,
    sourceLang: payload.sourceLang ?? 'auto',
    targetLang: payload.targetLang,
    engine,
    engineConfig: prefs.engineConfigs[engine],
    systemPrompt: [resolveSystemPrompt(prefs), 'Video subtitles. Keep translations short and conversational.'].filter(Boolean).join('\n'),
    glossary,
    context: typeof payload.context === 'string' ? payload.context.slice(0, 900) : undefined,
  }, payload.selectedEngineOnly ? [] : prefs.fallbackEngines);

  return {
    translations: payload.cues.map((cue, i) => ({
      id: cue.id,
      translated: response.translations[i]?.translated ?? '',
    })),
  };
}

// ============ History Handler ============

async function handleRecordHistory(
  payload: {
    sourceText: string;
    translatedText: string;
    sourceLang: LanguageCode;
    targetLang: LanguageCode;
    engine: EngineId;
  },
  sender: chrome.runtime.MessageSender
): Promise<{ recorded: boolean }> {
  const user = await getUser();
  const tier = user ? await getCurrentTier() : 'free';

  // Free tier limits history
  const url = sender.tab?.url ?? sender.url ?? '';
  const domain = extractDomain(url);

  await addHistoryEntry({
    id: generateId('hist'),
    timestamp: Date.now(),
    sourceText: payload.sourceText.slice(0, 5000),
    translatedText: payload.translatedText.slice(0, 5000),
    sourceLang: payload.sourceLang,
    targetLang: payload.targetLang,
    engine: payload.engine,
    domain,
    url,
    wasPremium: tier !== 'free',
  });

  return { recorded: true };
}

// ============ Preference Handlers ============

async function handleGetPreferences(): Promise<unknown> {
  return getPreferences();
}

async function handleUpdatePreferences(payload: Record<string, unknown>): Promise<unknown> {
  return updatePreferences(payload as never);
}

async function handleGetGlossaries(): Promise<unknown> {
  const { getGlossaries } = await import('../shared/storage');
  return getGlossaries();
}

async function handleGetGlossary(payload: { id: string }): Promise<unknown> {
  const { getGlossary } = await import('../shared/storage');
  return getGlossary(payload.id);
}

async function handleCreateGlossary(payload: {
  name: string;
  sourceLang?: LanguageCode;
  targetLang?: LanguageCode;
  description?: string;
}): Promise<unknown> {
  const { addGlossary } = await import('../shared/storage');
  const { generateId } = await import('../shared/utils');

  const glossary = {
    id: generateId('gloss'),
    name: payload.name,
    description: payload.description,
    entries: [],
    sourceLang: payload.sourceLang ?? 'auto',
    targetLang: payload.targetLang ?? 'zh-CN',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  await addGlossary(glossary);
  return glossary;
}

async function handleUpdateGlossary(payload: { glossaryId: string; updates: Record<string, unknown> }): Promise<unknown> {
  const { updateGlossary } = await import('../shared/storage');
  return updateGlossary(payload.glossaryId, payload.updates as never);
}

async function handleAddGlossaryEntry(payload: {
  glossaryId?: string;
  source: string;
  target: string;
  index?: number;
}): Promise<unknown> {
  const { getGlossaries, updateGlossary } = await import('../shared/storage');
  const { generateId } = await import('../shared/utils');

  const glossaries = await getGlossaries();

  // Find target glossary or use/create default
  let glossary = payload.glossaryId
    ? glossaries.find(g => g.id === payload.glossaryId)
    : glossaries[0];

  if (!glossary) {
    glossary = {
      id: generateId('gloss'),
      name: '預設術語表',
      entries: [],
      sourceLang: 'auto',
      targetLang: 'zh-CN',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    glossaries.push(glossary);
  }

  if (payload.index !== undefined) {
    glossary.entries.splice(payload.index, 0, { source: payload.source, target: payload.target });
  } else {
    glossary.entries.push({ source: payload.source, target: payload.target });
  }
  glossary.updatedAt = Date.now();

  await updateGlossary(glossary.id, { entries: glossary.entries, updatedAt: glossary.updatedAt });
  return glossary;
}

async function handleDeleteGlossaryEntry(payload: { glossaryId?: string; source?: string; index?: number }): Promise<unknown> {
  const { getGlossaries, updateGlossary } = await import('../shared/storage');

  const glossaries = await getGlossaries();
  const glossary = payload.glossaryId
    ? glossaries.find(g => g.id === payload.glossaryId)
    : glossaries[0];

  if (!glossary) return null;

  if (payload.index !== undefined) {
    glossary.entries.splice(payload.index, 1);
  } else if (payload.source) {
    glossary.entries = glossary.entries.filter(e => e.source !== payload.source);
  }
  glossary.updatedAt = Date.now();

  await updateGlossary(glossary.id, { entries: glossary.entries, updatedAt: glossary.updatedAt });
  return glossary;
}

// ============ History Handlers ============

async function handleGetHistory(payload: { limit?: number }): Promise<unknown> {
  const { getHistory } = await import('../shared/storage');
  return getHistory(payload.limit ?? 50);
}

async function handleClearHistory(): Promise<void> {
  const { clearHistory } = await import('../shared/storage');
  await clearHistory();
}

// ============ Domain Handlers ============

async function handleAddExcludedDomain(payload: { domain: string }): Promise<void> {
  const { addExcludedDomain } = await import('../shared/storage');
  await addExcludedDomain(payload.domain);
  const { updatePreferences } = await import('../shared/storage');
  const prefs = await (await import('../shared/storage')).getPreferences();
  if (!prefs.excludedDomains.includes(payload.domain)) {
    await updatePreferences({ excludedDomains: [...prefs.excludedDomains, payload.domain] });
  }
}

async function handleRemoveExcludedDomain(payload: { domain: string }): Promise<void> {
  const { removeExcludedDomain } = await import('../shared/storage');
  await removeExcludedDomain(payload.domain);
}

async function handleAddIncludedDomain(payload: { domain: string }): Promise<void> {
  const { getPreferences, updatePreferences } = await import('../shared/storage');
  const prefs = await getPreferences();
  if (!prefs.includedDomains.includes(payload.domain)) {
    await updatePreferences({ includedDomains: [...prefs.includedDomains, payload.domain] });
  }
}

async function handleRemoveIncludedDomain(payload: { domain: string }): Promise<void> {
  const { getPreferences, updatePreferences } = await import('../shared/storage');
  const prefs = await getPreferences();
  await updatePreferences({
    includedDomains: prefs.includedDomains.filter(d => d !== payload.domain),
  });
}

// ============ Entitlements Handlers ============

async function handleGetTier(): Promise<{ tier: string; usage?: unknown }> {
  const tier = await getCurrentTier();
  const user = await getUser();
  return {
    tier,
    usage: user ? {
      subscription: user.subscription,
      email: user.email,
      name: user.name,
    } : null,
  };
}

async function handleGetDailyUsage(): Promise<unknown> {
  const { getTodayUsage, getLimits } = await import('../shared/subscription');
  const [usage, limits] = await Promise.all([getTodayUsage(), getLimits()]);
  return { usage, limits };
}

async function handleGetUser(): Promise<unknown> {
  const user = await getUser();
  if (!user) return null;
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    avatar: user.avatar,
    subscription: user.subscription,
  };
}

async function handleGetActiveGlossary(): Promise<unknown> {
  const glossary = await loadActiveGlossary();
  return { entries: glossary ?? [] };
}

// ============ API Key Handlers ============

async function handleGetApiKey(payload: { engine: EngineId }): Promise<{ hasKey: boolean }> {
  const { getApiKey } = await import('../shared/storage');
  const key = await getApiKey(payload.engine);
  return { hasKey: !!key };
}

async function handleSaveApiKey(payload: { engine: EngineId; apiKey?: string }): Promise<void> {
  const { setApiKey, removeApiKey } = await import('../shared/storage');
  if (payload.apiKey) {
    await setApiKey(payload.engine, payload.apiKey);
  } else {
    await removeApiKey(payload.engine);
  }
}

/**
 * Round-trips one short sentence through exactly one saved engine (no
 * fallbacks), so the options page can show the real failure — a wrong
 * endpoint, a bad key or a CORS block — instead of a generic error.
 */
async function handleTestEngine(payload: { engine: EngineId }): Promise<{ preview: string }> {
  const response = await translateWithFallback(
    {
      text: 'Hello, this is a connection test.',
      sourceLang: 'en',
      targetLang: 'zh-TW',
      engine: payload.engine,
    },
    []
  );
  return { preview: response.translations[0]?.translated ?? '' };
}

// ============ Data Export/Import ============

async function handleExportData(): Promise<string> {
  const { exportStorage } = await import('../shared/storage');
  return exportStorage();
}

async function handleImportData(payload: { json: string }): Promise<void> {
  const { importStorage } = await import('../shared/storage');
  await importStorage(payload.json);
}

// ============ Side Panel Behavior ============

chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: false }).catch(() => {});

// ============ Tab Update Listener (auto-translate domains) ============

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete' || !tab.url) return;

  const prefs = await getPreferences();
  const { isDomainIncluded, isDomainExcluded } = await import('../shared/utils');

  if (isDomainExcluded(tab.url, prefs.excludedDomains)) return;
  if (!isDomainIncluded(tab.url, prefs.includedDomains)) return;

  // Auto-translate included domains
  if (prefs.includedDomains.length > 0) {
    try {
      const site = await readSiteSettings(tab.url).catch(() => undefined);
      await chrome.tabs.sendMessage(tabId, { type: 'TRANSLATE_PAGE', payload: pagePayload(prefs, site) });
    } catch {
      // Content script not ready yet
    }
  }
});

// ============ Error Boundary ============

self.addEventListener('error', (event) => {
  console.error('[IT] Service worker error:', event.error);
});

self.addEventListener('unhandledrejection', (event) => {
  console.error('[IT] Unhandled rejection:', event.reason);
});
