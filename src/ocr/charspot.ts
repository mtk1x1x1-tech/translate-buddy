import type * as Onnx from 'onnxruntime-web/wasm';
import type { ImageText } from '../shared/image';
import { cleanJapaneseOcr } from './bubbles';
import { onnxRuntime } from './runtime';

const MODELS = {
  nano: {
    revision: '978dc91bde3bcb36eed3cf2de679d607d1d0f30b',
    modelBytes: 6926056, modelHash: 'f4fc3f4d59f982f050dd4f57bde0e8d7335041a224c3813a5dfbc20c34b0e28c',
    vocabBytes: 48538, vocabHash: '9f1059427b54216c869dbf1244157f86bef74b1a0061c46a6001402c6f0c1dbf',
    cells: 196,
  },
  small: {
    revision: '72ca29202673880ca9c67b1c02c107535be4472b',
    modelBytes: 43992111, modelHash: '05fb79760f8e3dbc989b61f23a34c46b511818a2166573ce7e41d994f4403843',
    vocabBytes: 62244, vocabHash: '9f72fc7852b1432bcb61b3b94b2e4cd8abef52b01e9051550a6a3070e2b314d5',
    cells: 256,
  },
} as const;
type Model = keyof typeof MODELS;
export const CHARSPOT_CACHE = 'manga-ocr-charspot-v1';
export const CHARSPOT_SIZES = { nano: MODELS.nano.modelBytes, small: MODELS.small.modelBytes } as const;

function assetUrl(model: Model, name: 'model.onnx' | 'vocab.json'): string {
  return `https://huggingface.co/muscgab/manga-ocr-charspot-${model}/resolve/${MODELS[model].revision}/${name}`;
}

/** Every cache entry a model needs — used by the settings page to report and clear downloads. */
export function charspotUrls(model: Model): string[] {
  return [assetUrl(model, 'model.onnx'), assetUrl(model, 'vocab.json')];
}

interface Reader {
  model: Model;
  ort: typeof Onnx;
  session: Onnx.InferenceSession;
  characters: string[];
}

export type CharspotModel = 'fast' | 'full';

// Both models may be resident at once: hybrid mode reads every bubble with Nano
// and re-reads the uncertain ones with Small.
const active = new Map<Model, Promise<Reader>>();
const retryAfter: Partial<Record<Model, number>> = {};

async function readAsset(model: Model, name: 'model.onnx' | 'vocab.json', size: number, sha256: string): Promise<ArrayBuffer> {
  const url = assetUrl(model, name);
  const store = await caches.open(CHARSPOT_CACHE);
  const cached = await store.match(url);
  const response = cached ?? await fetch(url, { credentials: 'omit', signal: AbortSignal.timeout(30_000) });
  if (!response.ok || Number(response.headers.get('Content-Length')) > size) {
    await response.body?.cancel();
    throw new Error('無法下載漫畫 OCR 模型');
  }
  const bytes = await response.arrayBuffer();
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const hex = Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
  if (bytes.byteLength !== size || hex !== sha256) {
    if (cached) await store.delete(url);
    throw new Error('漫畫 OCR 模型完整性驗證失敗');
  }
  if (!cached) await store.put(url, new Response(bytes)).catch(() => {});
  return bytes;
}

export async function releaseCharspot(): Promise<void> {
  const previous = [...active.values()];
  active.clear();
  for (const load of previous) await (await load.catch(() => undefined))?.session.release();
}

export async function charspotReader(quality: CharspotModel): Promise<Reader> {
  const model: Model = quality === 'fast' ? 'nano' : 'small';
  const cached = active.get(model);
  if (cached) return cached;
  if ((retryAfter[model] ?? 0) > Date.now()) throw new Error('漫畫 OCR 模型暫時無法下載');
  const ort = onnxRuntime();
  if (!ort) throw new Error('本機漫畫 OCR 無法初始化');
  const info = MODELS[model];
  const load = (async (): Promise<Reader> => {
    const [weights, vocab] = await Promise.all([
      readAsset(model, 'model.onnx', info.modelBytes, info.modelHash),
      readAsset(model, 'vocab.json', info.vocabBytes, info.vocabHash),
    ]);
    const entries = JSON.parse(new TextDecoder().decode(vocab)).characters as string[];
    const marks = ['!', '?'];
    const combos = marks.flatMap(a => marks.map(b => a + b));
    const characters = [...entries, ...Array(Math.max(0, 6818 - entries.length)).fill(''),
      ...combos, ...combos.flatMap(pair => marks.map(mark => pair + mark))];
    const session = await ort.InferenceSession.create(new Uint8Array(weights), { executionProviders: ['wasm'] });
    return { model, ort, session, characters };
  })();
  active.set(model, load);
  try {
    return await load;
  } catch (error) {
    if (active.get(model) === load) active.delete(model);
    retryAfter[model] = Date.now() + 30_000;
    throw error;
  }
}

