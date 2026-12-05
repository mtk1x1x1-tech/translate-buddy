/**
 * Shared utility functions
 */

import type { LanguageCode, Language } from '../types';
import { SUPPORTED_LANGUAGES } from '../types';

// ============ ID Generation ============

export function generateId(prefix = ''): string {
  const timestamp = Date.now().toString(36);
  const random = Math.random().toString(36).slice(2, 10);
  return prefix ? `${prefix}_${timestamp}${random}` : `${timestamp}${random}`;
}

export function generateRequestId(): string {
  return generateId('req');
}

// ============ Language Helpers ============

export function getLanguage(code: LanguageCode): Language | undefined {
  return SUPPORTED_LANGUAGES.find(l => l.code === code);
}

export function getLanguageName(code: LanguageCode, native = false): string {
  const lang = getLanguage(code);
  return lang ? (native ? lang.nativeName : lang.name) : code;
}

export function isRtl(code: LanguageCode): boolean {
  return getLanguage(code)?.rtl ?? false;
}

export function normalizeLanguageCode(code: string): LanguageCode {
  const lower = code.toLowerCase();
  const direct = SUPPORTED_LANGUAGES.find(l => l.code.toLowerCase() === lower);
  if (direct) return direct.code;
  
  // Handle variants like "zh" → "zh-CN", "pt-BR" → "pt"
  const base = lower.split('-')[0];
  const match = SUPPORTED_LANGUAGES.find(l => l.code.split('-')[0] === base);
  if (match) return match.code;
  
  return 'auto';
}

export function detectBrowserLanguage(): LanguageCode {
  if (typeof navigator === 'undefined') return 'en';
  const lang = navigator.language || (navigator.languages?.[0] ?? 'en');
  return normalizeLanguageCode(lang);
}

// ============ Text Processing ============

export function countCharacters(text: string | string[]): number {
  if (Array.isArray(text)) return text.join('').length;
  return text.length;
}

export function truncateText(text: string, maxLength: number, suffix = '...'): string {
  if (text.length <= maxLength) return text;
  return text.slice(0, maxLength - suffix.length) + suffix;
}

export function isHtml(text: string): boolean {
  return /<[a-z][\s\S]*>/i.test(text);
}

export function stripHtml(html: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return doc.body.textContent || '';
}

/**
 * Escapes text for safe interpolation into HTML content AND attribute contexts.
 * Security note: textContent→innerHTML serialization does NOT escape quotes,
 * which previously allowed attribute injection in value="..." contexts.
 */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Strips Unicode Private Use Area characters (U+E000–U+F8FF) from page text.
 *
 * Security: these codepoints are our internal placeholder delimiters
 * (\uE000<index>\uE001). A hostile page could embed them in its own text to
 * spoof markers and desync the per-node translation split (content
 * confusion). Stripping at collect time makes our markers unforgeable.
 */
export function stripPrivateUse(text: string): string {
  return text.replace(/[\uE000-\uF8FF]/g, '');
}

/**
 * Strips stray PUA characters but KEEPS our own placeholder tokens.
 *
 * Token grammar (indexes are PUA codepoints, never ASCII digits):
 *   \uE000 + <0xE100..0xE1FF><0xE100..0xE1FF> [\uE001]   glossary slot
 *   \uE000 + <0xE200..0xF8FF>                [\uE001]   node marker
 *
 * Page text is already sanitised at collect time (see stripPrivateUse above),
 * so every well-formed token in a translation request was inserted by us.
 * Stripping them a second time in the service-worker Google engine broke
 * replace mode — the content script sends marker-wrapped per-node text over
 * TRANSLATE_BATCH, the engine dropped the markers, and the page could only
 * fall back to the non-destructive "append translation" path.
 *
 * Anything else in the PUA range is still removed, so a page cannot smuggle
 * arbitrary private-use characters through this path.
 */
export function stripPrivateUseExceptMarkers(text: string): string {
  const token = /\uE000(?:[\uE200-\uF8FF]|[\uE100-\uE1FF][\uE100-\uE1FF])\uE001?/g;
  const out: string[] = [];
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = token.exec(text))) {
    out.push(stripPrivateUse(text.slice(last, match.index)));
    out.push(match[0]);
    last = match.index + match[0].length;
  }
  out.push(stripPrivateUse(text.slice(last)));
  return out.join('');
}

/**
 * Builds the match regex for one glossary entry. CJK terms ignore \b word
 * boundaries (JS \b is ASCII-based and never matches between CJK characters).
 */
export function glossaryTermRegex(
  entry: { source: string; caseSensitive?: boolean; matchWholeWord?: boolean }
): RegExp {
  const escaped = entry.source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const hasCjk = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(entry.source);
  const flags = entry.caseSensitive ? 'g' : 'gi';
  return entry.matchWholeWord && !hasCjk
    ? new RegExp(`\\b${escaped}\\b`, flags)
    : new RegExp(escaped, flags);
}

/**
 * Applies glossary term replacements to translated output.
 * Shared by background engines AND content-script direct fetch so both paths
 * enforce identical terminology.
 */
