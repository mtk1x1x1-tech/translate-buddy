import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import puppeteer from 'puppeteer';

const requests = [];
let active = 0;
let maxActive = 0;
let slow = false;
const server = http.createServer(async (req, res) => {
  if (req.url === '/gtx') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const q = new URLSearchParams(Buffer.concat(chunks).toString()).get('q');
    requests.push({ text: q, at: Date.now() });
    active++;
    maxActive = Math.max(maxActive, active);
    setTimeout(() => {
      active--;
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.end(JSON.stringify([[['譯|' + q, q]], null, 'en']));
    }, slow || q.includes('paragraph 00 ') ? 900 : 100);
  } else {
    res.setHeader('Content-Type', 'text/html;charset=utf-8');
    const prefix = req.url === '/cancel' ? 'Cancel'
      : req.url === '/two' ? 'Again'
      : req.url === '/three' ? 'Third' : 'Speed';
    res.end(`<!doctype html><html lang="en"><head><style>p{height:60px;margin:0}</style></head><body>${
      Array.from({ length: 30 }, (_, i) => `<p>${prefix} paragraph ${String(i).padStart(2, '0')} has enough text to test page translation ordering.</p>`).join('')
    }</body></html>`);
  }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}`;
const dist = path.resolve('dist');
const browser = await puppeteer.launch({ headless: true, args: [
  `--disable-extensions-except=${dist}`, `--load-extension=${dist}`,
] });
try {
  const target = await browser.waitForTarget(t => t.type() === 'service_worker', { timeout: 20000 });
  const worker = await target.worker();
  const setBatch = (batchSize) => worker.evaluate(async ({ endpoint, batchSize }) => {
    const { preferences = {} } = await chrome.storage.local.get('preferences');
    await chrome.storage.local.set({ preferences: { ...preferences, defaultEngine: 'google',
      fallbackEngines: [], activeGlossaryId: null,
      engineConfigs: { google: { endpoint, batchSize } },
    } });
  }, { endpoint: `${url}/gtx`, batchSize });
  const toggle = (page) => worker.evaluate(async url => {
    const tabs = await chrome.tabs.query({});
    const tab = tabs.find(t => t.url?.startsWith(url));
    await chrome.tabs.sendMessage(tab.id, { type: 'TOGGLE_TRANSLATION',
      payload: { engine: 'google', sourceLang: 'en', targetLang: 'zh-TW', displayMode: 'replace' } });
  }, page.url());
  const translated = (page) => page.$$eval('[data-it-translated="true"]', nodes => nodes.length);
  const resetLoad = () => { maxActive = 0; active = 0; };

  // 1. batchSize 8 = up to 8 concurrent Google requests, slow segment never blocks the rest.
  await setBatch(8);
  const page = await browser.newPage();
  await page.setViewport({ width: 800, height: 600 });
  await page.goto(url);
  resetLoad();
  const start = Date.now();
  await toggle(page);
  await page.waitForFunction(() => document.querySelectorAll('[data-it-translated="true"]').length >= 5);
  const firstFive = Date.now() - start;
  assert.equal(await page.$eval('p', p => p.textContent.startsWith('譯|')), false,
    'fast results must render before the slow first paragraph');
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await page.waitForFunction(() => document.querySelectorAll('[data-it-translated="true"]').length === 30);
  const total = Date.now() - start;
  assert.equal(requests.length, 30);
  assert(maxActive >= 6 && maxActive <= 8,
    `Google must keep multiple requests in flight, capped by batchSize (saw ${maxActive})`);

  // 2. Repeat translation is served from cache.
  await toggle(page);
  await toggle(page);
  await page.waitForFunction(() => document.querySelectorAll('[data-it-translated="true"]').length === 30);
  assert.equal(requests.length, 30, 'repeat translation must reuse cached results');
  await toggle(page);

  // 3. Identical paragraphs share one in-flight request.
  await page.evaluate(() => {
    document.body.innerHTML = '<p>Identical paragraph repeated for cache verification.</p>'.repeat(12);
  });
  await toggle(page);
  await page.waitForFunction(() => document.querySelectorAll('[data-it-translated="true"]').length === 12);
  assert.equal(requests.length, 31);
  await toggle(page);

  // 4. The per-engine setting really changes concurrency. Chrome caps an
  //    HTTP/1.1 origin at 6 sockets, so use 3 and 2 to keep the check exact.
  await setBatch(3);
  const page2 = await browser.newPage();
  await page2.setViewport({ width: 800, height: 600 });
  await page2.goto(`${url}/two`);
  resetLoad();
  await toggle(page2);
  await page2.waitForFunction(() => document.querySelectorAll('[data-it-translated="true"]').length === 30);
  assert.equal(maxActive, 3, `batchSize 3 must mean 3 parallel requests (saw ${maxActive})`);
  await page2.close();

  await setBatch(2);
  const page3 = await browser.newPage();
  await page3.setViewport({ width: 800, height: 600 });
  await page3.goto(`${url}/three`);
  resetLoad();
  await toggle(page3);
  await page3.waitForFunction(() => document.querySelectorAll('[data-it-translated="true"]').length === 30);
  assert.equal(maxActive, 2, `batchSize 2 must mean 2 parallel requests (saw ${maxActive})`);
  await page3.close();

  // 5. Toggling off mid-flight cancels results instead of writing them back.
  slow = true;
  await page.goto(`${url}/cancel`);
  await toggle(page);
  await page.waitForSelector('[data-it-translated="loading"]');
  await toggle(page);
  await new Promise(r => setTimeout(r, 1100));
  assert.equal(await translated(page), 0);
  assert.equal(await page.$eval('body', el => el.textContent.includes('譯|')), false);
  if (process.env.SPEED_SCREENSHOT) await page.screenshot({ path: process.env.SPEED_SCREENSHOT });
  console.log(`PASS streaming, batchSize=concurrency, repeat cache, in-flight dedup, cancellation. Mock: first 5=${firstFive}ms, 30 total=${total}ms`);
} finally {
  await browser.close();
  await new Promise(r => server.close(r));
}
