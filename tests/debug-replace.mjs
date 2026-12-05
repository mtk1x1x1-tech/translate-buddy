// Debug: replicate Test I (replace mode) exactly, dump every stage
import puppeteer from 'puppeteer';
import http from 'http';
import path from 'path';

const distPath = path.resolve('dist');
const TEST_HTML = `<!DOCTYPE html><html lang="en"><head><title>T</title></head>
<body><h1>Machine learning is a field of study</h1>
<p>Visit <a href="https://example.com/docs">our documentation</a> and the <a href="/faq">FAQ page</a> for more details.</p>
<div id="scripty"><b>Lazy loading improves page speed dramatically.</b><script>
var rocketLazyLoad = { update: function () { return "DO-NOT-TRANSLATE-MARKER"; } };
</script></div></body></html>`;

let gtxHits = 0;
const gtxQ = [];
const server = http.createServer((req, res) => {
  if (req.url.startsWith('/gtx')) {
    gtxHits++;
    const q = new URL(req.url, 'http://x').searchParams.get('q') ?? '';
    gtxQ.push(q);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify([[['譯|' + q, q, '', []]], null, 'en']));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(TEST_HTML);
});
await new Promise((r) => server.listen(18095, '127.0.0.1', r));

const browser = await puppeteer.launch({ headless: true, args: [
  `--disable-extensions-except=${distPath}`, `--load-extension=${distPath}`, '--no-first-run'] });
try {
  let worker; const dl = Date.now() + 20000;
  while (Date.now() < dl) { const t = browser.targets().find((x) => x.type() === 'service_worker'); if (t) { worker = await t.worker(); break; } await new Promise((r) => setTimeout(r, 200)); }

  await worker.evaluate(async () => {
    const prefs = await new Promise((res) => chrome.storage.local.get('preferences', (r) => res(r.preferences ?? {})));
    prefs.engineConfigs = { ...(prefs.engineConfigs ?? {}), google: { ...(prefs.engineConfigs?.google ?? {}), endpoint: 'http://127.0.0.1:18095/gtx' } };
    prefs.showPill = true;
    await chrome.storage.local.set({ preferences: prefs });
  });

  const page = await browser.newPage();
  const logs = [];
  page.on('console', (m) => logs.push(m.type() + ': ' + m.text()));
  page.on('pageerror', (e) => logs.push('PAGEERROR: ' + e.message));
  await page.goto('http://127.0.0.1:18095/', { waitUntil: 'load' });
  await new Promise((r) => setTimeout(r, 1200));

  const resp = await worker.evaluate(async () => {
    const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1:18095/*' });
    try {
      await chrome.scripting.executeScript({ target: { tabId: tabs[0].id }, files: ['content/page.js'] });
      await new Promise((r) => setTimeout(r, 200));
      return await chrome.tabs.sendMessage(tabs[0].id, { type: 'TOGGLE_TRANSLATION', payload: {
        targetLang: 'zh-TW', sourceLang: 'en', engine: 'google', displayMode: 'replace' } });
    } catch (e) { return { error: e.message }; }
  });
  console.log('DEBUG-MOCK SERVER: echo verbatim (with PUA markers preserved)');
  console.log('toggle:', JSON.stringify(resp));
  await new Promise((r) => setTimeout(r, 6000));

  console.log('gtx requests:', gtxHits);
  gtxQ.forEach((q, i) => console.log(`  q[${i}]:`, JSON.stringify(q.slice(0, 90))));
  const state = await page.evaluate(() => ({
    h1: document.querySelector('h1')?.textContent?.slice(0, 50) ?? '',
    nodes: document.querySelectorAll('[data-it-translation-node]').length,
    marked: [...document.querySelectorAll('[data-it-translated]')].map((e) => e.tagName + ':' + (e.textContent ?? '').slice(0, 20)),
  }));
  console.log('page state:', JSON.stringify(state, null, 1));
  console.log('console:');
  logs.slice(0, 12).forEach((l) => console.log('  ', l.slice(0, 150)));
} finally { await browser.close(); server.close(); }
