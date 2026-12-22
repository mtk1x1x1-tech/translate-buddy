/**
 * Core type definitions for Immersive Translator
 */

// ============ Translation Engines ============

export type EngineId =
  | 'google'
  | 'deepl'
  | 'openai'
  | 'anthropic'
  | 'gemini'
  | 'bing'
  | 'youdao'
  | 'caiyun'
  | 'volcengine'
  | 'custom'
  | 'txhy'
  | `user-${string}`;

export interface TranslationEngine {
  id: EngineId;
  name: string;
  displayName: string;
  requiresApiKey: boolean;
  supportsBatch: boolean;
  supportsGlossary: boolean;
  maxTextLength: number;
  languages: LanguageCode[];
  isPremium: boolean;
  description: string;
}

export interface EngineConfig {
  displayName?: string;
  batchSize?: number;
  apiKey?: string;
  apiSecret?: string;
  region?: string;
  endpoint?: string;
  model?: string;
  temperature?: number;
  glossaryId?: string;
  customHeaders?: Record<string, string>;
}

/**
 * 替換規則（血統自 cotrans 的前置／後置替換字典）。
 * pre  ＝ 送引擎前修改原文：修 OCR 常見錯誤、把不翻片段換成佔位符。
 * post ＝ 引擎回傳後修改譯文：修慣用譯法、把佔位符換回原文片段。
 */
export interface ReplacementRule {
  id: string;
  /** 樣式來源（不含斜線界定符） */
  pattern: string;
  /** 取代內容，支援 $1／$2 等捕獲群參照 */
  replacement: string;
  /** 樣式旗標，預設 'g' */
  flags?: string;
  phase: 'pre' | 'post';
}

// ============ Languages ============

export type LanguageCode =
  | 'auto'
  | 'zh-CN'
  | 'zh-TW'
  | 'en'
  | 'ja'
  | 'ko'
  | 'fr'
  | 'de'
  | 'es'
  | 'pt'
  | 'ru'
  | 'ar'
  | 'hi'
  | 'th'
  | 'vi'
  | 'id'
  | 'ms'
  | 'tr'
  | 'pl'
  | 'nl'
  | 'sv'
  | 'da'
  | 'fi'
  | 'no'
  | 'cs'
  | 'hu'
  | 'ro'
  | 'bg'
  | 'hr'
  | 'sk'
  | 'sl'
  | 'et'
  | 'lv'
  | 'lt'
  | 'el'
  | 'he'
  | 'uk'
  | 'fa'
  | 'bn'
  | 'ta'
  | 'te'
  | 'mr'
  | 'gu'
  | 'kn'
  | 'ml'
  | 'pa'
  | 'or'
  | 'as'
  | 'ne'
  | 'si'
  | 'my'
  | 'km'
  | 'lo'
  | 'mn'
  | 'ka'
  | 'hy'
  | 'az'
  | 'kk'
  | 'ky'
  | 'uz'
  | 'tg'
  | 'ps'
  | 'sd'
  | 'ur'
  | 'uz';

export interface Language {
  code: LanguageCode;
  name: string;
  nativeName: string;
  rtl: boolean;
  flag?: string;
}

// ============ Translation Request/Response ============

export interface TranslationRequest {
  /** 0 interactive, 1 visible, 2 prefetch, 3 background. */
  priority?: number;
  /** Keep a typical page of dialogue together for context-aware engines. */
  batchByPage?: boolean;
  text: string | string[];
  sourceLang: LanguageCode;
  targetLang: LanguageCode;
  engine: EngineId;
  engineConfig?: EngineConfig;
  glossary?: GlossaryEntry[];
  context?: string;
  /** AI 專家/自訂提示詞（僅 LLM 引擎使用） */
  systemPrompt?: string;
  preserveFormatting?: boolean;
}

export interface TranslationResponse {
  translations: TranslatedSegment[];
  detectedLang?: LanguageCode;
  engine: EngineId;
  usage?: UsageInfo;
  latency: number;
}

export interface TranslatedSegment {
  original: string;
  translated: string;
  index: number;
}

export interface UsageInfo {
  characters: number;
  tokens?: number;
  cost?: number;
}

// ============ Glossary / Dictionary ============

export interface GlossaryEntry {
  source: string;
  target: string;
  caseSensitive?: boolean;
  matchWholeWord?: boolean;
  context?: string;
}

export interface Glossary {
  id: string;
  /** Built-in glossary — seeded automatically, never re-seeded over user edits */
  builtin?: boolean;
  name: string;
  description?: string;
  entries: GlossaryEntry[];
  sourceLang: LanguageCode;
  targetLang: LanguageCode;
  createdAt: number;
  updatedAt: number;
  isShared?: boolean;
  ownerId?: string;
}

