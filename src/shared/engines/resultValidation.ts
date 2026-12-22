/**
 * 契約：翻譯結果驗證。
 *
 * 職責：純函數判斷「引擎原樣回傳」與「亂碼回應」，避免把沒有產生翻譯的
 *   響應當成成功。
 * 邊界：不 fetch、不讀 storage、不改寫原文與譯文；處置方式由呼叫端
 *   （translateWithFallback）決定。
 *
 * 出處：comparable／echoComparable／isUnchangedTranslationResponse 與
 *   isLikelyCorruptedMojibakeResponse（含其常數）抄自 FluentRead
 *   src/core/translation/resultValidation.ts（GPL-3.0，經使用者同意直接移植）。
 *   FluentRead 的 isLikelyUntranslatedResponse 依賴其語言辨識子系統
 *   （identifyTextLanguage 等），本專案暂未移植，列為后续候选。
 */

function comparable(value: string): string {
  const length = value.length;
  if (length === 0) return '';
  // 純 ASCII 且無首尾空白、連續空格、控制字符及冒號時，NFKC 與空白歸一為恆等變換。
  if (value.charCodeAt(0) > 0x20 && value.charCodeAt(length - 1) > 0x20) {
    let prevSpace = false;
    let clean = true;
    for (let index = 0; index < length; index += 1) {
      const code = value.charCodeAt(index);
      if (code === 0x20) {
        if (prevSpace) { clean = false; break; }
        prevSpace = true;
        continue;
      }
      prevSpace = false;
      if (code < 0x20 || code === 0x3A || code >= 0x80) {
        clean = false;
        break;
      }
    }
    if (clean) return value;
  }
  // 免費服務有時只把英文標題的冒號換成全角並刪去後面的空格。
  return value.normalize('NFKC').replace(/\s*:\s*/gu, ':').replace(/\s+/gu, ' ').trim();
}

/** 標點只作為分詞邊界，不能把 a-b 與 ab 合併；U+200B 不改變字詞內容。 */
function echoComparable(value: string): string {
  return value.normalize('NFKC').replace(/\u200b/gu, '')
    .replace(/(?:(?![-*/\\_%&#@:]|!(?=[\p{L}\p{N}_=!(])|\?(?=\s*[\p{L}\p{N}_?.=]))\p{P})+/gu, ' ')
    .replace(/\s+/gu, ' ').trim();
}

/** 僅比較是否保留原字詞；邊界標點可變化，空回應和刪去字詞的符號結果不能冒充原樣成功。 */
export function isUnchangedTranslationResponse(origin: string, result: string): boolean {
  if (!origin.trim() || !result.trim()) return false;
  if (comparable(origin) === comparable(result)) return true;
  const source = echoComparable(origin);
  return Boolean(source) && source === echoComparable(result);
}

// UTF-8 Latin-1/多字节序列（0xC2 A1..BF、0xC3 80..BF）被误按 GBK 解码时固定落入
// 这 95 个罕见汉字集合（抄自 FluentRead）。
const GBK_UTF8_MOJIBAKE_RUN = /[隆垄拢陇楼娄搂篓漏陋芦卢颅庐炉掳卤虏鲁麓碌露路赂鹿潞禄录陆戮驴脌脕脗脙脛脜脝脟脠脡脢脣脤脥脦脧脨脩脪脫脭脮脰脳脴脵脷脹脺脻脼脽脿谩芒茫盲氓忙莽猫茅锚毛矛铆卯茂冒帽貌贸么玫枚梅酶霉煤没眉媒镁每]{6,}/u;
const LATIN1_UTF8_MOJIBAKE_MATCH = /(?:[\u00c2-\u00df][\u0080-\u00bf]|[\u00e0-\u00ef][\u0080-\u00bf]{2})/gu;
const LATIN1_UTF8_MOJIBAKE_TEST = /(?:[\u00c2-\u00df][\u0080-\u00bf]|[\u00e0-\u00ef][\u0080-\u00bf]{2})/u;

/** 识别翻译上游或污染记忆库返回的编码乱码（U+FFFD、UTF-8 误按 GBK/Latin-1 解码），源文自带同类串时不误拒。 */
export function isLikelyCorruptedMojibakeResponse(origin: string, result: string): boolean {
  if (!result) return false;
  if ((result.match(/\uFFFD/gu)?.length ?? 0) >= 2 && !origin.includes('\uFFFD')) return true;
  if (GBK_UTF8_MOJIBAKE_RUN.test(result) && !GBK_UTF8_MOJIBAKE_RUN.test(origin)) return true;
  if ((result.match(LATIN1_UTF8_MOJIBAKE_MATCH)?.length ?? 0) >= 3 && !LATIN1_UTF8_MOJIBAKE_TEST.test(origin)) return true;
  return false;
}