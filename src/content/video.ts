/**
 * Video Subtitle Translation Content Script
 * Supports: YouTube, Netflix, Bilibili, Vimeo
 * Injects bilingual subtitle overlay, translation caching, subtitle download
 */

import type { LanguageCode, EngineId, SubtitleCue, UserPreferences } from '../shared/types';
import { sendMessage, downloadText, readBooleanPreference, onBooleanPreferenceChange } from '../shared/utils';
import { availableEngines } from '../shared/engine-settings';
import { nearbyTranslationContext, readAIContextPreference } from '../shared/page-settings';

// ============ Platform Detection ============

type Platform = 'youtube' | 'netflix' | 'bilibili' | 'vimeo' | 'unknown';

function detectPlatform(): Platform {
  const host = window.location.hostname;
  if (host.includes('youtube.com')) return 'youtube';
  if (host.includes('netflix.com')) return 'netflix';
  if (host.includes('bilibili.com')) return 'bilibili';
  if (host.includes('vimeo.com')) return 'vimeo';
  return 'unknown';
}

// ============ State ============

interface SubtitleState {
  platform: Platform;
  targetLang: LanguageCode;
  engine: EngineId;
  enabled: boolean;           // 使用者在面板開/關翻譯
  translationEnabled: boolean; // 總開關（同 enableVideoSubtitles）
  fontSize: number;           // 字體大小倍率 (0.8 ~ 2.0)
  // 新增：字體顏色/背景/位置
  originalColor: string;
  originalBg: string;
  translatedColor: string;
  translatedBg: string;
  overlayBottom: number; // %
  overlayLeft: number;   // %
  cues: SubtitleCue[];
  currentText: string | null;
  currentTranslation: string | null;
  overlay: HTMLElement | null;
  video: HTMLVideoElement | null;
  cache: Map<string, string>;
  /** Cue texts awaiting translation, in playback order (no cue is dropped). */
  queue: string[];
  translating: boolean;
  lastCueTime: number;
}

let subtitleState: SubtitleState | null = null;
// Feature flag (options → 功能開關 → 影片雙語字幕). Off until the stored
// value is read; readBooleanPreference() falls back to true on error.
let videoFeatureEnabled = false;
let videoInitializing = false;

// ============ 儲存鍵值 ============
const STORAGE_KEY = 'it_video_sub_prefs';
interface VideoSubPrefs {
  targetLang: LanguageCode;
  engine: EngineId;
  enabled: boolean;
  translationEnabled: boolean;
  fontSize: number;
  hideNative: boolean;
  // 新增：字體顏色/背景/位置
  originalColor: string;
  originalBg: string;
  translatedColor: string;
  translatedBg: string;
  overlayBottom: number;
  overlayLeft: number;
}

function loadPrefs(): VideoSubPrefs {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return JSON.parse(raw) as VideoSubPrefs;
  } catch {}
  return {
    targetLang: 'zh-TW',
    engine: 'google',
    enabled: true,
    translationEnabled: true,
    fontSize: 1.0,
    hideNative: false,
    // 新增：字體顏色/背景/位置
    originalColor: '#ffffff',
    originalBg: 'transparent',
    translatedColor: '#ffffff',
    translatedBg: '#4f46e5',
    overlayBottom: 12, // %
    overlayLeft: 50,   // %
  };
}

function savePrefs(prefs: Partial<VideoSubPrefs>): void {
  const current = loadPrefs();
  const next = { ...current, ...prefs };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
}

// ============ Styles ============

// ============ Platform Extractors ============

interface PlatformAdapter {
  getVideoElement(): HTMLVideoElement | null;
  getSubtitleContainer(): HTMLElement | null;
  captureCurrentSubtitle(): string | null;
  getVideoId(): string;
  getVideoTitle(): string;
}

const youtubeAdapter: PlatformAdapter = {
  getVideoElement: () => document.querySelector('video.html5-main-video'),
  getSubtitleContainer: () => document.querySelector('.html5-video-player'),
  captureCurrentSubtitle: () => {
    const captions = document.querySelector('.ytp-caption-segment');
    return captions?.textContent?.trim() ?? null;
  },
  getVideoId: () => new URLSearchParams(window.location.search).get('v') ?? window.location.pathname,
  getVideoTitle: () => document.querySelector('h1.ytd-watch-metadata yt-formatted-string')?.textContent?.trim() ?? document.title,
};

