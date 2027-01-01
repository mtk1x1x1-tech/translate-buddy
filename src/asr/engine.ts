/**
 * TinyASR 引擎橋——執行在 offscreen 文件（ocr/index.html）裡。
 *
 * Chrome 同一時間只能有一個 offscreen 文件，那個名額已給漫畫 OCR；
 * ASR 共用同一文件，由 ocr/index.ts 呼叫 installTinyAsrEngine() 掛上自己的
 * 訊息監聽。音訊chunk由內容腳本直接送來（背景只轉送控制訊息並確保文件存在），
 * 辨識事件用 chrome.runtime.sendMessage 廣播回內容腳本（與 MANGA_OCR_FIRST_PASS
 * 同一模式；背景對 ASR_* 廣播／chunk 一律不回話，避免 sender 端 lastError）。
 *
 * 模型檔（語言包＋Silero VAD）執行期從 huggingface.co 下載一次，快取在
 * Cache Storage（與 charspot 同一模式）；音訊永不離開本機。
 */

import {
  TINYASR_LIB_VERSION, TINYASR_MODELS_JSON, canonicalAsrCode, findTinyAsrEntry,
  normalizeAsrCode, resolveTinyAsrModel,
  type TinyAsrModelEntry, type TinyAsrModelList,
} from './models';

const CACHE = 'tinyasr-models-v1';
/** models.json 快取寿命：官方 INTEGRATION.md 建議約一天重取一次。 */
const MODELS_JSON_TTL = 24 * 3600_000;
/** 单一 chunk 上限 8 秒（16 kHz），防止异常大的訊息。 */
const MAX_CHUNK_SAMPLES = 8 * 16000;
/** 闲置 5 分钟没有新请求就终止 worker，释放约 120 MB 記憶體。 */
const IDLE_RELEASE_MS = 5 * 60_000;
const DOWNLOAD_TIMEOUT = 8 * 60_000;
const STEP_TIMEOUT = 3 * 60_000;

interface SessionState {
  id: string;
  lang: string;
  file: string;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function withTimeout<T>(promise: Promise<T>, message: string, ms = STEP_TIMEOUT): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer)) as Promise<T>;
}

/** DecompressionStream 在部分 TS lib 版本没有型别，用 globalThis 取构造函数。 */
const gunzipCtor = (globalThis as unknown as {
  DecompressionStream?: new (format: string) => {
    readable: ReadableStream<Uint8Array>;
    writable: WritableStream<Uint8Array>;
  };
}).DecompressionStream;

async function gunzip(bytes: ArrayBuffer): Promise<ArrayBuffer> {
  if (!gunzipCtor) throw new Error('此瀏覽器無法解壓語言包（缺少 DecompressionStream）');
  const stream = new Blob([bytes]).stream().pipeThrough(new gunzipCtor('gzip'));
  return new Response(stream).arrayBuffer();
}

function broadcast(message: Record<string, unknown>): void {
  void chrome.runtime.sendMessage(message).catch(() => undefined);
}

let worker: Worker | undefined;
let readyPromise: Promise<number> | undefined;
let wasmPromise: Promise<ArrayBuffer> | undefined;
let readyD: Deferred<number> | undefined;
let loadedD: Deferred<void> | undefined;
let startedD: Deferred<void> | undefined;
let stoppedD: Deferred<void> | undefined;
let session: SessionState | undefined;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let installed = false;

function resetWorker(): void {
  clearTimeout(idleTimer);
  worker?.terminate();
  worker = undefined;
  readyPromise = undefined;
  readyD = undefined;
  loadedD = undefined;
  startedD = undefined;
  stoppedD = undefined;
  session = undefined;
}

function failWorker(error: Error): void {
  const id = session?.id;
  readyD?.reject(error);
  loadedD?.reject(error);
  startedD?.reject(error);
  stoppedD?.reject(error);
  resetWorker();
  if (id) broadcast({ type: 'ASR_ERROR', sessionId: id, text: error.message });
}

function postToWorker(message: Record<string, unknown>, transfer?: Transferable[]): void {
  if (!worker) throw new Error('TinyASR worker 未在執行');
  worker.postMessage(message, transfer ?? []);
}

