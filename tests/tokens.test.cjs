'use strict';

/**
 * 色票紀律（AGENTS.md §3，學 FluentRead 的 agentRuleEnforcement）：
 * src 下所有 .ts 不得散落 6 位以上裸 hex，一律引用 shared/tokens.ts。
 * 唯一例外＝偏好資料與功能常數：types / options / detector(canvas 遮罩)。
 * 違反＝紅燈，禁止放寬斷言。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const SRC = path.join(__dirname, '..', 'src');

/** 允許出現裸 hex 的檔案（相對 src/，正斜線）。 */
const ALLOWED = new Set([
  'shared/tokens.ts',          // 色票唯一來源
  'shared/types/index.ts',     // 偏好預設值（使用者資料）
  'options/index.ts',          // 設定頁讀寫偏好
  'ocr/detector.ts',           // canvas 遮罩色（功能常數，非 UI 主題）
]);

/** 6 位以上 hex 色（同時涵蓋 8 位含 alpha）。 */
const HEX = /#[0-9a-fA-F]{6}/;

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

test('內容腳本與面板 UI 不得散落裸 hex 色值', () => {
  const violations = [];
  for (const file of walk(SRC)) {
    const rel = path.relative(SRC, file).split(path.sep).join('/');
    if (ALLOWED.has(rel)) continue;
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    lines.forEach((line, index) => {
      const match = line.match(HEX);
      if (match) violations.push(`${rel}:${index + 1}: ${match[0]} — 請改用 shared/tokens.ts`);
    });
  }
  assert.deepEqual(violations, [], `發現裸 hex：\n${violations.join('\n')}`);
});

test('tokens.ts 本身覆蓋常用語義角色', () => {
  const { buildSync } = require('esbuild');
  const { outputFiles } = buildSync({
    entryPoints: [path.join(SRC, 'shared', 'tokens.ts')],
    bundle: true, platform: 'node', format: 'cjs', write: false,
  });
  const mod = { exports: {} };
  new Function('module', outputFiles[0].text)(mod);
  const { UI, VIDEO_FALLBACK } = mod.exports;
  for (const key of ['brand', 'success', 'danger', 'panel', 'muted', 'select', 'box']) {
    assert.match(UI[key], /^#|rgba?\(/, `UI.${key} 應為顏色字串`);
  }
  for (const key of ['originalColor', 'translatedColor', 'translatedBg']) {
    assert.match(VIDEO_FALLBACK[key], /^#/, `VIDEO_FALLBACK.${key} 應為 hex`);
  }
});
