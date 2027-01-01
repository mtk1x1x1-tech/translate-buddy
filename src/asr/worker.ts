/**
 * TinyASR 辨識 worker（獨立打包，無 import）。
 *
 * 改编自官方 demo dkaraush/tinyasr web/index.html 的 worker-src
 * （Apache-2.0，© Telegram／Dmytro Karaush）：所有 session 邏輯（串流、
 * 重解碼、Silero VAD、句尾偵測）都在 WASM 函式庫裡，這一層只搬位元組與 JSON。
 *
 * 與官方 demo 的差異：只保留單執行緒 build（不用 SharedArrayBuffer／helper
 * workers）、不載 tinypar（段落模型）、不加 tinylid（語言由設定明确給定）。
 *
 * 訊息protocol：
 *   in  {type:'init', wasm}                       → out {type:'ready', version}
 *   in  {type:'model', file, buf, vad}            → out {type:'loaded', file, ms}
 *   in  {type:'start', sessionId, file, lang}     → out {type:'started', sessionId}
 *   in  {type:'audio', sessionId, pcm}            → out {type:'events', sessionId, ev}
 *   in  {type:'stop', sessionId}                  → out {type:'events'…} + {type:'stopped'}
 *   任何階段失败                                     → out {type:'error', sessionId, text}
 *
 * 音訊：mono、16 kHz、float [-1, 1]（tinyasr.h 的固定要求）。
 */

interface WasmExports {
  memory: WebAssembly.Memory;
  tinyasr_alloc(size: number): number;
  tinyasr_dealloc(pointer: number, size: number): void;
  tinyasr_version(): number;
  tinyasr_load(asr: number, asrLen: number, vad: number, vadLen: number, err: number, errLen: number): number;
  tinyasr_free(models: number): void;
  tinyasr_clock(): number;
  tinyasr_session_new(
    models: number, lang: number, clock: number, beam: number, lowCpu: number, err: number, errLen: number,
  ): number;
  tinyasr_session_push(session: number, pcm: number, samples: number): number;
  tinyasr_session_finish(session: number): number;
  tinyasr_session_free(session: number): void;
}

interface WorkerMessage {
  type?: string;
  sessionId?: string;
  file?: string;
  lang?: string;
  wasm?: ArrayBuffer;
  buf?: ArrayBuffer;
  vad?: ArrayBuffer;
  pcm?: ArrayBuffer;
  version?: number;
  ev?: unknown;
  text?: string;
  ms?: number;
}

// DedicatedWorkerGlobalScope 在 lib.webworker.d.ts，本專案的 lib 只有 DOM——
// 这里宣告 worker 用到的最小接口，避免改 tsconfig。
interface WorkerScope {
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage(message: unknown): void;
}

const scope = self as unknown as WorkerScope;

let x: WasmExports | null = null;
let memory: WebAssembly.Memory | null = null;
const models = new Map<string, number>();
let vadBytes: Uint8Array | null = null;
let sessionPtr = 0;
let sessionId = '';
// 官方 demo 的选择：greedy。beam 4 在 wasm 慢约 20%，串流文字本来就走 greedy。
const BEAM = 1;

const mem = (): Uint8Array => new Uint8Array(memory!.buffer);

function readString(pointer: number): string | null {
  if (!pointer) return null;
  const bytes = mem();
  let end = pointer;
  while (bytes[end]) end++;
  return new TextDecoder().decode(bytes.slice(pointer, end));
}

function put(bytes: Uint8Array): [number, number] {
  const pointer = x!.tinyasr_alloc(bytes.length);
  mem().set(bytes, pointer);
  return [pointer, bytes.length];
}

function cString(text: string): [number, number] {
  return put(new TextEncoder().encode(text + '\0'));
}

function freePair(pair: [number, number]): void {
  x!.tinyasr_dealloc(pair[0], pair[1]);
}

