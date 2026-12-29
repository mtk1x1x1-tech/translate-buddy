/**
 * Page Translation Content Script
 * Core feature: walks the DOM, identifies text blocks, injects bilingual translations
 * Handles: dynamic content (SPA), iframe translation, selection popup, performance
 */

import type {
  LanguageCode,
  EngineId,
  EngineConfig,
  TranslatePagePayload,
  PageTextSegment,
  Glossary,
  UserPreferences,
} from '../shared/types';
import { nearbyTranslationContext, pagePayload, readSiteSettings, type PageStatus } from '../shared/page-settings';
import { pickPageSection } from './page-section';
import { translationBatchSize } from '../shared/engine-settings';
import { digest, readCachedPages, saveCachedPage } from '../shared/page-cache';
import { learnTerms, pageRules, qualityIssue } from './page-rules';
import { translateGoogleText, cancelGoogleRequests, googleCooldownMs, hydrateGoogleCooldown } from './google-client';
import {
  generateId,
  debounce,
  isElementVisible,
  sendMessage,
  escapeHtml,
  glossaryTermRegex,
  stripPrivateUse,
} from '../shared/utils';

// ============ Constants ============

/**
 * Non-HTML documents (SVG, XML, images, PDF viewer frames) have no <body>
 * or a non-HTML DOM — walking them would throw. Everything below is inert
 * there, matching kiss-translator's isHtmlDocument guard.
 */
function isHtmlDocument(doc: Document): boolean {
  try {
    if (!(doc.documentElement instanceof HTMLElement)) return false;
    const ct = doc.contentType ?? '';
    return ct === '' || ct === 'text/html' || ct === 'application/xhtml+xml';
  } catch {
    return false;
  }
}

const WALKER_FILTER_TAGS = new Set([
  'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'CODE', 'PRE', 'SVG', 'CANVAS',
  'IFRAME', 'OBJECT', 'EMBED', 'INPUT', 'SELECT', 'BUTTON', 'TEMPLATE',
]);

const INLINE_TAGS = new Set([
  'A', 'ABBR', 'ACRONYM', 'B', 'BDI', 'BDO', 'BIG', 'CITE', 'DFN', 'EM', 'I',
  'MARK', 'Q', 'S', 'SMALL', 'SPAN', 'STRONG', 'SUB', 'SUP', 'TIME', 'U', 'VAR',
]);

/**
 * Elements whose content must never be translated, replaced, or destroyed.
 * Blocks containing any of these fall back to non-destructive handling.
 */
const NON_TRANSLATABLE_SELECTOR =
  'script, style, noscript, template, code, pre, textarea, svg, canvas, iframe, object, embed, select, input, button';

const MIN_TRANSLATABLE_LENGTH = 2;
const MAX_TRANSLATABLE_LENGTH = 5000;
const PAGE_CHROME = 'nav, aside, [role="navigation"], [role="complementary"], [role="banner"], [role="contentinfo"], #comments, footer';
const site = pageRules(location.hostname);
const menuLabels = new WeakSet<Element>();
const OWN_UI = '[data-it-translation-node], .it-selection-popup, #it-pill, #it-pill-toast, .it-subtitle-overlay, .it-sub-settings';

// ============ State ============

interface TranslationState {
  abort: AbortController;
  active: boolean;
  targetLang: LanguageCode;
  sourceLang: LanguageCode;
  engine: EngineId;
  engineConfig?: EngineConfig;
  displayMode: 'side-by-side' | 'inline' | 'replace' | 'tooltip';
  showOriginal: boolean;
  scope: NonNullable<TranslatePagePayload['scope']>;
  selector?: string;
  glossaryId?: string | null;
  aiContext: boolean;
  autoTerms: boolean;
  terms: Set<string>;
  counts: Map<string, number>;
  route: string;
  cacheScope?: string;
  hasFallback: boolean;
  /** On-demand mode: only segments the reader scrolled to are translated. */
  onDemand: boolean;
  segments: Map<string, PageTextSegment>;
  translatedCount: number;
  pendingBatches: Map<string, number>;
  failed: Map<string, string>;
  engines: Set<EngineId>;
  usedFallback: boolean;
  initializing: boolean;
  mutationObserver?: MutationObserver;
  queue: string[];
  processing: boolean;
  /** Segment ids collected but not yet in the viewport (lazy translation) */
  deferred: Set<string>;
  /** Watches deferred segments; fires when they enter the viewport */
  intersectionObserver?: IntersectionObserver;
  /** Active glossary entries, loaded once per translation run */
  glossary?: Array<{ source: string; target: string; caseSensitive?: boolean; matchWholeWord?: boolean }>;
}

let state: TranslationState | null = null;

function pageStatus(): PageStatus {
  const run = state?.active ? state : undefined;
  const failures = run ? [...run.failed].filter(([id]) => run.segments.get(id)?.element.isConnected) : [];
  return {
    active: !!run,
    busy: !!(run?.initializing || run?.processing),
    translatedCount: run?.translatedCount ?? 0,
    pending: run ? run.queue.length + run.deferred.size + [...run.pendingBatches.values()].reduce((a, b) => a + b, 0) : 0,
    failed: failures.length,
    lastError: failures.at(-1)?.[1] ?? (run?.scope === 'section' && !run.initializing && !sectionRoot(run.selector)
      ? '找不到已選的區塊，請重新選取。' : undefined),
    engines: [...(run?.engines ?? [])],
    engine: run?.engine,
    usedFallback: run?.usedFallback ?? false,
    section: run?.scope === 'section' ? {
      scope: run.scope, selector: run.selector, engine: run.engine, displayMode: run.displayMode,
      glossaryId: run.glossaryId ?? null, aiContext: run.aiContext, onDemand: run.onDemand,
    } : undefined,
  };
}

let statusTimer: ReturnType<typeof setTimeout> | undefined;
function publishStatus(): void {
  if (window !== window.top || statusTimer !== undefined) return;
  statusTimer = setTimeout(() => {
    statusTimer = undefined;
    const data = pageStatus();
    void chrome.runtime.sendMessage({ type: 'PAGE_TRANSLATION_PROGRESS', data }).catch(() => {});
    if (data.active && !data.busy) setPillDone(data);
  }, 150);
}

// ============ Styles ============

// ============ DOM Walking ============

function isTranslatableNode(node: Text): boolean {
  const parent = node.parentElement;
  if (!parent) return false;
  if (WALKER_FILTER_TAGS.has(parent.tagName)) return false;
  if (parent.closest(OWN_UI) || parent.closest('[contenteditable]:not([contenteditable="false"]), [role="textbox"], pre, code, button, svg, script, style, textarea, [translate="no"]')) return false;
  if (site && parent.closest(site.skip)) return false;
  if (parent.closest('.it-translation-inline, .it-translation-block')) return false;
  if (parent.getAttribute('data-it-translated')) return false;

  const text = node.textContent?.trim() ?? '';
  if (text.length < MIN_TRANSLATABLE_LENGTH) return false;
  if (text.length > MAX_TRANSLATABLE_LENGTH) return false;

  // Skip if mostly numbers/symbols
  const letters = text.replace(/[^\p{L}]/gu, '');
  if (letters.length / text.length < 0.3) return false;

  return true;
}

function sectionRoot(selector?: string): Element | null {
  if (!selector || selector.length > 1500) return null;
  try {
    const matches = document.querySelectorAll(selector);
    return matches.length === 1 && document.body.contains(matches[0]) ? matches[0] : null;
  } catch { return null; }
}

