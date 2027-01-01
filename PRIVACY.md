# 隱私說明（PRIVACY.md）

最後更新：2027-01-01 ・版本 `1.10.0`

## 一句話結論

**所有資料只留在你的瀏覽器裡。** 沒有帳號、沒有付費牆、沒有遙測、沒有第三方統計腳本。
唯一離開瀏覽器的資料＝你按下翻譯時送到「你所選的那個翻譯引擎」的文字。

## 1. 會送出什麼、送到哪裡

翻譯文字只在「需要翻譯的瞬間」送出，送給你在設定中選擇的主力引擎（或失敗後的備援引擎）：

| 引擎 | 送到的位置 | 需要 API key？ | 送出內容 |
|---|---|---|---|
| Google Translate（預設） | `translate.googleapis.com`、`clients5.google.com`、`translate.google.com`（均為 `translate_a/single`） | 否 | 待翻文字＋語言碼 |
| Microsoft/Bing | `www.bing.com/ttranslatev3` 或 `api.cognitive.microsofttranslator.com` | 否（free tier） | 待翻文字＋語言碼 |
| Gemini | `generativelanguage.googleapis.com`（可自填 localhost 端點） | 是（你自填） | 待翻文字＋（可選）提示詞 |
| NVIDIA NIM（Nemotron／通用 LLM） | `integrate.api.nvidia.com`（可自填自架 NIM 端點） | 是（你自填，build.nvidia.com 免費申請） | 待翻文字＋語言碼＋詞彙表（若啟用） |
| 有道 / 騰訊 Hy | `openapi.youdao.com`、`translate.hunyuan.tencent.com` | 依引擎 | 待翻文字 |
| 自架 OpenAI 相容端點 | 你填的 `endpoint`（例如 `http://localhost:1234`） | 視情況 | 待翻文字 |

- **內容腳本不直寫任何 storage**；所有讀寫經背景（見 CONTRIBUTING.md §2.2）。
- PDF 與圖片 OCR（tesseract.js / onnxruntime-web / charspot）是**裝置端運算**，
  模型檔從 huggingface.co 下載一次，之後 OCR 本身不上網。
- 可選的 TinyASR 語音辨識（沒有字幕軌的影片，設定「字幕來源」）同樣是**裝置端運算**：
  WASM 引擎隨擴充功能打包，語言包＋Silero VAD 從同一個 huggingface.co 主機下載一次
  並快取在本機；音訊永不上送。
- 沒有 analytics、沒有 sendBeacon、沒有 error-reporting 服務、沒有廣告腳本。

## 2. 本機存了什麼（`chrome.storage`）

| 鍵 | 內容 | 位置 |
|---|---|---|
| `preferences` | 語言、引擎選擇、scope/onDemand 等偏好 | local |
| 各引擎 API key（如 `nvidia`） | 你自填的金鑰 | local |
| `glossaries` | 詞彙表（給有詞彙功能的引擎用） | local |
| 網站偏好（per-hostname） | 每個網站的翻譯範圍等設定 | local |
| `imageOcrLanguage` / `manga*` / `imageTone` | 圖片與漫畫 OCR 設定 | local |
| `videoPreparedPairs` | 已準備的影片語言對 | local |
| `daily_usage` | 每日用量計數（字元數／PDF 頁／字幕分鐘／EPUB 章） | local |
| `selection` / GPU 狀態等 transient |  momentarily 的中繼資料 | session |

- `daily_usage` 是**純本機計數**（`src/shared/subscription/index.ts`），不上送；
  本專案全部引擎 `hasPremiumEngine = true`、限額 `Infinity`（完全免費）。
- 清除方式：移除擴充功能即清除全部 local storage；或在開發者工具
  「Application → Storage」手動清除。

## 3. 權限最小化

- 翻譯請求由**背景 service worker** 發出（MV3），內容腳本只收到結果。
- 權限僅必要項：`storage`、`activeTab`/tabs、側邊欄與選項頁所需項；
  無 `cookies` 全域讀取、無歷史讀取（見 `dist/manifest.json`）。

## 4. 承諾（與實作同步）

1. 不改引擎就送文字：送出內容＝待翻文字＋語言參數（＋詞彙表，若你啟用）。
2. 不加遙測：新增任何「上送使用者環境資訊」的功能都要先改本文件。
3. 金鑰不落地別處：API key 只存 local storage，只送往對應引擎官方端點或你自填端點。

> 本文件是「可驗證承諾」：`tests/security.test.cjs` 與
> `tests/engines-architecture.test.cjs` 會檢查已知敏感面（無 eval 遠端載入、
> 無額外遙測端點等）。新增外部端點時，必須同步更新本表，否則交付門禁視為未完成。