// ============ User & Subscription ============

export type SubscriptionTier = 'free' | 'pro' | 'team' | 'enterprise';

export interface Subscription {
  tier: SubscriptionTier;
  status: 'active' | 'canceled' | 'past_due' | 'trialing' | 'incomplete';
  currentPeriodEnd: number;
  cancelAtPeriodEnd: boolean;
  stripeCustomerId?: string;
  stripeSubscriptionId?: string;
  stripePriceId?: string;
  seats?: number;
}

export interface User {
  id: string;
  email: string;
  name?: string;
  avatar?: string;
  subscription: Subscription;
  apiKeys: UserApiKeys;
  preferences: UserPreferences;
  createdAt: number;
  lastActiveAt: number;
}

export interface UserApiKeys {
  deepl?: string;
  openai?: string;
  anthropic?: string;
  gemini?: string;
  volcengine?: string;
  custom?: Record<string, string>;
}

export interface UserPreferences {
  // General
  targetLanguage: LanguageCode;
  sourceLanguage: LanguageCode;
  autoDetectSource: boolean;
  
  // UI
  theme: 'light' | 'dark' | 'system';
  showOriginalText: boolean;
  translationDisplayMode: 'side-by-side' | 'inline' | 'replace' | 'tooltip';
  fontSize: number;
  fontFamily: string;
  
  // Behavior
  translateOnSelect: boolean;
  translateOnHover: boolean;
  hoverDelay: number;
  minTextLength: number;
  maxTextLength: number;
  
  // Engines
  defaultEngine: EngineId;
  fallbackEngines: EngineId[];
  engineConfigs: Record<EngineId, EngineConfig>;
  customEngines?: Array<{ id: `user-${string}`; name: string; protocol: 'openai' | 'anthropic' | 'gemini' | 'custom' }>;
  hiddenEngines?: EngineId[];
  
  // Features
  enablePdfTranslation: boolean;
  enableVideoSubtitles: boolean;
  videoTargetLanguage?: LanguageCode | '';
  videoUseOpenAI?: boolean;
  videoEngine?: EngineId | 'local';
  /** 自動開啟：進入支援網站並偵測到字幕時直接開始翻譯（預設關閉） */
  videoAutoEnable?: boolean;
  /** 在影片右上角顯示「翻譯小助手」浮動圖示 */
  videoShowShortcut?: boolean;
  /** YouTube 專用：覆蓋全域自動開啟策略 */
  videoAutoYouTube?: boolean;
  /** 會議平台（Meet / Teams / Zoom 網頁版）自動開啟 */
  videoAutoMeeting?: boolean;
  /** 自動適配尚未支援網站的 HTML5 影片（Beta） */
  videoAutoAdapt?: boolean;
  videoDisplayMode?: 'bilingual' | 'translated';
  videoOrder?: 'original-first' | 'translated-first';
  /** 學習模式：先隱藏譯文，滑鼠移到字幕上才顯示 */
  videoLearningMode?: boolean;
  /** 有目標語言人工字幕時直接採用，不再呼叫翻譯 */
  videoPreferHumanCaptions?: boolean;
  /** 濾除 (音樂)、(笑聲) 等環境聲標註 */
  videoFilterSoundTags?: boolean;
  /** 事先同意：沒有字幕軌時擷取分頁音訊做本機辨識（省去每次的確認視窗） */
  videoAllowAudioCapture?: boolean;
  /** 翻譯字幕時隱藏網站原生字幕，避免兩層字幕重疊 */
  videoHideNativeCaptions?: boolean;
  /** 歌詞 KTV 效果：已唱到的字由左至右填色 */
  videoKaraokeEffect?: boolean;
  /** 只在偵測到歌曲影片時自動啟用 KTV 效果 */
  videoKaraokeAutoDetect?: boolean;
  /** YouTube：使用本擴充功能翻譯字幕（關閉則沿用平台內建字幕） */
  videoYouTubeTranslate?: boolean;
  /** YouTube：合併自動字幕的破碎片段，等句子完整再翻譯 */
  videoYouTubeSegment?: boolean;
  /** YouTube：沒有標點時依時間／長度合併過短片段（Beta） */
  videoYouTubeSmartSegment?: boolean;
  videoFontSize?: number;
  videoOriginalColor?: string;
  videoOriginalBg?: string;
  /** 原文背景不透明度 0–100；0 = 完全透明（不畫色塊） */
  videoOriginalBgOpacity?: number;
  videoTranslatedColor?: string;
  videoTranslatedBg?: string;
  /** 譯文背景不透明度 0–100；0 = 完全透明（不畫色塊） */
  videoTranslatedBgOpacity?: number;
  enableEpubTranslation: boolean;
  enableInputTranslation: boolean;
  enableContextMenu: boolean;
  enableShortcuts: boolean;
  
