/**
 * Marker preservation in the background engine (P1-2).
 *
 * The bug: page.ts sends per-node marker-wrapped text through TRANSLATE_BATCH
 * when the direct Google fetch is unavailable (429, cooling, or a paid engine).
 * GoogleEngine then ran stripPrivateUse() over the query, deleting those
 * markers. The page could no longer split the reply per text node, so replace
 * mode ("僅顯示譯文") silently degraded back to appending the translation.
 *
 * This test bundles the real engine source, stubs fetch, and asserts both
 * halves of the contract: our tokens survive, foreign PUA characters do not.
 */
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const root = path.join(__dirname, '..');
const tmp = path.join(__dirname, '.marker-test.cjs');

execSync(
  `npx esbuild src/shared/engines/index.ts --bundle --format=cjs --platform=node --outfile="${tmp}"`,
  { cwd: root, stdio: 'pipe' }
);

const PREFS = {
  defaultEngine: 'google',
  fallbackEngines: ['bing'],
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

const seen = [];
global.fetch = async (_url, options = {}) => {
  const q = new URLSearchParams(options.body ?? '').get('q') ?? '';
  seen.push(q);
  // Echo: keep whatever the engine sent, exactly like the live gtx endpoint
  // does for PUA placeholder tokens.
  return {
    ok: true,
    status: 200,
    json: async () => [[[`T:${q}`, q, '', []]], null, 'en'],
  };
};

const { getEngine, translateWithFallback } = require(tmp);

const run = async () => {
  // PUA-only index encoding (post-1.5.12). No ASCII digits anywhere in a token:
  // an engine that drops PUA then cannot leave visible digits behind.
  const MARK = (i) => `\uE000${String.fromCharCode(0xE200 + i)}\uE001`;
  const GLOSS = (i) =>
    `\uE000${String.fromCharCode(0xE100 + Math.floor(i / 256))}${String.fromCharCode(0xE100 + (i % 256))}\uE001`;

  assert.ok(!/\d/.test(MARK(0)), 'node tokens must not contain ASCII digits');
  assert.ok(!/\d/.test(GLOSS(3)), 'glossary tokens must not contain ASCII digits');

  // ---- 1. Node markers and glossary tokens reach the engine verbatim ----
  const marked = [
    `${MARK(0)} Machine learning is a field of study`,
    `${MARK(1)} Deep learning uses ${GLOSS(3)} networks`,
  ];
  const engine = getEngine('google');
  await engine.initialize({ endpoint: 'https://mock.local/gtx' });
  await engine.translate({
    text: marked,
    sourceLang: 'en',
    targetLang: 'zh-TW',
    engine: 'google',
  });

  assert.strictEqual(seen.length, 2, 'one request per text');
  assert.ok(seen.some((q) => q.includes(MARK(0))), `node marker was stripped: ${JSON.stringify(seen)}`);
  assert.ok(seen.some((q) => q.includes(MARK(1))), 'second node marker was stripped');
  assert.ok(seen.some((q) => q.includes(GLOSS(3))), 'glossary placeholder was stripped');

  // ---- 2. Foreign PUA characters are still removed ----
  seen.length = 0;
  await engine.translate({
    text: [`${MARK(2)} hello\uE123\uE456\uE1AAworld`],
    sourceLang: 'en',
    targetLang: 'zh-TW',
    engine: 'google',
  });
  assert.ok(seen[0].includes(MARK(2)), 'our marker must survive sanitisation');
  assert.ok(!/[\uE123\uE456\uE1AA]/.test(seen[0]), `stray PUA survived: ${JSON.stringify(seen[0])}`);
  assert.ok(seen[0].includes('helloworld'), 'stripping must not delete surrounding text');

  // ---- 3. Full TRANSLATE_BATCH equivalent keeps markers through alignment ----
  seen.length = 0;
  const texts = [
    `${MARK(0)} first paragraph`,
    `${MARK(1)} second paragraph`,
    `${MARK(2)} third paragraph`,
  ];
  const res = await translateWithFallback({
    text: texts,
    sourceLang: 'en',
    targetLang: 'zh-TW',
    engine: 'google',
  });
  assert.strictEqual(res.translations.length, 3, 'dense response expected');
  res.translations.forEach((t, i) => {
    assert.ok(
      t.translated.includes(MARK(i)),
      `position ${i} lost its node marker: ${JSON.stringify(t.translated)}`
    );
    assert.ok(
      t.translated === `T:${texts[i]}`,
      `position ${i} got the wrong translation: ${JSON.stringify(t.translated)}`
    );
  });

  console.log(
    'PASS: marker preservation — node markers and glossary tokens reach the engine; foreign PUA stripped; markers survive batching'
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
