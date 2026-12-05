import type * as Onnx from 'onnxruntime-web/wasm';
import type { ImageBox } from '../shared/image';
import { detectOnGpu, gpuDetectorState } from './gpu-bridge';
import { onnxRuntime } from './runtime';

const INPUT_SIZE = 1280;
let session: Promise<Onnx.InferenceSession> | undefined;

export async function warmMangaDetector(): Promise<Onnx.InferenceSession | undefined> {
  const ort = onnxRuntime();
  if (!ort) return undefined;
  session ??= ort.InferenceSession.create(chrome.runtime.getURL('ocr/yolo26n.onnx'), {
    executionProviders: ['wasm'],
  }).catch(error => {
    session = undefined;
    throw error;
  });
  return session;
}

interface DetectedText extends ImageBox {
  confidence: number;
}

export async function releaseMangaDetector(): Promise<void> {
  const previous = session;
  session = undefined;
  const runner = await previous?.catch(() => undefined);
  await runner?.release();
}

export function detectorBoxes(
  output: Float32Array, imageWidth: number, imageHeight: number, inputSize = INPUT_SIZE,
): DetectedText[] {
  const scale = inputSize / Math.max(imageWidth, imageHeight);
  const scaledWidth = imageWidth * scale;
  const scaledHeight = imageHeight * scale;
  const offsetX = (inputSize - scaledWidth) / 2;
  const offsetY = (inputSize - scaledHeight) / 2;
  const clamp = (value: number) => Math.max(0, Math.min(1, value));
  const candidates: DetectedText[] = [];
  for (let i = 0; i + 5 < output.length; i += 6) {
    const [x1, y1, x2, y2, score] = output.subarray(i, i + 5);
    if (![x1, y1, x2, y2, score].every(Number.isFinite) || score < .26) continue;
    const x = clamp((x1 - offsetX) / scaledWidth);
    const y = clamp((y1 - offsetY) / scaledHeight);
    const width = clamp((x2 - offsetX) / scaledWidth) - x;
    const height = clamp((y2 - offsetY) / scaledHeight) - y;
    if (width * imageWidth < 8 || height * imageHeight < 13 || width * height > .17) continue;
    candidates.push({ x, y, width, height, confidence: score });
  }
  const boxes: DetectedText[] = [];
  for (const box of candidates.sort((a, b) => b.confidence - a.confidence)) {
    if (!boxes.some(existing => overlap(box, existing) >= .78)) boxes.push(box);
    if (boxes.length >= 40) break;
  }
  return boxes;
}

export function overlap(a: ImageBox, b: ImageBox): number {
  const width = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const height = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return width * height / (a.width * a.height);
}

export async function detectMangaText(
  canvas: HTMLCanvasElement, fast: boolean, gpu = false,
  onBackend?: (backend: 'ready' | 'cpu', detail?: string) => void,
): Promise<DetectedText[]> {
  const size = fast ? 1024 : INPUT_SIZE;
  const scale = size / Math.max(canvas.width, canvas.height);
  const width = canvas.width * scale;
  const height = canvas.height * scale;
  const sample = new OffscreenCanvas(size, size);
  const context = sample.getContext('2d', { willReadFrequently: true })!;
  context.fillStyle = '#727272';
  context.fillRect(0, 0, size, size);
  context.drawImage(canvas, (size - width) / 2, (size - height) / 2, width, height);
  const { data } = context.getImageData(0, 0, size, size);
  const plane = size * size;
  const rgb = new Float32Array(plane * 3);
  for (let i = 0; i < plane; i++) {
    rgb[i] = data[i * 4] / 255;
    rgb[i + plane] = data[i * 4 + 1] / 255;
    rgb[i + plane * 2] = data[i * 4 + 2] / 255;
  }

  if (gpu) {
    const gpuRun = detectOnGpu(rgb, size);
    // The first run can spend seconds compiling shaders. Warm it in the
    // background and start the CPU detector immediately for this page.
    if (gpuDetectorState().state === 'ready') {
      let timer: number | undefined;
      const values = await Promise.race([
        gpuRun,
        new Promise<undefined>(resolve => { timer = window.setTimeout(resolve, 500); }),
      ]).finally(() => clearTimeout(timer));
      if (values) {
        onBackend?.('ready');
        return detectorBoxes(values, canvas.width, canvas.height, size);
      }
    }
    const gpuState = gpuDetectorState();
    onBackend?.('cpu', gpuState.detail || (gpuState.state === 'idle' ? 'GPU 正在暖機' : 'GPU 未及時回傳'));
  }

  const ort = onnxRuntime();
  const runner = await warmMangaDetector();
  if (!ort || !runner) return [];
  const tensor = new ort.Tensor('float32', rgb, [1, 3, size, size]);
  try {
    const result = await runner.run({ [runner.inputNames[0]]: tensor });
    const boxes = result[runner.outputNames[0]];
    try {
      const values = await boxes.getData();
      return values instanceof Float32Array ? detectorBoxes(values, canvas.width, canvas.height, size) : [];
    } finally {
      boxes.dispose();
    }
  } finally {
    tensor.dispose();
  }
}