  // Advanced
  customPrompt?: string;
  aiContext?: boolean;
  pageCache?: boolean;
  autoTerms?: boolean;
  /** 前置／後置替換字典（預設空 — 不觸發任何文字修改） */
  replacementRules?: ReplacementRule[];
  glossaryId?: string;
  /** The glossary auto-applied to every translation flow (null = none) */
  activeGlossaryId?: string | null;
  /** Active AI 專家 preset id */
  aiExpert?: string;
  /** User turned the built-in glossary off — startup must not re-enable it */
  builtinGlossaryDismissed?: boolean;
  /** 顯示頁面懸浮球（預設關閉 — 使用者指定） */
  showPill?: boolean;
  promptPrefilled?: boolean;
  /** 預設只翻譯讀到的內容（按閱讀進度，不預先翻譯整頁） */
  translationOnDemand?: boolean;
  excludedDomains: string[];
  includedDomains: string[];
  
  // Sync
  syncEnabled: boolean;
  syncPreferences: boolean;
  syncGlossaries: boolean;
  syncHistory: boolean;
}

// ============ Content Script Communication ============

export interface ContentScriptMessage {
  type: ContentMessageType;
  payload: unknown;
  requestId?: string;
}

export type ContentMessageType =
  | 'TRANSLATE_PAGE'
  | 'TRANSLATE_ELEMENT'
  | 'TRANSLATE_SELECTION'
  | 'TRANSLATE_INPUT'
  | 'TOGGLE_TRANSLATION'
  | 'UPDATE_SETTINGS'
  | 'GET_PAGE_TEXT'
  | 'APPLY_TRANSLATION'
  | 'REMOVE_TRANSLATION'
  | 'EXTRACT_PDF_TEXT'
  | 'EXTRACT_VIDEO_SUBTITLES'
  | 'EXTRACT_EPUB_CONTENT'
  | 'DOWNLOAD_SUBTITLES'
  | 'PING';

/**
 * AI 專家：domain-tuned system prompts (immersive-translate style).
 * Only affects LLM engines (GPT / Claude / Gemini / Custom) — MT engines
 * (Google/Bing) have no prompt mechanism and rely on the glossary instead.
 */
export interface AIExpert {
  id: string;
  name: string;
  icon: string;
  description: string;
  prompt: string;
}

