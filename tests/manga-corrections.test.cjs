'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { buildSync } = require('esbuild');

function load(relativePath) {
  const { outputFiles } = buildSync({
    entryPoints: [path.join(__dirname, '..', relativePath)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
  });
  const module = { exports: {} };
  new Function('module', outputFiles[0].text)(module);
  return module.exports;
}

test('correction keys separate direction and exact text', () => {
  const { correctionBlockKey } = load('src/shared/manga-corrections.ts');
  assert.notEqual(correctionBlockKey('ガギグゲゴ', true), correctionBlockKey('ガギグゲゴ', false));
  assert.notEqual(correctionBlockKey('ガギグゲゴ', true), correctionBlockKey('ガギグゲグ', true));
});

test('saved corrections re-apply to matching blocks only', () => {
  const { applyMangaCorrections, correctionBlockKey } = load('src/shared/manga-corrections.ts');
  const store = {
    'https://example.com/page1.jpg': {
      [correctionBlockKey('ガギグゲゴ', true)]: { text: 'ガギグゲゴ', vertical: true, translated: 'Ga-Gi-Gu-Ge' },
    },
  };
  const result = applyMangaCorrections(store, 'https://example.com/page1.jpg',
    [{ text: 'ガギグゲゴ', vertical: true }, { text: 'ガギグゲゴ', vertical: false }, { text: ' khác', vertical: true }],
    ['機翻結果', '機翻結果2', '其他譯文']);
  // Only the exact text+direction match is replaced; others keep the engine output.
  assert.equal(result.translations[0], 'Ga-Gi-Gu-Ge');
  assert.equal(result.translations[1], '機翻結果2');
  assert.equal(result.translations[2], '其他譯文');
  assert.equal(result.corrected, 1);
});

test('blank saved translation does not overwrite a fresh engine result', () => {
  const { applyMangaCorrections, correctionBlockKey } = load('src/shared/manga-corrections.ts');
  const store = {
    'img': {
      [correctionBlockKey('ガギグゲゴ', true)]: { text: 'ガギグゲゴ', vertical: true, translated: '   ' },
    },
  };
  const result = applyMangaCorrections(store, 'img', [{ text: 'ガギグゲゴ', vertical: true }], ['機翻結果']);
  assert.equal(result.translations[0], '機翻結果');
  assert.equal(result.corrected, 0);
});

test('missing image key or store leaves translations untouched', () => {
  const { applyMangaCorrections } = load('src/shared/manga-corrections.ts');
  const blocks = [{ text: 'ガギグゲゴ', vertical: true }];
  assert.deepEqual(applyMangaCorrections(undefined, undefined, blocks, ['機翻結果']),
    { translations: ['機翻結果'], corrected: 0 });
  assert.deepEqual(applyMangaCorrections({ 'other.jpg': {} }, 'img.jpg', blocks, ['機翻結果']),
    { translations: ['機翻結果'], corrected: 0 });
});

test('store trimming keeps the most recently corrected images', () => {
  const { trimMangaCorrectionStore, MAX_CORRECTED_IMAGES } = load('src/shared/manga-corrections.ts');
  const store = {};
  for (let i = 0; i < MAX_CORRECTED_IMAGES + 5; i++) store[`img${i}`] = { key: {} };
  const trimmed = trimMangaCorrectionStore(store);
  assert.equal(Object.keys(trimmed).length, MAX_CORRECTED_IMAGES);
  assert.ok(trimmed[`img${MAX_CORRECTED_IMAGES + 4}`]);
  assert.ok(trimmed[`img${MAX_CORRECTED_IMAGES}`]);
  assert.ok(!('img0' in trimmed));
  assert.ok(!('img4' in trimmed));
});

test('sound-effect heuristic: short vertical katakana and repeats, not dialogue', () => {
  const { looksLikeSoundEffect } = load('src/ocr/bubbles.ts');
  assert.equal(looksLikeSoundEffect('ゴゴゴ', true), true);
  assert.equal(looksLikeSoundEffect('ドキドキ', true), true);
  assert.equal(looksLikeSoundEffect('ガギグゲゴ', true), true);
  // Horizontal text is dialogue placement, not a loose sound effect.
  assert.equal(looksLikeSoundEffect('ガギグゲゴ', false), false);
  // Mixed-script dialogue and empty text are not SFX.
  assert.equal(looksLikeSoundEffect('今日は学校に行きます', true), false);
  assert.equal(looksLikeSoundEffect('', true), false);
  assert.equal(looksLikeSoundEffect('ボクは今日学校に行きます', true), false);
});