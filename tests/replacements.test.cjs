'use strict';

/**
 * 替換字典＋行數 1:1 驗證（血統自 cotrans 的概念，經使用者同意移植）。
 *
 * 驗證：
 * 1. applyReplacementRules 純函數：階段過濾、捕獲群、非法 regex 計數不吞。
 * 2. translateWithFallback 批次行數不符 → 整批重試一次；重試仍不符保留空譯文。
 * 3. 前置規則改原文、original 還原 DOM 原文、後置規則改譯文。
 * 4. 全空譯文（未拋錯）＝失敗 → 走備援引擎（NOCA 缺口修復）。
 * 違反＝紅燈，禁止放寬斷言。
 */

const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { execSync } = require('node:child_process');
const { test } = require('node:test');

const root = path.join(__dirname, '..');

execSync(
  `npx esbuild src/shared/replacements.ts --bundle --format=cjs --platform=node --outfile="${path.join(__dirname, '.rp-test.cjs')}"`,
  { cwd: root, stdio: 'pipe' }
);
const { applyReplacementRules } = require(path.join(__dirname, '.rp-test.cjs'));

// ---- 1. 純函數 ----

test('階段過濾：pre 規則只在前置階段生效', () => {
  const rules = [
    { id: 'r1', pattern: 'da rk', replacement: 'dark', phase: 'pre' },
    { id: 'r2', pattern: 'TR:', replacement: '译：', phase: 'post' },
  ];
  assert.equal(applyReplacementRules('it is da rk here', rules, 'pre').text, 'it is dark here');
  assert.equal(applyReplacementRules('TR:hello', rules, 'pre').text, 'TR:hello');
  assert.equal(applyReplacementRules('TR:hello', rules, 'post').text, '译：hello');
  assert.equal(applyReplacementRules('it is dark here', rules, 'post').text, 'it is dark here');
});

test('捕獲群與預設全域旗標', () => {
  const rules = [{ id: 'r1', pattern: '(\\w+)@', replacement: '[$1]', phase: 'pre' }];
  assert.equal(applyReplacementRules('a@ b@', rules, 'pre').text, '[a] [b]');
});

test('非法 regex 計數跳過，不吞文字', () => {
  const rules = [{ id: 'r1', pattern: '(unclosed', replacement: 'x', phase: 'pre' }];
  const r = applyReplacementRules('hello', rules, 'pre');
  assert.equal(r.text, 'hello');
  assert.equal(r.skipped, 1);
});

test('空規則＝完全不改文字', () => {
  assert.equal(applyReplacementRules('hello', [], 'pre').text, 'hello');
  assert.equal(applyReplacementRules('hello', [], 'post').skipped, 0);
});

// ---- 2＋3. 引擎整合（translateWithFallback 走 mock gtx） ----

const PREFS = {
  defaultEngine: 'google',
  fallbackEngines: [],
  hiddenEngines: [],
  engineConfigs: { google: { endpoint: 'https://mock.local/gtx' } },
  customEngines: [],
  targetLanguage: 'zh-TW',
  sourceLanguage: 'auto',
};

global.chrome = {
  runtime: { id: 'test-extension-id' },
  storage: {
    local: {
      get: (_keys, cb) => cb({ preferences: PREFS }),
      set: (_items, cb) => cb && cb(),
    },
    onChanged: { addListener: () => {} },
  },
};

execSync(
  `npx esbuild src/shared/engines/index.ts --bundle --format=cjs --platform=node --outfile="${path.join(__dirname, '.rp-engine.cjs')}"`,
  { cwd: root, stdio: 'pipe' }
);
const { translateWithFallback } = require(
  path.join(__dirname, '.rp-engine.cjs')
);

process.on('exit', () => {
  for (const f of ['.rp-test.cjs', '.rp-engine.cjs']) {
    try { fs.unlinkSync(path.join(__dirname, f)); } catch { /* 臨時檔不存在可忽略 */ }
  }
});

const gtxReply = (q) => ({
  ok: true,
  status: 200,
  json: async () => [[['T:' + q, q, '', []]], null, 'en'],
});