export const AI_EXPERTS: AIExpert[] = [
  {
    id: 'general',
    name: '通用精翻',
    icon: '🌐',
    description: '流暢自然的通用翻譯',
    prompt: `你是一位資深專業譯者。將內容翻譯成流暢自然的繁體中文（台灣用語）。
- 忠實原意，語句通順，避免翻譯腔與歐化句法
- 專有名詞首次出現時可在括號內保留英文原文
- 完整保留格式、Markdown、連結與程式碼片段
- 只輸出譯文，不要加註解或解釋`,
  },
  {
    id: 'it',
    name: '資訊科技／軟體',
    icon: '💻',
    description: '軟體開發、IT 文件、教學',
    prompt: `你是一位資深資訊科技專業譯者，專精軟體開發與 IT 領域。翻譯成繁體中文（台灣業界用語）。
- 術語採台灣業界慣用譯法：cache → 快取、deploy → 部署、rollback → 回滾、repository → 版本庫、debug → 除錯、latency → 延遲、thread → 執行緒、library → 函式庫、middleware → 中介層
- 程式語言關鍵字、函式名稱、CLI 命令、檔案路徑、API 端點、產品名稱一律保留英文不譯
- 技術準確性優先於文字優美；步驟順序與數值不可改變或省略
- 完整保留 Markdown、程式碼區塊與連結
只輸出譯文。`,
  },
  {
    id: 'security',
    name: '資安／網路安全',
    icon: '🛡️',
    description: '漏洞分析、滲透測試、資安報告',
    prompt: `你是一位資深資訊安全專業譯者，專精網路安全、漏洞分析與滲透測試。翻譯成繁體中文（台灣資安社群用語）。
- 資安術語採台灣慣用譯法：zero-day → 零時差漏洞、ransomware → 勒索軟體、phishing → 網路釣魚、privilege escalation → 權限提升、lateral movement → 橫向移動、sandbox → 沙箱、honeypot → 蜜罐、botnet → 殭屍網路
- 攻擊手法與專有名詞首次出現時保留英文原文於括號內
- CVE 編號、工具名稱（Nmap、Metasploit、Burp Suite 等）、命令與程式碼一律保留英文
- 語氣保持技術文件的中性精確，不誇大也不弱化風險描述
- 完整保留 Markdown、程式碼區塊與連結
只輸出譯文。`,
  },
  {
    id: 'academic',
    name: '學術論文',
    icon: '🎓',
    description: '論文、研究報告、文獻',
    prompt: `你是一位學術翻譯專家，專精論文與研究文獻。翻譯成繁體中文學術體例。
- 使用正式書面語與學科標準術語，避免口語
- 理論名稱、專有名詞首次出現保留英文原文於括號內
- 數據、統計量、引用文獻標號（如 [12]）完整保留
- 被動語態與長句可依中文習慣拆解，但邏輯關係不可改變
- 摘要與結論的語氣保持客觀中立
只輸出譯文。`,
  },
  {
    id: 'legal',
    name: '法律合約',
    icon: '⚖️',
    description: '合約、條款、法規文件',
    prompt: `你是一位法律文件專業譯者，專精合約與法規。翻譯成繁體中文法律體例。
- 條款編號、章節結構完整保留，不可增刪合併
- 法律術語採台灣法定用語（shall → 應、may → 得、party → 當事人、liability → 責任、termination → 終止）
- 定義名詞維持全文一致，首次出現保留英文原文於括號內
- 金額、日期、期間、管轄權等關鍵條件必須逐字精確
- 任何模糊或歧義處以註記方式保留原文，不得自行解釋
只輸出譯文。`,
  },
  {
    id: 'medical',
    name: '醫學健康',
    icon: '🩺',
    description: '醫學文獻、健康資訊',
    prompt: `你是一位醫學翻譯專家，專精臨床與公共衛生領域。翻譯成繁體中文。
- 醫學術語採台灣醫界標準譯法，首次出現保留英文原文於括號內
- 藥品名稱保留學名（英文），劑量、單位、頻率逐字精確
- 疾病名稱使用台灣衛福部慣用譯名
- 免責聲明與注意事項完整保留，不可省略
只輸出譯文。`,
  },
  {
    id: 'finance',
    name: '財經商業',
    icon: '💰',
    description: '財報、市場分析、商業文件',
    prompt: `你是一位財經翻譯專家，專精金融市場與商業文件。翻譯成繁體中文（台灣財經用語）。
- 財金術語採台灣慣用：revenue → 營收、gross margin → 毛利率、EPS → 每股盈餘、bull market → 多頭市場、hedge → 避險
- 數字、貨幣、百分比、會計期間必須逐字精確，格式在地化（如 US$ → 美元）
- 公司與機構名稱首次出現保留英文原文於括號內
- 語氣專業克制，預測性陳述保留原文的不確定性用語
只輸出譯文。`,
  },
  {
    id: 'news',
    name: '新聞媒體',
    icon: '📰',
    description: '新聞報導、時事評論',
    prompt: `你是一位新聞翻譯編輯。翻譯成繁體中文（台灣媒體風格）。
- 標題精煉有吸引力，但不可誇大事實或下聳動結論
- 人名、地名、機構名採台灣媒體通用譯名，首次出現附英文原文
- 引述保持歸屬明確（誰說的、在哪說的），不可改寫立場
- 時態與時間標記換算為閱讀當下語境（如 yesterday → 昨日）
只輸出譯文。`,
  },
  {
    id: 'casual',
    name: '口語對話',
    icon: '💬',
    description: '聊天、社群貼文、留言',
    prompt: `你是一位口語翻譯專家。將內容翻譯成自然的繁體中文口語（台灣日常用語）。
- 像真人聊天一樣自然，可用台灣網路常用語
- 保留原文的語氣：幽默、諷刺、驚訝、情緒都要傳達
- 梗（meme）與流行語以意譯為主，必要時保留原文
- 不要過度正式，也不要使用對方沒有的情緒強度
只輸出譯文。`,
  },
  {
    id: 'subtitle',
    name: '影視字幕',
    icon: '🎬',
    description: '影片字幕、對白',
    prompt: `你是一位影視字幕翻譯專家。翻譯成繁體中文字幕。
- 每條字幕精簡：一行不超過 16 個中文字，最多兩行
- 對白口語化，符合角色語氣與說話節奏
- 保留原文的幽默、雙關與情緒；俚語以台灣觀眾熟悉的說法意譯
- 不翻譯語氣詞堆疊（如重複的嗯、啊可酌量省略）
- 專有名詞採台灣影音平台（Netflix 等）慣用譯法
只輸出譯文。`,
  },
];

/** Resolve the effective system prompt: explicit custom prompt wins over expert preset */
export function resolveSystemPrompt(prefs: {
  customPrompt?: string;
  aiExpert?: string;
}): string | undefined {
  if (prefs.customPrompt?.trim()) return prefs.customPrompt.trim();
  return AI_EXPERTS.find((p) => p.id === prefs.aiExpert)?.prompt;
}