const netflixAdapter: PlatformAdapter = {
  getVideoElement: () => document.querySelector('video'),
  getSubtitleContainer: () => document.querySelector('.watch-video--player-view'),
  captureCurrentSubtitle: () => {
    const subs = document.querySelector('.player-timedtext-text-container');
    return subs?.textContent?.trim() ?? null;
  },
  getVideoId: () => window.location.pathname,
  getVideoTitle: () => document.querySelector('.ellipsize-text h4')?.textContent?.trim() ?? document.title,
};

const bilibiliAdapter: PlatformAdapter = {
  getVideoElement: () => document.querySelector('video'),
  getSubtitleContainer: () => document.querySelector('.bilibili-player-video-wrap'),
  captureCurrentSubtitle: () => {
    const subs = document.querySelector('.bpx-player-subtitle-text');
    return subs?.textContent?.trim() ?? null;
  },
  getVideoId: () => window.location.pathname,
  getVideoTitle: () => document.querySelector('h1.video-title')?.textContent?.trim() ?? document.title,
};

const vimeoAdapter: PlatformAdapter = {
  getVideoElement: () => document.querySelector('video'),
  getSubtitleContainer: () => document.querySelector('.vp-player-wrapper'),
  captureCurrentSubtitle: () => {
    const subs = document.querySelector('.vp-captions .vp-captions-line');
    return subs?.textContent?.trim() ?? null;
  },
  getVideoId: () => window.location.pathname,
  getVideoTitle: () => document.title,
};

function getAdapter(platform: Platform): PlatformAdapter | null {
  switch (platform) {
    case 'youtube': return youtubeAdapter;
    case 'netflix': return netflixAdapter;
    case 'bilibili': return bilibiliAdapter;
    case 'vimeo': return vimeoAdapter;
    default: return null;
  }
}

// ============ Core Subtitle Loop ============

async function pollSubtitles(): Promise<void> {
  // 總開關關閉 或 未初始化 → 完全不處理
  if (!videoFeatureEnabled || !subtitleState?.translationEnabled || !subtitleState.video) return;

  const adapter = getAdapter(subtitleState.platform);
  if (!adapter) return;

  const text = adapter.captureCurrentSubtitle();

  // Skip if unchanged or empty
  if (!text || text === subtitleState.currentText) return;

  subtitleState.currentText = text;
  recordCueBoundary(text);

  if (subtitleState.enabled) {
    const cached = findCachedTranslation(text);
    if (cached !== undefined) {
      // Already translated (re-watch / repeated line): show it immediately.
      fillCueTranslation(text, cached);
      updateOverlay(text, cached);
      return;
    }
    enqueueCueText(text);
    updateOverlay(text, null);
    void drainCueQueue();
  } else {
    updateOverlay(text, null);
  }
}

function findCachedTranslation(text: string): string | undefined {
  if (!subtitleState) return undefined;
  for (const [key, value] of subtitleState.cache) {
    const parsed: unknown = JSON.parse(key);
    if (Array.isArray(parsed) && parsed[2] === text) return value;
  }
  return undefined;
}

function enqueueCueText(text: string): void {
  if (!subtitleState) return;
  const { queue } = subtitleState;
  // Same line twice in a row (split cue, or the poller firing twice).
  if (queue.at(-1) === text) return;
  if (queue.length < 24) queue.push(text);
}

/**
 * Translates queued cues one at a time, in order.
 *
 * The old behaviour cancelled the in-flight request whenever a new cue
 * arrived, so fast dialogue silently lost every second line — the SRT export
 * was missing them too. Now every captured cue is translated; a result that
 * arrives after its cue has scrolled by is written into the cue record (for
 * the SRT) and never overwrites the current overlay.
 */
async function drainCueQueue(): Promise<void> {
  if (!subtitleState || subtitleState.translating) return;
  const run = subtitleState;
  run.translating = true;
  try {
    while (subtitleState === run && run.translationEnabled) {
      const text = run.queue.shift();
      if (!text) return;
      const translated = await translateCue(text);
      if (subtitleState !== run || translated === null) return;
      fillCueTranslation(text, translated);
      // Only refresh the overlay while this cue is still on screen.
      if (run.currentText === text) updateOverlay(text, translated);
    }
  } finally {
    run.translating = false;
    // A cue queued while we were away (e.g. the queue was full) still needs work.
    if (subtitleState === run && run.queue.length) void drainCueQueue();
  }
}

/**
 * Records real video timestamps for each subtitle cue so the exported SRT
 * reflects actual playback timing instead of a fixed-duration approximation.
 */
