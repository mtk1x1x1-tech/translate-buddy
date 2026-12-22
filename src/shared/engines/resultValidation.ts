/**
 * 契約：翻譯結果驗證（原則學自 FluentRead 的 resultValidation.ts，未抄其碼）。
 *
 * 職責：純函數判斷「引擎原樣回傳」——結果與原文相同＝該段沒有產生翻譯。
 * 邊界：不 fetch、不讀 storage；處置方式由呼叫端（translateWithFallback）決定。
 */

/** 比較用正規化：移除 zero-width 字元、壓縮連續空白、去頭尾空白。 */
export function normalizeForComparison(text: string): string {
  return text
    .replace(/[\u200B\u200C\u200D\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 單一段落是否為回聲：非空且正規化後與原文相同。 */
export function isEchoSegment(original: string, translated: string): boolean {
  const o = normalizeForComparison(original);
  const t = normalizeForComparison(translated);
  return o.length > 0 && o === t;
}

/** 統計被原樣回传的段落數。 */
export function countEchoedSegments(
  segments: Array<{ original: string; translated: string }>
): number {
  return segments.filter((s) => isEchoSegment(s.original, s.translated)).length;
}