export interface TranslatePagePayload {
  targetLang: LanguageCode;
  sourceLang?: LanguageCode;
  engine: EngineId;
  engineConfig?: EngineConfig;
  glossaryId?: string | null;
  scope?: 'main' | 'all' | 'section';
  /** Only translate paragraphs as the reader scrolls to them. */
  onDemand?: boolean;
  aiContext?: boolean;
  /** How the bilingual result is rendered on the page (default: inline) */
  displayMode?: 'side-by-side' | 'inline' | 'replace' | 'tooltip';
  /** When false, only the translation is shown regardless of displayMode. */
  showOriginal?: boolean;
  selector?: string;
  excludeSelectors?: string[];
}

export interface TranslateElementPayload {
  elementId: string;
  text: string;
  targetLang: LanguageCode;
  sourceLang?: LanguageCode;
  engine: EngineId;
  engineConfig?: EngineConfig;
}

export interface TranslateSelectionPayload {
  text: string;
  targetLang: LanguageCode;
  sourceLang?: LanguageCode;
  engine: EngineId;
  engineConfig?: EngineConfig;
  rect: DOMRect;
}

export interface TranslateInputPayload {
  element: HTMLInputElement | HTMLTextAreaElement;
  text: string;
  targetLang: LanguageCode;
  sourceLang?: LanguageCode;
  engine: EngineId;
  engineConfig?: EngineConfig;
}

export interface PageTextSegment {
  id: string;
  text: string;
  element: Element;
  selector: string;
  bounds: DOMRect;
  isTranslated: boolean;
  translation?: string;
  /**
   * What replace mode wrote into each accepted text node, and the text it
   * replaced. Restoring per node (instead of re-rendering a block-level
   * innerHTML snapshot) keeps any DOM update the page made DURING translation;
   * `written` lets removal skip nodes the page has changed since.
   */
  nodeRestores?: Array<{ node: Text; original: string; written: string }>;
  /** Accepted text nodes of this block — per-node replacement preserves links */
  nodes?: Text[];
}

// ============ PDF Types ============

export interface PdfPage {
  pageNumber: number;
  textContent: PdfTextItem[];
  viewport: { width: number; height: number };
  rotation: number;
}

export interface PdfTextItem {
  str: string;
  transform: number[];
  width: number;
  height: number;
  fontName: string;
  fontSize: number;
  color: number[];
  dir: 'ltr' | 'rtl';
}

export interface PdfTranslationState {
  fileId: string;
  fileName: string;
  totalPages: number;
  translatedPages: number;
  pages: Map<number, PdfPageTranslation>;
  status: 'pending' | 'processing' | 'completed' | 'error';
  error?: string;
}

export interface PdfPageTranslation {
  pageNumber: number;
  originalText: string;
  translatedText: string;
  segments: TranslatedSegment[];
}

// ============ Video Subtitle Types ============

export interface SubtitleTrack {
  id: string;
  label: string;
  language: LanguageCode;
  kind: 'subtitles' | 'captions' | 'descriptions' | 'chapters' | 'metadata';
  isDefault: boolean;
  cues: SubtitleCue[];
}

export interface SubtitleCue {
  id: string;
  startTime: number;
  /** null while the cue is still open (subtitle text has not changed yet) */
  endTime: number | null;
  text: string;
  translatedText?: string;
  isTranslated: boolean;
}

export interface VideoTranslationState {
  videoId: string;
  videoUrl: string;
  tracks: SubtitleTrack[];
  targetLang: LanguageCode;
  status: 'pending' | 'processing' | 'completed' | 'error';
  error?: string;
}

// ============ EPUB Types ============

export interface EpubChapter {
  id: string;
  title: string;
  href: string;
  content: string;
  order: number;
}

export interface EpubTranslationState {
  bookId: string;
  title: string;
  author: string;
  language: LanguageCode;
  chapters: EpubChapter[];
  translatedChapters: Map<string, string>;
  status: 'pending' | 'processing' | 'completed' | 'error';
  error?: string;
}

// ============ Storage ============

export interface StorageSchema {
  user: User | null;
  preferences: UserPreferences;
  glossaries: Glossary[];
  translationHistory: TranslationHistoryEntry[];
  engineUsage: Record<EngineId, UsageStats>;
  customPrompts: CustomPrompt[];
  excludedDomains: string[];
  includedDomains: string[];
  lastSync: number;
  version: number;
}

export interface TranslationHistoryEntry {
  id: string;
  timestamp: number;
  sourceText: string;
  translatedText: string;
  sourceLang: LanguageCode;
  targetLang: LanguageCode;
  engine: EngineId;
  domain: string;
  url: string;
  wasPremium: boolean;
}

export interface UsageStats {
  characters: number;
  requests: number;
  errors: number;
  lastUsed: number;
}