function collectSegments(changed?: Element): PageTextSegment[] {
  const segments: PageTextSegment[] = [];
  const mainOnly = state?.scope === 'main';
  if (mainOnly && window !== window.top) return segments;
  const useRule = site && (site.chat || (mainOnly && document.querySelector(site.body)));
  const candidates = mainOnly && !useRule ? Array.from(document.querySelectorAll('main, [role="main"], article'))
    .filter(element => !element.closest(PAGE_CHROME) && isElementVisible(element)) : [];
  const scope = state?.scope === 'section' ? sectionRoot(state.selector)
    : candidates.find(element => !element.matches('article')) ??
      (candidates.length === 1 ? candidates[0] : document.body);
  if (!scope || (changed && !scope.contains(changed) && !changed.contains(scope))) return segments;
  const root = changed && scope.contains(changed) ? changed : scope;

  const walker = document.createTreeWalker(
    root,
    NodeFilter.SHOW_TEXT,
    {
      acceptNode(node) {
        const skip = useRule ? !node.parentElement?.closest(site!.body)
          : mainOnly && node.parentElement?.closest(PAGE_CHROME + ', body > header');
        return !skip && isTranslatableNode(node as Text) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      },
    }
  );

  /**
   * Group accepted text nodes by their block-level ancestor.
   *
   * CRITICAL: the segment text is built ONLY from walker-accepted text
   * nodes — NEVER from ancestor.textContent. textContent also returns
   * <script>/<style> source code, which would then be sent to the engine
   * and translated (page-breaking bug: WP-Rocket's lazyload script was
   * translated into mangled Chinese and the site's JS was destroyed).
   */
  const groups = new Map<Element, { texts: string[]; nodes: Text[] }>();
  let textNode: Node | null;

  while ((textNode = walker.nextNode())) {
    const parent = (textNode as Text).parentElement;
    if (!parent) continue;

    // Merge inline ancestors up to the block-level parent
    let blockParent = parent;
    while (blockParent !== scope && blockParent.parentElement && INLINE_TAGS.has(blockParent.tagName)
        && !(useRule && blockParent.matches(site!.body))) {
      blockParent = blockParent.parentElement;
    }
    if (blockParent.closest('[data-it-translated]')) continue;

    const group = groups.get(blockParent);
    if (group) {
      group.texts.push(textNode.textContent ?? '');
      group.nodes.push(textNode as Text);
    } else {
      groups.set(blockParent, {
        texts: [textNode.textContent ?? ''],
        nodes: [textNode as Text],
      });
    }
  }

  for (const [blockParent, group] of groups) {
    if (state?.segments.has(blockParent.getAttribute('data-it-id') ?? '')) continue;
    const menu = site?.menu && blockParent.matches(site.menu);
    if (menu) menuLabels.add(blockParent);
    let text = stripPrivateUse(
      group.texts.map((t) => t.trim()).filter(Boolean).join(' ').replace(/\s+/g, ' ').trim()
    );
    if (menu) text = text.replace(/(?<=\p{L})[-_]+(?=\p{L})/gu, ' ');
    if (text.length < MIN_TRANSLATABLE_LENGTH || text.length > MAX_TRANSLATABLE_LENGTH) continue;

    const id = generateId('seg');
    blockParent.setAttribute('data-it-id', id);

    segments.push({
      id,
      text,
      element: blockParent,
      selector: getCssSelector(blockParent),
      bounds: blockParent.getBoundingClientRect(),
      isTranslated: false,
      nodes: group.nodes,
    });
  }

  return segments;
}

function getCssSelector(el: Element): string {
  if (el.id) return `#${el.id}`;
  const path: string[] = [];
  let current: Element | null = el;
  while (current && current !== document.body && path.length < 5) {
    let selector = current.tagName.toLowerCase();
    if (current.className && typeof current.className === 'string') {
      const classes = current.className.split(/\s+/).filter(c => c && !c.startsWith('it-')).slice(0, 2);
      if (classes.length) selector += '.' + classes.join('.');
    }
    path.unshift(selector);
    current = current.parentElement;
  }
  return path.join(' > ');
}

// ============ Translation Flow ============

async function translatePage(payload: TranslatePagePayload): Promise<void> {
  if (state?.active) removeTranslation();
  const run = state = createInitialState(payload);
  run.active = true;
  publishStatus();

  // Remember a Google rate-limit across page loads so a fresh page does not
  // waste a round-trip rediscovering it (and can batch for the fallback).
  await hydrateGoogleCooldown();

  // Load the active glossary once per run — REQUIRED for the direct Google
  // path; without it the built-in IT/security glossary never applies to
  // popup/shortcut-triggered translations (bug A).
  // Read DIRECTLY from chrome.storage — no SW wake on the translation path.
  if (state === run && run.active) {
    try {
      const stored = await new Promise<Record<string, unknown>>((resolve) =>
        chrome.storage.local.get(['glossaries', 'preferences'], (r) => resolve(r ?? {}))
      );
      if (state !== run || !run.active) return;
      const prefs = (stored.preferences ?? {}) as {
        activeGlossaryId?: string | null;
      };
      const glossaries = (stored.glossaries ?? []) as Glossary[];
      const active = glossaries.find((g) => g.id === (run.glossaryId ?? prefs.activeGlossaryId));
      if (active?.entries?.length) {
        state.glossary = active.entries;
      }
    } catch {
      // glossary optional — continue without it
    }
  }

  // gtx-compatible gateway override (self-hosted MT / e2e mock) — read from
  // the user's own storage, never from page data. UNCONDITIONAL: must be
  // refreshed even when the glossary is cached (per-frame closures).
  try {
    const stored2 = await new Promise<Record<string, unknown>>((resolve) =>
      chrome.storage.local.get('preferences', (r) => resolve(r ?? {}))
    );
    if (state !== run || !run.active) return;
    const gw2 = (stored2.preferences ?? {}) as Partial<UserPreferences>;
    const config = gw2.engineConfigs?.[state.engine];
    state.engineConfig = { endpoint: config?.endpoint, batchSize: translationBatchSize(config?.batchSize) };
    run.autoTerms = gw2.autoTerms !== false;
    run.hasFallback = gw2.fallbackEngines?.some(id => id !== run.engine && !gw2.hiddenEngines?.includes(id)) ?? false;
    if (gw2.pageCache !== false && !site?.chat && !chrome.extension?.inIncognitoContext && crypto.subtle) {
      run.cacheScope = await digest([location.origin, run.engine, config?.endpoint, config?.model, config?.temperature,
        run.sourceLang, run.targetLang, run.displayMode, run.glossary, gw2.aiExpert, gw2.customPrompt, run.autoTerms]);
    }
  } catch {
    // endpoint override optional
  }

  if (state !== run || !run.active) return;
  startMutationObserver();
  const segments = collectSegments();
  for (const seg of segments) {
    state.segments.set(seg.id, seg);
  }

  console.log(`[IT] Translating ${segments.length} segments (viewport-priority)`);
  enqueueByViewportPriority(segments);
  run.initializing = false;
  await processQueue();
}

/**
 * 可視區優先排程：
 * 1. 當下視窗內（含前後 300px 緩衝）的段落 → 優先佇列，依垂直位置排序
 * 2. 其餘段落 → 延遲集合，交給 IntersectionObserver：
 *    - 捲動到它們時 → 插隊到佇列前端
 *    - 視窗段落全部完成後 → 背景接續翻譯（不需捲動）
 */
const VIEWPORT_MARGIN = 300;
/** Chat pages (Discord): group short messages into one newline-joined request. */
const CHAT_BATCH_MAX = 8;
const CHAT_BATCH_CHARS = 1200;

function isInViewport(el: Element, margin = VIEWPORT_MARGIN): boolean {
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return false;
  return (
    rect.bottom > -margin &&
    rect.top < window.innerHeight + margin &&
    rect.right > -margin &&
    rect.left < window.innerWidth + margin
  );
}

function prioritizeMenu(run: TranslationState): void {
  if (!site?.menu) return;
  const rank = (id: string) => Number(!menuLabels.has(run.segments.get(id)!.element));
  run.queue.sort((a, b) => rank(a) - rank(b));
}

function enqueueByViewportPriority(segments: PageTextSegment[]): void {
  if (!state) return;
  const visible: PageTextSegment[] = [];
  for (const seg of segments) {
    if (state.autoTerms) learnTerms(seg.text, state.counts, state.terms, state.glossary ?? []);
    if (isInViewport(seg.element)) {
      visible.push(seg);
    } else {
      state.deferred.add(seg.id);
    }
  }
  // 由上而下翻譯當下畫面
  const near = (s: PageTextSegment) => Number(s.bounds.bottom <= 0 || s.bounds.top >= window.innerHeight);
  visible.sort((a, b) => near(a) - near(b) || a.bounds.top - b.bounds.top);
  for (const seg of visible) {
    state.deferred.delete(seg.id);
    state.queue.push(seg.id);
  }
  if (visible.length) prioritizeMenu(state);
  // 延遲段落：進入視窗時插隊
  ensureIntersectionObserver();
  for (const seg of segments) {
    if (state.deferred.has(seg.id) && seg.element.isConnected) {
      state.intersectionObserver?.observe(seg.element);
    }
  }
}

function ensureIntersectionObserver(): void {
  if (!state || state.intersectionObserver) return;
  state.intersectionObserver = new IntersectionObserver(
    (entries) => {
      if (!state?.active) return;
      const promoted: string[] = [];
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const id = (entry.target as HTMLElement).dataset.itId;
        if (id && state.deferred.has(id)) {
          state.deferred.delete(id);
          state.intersectionObserver?.unobserve(entry.target);
          if (!state.queue.includes(id)) promoted.push(id);
        }
      }
      if (promoted.length) {
        state.queue.unshift(...promoted);
        prioritizeMenu(state);
        void processQueue();
      }
    },
    { rootMargin: `${VIEWPORT_MARGIN}px 0px ${VIEWPORT_MARGIN}px 0px` }
  );
}

/**
 * 視窗段落全部完成後，背景接續翻譯其餘延遲段落（不需捲動）。
 *
 * 按閱讀進度（onDemand）時不預先翻譯整頁：畫面外的段落維持延遲，
 * 只有捲動到它們時才送出。長文／論壇／無限捲動頁面可省下大量請求。
 */