/** 把 Float32 样本放进 WASM 線性記憶體跑回呼；回呼叫的返回值原样带出。 */
function withPcm(samples: Float32Array, run: (pointer: number) => number): number {
  const pointer = x!.tinyasr_alloc(samples.length * 4);
  new Float32Array(memory!.buffer, pointer, samples.length).set(samples);
  try {
    return run(pointer);
  } finally {
    x!.tinyasr_dealloc(pointer, samples.length * 4);
  }
}

/** push／finish 回傳的 JSON 由物件持有（下次呼叫前有效），不負責釋放。 */
function events(pointer: number): unknown[] {
  const text = readString(pointer);
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function loadModel(file: string, buffer: ArrayBuffer): void {
  if (models.has(file)) return;
  if (!vadBytes) throw new Error('缺少 Silero VAD 模型');
  if (!x) throw new Error('worker 未初始化');
  const asr = put(new Uint8Array(buffer));
  const vad = put(vadBytes);
  const err = x.tinyasr_alloc(256);
  mem()[err] = 0;
  const modelsPtr = x.tinyasr_load(asr[0], asr[1], vad[0], vad[1], err, 256);
  freePair(asr);
  freePair(vad);
  const reason = readString(err);
  x.tinyasr_dealloc(err, 256);
  // 函式庫会验模型檔（損毀／版本不符都回 NULL 附理由，不会崩）。
  if (!modelsPtr) throw new Error(reason || `無法載入 ${file}`);
  models.set(file, modelsPtr);
}

function newSession(file: string, lang: string): number {
  if (!x) throw new Error('worker 未初始化');
  const modelsPtr = models.get(file);
  if (!modelsPtr) throw new Error(`模型尚未載入：${file}`);
  const language = cString(lang);
  const err = x.tinyasr_alloc(512);
  mem()[err] = 0;
  const pointer = x.tinyasr_session_new(modelsPtr, language[0], x.tinyasr_clock(), BEAM, 0, err, 512);
  const reason = readString(err);
  freePair(language);
  x.tinyasr_dealloc(err, 512);
  if (!pointer) throw new Error(reason || '無法開始辨識');
  return pointer;
}

function stopSession(): void {
  if (!sessionPtr || !x) return;
  const final = x.tinyasr_session_finish(sessionPtr);
  scope.postMessage({ type: 'events', sessionId, ev: events(final) });
  x.tinyasr_session_free(sessionPtr);
  sessionPtr = 0;
}

scope.onmessage = (event: MessageEvent) => {
  const message = (event.data ?? {}) as WorkerMessage;
  try {
    switch (message.type) {
      case 'init': {
        if (!message.wasm) throw new Error('init 缺少 wasm');
        const instance = new WebAssembly.Instance(
          new WebAssembly.Module(message.wasm),
          { env: { now: () => performance.now() / 1000 } },
        );
        x = instance.exports as unknown as WasmExports;
        memory = x.memory;
        scope.postMessage({ type: 'ready', version: x.tinyasr_version() });
        break;
      }
      case 'model': {
        const began = performance.now();
        if (message.vad) vadBytes = new Uint8Array(message.vad);
        if (!message.buf || !message.file) throw new Error('model 缺少資料');
        loadModel(message.file, message.buf);
        scope.postMessage({ type: 'loaded', file: message.file, ms: performance.now() - began });
        break;
      }
      case 'start': {
        stopSession();
        sessionId = String(message.sessionId ?? '');
        sessionPtr = newSession(String(message.file ?? ''), String(message.lang ?? ''));
        scope.postMessage({ type: 'started', sessionId });
        break;
      }
      case 'audio': {
        if (sessionPtr && message.pcm) {
          const samples = new Float32Array(message.pcm);
          const result = withPcm(samples, pointer => x!.tinyasr_session_push(sessionPtr, pointer, samples.length));
          scope.postMessage({ type: 'events', sessionId, ev: events(result) });
        }
        break;
      }
      case 'stop': {
        stopSession();
        scope.postMessage({ type: 'stopped', sessionId });
        break;
      }
    }
  } catch (error) {
    scope.postMessage({
      type: 'error',
      sessionId: message.sessionId ?? sessionId,
      text: String((error as Error)?.stack ?? error),
    });
  }
};