export interface CustomPrompt {
  id: string;
  name: string;
  prompt: string;
  description?: string;
  engine: EngineId;
  isDefault: boolean;
  createdAt: number;
  updatedAt: number;
}

// ============ Settings UI ============

export interface SettingsSection {
  id: string;
  title: string;
  description?: string;
  icon?: string;
  component: string;
  premiumOnly?: boolean;
  order: number;
}

export interface ShortcutCommand {
  name: string;
  description: string;
  defaultShortcut: string;
  global?: boolean;
}

// ============ Error Handling ============

export interface AppError {
  code: ErrorCode;
  message: string;
  details?: unknown;
  recoverable: boolean;
  retryAfter?: number;
}

export type ErrorCode =
  | 'ENGINE_UNAVAILABLE'
  | 'INVALID_API_KEY'
  | 'QUOTA_EXCEEDED'
  | 'RATE_LIMITED'
  | 'NETWORK_ERROR'
  | 'UNSUPPORTED_LANGUAGE'
  | 'TEXT_TOO_LONG'
  | 'GLOSSARY_ERROR'
  | 'PDF_PARSE_ERROR'
  | 'VIDEO_EXTRACT_ERROR'
  | 'EPUB_PARSE_ERROR'
  | 'STORAGE_ERROR'
  | 'SYNC_ERROR'
  | 'AUTH_REQUIRED'
  | 'SUBSCRIPTION_REQUIRED'
  | 'UNKNOWN_ERROR';

export function createError(code: ErrorCode, message: string, details?: unknown): AppError {
  return {
    code,
    message,
    details,
    recoverable: ['NETWORK_ERROR', 'RATE_LIMITED', 'ENGINE_UNAVAILABLE'].includes(code),
  };
}

// ============ Constants ============

export const SUPPORTED_LANGUAGES: Language[] = [
  { code: 'auto', name: 'Auto Detect', nativeName: '自动检测', rtl: false },
  { code: 'zh-CN', name: 'Chinese (Simplified)', nativeName: '中文（简体）', rtl: false, flag: '🇨🇳' },
  { code: 'zh-TW', name: 'Chinese (Traditional)', nativeName: '中文（繁體）', rtl: false, flag: '🇹🇼' },
  { code: 'en', name: 'English', nativeName: 'English', rtl: false, flag: '🇺🇸' },
  { code: 'ja', name: 'Japanese', nativeName: '日本語', rtl: false, flag: '🇯🇵' },
  { code: 'ko', name: 'Korean', nativeName: '한국어', rtl: false, flag: '🇰🇷' },
  { code: 'fr', name: 'French', nativeName: 'Français', rtl: false, flag: '🇫🇷' },
  { code: 'de', name: 'German', nativeName: 'Deutsch', rtl: false, flag: '🇩🇪' },
  { code: 'es', name: 'Spanish', nativeName: 'Español', rtl: false, flag: '🇪🇸' },
  { code: 'pt', name: 'Portuguese', nativeName: 'Português', rtl: false, flag: '🇵🇹' },
  { code: 'ru', name: 'Russian', nativeName: 'Русский', rtl: false, flag: '🇷🇺' },
  { code: 'ar', name: 'Arabic', nativeName: 'العربية', rtl: true, flag: '🇸🇦' },
  { code: 'hi', name: 'Hindi', nativeName: 'हिन्दी', rtl: false, flag: '🇮🇳' },
  { code: 'th', name: 'Thai', nativeName: 'ไทย', rtl: false, flag: '🇹🇭' },
  { code: 'vi', name: 'Vietnamese', nativeName: 'Tiếng Việt', rtl: false, flag: '🇻🇳' },
  { code: 'id', name: 'Indonesian', nativeName: 'Bahasa Indonesia', rtl: false, flag: '🇮🇩' },
  { code: 'ms', name: 'Malay', nativeName: 'Bahasa Melayu', rtl: false, flag: '🇲🇾' },
  { code: 'tr', name: 'Turkish', nativeName: 'Türkçe', rtl: false, flag: '🇹🇷' },
  { code: 'pl', name: 'Polish', nativeName: 'Polski', rtl: false, flag: '🇵🇱' },
  { code: 'nl', name: 'Dutch', nativeName: 'Nederlands', rtl: false, flag: '🇳🇱' },
  { code: 'sv', name: 'Swedish', nativeName: 'Svenska', rtl: false, flag: '🇸🇪' },
  { code: 'da', name: 'Danish', nativeName: 'Dansk', rtl: false, flag: '🇩🇰' },
  { code: 'fi', name: 'Finnish', nativeName: 'Suomi', rtl: false, flag: '🇫🇮' },
  { code: 'no', name: 'Norwegian', nativeName: 'Norsk', rtl: false, flag: '🇳🇴' },
];