function promoteDeferredIfIdle(): void {
  if (!state || state.onDemand || state.deferred.size === 0) return;
  if (state.queue.length > 0) return;
  // Keep the rest observed: a jump down the page must still promote it.
  for (const id of state.deferred) {
    state.deferred.delete(id);
    state.intersectionObserver?.unobserve(state.segments.get(id)?.element ?? document.body);
    state.queue.push(id);
    if (state.queue.length >= 8) break;
  }
}

function resolveDisplayMode(
  requested: TranslatePagePayload['displayMode'],
  showOriginal: boolean
): 'side-by-side' | 'inline' | 'replace' | 'tooltip' {
  const mode = requested ?? 'replace';
  // "同時顯示原文" off means only the translation is visible, no matter which
  // rendering mode was chosen. Normalising here keeps every downstream branch
  // (apply/remove/restore) consistent.
  return showOriginal ? mode : 'replace';
}

function createInitialState(payload: TranslatePagePayload): TranslationState {
  const showOriginal = payload.showOriginal ?? true;
  return {
    abort: new AbortController(),
    active: false,
    targetLang: payload.targetLang,
    sourceLang: payload.sourceLang ?? 'auto',
    engine: payload.engine,
    engineConfig: payload.engineConfig,
    displayMode: resolveDisplayMode(payload.displayMode, showOriginal),
    showOriginal,
    scope: payload.scope ?? 'all',
    selector: payload.selector,
    glossaryId: payload.glossaryId,
    aiContext: payload.aiContext === true,
    autoTerms: false,
    terms: new Set(),
    counts: new Map(),
    route: location.pathname,
    hasFallback: false,
    onDemand: payload.onDemand === true,
    segments: new Map(),
    translatedCount: 0,
    pendingBatches: new Map(),
    failed: new Map(),
    engines: new Set(),
    usedFallback: false,
    initializing: true,
    queue: [],
    processing: false,
    deferred: new Set(),
  };
}

async function processQueue(): Promise<void> {
  if (!state || state.processing) return;
  const run = state;
  run.processing = true;

  try {
    const google = run.engine === 'google';
    const size = translationBatchSize(run.engineConfig?.batchSize);
    const chatGoogle = google && !!site?.chat;
    // Google wants ONE text per request (sentence alignment). Chat sites are
    // the exception: short messages are grouped into one newline-joined
    // request so Discord needs a handful of calls instead of one per message.
    // When Google is rate-limiting us we fall back to Bing, which is happy
    // with several texts per message — so batch normally and cap total
    // in-flight requests at ~24.
    const parallelism = google ? Math.min(20, size) : 1;
    let slots = parallelism;
    let fast = 0;
    const workers: Promise<void>[] = [];
    let running = 0;
    const worker = async () => {
      running++;
      let completed = 0;
      while (state === run && run.active) {
        promoteDeferredIfIdle();
        if (!run.queue.length) break;
        const cooling = google && googleCooldownMs() > 0;
        const take = google && !cooling
          ? (chatGoogle ? Math.min(size, CHAT_BATCH_MAX) : 1)
          : Math.min(size, Math.max(1, Math.ceil(24 / parallelism)));
        let batchSize = take;
        if (chatGoogle) {
          // Keep a joined chat request small enough that Google keeps every
          // line separate; always send at least the first queued message.
          let chars = 0;
          batchSize = 0;
          while (batchSize < take && batchSize < run.queue.length) {
            const length = run.segments.get(run.queue[batchSize])?.text.length ?? 0;
            if (batchSize > 0 && chars + length > CHAT_BATCH_CHARS) break;
            chars += length;
            batchSize++;
          }
          batchSize = Math.max(1, batchSize);
        } else if (!google && run.aiContext) {
          batchSize = 1;
          let length = run.segments.get(run.queue[0])?.text.length ?? 0;
          while (batchSize < Math.min(take, run.queue.length)) {
            length += run.segments.get(run.queue[batchSize])?.text.length ?? 0;
            if (length > 2500) break;
            batchSize++;
          }
        }
        // Keep sidebar labels independent of slow chat retries.
        if (site?.menu && menuLabels.has(run.segments.get(run.queue[0])!.element)) {
          const firstChat = run.queue.slice(0, batchSize).findIndex(id => !menuLabels.has(run.segments.get(id)!.element));
          if (firstChat > 0) batchSize = firstChat;
        }
        const batch = run.queue.splice(0, batchSize)
          .map(id => run.segments.get(id))
          .filter((s): s is PageTextSegment => !!s && isElementVisible(s.element));
        if (batch.length) {
          const start = performance.now();
          await translateBatch(batch);
          if (google && !cooling && (googleCooldownMs() || performance.now() - start > 4000)) {
            slots = Math.max(1, Math.floor(slots / 2));
            fast = 0;
          } else if (google && slots < parallelism && performance.now() - start < 1200 && ++fast >= 4) {
            fast = 0;
            slots++;
          }
        }
        if (running > slots) break;
        if (running < slots && run.queue.length && state === run && run.active) workers.push(worker());
        // Cached results still yield so scrolling and cancellation stay responsive.
        if (++completed % 8 === 0) await new Promise(r => setTimeout(r, 0));
      }
      running--;
    };
    // Google 逐段送出（避免句子配對錯位），所以「每批段數」對它等於
    // 同時請求數；上限 20 避免免費端點一次湧入過多請求。
    for (let i = 0; i < parallelism; i++) workers.push(worker());
    for (const task of workers) await task;
  } finally {
    run.processing = false;
    if (state === run) publishStatus();
  }
}

/**
 * Direct Google fetch from the content script.
 * Removes the background round-trip (SW wake, message channel) from the
 * primary free-engine flow. One request per text; each text translated
 * individually so Google's sentence pairing can never desync the mapping.
 *
 * NOTE on terminology: glossary terms are pre-protected by the CALLER via
 * PUA-wrapped placeholder tokens (see translateBatch) — a plain-language
 * experiment proved [[0]]/alnum tokens get rejected by Google and pre-inserted
 * CJK terms get partially rewritten, while PUA-wrapped digits survive.
 */
const GOOGLE_GTX_URL = 'https://translate.googleapis.com/translate_a/single';

// Placeholder alphabet, all in the Private Use Area:
//
//   \uE000 + <node index char>        (+ optional \uE001)   node markers
//   \uE000 + <hi char><lo char>       (+ optional \uE001)   glossary slots
//
// The index lives in a PUA codepoint, NEVER in ASCII digits. Real Google drops
// the closing \uE001 but keeps printable characters, so the old numeric format
// (\uE00010000\uE001) came back as "\uE00010000\uE000" — the digits leaked into
// the page ("10000 辦公室生產力", or "我們有 10001 張" replacing the real number).
// With PUA-only indices a dropped token leaves nothing visible behind.
const NODE_MARK_BASE = 0xE200;      // one char, up to 0xF8FF → 5887 nodes/block
const GLOSSARY_MARK_BASE = 0xE100;  // two chars of 0x100 → 65536 slots
const GLOSSARY_MARK_RADIX = 0x100;

const nodeMarker = (i: number) => '\uE000' + String.fromCharCode(NODE_MARK_BASE + i) + '\uE001';
const glossaryMarker = (i: number) =>
  '\uE000' +
  String.fromCharCode(GLOSSARY_MARK_BASE + Math.floor(i / GLOSSARY_MARK_RADIX)) +
  String.fromCharCode(GLOSSARY_MARK_BASE + (i % GLOSSARY_MARK_RADIX)) +
  '\uE001';

/** Engines that pass PUA marker tokens through untouched (machine translation).
 *  NVIDIA/Riva 未列入：marker 穿透性未經實測驗證，保守走非 marker 路徑。 */
const MARKER_SAFE_ENGINES = new Set(['google', 'bing', 'youdao']);

/**
 * Split a marker-wrapped translation back into one chunk per text node.
 *
 * Tolerant on purpose: Google usually returns `\uE000<idx>` with the trailing
 * `\uE001` replaced or dropped, and may duplicate the index char. Any residual
 * PUA characters are stripped from the chunk before it reaches the page.
 * Reject partial or reordered mappings before writing any node.
 */
function splitNodeMarkers(restored: string, expected: number): Map<number, string> | null {
  const chunks = new Map<number, string>();
  const pieces = restored.split(/(\uE000[\uE200-\uF8FF]\uE001?)/);
  let pendingIdx: number | null = null;
  let preamble = '';
  for (const piece of pieces) {
    const mm = piece.match(/^\uE000([\uE200-\uF8FF])\uE001?$/);
    if (mm) {
      pendingIdx = mm[1].charCodeAt(0) - NODE_MARK_BASE;
      if (pendingIdx !== chunks.size || pendingIdx >= expected) return null;
      continue;
    }
    if (pendingIdx !== null) {
      // Engine prefix belongs with the first chunk — merge so nothing is lost.
      const text = stripPrivateUse(preamble + piece).trim();
      if (!text) return null;
      chunks.set(pendingIdx, text);
      preamble = '';
      pendingIdx = null;
    } else if (chunks.size === 0 && pieces[0] === piece) {
      preamble = stripPrivateUse(piece);
    }
  }
  return chunks.size === expected ? chunks : null;
}