function recordCueBoundary(text: string): void {
  if (!subtitleState?.video) return;
  const now = subtitleState.video.currentTime;
  const cues = subtitleState.cues;

  // Seek backwards detected → drop cues after this point and start fresh
  const last = cues[cues.length - 1];
  if (last && last.startTime > now) {
    subtitleState.cues = cues.filter(c => c.startTime <= now);
  }

  const prev = subtitleState.cues[subtitleState.cues.length - 1];
  if (prev && prev.endTime === null) {
    prev.endTime = now;
  }

  subtitleState.cues.push({
    id: `cue-${subtitleState.cues.length}`,
    startTime: now,
    endTime: null,
    text,
    isTranslated: false,
  });
}

/**
 * Translates ONE cue. Returns the translation, or null on failure.
 * UI refresh is the caller's job (drainCueQueue decides whether this cue is
 * still on screen).
 */
async function translateCue(text: string): Promise<string | null> {
  const run = subtitleState;
  if (!videoFeatureEnabled || !run) return null;
  const cue = run.cues.at(-1);
  const before = run.cues.at(-2);
  const aiContext = await readAIContextPreference(location.href).catch(() => false);
  if (subtitleState !== run || !run.enabled) return null;
  const context = aiContext ? nearbyTranslationContext(document.title,
    cue && before && cue.startTime - before.startTime < 10 ? before.text : undefined) : undefined;
  const cacheKey = JSON.stringify([run.engine, run.targetLang, text, context]);

  const cached = run.cache.get(cacheKey);
  if (cached !== undefined) return cached;

  try {
    const response = await sendMessage<{ ok: boolean; data?: { translations: Array<{ id: string; translated: string }> }; error?: { message: string; code: string } }>({
      type: 'TRANSLATE_SUBTITLES',
      payload: {
        cues: [{ id: '0', text }],
        targetLang: run.targetLang,
        engine: run.engine,
        context,
      },
    });

    if (subtitleState !== run) return null;
    const translated = response.ok ? (response.data?.translations[0]?.translated ?? '') : '';
    if (!translated) {
      const message = response.error?.message || '翻譯服務沒有回應';
      console.error('[IT-Video] Translation failed:', message);
      // 仍然留在畫面上的句子才值得報錯；已讀過的就靜默寫入失敗即可。
      if (run.currentText === text) showTranslationError(message);
      return null;
    }

    run.cache.set(cacheKey, translated);
    return translated;
  } catch (error) {
    console.error('[IT-Video] Translation failed:', error);
    if (subtitleState === run && run.currentText === text) {
      showTranslationError((error as Error).message || '網路或背景服務錯誤');
    }
    return null;
  }
}

function showTranslationError(message: string): void {
  const translatedEl = subtitleState?.overlay?.querySelector('.it-sub-translated') as HTMLElement | null;
  if (!translatedEl) return;
  translatedEl.classList.remove('it-loading');
  translatedEl.classList.add('it-translation-error');
  translatedEl.style.color = '#fecaca';
  translatedEl.style.background = 'rgba(127, 29, 29, 0.9)';
  translatedEl.textContent = `✗ ${message}`;
}

function updateOverlay(original: string, translated: string | null): void {
  if (!subtitleState?.overlay) return;

  const originalEl = subtitleState.overlay.querySelector('.it-sub-original') as HTMLElement;
  const translatedEl = subtitleState.overlay.querySelector('.it-sub-translated') as HTMLElement;

  if (originalEl) originalEl.textContent = original;
  if (translatedEl) {
    translatedEl.classList.remove('it-translation-error');
    translatedEl.style.color = '';
    translatedEl.style.background = '';
    if (translated) {
      translatedEl.textContent = translated;
      translatedEl.classList.remove('it-loading');
    } else {
      translatedEl.textContent = '⋯';
      translatedEl.classList.add('it-loading');
    }
  }
}

function createOverlay(): HTMLElement | null {
  if (!subtitleState) return null;
  const adapter = getAdapter(subtitleState.platform);
  const container = adapter?.getSubtitleContainer();
  if (!container) return null;

  // Position: below native subtitles
  const overlay = document.createElement('div');
  overlay.className = 'it-subtitle-overlay';
  overlay.innerHTML = `
    <span class="it-sub-original"></span>
    <span class="it-sub-translated it-loading"></span>
  `;
  overlay.style.bottom = '12%';
  container.style.position = 'relative';
  container.appendChild(overlay);
  return overlay;
}

// ============ Settings Panel ============