export function applyGlossaryReplacements(
  text: string,
  glossary: Array<{ source: string; target: string; caseSensitive?: boolean; matchWholeWord?: boolean }> | undefined
): string {
  if (!glossary || glossary.length === 0) return text;
  let result = text;
  for (const entry of glossary) {
    result = result.replace(glossaryTermRegex(entry), entry.target);
  }
  return result;
}

export function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function splitSentences(text: string): string[] {
  return text.split(/(?<=[.!?。！？])\s+/).filter(s => s.trim().length > 0);
}

export function estimateTokens(text: string): number {
  // Rough estimate: 1 token ≈ 4 chars for English, 1-2 chars for CJK
  const cjkCount = (text.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
  const otherCount = text.length - cjkCount;
  return Math.ceil(cjkCount * 1.2 + otherCount / 4);
}

// ============ Text Similarity (for dedup) ============

export function similarity(a: string, b: string): number {
  const normalize = (s: string) => normalizeWhitespace(s.toLowerCase());
  const na = normalize(a);
  const nb = normalize(b);
  if (na === nb) return 1;
  if (na.length === 0 || nb.length === 0) return 0;
  
  // Jaccard similarity on character bigrams
  const bigrams = (s: string) => {
    const set = new Set<string>();
    for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
    return set;
  };
  
  const ga = bigrams(na);
  const gb = bigrams(nb);
  const intersection = new Set([...ga].filter(x => gb.has(x)));
  const union = new Set([...ga, ...gb]);
  
  return union.size === 0 ? 0 : intersection.size / union.size;
}

// ============ Debounce & Throttle ============

export function debounce<T extends (...args: unknown[]) => unknown>(
  fn: T,
  waitMs: number
): (...args: Parameters<T>) => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return (...args: Parameters<T>) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), waitMs);
  };
}

export function throttle<T extends (...args: unknown[]) => unknown>(
  fn: T,
  intervalMs: number
): (...args: Parameters<T>) => void {
  let lastRun = 0;
  return (...args: Parameters<T>) => {
    const now = Date.now();
    if (now - lastRun >= intervalMs) {
      lastRun = now;
      fn(...args);
    }
  };
}

// ============ Retry with Backoff ============

export interface RetryOptions {
  maxRetries?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  factor?: number;
  retryOn?: (error: unknown) => boolean;
}

export async function retry<T>(
  fn: () => Promise<T>,
  options: RetryOptions = {}
): Promise<T> {
  const {
    maxRetries = 3,
    initialDelayMs = 1000,
    maxDelayMs = 30000,
    factor = 2,
    retryOn = () => true,
  } = options;

  let lastError: unknown;
  let delay = initialDelayMs;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (attempt === maxRetries || !retryOn(error)) throw error;
      await sleep(delay);
      delay = Math.min(delay * factor, maxDelayMs);
    }
  }
  throw lastError;
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ============ Queue (for rate limiting) ============

export class RequestQueue {
  private queue: Array<() => Promise<void>> = [];
  private running = 0;
  private lastRequestTime = 0;

  constructor(
    private concurrency = 3,
    private minIntervalMs = 100
  ) {}

  async add<T>(fn: () => Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      this.queue.push(async () => {
        try {
          resolve(await fn());
        } catch (error) {
          reject(error);
        }
      });
      this.process();
    });
  }

  private async process(): Promise<void> {
    if (this.running >= this.concurrency || this.queue.length === 0) return;

    this.running++;
    const task = this.queue.shift()!;

    // Enforce minimum interval between requests
    const now = Date.now();
    const elapsed = now - this.lastRequestTime;
    if (elapsed < this.minIntervalMs) {
      await sleep(this.minIntervalMs - elapsed);
    }
    this.lastRequestTime = Date.now();

    try {
      await task();
    } finally {
      this.running--;
      this.process();
    }
  }

  get size(): number {
    return this.queue.length;
  }

  get pending(): number {
    return this.running;
  }

  clear(): void {
    this.queue = [];
  }
}

// ============ Semaphore (concurrent limit) ============

export class Semaphore {
  private permits: number;
  private waiters: Array<() => void> = [];

  constructor(permits: number) {
    this.permits = permits;
  }

  async acquire(): Promise<() => void> {
    return new Promise(resolve => {
      if (this.permits > 0) {
        this.permits--;
        resolve(() => this.release());
      } else {
        this.waiters.push(() => {
          this.permits--;
          resolve(() => this.release());
        });
      }
    });
  }

  private release(): void {
    this.permits++;
    const next = this.waiters.shift();
    if (next) next();
  }
}

// ============ URL & Domain Helpers ============