async function directGoogleTranslate(
  texts: string[],
  targetLang: LanguageCode,
  sourceLang: LanguageCode,
  baseUrl: string | undefined,
  signal: AbortSignal
): Promise<string[]> {
  const endpoint = baseUrl ?? GOOGLE_GTX_URL;
  return Promise.all(texts.map(text => translateGoogleText(text, sourceLang, targetLang, endpoint, signal)));
}

function batchContext(run: TranslationState, batch: PageTextSegment[]) {
  if (!run.aiContext || MARKER_SAFE_ENGINES.has(run.engine)) return undefined;
  const neighbor = (element: Element, direction: 'previousElementSibling' | 'nextElementSibling') => {
    let sibling = element[direction];
    if (sibling?.hasAttribute('data-it-translation-node')) sibling = sibling[direction];
    return sibling && isElementVisible(sibling)
      ? run.segments.get(sibling.getAttribute('data-it-id') ?? '') : undefined;
  };
  const before = neighbor(batch[0].element, 'previousElementSibling');
  const after = neighbor(batch[batch.length - 1].element, 'nextElementSibling');
  const earlier = before && neighbor(before.element, 'previousElementSibling');
  const memory = [earlier, before].filter(s => s?.translation)
    .map(s => `${s!.text.slice(-90)} → ${s!.translation!.slice(-100)}`).join('\n');
  return [memory && `Previous translations:\n${memory}`,
    nearbyTranslationContext(document.title, before?.text, after?.text)].filter(Boolean).join('\n').slice(0, 900);
}

