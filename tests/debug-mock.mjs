// Debug: full-chain diagnosis of Test D (mock endpoint + inline mode)
import puppeteer from 'puppeteer';
import http from 'http';
import path from 'path';

const distPath = path.resolve('dist');
const TEST_HTML = `<!DOCTYPE html><html lang="en"><head><title>T</title></head>
<body><h1>Machine learning is a field of study</h1>
<p>Deep learning models use neural networks with many layers.</p></body></html>`;

let gtxHits = 0;
const gtxLog = [];
const server = http.createServer((req, res) => {
  if (req.url.startsWith('/gtx')) {
    gtxHits++;
    const q = new URL(req.url, 'http://x').searchParams.get('q') ?? '';
    gtxLog.push(q.slice(0, 60));
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify([[['譯|' + q, q, '', []]], null, 'en']));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(TEST_HTML);
});
await new Promise((r) => server.listen(18099, '127.0.0.1', r));

const browser = await puppeteer.launch({ headless: true, args: [
  `--disable-extensions-except=${distPath}`, `--load-extension=${distPath}`, '--no-first-run'] });
try {
  let worker; const dl = Date.now() + 20000;
  while (Date.now() < dl) { const t = browser.targets().find((x) => x.type() === 'service_worker'); if (t) { worker = await t.worker(); break; } await new Promise((r) => setTimeout(r, 200)); }

  // prefs override
  await worker.evaluate(async () => {
    const prefs = await new Promise((res) => chrome.storage.local.get('preferences', (r) => res(r.preferences ?? {})));
    prefs.engineConfigs = { ...(prefs.engineConfigs ?? {}), google: { ...(prefs.engineConfigs?.google ?? {}), endpoint: 'http://127.0.0.1:18099/gtx' } };
    prefs.showPill = true;
    await chrome.storage.local.set({ preferences: prefs });
  });

  const page = await browser.newPage();
  const logs = [];
  page.on('console', (m) => logs.push(m.type() + ': ' + m.text()));
  page.on('pageerror', (e) => logs.push('PAGEERROR: ' + e.message));
  await page.goto('http://127.0.0.1:18099/', { waitUntil: 'load' });
  await new Promise((r) => setTimeout(r, 1200));

  const resp = await worker.evaluate(async () => {
    const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1:18099/*' });
    const tab = tabs[0];
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content/page.js'] });
      await new Promise((r) => setTimeout(r, 200));
      return await chrome.tabs.sendMessage(tab.id, { type: 'TOGGLE_TRANSLATION', payload: {
        targetLang: 'zh-CN', sourceLang: 'auto', engine: 'google', displayMode: 'inline' } });
    } catch (e) { return { error: e.message }; }
  });
  console.log('toggle resp:', JSON.stringify(resp));

  await new Promise((r) => setTimeout(r, 6000));
  console.log('gtx hits after 6s:', gtxHits, JSON.stringify(gtxLog).slice(0, 300));
  const status = await worker.evaluate(async () => {
    const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1:18099/*' });
    try {
      return (await chrome.tabs.sendMessage(tabs[0].id, { type: 'GET_PAGE_STATUS' }))?.data;
    } catch (e) { return { error: e.message }; }
  });
  console.log('page status:', JSON.stringify(status));
  const state = await page.evaluate(() => ({
    nodes: document.querySelectorAll('[data-it-translation-node]').length,
    marked: document.querySelectorAll('[data-it-translated]').length,
    h1: document.querySelector('h1')?.textContent?.slice(0, 40) ?? '',
  }));
  console.log('page state:', JSON.stringify(state));
  console.log('page console (all):');
  logs.slice(0, 15).forEach((l) => console.log('  ', l.slice(0, 160)));
} finally { await browser.close(); server.close(); }
