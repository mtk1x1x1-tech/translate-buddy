# 翻譯小助手 (Translate Buddy)

Chrome MV3 雙語翻譯擴充功能。所有功能免費開放，無付費牆。

## v1.11.0 更新說明

側邊欄精簡＋設定集中：

1. **側邊欄只剩必要操作**：前台只保留「翻譯此頁面／恢復原文」、翻譯進度與失敗重試；頁面偏好（翻譯範圍、譯文顯示、選取區塊、網頁術語表、AI 上下文、只翻讀到的內容、記住此網站）、翻譯引擎、AI 專家、PDF／字幕／電子書／術語表／歷史記錄入口、今日用量、來源／目標語言與快速翻譯全部移除，一律改由設定頁調整。
2. **設定頁補齊網頁翻譯選項**：新增「網頁翻譯範圍」（只翻正文／翻譯整頁）與「只翻讀到的內容（不預先翻譯整頁）」；側邊欄、懸浮球、右鍵選單與快捷鍵都讀同一份設定。
3. **漫畫翻譯入口保留**：側邊欄保留「漫畫翻譯」卡片（目前設定摘要、「翻譯設定」按鈕、翻譯此頁漫畫／快速翻譯此頁漫畫）；模型、閱讀方向、GPU 等選項仍在設定頁的漫畫翻譯分頁。
4. **NVIDIA 引擎**：預設模型改為 `nvidia/nemotron-3.5-lightning-30b-a3b`（翻譯時關閉 thinking），備選 `google/gemma-3-12b-it`；舊 Riva／gpt-oss 模型自動回落預設。

## v1.9.0 更新說明

引擎清單精簡＋內建 NVIDIA：

1. **引擎清單精簡**：內建引擎剩 Google、Gemini、Bing、有道翻譯、騰訊 Hy 翻譯、NVIDIA 六種；DeepL、OpenAI GPT、Claude、彩雲小譯、火山引擎已移除（程式碼、API Key 驗證與專屬測試一併清除）。指向已移除引擎的舊設定會自動回落安全值，既有安裝不會壞。
2. **NVIDIA 內建引擎**：OpenAI 相容端點（integrate.api.nvidia.com），自行填入 build.nvidia.com 免費 Key 即可。模型可選 `nvidia/nemotron-3.5-lightning-30b-a3b`（預設，低延遲 MoE；翻譯時關閉 thinking，支援英／日／中文等）與 `google/gemma-3-12b-it`（多語系備選）。舊的 `riva-translate-4b-instruct-v2`／`riva-translate-1.6b`（速度慢或已下架）與 `openai/gpt-oss-20b`（已 EOL）會自動回落預設模型。
3. **漫畫／Webtoon 強制模型**：非英語源語對（ja→zh、ko→zh，含自動偵測）沿用所選通用 LLM 模型（`nemotron-3.5-lightning` 本身即可處理）。
4. **自訂引擎機制保留**：內建「自定義 API」模板移出清單，但「新增翻譯引擎」功能保留——仍可加入自己的 OpenAI 相容或 Gemini 協議引擎。
5. **測試門禁**：engines-architecture 新增引擎清單釘選測試（防止誤加回已移除引擎）；DeepL 專屬測試隨引擎移除。

## v1.8.3 更新說明

工程紀律版：參考 FluentRead 把「寫在文檔裡的規範」升級成「測試強制的規範」。

1. **UI 色票集中管理**：新增 `src/shared/tokens.ts` 作為介面顏色的唯一來源，內容腳本（網頁／PDF／影片／EPUB／漫畫／輸入框）散落的裸色碼全部改為引用語義色票。使用者可調的偏好預設值屬於資料，仍留在型別定義。
2. **色票門禁測試**：新增 `tests/tokens.test.cjs`，掃描 `src/` 下所有 TypeScript 檔，發現未經色票的裸色碼即測試失敗（白名單：tokens 本身、型別預設值、設定頁、OCR 遮罩）。
3. **開發原則文件（`CONTRIBUTING.md`）**：六條可執行紀律——範圍、架構一致性、色票、卸載清理、根因修復、驗證門禁；違反任何一條＝測試不過＝不能交付。
4. **測試鏈強化**：`npm test` 現在包含 TypeScript 檢查與色票門禁；修復漫畫測試 3 個因新功能（Webtoon 直向長條、語氣設定、預設字型）造成的過期期望，10/10 全綠。
5. **清理**：暫存探針腳本移出版控目錄。

## v1.8.0 更新說明

### 第一輪：網頁排版、翻譯排程與字幕