async function translateBatch(batch: PageTextSegment[]): Promise<void> {
  if (!state) return;
  const run = state;
  const batchId = generateId('batch');
  run.pendingBatches.set(batchId, batch.length);
  publishStatus();

  // Mark as loading
  for (const seg of batch) {
    seg.element.setAttribute('data-it-translated', 'loading');
    seg.element.setAttribute('data-it-batch', batchId);
  }

  // Build request sources. Replace mode uses PER-NODE marker-wrapped sources:
  // each accepted text node is wrapped with a PUA-index marker, and glossary
  // terms get PUA-index slots. Both index ranges are disjoint, so one pass
  // restores terminology and the next splits per node. The indices are never
  // ASCII digits — see the comment above nodeMarker.
  const phMap = new Map<number, string>();
  const phG = glossaryMarker;
  const phN = nodeMarker;
  const nodeMaps: Array<Map<number, Text> | null> = [];
  const originals = batch.map(seg => seg.nodes?.map(n => n.data) ?? []);
  const context = batchContext(run, batch);
  const keepTerms = [...run.terms].filter(term => batch.some(s => s.text.includes(term))).slice(0, 32);
  const dictionary = [...(run.glossary ?? []), ...keepTerms.map(source =>
    ({ source, target: source, caseSensitive: true, matchWholeWord: true }))];
  const protect = (text: string) => {
    for (const entry of dictionary) {
      const re = glossaryTermRegex(entry);
      if (!re.test(text)) continue;
      const idx = phMap.size;
      phMap.set(idx, entry.target);
      text = text.replace(re, phG(idx));
    }
    return text;
  };
  const priority = batch.some(s => isInViewport(s.element, 0)) ? 1
    : batch.some(s => isInViewport(s.element)) ? 2 : 3;

  const chat = !!site?.chat;
  const sources = batch.map((seg) => {
    if (chat) {
      // Chat messages are translated as ONE plain line. The free Google
      // endpoint drops or duplicates PUA node markers on normal chat-length
      // text; that triggered a slow sequential per-node repair loop. For
      // replace mode, a single-node message can still swap that node in
      // place; multi-node messages (bold/links) fall back to inline append.
      const node = run.displayMode === 'replace' && seg.nodes?.length === 1 ? seg.nodes[0] : null;
      nodeMaps.push(node ? new Map<number, Text>([[0, node]]) : null);
      return protect(seg.text.replace(/\s+/g, ' ').trim());
    }
    const useNodes = run.displayMode === 'replace' && seg.nodes && seg.nodes.length > 0;
    if (useNodes) {
      const map = new Map<number, Text>();
      const parts = seg.nodes!.map((n, ni) => {
        const t = protect(stripPrivateUse(n.textContent ?? ''));
        map.set(ni, n);
        return phN(ni) + ' ' + t;
      });
      nodeMaps.push(map);
      return parts.join(' ');
    }
    nodeMaps.push(null);
    return protect(seg.text);
  });

  try {
    const translations: Array<string | null> = new Array(batch.length).fill(null);
    let directTranslatedAny = false;
    let actualEngine = run.engine;
    const perNodeTranslations: Array<Map<number, string> | null> = new Array(batch.length).fill(null);
    const keys = run.cacheScope ? await Promise.all(batch.map((seg, i) =>
      digest([run.cacheScope, originals[i], seg.text, context, keepTerms.filter(t => seg.text.includes(t))]))).catch(() => []) : [];
    const hits = await readCachedPages(keys).catch(() => []);
    if (state !== run || !run.active) return;
    const missing: number[] = [];
    batch.forEach((seg, i) => {
      const parts = hits[i];
      if (!parts || parts.length !== (nodeMaps[i]?.size ?? 1) || qualityIssue(seg.text, parts.join(' '), run.targetLang)) {
        missing.push(i);
      } else if (nodeMaps[i]) {
        perNodeTranslations[i] = new Map(parts.map((part, j) => [j, part]));
      } else translations[i] = parts[0];
    });

    // Primary path: free Google engine translates DIRECTLY from this page —
    // no service-worker round-trip, nothing to wake up, no channel to break.
    // Skipped while Google is rate-limiting this IP (direct 429 → fallback).
    const googleCooling = state.engine === 'google' && googleCooldownMs() > 0;
    if (missing.length && state.engine === 'google' && !googleCooling) {
      try {
        // Terminology slots come back as PUA index chars (Google keeps those
        // even when it rewrites the trailing \uE001), so no digits can leak.
        // Node markers use a disjoint range and survive this pass untouched.
        const glossaryRestore = (out: string) =>
          out.replace(
            /\uE000([\uE100-\uE1FF])([\uE100-\uE1FF])\uE001?/g,
            (_full, hi: string, lo: string) => {
              const idx =
                (hi.charCodeAt(0) - GLOSSARY_MARK_BASE) * GLOSSARY_MARK_RADIX +
                (lo.charCodeAt(0) - GLOSSARY_MARK_BASE);
              return phMap.get(idx) ?? '';
            }
          );
        const endpoint = state.engineConfig?.endpoint ?? GOOGLE_GTX_URL;

        if (chat) {
          // Chat: request all queued messages as newline-separated lines in
          // ONE call. Validated 1:1 by line count; if the endpoint mangles the
          // line split, retry the lines in parallel individually. A line that
          // still fails quality is left null for the background retry below.
          const lines = missing.map(i => sources[i]);
          let outs: string[];
          if (lines.length === 1) {
            outs = [await translateGoogleText(lines[0], run.sourceLang, run.targetLang, endpoint, run.abort.signal)];
          } else {
            const all = await translateGoogleText(lines.join('\n'), run.sourceLang, run.targetLang, endpoint, run.abort.signal);
            if (state !== run || !run.active) return;
            const split = all.replace(/\r/g, '').split('\n');
            if (split.length === lines.length && split.every(line => line.trim())) {
              outs = split;
            } else {
              outs = await Promise.all(lines.map(line =>
                translateGoogleText(line, run.sourceLang, run.targetLang, endpoint, run.abort.signal)));
            }
          }
          if (state !== run || !run.active) return;

          const failedLines = new Set<number>();
          for (const [position, out] of outs.entries()) {
            const bi = missing[position];
            const seg = batch[bi];
            const restored = stripPrivateUse(glossaryRestore(out)).trim();
            if (!restored || qualityIssue(seg.text, restored, run.targetLang)) {
              failedLines.add(position);
              continue;
            }
            if (nodeMaps[bi]) perNodeTranslations[bi] = new Map([[0, restored]]);
            else translations[bi] = restored;
            directTranslatedAny = true;
          }
          if (failedLines.size && lines.length > 1) {
            // Retry only the lines that failed the quality gate, concurrently
            // so one bad line never turns a batch back into N serial RTTs.
            const positions = [...failedLines];
            const retried = await Promise.all(positions.map(position =>
              translateGoogleText(lines[position], run.sourceLang, run.targetLang, endpoint, run.abort.signal)
                .catch(() => '')));
            if (state !== run || !run.active) return;
            positions.forEach((position, k) => {
              const bi = missing[position];
              const seg = batch[bi];
              const text = stripPrivateUse(glossaryRestore(retried[k])).trim();
              if (!text || qualityIssue(seg.text, text, run.targetLang)) {
                translations[bi] = null;
                return;
              }
              if (nodeMaps[bi]) perNodeTranslations[bi] = new Map([[0, text]]);
              else translations[bi] = text;
              directTranslatedAny = true;
            });
          }
        } else {
          const raw = await directGoogleTranslate(
            missing.map(i => sources[i]),
            state.targetLang,
            state.sourceLang,
            state.engineConfig?.endpoint,
            run.abort.signal
          );
          if (state !== run || !run.active) return;

          for (const [position, out] of raw.entries()) {
            const bi = missing[position];
            const restored = glossaryRestore(out);
            const nodeMap = nodeMaps[bi];
            if (nodeMap) {
              // Replace mode: per-node split on the PUA index markers. If the
              // engine dropped them entirely, still SHOW the block translation
              // (appended) instead of silently leaving the paragraph untouched.
              const chunks = splitNodeMarkers(restored, nodeMap.size);
              if (chunks) {
                perNodeTranslations[bi] = chunks;
              } else {
                translations[bi] = stripPrivateUse(restored);
                // Keep direct retries on the same endpoint with the same
                // glossary. Sequential calls stay within this worker's slot.
                if (nodeMap.size > 1 && nodeMap.size <= 32) {
                  const pieces = sources[bi].split(/\uE000[\uE200-\uF8FF]\uE001 /).slice(1);
                  const repaired = new Map<number, string>();
                  for (const [i, piece] of pieces.entries()) {
                    const value = await translateGoogleText(piece.trim(), run.sourceLang, run.targetLang,
                      endpoint, run.abort.signal).catch(() => '');
                    if (state !== run || !run.active) return;
                    const text = stripPrivateUse(glossaryRestore(value)).trim();
                    if (!text) break;
                    repaired.set(i, text);
                  }
                  if (repaired.size === nodeMap.size) perNodeTranslations[bi] = repaired;
                }
              }
              directTranslatedAny = true;
            } else {
              translations[bi] = stripPrivateUse(restored);
              directTranslatedAny = true;
            }
          }
        }
      } catch (directError) {
        if (state !== run || !run.active) return;
        // The page cannot read a cross-origin 429, so the background decides
        // which engine takes over (it sees the real status).
        // By-design degradation (segment isolation + background fallback) —
        // logged at debug level so Chrome's extension error page stays clean.
        console.debug('[IT] direct fetch failed, falling back to background:', directError);
      }
    }

    // Fallback / paid engines: via background (host-permission fetch, API keys).
    // LLM engines get plain text (markers would confuse them); machine-
    // translation engines keep the per-node markers so replace mode can still
    // swap text nodes without destroying links.
    if (missing.length && !directTranslatedAny) {
      const useMarkers = !menuLabels.has(batch[0].element) && MARKER_SAFE_ENGINES.has(state.engine) && nodeMaps.some(Boolean);
      const response = await sendMessage<{
        ok: boolean;
        data?: { translations: string[]; engine?: EngineId };
        error?: { message: string };
      }>({
        type: 'TRANSLATE_BATCH',
        payload: {
          texts: useMarkers
            ? missing.map(bi => {
                const seg = batch[bi];
                const map = nodeMaps[bi];
                if (!map) return seg.text;
                return [...map.entries()]
                  .map(([ni, node]) => `${nodeMarker(ni)} ${stripPrivateUse(node.textContent ?? '')}`)
                  .join(' ');
              })
            : missing.map(i => batch[i].text),
          sourceLang: state.sourceLang,
          targetLang: state.targetLang,
          engine: state.engine,
          engineConfig: state.engineConfig,
          glossaryId: run.glossaryId,
          priority,
          context, keepTerms,
        },
      });
      if (state !== run || !run.active) return;

      if (!response.ok || !response.data) {
        throw new Error(response.error?.message ?? 'Translation failed');
      }
      actualEngine = response.data.engine ?? run.engine;
      response.data.translations.forEach((t, position) => {
        const bi = missing[position];
        if (bi === undefined) return;
        if (useMarkers && nodeMaps[bi]) {
          const chunks = splitNodeMarkers(String(t), nodeMaps[bi]!.size);
          if (chunks) {
            perNodeTranslations[bi] = chunks;
          } else {
            // Markers lost — fall back to whole-block inline append.
            translations[bi] = stripPrivateUse(String(t));
          }
        } else if (nodeMaps[bi]?.size === 1 && t?.trim()) {
          perNodeTranslations[bi] = new Map([[0, t]]);
        } else {
          translations[bi] = t;
        }
      });
    }

    // A damaged marker stream cannot safely identify links. Retry once with
    // independent plain texts; retain the inline fallback if recovery fails.
    for (const [bi, nodes] of nodeMaps.entries()) {
      if (directTranslatedAny || !nodes || perNodeTranslations[bi] || !translations[bi] ||
          !MARKER_SAFE_ENGINES.has(actualEngine) || nodes.size < 2 || nodes.size > 32) continue;
      const repair = await sendMessage<{ ok: boolean; data?: { translations: string[]; engine: EngineId } }>({
        type: 'TRANSLATE_BATCH',
        payload: { texts: originals[bi].map(stripPrivateUse), sourceLang: run.sourceLang,
          targetLang: run.targetLang, engine: actualEngine, glossaryId: run.glossaryId, priority },
      }).catch(() => null);
      if (state !== run || !run.active) return;
      const parts = repair?.ok && repair.data?.translations;
      if (parts && parts.length === nodes.size && parts.every(t => stripPrivateUse(t).trim())) {
        perNodeTranslations[bi] = new Map(parts.map((t, i) => [i, stripPrivateUse(t)]));
        actualEngine = repair!.data!.engine;
      }
    }

    const used = batch.map(() => run.engine);
    for (const i of missing) {
      used[i] = actualEngine;
      const seg = batch[i];
      if (run.segments.get(seg.id) !== seg || !seg.element.isConnected) continue;
      const parts = perNodeTranslations[i];
      let issue = qualityIssue(seg.text, parts ? [...parts.values()].join(' ') : translations[i] ?? '', run.targetLang);
      if (!issue) continue;
      // Do not resend a failed whole batch. Retry only this segment, then
      // allow the configured fallback chain to bypass the suspect engine.
      const texts = nodeMaps[i] && originals[i].length <= 32 ? originals[i].map(stripPrivateUse) : [seg.text];
      const attempts = missing.length > 1 || parts || directTranslatedAny ? [false] : [];
      if (run.hasFallback && actualEngine === run.engine) attempts.push(true);
      for (const fallback of attempts) {
        const reply = await sendMessage<{ ok: boolean; data?: { translations: string[]; engine: EngineId } }>({
          type: 'TRANSLATE_BATCH',
          payload: { texts, sourceLang: run.sourceLang, targetLang: run.targetLang,
            engine: actualEngine, glossaryId: run.glossaryId, context, keepTerms, priority,
            skipEngines: fallback ? [actualEngine] : [] },
        }).catch(() => null);
        if (state !== run || !run.active) return;
        if (!reply?.ok || !reply.data) break;
        const repaired = reply.data.translations.map(stripPrivateUse);
        if (repaired.length !== texts.length || repaired.some(t => !t.trim())) continue;
        issue = qualityIssue(seg.text, repaired.join(' '), run.targetLang);
        if (issue) continue;
        used[i] = reply.data.engine;
        perNodeTranslations[i] = nodeMaps[i]?.size === repaired.length
          ? new Map(repaired.map((text, j) => [j, text])) : null;
        translations[i] = repaired.join(' ');
        break;
      }
      if (issue) {
        perNodeTranslations[i] = null;
        translations[i] = null;
        run.failed.set(seg.id, issue);
      }
    }

    batch.forEach((seg, bi) => {
      if (run.segments.get(seg.id) !== seg || !seg.element.isConnected) return;
      const textNodes = nodeMaps[bi];
      const chunks = perNodeTranslations[bi];
      if (textNodes && [...textNodes].some(([i, node]) =>
          !seg.element.contains(node) || node.data !== originals[bi][i])) {
        seg.element.removeAttribute('data-it-translated');
        seg.element.removeAttribute('data-it-batch');
        return;
      }

      // Per-node path requires BOTH the node list and the marker-split
      // chunks. null chunks = the direct path failed and the background
      // fallback returned a whole-block translation — degrade to the
      // non-destructive inline append (links stay intact).
      if (textNodes && chunks) {
        let any = false;
        let joined = '';
        chunks.forEach((chunkTextRaw, ni) => {
          const chunkText = chunkTextRaw.trim();
          const node = textNodes.get(ni);
          if (chunkText && node) {
            // Preserve the whitespace the original text node contributed at its
            // edges: chunks are trimmed so inline elements would otherwise glue
            // together ("We have <b>2978</b> free" → "We have2978free").
            const original = node.data;
            const written =
              (/^\s/.test(original) ? ' ' : '') +
              chunkText +
              (/\s$/.test(original) ? ' ' : '');
            // Remember exactly what replace mode overwrote, per text node.
            // Toggle-off restores these strings in place instead of re-rendering
            // a block-level innerHTML snapshot taken before translation began.
            const entry = seg.nodeRestores?.find((r) => r.node === node);
            if (entry) {
              entry.written = written;
            } else {
              (seg.nodeRestores ??= []).push({
                node,
                original,
                written,
              });
            }
            node.textContent = written;
            joined += (joined ? ' ' : '') + chunkText;
            any = true;
          }
        });
        if (any) {
          seg.isTranslated = true;
          seg.translation = joined;
          seg.element.setAttribute('data-it-translated', 'true');
          seg.element.removeAttribute('data-it-batch');
          state!.translatedCount++;
        } else {
          seg.element.removeAttribute('data-it-translated');
          seg.element.removeAttribute('data-it-batch');
        }
        return;
      }

      const translated = translations[bi]?.trim();
      if (translated) {
        // Fallback path returned a whole-block translation: in replace mode
        // degrade to inline append — non-destructive, links stay intact.
        const forceInline = state!.displayMode === 'replace' ? 'inline' : undefined;
        applyTranslation(seg, translated, forceInline);
        seg.isTranslated = true;
        seg.translation = translated;
        state!.translatedCount++;
      } else {
        seg.element.removeAttribute('data-it-translated');
        seg.element.removeAttribute('data-it-batch');
      }
    });

    for (const [i, seg] of batch.entries()) {
      if (run.segments.get(seg.id) !== seg || !seg.element.isConnected) continue;
      if (seg.isTranslated) {
        run.failed.delete(seg.id);
        run.engines.add(used[i]);
        if (used[i] !== run.engine) run.usedFallback = true;
        else if (keys[i] && missing.includes(i) && (!nodeMaps[i] || perNodeTranslations[i])) {
          const parts = perNodeTranslations[i] ? [...perNodeTranslations[i]!.values()] : [seg.translation!];
          void saveCachedPage(keys[i], parts).catch(() => {});
        }
      } else if (!run.failed.has(seg.id)) {
        run.failed.set(seg.id, '翻譯引擎未回傳此段譯文');
      }
    }
  } catch (error) {
    if (state !== run || !run.active) return;
    console.error('[IT] Batch translation failed:', error);
    for (const seg of batch) {
      if (run.segments.get(seg.id) !== seg || seg.isTranslated || !seg.element.isConnected) continue;
      run.failed.set(seg.id, (error as Error)?.message ?? '翻譯失敗');
      seg.element.removeAttribute('data-it-translated');
      seg.element.removeAttribute('data-it-batch');
    }
  } finally {
    run.pendingBatches.delete(batchId);
    if (state === run && run.active) publishStatus();
  }
}

