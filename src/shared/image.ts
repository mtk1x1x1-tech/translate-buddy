export interface ImageBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ImageText extends ImageBox {
  text: string;
  vertical?: boolean;
  /** 擬音語/音效 block flagged by the OCR heuristic (translated as sound, not dialogue). */
  sfx?: boolean;
}

export function cleanMangaTranslation(translated: string | undefined, original: string, target: string): string {
  const output = translated?.trim() ?? '';
  if (!target.startsWith('zh') || !output) return output;
  const compact = output.normalize('NFKC').replace(/\s/g, '');
  const source = original.normalize('NFKC').replace(/\s/g, '');
  // Engines sometimes return the input or a partially translated line as a successful response.
  const kana = compact.match(/[\p{Script=Hiragana}\p{Script=Katakana}]/gu)?.length ?? 0;
  const han = compact.match(/\p{Script=Han}/gu)?.length ?? 0;
  if (!han || kana > Math.floor(han / 4) || compact.length > Math.max(18, source.length * 3)) return '';
  return output;
}

export function uncoveredBand(top: number, bottom: number, bands: readonly [number, number][]): [number, number] {
  let best: [number, number] = [top, top];
  let start = top;
  for (const [coveredTop, coveredBottom] of [...bands].sort((a, b) => a[0] - b[0])) {
    if (coveredBottom <= start) continue;
    if (coveredTop >= bottom) break;
    if (coveredTop - start > best[1] - best[0]) best = [start, coveredTop];
    start = Math.max(start, coveredBottom);
  }
  return bottom - start > best[1] - best[0] ? [start, bottom] : best;
}

export const OCR_LANGUAGES = ['eng', 'jpn+eng', 'jpn_vert', 'chi_tra+eng', 'chi_sim+eng', 'kor'] as const;
export type OcrLanguage = typeof OCR_LANGUAGES[number];
export type ImageMode = 'image' | 'manga-rtl' | 'manga-ltr';

/** chrome.storage.local keys shared by the side panel and the manga settings page. */
export const IMAGE_SETTINGS_KEYS = [
  'imageOcrLanguage', 'mangaTypography', 'specializedMangaOcr', 'mangaOcrQuality', 'mangaAutoMode', 'mangaDirection',
  'mangaGpu', 'mangaContinuous', 'imageTone',
] as const;

export type MangaOcrQuality = 'fast' | 'hybrid' | 'full';
export type MangaAutoMode = 'auto' | 'fast' | 'manual';
export type MangaDirection = 'rtl' | 'ltr' | 'webtoon';

export interface MangaSettings {
  /** Language used by the generic (non-manga) image buttons. */
  language: OcrLanguage;
  typography: { font: keyof typeof MANGA_FONTS; size: number };
  /** 漫畫專用 CharSpot OCR */
  specialized: boolean;
  quality: MangaOcrQuality;
  /** How the side panel's manga button starts. */
  autoMode: MangaAutoMode;
  direction: MangaDirection;
  /** Run the text detector on the GPU (WebGPU) instead of the CPU. */
  gpu: boolean;
  /** Keep translating after the reader opens the next page. */
  continuous: boolean;
  /** Translation voice for image/webtoon bubbles (kdrama needs an LLM engine). */
  tone: ImageTone;
}

export function mangaSettings(saved: Record<string, unknown> | undefined): MangaSettings {
  const quality = saved?.mangaOcrQuality;
  const autoMode = saved?.mangaAutoMode;
  return {
    language: OCR_LANGUAGES.includes(saved?.imageOcrLanguage as OcrLanguage)
      ? saved!.imageOcrLanguage as OcrLanguage : 'eng',
    typography: mangaTypography(saved?.mangaTypography as { font?: string; size?: number } | undefined),
    specialized: saved?.specializedMangaOcr === true,
    // Hybrid is the default: Nano first, Small only for bubbles Nano is unsure about.
    quality: quality === 'fast' || quality === 'full' ? quality : 'hybrid',
    autoMode: autoMode === 'fast' || autoMode === 'manual' ? autoMode : 'auto',
    direction: saved?.mangaDirection === 'ltr' || saved?.mangaDirection === 'webtoon'
      ? saved!.mangaDirection as MangaDirection : 'rtl',
    gpu: saved?.mangaGpu === true,
    continuous: saved?.mangaContinuous === true,
    tone: saved?.imageTone === 'kdrama' ? 'kdrama' : 'off',
  };
}

/** Korean vertical-scroll webtoon readers: launching manga mode on them
 * auto-switches to the horizontal pipeline with Korean OCR, whatever the
 * settings page says. */
const KOREAN_WEBTOON_SITES = /(^|\.)naver\.com$/i;

/** Turn the settings into the payload the image pipeline expects.
 * Webtoon (直向長條、橫排文字) reuses the generic image pipeline with the OCR
 * language chosen on the settings page (Korean for Naver, etc.). */
