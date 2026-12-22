# 開發原則（AGENTS.md）

學 FluentRead 的做法：規範寫短、寫死、可驗證。違反任何一條＝測試不過＝不能交付。

## 1. 範圍紀律

- 不重寫無關代碼、不擅自升級依賴或改版本號。
- 改動前先讀 `HANDOVER.md` §3 的一致性規則；那是踩過的坑。

## 2. 架構紀律（一致性規則，濃縮自 HANDOVER §3）

1. 所有網頁翻譯都走 `pagePayload(prefs, site)`，不得另開路徑。
2. 內容腳本**不可寫偏好 storage**；寫入一律經背景（`PRIVILEGED_MESSAGE_TYPES`）。
3. `onDemand` 與 `scope` 是正交開關，不互相綁架。
4. 狀態只在真實結果後更新；批次失敗也要如實呈現。
5. replace 模式靠 PUA marker（`\uE200+`），不可改 ASCII。
6. 字幕 cue 用 id 認人，不用文字比對。
7. EPUB 自動翻譯必須有 `autoRunning` 互斥。
8. 漫畫人工修正持久化（`mangaCorrections`）只由背景讀寫：依圖片 URL 鍵、
   上限 200 張圖（`trimMangaCorrectionStore`）；內容腳本只送 `imageKey`，
   不直接寫 storage。無穩定圖片鍵（人工框選）＝不持久化，如實呈現。

## 3. UI 色票紀律

- 內容腳本／面板的顏色**一律引用 `src/shared/tokens.ts`**，禁止散落裸 hex。
- 唯一例外：`shared/types/index.ts`（偏好預設值）、`options/index.ts`（設定頁）、
  `ocr/detector.ts`（canvas 遮罩）。由 `tests/tokens.test.cjs` 強制。

## 4. 卸載清理紀律

- DOM／樣式／class 一律帶 `it-` 前綴。
- 停止／卸載時必須清理：`removeEventListener`、`clearInterval/Timeout`、
  `observer.disconnect()`、在途請求（AbortController）。

## 5. 根因紀律

- 修問題先找根因，寫進 HANDOVER（症狀→根因→修法）。
- 錯誤**不得吞掉**：空 `catch {}` 至少要有註解說明「為什麼可以忽略」，
  否則要記錄或向上回報（學 FluentRead：禁止無聲吞例外）。
- 必須覆蓋：首次翻譯、恢復原文、重複觸發、動態 DOM、頁面卸載、失敗重試。
- 測試期望值落後於新功能時，先確認是「功能預期」再更新期望——
  **禁止用放寬斷言來讓測試變綠**。

## 6. 驗證門禁（全綠才 commit＋push＋交付）

```
npm run typecheck
npm run build
npm test            # 含 tokens / security / dom-consistency / e2e 等
```

- **提交前快速門禁**：`.githooks/pre-commit` 跑 `npm run test:fast`
  （security＋tokens＋engines-architecture＋dom-consistency，秒級）。 clone 後先跑一次
  `npm run hooks:install` 啟用；紅燈＝先修再 commit。
- 新增任何外部端點（fetch 位址）必須同步更新 `PRIVACY.md` 的端點表，
  否則視為交付未完成。此規則由 `tests/engines-architecture.test.cjs` 強制：
  createEngine switch 覆蓋所有 EngineId、引擎類別自足於引擎檔、
  引擎層只依賴 shared、引擎檔所有 fetch 主機列於 PRIVACY.md。
- **回聲＋亂碼紀律**（直接移植 FluentRead `resultValidation.ts`，GPL-3.0，
  經使用者同意抄程式碼）：source≠target 且整批原樣回傳或整批亂碼
  ＝視為失敗、走備援；實作於 `src/shared/engines/resultValidation.ts`（純函數），
  驗證於 `tests/result-validation.test.cjs`。部分回聲（專有名詞、數字）不干預。
- **行數 1:1＋替換字典紀律**（血統自 cotrans，概念移植、自我實作）：批次內任何
  段落未對齊（空譯文）＝整批作廢重試一次，仍不符保留空譯文不無限迴圈；
  `replacementRules`（pre＝改原文、post＝改譯文）於 `translateWithFallback`
  套用，`original` 必须還原成 DOM 真原文（前置改寫過的文字不可拿去比對 DOM）。
  實作於 `src/shared/replacements.ts`＋`engines/index.ts`，驗證於
  `tests/replacements.test.cjs`。非法 regex 計數回報，不得無聲吞掉。

動到影片管線另加 HANDOVER 列的 5 步（feature-flags、subtitle-srt、
video-shortcut、e2e、test:youtube）。測不過就繼續修，不得把未經實測的版本交給使用者。