async function retryFailedSegments(engine?: EngineId): Promise<void> {
  const run = state;
  if (!run?.active || run.processing || run.initializing || !run.failed.size) return;
  run.initializing = true;
  if (engine) run.engine = engine;
  run.cacheScope = undefined;
  publishStatus();
  try {
    const { preferences } = await chrome.storage.local.get('preferences');
    const config = preferences?.engineConfigs?.[run.engine] as EngineConfig | undefined;
    run.engineConfig = { endpoint: config?.endpoint, batchSize: translationBatchSize(config?.batchSize) };
  } catch {
    // Keep the run's configuration if preferences are temporarily unavailable.
  }
  if (state !== run || !run.active) return;
  run.initializing = false;
  for (const id of run.failed.keys()) {
    const seg = run.segments.get(id);
    if (seg?.element.isConnected && !seg.isTranslated && isElementVisible(seg.element)) run.queue.push(id);
  }
  setPill('loading');
  publishStatus();
  await processQueue();
}

function applyTranslation(seg: PageTextSegment, translated: string, forceMode?: 'inline'): void {
  const { element } = seg;
  const el = element as HTMLElement;
  const mode = forceMode ?? state!.displayMode;

  // Destructive modes (replace/tooltip) must NEVER touch blocks that contain
  // non-translatable elements — swapping textContent would destroy the page's
  // <script>/<code>/<pre> etc. In that case fall back to the non-destructive
  // inline append below.
  // Replace mode is handled per text node in translateBatch (markers keep the
  // link/bold structure), so it never reaches this function. Only the tooltip
  // mode mutates the element here; everything else appends a node.
  if (mode === 'tooltip') {
    const tooltipSafe =
      el.tagName !== 'BODY' &&
      el.tagName !== 'HTML' &&
      el.querySelector(NON_TRANSLATABLE_SELECTOR) === null;

    if (tooltipSafe) {
      // 懸停提示：original untouched; translation via native tooltip
      el.setAttribute('title', translated);
      el.setAttribute('data-it-translated', 'true');
      return;
    }
    // otherwise fall through to non-destructive inline append
  }

  // 行內跟隨 / 上下對照：inject a translation node adjacent to the original.
  // side-by-side (上下對照) always renders as its own block below the original
  // for readability; inline keeps inline elements on the same line.
  const isBlock = mode === 'side-by-side' ? true : isBlockElement(el);

  const translationEl = document.createElement(isBlock ? 'div' : 'span');
  translationEl.className = isBlock ? 'it-translation-block' : 'it-translation-inline';
  translationEl.setAttribute('data-it-translation-node', seg.id);
  translationEl.setAttribute('lang', state!.targetLang);
  translationEl.textContent = translated;

  if (isBlock) {
    el.appendChild(translationEl);
  } else {
    // Inline: append after element
    el.parentNode?.insertBefore(translationEl, el.nextSibling);
    el.setAttribute('data-it-inline-pair', seg.id);
  }

  el.setAttribute('data-it-translated', 'true');
}

function isBlockElement(el: Element): boolean {
  if (INLINE_TAGS.has(el.tagName)) {
    // Heuristic: if text is long, treat as block for readability
    const text = el.textContent ?? '';
    return text.length > 120;
  }
  const display = getComputedStyle(el).display;
  return display.startsWith('block') || display === 'list-item' || display === 'flex' || display === 'grid';
}

// ============ Remove Translation ============

function removeTranslation(): void {
  if (!state) return;

  // Restore only what translation itself changed.
  //
  // Replace mode used to re-render `seg.originalHtml` — an innerHTML snapshot
  // taken at collect time. That threw away everything the page did to the block
  // while the translation was running (SPA re-renders, counters, image swap,
  // attribute updates) and, because innerHTML clones nodes, silently detached
  // any listeners the page had attached in the meantime.
  //
  // Now each translated text node remembers the string it replaced, and removal
  // puts that string back in place. A node the page has edited since is left
  // alone: its newer value is authoritative.
  if (state.displayMode === 'replace') {
    for (const seg of state.segments.values()) {
      if (!seg.isTranslated || !seg.nodeRestores) continue;
      for (const { node, original, written } of seg.nodeRestores) {
        try {
          if (!node.isConnected) continue;
          if (node.data === written) node.data = original;
        } catch {
          // Node removed by the page (SPA) — nothing to restore
        }
      }
    }
  } else if (state.displayMode === 'tooltip') {
    for (const seg of state.segments.values()) {
      if (!seg.isTranslated) continue;
      try {
        (seg.element as HTMLElement).removeAttribute('title');
      } catch {
        // Element removed by the page (SPA) — nothing to restore
      }
    }
  }

  document.querySelectorAll('[data-it-translation-node]').forEach(el => el.remove());
  document.querySelectorAll('[data-it-translated]').forEach(el => {
    el.removeAttribute('data-it-translated');
    el.removeAttribute('data-it-batch');
    el.removeAttribute('data-it-id');
  });
  document.querySelectorAll('[data-it-inline-pair]').forEach(el => {
    el.removeAttribute('data-it-inline-pair');
  });
  for (const seg of state.segments.values()) seg.element.removeAttribute('data-it-id');

  state.mutationObserver?.disconnect();
  state.intersectionObserver?.disconnect();
  state.abort.abort();
  cancelGoogleRequests();
  state.deferred.clear();
  state.pendingBatches.clear();
  state.active = false;
  state.segments.clear();
  state.queue = [];
  state.translatedCount = 0;
  publishStatus();
}

function toggleTranslation(payload: TranslatePagePayload): void {
  if (state?.active) {
    removeTranslation();
    setPill('idle');
  } else {
    startPageTranslation(payload);
  }
}

function startPageTranslation(payload: TranslatePagePayload): void {
  if (payload.scope && payload.scope !== 'all' && window !== window.top) {
    removeTranslation();
    return;
  }
  setPill('loading');
  const pending = translatePage(payload);
  const run = state;
  void pending.then(() => {
    if (state === run) setPillDone();
  }).catch((error: Error) => {
    if (state === run && run?.active) {
      run.initializing = false;
      setPill('error', error.message);
      publishStatus();
    }
  });
}

// ============ Floating Pill (頁面即介面) ============
//
// The popup→message chain was the historical failure point of this extension.
// The pill makes translation work directly ON the page: no popup, no message
// round-trip for the primary action, and errors are visible on the page itself.

let pillEl: HTMLElement | null = null;
let pillBusy = false;

function removePill(): void {
  pillEl?.remove();
  pillEl = null;
  document.getElementById('it-pill-toast')?.remove();
}