function onWorkerMessage(event: MessageEvent): void {
  const message = (event.data ?? {}) as {
    type?: string; sessionId?: string; version?: number; ev?: unknown; text?: string;
  };
  switch (message.type) {
    case 'ready':
      readyD?.resolve(Number(message.version) || TINYASR_LIB_VERSION);
      break;
    case 'loaded':
      loadedD?.resolve();
      break;
    case 'started':
      startedD?.resolve();
      break;
    case 'stopped':
      stoppedD?.resolve();
      break;
    case 'events':
      if (message.sessionId && Array.isArray(message.ev)) {
        broadcast({ type: 'ASR_EVENTS', sessionId: message.sessionId, ev: message.ev });
      }
      break;
    case 'error':
      failWorker(new Error(String(message.text ?? 'TinyASR 辨識失敗')));
      break;
  }
}

/** worker 不存在时创建并初始化 WASM；回传函式庫版本（models.json 解析要用）。 */
async function ensureWorker(): Promise<number> {
  clearTimeout(idleTimer);
  if (worker && readyPromise) return readyPromise;
  const instance = new Worker(chrome.runtime.getURL('ocr/asr-worker.js'));
  instance.onmessage = onWorkerMessage;
  instance.onerror = () => failWorker(new Error('TinyASR worker 當掉'));
  worker = instance;
  wasmPromise ??= fetch(chrome.runtime.getURL('ocr/tinyasr.wasm'))
    .then(response => {
      if (!response.ok) throw new Error('無法載入 TinyASR 引擎（缺少 tinyasr.wasm）');
      return response.arrayBuffer();
    })
    .catch(error => {
      wasmPromise = undefined;
      throw error;
    });
  readyD = deferred<number>();
  readyPromise = readyD.promise;
  const wasm = await wasmPromise;
  // wasm 不 transfer：緩衝區留下來給下一次重建 worker 用。
  postToWorker({ type: 'init', wasm });
  return readyPromise;
}

/** models.json：快取约一天；网络失败时回落旧快取（官方建议的离线行为）。 */
async function loadModelsJson(): Promise<TinyAsrModelList> {
  const store = await caches.open(CACHE);
  const cached = await store.match(TINYASR_MODELS_JSON);
  const fromCache = async (): Promise<TinyAsrModelList | undefined> => {
    if (!cached) return undefined;
    try {
      const wrapper = await cached.json() as { at?: number; body?: TinyAsrModelList };
      if (Date.now() - (wrapper.at ?? 0) < MODELS_JSON_TTL && Array.isArray(wrapper.body)) return wrapper.body;
    } catch {
      /* 快取损坏：当作没有 */
    }
    return undefined;
  };
  const fresh = await fromCache();
  if (fresh) return fresh;
  try {
    const response = await fetch(TINYASR_MODELS_JSON, { credentials: 'omit', signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`models.json HTTP ${response.status}`);
    const body = await response.json() as TinyAsrModelList;
    if (!Array.isArray(body)) throw new Error('models.json 格式错误');
    await store.put(TINYASR_MODELS_JSON, new Response(JSON.stringify({ at: Date.now(), body })))
      .catch(() => undefined);
    return body;
  } catch (error) {
    // 网络失败：即使快取过期也比没有好（INTEGRATION.md：先继续用旧档）。
    const stale = cached
      ? await cached.json().then(wrapper => (wrapper as { body?: TinyAsrModelList }).body).catch(() => undefined)
      : undefined;
    if (Array.isArray(stale)) return stale;
    throw error;
  }
}

/** 下载（快取优先）；带进度回调。回传的是 gz 原始字节，由调用端 gunzip。 */
async function download(url: string, label: string, onProgress: (text: string) => void): Promise<ArrayBuffer> {
  const store = await caches.open(CACHE);
  const cached = await store.match(url);
  if (cached) return cached.arrayBuffer();
  const response = await fetch(url, { credentials: 'omit', signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT) });
  if (!response.ok) throw new Error(`無法下載${label}（HTTP ${response.status}）`);
  const total = Number(response.headers.get('Content-Length')) || 0;
  const reader = response.body?.getReader();
  if (!reader) {
    const bytes = await response.arrayBuffer();
    await store.put(url, new Response(bytes)).catch(() => undefined);
    return bytes;
  }
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    size += value.length;
    if (total) onProgress(`下載${label}… ${Math.min(99, Math.round((size / total) * 100))}%`);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  await store.put(url, new Response(bytes)).catch(() => undefined);
  return bytes.buffer;
}