/**
 * 建立影片雙語字幕設定面板
 * 功能：
 * 1. 總開關 - 開啟/關閉整個雙語字幕功能
 * 2. 顯示翻譯開關 - 只顯示原文字幕，不翻譯（適合語言學習）
 * 3. 目標語言 - 選擇翻譯目標語言
 * 4. 翻譯引擎 - 選擇翻譯服務（Google/DeepL/OpenAI/等）
 * 5. 字體大小 - 調整雙語字幕大小 (0.8x ~ 2.0x)
 * 6. 原文字幕顏色/背景 - 自訂原文顯示樣式
 * 7. 翻譯字幕顏色/背景 - 自訂翻譯顯示樣式
 * 8. 隱藏原字幕 - 隱藏影片平台原生字幕
 * 9. 字幕位置 - 拖曳字幕區域移動位置（滑鼠左鍵拖曳字幕即可）
 * 10. 下載雙語字幕 - 匯出 .srt 檔（含時間軸）
 * 11. 清除快取 - 清除翻譯快取重新翻譯
 */
function createSettingsPanel(): HTMLElement {
  const panel = document.createElement('div');
  panel.className = 'it-sub-settings';
  panel.style.display = 'none';
  panel.innerHTML = `
    <h4>🌐 影片雙語字幕設定</h4>
    <p class="it-sub-desc">支援平台：YouTube / Netflix / Bilibili / Vimeo</p>
    <p class="it-sub-desc">💡 提示：字幕區域可直接用滑鼠左鍵拖曳移動位置</p>
    
    <label>
      <span>總開關</span>
      <input type="checkbox" class="it-sub-master" checked title="關閉後面板隱藏，需到擴充功能選項頁重新開啟">
    </label>
    
    <label>
      <span>顯示翻譯</span>
      <input type="checkbox" class="it-sub-translation" checked title="關閉則只顯示原文字幕，適合語言學習">
    </label>
    
    <label>
      <span>目標語言</span>
      <select class="it-sub-lang">
        <option value="zh-TW">中文（繁體）</option>
        <option value="zh-CN">中文（简体）</option>
        <option value="en">English</option>
        <option value="ja">日本語</option>
        <option value="ko">한국어</option>
      </select>
    </label>
    
    <label>
      <span>翻譯引擎</span>
      <select class="it-sub-engine"></select>
    </label>
    
    <label>
      <span>字體大小</span>
      <input type="range" class="it-sub-font-size" min="0.8" max="2.0" step="0.1" value="1.0" title="調整雙語字幕大小">
      <span class="it-sub-font-size-value">1.0x</span>
    </label>
    
    <div class="it-sub-section-title">🎨 原文字幕樣式</div>
    <label>
      <span>文字顏色</span>
      <input type="color" class="it-sub-original-color" title="原文字幕文字顏色">
    </label>
    <label>
      <span>背景顏色</span>
      <input type="color" class="it-sub-original-bg" title="原文字幕背景顏色">
    </label>
    
    <div class="it-sub-section-title">🎨 翻譯字幕樣式</div>
    <label>
      <span>文字顏色</span>
      <input type="color" class="it-sub-translated-color" title="翻譯字幕文字顏色">
    </label>
    <label>
      <span>背景顏色</span>
      <input type="color" class="it-sub-translated-bg" title="翻譯字幕背景顏色">
    </label>
    
    <label>
      <span>隱藏原字幕</span>
      <input type="checkbox" class="it-sub-hide-native" title="隱藏影片平台原生字幕">
    </label>
    
    <div class="it-sub-actions">
      <button class="it-sub-download" title="下載含時間軸的雙語 SRT 字幕檔">⬇ 下載字幕</button>
      <button class="it-sub-clear-cache" title="清除翻譯快取，強制重新翻譯">清除快取</button>
    </div>
  `;

  document.body.appendChild(panel);

  const prefs = loadPrefs();

  // 總開關
  const masterToggle = panel.querySelector('.it-sub-master') as HTMLInputElement;
  masterToggle.checked = prefs.translationEnabled; // 用 translationEnabled 作為總開關初始值
  masterToggle.addEventListener('change', (e) => {
    const checked = (e.target as HTMLInputElement).checked;
    if (subtitleState) {
      subtitleState.translationEnabled = checked;
      subtitleState.enabled = checked; // 總開關關閉時同時關閉 enabled
      savePrefs({ translationEnabled: checked, enabled: checked });
      toggleTranslationUI(checked);
    }
  });

  // 翻譯開關（獨立於總開關）
  const translationToggle = panel.querySelector('.it-sub-translation') as HTMLInputElement;
  translationToggle.checked = prefs.enabled;
  translationToggle.addEventListener('change', (e) => {
    const checked = (e.target as HTMLInputElement).checked;
    if (subtitleState) {
      subtitleState.enabled = checked;
      savePrefs({ enabled: checked });
    }
  });

  // 目標語言
  const langSelect = panel.querySelector('.it-sub-lang') as HTMLSelectElement;
  langSelect.value = prefs.targetLang;
  langSelect.addEventListener('change', (e) => {
    if (subtitleState) {
      subtitleState.targetLang = (e.target as HTMLSelectElement).value as LanguageCode;
      subtitleState.cache.clear();
      savePrefs({ targetLang: subtitleState.targetLang });
    }
  });

  // 翻譯引擎
  const engineSelect = panel.querySelector('.it-sub-engine') as HTMLSelectElement;
  engineSelect.addEventListener('change', (e) => {
    if (subtitleState) {
      subtitleState.engine = (e.target as HTMLSelectElement).value as EngineId;
      subtitleState.cache.clear();
      savePrefs({ engine: subtitleState.engine });
    }
  });

  // 字體大小
  const fontSizeRange = panel.querySelector('.it-sub-font-size') as HTMLInputElement;
  const fontSizeValue = panel.querySelector('.it-sub-font-size-value') as HTMLElement;
  fontSizeRange.value = String(prefs.fontSize);
  fontSizeValue.textContent = `${prefs.fontSize}x`;
  fontSizeRange.addEventListener('input', (e) => {
    const val = parseFloat((e.target as HTMLInputElement).value);
    fontSizeValue.textContent = `${val}x`;
    if (subtitleState) {
      subtitleState.fontSize = val;
      applyFontSize(val);
    }
  });
  fontSizeRange.addEventListener('change', (e) => {
    const val = parseFloat((e.target as HTMLInputElement).value);
    savePrefs({ fontSize: val });
  });

  // 原文字幕顏色
  const originalColor = panel.querySelector('.it-sub-original-color') as HTMLInputElement;
  originalColor.value = prefs.originalColor;
  originalColor.addEventListener('input', (e) => {
    const val = (e.target as HTMLInputElement).value;
    if (subtitleState) {
      subtitleState.originalColor = val;
      applyStyles();
    }
  });
  originalColor.addEventListener('change', (e) => {
    savePrefs({ originalColor: (e.target as HTMLInputElement).value });
  });

  // 原文字幕背景
  const originalBg = panel.querySelector('.it-sub-original-bg') as HTMLInputElement;
  originalBg.value = prefs.originalBg === 'transparent' ? '#00000000' : prefs.originalBg;
  originalBg.addEventListener('input', (e) => {
    const val = (e.target as HTMLInputElement).value;
    if (subtitleState) {
      subtitleState.originalBg = val;
      applyStyles();
    }
  });
  originalBg.addEventListener('change', (e) => {
    savePrefs({ originalBg: (e.target as HTMLInputElement).value });
  });

  // 翻譯字幕顏色
  const translatedColor = panel.querySelector('.it-sub-translated-color') as HTMLInputElement;
  translatedColor.value = prefs.translatedColor;
  translatedColor.addEventListener('input', (e) => {
    const val = (e.target as HTMLInputElement).value;
    if (subtitleState) {
      subtitleState.translatedColor = val;
      applyStyles();
    }
  });
  translatedColor.addEventListener('change', (e) => {
    savePrefs({ translatedColor: (e.target as HTMLInputElement).value });
  });

  // 翻譯字幕背景
  const translatedBg = panel.querySelector('.it-sub-translated-bg') as HTMLInputElement;
  translatedBg.value = prefs.translatedBg;
  translatedBg.addEventListener('input', (e) => {
    const val = (e.target as HTMLInputElement).value;
    if (subtitleState) {
      subtitleState.translatedBg = val;
      applyStyles();
    }
  });
  translatedBg.addEventListener('change', (e) => {
    savePrefs({ translatedBg: (e.target as HTMLInputElement).value });
  });

  // 隱藏原字幕
  const hideNative = panel.querySelector('.it-sub-hide-native') as HTMLInputElement;
  hideNative.checked = prefs.hideNative;
  hideNative.addEventListener('change', (e) => {
    const checked = (e.target as HTMLInputElement).checked;
    document.body.classList.toggle('it-hide-native-sub', checked);
    savePrefs({ hideNative: checked });
  });

  panel.querySelector('.it-sub-download')?.addEventListener('click', downloadSubtitles);
  panel.querySelector('.it-sub-clear-cache')?.addEventListener('click', () => {
    subtitleState?.cache.clear();
  });

  return panel;
}

