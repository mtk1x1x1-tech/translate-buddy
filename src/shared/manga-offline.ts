export const MANGA_OFFLINE_KEY = 'mangaOfflineTranslation';
export const MANGA_CLOUD_REVIEW_KEY = 'mangaCloudReview';
export const MANGA_LANGUAGE_PAIR = { sourceLanguage: 'ja', targetLanguage: 'zh-Hant' } as const;

interface BrowserTranslator {
  translate(text: string, options?: { signal: AbortSignal }): Promise<string>;
  destroy(): void;
}

type ModelState = 'unavailable' | 'downloadable' | 'downloading' | 'available';

export function browserTranslator() {
  return (globalThis as typeof globalThis & { Translator?: {
    availability(options: typeof MANGA_LANGUAGE_PAIR): Promise<ModelState>;
    create(options: typeof MANGA_LANGUAGE_PAIR & {
      signal?: AbortSignal;
      monitor?: (monitor: EventTarget) => void;
    }): Promise<BrowserTranslator>;
  } }).Translator;
}
