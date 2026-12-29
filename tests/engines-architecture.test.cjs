'use strict';

/**
 * 引擎邊界紀律：
 * 1. createEngine 的 switch 必須覆蓋所有 EngineId 字面量（＋ `user-${string}` 模板）。
 * 2. switch 建構的類別必須在本檔案內定義（引擎檔自足，不外面偷藏實作）。
 * 3. engines/index.ts 不得 import 背景／內容／選項頁程式（層界）。
 * 4. 引擎檔所有 fetch 外部主機必須列於 PRIVACY.md 端點表
 *    （把 CONTRIBUTING.md §6 的「端點同步」規則變成可執行門禁）。
 * 違反＝紅燈，禁止放寬斷言。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const ROOT = path.join(__dirname, '..');
const enginesSrc = fs.readFileSync(path.join(ROOT, 'src', 'shared', 'engines', 'index.ts'), 'utf8');
const typesSrc = fs.readFileSync(path.join(ROOT, 'src', 'shared', 'types', 'index.ts'), 'utf8');
const privacy = fs.readFileSync(path.join(ROOT, 'PRIVACY.md'), 'utf8').toLowerCase();

/** 從 types/index.ts 抽出 EngineId union 的字面量清單。 */
function engineIdLiterals() {
  const m = typesSrc.match(/export type EngineId =([\s\S]*?);/);
  assert.ok(m, '找不到 EngineId union（types/index.ts）');
  assert.ok(m[1].includes('user-${string}'), 'EngineId 應含 user-${string} 模板');
  return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
}

test('createEngine switch 覆蓋所有 EngineId 字面量', () => {
  const literals = engineIdLiterals();
  const cases = [...enginesSrc.matchAll(/case '([^']+)':\s*return new \w+\(\)/g)].map((x) => x[1]);
  const missing = literals.filter((id) => !cases.includes(id));
  assert.deepEqual(missing, [], `createEngine 缺少 case：${missing.join(', ')}`);
});

test('switch 建構的類別都在 engines/index.ts 內定義', () => {
  const defined = new Set([...enginesSrc.matchAll(/class\s+(\w+)/g)].map((x) => x[1]));
  const referenced = [...enginesSrc.matchAll(/case '[^']+':\s*return new (\w+)\(\)/g)].map((x) => x[1]);
  const unknown = referenced.filter((name) => !defined.has(name));
  assert.deepEqual(unknown, [], `switch 引用未在本檔定義的類別：${unknown.join(', ')}`);
});

test('引擎層只依賴 shared，不 import 背景／內容／選項頁', () => {
  const imports = [...enginesSrc.matchAll(/from '([^']+)'/g)].map((x) => x[1]);
  const leaking = imports.filter((spec) => /\/(background|content|options|sidepanel)\b/.test(spec));
  assert.deepEqual(leaking, [], `引擎層不應依賴：${leaking.join(', ')}`);
});

test('引擎檔所有外部主機都列在 PRIVACY.md', () => {
  // 只取字串／模板字面值中的 URL（註解裡的示範網址不算端點）。
  const hosts = new Set(
    [...enginesSrc.matchAll(/['"`]https?:\/\/([a-zA-Z0-9][a-zA-Z0-9.-]*)/g)].map((x) => x[1].toLowerCase())
  );
  // 2026-12 引擎精簡（移除 DeepL/OpenAI/Anthropic/彩雲/火山、新增 NVIDIA）→ 9 顆主機。
  // 此數值是合理性下限而非放寬斷言：下方 hosts ⊆ PRIVACY.md 的檢查保持不变。
  assert.ok(hosts.size >= 9, `預期至少 9 個引擎主機，實際 ${hosts.size}`);
  const missing = [...hosts].filter((host) => !privacy.includes(host));
  assert.deepEqual(missing, [], `PRIVACY.md 缺主机：${missing.join(', ')}`);
});

test('內建引擎清單＝Google/Gemini/Bing/有道/騰訊Hy/NVIDIA（Custom 模板僅留協議機制）', () => {
  const m = typesSrc.match(/export const ENGINE_CONFIGS[^=]*=\s*\{([\s\S]*?)\n\};/);
  assert.ok(m, '找不到 ENGINE_CONFIGS（types/index.ts）');
  const ids = [...m[1].matchAll(/^  (\w+): \{/gm)].map(x => x[1]);
  // 'custom' 模板留在 ENGINE_CONFIGS（供 user-* profile 的協議機制），但
  // availableEngines 已將它移出清單——2026-12 引擎精簡的產品決定。
  assert.deepEqual(ids.filter(id => id !== 'custom').sort(), ['bing', 'gemini', 'google', 'nvidia', 'txhy', 'youdao']);
});