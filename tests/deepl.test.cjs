// DeepL regression test (P0-4).
// Two bugs shipped together and made DeepL always fail:
//   1. free/paid endpoint detection was inverted (`!includes(':fx')`)
//   2. the form body was sent with the BaseEngine default JSON Content-Type
// This test bundles the real engine source, stubs fetch, and asserts the
// exact request DeepL receives.
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const root = path.join(__dirname, '..');
const tmp = path.join(__dirname, '.engines-test.cjs');

execSync(
  `npx esbuild src/shared/engines/index.ts --bundle --format=cjs --platform=node --outfile="${tmp}"`,
  { cwd: root, stdio: 'pipe' }
);

// Minimal chrome stub: initialize() only touches storage when no apiKey is
// supplied, but the module graph still evaluates chrome.* lazily.
global.chrome = {
  runtime: { id: 'test-extension-id' },
  storage: {
    local: {
      get: (_keys, cb) => cb({}),
      set: (_items, cb) => cb && cb(),
    },
    onChanged: { addListener: () => {} },
  },
};

const calls = [];
global.fetch = async (url, options = {}) => {
  calls.push({ url, options });
  return {
    ok: true,
    status: 200,
    json: async () => ({
      translations: [{ detected_source_language: 'EN', text: '你好' }],
    }),
  };
};

const { getEngine } = require(tmp);

const run = async () => {
  // ---- Free key → api-free ----
  const free = getEngine('deepl');
  await free.initialize({ apiKey: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee:fx' });
  await free.translate({
    text: ['hello'],
    sourceLang: 'en',
    targetLang: 'zh-TW',
    engine: 'deepl',
  });

  assert.strictEqual(calls.length, 1, 'expected exactly one DeepL request');
  assert.ok(
    calls[0].url.startsWith('https://api-free.deepl.com/v2/translate'),
    `free key must use api-free, got ${calls[0].url}`
  );
  assert.strictEqual(
    calls[0].options.headers['Content-Type'],
    'application/x-www-form-urlencoded',
    'DeepL body must be form-encoded'
  );

  const body = new URLSearchParams(calls[0].options.body);
  assert.strictEqual(body.get('auth_key'), 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee:fx');
  assert.strictEqual(body.get('target_lang'), 'ZH-HANT', 'zh-TW must request Traditional Chinese');
  assert.strictEqual(body.get('source_lang'), 'EN');
  assert.strictEqual(body.get('tag_handling'), null, 'plain text must not claim tag_handling=xml');

  // ---- Paid key → api.deepl.com ----
  calls.length = 0;
  const paid = getEngine('deepl');
  await paid.initialize({ apiKey: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });
  await paid.translate({
    text: ['hello'],
    sourceLang: 'auto',
    targetLang: 'zh-CN',
    engine: 'deepl',
  });

  assert.ok(
    calls[0].url.startsWith('https://api.deepl.com/v2/translate'),
    `paid key must use api.deepl.com, got ${calls[0].url}`
  );
  const paidBody = new URLSearchParams(calls[0].options.body);
  assert.strictEqual(paidBody.get('target_lang'), 'ZH-HANS');
  assert.strictEqual(paidBody.get('source_lang'), null, 'auto must omit source_lang');

  // ---- Chinese source must collapse to the base code ZH ----
  // (ZH-HANT/ZH-HANS are target variants; DeepL rejects them as source_lang)
  calls.length = 0;
  await paid.translate({
    text: ['你好'],
    sourceLang: 'zh-TW',
    targetLang: 'en',
    engine: 'deepl',
  });
  const zhSourceBody = new URLSearchParams(calls[0].options.body);
  assert.strictEqual(zhSourceBody.get('source_lang'), 'ZH');
  assert.strictEqual(zhSourceBody.get('target_lang'), 'EN');

  // ---- detectLanguage (used by validateConfig) sends form headers too ----
  calls.length = 0;
  await paid.initialize({ apiKey: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });
  const lang = await paid.detectLanguage('hello');
  assert.strictEqual(lang, 'EN');
  assert.strictEqual(
    calls[0].options.headers['Content-Type'],
    'application/x-www-form-urlencoded',
    'detectLanguage must also be form-encoded (otherwise validateConfig always fails)'
  );

  console.log('PASS: DeepL endpoint selection, form encoding, ZH-HANT mapping, detectLanguage');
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