1. **網頁排版保護**：替換原文前，檢查文字節點標記是否缺漏、重複或錯位。異常時逐節點補翻，保留連結、粗體和原有互動；無法安全替換時改用對照顯示。
2. **優先排程**：選取文字、當前字幕和可見段落優先處理。捲動到遠處或快轉影片時，優先翻譯新的閱讀位置。
3. **自適應批次**：相同的進行中請求可共用結果。引擎回應變慢或限流時降低負載，恢復後逐步提高。OpenAI 相容引擎若回傳行數錯誤，先拆批，再補翻有問題的部分。
4. **YouTube 智慧斷句**：依標點、語句銜接和停頓合併短句，保留起訖與逐字時間。可在影片設定開啟；KTV 模式保留原始時間軸。

### 第二輪：翻譯品質、網站適配與快取

5. **品質檢查**：檢查數字差異、異常重複、明顯截斷及目標語言的文字特徵。只補翻可疑段落，必要時使用已設定的備援引擎。
6. **跨段落上下文**：開啟「AI 上下文翻譯」後，網頁翻譯可參考標題、相鄰原文與前兩段已完成的譯文片段。
7. **動態專有名詞**：自動辨識英文縮寫、產品名稱和重複出現的英文人名、地名，優先套用自訂術語。
8. **網站適配**：針對 GitHub、Reddit、X、YouTube、Discord 及小說網站調整正文範圍。Discord 僅翻譯聊天訊息與嵌入描述，略過暱稱、提及、表情、程式碼和輸入框。
9. **跨次瀏覽快取**：本機最多儲存 1,024 筆網頁譯文，14 天內可重用。可在設定中停用或清除。Discord 與無痕視窗不使用此快取。
10. **增量翻譯**：網頁新增內容或編輯 Discord 訊息時，只更新受影響的段落。關閉翻譯時保留網站後續修改。

## 功能總覽

- ✅ 網頁雙語對照翻譯（整頁／選取文字／滑鼠懸停）
- ✅ 多種翻譯引擎：Google、Gemini、Bing、有道翻譯、騰訊 Hy 翻譯、NVIDIA（Riva Translate，需自行填 API Key）；亦可新增 OpenAI 相容引擎
- ✅ PDF 雙語翻譯 + 匯出雙語／純文字
- ✅ 影片雙語字幕（YouTube／Netflix／Bilibili／Vimeo）+ SRT 下載、未翻譯字幕一鍵重試
- ✅ 電子書 EPUB 翻譯（捲動／換頁自動翻譯，失敗段落可重試）
- ✅ 輸入框翻譯（Ctrl+Enter）
- ✅ 漫畫／圖片翻譯：日本漫畫（直排）、**Naver Webtoon 內建支援**（見下方「漫畫模式」）
- ✅ 術語表 + CSV 匯出 — 自動套用所有翻譯流程
- ✅ AI 提示詞自訂翻譯風格（領域指令）
- ✅ 翻譯歷史與用量統計
- ✅ 排除／指定網站規則
- ✅ 資料匯出／匯入備份


## 漫畫模式（漫畫／Webtoon）

設定 → 漫畫翻譯 可調整模型、閱讀方向、GPU、連續翻譯與譯文字型。漫畫頁右鍵「翻譯此頁漫畫」或 `Alt+M` 啟動。

- **日本漫畫**：直排文字，專用氣泡偵測（YOLO）＋ CharSpot 漫畫 OCR（模型首次啟用時下載、本機執行）。
- **Naver Webtoon（comic.naver.com）內建支援**：在 Naver 開啟漫畫翻譯會**自動切換**為「韓文 OCR＋直向長條模式」，不需要改任何設定；捲動頁面時持續翻譯可見的切圖。
- 其他直向長條站：閱讀方向選「Webtoon（直向長條・橫排）」，OCR 語言用上方「一般圖片辨識語言」。
- **連續翻譯**：開啟後翻頁自動接續；同一頁內捲動自動處理新進入畫面的圖片。
- **Chrome 本機翻譯**（日文→繁中，可選）：離線語言包先顯示初譯，可再交由所選引擎重翻。
- 譯文以覆蓋層顯示在原位置，直排原文以直排呈現；可切換查看原圖。

OCR 模型來源與授權見 `src/ocr/MODEL-NOTICE.txt` 與 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。

## 專案結構