function createToggleButton(settingsPanel: HTMLElement): HTMLElement {
  const btn = document.createElement('button');
  btn.className = 'it-sub-toggle';
  btn.textContent = '🌐';
  btn.title = '雙語字幕設定（點擊展開/收合）';
  btn.addEventListener('click', () => {
    const visible = settingsPanel.style.display !== 'none';
    settingsPanel.style.display = visible ? 'none' : 'block';
  });
  document.body.appendChild(btn);
  return btn;
}

// ============ Subtitle Download (Pro feature) ============

/**
 * Fills the translation into the most recent open cue with matching text.
 */
function fillCueTranslation(text: string, translated: string): void {
  if (!subtitleState) return;
  for (let i = subtitleState.cues.length - 1; i >= 0; i--) {
    const cue = subtitleState.cues[i];
    if (cue.text === text && !cue.isTranslated) {
      cue.translatedText = translated;
      cue.isTranslated = true;
      return;
    }
  }
}

async function downloadSubtitles(): Promise<void> {
  if (!subtitleState) return;

  // Close the last open cue at the current playback position
  const last = subtitleState.cues[subtitleState.cues.length - 1];
  if (last && last.endTime === null && subtitleState.video) {
    last.endTime = subtitleState.video.currentTime;
  }

  const cues = subtitleState.cues.filter(c => c.endTime !== null);
  if (cues.length === 0) {
    alert('尚無字幕記錄。請先播放影片並啟用雙語字幕。');
    return;
  }

  let srt = '';
  let index = 1;
  for (const cue of cues) {
    srt += `${index++}\n`;
    srt += `${formatSrtTime(cue.startTime)} --> ${formatSrtTime(cue.endTime ?? cue.startTime)}\n`;
    srt += cue.translatedText ? `${cue.text}\n${cue.translatedText}\n\n` : `${cue.text}\n\n`;
  }

  const adapter = getAdapter(subtitleState.platform);
  const title = adapter?.getVideoTitle() ?? 'subtitles';
  downloadText(srt, `${sanitizeFileName(title)}-bilingual.srt`, 'text/plain');
}

