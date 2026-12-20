/**
 * Video Subtitle Translation Content Script
 * Supports: YouTube, Netflix, Bilibili, Vimeo
 * Injects bilingual subtitle overlay, translation caching, subtitle download
 */

import type { LanguageCode, EngineId, SubtitleCue, UserPreferences } from '../shared/types';
import { sendMessage, downloadText } from '../shared/utils';
import { UI, VIDEO_FALLBACK } from '../shared/tokens';
import { availableEngines } from '../shared/engine-settings';
import { nearbyTranslationContext, readAIContextPreference } from '../shared/page-settings';
import { backgroundWithOpacity, buildBilingualSrt, captionAtOrAfter, captionBoundary, endsSentence, groupCaptions, joinFragments, sanitizeFileName, stripSoundTags, untranslatedCues } from '../shared/subtitle';
import { installXVideoControl } from './x-video';
import { installVideoShortcut } from './video-shortcut';
import { fetchYouTubeTimedCues, type YtCue } from './youtube-timedtext';

let removeXControl: (() => void) | undefined;
let videoTimers: number[] = [];
let autoAdaptTimer: number | undefined;
/** Latest preferences snapshot (chrome.storage), applied to the live overlay. */
let videoPreferences: Partial<UserPreferences> = {};

// ============ Chrome local translation ============

/** Same free on-device engine the X controller uses — no key, no quota. */
interface LocalTranslatorLike {
  translate(text: string): Promise<string>;
  destroy(): void;
}
const chromeAI = globalThis as typeof globalThis & {
  Translator?: {
    availability(options: { sourceLanguage: string; targetLanguage: string }): Promise<string>;
    create(options: { sourceLanguage: string; targetLanguage: string }): Promise<LocalTranslatorLike>;
  };
};

function chromeTargetOf(language: string): string {
  if (language === 'zh-TW') return 'zh-Hant';
  if (language === 'zh-CN') return 'zh-Hans';
  return language;
}

let localTranslator: { pair: string; translator: LocalTranslatorLike } | null = null;

async function getLocalTranslator(
  source: string,
  target: string,
): Promise<LocalTranslatorLike | null> {
  if (!chromeAI.Translator || !source || source === target) return null;
  const pair = `${source}>${target}`;
  if (localTranslator?.pair === pair) return localTranslator.translator;
  destroyLocalTranslator();
  try {
    const status = await chromeAI.Translator.availability({ sourceLanguage: source, targetLanguage: target });
    if (status === 'unavailable') return null;
    // 'downloadable' starts a download here; when this runs outside a click
    // Chrome may refuse, which surfaces as a thrown error → null → the caller
    // falls back to the cloud engine instead of dying.
    const translator = await chromeAI.Translator.create({ sourceLanguage: source, targetLanguage: target });
    localTranslator = { pair, translator };
    return translator;
  } catch {
    return null;
  }
}

function destroyLocalTranslator(): void {
  localTranslator?.translator.destroy();
  localTranslator = null;
}

// ============ KTV 歌詞效果 ============

/** playerResponse.microformat 的影片分類（timedtext 抓取時順帶快取）。 */
let ytVideoCategory = '';

/** YouTube marks music videos with genre="Music"; titles catch the rest. */
function isSongVideo(): boolean {
  if (ytVideoCategory && /music/i.test(ytVideoCategory)) return true;
  const genre = document.querySelector('meta[itemprop="genre"]')?.getAttribute('content') ?? '';
  if (/music/i.test(genre)) return true;
  const title = document.querySelector('h1.ytd-watch-metadata yt-formatted-string')
    ?.textContent?.trim() ?? document.title ?? '';
  return /lyrics|歌詞|音樂|歌曲|主題曲|插曲|\bmv\b|music video|official video|\bsong\b|feat\.|演唱|卡拉/i
    .test(title);
}

/** 設定頁的預設行為（不含圖示選單的手動覆寫）。 */
function karaokeWantedDefault(): boolean {
  if (videoPreferences.videoKaraokeEffect === false) return false;
  if (videoPreferences.videoKaraokeAutoDetect === false) return true;
  return isSongVideo();
}

/** 手動覆寫優先；沒有覆寫時跟隨設定頁。 */
function karaokeActiveForSession(): boolean {
  const manual = loadPrefs().karaoke;
  if (manual === true) return true;
  if (manual === false) return false;
  return karaokeWantedDefault();
}

/** 把目前的有效狀態套到覆蓋層（class 切換 + 立即重算填色）。 */
function applyKaraokeState(): void {
  const run = subtitleState;
  if (!run) return;
  run.karaokeActive = karaokeActiveForSession();
  run.overlay?.classList.toggle('it-karaoke', run.karaokeActive);
  if (run.overlay) updateKaraokeFill();
}

/** 依播放時間把目前已唱到的比例畫在歌詞上。 */
function updateKaraokeFill(): void {
  const run = subtitleState;
  if (!run?.karaokeActive || !run.video || !run.overlay) return;
  const fill = run.overlay.querySelector<HTMLElement>('.it-ktv-fill');
  if (!fill) return;
  // timedtext 模式下看「目前這行」的精確時間與字級標記；DOM 模式看最後一行。
  const index = run.timedCues ? run.timedIndex : run.cues.length - 1;
  const cue = index >= 0 ? run.cues[index] : undefined;
  if (!cue) { fill.style.clipPath = 'inset(0 100% 0 0)'; return; }
  const now = run.video.currentTime;

  // timedtext 的 ASR 軌帶每個字的 tOffsetMs → 真正的逐字填色。
  const timed = run.timedCues?.[index];
  if (run.timedCues && timed?.words.length) {
    const total = Math.max(1, cue.text.length);
    let fraction = 0;
    for (let i = 0; i < timed.words.length; i++) {
      const word = timed.words[i];
      if (now >= word.at) {
        fraction = word.upTo / total;
        continue;
      }
      const prev = i > 0 ? timed.words[i - 1] : undefined;
      if (prev) {
        const within = (now - prev.at) / Math.max(0.05, word.at - prev.at);
        fraction = (prev.upTo + Math.max(0, Math.min(1, within)) * (word.upTo - prev.upTo)) / total;
      }
      break;
    }
    fraction = Math.max(0, Math.min(1, fraction));
    fill.style.clipPath = `inset(0 ${((1 - fraction) * 100).toFixed(1)}% 0 0)`;
    return;
  }

  let end = cue.endTime;
  if (end === null) {
    // 這一行還沒唱完：用前幾行的平均長度估計，避免填色時間失準。
    let sum = 0;
    let count = 0;
    for (let i = run.cues.length - 2; i >= 0 && count < 5; i--) {
      const prior = run.cues[i];
      if (prior.endTime !== null && prior.endTime > prior.startTime) {
        sum += prior.endTime - prior.startTime;
        count += 1;
      }
    }
    end = cue.startTime + (count ? sum / count : Math.max(2, cue.text.length * 0.28));
  }
  const pct = Math.max(0, Math.min(1, (now - cue.startTime) / Math.max(0.4, end - cue.startTime)));
  fill.style.clipPath = `inset(0 ${(100 - pct * 100).toFixed(1)}% 0 0)`;
}

let karaokeRaf = 0;

/** 每帧更新填色（poll 的 300ms 太粗，歌詞需要平滑）。 */
function startKaraokeLoop(): void {
  cancelAnimationFrame(karaokeRaf);
  const tick = () => {
    if (videoFeatureEnabled) updateKaraokeFill();
    karaokeRaf = requestAnimationFrame(tick);
  };
  karaokeRaf = requestAnimationFrame(tick);
}

// ============ Platform Detection ============

type Platform = 'youtube' | 'netflix' | 'bilibili' | 'vimeo' | 'meeting' | 'web' | 'unknown';