/** 语言码 → 解析表里的实际码（含 'zh'→首个变体这类回落）。 */
function resolveCode(lang: string, resolved: Map<string, TinyAsrModelEntry>): string {
  const code = normalizeAsrCode(lang);
  if (resolved.has(code)) return code;
  const base = code.split('-')[0];
  if (resolved.has(base)) return base;
  for (const key of resolved.keys()) {
    if (key.startsWith(`${base}-`)) return key;
  }
  throw new Error(`TinyASR 不支援這個語言：${lang}`);
}

function scheduleIdleRelease(): void {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (session) return;
    resetWorker();
  }, IDLE_RELEASE_MS);
}

async function startSession(id: string, lang: string): Promise<void> {
  if (session) await stopSession(session.id).catch(() => undefined);
  const version = await ensureWorker();
  const entries = await loadModelsJson();
  const resolved = resolveTinyAsrModel(entries, version);
  const code = resolveCode(lang, resolved);
  const entry = findTinyAsrEntry(resolved, code);
  if (!entry) throw new Error(`TinyASR 不支援這個語言：${lang}`);
  const vadEntry = findTinyAsrEntry(resolved, 'silero-vad');
  if (!vadEntry) throw new Error('TinyASR 缺少語音偵測模型（silero-vad）');
  const notify = (text: string): void => { broadcast({ type: 'ASR_PROGRESS', sessionId: id, text }); };
  notify(`準備 TinyASR（${canonicalAsrCode(entry, code)}）…`);
  const vad = await gunzip(await download(vadEntry.model, '語音偵測模型', notify));
  loadedD = deferred<void>();
  const model = await gunzip(await download(entry.model, `${code} 語言包`, notify));
  notify('載入模型到記憶體…');
  postToWorker({ type: 'model', file: entry.model, buf: model, vad });
  await withTimeout(loadedD.promise, '模型載入逾時');
  startedD = deferred<void>();
  session = { id, lang: code, file: entry.model };
  postToWorker({ type: 'start', sessionId: id, file: entry.model, lang: code });
  await withTimeout(startedD.promise, '無法開始辨識');
}

async function stopSession(id: string): Promise<void> {
  if (!session || session.id !== id) return;
  stoppedD = deferred<void>();
  try {
    postToWorker({ type: 'stop', sessionId: id });
    await withTimeout(stoppedD.promise, '停止辨識逾時');
  } finally {
    session = undefined;
    scheduleIdleRelease();
  }
}

function forwardChunk(payload: { sessionId?: string; pcm?: ArrayBuffer | Float32Array } | undefined): void {
  if (!session || payload?.sessionId !== session.id || !payload.pcm) return;
  const samples = payload.pcm instanceof Float32Array
    ? payload.pcm
    : payload.pcm instanceof ArrayBuffer ? new Float32Array(payload.pcm) : undefined;
  if (!samples || samples.length === 0 || samples.length > MAX_CHUNK_SAMPLES) return;
  try {
    postToWorker({ type: 'audio', sessionId: session.id, pcm: samples.buffer }, [samples.buffer]);
  } catch {
    /* worker 已不在：下一次事件超时会让内容脚本收尾 */
  }
}

function onEngineMessage(
  message: { type?: string; payload?: { action?: string; sessionId?: string; lang?: string; pcm?: ArrayBuffer | Float32Array } },
  sender: chrome.runtime.MessageSender,
  respond: (response?: unknown) => void,
): boolean | void {
  if (sender.id !== chrome.runtime.id) return;
  if (message?.type === 'ASR_AUDIO_CHUNK') {
    forwardChunk(message.payload);
    return;
  }
  if (message?.type !== 'ASR_CONTROL') return;
  const id = String(message.payload?.sessionId ?? '');
  if (message.payload?.action === 'start' && id) {
    void startSession(id, String(message.payload.lang ?? 'en')).then(
      () => respond({ ok: true }),
      (error: unknown) => respond({ ok: false, error: { message: String((error as Error)?.message ?? error) } }),
    );
    return true;
  }
  if (message.payload?.action === 'stop' && id) {
    void stopSession(id).then(
      () => respond({ ok: true }),
      (error: unknown) => respond({ ok: false, error: { message: String((error as Error)?.message ?? error) } }),
    );
    return true;
  }
  respond({ ok: false, error: { message: 'ASR 控制訊息無效' } });
}

/** 由 offscreen 页面（ocr/index.ts）呼叫一次。 */
export function installTinyAsrEngine(): void {
  if (installed) return;
  installed = true;
  chrome.runtime.onMessage.addListener(onEngineMessage);
}