function formatSrtTime(seconds: number): string {
  const h = Math.floor(seconds / 3600).toString().padStart(2, '0');
  const m = Math.floor((seconds % 3600) / 60).toString().padStart(2, '0');
  const s = Math.floor(seconds % 60).toString().padStart(2, '0');
  const ms = Math.floor((seconds % 1) * 1000).toString().padStart(3, '0');
  return `${h}:${m}:${s},${ms}`;
}

function sanitizeFileName(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, '_').slice(0, 80);
}

// ============ UI Helpers ============

function applyFontSize(scale: number): void {
  if (!subtitleState?.overlay) return;
  const originalEl = subtitleState.overlay.querySelector('.it-sub-original') as HTMLElement;
  const translatedEl = subtitleState.overlay.querySelector('.it-sub-translated') as HTMLElement;
  if (originalEl) originalEl.style.fontSize = `${1.1 * scale}em`;
  if (translatedEl) translatedEl.style.fontSize = `${1.0 * scale}em`;
}

function applyStyles(): void {
  if (!subtitleState?.overlay) return;
  const originalEl = subtitleState.overlay.querySelector('.it-sub-original') as HTMLElement;
  const translatedEl = subtitleState.overlay.querySelector('.it-sub-translated') as HTMLElement;
  if (originalEl) {
    originalEl.style.color = subtitleState.originalColor;
    originalEl.style.background = subtitleState.originalBg;
  }
  if (translatedEl) {
    translatedEl.style.color = subtitleState.translatedColor;
    translatedEl.style.background = subtitleState.translatedBg;
  }
}

function applyPosition(): void {
  if (!subtitleState?.overlay) return;
  subtitleState.overlay.style.bottom = `${subtitleState.overlayBottom}%`;
  subtitleState.overlay.style.left = `${subtitleState.overlayLeft}%`;
  subtitleState.overlay.style.transform = `translateX(-${subtitleState.overlayLeft}%)`;
}

function toggleTranslationUI(enabled: boolean): void {
  if (!subtitleState?.overlay) return;
  const translatedEl = subtitleState.overlay.querySelector('.it-sub-translated') as HTMLElement;
  const toggleBtn = document.querySelector('.it-sub-toggle') as HTMLElement;
  if (translatedEl) translatedEl.style.display = enabled ? 'inline-block' : 'none';
  if (toggleBtn) toggleBtn.classList.toggle('it-on', enabled);
}

/**
 * 讓字幕覆蓋層可拖曳移動位置
 * 拖曳結束後自動儲存位置到 localStorage
 */