function detectPlatform(): Platform {
  const host = window.location.hostname;
  if (host.includes('youtube.com')) return 'youtube';
  if (host.includes('netflix.com')) return 'netflix';
  if (host.includes('bilibili.com')) return 'bilibili';
  if (host.includes('vimeo.com')) return 'vimeo';
  if (host.includes('meet.google.com') || host.includes('teams.microsoft.com')
      || host.includes('zoom.us') || host.includes('zoom.com')) return 'meeting';
  // Any other page can still expose an HTML5 video with a text track.
  return document.querySelector('video') ? 'web' : 'unknown';
}

// ============ State ============

interface SubtitleState {
  platform: Platform;
  targetLang: LanguageCode;
  engine: EngineId;
  enabled: boolean;           // 使用者在面板開/關翻譯
  translationEnabled: boolean; // 總開關（同 enableVideoSubtitles）
  fontSize: number;           // 字體大小倍率 (0.8 ~ 2.0)
  // 顯示方式（跟隨設定頁）
  displayMode: 'bilingual' | 'translated';
  order: 'original-first' | 'translated-first';
  learningMode: boolean;
  filterSoundTags: boolean;
  youtubeSegment: boolean;
  youtubeSmartSegment: boolean;
  lastQueuedText: string;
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
  /** Cues awaiting translation, in playback order (matched by cue id, so a
   * line that repeats verbatim still gets its own record). */
  queue: Array<{ id: string; text: string; attempts?: number }>;
  translating: boolean;
  lastCueTime: number;
  /** Chrome Translator (the same free local engine the X controller uses). */
  useLocalTranslator: boolean;
  /** Language of the captions being captured; Chrome Translator needs one. */
  sourceLang: string;
  /** Consecutive fully-failed batches — used to show the error once, not on
   *  every line while an engine is down. */
  failureStreak: number;
  /** KTV 歌詞效果：本 session 是否生效（設定＋歌曲偵測＋手動覆寫） */
  karaokeActive: boolean;
  /** YouTube timedtext 整份字幕（含字級時間）；成功時 DOM 輪詢退位 */
  timedCues: YtCue[] | null;
  timedIndex: number;
  timedTimer: number | undefined;
}

let subtitleState: SubtitleState | null = null;
// Panel feedback line for the "retry untranslated" action, and the button that
// shows how many cues are still waiting. Both live outside SubtitleState
// because they are UI-only and rebuilt whenever the panel is recreated.
let retryFeedback: HTMLElement | null = null;
let retryButton: HTMLButtonElement | null = null;

function updateRetryButton(): void {
  if (!retryButton) return;
  const missing = subtitleState ? untranslatedCues(subtitleState.cues).length : 0;
  retryButton.textContent = missing ? `↻ 重試未翻譯（${missing}）` : '↻ 重試未翻譯';
  retryButton.disabled = missing === 0;
}
// Feature flag (options → 影片字幕 → 高階與故障處理). Off until the stored
// value is read; the initial load below falls back to true on error.
let videoFeatureEnabled = false;
let videoInitializing = false;