export const ENGINE_CONFIGS: Record<EngineId, TranslationEngine> = {
  google: {
    id: 'google',
    name: 'Google Translate',
    displayName: 'Google 翻譯',
    requiresApiKey: false,
    supportsBatch: true,
    supportsGlossary: false,
    maxTextLength: 5000,
    languages: SUPPORTED_LANGUAGES.map(l => l.code).filter(c => c !== 'auto') as LanguageCode[],
    isPremium: false,
    description: 'Free tier available, good general purpose',
  },
  deepl: {
    id: 'deepl',
    name: 'DeepL',
    displayName: 'DeepL',
    requiresApiKey: true,
    supportsBatch: true,
    supportsGlossary: true,
    maxTextLength: 100000,
    languages: ['zh-CN', 'zh-TW', 'en', 'ja', 'ko', 'fr', 'de', 'es', 'pt', 'ru', 'it', 'nl', 'pl', 'tr'] as LanguageCode[],
    isPremium: true,
    description: 'High quality, supports glossary, best for European languages',
  },
  openai: {
    id: 'openai',
    name: 'OpenAI GPT',
    displayName: 'OpenAI GPT',
    requiresApiKey: true,
    supportsBatch: true,
    supportsGlossary: true,
    maxTextLength: 128000,
    languages: SUPPORTED_LANGUAGES.map(l => l.code).filter(c => c !== 'auto') as LanguageCode[],
    isPremium: true,
    description: 'Best quality with custom prompts, supports all languages',
  },
  anthropic: {
    id: 'anthropic',
    name: 'Anthropic Claude',
    displayName: 'Claude',
    requiresApiKey: true,
    supportsBatch: true,
    supportsGlossary: true,
    maxTextLength: 200000,
    languages: SUPPORTED_LANGUAGES.map(l => l.code).filter(c => c !== 'auto') as LanguageCode[],
    isPremium: true,
    description: 'Excellent for nuanced translation, long context',
  },
  gemini: {
    id: 'gemini',
    name: 'Google Gemini',
    displayName: 'Gemini',
    requiresApiKey: true,
    supportsBatch: true,
    supportsGlossary: true,
    maxTextLength: 1000000,
    languages: SUPPORTED_LANGUAGES.map(l => l.code).filter(c => c !== 'auto') as LanguageCode[],
    isPremium: true,
    description: 'Large context window, cost-effective',
  },
  bing: {
    id: 'bing',
    name: 'Microsoft Translator',
    displayName: 'Bing 翻譯',
    requiresApiKey: false,
    supportsBatch: true,
    supportsGlossary: false,
    maxTextLength: 5000,
    languages: SUPPORTED_LANGUAGES.map(l => l.code).filter(c => c !== 'auto') as LanguageCode[],
    isPremium: false,
    description: 'Free tier available, good for Asian languages',
  },
  youdao: {
    id: 'youdao',
    name: 'Youdao',
    displayName: '有道翻譯',
    requiresApiKey: true,
    supportsBatch: false,
    supportsGlossary: false,
    maxTextLength: 5000,
    languages: ['zh-CN', 'zh-TW', 'en', 'ja', 'ko', 'fr', 'de', 'es', 'ru'] as LanguageCode[],
    isPremium: false,
    description: 'Good for Chinese-English',
  },
  caiyun: {
    id: 'caiyun',
    name: 'Caiyun Translator',
    displayName: '彩雲小譯',
    requiresApiKey: true,
    supportsBatch: true,
    supportsGlossary: false,
    maxTextLength: 5000,
    languages: ['zh-CN', 'zh-TW', 'en', 'ja', 'ko'] as LanguageCode[],
    isPremium: false,
    description: 'Specialized in Chinese-English-Japanese-Korean',
  },
  volcengine: {
    id: 'volcengine',
    name: 'VolcEngine',
    displayName: '火山引擎',
    requiresApiKey: true,
    supportsBatch: true,
    supportsGlossary: true,
    maxTextLength: 10000,
    languages: SUPPORTED_LANGUAGES.map(l => l.code).filter(c => c !== 'auto') as LanguageCode[],
    isPremium: true,
    description: 'ByteDance translation, good for Asian languages',
  },
  custom: {
    id: 'custom',
    name: 'Custom API',
    displayName: '自定義 API',
    requiresApiKey: true,
    supportsBatch: false,
    supportsGlossary: false,
    maxTextLength: 50000,
    languages: SUPPORTED_LANGUAGES.map(l => l.code).filter(c => c !== 'auto') as LanguageCode[],
    isPremium: true,
    description: 'Bring your own OpenAI-compatible endpoint',
  },
  txhy: {
    id: 'txhy',
    name: 'Tencent Hy Translate',
    displayName: '騰訊 Hy 翻譯',
    requiresApiKey: false,
    supportsBatch: true,
    supportsGlossary: false,
    maxTextLength: 10000,
    languages: ['zh-CN', 'zh-TW', 'en', 'ja', 'ko', 'fr', 'de', 'es', 'pt', 'ru', 'ar', 'it', 'th', 'tr', 'vi', 'ms', 'id', 'fil', 'hi', 'pl', 'cs', 'nl', 'km', 'my', 'fa', 'gu', 'ur', 'te', 'mr', 'he', 'bn', 'ta', 'uk', 'bo', 'kk', 'mn', 'ug', 'yue'] as LanguageCode[],
    isPremium: false,
    description: '騰訊混元翻譯免費服務，匿名登入無需 API Key',
  },
};

