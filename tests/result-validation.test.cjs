'use strict';

/**
 * resultValidation 移植驗證（抄自 FluentRead 的純函數，GPL-3.0）。
 * 驗證：原樣回傳偵測的保守規則＋亂碼偵測（U+FFFD／GBK 誤解）。
 * 違反＝紅燈，禁止放寬斷言。
 * 特殊字元用 String.fromCharCode 構造，避免原始檔編碼吞噬 escape。
 */

const assert = require('node:assert/strict');
const path = require('node:path');
const { execSync } = require('node:child_process');
const { test } = require('node:test');

const root = path.join(__dirname, '..');
const tmp = path.join(__dirname, '.rv-test.cjs');

execSync(
  `npx esbuild src/shared/engines/resultValidation.ts --bundle --format=cjs --platform=node --outfile="${tmp}"`,
  { cwd: root, stdio: 'pipe' }
);
const { isUnchangedTranslationResponse, isLikelyCorruptedMojibakeResponse } = require(tmp);

const ZWSP = String.fromCharCode(0x200b);
const FFFD = String.fromCharCode(0xfffd);

test('原樣回傳：精確相同、空白差異、zero-width 包装都算回傳', () => {
  assert.strictEqual(isUnchangedTranslationResponse('Hello world', 'Hello world'), true);
  assert.strictEqual(isUnchangedTranslationResponse('Hello  world', 'Hello world'), true);
  // U+200B 包装（引擎常以零宽空间包裹回应）：脱包后与原文相同＝回传。
  assert.strictEqual(isUnchangedTranslationResponse('Hello world', ZWSP + 'Hello world' + ZWSP), true);
  // U+200B 取代空白则字词内容改变（Helloworld）：不算回传。
  assert.strictEqual(isUnchangedTranslationResponse('Hello world', 'Hello' + ZWSP + 'world'), false);
});

test('真實翻譯與空結果不算回傳', () => {
  assert.strictEqual(isUnchangedTranslationResponse('Hello world', '你好世界'), false);
  assert.strictEqual(isUnchangedTranslationResponse('Hello world', ''), false);
  assert.strictEqual(isUnchangedTranslationResponse('Hello world', 'Hello'), false);
  assert.strictEqual(isUnchangedTranslationResponse('a-b', 'ab'), false);
});

test('亂碼偵測：U+FFFD 與 GBK 誤解字串', () => {
  assert.strictEqual(isLikelyCorruptedMojibakeResponse('Hello', FFFD + FFFD), true);
  assert.strictEqual(isLikelyCorruptedMojibakeResponse('Hello', '隆垄拢陇楼娄搂篓漏陋'), true);
  assert.strictEqual(isLikelyCorruptedMojibakeResponse('Hello', '你好世界'), false);
  // 源文自帶同類乱码時不误拒
  assert.strictEqual(isLikelyCorruptedMojibakeResponse('隆垄拢陇楼娄搂篓漏陋', '隆垄拢陇楼娄搂篓漏陋'), false);
});