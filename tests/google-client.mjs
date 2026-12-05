import assert from 'node:assert/strict';
import { build } from 'esbuild';
const result = await build({
  entryPoints: ['src/content/google-client.ts'], bundle: true, write: false, format: 'esm', platform: 'node',
});
const { translateGoogleText, googleCooldownMs } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
const originalFetch = globalThis.fetch;
const signal = new AbortController().signal;
const translate = (text, target = 'zh-TW', abort = signal) =>
  translateGoogleText(text, 'en', target, 'https://example.test/gtx', abort);
let calls = 0;
try {
  // 503 is transient: one retry after a short backoff, then success.
  globalThis.fetch = async () => {
    calls++;
    if (calls === 1) return new Response('', { status: 503 });
    return new Response(JSON.stringify([[['translated']]]));
  };
  const started = Date.now();
  assert.equal(await translate('retry'), 'translated');
  assert.equal(calls, 2);
  assert(Date.now() - started >= 950, '503 must back off before retrying');
  await translate('retry');
  assert.equal(calls, 2, 'successful retry is cached');
  await translate('retry', 'ja');
  assert.equal(calls, 3, 'different language must not reuse cache');

  globalThis.fetch = async () => { calls++; return new Response('', { status: 500 }); };
  await assert.rejects(translate('failure'), /500/);
  await assert.rejects(translate('failure'), /500/);
  assert.equal(calls, 5, 'failed requests must not be cached');

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(translate('aborted', 'zh-TW', controller.signal), { name: 'AbortError' });
  assert.equal(calls, 5, 'cancelled requests must not hit network');

  // 429 is an IP-level quota: fail fast, open the breaker, and let the caller
  // fall back instead of stalling every batch on a retry.
  globalThis.fetch = async () => { calls++; return new Response('', { status: 429 }); };
  await assert.rejects(translate('limited'), /429/);
  assert.equal(calls, 6, '429 must not be retried in-page');
  assert(googleCooldownMs() > 0, '429 must open the cooldown breaker');
  await assert.rejects(translate('limited-2'), /限流|429/);
  assert.equal(calls, 6, 'cooled-down Google must not be called again');

  console.log('PASS Google 503 retry, cache language isolation, failure eviction, abort, 429 circuit breaker');
} finally { globalThis.fetch = originalFetch; }