function ensurePill(): HTMLElement {
  // Styles live in content/page.css (manifest CSS) — immune to page CSP.
  // Reuse an existing DOM pill: double injection (manifest + executeScript)
  // runs this twice with fresh closures, which would duplicate the button.
  const existing = document.getElementById('it-pill');
  if (existing) {
    pillEl = existing;
    return pillEl;
  }
  pillEl = document.createElement('button');
  pillEl.id = 'it-pill';
  pillEl.textContent = '譯';
  pillEl.title = '翻譯小助手：點擊切換雙語翻譯';
  pillEl.addEventListener('click', onPillClick);
  document.documentElement.appendChild(pillEl);
  return pillEl;
}

function setPill(state: 'idle' | 'loading' | 'done' | 'error', detail?: string): void {
  if (!pillEl || !pillEl.isConnected) return;
  pillEl.className = state === 'idle' ? '' : `it-${state}`;
  pillEl.title = detail
    ? `翻譯小助手：${detail}`
    : '翻譯小助手：點擊切換雙語翻譯';
  document.getElementById('it-pill-toast')?.remove();
  if (state === 'error' && detail) {
    const toast = document.createElement('div');
    toast.id = 'it-pill-toast';
    toast.textContent = detail;
    document.documentElement.appendChild(toast);
    setTimeout(() => toast.remove(), 6000);
  }
}

function setPillDone(status = pageStatus()): void {
  if (!status.active || status.busy) return;
  if (status.lastError) {
    setPill('error', `已翻 ${status.translatedCount} 段${status.failed ? `，${status.failed} 段失敗` : ''}：${status.lastError}`);
  } else {
    setPill('done', `已翻譯 ${status.translatedCount} 段`);
  }
}

async function onPillClick(): Promise<void> {
  if (pillBusy) return;
  pillBusy = true;
  try {
    if (state?.active) {
      setPill('idle');
      removeTranslation();
      return;
    }
    setPill('loading');

    // Read current settings at click time — options changes apply immediately
    const [stored, site] = await Promise.all([
      chrome.storage.local.get('preferences'), readSiteSettings(location.href),
    ]);
    if (!state?.active) startPageTranslation(pagePayload(stored.preferences, site));
  } catch (e) {
    setPill('error', (e as Error)?.message ?? '翻譯失敗');
  } finally {
    pillBusy = false;
  }
}

// ============ Dynamic Content (SPA support) ============

function startMutationObserver(): void {
  if (!state || state.mutationObserver) return;
  const run = state;

  const dirty = new Set<Element>();
  const removed = new Set<Element>();
  let scheduled = false;
  const watch = () => run.mutationObserver?.observe(document.body, {
    childList: true, characterData: true, subtree: true,
  });
  const scan = () => {
    scheduled = false;
    if (state !== run || !run.active) return;
    if (run.route !== location.pathname) {
      run.route = location.pathname;
      run.terms.clear();
      run.counts.clear();
    }
    const segments: PageTextSegment[] = [];
    // Ignore the writes that restore unchanged pieces of a modified block.
    run.mutationObserver?.disconnect();
    try {
      for (const el of [...removed, ...dirty]) {
        if (el.isConnected && !dirty.has(el)) continue;
        const id = el.getAttribute('data-it-id');
        if (!id) continue;
        const seg = run.segments.get(id);
        if (!seg || seg.element !== el) continue;
        for (const { node, original, written } of seg.nodeRestores ?? []) {
          if (el.contains(node) && node.data === written) node.data = original;
        }
        if (run.displayMode === 'tooltip' && el.getAttribute('title') === seg.translation) el.removeAttribute('title');
        el.querySelector(`[data-it-translation-node="${id}"]`)?.remove();
        if (el.nextElementSibling?.getAttribute('data-it-translation-node') === id) el.nextElementSibling.remove();
        for (const attr of ['data-it-id', 'data-it-translated', 'data-it-batch', 'data-it-inline-pair']) el.removeAttribute(attr);
        run.segments.delete(id);
        run.deferred.delete(id);
        run.failed.delete(id);
        run.intersectionObserver?.unobserve(el);
        if (seg.isTranslated) run.translatedCount--;
      }
      run.queue = run.queue.filter(id => run.segments.has(id));
      for (const el of dirty) {
        if (!el.isConnected) continue;
        for (const seg of collectSegments(el)) {
          run.segments.set(seg.id, seg);
          segments.push(seg);
        }
      }
    } finally {
      dirty.clear();
      removed.clear();
      watch();
    }
    enqueueByViewportPriority(segments);
    if (state.queue.length > 0) processQueue();
    publishStatus();
  };

  state.mutationObserver = new MutationObserver((mutations) => {
    if (state !== run || !run.active) return;
    for (const mutation of mutations) {
      const target = mutation.target instanceof Element ? mutation.target : mutation.target.parentElement;
      if (!target || target.closest(OWN_UI)) continue;
      const block = target.closest('[data-it-id]');
      if (mutation.type === 'characterData') {
        const seg = block && run.segments.get(block.getAttribute('data-it-id')!);
        if (seg?.nodeRestores?.some(r => r.node === mutation.target && r.written === r.node.data)) continue;
        dirty.add(block ?? target);
        continue;
      }
      for (const node of mutation.removedNodes) {
        if (node instanceof Element) {
          if (node.matches(OWN_UI)) continue;
          if (node.hasAttribute('data-it-id')) removed.add(node);
          node.querySelectorAll('[data-it-id]').forEach(el => removed.add(el));
        }
        if (block) dirty.add(block);
      }
      for (const node of mutation.addedNodes) {
        if (node instanceof Element && node.matches(OWN_UI)) continue;
        if (node instanceof Element || node.nodeType === Node.TEXT_NODE)
          dirty.add(block ?? (node instanceof Element ? node : target));
      }
    }
    if (!scheduled && (dirty.size || removed.size)) {
      scheduled = true;
      window.setTimeout(scan, 250);
    }
  });
  watch();
}

// ============ Selection Popup ============

let popupEl: HTMLElement | null = null;

/** BCP-47 hint for the browser's speech synthesiser. */
const SPEECH_LANGS: Partial<Record<LanguageCode, string>> = {
  'zh-TW': 'zh-TW', 'zh-CN': 'zh-CN', ja: 'ja-JP', ko: 'ko-KR', en: 'en-US',
  fr: 'fr-FR', de: 'de-DE', es: 'es-ES', ru: 'ru-RU', pt: 'pt-BR', th: 'th-TH',
  vi: 'vi-VN', id: 'id-ID', tr: 'tr-TR', pl: 'pl-PL', nl: 'nl-NL', sv: 'sv-SE',
  el: 'el-GR', he: 'he-IL',
};

function speechLang(language: LanguageCode | undefined): string | undefined {
  if (!language || language === 'auto') return undefined;
  return SPEECH_LANGS[language];
}

function speak(text: string, language: LanguageCode | undefined): void {
  if (typeof speechSynthesis === 'undefined' || !text.trim()) return;
  speechSynthesis.cancel();
  const utterance = new SpeechSynthesisUtterance(text);
  const voice = speechLang(language);
  if (voice) utterance.lang = voice;
  speechSynthesis.speak(utterance);
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

async function showSelectionPopup(text: string, rect: DOMRect): Promise<void> {
  removeSelectionPopup();

  const prefs = await getPrefs();
  const popup = document.createElement('div');
  popup.className = 'it-selection-popup';
  popupEl = popup;
  popup.innerHTML = `
    <button class="it-popup-close" aria-label="Close">×</button>
    <div class="it-popup-original">${escapeHtml(truncate(text, 200))}</div>
    <div class="it-popup-translation">${chrome.i18n.getMessage('translating') ?? 'Translating…'}</div>
    <div class="it-popup-actions"></div>
    <button class="it-popup-compare" type="button" hidden></button>
  `;

  // Position near selection
  const x = Math.min(rect.left + window.scrollX, window.innerWidth - 440);
  const y = rect.bottom + window.scrollY + 8;
  popup.style.left = `${x}px`;
  popup.style.top = `${y}px`;
  document.body.appendChild(popup);

  popup.querySelector('.it-popup-close')?.addEventListener('click', removeSelectionPopup);

  const actions = popup.querySelector('.it-popup-actions') as HTMLElement;
  const addAction = (label: string, title: string, action: () => void | Promise<void>) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'it-popup-action';
    button.textContent = label;
    button.title = title;
    button.addEventListener('click', () => void action());
    actions.append(button);
    return button;
  };

  if (typeof speechSynthesis !== 'undefined') addAction('🔊', '朗讀原文', () => speak(text, prefs?.sourceLanguage));
  addAction('📋', '複製譯文', async () => {
    const translated = popup.querySelector('.it-popup-translation')?.textContent ?? '';
    await copyText(translated);
  });
  addAction('⇄', '用另一個引擎比譯', () => void showComparison(text, prefs, popup));

  const updateActions = (translated: string) => {
    for (const button of actions.querySelectorAll<HTMLButtonElement>('.it-popup-action')) {
      if (button.textContent === '📋') button.disabled = !translated;
    }
  };

  try {
    const response = await sendMessage<{ ok: boolean; data?: { translations: Array<{ original: string; translated: string }> }; error?: { message: string } }>({
      type: 'TRANSLATE_TEXT',
      payload: {
        text,
        sourceLang: prefs?.sourceLanguage ?? 'auto',
        targetLang: prefs?.targetLanguage ?? 'zh-CN',
        engine: prefs?.defaultEngine ?? 'google',
      },
    });

    if (popup !== popupEl) return;
    if (response.ok && response.data) {
      const translated = response.data.translations[0]?.translated ?? '';
      const translationDiv = popup.querySelector('.it-popup-translation');
      if (translationDiv) {
        translationDiv.textContent = translated;
        translationDiv.classList.add('it-translated');
      }
      updateActions(translated);
      // Record history (fire and forget)
      sendMessage({
        type: 'RECORD_HISTORY',
        payload: {
          sourceText: text,
          translatedText: translated,
          sourceLang: 'auto',
          targetLang: prefs?.targetLanguage ?? 'zh-CN',
          engine: prefs?.defaultEngine ?? 'google',
        },
      }).catch(() => {});
    }
  } catch (error) {
    if (popup !== popupEl) return;
    const div = popup.querySelector('.it-popup-translation');
    if (div) {
      div.textContent = `Error: ${(error as Error).message}`;
      div.classList.add('it-translation-error');
    }
  }
}

