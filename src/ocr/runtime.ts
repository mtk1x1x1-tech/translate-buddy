import type * as Onnx from 'onnxruntime-web/wasm';

let configured = false;

/**
 * Worker count for the ONNX runtime.
 *
 * `crossOriginIsolated` (enabled by the COOP/COEP entries in the manifest) is what
 * makes SharedArrayBuffer — and therefore a multi-threaded wasm runtime — available.
 * Without it the runtime quietly falls back to one thread: the manga detector goes
 * from ~2.6 s to ~0.35 s and a CharSpot crop from ~170 ms to ~55 ms once threads are on.
 */
export function ortThreads(): number {
  if (!crossOriginIsolated) return 1;
  const cores = navigator.hardwareConcurrency || 4;
  return Math.max(2, Math.min(16, cores - 2));
}

export function onnxRuntime(): typeof Onnx | undefined {
  const ort = (globalThis as typeof globalThis & { ort?: typeof Onnx }).ort;
  if (!ort) return undefined;
  // Session creation reads these once, so they must be set before the first one.
  if (!configured) {
    configured = true;
    ort.env.wasm.wasmPaths = chrome.runtime.getURL('ocr/');
    ort.env.wasm.numThreads = ortThreads();
  }
  return ort;
}