function makeOverlayDraggable(): void {
  if (!subtitleState?.overlay) return;
  const overlay = subtitleState.overlay;
  let isDragging = false;
  let startX = 0, startY = 0;
  let startLeft = 0, startBottom = 0;

  const onMouseDown = (e: MouseEvent) => {
    if (e.button !== 0) return; // 只處理左鍵
    // 避免在輸入框/按鈕上觸發
    const target = e.target as HTMLElement;
    if (target.closest('input, select, button, .it-sub-settings')) return;

    isDragging = true;
    startX = e.clientX;
    startY = e.clientY;
    startLeft = subtitleState!.overlayLeft;
    startBottom = subtitleState!.overlayBottom;

    overlay.style.cursor = 'grabbing';
    overlay.style.userSelect = 'none';
    e.preventDefault();
  };

  const onMouseMove = (e: MouseEvent) => {
    if (!isDragging) return;
    const container = overlay.parentElement;
    if (!container) return;

    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    const rect = container.getBoundingClientRect();

    // 計算百分比位置 (left: 0~100%, bottom: 0~100%)
    const newLeft = Math.max(0, Math.min(100, startLeft - (dx / rect.width) * 100));
    const newBottom = Math.max(0, Math.min(100, startBottom + (dy / rect.height) * 100));

    subtitleState!.overlayLeft = newLeft;
    subtitleState!.overlayBottom = newBottom;
    applyPosition();
  };

  const onMouseUp = () => {
    if (!isDragging) return;
    isDragging = false;
    overlay.style.cursor = 'grab';
    overlay.style.userSelect = '';
    savePrefs({
      overlayLeft: subtitleState!.overlayLeft,
      overlayBottom: subtitleState!.overlayBottom,
    });
  };

  overlay.style.cursor = 'grab';
  overlay.addEventListener('mousedown', onMouseDown);
  document.addEventListener('mousemove', onMouseMove);
  document.addEventListener('mouseup', onMouseUp);

  // 清理函數（可在 disableVideoUi 時呼叫）
  (overlay as any)._dragCleanup = () => {
    overlay.removeEventListener('mousedown', onMouseDown);
    document.removeEventListener('mousemove', onMouseMove);
    document.removeEventListener('mouseup', onMouseUp);
  };
}

// ============ Initialization ============

/**
 * Applies the user's saved target language / engine to the subtitle panel.
 * The engine used to be hard-coded to OpenAI, so anyone without an OpenAI key
 * got a permanent "⋯" no matter which engines they had configured.
 */
async function hydrateVideoSettings(panel: HTMLElement): Promise<void> {
  try {
    const response = await sendMessage<{ ok: boolean; data?: Partial<UserPreferences> }>({
      type: 'GET_PREFERENCES',
    });
    if (!response.ok || !response.data || !subtitleState) return;
    const prefs = response.data;

    const langSelect = panel.querySelector('.it-sub-lang') as HTMLSelectElement | null;
    if (langSelect && prefs.targetLanguage
        && Array.from(langSelect.options).some(o => o.value === prefs.targetLanguage)) {
      langSelect.value = prefs.targetLanguage;
      subtitleState.targetLang = prefs.targetLanguage;
      savePrefs({ targetLang: prefs.targetLanguage });
    }

    const engineSelect = panel.querySelector('.it-sub-engine') as HTMLSelectElement | null;
    if (engineSelect) {
      engineSelect.replaceChildren();
      for (const engine of availableEngines(prefs)) {
        const option = document.createElement('option');
        option.value = engine.id;
        option.textContent = engine.displayName;
        engineSelect.appendChild(option);
      }
      if (prefs.defaultEngine
          && Array.from(engineSelect.options).some(o => o.value === prefs.defaultEngine)) {
        engineSelect.value = prefs.defaultEngine;
      } else if (engineSelect.options.length > 0) {
        engineSelect.selectedIndex = 0;
      }
      subtitleState.engine = engineSelect.value as EngineId;
      savePrefs({ engine: subtitleState.engine });
    }
  } catch {
    // Background asleep — keep the built-in defaults.
  }
}