test('行數 1:1 驗證：空譯文觸發整批重試一次，重試成功即回傳', async () => {
  const calls = {};
  global.fetch = async (_url, options) => {
    const q = new URLSearchParams(options.body ?? '').get('q') ?? '';
    calls[q] = (calls[q] ?? 0) + 1;
    // 第一輪 'a' 回空譯文（未對齊）；重試輪回正確譯文。
    if (q === 'a' && calls['a'] === 1) {
      return { ok: true, status: 200, json: async () => [[['', 'a', '', []]], null, 'en'] };
    }
    return gtxReply(q);
  };
  const res = await translateWithFallback({
    text: ['a', 'b'], sourceLang: 'en', targetLang: 'zh-TW', engine: 'google',
  });
  assert.deepEqual(res.translations.map(t => t.translated), ['T:a', 'T:b']);
  assert.deepEqual(res.translations.map(t => t.original), ['a', 'b']);
  assert.equal(calls['a'], 2, '第一輪空譯文必须触发整批重試');
  assert.equal(calls['b'], 2, '整批重試必須重送同批全部段落');
});

test('重試後仍空＝保留空譯文，不無限迴圈', async () => {
  const calls = {};
  global.fetch = async (_url, options) => {
    const q = new URLSearchParams(options.body ?? '').get('q') ?? '';
    calls[q] = (calls[q] ?? 0) + 1;
    if (q === 'a') {
      return { ok: true, status: 200, json: async () => [[['', 'a', '', []]], null, 'en'] };
    }
    return gtxReply(q);
  };
  const res = await translateWithFallback({
    text: ['a', 'b'], sourceLang: 'en', targetLang: 'zh-TW', engine: 'google',
  });
  assert.equal(res.translations[0].translated, '', '重試仍空＝保留空譯文（未翻）');
  assert.equal(calls['a'], 2, '只重試一次，不得無限迴圈');
});

test('前置規則改原文、original 還原 DOM 原文、後置規則改譯文', async () => {
  PREFS.replacementRules = [
    { id: 'r1', pattern: 'da rk', replacement: 'dark', phase: 'pre' },
    { id: 'r2', pattern: 'T:', replacement: '译：', phase: 'post' },
  ];
  const sent = [];
  global.fetch = async (_url, options) => {
    const q = new URLSearchParams(options.body ?? '').get('q') ?? '';
    sent.push(q);
    return gtxReply(q);
  };
  const res = await translateWithFallback({
    text: ['it is da rk here', 'plain text'],
    sourceLang: 'en', targetLang: 'zh-TW', engine: 'google',
  });
  // mock 收到的是前置改後的文字
  assert.ok(sent.includes('it is dark here'), `前置規則未生效，sent=${JSON.stringify(sent)}`);
  // original 還原為 DOM 真原文（未套用前置規則）
  assert.equal(res.translations[0].original, 'it is da rk here');
  // 後置規則改譯文
  assert.equal(res.translations[0].translated, '译：it is dark here');
  assert.equal(res.translations[1].translated, '译：plain text');
  PREFS.replacementRules = [];
});

test('全空譯文（未拋錯）＝失敗→備援引擎接手', async () => {
  // 實測缺口：Google 限流降級回「全空但沒拋錯」時，舊版當成成功直接回傳，
  // 備援（bing、youdao）呼叫數為 0。全空偵測修復後必須走備援。
  let googleCalls = 0;
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('mock.local')) {
      googleCalls++;
      // 200 但整批空譯文（限流降級），未拋錯。
      return { ok: true, status: 200, json: async () => [[['', 'a', '', []], ['', 'b', '', []]], null, 'ja'] };
    }
    if (u.includes('bing.com/translator')) {
      return {
        ok: true,
        status: 200,
        text: async () => 'IG:"TESTIG" data-iid="translator.5099" params_AbusePreventionHelper = ["k","tk","3600"]',
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => [{ translations: [{ text: '備援A\n備援B' }], detectedLanguage: { language: 'ja' } }],
    };
  };
  const res = await translateWithFallback({
    text: ['a', 'b'], sourceLang: 'ja', targetLang: 'zh-TW', engine: 'google',
    batchByPage: true,
  }, ['bing']);
  assert.ok(googleCalls >= 1, 'Google 必須被嘗試過');
  assert.equal(res.engine, 'bing', '全空＝失敗，必須走備援（修復前 bing 未被呼叫）');
  assert.deepEqual(res.translations.map(t => t.translated), ['備援A', '備援B']);
});
