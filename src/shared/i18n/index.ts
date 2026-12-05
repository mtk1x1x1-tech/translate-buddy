/**
 * i18n module - UI localization using Chrome i18n API with fallback
 */

import type { LanguageCode } from '../types';

export type Locale = 'zh_CN' | 'zh_TW' | 'en' | 'ja';

export const MESSAGES = {
  // Popup / Sidepanel
  appName: { 'zh_CN': '翻譯小助手', 'zh_TW': '翻譯小助手', 'en': 'Translation Helper', 'ja': '翻訳アシスタント' },
  translatePage: { 'zh_CN': '翻譯整個頁面', 'zh_TW': '翻譯整個頁面', 'en': 'Translate This Page', 'ja': 'ページを翻訳' },
  toggleTranslation: { 'zh_CN': '切換翻譯', 'zh_TW': '切換翻譯', 'en': 'Toggle Translation', 'ja': '翻訳を切り替え' },
  targetLanguage: { 'zh_CN': '目標語言', 'zh_TW': '目標語言', 'en': 'Target Language', 'ja': '翻訳先の言語' },
  sourceLanguage: { 'zh_CN': '來源語言', 'zh_TW': '來源語言', 'en': 'Source Language', 'ja': '翻訳元の言語' },
  translationEngine: { 'zh_CN': '翻譯引擎', 'zh_TW': '翻譯引擎', 'en': 'Translation Engine', 'ja': '翻訳エンジン' },
  settings: { 'zh_CN': '設定', 'zh_TW': '設定', 'en': 'Settings', 'ja': '設定' },
  history: { 'zh_CN': '歷史記錄', 'zh_TW': '歷史記錄', 'en': 'History', 'ja': '履歴' },
  glossary: { 'zh_CN': '術語表', 'zh_TW': '術語表', 'en': 'Glossary', 'ja': '用語集' },
  
  // Subscription
  upgrade: { 'zh_CN': '升級到專業版', 'zh_TW': '升級到專業版', 'en': 'Upgrade to Pro', 'ja': 'Proにアップグレード' },
  upgradeDescription: {
    'zh_CN': '解鎖 DeepL、GPT、PDF 翻譯、字幕下載等全部功能',
    'zh_TW': '解鎖 DeepL、GPT、PDF 翻譯、字幕下載等全部功能',
    'en': 'Unlock DeepL, GPT, PDF translation, subtitle download and more',
    'ja': 'DeepL、GPT、PDF翻訳、字幕ダウンロードなどを解放',
  },
  freePlan: { 'zh_CN': '免費版', 'zh_TW': '免費版', 'en': 'Free Plan', 'ja': '無料プラン' },
  proPlan: { 'zh_CN': '專業版', 'zh_TW': '專業版', 'en': 'Pro Plan', 'ja': 'Proプラン' },
  teamPlan: { 'zh_CN': '團隊版', 'zh_TW': '團隊版', 'en': 'Team Plan', 'ja': 'チームプラン' },
  manageSubscription: { 'zh_CN': '管理訂閱', 'zh_TW': '管理訂閱', 'en': 'Manage Subscription', 'ja': 'サブスクリプション管理' },
  signIn: { 'zh_CN': '登入', 'zh_TW': '登入', 'en': 'Sign In', 'ja': 'ログイン' },
  signOut: { 'zh_CN': '登出', 'zh_TW': '登出', 'en': 'Sign Out', 'ja': 'ログアウト' },
  
  // Premium features
  premiumFeature: { 'zh_CN': '專業版功能', 'zh_TW': '專業版功能', 'en': 'Pro Feature', 'ja': 'Pro機能' },
  requiresPro: { 'zh_CN': '此功能需要專業版', 'zh_TW': '此功能需要專業版', 'en': 'This feature requires Pro', 'ja': 'この機能にはProが必要です' },
  engineLocked: { 'zh_CN': '此引擎需要專業版訂閱', 'zh_TW': '此引擎需要專業版訂閱', 'en': 'This engine requires a Pro subscription', 'ja': 'このエンジンにはProサブスクリプションが必要です' },
  
  // Translation status
  translating: { 'zh_CN': '翻譯中...', 'zh_TW': '翻譯中...', 'en': 'Translating...', 'ja': '翻訳中...' },
  translated: { 'zh_CN': '已翻譯', 'zh_TW': '已翻譯', 'en': 'Translated', 'ja': '翻訳済み' },
  translationFailed: { 'zh_CN': '翻譯失敗', 'zh_TW': '翻譯失敗', 'en': 'Translation Failed', 'ja': '翻訳に失敗しました' },
  retry: { 'zh_CN': '重試', 'zh_TW': '重試', 'en': 'Retry', 'ja': '再試行' },
  
  // PDF
  pdfTranslation: { 'zh_CN': 'PDF 翻譯', 'zh_TW': 'PDF 翻譯', 'en': 'PDF Translation', 'ja': 'PDF翻訳' },
  translatePdf: { 'zh_CN': '翻譯此 PDF', 'zh_TW': '翻譯此 PDF', 'en': 'Translate This PDF', 'ja': 'このPDFを翻訳' },
  exportingPdf: { 'zh_CN': '匯出中...', 'zh_TW': '匯出中...', 'en': 'Exporting...', 'ja': 'エクスポート中...' },
  pdfExportBilingual: { 'zh_CN': '匯出雙語 PDF', 'zh_TW': '匯出雙語 PDF', 'en': 'Export Bilingual PDF', 'ja': 'バイリンガルPDFをエクスポート' },
  
  // Video subtitles
  subtitleTranslation: { 'zh_CN': '雙語字幕', 'zh_TW': '雙語字幕', 'en': 'Bilingual Subtitles', 'ja': 'バイリンガル字幕' },
  downloadSubtitles: { 'zh_CN': '下載字幕', 'zh_TW': '下載字幕', 'en': 'Download Subtitles', 'ja': '字幕をダウンロード' },
  downloadSrt: { 'zh_CN': '下載 SRT', 'zh_TW': '下載 SRT', 'en': 'Download SRT', 'ja': 'SRTをダウンロード' },
  
  // EPUB
  epubTranslation: { 'zh_CN': '電子書翻譯', 'zh_TW': '電子書翻譯', 'en': 'EPUB Translation', 'ja': '電子書籍翻訳' },
  translateEpub: { 'zh_CN': '翻譯此電子書', 'zh_TW': '翻譯此電子書', 'en': 'Translate This Book', 'ja': 'この本を翻訳' },
  
  // Input translation
  inputTranslation: { 'zh_CN': '輸入翻譯', 'zh_TW': '輸入翻譯', 'en': 'Input Translation', 'ja': '入力翻訳' },
  translateInput: { 'zh_CN': '翻譯輸入內容 (Ctrl+Enter)', 'zh_TW': '翻譯輸入內容 (Ctrl+Enter)', 'en': 'Translate Input (Ctrl+Enter)', 'ja': '入力を翻訳 (Ctrl+Enter)' },
  
  // Usage
  usageToday: { 'zh_CN': '今日用量', 'zh_TW': '今日用量', 'en': "Today's Usage", 'ja': '今日の使用量' },
  charactersUsed: { 'zh_CN': '已用字元', 'zh_TW': '已用字元', 'en': 'Characters Used', 'ja': '使用文字数' },
  
  // Errors
  error: { 'zh_CN': '錯誤', 'zh_TW': '錯誤', 'en': 'Error', 'ja': 'エラー' },
  apiKeyMissing: { 'zh_CN': '請先在設定中填入 API Key', 'zh_TW': '請先在設定中填入 API Key', 'en': 'Please set your API key in settings', 'ja': '設定でAPIキーを設定してください' },
  networkError: { 'zh_CN': '網路錯誤，請重試', 'zh_TW': '網路錯誤，請重試', 'en': 'Network error, please retry', 'ja': 'ネットワークエラーです' },
  rateLimited: { 'zh_CN': '請求過於頻繁，請稍後再試', 'zh_TW': '請求過於頻繁，請稍後再試', 'en': 'Rate limited, please wait', 'ja': 'レート制限中です' },
  quotaExceeded: { 'zh_CN': '免費額度已用完', 'zh_TW': '免費額度已用完', 'en': 'Free quota exceeded', 'ja': '無料枠を使い切りました' },
  authRequired: { 'zh_CN': '請先登入', 'zh_TW': '請先登入', 'en': 'Please sign in', 'ja': 'ログインしてください' },
  subscriptionRequired: { 'zh_CN': '需要專業版訂閱', 'zh_TW': '需要專業版訂閱', 'en': 'Pro subscription required', 'ja': 'Proサブスクリプションが必要です' },
} as const;