export function charspotGrid(width: number, height: number, budget: number) {
  // The model expects aspect-preserving content in 16-pixel input cells.
  let min = 0;
  let max = 16 * budget / Math.max(width, height);
  for (let step = 0; step < 32; step++) {
    const mid = (min + max) / 2;
    if (Math.ceil(width * mid / 16) * Math.ceil(height * mid / 16) <= budget) min = mid;
    else max = mid;
  }
  const w = 16 * Math.max(1, Math.ceil(width * min / 16));
  const h = 16 * Math.max(1, Math.ceil(height * min / 16));
  return {
    w, h,
    rw: Math.max(1, Math.min(w, Math.round(width * min))),
    rh: Math.max(1, Math.min(h, Math.round(height * min))),
  };
}

export function readCharspotOutput(
  boxes: ArrayLike<number>, scores: ArrayLike<number>, ids: ArrayLike<number | bigint>,
  order: ArrayLike<number | bigint>, characters: readonly string[], width: number, height: number, minimumScore: number,
): ImageText | undefined {
  const glyphs: string[] = [];
  let score = 0;
  let left = 1, top = 1, right = 0, bottom = 0;
  for (let i = 0; i < Math.min(order.length, 180); i++) {
    const index = Number(order[i]);
    if (!Number.isInteger(index) || index < 0 || index >= ids.length || index * 4 + 3 >= boxes.length) continue;
    const glyph = characters[Number(ids[index])];
    const [x1, y1, x2, y2] = [boxes[index * 4], boxes[index * 4 + 1], boxes[index * 4 + 2], boxes[index * 4 + 3]];
    if (!glyph || ![x1, y1, x2, y2, scores[index]].every(Number.isFinite) ||
        x2 <= x1 || y2 <= y1 || (x1 + x2) / 2 >= width || (y1 + y2) / 2 >= height) continue;
    glyphs.push(glyph);
    score += scores[index];
    left = Math.min(left, Math.max(0, x1 / width));
    top = Math.min(top, Math.max(0, y1 / height));
    right = Math.max(right, Math.min(1, x2 / width));
    bottom = Math.max(bottom, Math.min(1, y2 / height));
  }
  if (!glyphs.length || score / glyphs.length < minimumScore || !(right > left && bottom > top)) return;
  const text = cleanJapaneseOcr(glyphs.join(''), 75 + 20 * score / glyphs.length);
  return text ? { text, x: left, y: top, width: right - left, height: bottom - top, vertical: true } : undefined;
}

export async function readCharspot(reader: Reader, crop: HTMLCanvasElement, minimumScore: number): Promise<ImageText | undefined> {
  const { w, h, rw, rh } = charspotGrid(crop.width, crop.height, MODELS[reader.model].cells);
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(crop, 0, 0, rw, rh);
  const pixels = ctx.getImageData(0, 0, rw, rh).data;
  const plane = w * h;
  const rgb = new Float32Array(plane * 3);
  for (let c = 0; c < 3; c++) {
    const border: number[] = [];
    for (let x = 0; x < rw; x++) border.push(pixels[x * 4 + c], pixels[((rh - 1) * rw + x) * 4 + c]);
    for (let y = 0; y < rh; y++) border.push(pixels[y * rw * 4 + c], pixels[(y * rw + rw - 1) * 4 + c]);
    border.sort((a, b) => a - b);
    rgb.fill(border[border.length >> 1], c * plane, (c + 1) * plane);
    for (let y = 0; y < rh; y++) {
      for (let x = 0; x < rw; x++) rgb[c * plane + y * w + x] = pixels[(y * rw + x) * 4 + c];
    }
  }
  const input = new reader.ort.Tensor('float32', rgb, [1, 3, h, w]);
  try {
    const outputs = await reader.session.run({ img: input });
    try {
      const { boxes, scores, ids, order } = outputs;
      return readCharspotOutput(boxes.data as Float32Array, scores.data as Float32Array,
        ids.data as BigInt64Array, order.data as BigInt64Array, reader.characters, rw, rh, minimumScore);
    } finally {
      for (const output of Object.values(outputs)) output.dispose();
    }
  } finally {
    input.dispose();
  }
}
