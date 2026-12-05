/**
 * Detector host running inside an iframe of the OCR page.
 *
 * The WebGPU execution provider only exists in onnxruntime-web's `webgpu` build,
 * and that build cannot replace the `wasm` build in the OCR page: it is compiled
 * with a reduced operator set, which CharSpot's graph needs (`Cast`, int64 ops).
 * Two runtimes therefore cannot live in one global, so the detector gets its own
 * document and the page talks to it over postMessage.
 */
import type * as Onnx from 'onnxruntime-web/webgpu';

let session: Promise<Onnx.InferenceSession> | undefined;

function runtime(): typeof Onnx | undefined {
  return (globalThis as typeof globalThis & { ort?: typeof Onnx }).ort;
}

function load(): Promise<Onnx.InferenceSession> {
  session ??= (async () => {
    const ort = runtime();
    if (!ort) throw new Error('WebGPU 執行環境無法載入');
    ort.env.wasm.wasmPaths = chrome.runtime.getURL('ocr/');
    // All the heavy work runs on the GPU; the wasm fallback only handles the
    // shape ops the backend keeps on the CPU.
    ort.env.wasm.numThreads = 1;
    return ort.InferenceSession.create(chrome.runtime.getURL('ocr/yolo26n.onnx'), {
      executionProviders: ['webgpu', 'wasm'],
    });
  })();
  return session;
}

interface DetectMessage {
  type?: string;
  id?: number;
  rgb?: Float32Array;
  size?: number;
}

window.addEventListener('message', event => {
  if (event.source !== parent) return;
  const message = event.data as DetectMessage;
  if (message?.type !== 'detect' || message.id === undefined || !message.rgb || !message.size) return;
  void (async () => {
    const ort = runtime();
    try {
      const runner = await load();
      const tensor = new ort!.Tensor('float32', message.rgb!, [1, 3, message.size!, message.size!]);
      const started = performance.now();
      const outputs = await runner.run({ [runner.inputNames[0]]: tensor });
      try {
        const values = await outputs[runner.outputNames[0]].getData() as Float32Array;
        parent.postMessage({ type: 'boxes', id: message.id, values, ms: Math.round(performance.now() - started) },
          '*', [values.buffer]);
      } finally {
        for (const output of Object.values(outputs)) output.dispose();
        tensor.dispose();
      }
    } catch (error) {
      // A failed session must not poison the next attempt.
      session = undefined;
      parent.postMessage({ type: 'failed', id: message.id, message: String(error) }, '*');
    }
  })();
});
