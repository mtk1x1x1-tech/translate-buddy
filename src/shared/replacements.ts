/**
 * 契約：前置／後置替換字典（血統自 cotrans／manga-image-translator 的概念，
 * 經使用者同意移植為純函數；本檔為自我實作，非逐行抄寫）。
 *
 * 職責：對單一段文字套用指定階段（pre＝送引擎前、post＝引擎回傳後）的
 *   替換規則。純函數、無 IO、無 chrome 依賴。
 * 邊界：只依賴 ./types 的 ReplacementRule 型別。
 *
 * 紀律：非法 regex 不得無聲吞掉——計數回傳給呼叫端記錄（CONTRIBUTING.md §5）。
 */

import type { ReplacementRule } from './types';

export interface ReplacementApplyResult {
  text: string;
  /** 因非法 regex 被跳過的規則數；呼叫端必須記錄，不可忽略 */
  skipped: number;
}

export function applyReplacementRules(
  text: string,
  rules: ReplacementRule[],
  phase: 'pre' | 'post'
): ReplacementApplyResult {
  let out = text;
  let skipped = 0;
  for (const rule of rules) {
    if (rule.phase !== phase) continue;
    try {
      out = out.replace(new RegExp(rule.pattern, rule.flags ?? 'g'), rule.replacement);
    } catch {
      // 非法 regex（例如未閉合的 '('）：跳過並計數，呼叫端會 console.warn
      skipped += 1;
    }
  }
  return { text: out, skipped };
}