/**
 * Parent side of the GPU detector iframe (see `ocr/gpu/index.ts`).
 *
 * The iframe is created lazily on the first GPU detection, kept for later pages,
 * and dropped when the OCR worker goes idle. Any failure disables the GPU path
 * for the rest of the document's life so a broken driver never slows OCR down.
 *
 * The offscreen OCR document has no `chrome.storage` access, so the state is kept
 * here and handed back to the background with the OCR result.
 */

const MOUNT_TIMEOUT = 20_000;
const RUN_TIMEOUT = 20_000;

let frame: HTMLIFrameElement | undefined;
let mounting: Promise<boolean> | undefined;
let broken = false;
let sequence = 0;
let state: 'idle' | 'ready' | 'cpu' = 'idle';
let detail = '';
const pending = new Map<number, { resolve: (values: Float32Array | undefined) => void; timer: ReturnType<typeof setTimeout> }>();

/** Why the GPU path is (not) usable — shown on the manga settings page. */
export function gpuDetectorState(): { state: 'idle' | 'ready' | 'cpu'; detail: string } {
  return { state, detail };
}

function fail(reason: string): void {
  state = 'cpu';
  detail = reason;
}

function settle(id: number, values: Float32Array | undefined): void {
  const entry = pending.get(id);
  if (!entry) return;
  pending.delete(id);
  clearTimeout(entry.timer);
  entry.resolve(values);
}

let listening = false;

function listen(): void {
  if (listening) return;
  listening = true;
  window.addEventListener('message', event => {
    if (!frame || event.source !== frame.contentWindow) return;
    const data = event.data as { type?: string; id?: number; values?: Float32Array; message?: string };
    if (data?.id === undefined) return;
    if (data.type === 'boxes' && data.values) {
      state = 'ready';
      detail = '';
      settle(data.id, data.values);
      return;
    }
    // No adapter, shader compile failure, unsupported model: stop trying.
    broken = true;
    fail(data.message ? String(data.message).slice(0, 300) : 'GPU 無法使用');
    settle(data.id, undefined);
  });
}

async function mount(): Promise<boolean> {
  if (broken) return false;
  if (mounting) return mounting;
  listen();
  mounting ??= (async (): Promise<boolean> => {
    // `navigator.gpu` is not in the DOM typings this project compiles against.
    const gpu = (navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown> } }).gpu;
    try {
      if (!gpu || !(await gpu.requestAdapter())) {
        broken = true;
        fail('瀏覽器沒有可用的 GPU（WebGPU）');
        return false;
      }
    } catch (error) {
      broken = true;
      fail(`無法取得 GPU：${String(error)}`);
      return false;
    }
    const element = document.createElement('iframe');
    element.src = chrome.runtime.getURL('ocr/gpu/index.html');
    element.style.display = 'none';
    element.setAttribute('aria-hidden', 'true');
    element.setAttribute('tabindex', '-1');
    // `load` fires after the frame's scripts have run, so no handshake is needed.
    const loaded = new Promise<boolean>(resolve => {
      const timer = setTimeout(() => resolve(false), MOUNT_TIMEOUT);
      element.addEventListener('load', () => { clearTimeout(timer); resolve(true); }, { once: true });
    });
    try {
      frame = element;
      (document.body ?? document.documentElement).append(element);
    } catch (error) {
      broken = true;
      fail(`無法建立 GPU 子頁面：${String(error)}`);
      return false;
    }
    if (await loaded) return true;
    releaseGpuDetector();
    broken = true;
    fail('GPU 模組載入逾時');
    return false;
  })();
  return mounting;
}

/** Runs the YOLO detector on the GPU. Returns undefined when the GPU is unusable. */
export async function detectOnGpu(rgb: Float32Array, size: number): Promise<Float32Array | undefined> {
  if (pending.size) return undefined;
  try {
    if (!(await mount())) return undefined;
    const target = frame?.contentWindow;
    if (!target) return undefined;
    const id = ++sequence;
    return await new Promise<Float32Array | undefined>(resolve => {
      const timer = setTimeout(() => {
        pending.delete(id);
        broken = true;
        fail('GPU 偵測逾時');
        resolve(undefined);
      }, RUN_TIMEOUT);
      pending.set(id, { resolve, timer });
      // No transfer list: the caller keeps its copy for the CPU fallback.
      target.postMessage({ type: 'detect', id, rgb, size }, '*');
    });
  } catch (error) {
    fail(`GPU 執行失敗：${String(error)}`);
    return undefined;
  }
}

/** Drops the iframe (and its GPU session) when the OCR worker goes idle. */
export function releaseGpuDetector(): void {
  for (const id of [...pending.keys()]) settle(id, undefined);
  frame?.remove();
  frame = undefined;
  mounting = undefined;
  broken = false;
  state = 'idle';
  detail = '';
}