export type MessageKey = keyof typeof MESSAGES;

let currentLocale: Locale | null = null;

export function getLocale(): Locale {
  if (currentLocale) return currentLocale;
  
  try {
    // Try to detect from Chrome
    const uiLang = chrome.i18n?.getUILanguage?.() || navigator.language || 'en';
    if (uiLang.startsWith('zh-TW') || uiLang.startsWith('zh-Hant')) {
      currentLocale = 'zh_TW';
    } else if (uiLang.startsWith('zh')) {
      currentLocale = 'zh_CN';
    } else if (uiLang.startsWith('ja')) {
      currentLocale = 'ja';
    } else {
      currentLocale = 'en';
    }
  } catch {
    currentLocale = 'en';
  }
  
  return currentLocale;
}

export function setLocale(locale: Locale): void {
  currentLocale = locale;
}

export function getMessage(key: MessageKey): string {
  const messages = MESSAGES[key];
  if (!messages) return key;
  const locale = getLocale();
  return messages[locale] ?? messages['en'];
}

// Template messages with placeholders
export function getMessageFormat(key: MessageKey, params: Record<string, string | number>): string {
  let text = getMessage(key);
  for (const [k, v] of Object.entries(params)) {
    text = text.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v));
  }
  return text;
}

// Convenience: t() alias
export const t = getMessage;

// Map LanguageCode to locale
export function languageToLocale(code: LanguageCode): Locale {
  switch (code) {
    case 'zh-CN': return 'zh_CN';
    case 'zh-TW': return 'zh_TW';
    case 'ja': return 'ja';
    default: return 'en';
  }
}