# 翻譯小助手 (Translation Helper)

Chrome MV3 雙語翻譯擴充功能。**所有功能免費開放，無付費牆。**

## 功能總覽

- ✅ 網頁雙語對照翻譯（整頁/選取文字/滑鼠懸停）
- ✅ 全部翻譯引擎：Google、DeepL、OpenAI GPT、Claude、Gemini、Bing、有道、彩雲、火山、自定義 API（需自行填 API Key）
- ✅ PDF 雙語翻譯 + 匯出雙語/純文字
- ✅ 影片雙語字幕（YouTube/Netflix/Bilibili/Vimeo）+ SRT 下載
- ✅ 電子書 EPUB 翻譯（滾動自動翻譯）
- ✅ 輸入框翻譯（Ctrl+Enter）
- ✅ 漫畫／圖片翻譯：日本漫畫（直排）、**Naver Webtoon 內建支援**（見下方「漫畫模式」）
- ✅ 術語表（無限制）+ CSV 匯出 — **自動套用所有翻譯流程**（AI 引擎走提示詞注入、MT 引擎走譯文後置替換，CJK 邊界感知）
- ✅ AI 提示詞自訂翻譯風格（領域指令）
- ✅ 翻譯歷史（無限制）
- ✅ 用量統計（僅顯示，無額度限制）
- ✅ 排除/指定網站規則
- ✅ 資料匯出/匯入備份

## 漫畫模式（漫畫／Webtoon）

設定 → 漫畫翻譯 可調整模型、閱讀方向、GPU、連續翻譯與譯文字型。側邊欄「翻譯此頁漫畫」按鈕或 `Alt+M` 啟動。

- **日本漫畫**：直排文字，專用氣泡偵測（YOLO）＋ CharSpot 漫畫 OCR（模型首次啟用時下載、本機執行）。
- **Naver Webtoon（comic.naver.com）內建支援**：在 Naver 開啟漫畫翻譯會**自動切換**為「韓文 OCR＋直向長條模式」，不需要改任何設定；滾動頁面時持續翻譯可見的切圖。
- 其他直向長條站：閱讀方向選「Webtoon（直向長條・橫排）」，OCR 語言用上方「一般圖片辨識語言」。
- **連續翻譯**：開啟後翻頁自動接續；同一頁內捲動自動處理新進入畫面的圖片。
- **Chrome 本機翻譯**（日文→繁中，可選）：離線語言包先顯示初譯，可再交由所選引擎重翻。
- 譯文以覆蓋層顯示在原位置，直排原文以直排呈現；可切換查看原圖。

OCR 模型來源與授權見 `src/ocr/MODEL-NOTICE.txt` 與 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。

## 專案結構

```
immersive-translator/
├── build.js                  # esbuild 構建腳本（含 manifest 生成）
├── src/
│   ├── background/index.ts   # Service Worker：訊息路由、引擎降級
│   ├── content/
│   │   ├── page.ts           # 核心：DOM 遍歷雙語注入、SPA 動態追蹤、選取彈窗
│   │   ├── pdf.ts            # PDF 面板、pdf.js 文字提取、雙語匯出
│   │   ├── video.ts          # 4 平台字幕擷取、雙語 overlay、SRT 匯出
│   │   ├── epub.ts           # 電子書段落翻譯、滾動自動翻譯
│   │   └── input.ts          # 輸入框 Ctrl+Enter 翻譯、譯文預覽/應用
│   ├── sidepanel/            # 主介面（彈出/側邊欄）
│   ├── options/              # 完整設定頁
│   └── shared/
│       ├── engines/          # 10 個引擎實作 + 錯誤降級鏈
│       ├── storage/          # Chrome Storage + AES-256-GCM API Key 加密
│       ├── subscription/     # ★ 已停用付費牆（保留架構供未來啟用）
│       ├── types/            # 全部型別定義
│       ├── utils/            # 佇列、信號量、重試、去抖動等
│       └── i18n/             # 4 語系 UI 文案
├── public/_locales/          # Chrome i18n
└── assets/icons/             # 自動生成圖示
```

