// Page-local cache: never persists page text to disk.
const cache = new Map<string, string>();
const pending = new Map<string, Promise<string>>();
let cacheCharacters = 0;
let cooldownUntil = 0;

export function cancelGoogleRequests(): void {
  pending.clear();
}

/**
 * How long Google is known to be rate-limiting us (0 = healthy). A blocked
 * IP answers 429 for every endpoint, so retrying per batch only adds latency:
 * the caller skips the direct path and lets a fallback engine take over.
 */
export function googleCooldownMs(): number {
  return Math.max(0, cooldownUntil - Date.now());
}

const COOLDOWN_KEY = 'engineCooldownUntil';

/**
 * Reload the breaker state the service worker persisted, so a new page does
 * not waste a request rediscovering that Google is rate-limiting this IP.
 */
export async function hydrateGoogleCooldown(): Promise<void> {
  try {
    const stored = await chrome.storage.local.get(COOLDOWN_KEY);
    const map = (stored?.[COOLDOWN_KEY] ?? {}) as Record<string, unknown>;
    const until = Number(map.google) || 0;
    if (until > cooldownUntil) cooldownUntil = until;
  } catch {
    // storage unavailable — the in-memory breaker still works
  }
}

export async function translateGoogleText(
  text: string, source: string, target: string, endpoint: string, signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const key = JSON.stringify([endpoint, source, target, text]);
  const cached = cache.get(key);
  if (cached !== undefined) {
    cache.delete(key);
    cache.set(key, cached);
    return cached;
  }
  const existing = pending.get(key);
  if (existing) return existing;
  const request = (async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      // Circuit breaker: while Google is blocking us, fail instantly so the
      // batch can move on to the fallback engine instead of stalling.
      if (cooldownUntil > Date.now()) throw new Error('Google 暫時限流');
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body: new URLSearchParams({ client: 'gtx', sl: source, tl: target, dt: 't', q: text }).toString(),
        signal,
      });
      if (response.status === 429) {
        // IP-level quota. Retrying immediately is pointless and blocks the
        // page; back off for a minute (honour Retry-After when it is longer).
        const header = response.headers.get('Retry-After');
        const seconds = header ? Number(header) : NaN;
        const retryMs = Number.isFinite(seconds) ? seconds * 1000 : 60_000;
        cooldownUntil = Math.max(cooldownUntil, Date.now() + Math.min(600_000, Math.max(30_000, retryMs)));
        throw new Error('Google HTTP 429');
      }
      if (response.status === 503) {
        // Transient overload — one short retry is worth it.
        if (!attempt) {
          await new Promise<void>((resolve, reject) => {
            const aborted = () => { clearTimeout(timer); reject(signal.reason); };
            const timer = setTimeout(() => { signal.removeEventListener('abort', aborted); resolve(); }, 1000);
            signal.addEventListener('abort', aborted, { once: true });
          });
          continue;
        }
        cooldownUntil = Math.max(cooldownUntil, Date.now() + 2000);
      }
      if (!response.ok) throw new Error(`Google HTTP ${response.status}`);
      const data = await response.json();
      if (!Array.isArray(data?.[0])) throw new Error('Google 回應格式錯誤');
      const translated = data[0].map((pair: unknown[]) => typeof pair?.[0] === 'string' ? pair[0] : '').join('');
      if (!translated) throw new Error('Google 未回傳譯文');
      signal.throwIfAborted();
      const size = key.length + translated.length;
      if (size <= 2_000_000) {
        while (cache.size >= 500 || cacheCharacters + size > 2_000_000) {
          const oldest = cache.keys().next().value!;
          cacheCharacters -= oldest.length + cache.get(oldest)!.length;
          cache.delete(oldest);
        }
        cache.set(key, translated);
        cacheCharacters += size;
      }
      return translated;
    }
    throw new Error('Google 暫時限流');
  })();
  pending.set(key, request);
  try { return await request; }
  finally { if (pending.get(key) === request) pending.delete(key); }
}
