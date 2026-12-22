import type { ImageBox } from '../shared/image';

interface MangaBubble extends ImageBox {
  spans: Array<[number, number]>;
}

export function findMangaBubbles({ data, width, height }: ImageData): MangaBubble[] {
  // Closed light regions are candidates; the OCR pass decides whether they actually contain dialogue.
  const count = width * height;
  const light = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    const p = i * 4;
    light[i] = Math.min(data[p], data[p + 1], data[p + 2]) >= 221 ? 1 : 0;
  }
  const queue = new Int32Array(count);
  const candidates: { box: MangaBubble; score: number }[] = [];
  for (let start = 0; start < count; start++) {
    if (!light[start]) continue;
    let head = 0;
    let tail = 0;
    let left = width, right = 0, top = height, bottom = 0;
    const add = (index: number) => {
      if (!light[index]) return;
      light[index] = 0;
      queue[tail++] = index;
    };
    add(start);
    while (head < tail) {
      const index = queue[head++];
      const x = index % width;
      const y = (index - x) / width;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
      if (x > 0) add(index - 1);
      if (x + 1 < width) add(index + 1);
      if (y > 0) add(index - width);
      if (y + 1 < height) add(index + width);
    }
    const w = right - left + 1;
    const h = bottom - top + 1;
    const area = w * h;
    if (w < 13 || h < 22 || area > count * 0.16 || tail < area * 0.48 || tail > area * 0.993) continue;
    // Prefer regions with dark strokes in the central area, away from the balloon outline.
    let ink = 0;
    for (let y = top + Math.floor(h * .2); y < top + h * .8; y++) {
      for (let x = left + Math.floor(w * .2); x < left + w * .8; x++) {
        if (data[(y * width + x) * 4] < 145) ink++;
      }
    }
    if (ink < 5 || ink > area * .18) continue;
    // Trace the white interior row by row so artwork around a rounded bubble stays out of OCR.
    const spans: Array<[number, number]> = Array.from({ length: h }, () => [w, 0]);
    for (let i = 0; i < tail; i++) {
      const index = queue[i];
      const x = index % width;
      const span = spans[Math.floor(index / width) - top];
      span[0] = Math.min(span[0], x - left);
      span[1] = Math.max(span[1], x - left + 1);
    }
    candidates.push({
      box: {
        x: left / width, y: top / height, width: w / width, height: h / height,
        spans: spans.map(([a, b]) => [a / w, b / w]),
      },
      score: tail * Math.min(1, ink / (area * .025)),
    });
  }
  return candidates.sort((a, b) => b.score - a.score).slice(0, 28).map(({ box }) => box);
}

export function cleanJapaneseOcr(text: string, confidence: number): string | undefined {
  const clean = text.normalize('NFKC').replace(/\s/g, '');
  if (!(confidence >= 55) || !clean || clean.includes('\uFFFD')) return;
  const kana = clean.match(/[\p{Script=Hiragana}\p{Script=Katakana}]/gu)?.length ?? 0;
  const kanji = clean.match(/\p{Script=Han}/gu)?.length ?? 0;
  const latin = clean.match(/[A-Za-z]/g)?.length ?? 0;
  const glyphs = clean.match(/[\p{L}\p{N}]/gu)?.length ?? 0;
  const noise = clean.match(/[\\#|_~^<>=@%{}]/g)?.length ?? 0;
  if (!glyphs || noise > 1 || latin > Math.max(1, glyphs * .18) ||
      (kana + kanji) / glyphs < .75 || (kanji < 2 && !kana) ||
      (!kana && confidence < 78) || (glyphs === 1 && confidence < 75) ||
      /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])\1{3}/u.test(clean)) return;
  return clean;
}

/** 擬音語／擬態語（音效） heuristic: sound effects are drawn as loose,
 * often vertical katakana outside speech balloons — short, katakana-heavy,
 * or repeated glyphs (ドドド). Dialogue is longer, mixed-script, and sits
 * inside balloons, so the vertical + katakana/repetition test separates them. */
export function looksLikeSoundEffect(text: string, vertical = true): boolean {
  const clean = text.normalize('NFKC').replace(/\s/g, '');
  if (!clean || clean.length > 30) return false;
  const katakana = clean.match(/[\p{Script=Katakana}]/gu)?.length ?? 0;
  if (!katakana) return false;
  return vertical === true &&
    ((katakana / clean.length >= .7 && clean.length <= 16) || /(.)\1{2,}/u.test(clean));
}

export function containsCenter(box: ImageBox, other: ImageBox): boolean {
  const x = other.x + other.width / 2;
  const y = other.y + other.height / 2;
  return x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height;
}
