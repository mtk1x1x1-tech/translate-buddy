'use strict';

/**
 * TinyASR 模型解析驗證（src/asr/models.ts 的純函數）。
 * 規則出自官方 INTEGRATION.md（dkaraush/tinyasr，Apache-2.0）：
 * 逐碼取 version ≤ 函式庫版本、version 最高者；同 version 先出現者勝。
 * 違反＝紅燈，禁止放寬斷言。
 */

const assert = require('node:assert/strict');
const path = require('node:path');
const { execSync } = require('node:child_process');
const { test } = require('node:test');

const root = path.join(__dirname, '..');
const tmp = path.join(__dirname, '.tinyasr-test.cjs');

execSync(
  `npx esbuild src/asr/models.ts --bundle --format=cjs --platform=node --outfile="${tmp}"`,
  { cwd: root, stdio: 'pipe' }
);
const {
  TINYASR_LIB_VERSION, normalizeAsrCode, resolveTinyAsrModel, findTinyAsrEntry,
  canonicalAsrCode, resolveAsrLanguage, tinyAsrWordsText,
} = require(tmp);

test('正規化：小寫、底線轉連字號、去空白', () => {
  assert.strictEqual(normalizeAsrCode('SR_Latn'), 'sr-latn');
  assert.strictEqual(normalizeAsrCode(' zh-Hant '), 'zh-hant');
  assert.strictEqual(normalizeAsrCode(''), '');
});

test('版本規則：超過函式庫版本的條目跳過', () => {
  const entries = [
    { languages: ['en'], model: 'https://x/en-v9.tzf.gz', version: 9 },
    { languages: ['en'], model: 'https://x/en-v11.tzf.gz', version: 11 },
  ];
  const resolved = resolveTinyAsrModel(entries, TINYASR_LIB_VERSION);
  assert.strictEqual(findTinyAsrEntry(resolved, 'en')?.version, 9);
  // 假想函式庫升到 11：v11 條目變成可讀，且 version 較高者勝出。
  const next = resolveTinyAsrModel(entries, 11);
  assert.strictEqual(findTinyAsrEntry(next, 'en')?.model, 'https://x/en-v11.tzf.gz');
});

test('同 version 先出現的條目勝出（INTEGRATION.md 的 tie-break）', () => {
  const entries = [
    { languages: ['xx'], model: 'https://x/first.tzf.gz', version: 10 },
    { languages: ['xx'], model: 'https://x/second.tzf.gz', version: 10 },
  ];
  const resolved = resolveTinyAsrModel(entries, 10);
  assert.strictEqual(findTinyAsrEntry(resolved, 'xx')?.model, 'https://x/first.tzf.gz');
});

test('无效條目（缺欄位／version 過高）直接跳過，不擲例外', () => {
  const entries = [
    null,
    { languages: ['a'], model: '', version: 10 },
    { languages: ['b'], version: 10 },
    { languages: ['c'], model: 'https://x/c.tzf.gz' },
    { languages: ['d'], model: 'https://x/d.tzf.gz', version: 99 },
    { languages: ['ok'], model: 'https://x/ok.tzf.gz', version: 10 },
  ];
  const resolved = resolveTinyAsrModel(entries, 10);
  assert.strictEqual(findTinyAsrEntry(resolved, 'a'), undefined);
  assert.strictEqual(findTinyAsrEntry(resolved, 'd'), undefined);
  assert.ok(findTinyAsrEntry(resolved, 'ok'));
});

test('碼比對忽略大小寫與 _/- 差異（函式庫回報 sr_latn）', () => {
  const entries = [
    { languages: ['sr_latn', 'sr'], model: 'https://x/sr.tzf.gz', version: 10 },
  ];
  const resolved = resolveTinyAsrModel(entries, 10);
  assert.ok(findTinyAsrEntry(resolved, 'SR-Latn'));
  assert.ok(findTinyAsrEntry(resolved, 'sr'));
  const entry = findTinyAsrEntry(resolved, 'SR-Latn');
  assert.strictEqual(canonicalAsrCode(entry, 'SR-Latn'), 'sr_latn');
});

test('輔助模型（silero-vad）走同一解析規則', () => {
  const entries = [
    { languages: ['silero-vad'], model: 'https://x/vad-v10.onnx.gz', version: 10 },
    { languages: ['silero-vad'], model: 'https://x/vad-v11.onnx.gz', version: 11 },
  ];
  const resolved = resolveTinyAsrModel(entries, 10);
  assert.strictEqual(findTinyAsrEntry(resolved, 'silero-vad')?.model, 'https://x/vad-v10.onnx.gz');
});

test('语言解析：明确设定优先，其次跟隨來源語言', () => {
  assert.strictEqual(resolveAsrLanguage({ videoAsrLanguage: 'ja', sourceLanguage: 'en' }), 'ja');
  assert.strictEqual(resolveAsrLanguage({ videoAsrLanguage: '', sourceLanguage: 'zh-TW' }), 'zh-Hant');
  assert.strictEqual(resolveAsrLanguage({ videoAsrLanguage: '', sourceLanguage: 'zh-CN' }), 'zh-Hans');
  // 裸 zh／auto／空值回落繁體（本專案讀者群）。
  assert.strictEqual(resolveAsrLanguage({ sourceLanguage: 'auto' }), 'zh-Hant');
  assert.strictEqual(resolveAsrLanguage({}), 'zh-Hant');
  // 直接對應的語言原样传递。
  assert.strictEqual(resolveAsrLanguage({ sourceLanguage: 'ko' }), 'ko');
  assert.strictEqual(resolveAsrLanguage({ sourceLanguage: 'en' }), 'en');
  // 不支援的來源語言回落 en（en-ru-uk 包一定存在）。
  assert.strictEqual(resolveAsrLanguage({ sourceLanguage: 'sw' }), 'en');
});

test('詞接成句子：詞間补空格，join:true 的詞與前一詞相連，空詞跳過', () => {
  // tinyasr.h：「Put a space between words unless a word has join: true」——
  // join 标在「要与前词相连」的那个词上（中文标点、tinypar 换行词）。
  assert.strictEqual(
    tinyAsrWordsText([
      { text: '你好' },
      { text: '，世界', join: true },
      { text: '' },
    ]),
    '你好，世界',
  );
  // 首词的 join 没有前词可连：照一般规则处理。
  assert.strictEqual(
    tinyAsrWordsText([{ text: 'Hello', join: true }, { text: 'world' }]),
    'Hello world',
  );
  assert.strictEqual(
    tinyAsrWordsText([{ text: 'Hello' }, { text: 'world' }]),
    'Hello world',
  );
  assert.strictEqual(tinyAsrWordsText(undefined), '');
  assert.strictEqual(tinyAsrWordsText([]), '');
});