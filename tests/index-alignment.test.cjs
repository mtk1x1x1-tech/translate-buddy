/**
 * Translation index alignment (P1-1).
 *
 * The original bug: GoogleEngine's worker pool pushed results in COMPLETION
 * order, and translateWithFallback renumbered the concatenated array by
 * position. Any batch bigger than the concurrency limit therefore handed
 * paragraph N the translation of paragraph M — the page looked translated but
 * the text belonged to a different sentence.
 *
 * This test drives the real bundled engine code with a mock that answers out of
 * order, then exercises the alignment helper directly for the cases a mock
 * server cannot easily produce (LLM reordering, dropped segments, duplicates).
 */
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const root = path.join(__dirname, '..');
const tmp = path.join(__dirname, '.align-test.cjs');

execSync(
  `npx esbuild src/shared/engines/index.ts --bundle --format=cjs --platform=node --outfile="${tmp}"`,
  { cwd: root, stdio: 'pipe' }
);

// Preferences as the service worker would read them. The Google endpoint is
// redirected to the mock so no network is touched.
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

// Mock gtx: the LOWER the index, the SLOWER the reply — so completion order is
// the exact reverse of request order.
const TEXT_DELAY_MS = 60;
global.fetch = async (url, options = {}) => {
  const q = new URLSearchParams(options.body ?? '').get('q') ?? '';
  const n = Number((q.match(/(\d+)$/) ?? [])[1] ?? 0);
  await new Promise((r) => setTimeout(r, (10 - n) * TEXT_DELAY_MS));
  return {
    ok: true,
    status: 200,
    json: async () => [[[`T:${q}`, q, '', []]], null, 'en'],
  };
};

const { alignTranslations, getEngine, translateWithFallback } = require(tmp);

const run = async () => {
  // ---- 1. End-to-end: Google answers in reverse order ----
  const texts = ['seg1', 'seg2', 'seg3', 'seg4', 'seg5', 'seg6'];
  const res = await translateWithFallback({
    text: texts,
    sourceLang: 'en',
    targetLang: 'zh-TW',
    engine: 'google',
  });

  assert.strictEqual(
    res.translations.length,
    texts.length,
    `expected ${texts.length} translations, got ${res.translations.length}`
  );
  res.translations.forEach((t, i) => {
    assert.strictEqual(
      t.translated,
      `T:${texts[i]}`,
      `position ${i} got "${t.translated}" — out-of-order replies were not realigned`
    );
    assert.strictEqual(t.index, i, 'index must equal request position');
  });

  const calls = [];
  let releaseFirst;
  const secondStarted = new Promise(resolve => { releaseFirst = resolve; });
  global.fetch = async (_url, options) => {
    const input = new URLSearchParams(options.body).get('q');
    calls.push(input);
    if (input === 'seg1\nseg2\nseg3') {
      await secondStarted;
      // Equal line counts, but the provider echoed the wrong order.
      return { ok: true, json: async () => [[['T:seg2\nT:seg1\nT:seg3', 'seg2\nseg1\nseg3']], null, 'ja'] };
    }
    if (input.includes('\n')) releaseFirst();
    const output = input.split('\n').map(line => `T:${line}`).join('\n');
    return { ok: true, json: async () => [[[output, input]], null, 'ja'] };
  };
  const manga = await translateWithFallback({
    text: texts, sourceLang: 'ja', targetLang: 'zh-TW', engine: 'google', batchByPage: true,
  });
  assert.deepStrictEqual(calls, ['seg1\nseg2\nseg3', 'seg4\nseg5\nseg6', 'seg1', 'seg2', 'seg3']);
  assert.deepStrictEqual(manga.translations.map(t => t.translated), texts.map(text => `T:${text}`));

  // The first half is valid; only the malformed second half needs single calls.
  const custom = getEngine('custom');
  await custom.initialize({ endpoint: 'https://mock.local/v1' });
  const requests = [];
  global.fetch = async (_url, options) => {
    const lines = JSON.parse(options.body).messages.at(-1).content.split('\n');
    requests.push(lines.length);
    const content = lines.length > 3 || (lines.length > 1 && lines[0] === 'seg4')
      ? 'truncated' : lines.map(line => `T:${line}`).join('\n');
    return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) };
  };
  const split = await custom.translate({ text: texts, sourceLang: 'en', targetLang: 'zh-TW', engine: 'custom' });
  assert.deepStrictEqual(requests, [6, 3, 3, 1, 1, 1]);
  assert.deepStrictEqual(split.translations.map(t => t.translated), texts.map(text => `T:${text}`));

  // ---- 2. LLM output reordered (its `index` is the OUTPUT position) ----
  const reordered = alignTranslations(['a', 'b', 'c'], [
    { original: 'c', translated: 'C', index: 0 },
    { original: 'a', translated: 'A', index: 1 },
    { original: 'b', translated: 'B', index: 2 },
  ]);
  assert.deepStrictEqual(
    reordered.map((t) => t.translated),
    ['A', 'B', 'C'],
    'reordered LLM output must be matched by original text, not output index'
  );

  // ---- 3. Dropped segment must not shift the following ones ----
  const dropped = alignTranslations(['a', 'b', 'c'], [
    { original: 'a', translated: 'A', index: 0 },
    { original: 'c', translated: 'C', index: 2 },
  ]);
  assert.deepStrictEqual(
    dropped.map((t) => t.translated),
    ['A', '', 'C'],
    'a missing segment must become an empty slot, not a shifted array'
  );
  assert.strictEqual(dropped.length, 3, 'the response must stay dense');

  // ---- 4. Duplicate request texts are disambiguated by reported index ----
  const dup = alignTranslations(['same', 'same'], [
    { original: 'same', translated: 'B', index: 1 },
    { original: 'same', translated: 'A', index: 0 },
  ]);
  assert.deepStrictEqual(
    dup.map((t) => t.translated),
    ['A', 'B'],
    'duplicate texts must still land on their own request index'
  );

  // ---- 5. Paraphrased original falls back to the reported index ----
  const paraphrased = alignTranslations(['hello world', 'bye'], [
    { original: 'Hello, world!', translated: '你好，世界', index: 0 },
    { original: 'bye', translated: '再見', index: 1 },
  ]);
  assert.deepStrictEqual(
    paraphrased.map((t) => t.translated),
    ['你好，世界', '再見'],
    'unmatched original text must fall back to index, not empty'
  );

  const ai = getEngine('custom');
  await ai.initialize({ endpoint: 'https://mock.local/v1' });
  global.fetch = async (_url, options) => {
    const { messages } = JSON.parse(options.body);
    assert.deepStrictEqual(JSON.parse(messages[1].content), {
      reference: 'Before: They reached the river bank.',
      text: 'We sat down.\nWe waited.',
    });
    assert.match(messages[0].content, /Translate only the text field/);
    return { ok: true, json: async () => ({ choices: [{ message: { content: '坐下了。\n等著。' } }] }) };
  };
  const contextual = await ai.translate({
    engine: 'custom', text: ['We sat down.', 'We waited.'], sourceLang: 'en', targetLang: 'zh-TW',
    context: 'Before: They reached the river bank.',
  });
  assert.deepStrictEqual(contextual.translations.map(t => t.translated), ['坐下了。', '等著。']);

  console.log(
    'PASS: index alignment — completion order, LLM reorder, dropped segment, duplicates, paraphrase'
  );
};

run()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error('FAIL:', e.message);
    process.exit(1);
  })
  .finally(() => {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  });
