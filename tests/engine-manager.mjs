import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import puppeteer from 'puppeteer';

const requests = [];
const server = http.createServer(async (req, res) => {
  if (req.url.startsWith('/unauthorized')) {
    res.writeHead(401, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    return res.end(JSON.stringify({ error: { message: 'Incorrect API key provided' } }));
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString());
  const texts = body.messages[1].content.split('\n');
  requests.push({ count: texts.length, model: body.model, key: req.headers.authorization });
  res.setHeader('Content-Type', 'application/json');
  const content = texts.map(text => `譯:${text}`).join('\n');
  res.end(JSON.stringify({ choices: [{ message: { content } }] }));
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const endpoint = `http://127.0.0.1:${server.address().port}/chat/completions`;
const dist = path.resolve('dist');
const browser = await puppeteer.launch({ headless: true, args: [
  `--disable-extensions-except=${dist}`, `--load-extension=${dist}`,
] });
try {
  const target = await browser.waitForTarget(t => t.type() === 'service_worker', { timeout: 20000 });
  // Node URL.origin returns "null" for chrome-extension.
  const base = target.url().split('/').slice(0, 3).join('/');
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept());
  await page.goto(`${base}/options/index.html`);
  await page.waitForSelector('.engine-editor');
  await page.click('[data-section="engines"]');
  const send = (type, payload) => page.evaluate(async ({ type, payload }) => {
    const r = await chrome.runtime.sendMessage({ type, payload });
    if (!r.ok) throw new Error(r.error?.message);
    return r.data;
  }, { type, payload });
  await send('UPDATE_PREFERENCES', { fallbackEngines: [] });
  await page.reload();
  await page.waitForSelector('.engine-editor');
  await page.click('[data-section="engines"]');
  await page.click('#engine-key-list > .engine-toolbar .btn-primary');
  const selector = '.engine-editor[data-engine^="user-"]';
  await page.waitForSelector(selector);
  const id = await page.$eval(selector, e => e.dataset.engine);
  async function fill(values) {
    await page.$eval(selector, (form, values) => {
      for (const [key, value] of Object.entries(values)) form.elements.namedItem(key).value = value;
    }, values);
  }
  await fill({ name: '測試引擎', endpoint, model: 'model-a', batchSize: '2', key: 'test-key-a' });
  await page.click(`${selector} [type="submit"]`);
  await page.waitForFunction(id => document.querySelector(`option[value="${id}"]`), {}, id);
  let saved = await send('GET_PREFERENCES');
  assert.equal(saved.engineConfigs[id].batchSize, 2);
  assert.equal((await send('GET_API_KEY', { engine: id })).hasKey, true);
  const response = await send('TRANSLATE_BATCH', {
    engine: id, texts: ['one', 'two', 'three', 'four', 'five'], sourceLang: 'en', targetLang: 'zh-TW',
  });
  assert.deepEqual(response.translations, ['譯:one', '譯:two', '譯:three', '譯:four', '譯:five']);
  assert.deepEqual(requests.map(r => r.count), [2, 2, 1]);
  assert(requests.every(r => r.model === 'model-a' && r.key === 'Bearer test-key-a'));
  requests.length = 0;
  await fill({ name: '修改後引擎', model: 'model-b', batchSize: '3', key: '' });
  await page.click(`${selector} [type="submit"]`);
  await page.waitForFunction(id => document.querySelector(`option[value="${id}"]`)?.textContent === '修改後引擎', {}, id);
  await send('TRANSLATE_BATCH', { engine: id, texts: ['one', 'two', 'three', 'four'], targetLang: 'zh-TW' });
  assert.deepEqual(requests.map(r => r.count), [3, 1]);
  assert(requests.every(r => r.key === 'Bearer test-key-a' && r.model === 'model-b'));

  // Connection test uses exactly the saved engine and surfaces real errors.
  requests.length = 0;
  const tested = await send('TEST_ENGINE', { engine: id });
  assert.match(tested.preview, /^譯:/);
  assert.equal(requests.length, 1);
  await page.click(`${selector} .test-engine`);
  await page.waitForFunction(() => document.getElementById('toast')?.textContent.includes('連線成功'));
  const beforeAuth = await send('GET_PREFERENCES');
  await send('UPDATE_PREFERENCES', {
    engineConfigs: { ...beforeAuth.engineConfigs,
      [id]: { ...beforeAuth.engineConfigs[id], endpoint: `http://127.0.0.1:${server.address().port}/unauthorized` } },
  });
  await assert.rejects(send('TEST_ENGINE', { engine: id }), /API Key 無效.*Incorrect API key/);
  await send('UPDATE_PREFERENCES', { engineConfigs: beforeAuth.engineConfigs });
  await page.reload();
  await page.waitForSelector(selector);
  await page.click('[data-section="engines"]');
  assert.equal(await page.$eval(`${selector} [name="batchSize"]`, e => e.value), '3');
  if (process.env.ENGINE_SCREENSHOT) await page.screenshot({ path: process.env.ENGINE_SCREENSHOT, fullPage: false });
  await send('UPDATE_PREFERENCES', { defaultEngine: id, fallbackEngines: [id] });
  await page.reload();
  await page.waitForSelector(selector);
  await page.click('[data-section="engines"]');
  await page.click(`${selector} .delete-engine`);
  await page.waitForFunction(id => !document.querySelector(`.engine-editor[data-engine="${id}"]`), {}, id);
  saved = await send('GET_PREFERENCES');
  assert.notEqual(saved.defaultEngine, id);
  assert(!saved.fallbackEngines.includes(id));
  assert(!saved.customEngines.some(p => p.id === id));
  assert.equal((await send('GET_API_KEY', { engine: id })).hasKey, false);
  assert.deepEqual(errors, []);
  console.log('PASS engine CRUD, persisted batch sizes, request batching, key retention/removal, default/fallback cleanup');
} finally {
  await browser.close();
  await new Promise(r => server.close(r));
}
