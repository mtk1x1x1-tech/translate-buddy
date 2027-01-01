/**
 * TinyASR 模型解析（純邏輯，無 DOM／Chrome 依賴，可單元測試）。
 *
 * 規則出自官方 INTEGRATION.md（dkaraush/tinyasr，Apache-2.0）：
 * - models.json 每條目：{ languages, model, version }；version 是「可讀此檔的
 *   最低函式庫版本」。
 * - 對每個語言碼，取 version ≤ 函式庫版本、且 version 最高的條目；
 *   同 version 時「先出現的條目勝出」。逐碼解析（新版本可能重新分組語言）。
 * - 語言碼比對忽略大小寫，且 `_` 與 `-` 等價（函式庫回報 sr_latn，設定寫 sr-Latn）。
 * - tinylid／tinypar／silero-vad 是輔助模型，走同一規則（languages 就是它自己的名稱）。
 */

export const TINYASR_MODELS_JSON =
  'https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models.json';

/** 隨附 tinyasr.wasm 的 API／模型檔版本（tinyasr.h：tinyasr_version()）。 */
export const TINYASR_LIB_VERSION = 10;

export interface TinyAsrModelEntry {
  languages: string[];
  model: string;
  version: number;
}

export type TinyAsrModelList = TinyAsrModelEntry[];

export interface TinyAsrWord {
  text: string;
  start?: number;
  end?: number;
  /** true＝與前一詞相連（不補空格），例如中文標點與 tinypar 的換行詞。 */
  join?: boolean;
}

export interface TinyAsrEvent {
  type: 'commit' | 'partial' | 'replace' | 'eou';
  words?: TinyAsrWord[];
  open?: TinyAsrWord[];
  tail?: TinyAsrWord[];
  at?: number;
  p?: number;
}

/** 語言碼正規化：去空白、小寫、底線轉連字號。 */
export function normalizeAsrCode(code: string): string {
  return String(code ?? '').trim().toLowerCase().replace(/_/g, '-');
}

/**
 * 逐碼解析出「每個語言碼 → 应使用的條目」。無效條目（缺欄位、
 * version 超過函式庫）直接跳過，與官方 resolve() 的保守行為一致。
 */
export function resolveTinyAsrModel(
  entries: TinyAsrModelList,
  libVersion: number,
): Map<string, TinyAsrModelEntry> {
  const best = new Map<string, TinyAsrModelEntry>();
  if (!Array.isArray(entries)) return best;
  for (const entry of entries) {
    if (!entry || !Array.isArray(entry.languages) || typeof entry.model !== 'string' ||
        !entry.model || !Number.isFinite(entry.version) || entry.version > libVersion) continue;
    for (const raw of entry.languages) {
      const code = normalizeAsrCode(String(raw));
      if (!code) continue;
      const current = best.get(code);
      // 同 version：先出現的勝出；較高 version 才取代。
      if (!current || entry.version > current.version) best.set(code, entry);
    }
  }
  return best;
}

/** 取某語言碼（或輔助模型名，如 'silero-vad'）的條目。 */
export function findTinyAsrEntry(
  resolved: Map<string, TinyAsrModelEntry>,
  code: string,
): TinyAsrModelEntry | undefined {
  return resolved.get(normalizeAsrCode(code));
}

/** 條目中「符合目標碼」的正式寫法（函式庫回報的碼）；找不到就回傳正規化碼。 */
export function canonicalAsrCode(entry: TinyAsrModelEntry, code: string): string {
  const target = normalizeAsrCode(code);
  return entry.languages.find(language => normalizeAsrCode(String(language)) === target) ?? target;
}

/**
 * 設定頁提供的語言（對應当下可下載的語言包）。value 是 TinyASR 碼。
 * 完整 75 語言清單見 models.json；这里只列常見語言，其余走「跟隨來源語言」。
 */
export const TINYASR_UI_LANGUAGES: ReadonlyArray<{ code: string; label: string }> = [
  { code: 'zh-Hant', label: '中文（繁體）' },
  { code: 'zh-Hans', label: '中文（簡體）' },
  { code: 'ja', label: '日本語' },
  { code: 'ko', label: '한국어' },
  { code: 'yue', label: '廣東話' },
  { code: 'en', label: 'English' },
  { code: 'es', label: 'Español' },
  { code: 'it', label: 'Italiano' },
  { code: 'pt', label: 'Português' },
  { code: 'fr', label: 'Français' },
  { code: 'de', label: 'Deutsch' },
];

/** 直接對應的來源語言（LanguageCode → TinyASR 碼）。 */
const DIRECT_CODES = new Set([
  'en', 'ja', 'ko', 'yue', 'zh-hant', 'zh-hans', 'es', 'it', 'pt', 'fr', 'de',
  'ru', 'ar', 'hi', 'th', 'vi', 'id', 'ms',
]);

/**
 * 決定了語音辨識語言：設定明确指定优先；否则跟隨網頁來源語言。
 * 裸 zh 與 'auto'／空值回落 zh-Hant（本專案預設目標語言的讀者群）；
 * 不支援的來源語言回落 en（en-ru-uk 包一定存在）。
 */
export function resolveAsrLanguage(prefs: {
  videoAsrLanguage?: string;
  sourceLanguage?: string;
}): string {
  const explicit = String(prefs.videoAsrLanguage ?? '').trim();
  if (explicit) return explicit;
  const source = String(prefs.sourceLanguage ?? '').trim().toLowerCase();
  if (source === 'zh-tw') return 'zh-Hant';
  if (source === 'zh-cn') return 'zh-Hans';
  if (!source || source === 'auto') return 'zh-Hant';
  return DIRECT_CODES.has(source) ? source : 'en';
}

/**
 * 把 commit 事件的詞接成句子：詞間补空格，`join:true` 的詞與前一詞相連
 * （官方 tinyasr.h：「Put a space between words unless a word has join: true」）。
 */
export function tinyAsrWordsText(words: ReadonlyArray<TinyAsrWord> | undefined): string {
  let out = '';
  for (const word of words ?? []) {
    if (!word || typeof word.text !== 'string' || !word.text) continue;
    if (out && word.join !== true) out += ' ';
    out += word.text;
  }
  return out;
}