```
translate-buddy/
├── build.js                  # esbuild 建置腳本（含 manifest 產生）
├── src/
│   ├── background/index.ts   # Service Worker：訊息路由、引擎降級
│   ├── content/
│   │   ├── page.ts           # DOM 遍歷雙語注入、SPA 動態追蹤、選取彈窗
│   │   ├── pdf.ts            # PDF 面板、pdf.js 文字提取、雙語匯出
│   │   ├── video.ts          # 字幕擷取、雙語 overlay、SRT 匯出
│   │   ├── epub.ts           # 電子書段落翻譯、捲動自動翻譯
│   │   ├── image.ts          # 漫畫／圖片翻譯、覆蓋層與自動掃描
│   │   └── input.ts          # 輸入框 Ctrl+Enter 翻譯
│   ├── sidepanel/            # 彈出／側邊欄：只有翻譯按鈕與進度（設定全在 options）
│   ├── options/              # 完整設定頁
│   └── shared/
│       ├── engines/          # 各翻譯引擎實作 + 錯誤降級鏈
│       ├── storage/          # Chrome Storage + AES-256-GCM API Key 加密
│       ├── tokens.ts         # UI 色票唯一來源（tests/tokens.test.cjs 強制）
│       ├── types/            # 型別定義
│       ├── utils/            # 佇列、信號量、重試、去抖動等
│       └── i18n/             # 多語系 UI 文案
├── public/_locales/          # Chrome i18n
└── assets/icons/             # 圖示（程式產生）
```

## 開發

```bash
npm install          # 安裝相依套件（含 pdfjs-dist，建置時自動複製）
npm run dev          # watch 模式
npm run build        # 正式建置 → dist/
npm run typecheck    # TypeScript 檢查
npm test             # 全部測試（建置 + 檢查 + 色票門禁 + e2e）
```

開發前請讀 [CONTRIBUTING.md](CONTRIBUTING.md)：所有網頁翻譯走 `pagePayload`、內容腳本不寫偏好 storage、UI 顏色一律引用 `src/shared/tokens.ts`、DOM/class 帶 `it-` 前綴並確實清理、全綠才交付。

## 安裝測試

1. 開啟 `chrome://extensions`
2. 開啟右上角「開發人員模式」
3. 點「載入未封裝項目」→ 選擇 `dist/` 資料夾
4. 測試：開任意英文網頁 → 點工具列圖示 → 「翻譯此頁面」

### 快速鍵

| 快速鍵 | 功能 |
|---|---|
| `Alt+Q` | 切換頁面翻譯 |
| `Alt+P` | 開啟側邊欄 |
| `Alt+O` | 開啟設定 |
| `Alt+M` | 翻譯此頁漫畫 |
| `Ctrl+Enter` | 翻譯輸入框內容 |

## 使用 Gemini／NVIDIA 等引擎

設定 → 翻譯引擎 → API Keys，填入對應金鑰：

- Gemini: [aistudio.google.com](https://aistudio.google.com)
- NVIDIA: [build.nvidia.com](https://build.nvidia.com)（免費金鑰；模型可選 `nvidia/nemotron-3.5-lightning-30b-a3b`（預設，低延遲，翻譯時關閉 thinking）、`google/gemma-3-12b-it`（多語系備選）；舊 `riva-translate-4b-instruct-v2`／`1.6b` 與 `openai/gpt-oss-20b` 會自動回落預設模型）
- 有道：有道智雲開放平台申請後填入

API Key 以 AES-256-GCM 加密儲存在本機，不會上傳。

## 專業用語處理

設定 → 術語表 → 選擇一張表 → 「設為使用中」後，所有翻譯流程（網頁／選取／PDF／字幕／電子書／輸入框／漫畫）自動套用：

| 引擎類型 | 應用方式 |
|---|---|
| Gemini / NVIDIA / OpenAI 相容 | 術語對注入 system prompt（翻譯當下即使用正確術語） |
| Google / Bing / 有道 / 騰訊 Hy | 譯文後置替換（引擎輸出常保留原文術語，逐一校正） |

搭配 AI 提示詞（設定 → AI 提示詞）可進一步控制領域語氣。

## 已知限制

- PDF 視覺化雙語覆蓋層未實作（目前為文字提取模式）
- 雲端同步介面已保留，後端未實作
- 僅支援 Chrome（MV3）；Firefox 需另行調整
- 影片字幕以「平台原生字幕」為來源，尚不處理無字幕影片的語音轉寫

## 授權

- 本專案程式碼：[MIT](LICENSE)
- 內建與執行時下載的模型／元件授權：[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)
  （CharSpot 漫畫 OCR 權重為 CC BY-NC-SA 4.0，**僅限非商業用途**；不啟用該功能則不會下載）