## 關於付費牆

**目前已完全停用**（2026-11 決策）：

- `src/shared/subscription/index.ts` 的 `getCurrentTier()` 恆回傳 `'pro'`、
  `hasFeature()` 恆回傳 `true`、`getLimits()` 回傳全 `-1`（無限制）
- background 已移除 PDF/字幕/電子書的訂閱檢查與術語表/歷史條數限制
- 介面無任何「升級」提示；帳號登入保留為選用（未來雲端同步用）
- `initSubscription()` 不發任何網路請求

未來若要重新啟用付費牆：還原 subscription 模組的 tier/feature/limits 判斷即可，
其他模組一律透過該 API 判定，零改動。

## 開發

```bash
npm install          # 安裝依賴（含 pdfjs-dist 3.11.174，構建時自動複製）
npm run dev          # watch 模式
npm run build        # 生產構建 → dist/
npm run typecheck    # TypeScript 檢查
```

## 載入測試

1. 開啟 `chrome://extensions`
2. 開啟右上角「開發人員模式」
3. 點「載入未封裝項目」→ 選擇 `dist/` 資料夾
4. 測試：開任意英文網頁 → 點工具列圖示 → 「翻譯此頁面」

### 快捷鍵

| 快捷鍵 | 功能 |
|---|---|
| `Alt+T` | 切換頁面翻譯 |
| `Alt+P` | 開啟側邊欄 |
| `Alt+O` | 開啟設定 |
| `Alt+M` | 翻譯此頁漫畫 |
| `Ctrl+Enter` | 翻譯輸入框內容 |

## 使用 DeepL/GPT 等引擎

設定 → 翻譯引擎 → API Keys，填入對應金鑰：
- DeepL: [deepl.com/pro-api](https://www.deepl.com/pro-api)（免費版金鑰結尾 `:fx`）
- OpenAI: [platform.openai.com](https://platform.openai.com)
- Gemini: [aistudio.google.com](https://aistudio.google.com)

API Key 以 AES-256-GCM 加密儲存在本機，不會上傳。

## 專業用語處理機制

設定 → 術語表 → 選擇一張表 → 「設為使用中」後，**所有翻譯流程**（網頁/選取/快速/PDF/字幕/電子書/輸入框）自動套用：

| 引擎類型 | 應用方式 |
|---|---|
| GPT / Claude / Gemini | 術語對注入 system prompt（翻譯當下即使用正確術語，品質最佳） |
| Google / Bing / 彩雲 / 火山 | 譯文後置替換（引擎輸出常保留原文術語，逐一校正） |
| DeepL / 有道 | 同上，另保留服務商原生詞庫 API 掛點（需於服務商後台註冊） |

搭配 AI 提示詞（設定 → AI 提示詞）可進一步控制領域語氣，例如「你是電競領域譯者，使用台灣常用術語」。

## 上架前需補

1. **正式圖示**：替換 `assets/icons/`（現為程式產生佔位圖）
2. Bing/火山引擎完整簽章實作
3. （若未來啟用帳號）後端 API 與 Stripe 金流 — 架構已預留於 `subscription/index.ts`

## 已知限制

- PDF 渲染（視覺化雙語 overlay）未實作 — 目前為文字提取模式，未打包 762KB 標準字型
- 雲端同步 UI 已保留但後端未實作
- Firefox 版需另做 polyfill（目前僅 MV3）

## 測試與驗證

```bash
npm test           # 安全回歸測試 + pdf.js 煙霧測試
npm run verify:audit  # 資安修復驗證（10 項檢查）
npm run typecheck  # TypeScript 檢查
```

資安稽核報告：`SECURITY-AUDIT.md`（未隨仓库發布）

## 授權

- 本專案程式碼：[MIT](LICENSE)
- 內建與執行時下載的模型／元件授權：[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)
  （CharSpot 漫畫 OCR 權重為 CC BY-NC-SA 4.0，**僅限非商業用途**；不啟用該功能則不會下載）