async function initVideoPlatform(): Promise<void> {
  if (videoInitializing) return;
  videoInitializing = true;
  try {
    const platform = detectPlatform();
    if (platform === 'unknown') return;

    const adapter = getAdapter(platform);
    if (!adapter) return;

    videoFeatureEnabled = await readBooleanPreference('enableVideoSubtitles');
    if (!videoFeatureEnabled) return;

    // 載入使用者偏好
    const prefs = loadPrefs();

    subtitleState = {
      platform,
      targetLang: prefs.targetLang,
      engine: prefs.engine,
      enabled: prefs.enabled,
      translationEnabled: prefs.translationEnabled,
      fontSize: prefs.fontSize,
      originalColor: prefs.originalColor,
      originalBg: prefs.originalBg,
      translatedColor: prefs.translatedColor,
      translatedBg: prefs.translatedBg,
      overlayBottom: prefs.overlayBottom,
      overlayLeft: prefs.overlayLeft,
      cues: [],
      currentText: null,
      currentTranslation: null,
      overlay: null,
      video: null,
      cache: new Map(),
      queue: [],
      translating: false,
      lastCueTime: 0,
    };

    const settingsPanel = createSettingsPanel();
    createToggleButton(settingsPanel);
    void hydrateVideoSettings(settingsPanel);
    applyFontSize(prefs.fontSize);
    toggleTranslationUI(prefs.translationEnabled);
    // styles and position will be applied after overlay is created

    // Wait for video element
    const waitForVideo = setInterval(() => {
      if (!videoFeatureEnabled) return;
      const video = adapter.getVideoElement();
      if (video) {
        clearInterval(waitForVideo);
        subtitleState!.video = video;
        subtitleState!.overlay = createOverlay();
        applyFontSize(subtitleState!.fontSize);
        applyStyles();
        applyPosition();
        toggleTranslationUI(subtitleState!.translationEnabled);
        makeOverlayDraggable();

        // Poll for subtitles
        setInterval(pollSubtitles, 300);

        // Handle SPA navigation (YouTube)
        if (platform === 'youtube') {
          let lastUrl = window.location.href;
          setInterval(() => {
            if (!videoFeatureEnabled) return;
            if (window.location.href !== lastUrl) {
              lastUrl = window.location.href;
              subtitleState!.overlay?.remove();
              subtitleState!.currentText = null;
              subtitleState!.cues = [];
              subtitleState!.cache.clear();
              subtitleState!.queue.length = 0;
              subtitleState!.translating = false;
              setTimeout(() => {
                if (videoFeatureEnabled) {
                  subtitleState!.overlay = createOverlay();
                  applyFontSize(subtitleState!.fontSize);
                  applyStyles();
                  applyPosition();
                  toggleTranslationUI(subtitleState!.translationEnabled);
                  makeOverlayDraggable();
                }
              }, 1500);
            }
          }, 1000);
        }
      }
    }, 500);
  } finally {
    videoInitializing = false;
  }
}

function disableVideoUi(): void {
  if (subtitleState) {
    subtitleState.enabled = false;
    // 清理拖曳事件監聽器
    if (subtitleState.overlay && (subtitleState.overlay as any)._dragCleanup) {
      (subtitleState.overlay as any)._dragCleanup();
    }
    subtitleState.overlay?.remove();
    subtitleState.overlay = null;
    subtitleState.currentText = null;
    subtitleState.queue.length = 0;
    subtitleState.translating = false;
  }
  document.querySelector('.it-sub-settings')?.remove();
  document.querySelector('.it-sub-toggle')?.remove();
  document.body.classList.remove('it-hide-native-sub');
}

onBooleanPreferenceChange('enableVideoSubtitles', (enabled) => {
  videoFeatureEnabled = enabled;
  if (!enabled) {
    disableVideoUi();
    return;
  }
  if (!subtitleState) {
    void initVideoPlatform();
    return;
  }
  subtitleState.enabled = true;
  subtitleState.translationEnabled = true;
  if (!document.querySelector('.it-sub-toggle')) {
    const panel = createSettingsPanel();
    createToggleButton(panel);
    void hydrateVideoSettings(panel);
  }
  if (!subtitleState.overlay) {
    subtitleState.overlay = createOverlay();
    applyFontSize(subtitleState.fontSize);
    applyStyles();
    applyPosition();
    toggleTranslationUI(true);
    makeOverlayDraggable();
  }
});

// Start when DOM ready
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => { void initVideoPlatform(); });
} else {
  void initVideoPlatform();
}

// ============ Message Listener ============

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === 'IT_VIDEO_TOGGLE') {
    if (!videoFeatureEnabled) {
      sendResponse({ ok: false, error: { message: '影片雙語字幕已在設定中關閉' } });
      return false;
    }
    if (subtitleState) {
      subtitleState.enabled = !subtitleState.enabled;
      sendResponse({ ok: true, data: { enabled: subtitleState.enabled } });
    }
  }
  return false;
});