export function extractDomain(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

export function isDomainExcluded(url: string, excludedDomains: string[]): boolean {
  const domain = extractDomain(url);
  if (!domain) return false;
  return excludedDomains.some(excluded => {
    if (excluded.startsWith('*.')) {
      return domain.endsWith(excluded.slice(1)) || domain === excluded.slice(2);
    }
    return domain === excluded || domain.endsWith('.' + excluded);
  });
}

export function isDomainIncluded(url: string, includedDomains: string[]): boolean {
  if (includedDomains.length === 0) return true; // No allowlist = all allowed
  const domain = extractDomain(url);
  if (!domain) return false;
  return includedDomains.some(included => {
    if (included.startsWith('*.')) {
      return domain.endsWith(included.slice(1)) || domain === included.slice(2);
    }
    return domain === included || domain.endsWith('.' + included);
  });
}

// ============ Time Formatting ============

export function formatTimestamp(timestamp: number): string {
  const date = new Date(timestamp);
  const now = Date.now();
  const diff = now - timestamp;

  const minute = 60 * 1000;
  const hour = 60 * minute;
  const day = 24 * hour;

  if (diff < minute) return 'just now';
  if (diff < hour) return `${Math.floor(diff / minute)}m ago`;
  if (diff < day) return `${Math.floor(diff / hour)}h ago`;
  if (diff < 7 * day) return `${Math.floor(diff / day)}d ago`;

  return date.toLocaleDateString();
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60000)}m ${Math.floor((ms % 60000) / 1000)}s`;
}

// ============ Number Formatting ============

export function formatNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return n.toString();
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1_073_741_824) return `${(bytes / 1_073_741_824).toFixed(2)}GB`;
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(2)}MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(2)}KB`;
  return `${bytes}B`;
}

// ============ Clipboard ============

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Fallback for content script context
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      const success = document.execCommand('copy');
      textarea.remove();
      return success;
    } catch {
      return false;
    }
  }
}

// ============ Download Helper ============

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function downloadText(text: string, filename: string, mime = 'text/plain'): void {
  downloadBlob(new Blob([text], { type: `${mime};charset=utf-8` }), filename);
}

// ============ Message Passing Helper ============

export async function sendMessage<T = unknown>(
  message: Record<string, unknown>,
  timeoutMs = 30000
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Message timeout')), timeoutMs);
    chrome.runtime.sendMessage(message, (response) => {
      clearTimeout(timer);
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else {
        resolve(response as T);
      }
    });
  });
}

// ============ Validation ============

export function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export function isValidUrl(url: string): boolean {
  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
}

export function isValidApiKey(key: string, engine: string): boolean {
  if (!key || key.length < 8) return false;
  switch (engine) {
    case 'deepl':
      return /^[a-f0-9-]{32}(:fx)?$/.test(key);
    case 'openai':
      return key.startsWith('sk-');
    case 'anthropic':
      return key.startsWith('sk-ant-');
    case 'gemini':
      return key.startsWith('AIza');
    default:
      return true;
  }
}

// ============ CSS Helpers ============

export function injectStyle(id: string, css: string): void {
  if (document.getElementById(id)) return;
  const style = document.createElement('style');
  style.id = id;
  style.textContent = css;
  document.head.appendChild(style);
}

// ============ DOM Helpers ============

export function waitForElement<T extends Element = Element>(
  selector: string,
  timeoutMs = 10000,
  root: ParentNode = document
): Promise<T | null> {
  return new Promise(resolve => {
    const existing = root.querySelector<T>(selector);
    if (existing) return resolve(existing);

    const observer = new MutationObserver(() => {
      const el = root.querySelector<T>(selector);
      if (el) {
        observer.disconnect();
        clearTimeout(timer);
        resolve(el);
      }
    });

    const timer = setTimeout(() => {
      observer.disconnect();
      resolve(null);
    }, timeoutMs);

    observer.observe(root === document ? document.documentElement : root, {
      childList: true,
      subtree: true,
    });
  });
}

export function isElementVisible(el: Element): boolean {
  if (!(el instanceof HTMLElement)) return true;
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return false;
  const style = getComputedStyle(el);
  return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
}

// ============ Storage version safe JSON ============

export function safeJsonParse<T>(json: string, fallback: T): T {
  try {
    return JSON.parse(json) as T;
  } catch {
    return fallback;
  }
}

// ============ Content-script feature flags ============

/**
 * Reads a boolean preference straight from chrome.storage so a content
 * script can decide whether to activate WITHOUT waking the service worker.
 */
export async function readBooleanPreference(key: string, fallback = true): Promise<boolean> {
  try {
    const stored = await new Promise<Record<string, unknown>>((resolve) =>
      chrome.storage.local.get(['preferences'], (result) => resolve(result ?? {}))
    );
    const prefs = stored.preferences as Record<string, unknown> | undefined;
    const value = prefs?.[key];
    return typeof value === 'boolean' ? value : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Subscribes to a boolean feature flag. Fires only when that flag actually
 * changes, so a content script can remove its UI the moment the user
 * disables the feature in the options page.
 */
export function onBooleanPreferenceChange(key: string, callback: (enabled: boolean) => void): void {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.preferences) return;
    const oldPrefs = (changes.preferences.oldValue ?? {}) as Record<string, unknown>;
    const newPrefs = (changes.preferences.newValue ?? {}) as Record<string, unknown>;
    const before = oldPrefs[key];
    const after = newPrefs[key];
    if (before !== after) callback(after !== false);
  });
}