// ============ 儲存鍵值 ============
const STORAGE_KEY = 'it_video_sub_prefs';
interface VideoSubPrefs {
  targetLang: LanguageCode;
  engine: EngineId | 'local';
  enabled: boolean;
  translationEnabled: boolean;
  fontSize: number;
  hideNative: boolean;
  /** KTV 效果手動覆寫（圖示選單）：true/false 強制，null 跟隨設定 */
  karaoke?: boolean | null;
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
    karaoke: null,
    // 新增：字體顏色/背景/位置
    originalColor: VIDEO_FALLBACK.originalColor,
    originalBg: 'transparent',
    translatedColor: VIDEO_FALLBACK.translatedColor,
    translatedBg: VIDEO_FALLBACK.translatedBg,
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
  getSubtitleContainer: () => {
    // Shorts and search previews keep many players in the DOM; the first one
    // is often not the video being watched. Always scope to the player that
    // actually contains the active video.
    const player = subtitleState?.video?.closest('.html5-video-player');
    return (player as HTMLElement | null) ?? document.querySelector('.html5-video-player');
  },
  captureCurrentSubtitle: () => {
    const player = subtitleState?.video?.closest('.html5-video-player');
    const segments = player
      ? player.querySelectorAll('.ytp-caption-segment')
      : document.querySelectorAll('.ytp-caption-segment');
    // A caption line is split across several segments; the old first-match-only
    // capture dropped the rest of the line.
    const text = Array.from(segments)
      .map(segment => segment.textContent?.trim() ?? '')
      .filter(Boolean).join(' ').trim();
    return text || null;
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

/** Text from real <track> cues — the most reliable source on any site. */
function activeCueText(): string | null {
  const parts: string[] = [];
  for (const video of document.querySelectorAll('video')) {
    for (const track of Array.from(video.textTracks)) {
      if (track.mode !== 'showing' && track.mode !== 'hidden') continue;
      for (const cue of Array.from(track.activeCues ?? [])) {
        const vtt = cue as VTTCue;
        const text = vtt.getCueAsHTML?.().textContent ?? (vtt as unknown as { text?: string }).text ?? '';
        if (text?.trim()) parts.push(text.trim());
      }
    }
  }
  return parts.join('\n') || null;
}

// Meeting captions are rendered as DOM nodes rather than text tracks. These
// selectors cover the three platforms named in the settings page; when they
// change, the text-track path above still works for recorded meetings.
const MEETING_CAPTION_SELECTORS = [
  '[data-tid="closed-caption-text"]', // Microsoft Teams
  '.zmu-closed-caption-text',          // Zoom web
  '[jsname="tgaKEf"]',                 // Google Meet (best effort)
  '.a4cQT',
];

function meetingCaptionText(): string | null {
  for (const selector of MEETING_CAPTION_SELECTORS) {
    const text = Array.from(document.querySelectorAll(selector))
      .map(node => node.textContent?.trim() ?? '')
      .filter(Boolean).join(' ');
    if (text) return text;
  }
  return activeCueText();
}

function largestVideo(): HTMLVideoElement | null {
  return Array.from(document.querySelectorAll('video')).map(video => {
    const r = video.getBoundingClientRect();
    const area = Math.max(0, Math.min(innerWidth, r.right) - Math.max(0, r.left))
      * Math.max(0, Math.min(innerHeight, r.bottom) - Math.max(0, r.top));
    return { video, area };
  }).sort((a, b) => b.area - a.area)[0]?.video ?? null;
}

/** A disabled <track> never exposes activeCues; switch the first one on. */
function enableFirstCaptionTrack(): void {
  for (const video of document.querySelectorAll('video')) {
    const track = Array.from(video.textTracks)
      .find(item => ['captions', 'subtitles'].includes(item.kind));
    if (track && track.mode === 'disabled') {
      track.mode = 'hidden';
      return;
    }
  }
}

/** Any HTML5 video (auto-adapt / unsupported sites). */
const webAdapter: PlatformAdapter = {
  getVideoElement: () => largestVideo(),
  getSubtitleContainer: () => largestVideo()?.parentElement ?? null,
  captureCurrentSubtitle: () => {
    const text = activeCueText();
    if (text) return text;
    enableFirstCaptionTrack();
    return activeCueText();
  },
  getVideoId: () => window.location.pathname,
  getVideoTitle: () => document.title,
};

/** Google Meet / Microsoft Teams / Zoom web. */
const meetingAdapter: PlatformAdapter = {
  getVideoElement: () => largestVideo(),
  getSubtitleContainer: () => largestVideo()?.parentElement ?? null,
  captureCurrentSubtitle: () => {
    const text = meetingCaptionText();
    if (text) return text;
    enableFirstCaptionTrack();
    return meetingCaptionText();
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
    case 'meeting': return meetingAdapter;
    case 'web': return webAdapter;
    default: return null;
  }
}

// ============ Native caption suppression ============

/**
 * The platform's own captions sit under our overlay, so both sentences show at
 * once. They are hidden with `opacity: 0` rather than switched off: the DOM
 * text is exactly what we read on YouTube/Netflix/Bilibili/Vimeo, so turning
 * them off would leave us with nothing to translate.
 */
const NATIVE_CAPTION_SELECTORS: Record<Platform, string[]> = {
  youtube: ['.ytp-caption-window-container'],
  netflix: ['.player-timedtext'],
  bilibili: ['.bpx-player-subtitle-panel', '#bilibili-player .bpx-player-subtitle'],
  vimeo: ['.vp-captions', '.vp-captions-window'],
  meeting: ['[data-tid="closed-caption-renderer"]'],
  web: [],
  unknown: [],
};

let nativeCaptionStyle: HTMLStyleElement | null = null;
const hiddenRenderingTracks: TextTrack[] = [];

function hideNativeCaptions(platform: Platform): void {
  if (videoPreferences.videoHideNativeCaptions === false) return;
  const selectors = NATIVE_CAPTION_SELECTORS[platform] ?? [];
  if (selectors.length && !nativeCaptionStyle) {
    const style = document.createElement('style');
    style.id = 'it-hide-native-captions';
    style.textContent = selectors
      .map(selector => `${selector}{opacity:0 !important;}`)
      .join('\n');
    document.documentElement.appendChild(style);
    nativeCaptionStyle = style;
  }
  // A generic HTML5 track renders itself; switching it to `hidden` keeps
  // activeCues updating without painting anything.
  if (platform === 'web' || platform === 'meeting') {
    for (const video of document.querySelectorAll('video')) {
      for (const track of Array.from(video.textTracks)) {
        if (track.mode !== 'showing') continue;
        track.mode = 'hidden';
        hiddenRenderingTracks.push(track);
      }
    }
  }
}

function restoreNativeCaptions(): void {
  nativeCaptionStyle?.remove();
  nativeCaptionStyle = null;
  for (const track of hiddenRenderingTracks.splice(0)) {
    try { if (track.mode === 'hidden') track.mode = 'showing'; } catch { /* detached */ }
  }
}

// ============ Core Subtitle Loop ============

// YouTube auto-captions arrive as fragments ("this is" / "a test"). Merging
// them before translation keeps the sentence coherent; the overlay still shows
// the growing line immediately.
let youtubeBuffer = '';
let youtubeBufferSince = 0;
let youtubeLastRaw = '';

function segmentYouTubeCaption(raw: string, smart: boolean): { text: string; ready: boolean } {
  const now = performance.now();
  const previous = youtubeLastRaw;
  youtubeLastRaw = raw;
  if (!raw && youtubeBuffer) {
    const text = youtubeBuffer;
    youtubeBuffer = '';
    return { text, ready: true };
  }
  let fresh = raw;
  if (previous === raw) {
    if (youtubeBuffer && now - youtubeBufferSince >= (smart ? 4000 : 2500)) {
      const text = youtubeBuffer;
      youtubeBuffer = '';
      return { text, ready: true };
    }
    return { text: youtubeBuffer, ready: false };
  }
  if (previous && raw.startsWith(previous)) {
    fresh = raw.slice(previous.length).trim();
  } else if (previous) {
    // The second caption line replaced the first instead of appending to it.
    const seen = new Set(previous.split('\n').map(line => line.trim()).filter(Boolean));
    const kept = raw.split('\n').map(line => line.trim()).filter(line => line && !seen.has(line));
    fresh = kept.join(' ');
  }
  if (!fresh) return { text: youtubeBuffer || raw, ready: false };

  const starting = !youtubeBuffer;
  youtubeBuffer = youtubeBuffer ? joinFragments(youtubeBuffer, fresh) : fresh;
  if (starting) youtubeBufferSince = now;
  const words = youtubeBuffer.split(/\s+/).filter(Boolean).length;
  const wait = smart ? 4000 : 2500;
  if ((smart ? captionBoundary(youtubeBuffer) || words >= 20 || youtubeBuffer.length >= 110
             : endsSentence(youtubeBuffer)) || now - youtubeBufferSince > wait) {
    const text = youtubeBuffer;
    youtubeBuffer = '';
    return { text, ready: true };
  }
  return { text: youtubeBuffer, ready: false };
}

// ============ YouTube timedtext（整份字幕＋字級時間） ============

/** 抓得到整份字幕時，交由 timed tick 驅動顯示與預翻，DOM 輪詢退位。 */
async function tryStartTimedCues(): Promise<boolean> {
  const run = subtitleState;
  if (!run || run.platform !== 'youtube' || !run.video) return false;
  // 裸抓 baseUrl 常拿到空回應（缺 pot 令牌）；按下 CC 後播放器自己發出的
  // timedtext 請求帶完整簽名，會出現在 performance 記錄裡 → 重試等它。
  let fetched: Awaited<ReturnType<typeof fetchYouTubeTimedCues>> | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    enableYouTubeCaptions();
    fetched = await fetchYouTubeTimedCues(run.targetLang).catch(() => null);
    if (fetched || subtitleState !== run) break;
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  if (!fetched || subtitleState !== run) {
    console.info('[IT-Video] timedtext unavailable → DOM caption fallback');
    return false;
  }
  ytVideoCategory = fetched.category || ytVideoCategory;
  applyKaraokeState();
  const filterOn = videoPreferences.videoFilterSoundTags !== false;
  const filtered = fetched.cues
    .map(cue => {
      const text = filterOn ? stripSoundTags(cue.text) : cue.text;
      return text ? { ...cue, text } : null;
    })
    .filter((cue): cue is YtCue => cue !== null);
  const cues = run.youtubeSegment && run.youtubeSmartSegment && !run.karaokeActive
    ? groupCaptions(filtered) : filtered;
  if (!cues.length) return false;
  clearTimedMode();
  run.timedCues = cues;
  run.timedIndex = -1;
  run.sourceLang = fetched.lang.split('-')[0].toLowerCase();
  // SRT 匯出與重試按鈕沿用同一份 cue 記錄（真實時間，比 DOM 取樣準）。
  run.cues = cues.map((cue, index) => ({
    id: `yt-${index}-${Math.round(cue.start * 1000)}`,
    startTime: cue.start,
    endTime: cue.end,
    text: cue.text,
    isTranslated: false,
  }));
  run.timedTimer = window.setInterval(timedTick, 120);
  timedTick();
  void timedPrefetch();
  return true;
}

function clearTimedMode(): void {
  const run = subtitleState;
  if (!run) return;
  if (run.timedTimer !== undefined) clearInterval(run.timedTimer);
  run.timedTimer = undefined;
  run.timedCues = null;
  run.timedIndex = -1;
}

/** 播放位置 → 目前的 cue；有字幕才更新覆蓋層。 */
function timedTick(): void {
  const run = subtitleState;
  if (!run?.timedCues || !run.video) return;
  const now = run.video.currentTime;
  const cues = run.timedCues;
  const index = captionAtOrAfter(cues, now);
  if (!cues[index] || cues[index].start > now) return;
  if (index === run.timedIndex) return;
  run.timedIndex = index;
  const cue = cues[index];
  run.currentText = cue.text;
  // 原生字幕就是目標語言 → 原文即譯文，KTV 立即可用，不必等引擎。
  const sameLang = timedCueIsTargetLanguage(run);
  const cached = sameLang ? cue.text : findCachedTranslation(cue.text);
  if (cached !== undefined) {
    fillCueTranslation(run.cues[index].id, cached);
    updateOverlay(cue.text, cached);
  } else {
    updateOverlay(cue.text, null);
  }
  void timedPrefetch();
}

/** 字幕語言與目標語言相同（例：原生中文字幕、目標 zh-TW）→ 不用翻譯。 */
function timedCueIsTargetLanguage(run: SubtitleState): boolean {
  const source = (run.sourceLang ?? '').split('-')[0];
  const target = (run.targetLang ?? '').split('-')[0];
  return !!source && source === target;
}

const prefetching = new WeakSet<YtCue[]>();

/** 播放位置前 90 秒內還沒翻譯的句子，一次 10 句預先翻譯。 */
async function timedPrefetch(): Promise<void> {
  const run = subtitleState;
  if (!run?.timedCues || prefetching.has(run.timedCues)) return;
  const track = run.timedCues;
  prefetching.add(track);
  const attempted = new Set<number>();
  try {
    for (;;) {
      if (subtitleState !== run || run.timedCues !== track || !run.translationEnabled) return;
      const now = run.video?.currentTime ?? 0;
      const horizon = now + 90;
      const sameLang = timedCueIsTargetLanguage(run);
      const batch: Array<{ id: string; text: string; index: number }> = [];
      const first = captionAtOrAfter(track, now);
      if (first === track.length) return;
      const urgent = track[first].start <= now && !run.cues[first].isTranslated && !attempted.has(first);
      const limit = urgent ? 1 : CUE_BATCH_SIZE;
      for (let index = first; index < track.length && batch.length < limit; index++) {
        const cue = run.timedCues[index];
        if (cue.end <= now || attempted.has(index)) continue;
        if (cue.start > horizon) break;
        if (run.cues[index].isTranslated) continue;
        if (sameLang) {
          fillCueTranslation(run.cues[index].id, cue.text);
          if (run.timedIndex === index) updateOverlay(cue.text, cue.text);
          continue;
        }
        if (batch.some(item => item.text === cue.text)) continue;
        batch.push({ id: String(index), text: cue.text, index });
      }
      // 批次內已快取的直接先命中
      const results = new Array<string | null>(batch.length).fill(null);
      const pending = batch.filter((item, index) => {
        const cached = findCachedTranslation(item.text);
        if (cached === undefined) return true;
        results[index] = cached;
        fillCueTranslation(run.cues[item.index].id, cached);
        if (run.timedIndex === item.index) updateOverlay(item.text, cached);
        return false;
      });
      if (pending.length) {
        const fetched = await translateCueBatch(pending, !urgent);
        if (subtitleState !== run || run.timedCues !== track) return;
        pending.forEach((item, position) => {
          const translated = fetched.results[position];
          if (translated === null) return;
          results[batch.indexOf(item)] = translated;
          fillCueTranslation(run.cues[item.index].id, translated);
          if (run.timedIndex === item.index) updateOverlay(item.text, translated);
        });
        if (fetched.results.every(result => result === null)) return; // 引擎掛了，別硬敲
      }
      if (!batch.length) return;
      batch.forEach(item => attempted.add(item.index));
    }
  } finally {
    prefetching.delete(track);
  }
}

async function pollSubtitles(): Promise<void> {
  // 總開關關閉 或 未初始化 → 完全不處理；timedtext 模式下 DOM 輪詢退位
  if (!videoFeatureEnabled || !subtitleState?.translationEnabled || !subtitleState.video) return;
  if (subtitleState.timedCues) return;

  const adapter = getAdapter(subtitleState.platform);
  if (!adapter) return;

  let text = adapter.captureCurrentSubtitle() ?? '';
  if (videoPreferences.videoFilterSoundTags !== false) text = stripSoundTags(text);
  if (!text && !(subtitleState.platform === 'youtube' && subtitleState.youtubeSegment && youtubeBuffer)) return;

  if (subtitleState.platform === 'youtube') {
    if (subtitleState.youtubeSegment) {
      const segment = segmentYouTubeCaption(text, subtitleState.youtubeSmartSegment);
      if (!segment.ready) {
        if (segment.text && segment.text !== subtitleState.currentText) {
          subtitleState.currentText = segment.text;
          updateOverlay(segment.text, null);
        }
        return;
      }
      text = segment.text;
    } else {
      youtubeBuffer = '';
      youtubeLastRaw = '';
    }
  }

  // Skip an identical consecutive line, but not the final text of a merged
  // YouTube sentence (it was already shown while the buffer was incomplete).
  if (text === subtitleState.lastQueuedText) return;
  subtitleState.lastQueuedText = text;
  subtitleState.currentText = text;
  const cueId = recordCueBoundary(text);
  if (cueId === null) return;

  if (subtitleState.enabled) {
    // 原生字幕就是目標語言（例：中文字幕、目標 zh-TW）→ 原文即譯文。
    if (timedCueIsTargetLanguage(subtitleState)) {
      fillCueTranslation(cueId, text);
      updateOverlay(text, text);
      return;
    }
    const cached = findCachedTranslation(text);
    if (cached !== undefined) {
      // Already translated (re-watch / repeated line): show it immediately.
      fillCueTranslation(cueId, cached);
      updateOverlay(text, cached);
      return;
    }
    enqueueCue(cueId, text);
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

/**
 * Queue depth. When dialogue outruns the engine the overflow is NOT dropped
 * from the SRT — the cue record already exists, so the panel offers a retry
 * for everything the queue could not get to (see retryUntranslatedCues).
 */
const MAX_CUE_QUEUE = 48;

function enqueueCue(id: string, text: string, attempts = 0): void {
  if (!subtitleState) return;
  const { queue } = subtitleState;
  if (queue.some(queued => queued.id === id)) return;
  if (queue.length < MAX_CUE_QUEUE) queue.push({ id, text, attempts });
}

/**
 * Re-queues every cue without a usable translation (queue overflow, engine
 * failure, or a skip while translation was off). Keeps the recorded timing.
 */
function retryUntranslatedCues(): void {
  const run = subtitleState;
  if (!run || !run.enabled) return;
  const retry = untranslatedCues(run.cues);
  for (const cue of retry) enqueueCue(cue.id, cue.text);
  if (retryFeedback) {
    retryFeedback.textContent = retry.length ? `已排入 ${retry.length} 句重翻…` : '所有字幕都已翻譯';
  }
  updateRetryButton();
  if (retry.length) void drainCueQueue();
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
/** Cues translated per request. One-at-a-time was the reason YouTube subtitles
 *  always lagged a line behind: every line paid a full round-trip. */
const CUE_BATCH_SIZE = 10;

/** Failed lines are retried this many times before being left untranslated
 *  (the panel's 重試未翻譯 button can still pick them up later). */
const MAX_CUE_ATTEMPTS = 3;
/** Pause after a fully-failed batch so a rate-limited endpoint can breathe. */
const DRAIN_RETRY_DELAY_MS = 1500;

async function drainCueQueue(): Promise<void> {
  if (!subtitleState || subtitleState.translating) return;
  const run = subtitleState;
  run.translating = true;
  try {
    while (subtitleState === run && run.translationEnabled) {
      const current = run.queue.findIndex(item => item.text === run.currentText);
      const batch = current >= 0 ? run.queue.splice(current, 1) : run.queue.splice(0, CUE_BATCH_SIZE);
      if (!batch.length) return;
      const { results, error } = await translateCueBatch(batch, current < 0);
      if (subtitleState !== run) return;
      let requeued = 0;
      batch.forEach((item, index) => {
        const translated = results[index];
        if (translated !== null) {
          fillCueTranslation(item.id, translated);
          // Only refresh the overlay while this cue is still on screen.
          if (run.currentText === item.text) updateOverlay(item.text, translated);
          return;
        }
        const attempts = (item.attempts ?? 0) + 1;
        if (attempts <= MAX_CUE_ATTEMPTS) {
          run.queue.push({ id: item.id, text: item.text, attempts });
          requeued += 1;
        }
      });
      if (results.every(result => result === null)) {
        run.failureStreak += 1;
        // A red box on every line is noise; name the failure once per outage.
        const visible = batch.find(item => item.text === run.currentText);
        if (run.failureStreak === 1 && visible && error) showTranslationError(error);
        if (subtitleState === run && requeued) {
          await new Promise(resolve => setTimeout(resolve, DRAIN_RETRY_DELAY_MS));
          if (subtitleState !== run) return;
        }
      } else {
        run.failureStreak = 0;
      }
    }
  } finally {
    run.translating = false;
    // A cue queued while we were away (e.g. the queue was full) still needs work.
    if (subtitleState === run && run.queue.length) void drainCueQueue();
    else updateRetryButton();
  }
}

/**
 * Records real video timestamps for each subtitle cue so the exported SRT
 * reflects actual playback timing instead of a fixed-duration approximation.
 * Returns the cue id, or null when no cue could be recorded.
 */
function recordCueBoundary(text: string): string | null {
  if (!subtitleState?.video) return null;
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

  const id = `cue-${cues.length}-${Math.round(now * 1000)}`;
  subtitleState.cues.push({
    id,
    startTime: now,
    endTime: null,
    text,
    isTranslated: false,
  });
  return id;
}

/**
 * Translates a batch of queued cues. Prefers Chrome's local translator (the
 * engine that makes X fast), falls back to the background engine queue.
 * Returns one result per input — the translation, or null on failure for that
 * slot — plus the last error message for the caller to surface once.
 * UI refresh is the caller's job (drainCueQueue decides whether a cue is
 * still on screen).
 */
async function translateCueBatch(
  batch: Array<{ id: string; text: string }>,
  prefetch = false,
): Promise<{ results: Array<string | null>; error: string | null }> {
  const run = subtitleState;
  const results: Array<string | null> = new Array(batch.length).fill(null);
  if (!videoFeatureEnabled || !run || !run.enabled) return { results, error: null };
  const aiContext = await readAIContextPreference(location.href).catch(() => false);
  if (subtitleState !== run || !run.enabled) return { results, error: null };
  const context = aiContext ? nearbyTranslationContext(document.title) : undefined;

  // Cache hits resolve immediately; only the misses go over the wire.
  const cacheKeys = batch.map(item =>
    JSON.stringify([run.useLocalTranslator ? 'local' : run.engine, run.targetLang, item.text, context ?? null]));
  const pending: number[] = [];
  batch.forEach((_, index) => {
    const cached = run.cache.get(cacheKeys[index]);
    if (cached !== undefined) results[index] = cached;
    else pending.push(index);
  });
  if (!pending.length) return { results, error: null };

  // Chrome 的本機翻譯：免費、沒有額度、每一句都是離線即回。
  if (run.useLocalTranslator) {
    const translator = await getLocalTranslator(run.sourceLang || 'en', chromeTargetOf(run.targetLang));
    if (translator) {
      for (const index of pending) {
        try {
          const translated = await translator.translate(batch[index].text);
          if (translated) {
            results[index] = translated;
            run.cache.set(cacheKeys[index], translated);
          }
        } catch (error) {
          console.warn('[IT-Video] local translate failed:', error);
        }
      }
      return { results, error: null };
    }
    // 本機模型不可用 → 落回下面的雲端引擎，不要整批空手而歸。
  }

  try {
    const response = await sendMessage<{ ok: boolean; data?: { translations: Array<{ id: string; translated: string }> }; error?: { message: string; code: string } }>({
      type: 'TRANSLATE_SUBTITLES',
      payload: {
        cues: pending.map(index => ({ id: String(index), text: batch[index].text })),
        prefetch,
        targetLang: run.targetLang,
        engine: run.engine,
        context,
      },
    });

    if (subtitleState !== run) return { results, error: null };
    let message: string | null = null;
    if (response.ok && response.data?.translations) {
      for (const entry of response.data.translations) {
        const index = Number(entry.id);
        if (!Number.isInteger(index) || index < 0 || index >= batch.length) continue;
        if (!entry.translated) continue;
        results[index] = entry.translated;
        run.cache.set(cacheKeys[index], entry.translated);
      }
    } else {
      message = response.error?.message || '翻譯服務沒有回應';
      console.error('[IT-Video] Translation failed:', message);
    }
    // 雲端整批失敗（限流／無回應）→ Chrome 本機翻譯兜底，別讓畫面停在「⋯」。
    if (message && subtitleState === run) {
      const translator = await getLocalTranslator(run.sourceLang || 'en', chromeTargetOf(run.targetLang));
      if (translator) {
        let recovered = false;
        for (const index of pending) {
          try {
            const translated = await translator.translate(batch[index].text);
            if (translated) {
              results[index] = translated;
              run.cache.set(cacheKeys[index], translated);
              recovered = true;
            }
          } catch (error) {
            console.warn('[IT-Video] local fallback failed:', error);
          }
        }
        if (recovered) return { results, error: null };
      }
    }
    return { results, error: message };
  } catch (error) {
    console.error('[IT-Video] Translation failed:', error);
    const message = (error as Error).message || '網路或背景服務錯誤';
    return { results, error: subtitleState === run ? message : null };
  }
}

function showTranslationError(message: string): void {
  const translatedEl = subtitleState?.overlay?.querySelector('.it-sub-translated') as HTMLElement | null;
  if (!translatedEl) return;
  translatedEl.classList.remove('it-loading');
  translatedEl.classList.add('it-translation-error');
  translatedEl.style.color = UI.dangerOnDark;
  translatedEl.style.background = UI.dangerBgOnDark;
  translatedEl.textContent = `✗ ${message}`;
}

function updateOverlay(original: string, translated: string | null): void {
  if (!subtitleState?.overlay) return;

  const originalEl = subtitleState.overlay.querySelector('.it-sub-original') as HTMLElement;
  const translatedEl = subtitleState.overlay.querySelector('.it-sub-translated') as HTMLElement;

  if (originalEl) {
    // KTV 模式把文字放進兩層 span（灰底 + 亮色填色層）；關閉時直接寫文字。
    const base = originalEl.querySelector('.it-ktv-base');
    const fill = originalEl.querySelector('.it-ktv-fill');
    if (base && fill) {
      base.textContent = original;
      fill.textContent = original;
    } else {
      originalEl.textContent = original;
    }
  }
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
    <span class="it-sub-original"><span class="it-ktv-base"></span><span class="it-ktv-fill" aria-hidden="true"></span></span>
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
      <button class="it-sub-retry" title="把尚未取得譯文的字幕重新排入翻譯佇列">↻ 重試未翻譯</button>
      <button class="it-sub-clear-cache" title="清除翻譯快取，強制重新翻譯">清除快取</button>
      <div class="it-sub-retry-feedback" role="status"></div>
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
    const value = (e.target as HTMLSelectElement).value;
    if (subtitleState) {
      applyEngineChoice(value);
      // 需要下載模型時 Chrome 只允許在使用者手勢內開始；這個 change 事件
      // 就是手勢，先在這裡把 translator 建好，之後的翻譯直接重用。
      if (value === 'local') {
        void getLocalTranslator(subtitleState.sourceLang || 'en', chromeTargetOf(subtitleState.targetLang));
      }
      savePrefs({ engine: value as VideoSubPrefs['engine'] });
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
  originalBg.value = prefs.originalBg === 'transparent' ? VIDEO_FALLBACK.originalBgTransparent : prefs.originalBg;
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
  retryFeedback = panel.querySelector('.it-sub-retry-feedback');
  retryButton = panel.querySelector<HTMLButtonElement>('.it-sub-retry');
  retryButton?.addEventListener('click', retryUntranslatedCues);
  updateRetryButton();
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
 * Fills the translation into the cue with this id.
 *
 * The old lookup matched by TEXT, so a line that repeats verbatim ("はい" twice)
 * could land on the earlier occurrence and leave the on-screen one untranslated.
 */
function fillCueTranslation(cueId: string, translated: string): void {
  if (!subtitleState || !translated.trim()) return;
  const cue = subtitleState.cues.find(c => c.id === cueId);
  if (!cue) return;
  cue.translatedText = translated;
  cue.isTranslated = true;
  updateRetryButton();
}

async function downloadSubtitles(): Promise<void> {
  if (!subtitleState) return;

  // Close the last open cue at the current playback position
  const last = subtitleState.cues[subtitleState.cues.length - 1];
  if (last && last.endTime === null && subtitleState.video) {
    last.endTime = subtitleState.video.currentTime;
  }

  const cues = subtitleState.cues;
  if (cues.length === 0) {
    alert('尚無字幕記錄。請先播放影片並啟用雙語字幕。');
    return;
  }

  const missing = untranslatedCues(cues).length;
  if (missing > 0 && !confirm(`有 ${missing} 句尚未取得譯文，匯出的字幕會缺少這些譯文。\n按「確定」仍要匯出，按「取消」先用「重試未翻譯」。`)) {
    return;
  }

  const adapter = getAdapter(subtitleState.platform);
  const title = adapter?.getVideoTitle() ?? 'subtitles';
  downloadText(buildBilingualSrt(cues), `${sanitizeFileName(title)}-bilingual.srt`, 'text/plain');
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
  const { overlay } = subtitleState;
  const originalEl = overlay.querySelector('.it-sub-original') as HTMLElement;
  const translatedEl = overlay.querySelector('.it-sub-translated') as HTMLElement;
  if (originalEl) {
    originalEl.style.color = subtitleState.originalColor;
    originalEl.style.background = subtitleState.originalBg;
  }
  if (translatedEl) {
    translatedEl.style.color = subtitleState.translatedColor;
    translatedEl.style.background = subtitleState.translatedBg;
    // A transparent background drops the colour block; CSS keeps the text
    // readable with a shadow instead of a filled pill.
    translatedEl.classList.toggle('it-clear-bg', subtitleState.translatedBg === 'transparent');
  }
  // Display mode / order / learning mode are CSS classes so the quick panel
  // and the options page can toggle them without rebuilding the overlay.
  overlay.classList.toggle('it-translated-only', subtitleState.displayMode === 'translated');
  overlay.classList.toggle('it-translated-first', subtitleState.order === 'translated-first');
  overlay.classList.toggle('it-learning', subtitleState.learningMode);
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
  subtitleState.overlay.classList.toggle('it-translation-off', !enabled);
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

/** Applies an engine id ('local' = Chrome on-device) to the live overlay. */
function applyEngineChoice(value: string): void {
  if (!subtitleState) return;
  const local = value === 'local';
  if (subtitleState.useLocalTranslator !== local || (!local && subtitleState.engine !== value)) {
    subtitleState.cache.clear();
  }
  subtitleState.useLocalTranslator = local;
  if (!local) subtitleState.engine = value as EngineId;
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
    const target = prefs.videoTargetLanguage || prefs.targetLanguage;
    if (langSelect && target && Array.from(langSelect.options).some(o => o.value === target)) {
      langSelect.value = target;
      subtitleState.targetLang = target;
      savePrefs({ targetLang: target });
    }

    const engineSelect = panel.querySelector('.it-sub-engine') as HTMLSelectElement | null;
    if (engineSelect) {
      engineSelect.replaceChildren();
      // Chrome 的本機翻譯跟 X 影片共用同一顆引擎：免費、無額度限制。
      if (chromeAI.Translator) {
        const option = document.createElement('option');
        option.value = 'local';
        option.textContent = 'Chrome 本機翻譯（免費）';
        engineSelect.appendChild(option);
      }
      for (const engine of availableEngines(prefs)) {
        const option = document.createElement('option');
        option.value = engine.id;
        option.textContent = engine.displayName;
        engineSelect.appendChild(option);
      }
      const values = () => Array.from(engineSelect.options).map(o => o.value);
      // Native captions deserve the real (cloud) engine — Google by default.
      // 'local' stays in the list as a manual pick; the X controller is the
      // one that uses it by default, and only for its audio-recognition path.
      const videoEngine = prefs.videoEngine && prefs.videoEngine !== 'local'
        ? prefs.videoEngine : undefined;
      if (videoEngine && values().includes(videoEngine)) {
        engineSelect.value = videoEngine;
      } else if (prefs.defaultEngine && values().includes(prefs.defaultEngine)) {
        engineSelect.value = prefs.defaultEngine;
      } else if (engineSelect.options.length > 1) {
        engineSelect.selectedIndex = 1; // skip 'local' — it is an opt-in
      } else if (engineSelect.options.length > 0) {
        engineSelect.selectedIndex = 0;
      }
      applyEngineChoice(engineSelect.value);
      savePrefs({ engine: engineSelect.value as VideoSubPrefs['engine'] });
    }
  } catch {
    // Background asleep — keep the built-in defaults.
  }
}

// ============ Preferences from the options page ============

async function loadVideoPreferences(): Promise<Partial<UserPreferences>> {
  try {
    const stored = await chrome.storage.local.get('preferences');
    return (stored.preferences ?? {}) as Partial<UserPreferences>;
  } catch {
    return {};
  }
}

function preferredTargetLanguage(): LanguageCode {
  return ((videoPreferences.videoTargetLanguage as LanguageCode)
    || videoPreferences.targetLanguage || 'zh-TW');
}

function preferredEngine(): EngineId {
  const engine = videoPreferences.videoEngine;
  return engine && engine !== 'local'
    ? engine as EngineId
    : (videoPreferences.defaultEngine ?? 'google');
}

/** Pushes the options-page values into the live overlay (and the local copy). */
function applyOverlayPreferences(): void {
  const run = subtitleState;
  if (!run) return;

  const target = preferredTargetLanguage();
  if (target !== run.targetLang) {
    run.targetLang = target;
    run.cache.clear();
  }
  const engine = preferredEngine();
  if (engine !== run.engine) {
    run.engine = engine;
    run.cache.clear();
  }
  run.fontSize = videoPreferences.videoFontSize ?? 1;
  run.originalColor = videoPreferences.videoOriginalColor ?? VIDEO_FALLBACK.originalColor;
  run.originalBg = backgroundWithOpacity(
    videoPreferences.videoOriginalBg ?? VIDEO_FALLBACK.originalBg,
    videoPreferences.videoOriginalBgOpacity ?? (videoPreferences.videoOriginalBg === 'transparent' ? 0 : 100));
  run.translatedColor = videoPreferences.videoTranslatedColor ?? VIDEO_FALLBACK.translatedColor;
  run.translatedBg = backgroundWithOpacity(
    videoPreferences.videoTranslatedBg ?? VIDEO_FALLBACK.translatedBg,
    videoPreferences.videoTranslatedBgOpacity ?? 85);
  run.displayMode = videoPreferences.videoDisplayMode ?? 'bilingual';
  run.order = videoPreferences.videoOrder ?? 'original-first';
  applyKaraokeState();
  run.learningMode = videoPreferences.videoLearningMode === true;
  run.filterSoundTags = videoPreferences.videoFilterSoundTags !== false;
  run.youtubeSegment = videoPreferences.videoYouTubeSegment !== false;
  run.youtubeSmartSegment = videoPreferences.videoYouTubeSmartSegment === true;

  applyFontSize(run.fontSize);
  applyStyles();
  applyPosition();
  toggleTranslationUI(run.translationEnabled && run.enabled);
  // Options page can flip the "hide native captions" switch while playing.
  if (videoPreferences.videoHideNativeCaptions === false) restoreNativeCaptions();
  else if (run.overlay) hideNativeCaptions(run.platform);
  savePrefs({
    targetLang: run.targetLang,
    engine: run.engine,
    fontSize: run.fontSize,
    originalColor: run.originalColor,
    originalBg: run.originalBg,
    translatedColor: run.translatedColor,
    translatedBg: run.translatedBg,
  });
}

function autoStartFor(platform: Platform): boolean {
  if (videoPreferences.enableVideoSubtitles === false) return false;
  if (videoPreferences.videoAutoEnable === true) return true;
  if (platform === 'youtube') return videoPreferences.videoAutoYouTube === true;
  if (platform === 'meeting') return videoPreferences.videoAutoMeeting === true;
  if (platform === 'web') return videoPreferences.videoAutoAdapt === true;
  return false;
}

/** Turning captions on is what makes "auto start when subtitles detected" work. */
function enableYouTubeCaptions(): void {
  const button = document.querySelector<HTMLButtonElement>('.ytp-subtitles-button');
  if (button?.getAttribute('aria-pressed') === 'false') button.click();
}

function initVideoPlatform(selectedVideo?: HTMLVideoElement, autoStart = false): void {
  if (videoInitializing) return;
  videoInitializing = true;
  try {
    const platform = detectPlatform();
    if (platform === 'unknown') return;

    const adapter = getAdapter(platform);
    if (!adapter) return;

    if (!videoFeatureEnabled) return;

    // 載入使用者偏好
    const prefs = loadPrefs();

    subtitleState = {
      platform,
      targetLang: prefs.targetLang,
      engine: prefs.engine === 'local' ? 'google' : prefs.engine,
      enabled: true,
      translationEnabled: true,
      fontSize: prefs.fontSize,
      displayMode: 'bilingual',
      order: 'original-first',
      learningMode: false,
      filterSoundTags: true,
      youtubeSegment: true,
      youtubeSmartSegment: false,
      lastQueuedText: '',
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
      useLocalTranslator: prefs.engine === 'local',
      sourceLang: 'en',
      failureStreak: 0,
      karaokeActive: false,
      timedCues: null,
      timedIndex: -1,
      timedTimer: undefined,
    };
    applyOverlayPreferences();

    const startUi = () => {
      if (!videoFeatureEnabled || !subtitleState) return;
      const settingsPanel = createSettingsPanel();
      createToggleButton(settingsPanel);
      void hydrateVideoSettings(settingsPanel);
      applyFontSize(subtitleState.fontSize);
      toggleTranslationUI(true);
      // styles and position will be applied after overlay is created

      // Wait for video element
      const waitForVideo = window.setInterval(() => {
        if (!videoFeatureEnabled) return;
        // Manual start used to leave CC off — the auto-start path was the only
        // one that pressed the button, so an icon-started session captured
        // nothing. Keep asking while the player UI mounts.
        if (platform === 'youtube') enableYouTubeCaptions();
        const video = selectedVideo ?? adapter.getVideoElement();
        if (video) {
          clearInterval(waitForVideo);
          subtitleState!.video = video;
          subtitleState!.overlay = createOverlay();
          hideNativeCaptions(platform);
          // Chrome Translator needs a concrete source language; the player
          // labels its caption window with one (e.g. lang="en").
          const captionLang = video.closest('.html5-video-player')
            ?.querySelector('.ytp-caption-window-container')?.getAttribute('lang');
          if (captionLang) subtitleState!.sourceLang = captionLang.split('-')[0].toLowerCase();
          applyFontSize(subtitleState!.fontSize);
          applyStyles();
          applyPosition();
          toggleTranslationUI(subtitleState!.translationEnabled);
          makeOverlayDraggable();
          applyKaraokeState();
          startKaraokeLoop();

          // Poll for subtitles
          videoTimers.push(window.setInterval(pollSubtitles, 300));

          // DOM 模式下持續確保 CC 開著（只在啟動前按一次的話，影片剛起播
          // 那幾秒抓不到字，使用者就會看到「偵測不到字幕」的誤導提示）。
          if (platform === 'youtube') {
            videoTimers.push(window.setInterval(() => {
              if (!videoFeatureEnabled || subtitleState?.timedCues) return;
              enableYouTubeCaptions();
            }, 2000));
          }

          // 歌曲影片多半只有 ASR 字幕且 CC 沒開：先試整份 timedtext，
          // 成功就不靠 DOM 抓字（還拿到逐字時間做 KTV）。
          if (platform === 'youtube') void tryStartTimedCues();

          // Never fail silently: if nothing at all was captured a few seconds
          // in, the most likely cause is that the video has no captions (or
          // CC is still off). Say so where the subtitles would have been.
          const run = subtitleState;
          videoTimers.push(window.setTimeout(() => {
            if (!videoFeatureEnabled || !subtitleState || subtitleState !== run) return;
            if (run.cues.length || adapter.captureCurrentSubtitle()) return;
            updateOverlay('（偵測不到字幕）', '請開啟影片的 CC 字幕；完全沒有字幕的影片，請用小圖示選單的「語音辨識字幕」');
          }, 8000));

          // Handle SPA navigation (YouTube)
          if (platform === 'youtube') {
            let lastUrl = window.location.href;
            videoTimers.push(window.setInterval(() => {
              if (!videoFeatureEnabled) return;
              if (window.location.href !== lastUrl) {
                lastUrl = window.location.href;
                clearTimedMode();
                void tryStartTimedCues();
                subtitleState!.overlay?.remove();
                subtitleState!.currentText = null;
                subtitleState!.lastQueuedText = '';
                youtubeBuffer = '';
                youtubeLastRaw = '';
                subtitleState!.cues = [];
                subtitleState!.cache.clear();
                subtitleState!.queue.length = 0;
                subtitleState!.translating = false;
                updateRetryButton();
                const run = subtitleState;
                setTimeout(() => {
                  if (videoFeatureEnabled && subtitleState === run) {
                    subtitleState!.overlay = createOverlay();
                    applyFontSize(subtitleState!.fontSize);
                    applyStyles();
                    applyPosition();
                    toggleTranslationUI(subtitleState!.translationEnabled);
                    makeOverlayDraggable();
                    applyKaraokeState();
                  }
                }, 1500);
              }
            }, 1000));
          }
        }
      }, 500);
      videoTimers.push(waitForVideo);
    };

    if (!autoStart) {
      startUi();
      return;
    }

    // Auto mode waits for the platform to actually produce a caption; only
    // then does the overlay appear. This keeps the feature off by default and
    // avoids an empty subtitle bar on every page load.
    if (platform === 'youtube') enableYouTubeCaptions();
    const waitForCaptions = window.setInterval(() => {
      if (!videoFeatureEnabled) {
        clearInterval(waitForCaptions);
        return;
      }
      // The player UI can mount after document_idle; retry the CC button.
      if (platform === 'youtube') enableYouTubeCaptions();
      if (!adapter.captureCurrentSubtitle()) return;
      clearInterval(waitForCaptions);
      startUi();
    }, 500);
    videoTimers.push(waitForCaptions);
    // Give up waiting after a minute; the floating shortcut still works.
    window.setTimeout(() => clearInterval(waitForCaptions), 60000);
  } finally {
    videoInitializing = false;
  }
}

function disableVideoUi(): void {
  videoFeatureEnabled = false;
  xVideoRunning = false;
  cancelAnimationFrame(karaokeRaf);
  clearTimedMode();
  videoTimers.forEach(clearInterval);
  videoTimers = [];
  if (autoAdaptTimer !== undefined) {
    clearInterval(autoAdaptTimer);
    autoAdaptTimer = undefined;
  }
  youtubeBuffer = '';
  youtubeLastRaw = '';
  restoreNativeCaptions();
  destroyLocalTranslator();
  removeXControl?.();
  removeXControl = undefined;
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
    subtitleState = null;
  }
  document.querySelector('.it-sub-settings')?.remove();
  document.querySelector('.it-sub-toggle')?.remove();
  document.body.classList.remove('it-hide-native-sub');
  retryButton = null;
  retryFeedback = null;
}

const isX = location.hostname === 'x.com' && window === window.top;
const isYouTubeHost = () => globalThis.location?.hostname.includes('youtube.') === true;

// ============ 小圖示選單（YouTube） ============

let menuCleanup: (() => void) | undefined;

function closeVideoMenu(): void {
  menuCleanup?.();
  menuCleanup = undefined;
}

/**
 * 小圖示點下去先出選單：開始／停止翻譯、KTV 效果開關。X 不走這裡
 * （X 的小助手直接開始，行為已經固定）。
 */
function showVideoMenu(video: HTMLVideoElement): void {
  closeVideoMenu();
  const menu = document.createElement('div');
  menu.style.cssText = `position:fixed;z-index:2147483646;background:${UI.overlayMenu};color:white;`
    + 'padding:8px;border-radius:10px;font:13px/1.7 system-ui;box-shadow:0 4px 16px rgba(0,0,0,.45);'
    + 'display:flex;flex-direction:column;gap:2px;min-width:190px';
  const r = video.getBoundingClientRect();
  const base = Math.max(0, r.top);
  const top = isYouTubeHost()
    ? Math.min(base + 54, Math.max(base + 6, r.bottom - 40))
    : base + 6;
  menu.style.left = `${Math.max(8, Math.min(innerWidth, r.right) - 236)}px`;
  menu.style.top = `${top}px`;

  const running = videoFeatureEnabled && !!subtitleState;
  const startBtn = document.createElement('button');
  startBtn.type = 'button';
  startBtn.textContent = running ? '⏹ 停止翻譯字幕' : '▶ 開始翻譯字幕';
  startBtn.style.cssText = 'font:inherit;text-align:left;background:none;border:none;color:#fff;'
    + 'cursor:pointer;padding:4px 8px;border-radius:6px';
  startBtn.onclick = () => {
    closeVideoMenu();
    if (videoFeatureEnabled && subtitleState) disableVideoUi();
    else {
      videoFeatureEnabled = true;
      initVideoPlatform(video, false);
    }
  };

  const label = document.createElement('label');
  label.style.cssText = 'display:flex;align-items:center;gap:8px;padding:4px 8px;cursor:pointer';
  const karaoke = document.createElement('input');
  karaoke.type = 'checkbox';
  karaoke.checked = karaokeActiveForSession();
  karaoke.onchange = () => {
    savePrefs({ karaoke: karaoke.checked });
    applyKaraokeState();
  };
  label.append(karaoke, document.createTextNode('KTV 歌詞效果'));

  // 沒有字幕軌的影片（部分歌曲 MV）：擷取分頁音訊做本機辨識，跟 X 同一套。
  const voiceBtn = document.createElement('button');
  voiceBtn.type = 'button';
  voiceBtn.textContent = '🎤 語音辨識字幕（擷取分頁音訊）';
  voiceBtn.style.cssText = 'font:inherit;text-align:left;background:none;border:none;color:#fff;'
    + 'cursor:pointer;padding:4px 8px;border-radius:6px';
  voiceBtn.onclick = () => {
    closeVideoMenu();
    if (videoFeatureEnabled || xVideoRunning) disableVideoUi();
    videoFeatureEnabled = true;
    removeXControl = installXVideoControl(video, videoPreferences, running => {
      xVideoRunning = running;
    });
  };

  menu.append(startBtn, label, voiceBtn);
  document.body.appendChild(menu);
  const onOutside = (event: PointerEvent) => {
    if (!menu.contains(event.target as Node)) closeVideoMenu();
  };
  // 先讓這次點擊的 pointerup 過去，否則同一擊會立刻把選單關掉。
  window.setTimeout(() => {
    document.addEventListener('pointerdown', onOutside, { capture: true });
  }, 0);
  menuCleanup = () => {
    document.removeEventListener('pointerdown', onOutside, { capture: true });
    menu.remove();
  };
}

let removeShortcut: (() => void) | undefined;
let xVideoRunning = false;
function setShortcut(enabled: boolean) {
  const allowed = enabled
    && videoPreferences.enableVideoSubtitles !== false
    && videoPreferences.videoShowShortcut !== false;
  if (!allowed) {
    removeShortcut?.();
    removeShortcut = undefined;
  } else if (!removeShortcut) {
    // Installed on every page; the button only appears while the pointer is
    // actually over a visible <video>, so pages without video stay untouched.
    removeShortcut = installVideoShortcut(video => {
      // The icon is the whole UI: first click starts, next one stops. X sessions
      // end on their own, so its state is tracked separately.
      if (isX) {
        if (xVideoRunning) { disableVideoUi(); return; }
        videoFeatureEnabled = true;
        removeXControl = installXVideoControl(video, videoPreferences, running => {
          xVideoRunning = running;
        });
        return;
      }
      // YouTube：點圖示先出選單（開始／停止＋KTV 效果開關）。
      if (isYouTubeHost()) { showVideoMenu(video); return; }
      if (videoFeatureEnabled) { disableVideoUi(); return; }
      videoFeatureEnabled = true;
      initVideoPlatform(video, false);
    });
  }
}

let preferenceChanged = false;

function onVideoPreferencesChanged(next: Partial<UserPreferences>): void {
  videoPreferences = { ...videoPreferences, ...next };
  applyOverlayPreferences();
  setShortcut(videoPreferences.enableVideoSubtitles !== false);
  if (videoPreferences.enableVideoSubtitles === false) {
    if (videoFeatureEnabled) disableVideoUi();
    return;
  }
  // A setting that was just turned on should take effect without a reload.
  if (!videoFeatureEnabled && !isX) {
    const platform = detectPlatform();
    if (platform !== 'unknown' && autoStartFor(platform)) {
      videoFeatureEnabled = true;
      initVideoPlatform(undefined, true);
    } else if (platform === 'unknown' && videoPreferences.videoAutoAdapt === true) {
      watchForAutoAdaptVideo();
    }
  }
}

/** Some pages create their <video> long after document_idle. */
function watchForAutoAdaptVideo(): void {
  if (autoAdaptTimer !== undefined || isX) return;
  autoAdaptTimer = window.setInterval(() => {
    if (videoPreferences.videoAutoAdapt !== true) {
      clearInterval(autoAdaptTimer);
      autoAdaptTimer = undefined;
      return;
    }
    const platform = detectPlatform();
    if (platform === 'unknown') return;
    clearInterval(autoAdaptTimer);
    autoAdaptTimer = undefined;
    if (!videoFeatureEnabled && autoStartFor(platform)) {
      videoFeatureEnabled = true;
      initVideoPlatform(undefined, true);
    }
  }, 1000);
}

void (async () => {
  videoPreferences = await loadVideoPreferences();
  const enabled = videoPreferences.enableVideoSubtitles !== false;
  if (!preferenceChanged) setShortcut(enabled);
  if (!enabled || isX) return;
  const platform = detectPlatform();
  if (platform !== 'unknown' && autoStartFor(platform)) {
    videoFeatureEnabled = true;
    initVideoPlatform(undefined, true);
  } else if (videoPreferences.videoAutoAdapt === true) {
    watchForAutoAdaptVideo();
  }
})();

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.preferences) return;
  preferenceChanged = true;
  onVideoPreferencesChanged((changes.preferences.newValue ?? {}) as Partial<UserPreferences>);
});
window.addEventListener('pagehide', () => { if (videoFeatureEnabled) disableVideoUi(); });

// ============ Message Listener ============

// Read-only live-state hook for diagnostics (tests / support queries).
(window as unknown as { __itVideoDebug?: () => unknown }).__itVideoDebug = () => {
  const run = subtitleState;
  const last = run && run.cues.length ? run.cues[run.cues.length - 1] : null;
  return {
    featureEnabled: videoFeatureEnabled,
    karaokeActive: run?.karaokeActive ?? null,
    cueCount: run?.cues.length ?? 0,
    currentTime: run?.video?.currentTime ?? null,
    timedCues: run?.timedCues?.length ?? 0,
    lastCue: last
      ? { start: last.startTime, end: last.endTime, text: last.text.slice(0, 30), translated: last.isTranslated }
      : null,
  };
};

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === 'IT_VIDEO_TOGGLE') {
    const knownVideoHost = /(youtube|netflix|bilibili|vimeo)\.com$|meet\.google\.com$|teams\.microsoft\.com$|zoom\.(us|com)$/
      .test(location.hostname);
    if (!isX && !knownVideoHost && !document.querySelector('video')) return false;
    void loadVideoPreferences().then(next => {
      videoPreferences = { ...videoPreferences, ...next };
      if (videoPreferences.enableVideoSubtitles === false) {
        return sendResponse({ ok: false, error: { message: '影片雙語字幕已在設定中關閉' } });
      }
      if (isX ? xVideoRunning : videoFeatureEnabled) disableVideoUi();
      else {
        videoFeatureEnabled = true;
        if (isX) {
          removeXControl = installXVideoControl(undefined, videoPreferences, running => {
            xVideoRunning = running;
          });
        } else initVideoPlatform(undefined, false);
      }
      sendResponse({ ok: true, data: { enabled: videoFeatureEnabled } });
    }).catch(error => sendResponse({ ok: false, error: { message: String(error) } }));
    return true;
  }
  return false;
});