export const DEFAULT_PREFERENCES: UserPreferences = {
  // 使用者指定出廠預設：繁體中文 + 僅顯示譯文
  targetLanguage: 'zh-TW',
  sourceLanguage: 'auto',
  autoDetectSource: true,
  theme: 'system',
  showOriginalText: true,
  translationDisplayMode: 'replace',
  fontSize: 14,
  fontFamily: 'system-ui, -apple-system, sans-serif',
  translateOnSelect: true,
  translateOnHover: false,
  hoverDelay: 500,
  minTextLength: 1,
  maxTextLength: 5000,
  defaultEngine: 'google',
  fallbackEngines: ['bing', 'youdao'],
  engineConfigs: {} as Record<EngineId, EngineConfig>,
  aiExpert: 'general',
  aiContext: false,
  pageCache: true,
  autoTerms: true,
  replacementRules: [],
  activeGlossaryId: 'builtin-itsec',
  showPill: false,
  enablePdfTranslation: true,
  enableVideoSubtitles: true,
  videoAutoEnable: false,
  videoShowShortcut: true,
  videoAutoYouTube: false,
  videoAutoMeeting: false,
  videoAutoAdapt: false,
  videoTargetLanguage: '',
  videoUseOpenAI: false,
  videoEngine: 'local',
  videoDisplayMode: 'bilingual',
  videoOrder: 'original-first',
  videoLearningMode: false,
  videoPreferHumanCaptions: true,
  videoFilterSoundTags: true,
  videoAllowAudioCapture: false,
  videoHideNativeCaptions: true,
  videoKaraokeEffect: true,
  videoKaraokeAutoDetect: true,
  videoYouTubeTranslate: true,
  videoYouTubeSegment: true,
  videoYouTubeSmartSegment: false,
  videoFontSize: 1,
  videoOriginalColor: '#ffffff',
  videoOriginalBg: 'transparent',
  videoOriginalBgOpacity: 0,
  videoTranslatedColor: '#ffffff',
  videoTranslatedBg: '#4f46e5',
  videoTranslatedBgOpacity: 85,
  enableEpubTranslation: true,
  enableInputTranslation: true,
  enableContextMenu: true,
  enableShortcuts: true,
  excludedDomains: [],
  includedDomains: [],
  syncEnabled: false,
  syncPreferences: true,
  syncGlossaries: true,
  syncHistory: false,
};

export const SUBSCRIPTION_FEATURES: Record<SubscriptionTier, string[]> = {
  free: [
    'webpage_translation',
    'google_translate_engine',
    'bing_translate_engine',
    'basic_glossary_10_entries',
    'history_50_entries',
  ],
  pro: [
    'webpage_translation',
    'pdf_translation',
    'video_subtitles',
    'epub_translation',
    'input_translation',
    'all_engines',
    'deepl_engine',
    'openai_engine',
    'anthropic_engine',
    'gemini_engine',
    'volcengine_engine',
    'custom_engine',
    'unlimited_glossary',
    'custom_prompts',
    'subtitle_export',
    'pdf_export',
    'unlimited_history',
    'cloud_sync',
    'no_ads',
    'priority_support',
  ],
  team: [
    'all_pro_features',
    'shared_glossaries',
    'team_billing',
    'admin_console',
    'usage_analytics',
    'sso',
  ],
  enterprise: [
    'all_team_features',
    'custom_deployment',
    'dedicated_support',
    'sla',
    'audit_logs',
    'custom_integrations',
  ],
};

export const SHORTCUTS: ShortcutCommand[] = [
  { name: 'toggleTranslation', description: 'Toggle page translation', defaultShortcut: 'Alt+T' },
  { name: 'translateSelection', description: 'Translate selected text', defaultShortcut: 'Alt+Shift+T' },
  { name: 'openSidePanel', description: 'Open side panel', defaultShortcut: 'Alt+P' },
  { name: 'openOptions', description: 'Open options page', defaultShortcut: 'Alt+O' },
];