export function mangaLaunch(settings: MangaSettings, pageUrl?: string) {
  let direction = settings.direction;
  if (pageUrl) {
    try {
      const url = new URL(pageUrl);
      if (KOREAN_WEBTOON_SITES.test(url.hostname) && url.pathname.startsWith('/webtoon/')) {
        direction = 'webtoon';
      }
    } catch {
      /* keep the configured direction for malformed URLs */
    }
  }
  const webtoon = direction === 'webtoon';
  return {
    mode: (webtoon ? 'image' : direction === 'ltr' ? 'manga-ltr' : 'manga-rtl') as ImageMode,
    language: (webtoon ? 'kor' : 'jpn_vert') as OcrLanguage,
    automatic: settings.autoMode !== 'manual',
    fastManga: settings.autoMode === 'fast',
    specializedManga: settings.specialized && !webtoon,
    quality: settings.quality,
    continuous: settings.continuous,
    /** Vertical-scroll webtoon readers get ahead-of-viewport prefetch too. */
    webtoon,
  };
}

export const MANGA_FONTS = {
  sourcehan: '"Noto Sans TC Variable", "Noto Sans TC", "Source Han Sans TC", "思源黑體", "Microsoft JhengHei", sans-serif',
  sans: '"Microsoft JhengHei", "PingFang TC", "Noto Sans CJK TC", sans-serif',
  serif: '"Noto Serif CJK TC", "PMingLiU", "Songti TC", serif',
  kai: '"DFKai-SB", "Kaiti TC", "KaiTi", serif',
} as const;

/** Tone option for image/webtoon translation. kdrama rewrites lines in natural
 * Korean-drama subtitle voice — only effective on LLM engines (system prompts);
 * plain MT engines ignore the extra prompt and keep their usual output. */
export type ImageTone = 'off' | 'kdrama';

export const KDRAMA_TONE_PROMPT = [
  '語氣要求：像韓劇字幕一樣翻。',
  '口語、自然、情緒到位（撒嬌、嗆聲、無奈、害羞、曖昧都要還原）。',
  '不要書面語、不要新聞腔；短句就翻短句，不要自行擴寫。',
  '保留語氣詞、驚嘆號、問號與刪節號的節奏感。',
  '不要加譯註、不要加引號、不要加任何解釋。',
].join('');

export function mangaTypography(value?: { font?: string; size?: number }) {
  const font = value?.font;
  const size = value?.size;
  return {
    font: font && Object.prototype.hasOwnProperty.call(MANGA_FONTS, font) ? font as keyof typeof MANGA_FONTS : 'sourcehan',
    size: typeof size === 'number' && Number.isInteger(size) && size >= 10 && size <= 72 ? size : 0,
  };
}

export function orderMangaBlocks(blocks: ImageText[], rightToLeft: boolean): ImageText[] {
  // shortcut: rows based on OCR block positions; irregular panel layouts need panel detection.
  if (blocks.length && blocks.filter(block => block.vertical === true).length * 2 >= blocks.length) {
    // Vertical script (竖排) reads in columns, not rows: grouping by y would
    // split one column across several rows. Group by x proximity instead,
    // order columns right-to-left (or left-to-right), top-to-bottom inside.
    const columns: ImageText[][] = [];
    for (const block of [...blocks].sort((a, b) => a.x - b.x)) {
      const column = columns[columns.length - 1];
      const first = column?.[0];
      if (first && block.x - first.x <= Math.min(first.width, 0.08)) column.push(block);
      else columns.push([block]);
    }
    const direction = rightToLeft ? -1 : 1;
    columns.sort((a, b) => direction * ((a[0].x + a[0].width / 2) - (b[0].x + b[0].width / 2)));
    return columns.flatMap(column => column.sort((a, b) => a.y - b.y));
  }
  const rows: ImageText[][] = [];
  for (const block of [...blocks].sort((a, b) => a.y - b.y)) {
    const row = rows[rows.length - 1];
    const first = row?.[0];
    if (first && block.y - first.y <= Math.min(first.height, 0.08)) row.push(block);
    else rows.push([block]);
  }
  const direction = rightToLeft ? -1 : 1;
  return rows.flatMap(row => row.sort((a, b) => direction * (a.x - b.x)));
}

/** Compact spatial description of manga blocks in reading order. Sent to the
 * translation engine as reference data so it can use nearby lines for context
 * (pronoun resolution, speaker attribution) without seeing the artwork.
 * Coordinates are page percentages; 豎/橫 marks the text direction, 音效 marks
 * sound-effect lines. */
export function describeMangaLayout(blocks: readonly ImageText[]): string {
  const parts = blocks.slice(0, 60).map((block, index) =>
    `${index + 1}(${Math.round(block.x * 100)},${Math.round(block.y * 100)},` +
    `${block.vertical === true ? '豎' : '橫'}${block.sfx ? ',音效' : ''})`);
  return `台詞版面資料（閱讀順序；括號內為頁面百分比座標 x,y、排列方向、是否音效）：${parts.join(' ')}`;
}