/**
 * Second-engine comparison: only fires when the user clicks the button, so
 * the default划词 flow stays one request.
 */
async function showComparison(
  text: string,
  prefs: Awaited<ReturnType<typeof getPrefs>>,
  popup: HTMLElement,
): Promise<void> {
  const button = popup.querySelector('.it-popup-compare') as HTMLButtonElement;
  if (!(button instanceof HTMLButtonElement)) return;
  if (!button) return;
  if (!button.hidden) {
    button.hidden = true;
    button.textContent = '';
    return;
  }

  const engines = await new Promise<string[]>((resolve) => {
    chrome.storage.local.get(['preferences', 'glossaries'], (result) => {
      resolve(Object.keys(result.preferences?.engineConfigs ?? {}).filter(id => id !== prefs?.defaultEngine));
    });
  });
  const fallback = engines.find(engine => engine !== prefs?.defaultEngine) ?? engines[0];
  if (!fallback) {
    button.hidden = false;
    button.textContent = '尚未設定其他引擎';
    return;
  }

  button.hidden = false;
  button.disabled = true;
  button.textContent = '⋯';
  try {
    const response = await sendMessage<{ ok: boolean; data?: { translations: Array<{ translated: string }> }; error?: { message: string } }>({
      type: 'TRANSLATE_TEXT',
      payload: {
        text,
        sourceLang: prefs?.sourceLanguage ?? 'auto',
        targetLang: prefs?.targetLanguage ?? 'zh-CN',
        engine: fallback as EngineId,
      },
    });
    if (popup !== popupEl) return;
    button.disabled = false;
    button.textContent = response.ok && response.data?.translations[0]?.translated
      ? `${fallback}：${response.data.translations[0].translated}`
      : `✗ ${response.error?.message ?? '比譯失敗'}`;
  } catch (error) {
    if (popup !== popupEl) return;
    button.disabled = false;
    button.textContent = `✗ ${(error as Error).message}`;
  }
}

function removeSelectionPopup(): void {
  popupEl?.remove();
  popupEl = null;
}

function truncate(text: string, len: number): string {
  return text.length <= len ? text : text.slice(0, len) + '…';
}

async function getPrefs(): Promise<{
  targetLanguage?: LanguageCode;
  sourceLanguage?: LanguageCode;
  defaultEngine?: EngineId;
  translationDisplayMode?: 'side-by-side' | 'inline' | 'replace' | 'tooltip';
  showOriginalText?: boolean;
} | null> {
  try {
    const response = await sendMessage<{ ok: boolean; data?: Record<string, unknown> }>({ type: 'GET_PREFERENCES' });
    return response.ok ? response.data as never : null;
  } catch {
    return null;
  }
}

// ============ Event Listeners ============
//
// Double-injection guard: this script can be loaded both by the manifest
// (page load after extension install) and programmatically via
// chrome.scripting.executeScript (tab opened before install). Registering
// listeners twice would make TOGGLE_TRANSLATION fire twice (on→off).

interface PageWindow {
  __itPageBound?: boolean;
  __immersiveTranslator?: {
    isActive: () => boolean;
    getStats: () => { segments: number; translated: number };
  };
}

const w = window as unknown as PageWindow;

if (!isHtmlDocument(document)) {
  // SVG/XML/image documents: stay completely inert (no listeners, no DOM work)
} else if (!w.__itPageBound) {
  w.__itPageBound = true;

  document.addEventListener('mouseup', debounce(() => {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed) return;
    if (!selection.rangeCount) return;

    const text = selection.toString().trim();
    if (text.length < 2 || text.length > 2000) return;

    const range = selection.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    if (rect.width === 0) return;

    showSelectionPopup(text, rect);
  }, 400));

  document.addEventListener('click', (event) => {
    // Close popup on outside click
    if (popupEl && !popupEl.contains(event.target as Node)) {
      removeSelectionPopup();
    }
  }, true);

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') removeSelectionPopup();
  });

  // ============ Message Listener ============

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    switch (message.type) {
      case 'TOGGLE_TRANSLATION': {
        Promise.resolve()
          .then(() => toggleTranslation(message.payload))
          .then(
            () => sendResponse({ ok: true, data: { active: state?.active ?? false } }),
            (e) => sendResponse({ ok: false, error: { message: (e as Error)?.message, stack: (e as Error)?.stack?.slice(0, 500) } })
          );
        return true; // async response
      }

      case 'TRANSLATE_PAGE':
        startPageTranslation(message.payload);
        sendResponse({ ok: true, data: { active: state?.active ?? false } });
        break;

      case 'REMOVE_FRAME_TRANSLATIONS':
      case 'REMOVE_TRANSLATION':
        if (message.type === 'REMOVE_TRANSLATION' || window !== window.top) {
          removeTranslation();
          setPill('idle');
        }
        sendResponse({ ok: true });
        break;

      case 'GET_PAGE_STATUS':
        sendResponse({ ok: true, data: pageStatus() });
        break;

      case 'RETRY_PAGE_TRANSLATION':
        void retryFailedSegments(message.payload?.engine);
        sendResponse({ ok: true, data: pageStatus() });
        break;

      case 'PICK_PAGE_SECTION':
        if (window !== window.top) break;
        pickPageSection(selector => {
          void chrome.runtime.sendMessage({
            type: 'APPLY_PICKED_PAGE_SECTION', payload: { ...message.payload, scope: 'section', selector },
          }).catch(() => {});
        });
        sendResponse({ ok: true });
        break;

      case 'PING':
        sendResponse({ ok: true, data: 'page-content-script' });
        break;

      default:
        // Not ours. Other content scripts (video/pdf/epub/image) register
        // listeners on the same page; a synchronous response here would WIN
        // the race against their async ones — the IT_VIDEO_TOGGLE from the
        // side panel always came back {ok:false} because of this.
        break;
    }
    return false;
  });
}

// ============ Public API for other scripts ============

if (isHtmlDocument(document)) {
  w.__immersiveTranslator = {
    isActive: () => state?.active ?? false,
    getStats: () => ({
      segments: state?.segments.size ?? 0,
      translated: state?.translatedCount ?? 0,
    }),
  };

  // 頁面即介面：floating pill — translation works even if the popup is broken.
  // Top frame ONLY: all_frames:true also injects this script into every
  // iframe — one pill per iframe would litter the page with buttons.
  // 預設關閉：pill mounts only when prefs.showPill is on (user setting).
  // Read DIRECTLY from chrome.storage — no service-worker wake on page load.
  if (window.self === window.top) {
    // Popup windows (window.open with size features) have no browser toolbar,
    // so the action popup and side panel cannot be opened there. Force the
    // on-page pill in those windows or they have no translation trigger at all.
    // F11 fullscreen also hides toolbar.visible, but that is a normal window.
    let noToolbar = false;
    try {
      const fullscreen = (window as unknown as { fullScreen?: boolean }).fullScreen === true;
      noToolbar = window.toolbar?.visible === false && !fullscreen;
    } catch {
      // toolbar visibility unavailable — treat as a normal window
    }
    const mountPillByPref = () => {
      chrome.storage.local.get('preferences', (r) => {
        if (chrome.runtime.lastError) return;
        const p = (r?.preferences ?? {}) as { showPill?: boolean };
        if (noToolbar || p.showPill) ensurePill();
        else removePill();
      });
    };
    mountPillByPref();
    // Live toggle: options/popup changes apply without a page reload
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.preferences) mountPillByPref();
    });
  }
}
