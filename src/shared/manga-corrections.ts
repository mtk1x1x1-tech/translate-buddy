/** Manual manga-bubble corrections persisted across reloads.
 *
 * Keyed by image source URL, then by the exact source text + direction, so a
 * corrected bubble keeps its translation when the reader reloads the same
 * image. Storage lives in chrome.storage.local and is only read/written by the
 * background (content scripts never write preference storage — CONTRIBUTING.md §2.2).
 */
export interface MangaCorrectionEntry {
  text: string;
  vertical: boolean;
  translated: string;
}

export type MangaCorrectionStore = Record<string, Record<string, MangaCorrectionEntry>>;

export const MANGA_CORRECTIONS_KEY = 'mangaCorrections';
/** Upper bound on remembered images so the store cannot grow without limit. */
export const MAX_CORRECTED_IMAGES = 200;

export function correctionBlockKey(text: string, vertical: boolean): string {
  return `${vertical ? 'v' : 'h'}\u0000${text}`;
}

/** Apply remembered corrections to freshly translated blocks. Blocks are
 * matched by exact source text + direction; OCR drift means a corrected line
 * only re-applies when its text comes back identical. */
export function applyMangaCorrections(
  store: MangaCorrectionStore | undefined,
  imageKey: string | undefined,
  blocks: ReadonlyArray<{ text: string; vertical?: boolean }>,
  translations: readonly string[],
): { translations: string[]; corrected: number } {
  const saved = imageKey ? store?.[imageKey] : undefined;
  if (!saved) return { translations: [...translations], corrected: 0 };
  const next = [...translations];
  let corrected = 0;
  blocks.forEach((block, index) => {
    const entry = saved[correctionBlockKey(block.text, block.vertical === true)];
    if (entry?.translated.trim()) {
      next[index] = entry.translated;
      corrected++;
    }
  });
  return { translations: next, corrected };
}

/** Keep the most recently added images (object key order = insertion order). */
export function trimMangaCorrectionStore(store: MangaCorrectionStore): MangaCorrectionStore {
  const keys = Object.keys(store);
  if (keys.length <= MAX_CORRECTED_IMAGES) return store;
  const trimmed: MangaCorrectionStore = {};
  for (const key of keys.slice(keys.length - MAX_CORRECTED_IMAGES)) trimmed[key] = store[key];
  return trimmed;
}