// Direct-mapped slots bound storage without an index or cross-tab read/modify/write.
// A collision evicts an entry; only the full SHA-256 digest can match.
const slot = (hash: string) => `pageCache:v1:${parseInt(hash.slice(0, 4), 16) % 1024}`;
const lifetime = 14 * 86400_000;

export async function digest(value: unknown): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
}

export async function readCachedPages(keys: string[]): Promise<Array<string[] | undefined>> {
  if (!keys.length) return [];
  const stored = await chrome.storage.local.get(keys.map(slot));
  return keys.map(key => {
    const record = stored[slot(key)];
    if (record?.key === key && record.until > Date.now() && Array.isArray(record.parts) &&
        record.parts.length && record.parts.every((v: unknown) => typeof v === 'string' && v.trim())) return record.parts;
  });
}

export async function saveCachedPage(key: string, parts: string[]) {
  const record = { key, parts, until: Date.now() + lifetime };
  if (new TextEncoder().encode(JSON.stringify(record)).length <= 3072) {
    await chrome.storage.local.set({ [slot(key)]: record });
  }
}

export function clearPageCache() {
  return chrome.storage.local.remove(Array.from({ length: 1024 }, (_, i) => `pageCache:v1:${i}`));
}
