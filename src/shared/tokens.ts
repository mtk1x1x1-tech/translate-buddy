/**
 * 擴充功能 UI 的唯一色票來源（學 FluentRead：禁止散落裸 hex）。
 * 內容腳本的 inline style／CSS 字串一律引用這裡；
 * `tests/tokens.test.cjs` 強制掃描，違反即紅燈。
 * 使用者可調的偏好預設值屬資料，留在 shared/types 的 DEFAULT_PREFERENCES。
 */
export const UI = {
  /** 主色：CTA、浮動按鈕、輸入框圖示 */
  brand: '#4f46e5',
  /** 成功／進行中按鈕 */
  success: '#10b981',
  /** 危險／錯誤（淺底） */
  danger: '#ef4444',
  /** 錯誤文字（深底字幕） */
  dangerOnDark: '#fecaca',
  /** 錯誤底色（深底字幕） */
  dangerBgOnDark: 'rgba(127, 29, 29, 0.9)',
  /** 次要文字（淺底） */
  muted: '#9ca3af',
  /** 深色面板：提示列、工具列 */
  panel: '#16202e',
  /** 深色提示條（區塊選取） */
  hintBar: '#142235',
  /** 半透明深色選單（疊在影片上，需透出畫面） */
  overlayMenu: 'rgba(24, 24, 24, 0.96)',
  /** 輸入框翻譯預覽面板 */
  inputPanel: '#1f2937',
  /** 輸入框翻譯預覽文字 */
  inputText: '#f9fafb',
  /** 區塊選取高亮 */
  select: '#298cff',
  /** 圖片框選高亮 */
  box: '#5ecfff',
  /** 漫畫／圖片 overlay 面板 */
  panelBorder: '#698098',
  panelButton: '#263a50',
  panelLink: '#bae2ff',
  markText: '#141821',
  markOutline: '#2177b6',
  markMissingBg: '#e2f2ff',
  /** 影片字幕通知的中性按鈕 */
  noticeButton: '#2b2b2b',
  noticeBorder: '#6b6b6b',
} as const;

/**
 * 影片字幕顏色的缺省值（偏好欄位缺失時的兜底）。
 * 與 DEFAULT_PREFERENCES 的預設值語意不同：這裡是「舊資料沒有這個欄位」
 * 時的顯示兜底，故獨立管理。
 */
export const VIDEO_FALLBACK = {
  originalColor: '#ffffff',
  /** 色票 input 不接受 'transparent'，用全透明 hex 代替 */
  originalBg: '#000000',
  originalBgTransparent: '#00000000',
  translatedColor: '#ffffff',
  translatedBg: '#4f46e5',
} as const;
