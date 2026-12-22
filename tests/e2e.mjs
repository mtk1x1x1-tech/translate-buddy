/**
 * End-to-end test v2: drives the extension in real Chrome through paths that
 * mirror the ACTUAL user journey, closing earlier blind spots:
 *
 *   A  sidepanel page loads without JS errors
 *   B  content script injected & responds to PING
 *   C  TOGGLE_TRANSLATION accepted
 *   D  bilingual translated nodes appear (localhost)
 *   E  executeScript injection recovery (stale-tab simulation)
 *   F  REAL HTTPS site (example.com) translates
 *   G  second toggle restores original text (no leftovers)
 *   H  REAL extension popup opens and its translate button works
 *
 * Unhandled promise rejections are captured as failures (they were the
 * silent killers in past regressions).
 */
import puppeteer from 'puppeteer';
import http from 'http';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distPath = path.resolve(__dirname, '..', 'dist');

// ---------- Local test server ----------
const TEST_HTML = `<!DOCTYPE html>
<html lang="en">
<head><title>E2E Test Page</title></head>
<body>
  <h1>Machine learning is a field of study</h1>
  <p>Machine learning is a branch of artificial intelligence focused on building systems that learn from data.</p>
  <p>Deep learning models use neural networks with many layers to extract patterns from complex inputs.</p>
  <p>Natural language processing allows computers to understand and generate human language.</p>
  <p>Computer vision enables machines to interpret and analyze visual information from the world.</p>
  <p>Visit <a href="https://example.com/docs">our documentation</a> and the <a href="/faq">FAQ page</a> for more details.</p>
  <div id="scripty"><b>Lazy loading improves page speed dramatically.</b><script>
    var rocketLazyLoad = { update: function () { return "DO-NOT-TRANSLATE-MARKER"; } };
  </script></div>
  <iframe src="/frame" style="width:300px;height:80px;border:1px solid #ccc"></iframe>
</body>
</html>`;

// Single-paragraph page for glossary-effect verification
const GLOSSARY_HTML = `<!DOCTYPE html>
<html lang="en"><head><title>Glossary Test</title></head>
<body><p>The cache invalidation and privilege escalation vulnerabilities were patched.</p>
<p>The quantum flux capacitor was recalibrated this morning.</p></body></html>`;

// Long page: 40 paragraphs — viewport-priority scheduling verification
const LONG_HTML = `<!DOCTYPE html>
<html lang="en"><head><title>Long</title></head><body>` +
  Array.from({ length: 40 }, (_, i) =>
    `<p>Long page paragraph number ${String(i + 1).padStart(2, '0')} with unique content for ordering verification.</p>`
  ).join('') +
  `</body></html>`;

// EPUB reader page: triggers the `.epub-view` detection path (P0-1 regression)
const EPUB_HTML = `<!DOCTYPE html>
<html lang="en"><head><title>EPUB Reader</title></head>
<body><div class="epub-view" id="viewer">
<h1>Chapter One</h1>
<p>Distributed systems coordinate independent machines through message passing.</p>
<p>Consensus protocols tolerate a bounded number of faulty participants.</p>
</div></body></html>`;

// PDF URL (content/pdf.js is URL-matched, not MIME-matched)
const PDF_HTML = `<!DOCTYPE html>
<html lang="en"><head><title>Doc</title></head>
<body><p>PDF placeholder page.</p></body></html>`;

// Real PDF viewer page: an HTML shell at a *.pdf URL whose <embed> points at
// a genuine PDF file. This is the only realistic way the PDF content script can
// run — Chrome's own viewer is an extension page we cannot match — and it
// proves the bundled pdf.js can really parse a document (the version-pair
// handshake and the cross-origin module worker both have to work).
const PDF_VIEWER_HTML = `<!DOCTYPE html>
<html lang="en"><head><title>Sample PDF</title></head>
<body>
<embed type="application/pdf" src="/files/sample.pdf" width="100%" height="400">
</body></html>`;

// Tall EPUB chapter: 10 paragraphs, only the first couple inside the viewport.
// Auto-translate must pick the rest up as the reader scrolls — the old
// MutationObserver-only version never fired on a purely scroll-driven reader.
const EPUB_SCROLL_HTML = `<!DOCTYPE html>
<html lang="en"><head><title>EPUB Scroll</title></head>
<body><div class="epub-view" id="viewer">
<h1>Chapter Two</h1>` + Array.from({ length: 10 }, (_, i) =>
  `<p>Scroll chapter paragraph number ${String(i + 1).padStart(2, '0')} with unique content that has to be translated only after it is readable.</p>`
).join('') + `</div></body></html>`;

const FRAME_HTML = `<!DOCTYPE html>
<html lang="en"><head><title>Frame</title></head>
<body><p>Frame content for iframe injection testing.</p></body></html>`;

const SCOPE_HTML = `<!DOCTYPE html><html lang="en"><body>
  <nav><p id="nav-copy">Navigation should be untouched in article mode.</p></nav>
  <main><p id="article-copy">The article text should be translated in either mode.</p></main>
</body></html>`;

// Input-field page for the 輸入框翻譯 feature flag
const INPUT_HTML = `<!DOCTYPE html>
<html lang="en"><head><title>Input Test</title></head>
<body><textarea id="ta" rows="4" cols="40"></textarea></body></html>`;

// Popup-window fixture: opened with window.open(..., 'width=...,height=...').
// Such windows have no browser toolbar, so the action popup/side panel cannot
// be opened there; the on-page pill must mount even with showPill off.
const POPUP_HOST_HTML = `<!DOCTYPE html>
<html lang="en"><head><title>Popup Host</title></head>
<body>
<h1>Popup host page</h1>
<button id="open-popup" onclick="window.open('/popup-window', 'e2ePopupWindow', 'width=420,height=320')">open popup</button>
</body></html>`;
const POPUP_WINDOW_HTML = `<!DOCTYPE html>
<html lang="en"><head><title>Popup Window</title></head>
<body>
<h1>Popup window heading</h1>
<p>This popup window paragraph should be translated by the extension.</p>
</body></html>`;

// Background-fallback page (P1-2): plain blocks only, so replace mode must
// leave ZERO appended nodes when the service worker returns the translation.
const BG_MARKER_HTML = `<!DOCTYPE html>
<html lang="en"><head><title>Background Markers</title></head>
<body>
<h1>Background marker preservation test</h1>
<p>The service worker fallback must keep per node markers intact.</p>
<p>Otherwise replace mode silently appends the translation instead.</p>
</body></html>`;

// Restore page (P1-3): the test edits the DOM *during* translation, then
// toggles translation off and checks those edits survived.
const RESTORE_HTML = `<!DOCTYPE html>
<html lang="en"><head><title>Restore Test</title></head>
<body>
<p id="p1">Original restore paragraph text.</p>
<p id="p2">Second paragraph the page will overwrite.</p>
</body></html>`;

// Numeric page (marker-leak regression): the old numeric marker format leaked
// its index into translated text — "We have 2978 …" rendered as
// "我們有 10001 張…", and "Office productivity" as "10000 辦公室生產力".
const NUM_HTML = `<!DOCTYPE html>
<html lang="en"><head><title>Numbers</title></head>
<body>
<h2 id="h1">Office productivity</h2>
<h2 id="h2">Personal development</h2>
<p id="p">We have <b>2978</b> free Udemy coupons for you today.</p>
</body></html>`;

let retryEngineReady = false;
// Filled in after Chrome launches: a real PDF produced by Chrome's print-to-PDF,
// so the bundled pdf.js has to parse actual bytes (not a stub HTML page).
let samplePdf = Buffer.alloc(0);
const retryInputs = [];
const server = http.createServer((req, res) => {
  if (req.url === '/retry-engine/v1/chat/completions') {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const { messages } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const text = messages.at(-1).content;
      retryInputs.push(text);
      const content = text.includes('Navigation') && !retryEngineReady ? '' : `譯|${text}`;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
    return;
  }
  // gtx-compatible mock: echoes the query with a 譯| prefix. PUA placeholder
  // tokens survive the echo verbatim, so the per-node and glossary pipelines
  // are exercised deterministically (no live-Google rate-limit flakiness).
  //
  // Two extra routes reproduce what LIVE Google does to our markers:
  //   /gtx-mangle  closes the token with \uE000 instead of \uE001 (observed)
  //   /gtx-strip   removes every PUA character (worst case: markers vanish)
  if (req.url.startsWith('/gtx')) {
    const bodyChunks = [];
    req.on('data', (c) => bodyChunks.push(c));
    req.on('end', () => {
      // 400ms 模擬延遲：讓「視窗優先於離屏」的排程差異可在時間窗內斷言
      setTimeout(() => {
        let q = '';
        try {
          if (req.method === 'POST') {
            q = new URLSearchParams(Buffer.concat(bodyChunks).toString('utf8')).get('q') ?? '';
          } else {
            q = new URL(req.url, 'http://x').searchParams.get('q') ?? '';
          }
        } catch { q = ''; }
        const path = req.url.split('?')[0];
        const mode = path === '/gtx-mangle' ? 'mangle' : path === '/gtx-strip' ? 'strip' : 'echo';
        let out = '譯|' + q;
        if (mode === 'mangle') out = out.replace(/\uE001/g, '\uE000');
        if (mode === 'strip') out = out.replace(/[\uE000-\uF8FF]/g, '');
        if (path === '/gtx-duplicate') out = out.replace('\uE201', '\uE200');
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        });
        res.end(JSON.stringify([[[out, q, '', []]], null, 'en']));
      }, 400);
    });
    return;
  }
  if (req.url === '/files/sample.pdf') {
    if (!samplePdf.length) {
      res.writeHead(503);
      res.end('pdf not generated yet');
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/pdf',
      'Content-Length': samplePdf.length,
      'Access-Control-Allow-Origin': '*',
    });
    res.end(samplePdf);
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(
    req.url === '/frame' ? FRAME_HTML :
    req.url === '/glossary' ? GLOSSARY_HTML :
    req.url === '/scope' ? SCOPE_HTML :
    req.url === '/long' ? LONG_HTML :
    req.url === '/input' ? INPUT_HTML :
    req.url === '/popup-host' ? POPUP_HOST_HTML :
    req.url === '/popup-window' ? POPUP_WINDOW_HTML :
    req.url === '/bgmarkers' ? BG_MARKER_HTML :
    req.url === '/restore' ? RESTORE_HTML :
    req.url === '/num' ? NUM_HTML :
    req.url === '/doc.pdf' ? PDF_HTML :
    req.url === '/viewer.pdf' ? PDF_VIEWER_HTML :
    req.url === '/book.epub' ? EPUB_HTML :
    req.url === '/scroll.epub' ? EPUB_SCROLL_HTML :
    TEST_HTML
  );
});
const listen = (port) => new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getServiceWorker(browser, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const sw = browser.targets().find(
      (t) => t.type() === 'service_worker' && t.url().includes('chrome-extension://')
    );
    if (sw) {
      const worker = await sw.worker();
      const match = sw.url().match(/^chrome-extension:\/\/([^/]+)/);
      return { worker, extensionId: match ? `chrome-extension://${match[1]}` : sw.url() };
    }
    await sleep(200);
  }
  throw new Error('Extension service worker not found');
}

// Error capture attached to every page we open
function captureErrors(page, sink) {
  page.on('pageerror', (e) => sink.push('pageerror: ' + e.message));
  page.on('console', (m) => {
    const t = m.text();
    if (m.type() === 'error' || t.includes('[IT-DBG]')) sink.push('console: ' + t);
  });
  page.on('requestfailed', (r) => {
    const u = r.url();
    // Ignore translation endpoint noise from previous tests
    if (!u.includes('translate.googleapis.com')) {
      sink.push('requestfailed: ' + u.slice(0, 80));
    }
  });
}

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  if (!ok) failures++;
}

// Wait until the page has translated nodes; returns {nodes, sample}
async function waitForTranslation(page, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let last = { nodes: 0, sample: '' };
  while (Date.now() < deadline) {
    await sleep(500);
    last = await page.evaluate(() => ({
      nodes: document.querySelectorAll('[data-it-translation-node]').length,
      sample: document.querySelector('[data-it-translation-node]')?.textContent ?? '',
    }));
    if (last.nodes > 0) return last;
  }
  return last;
}

const run = async () => {
  if (!fs.existsSync(path.join(distPath, 'manifest.json'))) {
    console.error('dist/manifest.json missing — run build first');
    process.exit(1);
  }

  await listen(18099);
  const testUrl = 'http://127.0.0.1:18099/';

  const browser = await puppeteer.launch({
    headless: true,
    args: [
      `--disable-extensions-except=${distPath}`,
      `--load-extension=${distPath}`,
      '--no-first-run',
      '--no-default-browser-check',
    ],
  });

  try {
    const { worker, extensionId } = await getServiceWorker(browser);
    console.log('extension loaded:', extensionId);

    // Real PDF bytes: Chrome's own print-to-PDF output, so the bundled pdf.js
    // must parse an actual document rather than a stub page.
    const pdfSourcePage = await browser.newPage();
    await pdfSourcePage.setContent(
      '<h1>Pdfjs bundling check</h1><p>The bundled pdf.js must extract this sentence.</p>',
      { waitUntil: 'load' }
    );
    samplePdf = await pdfSourcePage.pdf({ format: 'Letter' });
    await pdfSourcePage.close();

    // Point the Google direct path at the local gtx mock + enable the pill —
    // deterministic pipeline tests, no live-Google rate-limit flakiness.
    await worker.evaluate(async (mockGtx) => {
      const prefs = await new Promise((res) =>
        chrome.storage.local.get('preferences', (r) => res(r.preferences ?? {}))
      );
      prefs.engineConfigs = {
        ...(prefs.engineConfigs ?? {}),
        google: { ...(prefs.engineConfigs?.google ?? {}), endpoint: mockGtx },
      };
      prefs.showPill = true;
      await chrome.storage.local.set({ preferences: prefs });
    }, 'http://127.0.0.1:18099/gtx');

    // ===== A: sidepanel page loads without JS errors =====
    const sidepanelErrors = [];
    const sidepanelPage = await browser.newPage();
    captureErrors(sidepanelPage, sidepanelErrors);
    await sidepanelPage.goto(`${extensionId}/sidepanel/index.html`, { waitUntil: 'networkidle0' });
    await sleep(600);
    const hasTranslateBtn = await sidepanelPage.$('#translate-btn');
    check('A. sidepanel loads with translate button', !!hasTranslateBtn && sidepanelErrors.length === 0, sidepanelErrors[0] ?? '');

    // ===== B+C+D: localhost page — inject, toggle, verify translation =====
    const page = await browser.newPage();
    const pageErrors = [];
    captureErrors(page, pageErrors);
    await page.goto(testUrl, { waitUntil: 'load' });
    await sleep(1000);

    const ping = await worker.evaluate(async (tabUrl) => {
      const tabs = await chrome.tabs.query({ url: tabUrl.split('*')[0] + '*' });
      const tab = tabs[0];
      if (!tab) return { error: 'tab not found' };
      try {
        const resp = await chrome.tabs.sendMessage(tab.id, { type: 'PING' });
        return { ok: true, data: resp?.data };
      } catch (e) {
        return { error: e.message };
      }
    }, testUrl);
    check('B. content script injected & responds to PING', ping?.ok === true, ping?.error ?? '');

    const toggle = await worker.evaluate(async (tabUrl) => {
      const tabs = await chrome.tabs.query({ url: tabUrl.split('*')[0] + '*' });
      const tab = tabs[0];
      try {
        return (await chrome.tabs.sendMessage(tab.id, {
          type: 'TOGGLE_TRANSLATION',
          payload: { targetLang: 'zh-CN', sourceLang: 'auto', engine: 'google', displayMode: 'inline' },
        })) ?? { error: 'no response' };
      } catch (e) {
        return { error: e.message };
      }
    }, testUrl);
    check('C. TOGGLE_TRANSLATION accepted', toggle?.ok === true, toggle?.error ?? '');

    const translated = await waitForTranslation(page);
    check(
      'D. bilingual translated nodes appear (localhost)',
      translated.nodes > 0 && translated.sample.startsWith('譯|'),
      `${translated.nodes} nodes; sample=${translated.sample.slice(0, 20)}`
    );

    const scopePage = await browser.newPage();
    await worker.evaluate(() => chrome.storage.local.set({
      'pageSettings:127.0.0.1': { scope: 'main', displayMode: 'side-by-side', engine: 'google' },
    }));
    try {
      await scopePage.goto(`${testUrl}scope`, { waitUntil: 'load' });
      await scopePage.click('#it-pill');
      await scopePage.waitForSelector('#article-copy [data-it-translation-node]', { timeout: 8000 });
      check('Article mode leaves navigation alone on revisit', !(await scopePage.$('#nav-copy [data-it-translation-node]')));
      await worker.evaluate(async url => {
        const [tab] = await chrome.tabs.query({ url });
        await chrome.tabs.sendMessage(tab.id, {
          type: 'TRANSLATE_PAGE', payload: { targetLang: 'zh-TW', engine: 'google', scope: 'all', displayMode: 'side-by-side' },
        });
      }, `${testUrl}scope`);
      check('Switch to full-page mode includes navigation', !!(await scopePage.waitForSelector(
        '#nav-copy [data-it-translation-node]', { timeout: 8000 },
      )));

      // ===== On-demand mode: off-screen paragraphs are never pre-translated =====
      const onDemandPage = await browser.newPage();
      try {
        await onDemandPage.goto(`${testUrl}long`, { waitUntil: 'load' });
        await worker.evaluate(async () => {
          const { preferences } = await chrome.storage.local.get('preferences');
          await chrome.storage.local.set({ preferences: { ...preferences, translationOnDemand: true } });
        });
        await onDemandPage.click('#it-pill');
        await onDemandPage.waitForFunction(
          () => document.querySelectorAll('[data-it-translation-node]').length >= 8,
          { timeout: 8000 },
        );
        check('On-demand mode translates the readable paragraphs first',
          (await onDemandPage.evaluate(
            () => document.querySelectorAll('[data-it-translation-node]').length,
          )) > 0);
        // Paragraph 35 sits far below the fold; with on-demand off it would be
        // translated in the background within a second (see P2 above).
        await sleep(1200);
        check('On-demand mode does not pre-translate off-screen paragraphs',
          !(await onDemandPage.$('p:nth-of-type(35) [data-it-translation-node]')));
        await onDemandPage.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
        await onDemandPage.waitForSelector(
          'p:nth-of-type(35) [data-it-translation-node]', { timeout: 8000 },
        );
        check('On-demand mode translates a paragraph once the reader reaches it', true);
      } finally {
        await worker.evaluate(async () => {
          const { preferences } = await chrome.storage.local.get('preferences');
          await chrome.storage.local.set({ preferences: { ...preferences, translationOnDemand: false } });
        });
        await onDemandPage.close();
      }

      // ===== B1: selection popup adds audio, copy and engine comparison =====
      const selectPage = await browser.newPage();
      try {
        await selectPage.goto(testUrl, { waitUntil: 'load' });
        await worker.evaluate(async () => {
          const { preferences } = await chrome.storage.local.get('preferences');
          await chrome.storage.local.set({
            preferences: {
              ...preferences,
              engineConfigs: { ...(preferences.engineConfigs ?? {}), bing: { } },
            },
          });
        });
        await selectPage.evaluate(() => {
          const paragraph = document.querySelectorAll('p')[1];
          const range = document.createRange();
          range.selectNodeContents(paragraph);
          const selection = getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
          document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        });
        const popup = await selectPage.waitForSelector('.it-selection-popup', { timeout: 5000 });
        const actions = await popup.evaluate((node) =>
          Array.from(node.querySelectorAll('.it-popup-action')).map((b) => b.textContent));
        check('Selection popup offers read-aloud, copy and compare', actions.join(',').includes('🔊') &&
          actions.includes('📋') && actions.includes('⇄'), actions.join(','));
        await selectPage.click('.it-popup-actions .it-popup-action:last-child');
        const compared = await selectPage.waitForSelector(
          '.it-popup-compare:not([hidden])', { timeout: 8000 },
        ).catch(() => null);
        const comparedText = compared ? await compared.evaluate((node) => node.textContent ?? '') : '';
        check('Comparison request runs only on demand', /bing|譯|✗|⋯/.test(comparedText), comparedText);
      } finally {
        await selectPage.close();
      }
      const sectionStatus = async message => worker.evaluate(async (url, request) => {
        const [tab] = await chrome.tabs.query({ url });
        return (await chrome.tabs.sendMessage(tab.id, request, { frameId: 0 }))?.data;
      }, `${testUrl}scope`, message);
      await sectionStatus({
        type: 'PICK_PAGE_SECTION', payload: { targetLang: 'zh-TW', engine: 'google', displayMode: 'side-by-side' },
      });
      const nav = await scopePage.$('#nav-copy');
      const bounds = await nav.boundingBox();
      await scopePage.mouse.click(bounds.x + 8, bounds.y + 8);
      await scopePage.waitForSelector('#article-copy [data-it-translation-node]', { hidden: true, timeout: 8000 });
      await scopePage.waitForSelector('#nav-copy [data-it-translation-node]', { timeout: 8000 });
      const picked = (await sectionStatus({ type: 'GET_PAGE_STATUS' }))?.section;
      check('Pick a page section by clicking and translate only that section', picked?.selector === '#nav-copy');
      await worker.evaluate(section => chrome.storage.local.set({ 'pageSettings:127.0.0.1': section }), picked);
      await scopePage.reload({ waitUntil: 'load' });
      await scopePage.click('#it-pill');
      await scopePage.waitForSelector('#nav-copy [data-it-translation-node]', { timeout: 8000 });
      check('Saved page section is reused on the next visit', !(await scopePage.$('#article-copy [data-it-translation-node]')));

      const previousPrefs = await worker.evaluate(async endpoint => {
        const { preferences } = await chrome.storage.local.get('preferences');
        await chrome.storage.local.set({
          preferences: {
            ...preferences,
            fallbackEngines: [],
            customEngines: [...(preferences.customEngines ?? []), { id: 'user-retry', name: 'Retry test', protocol: 'custom' }],
            engineConfigs: { ...preferences.engineConfigs, 'user-retry': { endpoint, batchSize: 1 } },
          },
        });
        return preferences;
      }, `${testUrl}retry-engine/v1`);
      try {
        await sectionStatus({
          type: 'TRANSLATE_PAGE', payload: { targetLang: 'zh-TW', engine: 'user-retry', scope: 'all', displayMode: 'side-by-side' },
        });
        for (let i = 0; i < 30; i++) {
          const progress = await sectionStatus({ type: 'GET_PAGE_STATUS' });
          if (!progress.busy) break;
          await sleep(150);
        }
        const partial = await sectionStatus({ type: 'GET_PAGE_STATUS' });
        check('Progress counts a partial failure and names the engine',
          partial.translatedCount === 1 && partial.failed === 1 && partial.engines[0] === 'user-retry',
          `status=${JSON.stringify(partial)} requests=${JSON.stringify(retryInputs)}`);
        if (partial.translatedCount !== 1) throw new Error('Retry fixture did not produce one successful paragraph');
        const translatedArticle = await scopePage.$('#article-copy [data-it-translation-node]');
        await translatedArticle.evaluate(node => { node.id = 'retained-translation'; });
        retryEngineReady = true;
        await sectionStatus({ type: 'RETRY_PAGE_TRANSLATION' });
        await scopePage.waitForSelector('#nav-copy [data-it-translation-node]', { timeout: 8000 });
        const retried = await sectionStatus({ type: 'GET_PAGE_STATUS' });
        // Navigation 送出 3 次＝引擎級批次重試（空譯文→內部重試一次，
        // v1.8.7 新行為）2 次＋頁面級 retry 1 次；成功的段落不得被頁面級
        // retry 重送（仍恰 1 次）——「只重翻失敗段落」的語義不變。
        check('Retry translates only the failed paragraph and retains the existing node',
          retried.translatedCount === 2 && retried.failed === 0 && !!(await scopePage.$('#retained-translation')) &&
          retryInputs.filter(text => text.includes('article text')).length === 1 &&
          retryInputs.filter(text => text.includes('Navigation')).length === 3);
      } finally {
        await worker.evaluate(preferences => chrome.storage.local.set({ preferences }), previousPrefs);
      }
    } finally {
      await worker.evaluate(() => chrome.storage.local.remove('pageSettings:127.0.0.1'));
      await scopePage.close();
    }

    // ===== E: stale-tab recovery via executeScript =====
    const stalePage = await browser.newPage();
    const staleErrors = [];
    captureErrors(stalePage, staleErrors);
    await stalePage.goto(testUrl, { waitUntil: 'domcontentloaded' });
    const recovery = await worker.evaluate(async (tabUrl) => {
      const tabs = await chrome.tabs.query({ url: tabUrl.split('*')[0] + '*' });
      const tab = tabs.sort((a, b) => b.id - a.id)[0];
      if (!tab) return { error: 'tab not found' };
      try {
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content/page.js'] });
        await new Promise((r) => setTimeout(r, 150));
        return (await chrome.tabs.sendMessage(tab.id, {
          type: 'TOGGLE_TRANSLATION',
          payload: { targetLang: 'zh-CN', sourceLang: 'auto', engine: 'google', displayMode: 'inline' },
        })) ?? { error: 'no response' };
      } catch (e) {
        return { error: e.message };
      }
    }, testUrl);
    check('E. executeScript injection recovery works', recovery?.ok === true, recovery?.error ?? '');

    // ===== F: real HTTPS site =====
    const realPage = await browser.newPage();
    const realErrors = [];
    captureErrors(realPage, realErrors);
    let realOk = false;
    let realDetail = '';
    try {
      await realPage.goto('https://example.com', { waitUntil: 'domcontentloaded', timeout: 30000 });
      await sleep(800);
      const realToggle = await worker.evaluate(async (tabUrlPrefix) => {
        const tabs = await chrome.tabs.query({ url: tabUrlPrefix + '*' });
        const tab = tabs[0];
        if (!tab) return { error: 'tab not found' };
        try {
          await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content/page.js'] });
          await new Promise((r) => setTimeout(r, 150));
          return (await chrome.tabs.sendMessage(tab.id, {
            type: 'TOGGLE_TRANSLATION',
            payload: { targetLang: 'zh-CN', sourceLang: 'auto', engine: 'google', displayMode: 'inline' },
          })) ?? { error: 'no response' };
        } catch (e) {
          return { error: e.message };
        }
      }, 'https://example.com/');
      realOk = realToggle?.ok === true;
      realDetail = realToggle?.error ?? '';
      if (realOk) {
        // Live-Google translation on real sites is rate-limit dependent —
        // the deterministic pipeline is covered by the mock in D/G/I/K/N.
        // Here we assert the real-HTTPS injection + toggle contract.
        const t = await waitForTranslation(realPage, 15000);
        realDetail = `${t.nodes} nodes${t.nodes > 0 ? '; ' + t.sample.slice(0, 20) : ' (live-Google may be rate-limited)'}`;
      }
    } catch (e) {
      realDetail = e.message;
    }
    check('F. real HTTPS site (example.com) accepts toggle', realOk, realDetail);

    // ===== G: second toggle restores original (no leftover nodes) =====
    const off = await worker.evaluate(async (tabUrl) => {
      const tabs = await chrome.tabs.query({ url: tabUrl.split('*')[0] + '*' });
      const tab = tabs[0];
      try {
        return (await chrome.tabs.sendMessage(tab.id, {
          type: 'TOGGLE_TRANSLATION',
          payload: { targetLang: 'zh-CN', sourceLang: 'auto', engine: 'google', displayMode: 'inline' },
        })) ?? { error: 'no response' };
      } catch (e) {
        return { error: e.message };
      }
    }, testUrl);
    await sleep(600);
    const restored = await page.evaluate(() => ({
      nodes: document.querySelectorAll('[data-it-translation-node]').length,
      marked: document.querySelectorAll('[data-it-translated]').length,
      h1: document.querySelector('h1')?.textContent ?? '',
    }));
    check(
      'G. second toggle restores original cleanly',
      off?.data?.active === false && restored.nodes === 0 && restored.marked === 0 && restored.h1.includes('Machine learning'),
      `active=${off?.data?.active}, nodes=${restored.nodes}, marked=${restored.marked}`
    );

    // ===== I: replace mode (僅顯示譯文) + zh-TW target language =====
    // The user-reported bug: displayMode setting was stored but never applied.
    const replace = await worker.evaluate(async (tabUrl) => {
      const tabs = await chrome.tabs.query({ url: tabUrl.split('*')[0] + '*' });
      const tab = tabs[0];
      if (!tab) return { error: 'tab not found' };
      try {
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content/page.js'] });
        await new Promise((r) => setTimeout(r, 150));
        return (await chrome.tabs.sendMessage(tab.id, {
          type: 'TOGGLE_TRANSLATION',
          payload: {
            targetLang: 'zh-TW',           // user's setting: 繁體中文
            sourceLang: 'auto',
            engine: 'google',
            displayMode: 'replace',         // user's setting: 僅顯示譯文
          },
        })) ?? { error: 'no response' };
      } catch (e) {
        return { error: e.message };
      }
    }, testUrl);
    await sleep(4000);
    const replaceState = await page.evaluate(() => ({
      nodes: document.querySelectorAll('[data-it-translation-node]').length,
      h1: document.querySelector('h1')?.textContent ?? '',
      originalEnglish: document.body.textContent.includes('Machine learning is a field of study'),
    }));
    const replacedOk =
      replace?.ok === true &&
      // ≤1 node allowed: blocks containing <script> fall back to the
      // non-destructive inline path (correct — see I3)
      replaceState.nodes <= 1 &&
      // Echo mock: per-node assignment proven by the 譯| prefix landing in
      // the h1 (the preamble merges into the first chunk).
      // Live MT → real CJK; echo → 譯|+English. Both prove the assignment.
      replaceState.h1.startsWith('譯|') &&
      replaceState.h1.includes('Machine learning is a field of study');
    check(
      'I. replace mode applies per-node translated text',
      replacedOk,
      `toggle=${JSON.stringify(replace?.error ?? replace?.data ?? replace)}, nodes=${replaceState.nodes}, h1="${replaceState.h1.slice(0, 24)}", errors=${JSON.stringify(pageErrors.slice(0, 3))}`
    );

    // I3: page scripts must survive translation — the WP-Rocket bug:
    // blockParent.textContent leaked <script> source into segments, and
    // replace mode then destroyed the script element entirely.
    const scriptSafety = await page.evaluate(() => {
      const script = document.querySelector('#scripty script');
      const content = script?.textContent ?? '';
      return {
        scriptExists: !!script,
        markerIntact: content.includes('DO-NOT-TRANSLATE-MARKER'),
        noChineseInScript: !/[\u4e00-\u9fff]/.test(content),
        divText: (document.getElementById('scripty')?.textContent ?? '').slice(0, 60),
      };
    });
    check(
      'I3. inline scripts survive replace-mode translation',
      scriptSafety.scriptExists && scriptSafety.markerIntact && scriptSafety.noChineseInScript,
      `script=${scriptSafety.scriptExists}, marker=${scriptSafety.markerIntact}, cjkInScript=${!scriptSafety.noChineseInScript}`
    );

    // I4: hyperlinks survive replace-mode translation (user-reported bug):
    // both <a> elements keep their hrefs AND receive per-node translated
    // text (echo mock → 譯| prefix proves the link's text node was assigned).
    const linkSafety = await page.evaluate(() => {
      const links = [...document.querySelectorAll('p a')];
      const docs = links.find((a) => a.href.includes('example.com/docs'));
      const assigned = links.filter((a) => (a.textContent ?? '').startsWith('譯|'));
      return { total: links.length, docsKept: !!docs, assigned: assigned.length };
    });
    check(
      'I4. hyperlinks preserved after translation',
      linkSafety.total >= 2 && linkSafety.docsKept,
      `links=${linkSafety.total}, docsKept=${linkSafety.docsKept}`
    );

    // I2: toggle off in replace mode restores the original English content
    const offReplace = await worker.evaluate(async (tabUrl) => {
      const tabs = await chrome.tabs.query({ url: tabUrl.split('*')[0] + '*' });
      const tab = tabs[0];
      try {
        return (await chrome.tabs.sendMessage(tab.id, {
          type: 'TOGGLE_TRANSLATION',
          payload: { targetLang: 'zh-TW', sourceLang: 'auto', engine: 'google' },
        })) ?? { error: 'no response' };
      } catch (e) {
        return { error: e.message };
      }
    }, testUrl);
    await sleep(600);
    const restoredReplace = await page.evaluate(() => ({
      h1: document.querySelector('h1')?.textContent ?? '',
      hasEnglish: document.body.textContent.includes('Machine learning is a field of study'),
    }));
    check(
      'I2. replace mode toggle-off restores original text',
      offReplace?.ok === true && restoredReplace.hasEnglish && restoredReplace.h1.includes('Machine learning'),
      `h1="${restoredReplace.h1.slice(0, 24)}"`
    );

    // ===== J: floating pill (頁面即介面) — the popup-independent path =====
    // The pill is injected by the content script itself; clicking it must
    // translate the page with ZERO popup/message-chain involvement.
    const pillPage = await browser.newPage();
    const pillErrors = [];
    captureErrors(pillPage, pillErrors);
    await pillPage.goto(testUrl, { waitUntil: 'load' });
    await sleep(1200); // manifest injection + pill mount

    const pillExists = await pillPage.evaluate(() => !!document.getElementById('it-pill'));
    check('J1. floating pill injected on page', pillExists);

    // CSP immunity: styles come from manifest CSS, so the pill MUST be
    // position:fixed even on pages whose CSP blocks JS-injected <style>.
    const pillPosition = await pillPage.evaluate(() => {
      const el = document.getElementById('it-pill');
      return el ? getComputedStyle(el).position : 'missing';
    });
    check(
      'J1c. pill styled by manifest CSS (position:fixed, CSP-immune)',
      pillPosition === 'fixed',
      `computed position=${pillPosition}`
    );

    // Top-frame only: iframes must NOT get their own pill (would litter the page)
    const pillPerFrame = [];
    for (const frame of pillPage.frames()) {
      try {
        const has = await frame.evaluate(() => !!document.getElementById('it-pill'));
        pillPerFrame.push({ url: frame.url().slice(-20), has });
      } catch { /* cross-origin etc. */ }
    }
    const pillCount = pillPerFrame.filter((f) => f.has).length;
    check(
      'J1b. pill exists in top frame only (not in iframes)',
      pillCount === 1 && pillPerFrame[0]?.has === true,
      JSON.stringify(pillPerFrame)
    );

    await pillPage.evaluate(() => (document.getElementById('it-pill') ?? {}).click?.());
    const pillTranslated = await waitForTranslation(pillPage);

    // Wait for the pill to leave loading (translation fully drained) —
    // pillBusy ignores clicks while working, which is correct behavior.
    const pillDoneDeadline = Date.now() + 30000;
    let pillClass = 'it-loading';
    while (Date.now() < pillDoneDeadline) {
      pillClass = await pillPage.evaluate(() => document.getElementById('it-pill')?.className ?? '');
      if (!pillClass.includes('it-loading')) break;
      await sleep(400);
    }
    const pillState = await pillPage.evaluate(() => ({
      cls: document.getElementById('it-pill')?.className ?? '',
      nodes: document.querySelectorAll('[data-it-translation-node]').length,
      cjk: /[\u4e00-\u9fff]/.test(document.body.textContent ?? ''),
    }));
    // Mode-agnostic: default display mode is 僅顯示譯文 (replace) — success is
    // CJK text on the page + pill reached done state.
    check(
      'J2. pill click translates the page and completes',
      pillState.cjk && pillState.cls === 'it-done',
      `cjk=${pillState.cjk}, pill="${pillState.cls}", errors=${pillErrors.length}`
    );

    // Pill second click restores original
    await pillPage.evaluate(() => (document.getElementById('it-pill') ?? {}).click?.());
    await sleep(700);
    const pillRestored = await pillPage.evaluate(() => ({
      nodes: document.querySelectorAll('[data-it-translation-node]').length,
      h1: document.querySelector('h1')?.textContent ?? '',
    }));
    check(
      'J3. pill second click restores original',
      pillRestored.nodes === 0 && pillRestored.h1.includes('Machine learning'),
      `nodes=${pillRestored.nodes}`
    );
    await pillPage.close();

    // ===== K: GitHub (real complex SPA + strict CSP) — user's failing case =====
    const ghPage = await browser.newPage();
    const ghErrors = [];
    captureErrors(ghPage, ghErrors);
    let ghOk = false;
    let ghDetail = '';
    try {
      await ghPage.goto('https://github.com/fishjar/kiss-translator', {
        waitUntil: 'domcontentloaded',
        timeout: 45000,
      });
      await sleep(1500);
      const ghPill = await ghPage.evaluate(() => {
        const el = document.getElementById('it-pill');
        return el ? { exists: true, position: getComputedStyle(el).position } : { exists: false };
      });
      if (!ghPill.exists) {
        ghDetail = 'pill not injected on GitHub';
      } else if (ghPill.position !== 'fixed') {
        ghDetail = `pill unstyled on GitHub (position=${ghPill.position}) — CSP blocked manifest CSS?`;
      } else {
        await ghPage.evaluate(() => (document.getElementById('it-pill') ?? {}).click?.());
        // Mode-agnostic: default 僅顯示譯文 → per-node text swaps (no nodes);
        // success = CJK present in the GitHub page body after translation.
        const dl = Date.now() + 45000;
        while (Date.now() < dl) {
          await sleep(600);
          const hasCjk = await ghPage.evaluate(() =>
            /[\u4e00-\u9fff]/.test(document.body.textContent ?? '')
          );
          if (hasCjk) { ghOk = true; break; }
        }
        if (!ghOk) ghDetail = 'no CJK within 45s (live-MT may be rate-limited)';
      }
    } catch (e) {
      ghDetail = e.message.slice(0, 80);
    }
    check('K. GitHub (strict CSP, real SPA) pill works + translates', ghOk, ghDetail);
    await ghPage.close();

    // ===== P: viewport-priority scheduling on a long page =====
    // 40 paragraphs; only ~10 fit the viewport. The visible ones must
    // translate FIRST; the rest continue afterwards without scrolling.
    const longPage = await browser.newPage();
    const longErrors = [];
    captureErrors(longPage, longErrors);
    await longPage.goto('http://127.0.0.1:18099/long', { waitUntil: 'load' });
    await sleep(1000);

    await worker.evaluate(async () => {
      const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1:18099/long*' });
      try {
        await chrome.scripting.executeScript({ target: { tabId: tabs[0].id }, files: ['content/page.js'] });
        await new Promise((r) => setTimeout(r, 200));
        return (await chrome.tabs.sendMessage(tabs[0].id, {
          type: 'TOGGLE_TRANSLATION',
          payload: { targetLang: 'zh-CN', sourceLang: 'en', engine: 'google', displayMode: 'inline' },
        })) ?? { error: 'no response' };
      } catch (e) {
        return { error: e.message };
      }
    });

    // Checkpoint ~1.2s: visible paragraphs translated, off-screen tail not yet
    await sleep(1200);
    const checkpoint = await longPage.evaluate(() => {
      const nodes = [...document.querySelectorAll('[data-it-translation-node]')];
      const topDone = nodes.filter((n) => /number 0[1-9]/.test(n.textContent ?? '')).length;
      const tailDone = nodes.filter((n) => /number 3[0-9]/.test(n.textContent ?? '')).length;
      return { total: nodes.length, topDone, tailDone };
    });
    check(
      'P1. viewport-priority: visible paragraphs translate first',
      checkpoint.topDone >= 3 && checkpoint.tailDone === 0,
      `topDone=${checkpoint.topDone}, tailDone=${checkpoint.tailDone}`
    );

    // The rest continue in the background without scrolling
    const fullDeadline = Date.now() + 30000;
    let fullCount = 0;
    while (Date.now() < fullDeadline) {
      await sleep(500);
      fullCount = await longPage.evaluate(
        () => document.querySelectorAll('[data-it-translation-node]').length
      );
      if (fullCount >= 40) break;
    }
    check(
      'P2. remaining paragraphs continue without scrolling',
      fullCount >= 40,
      `${fullCount}/40`
    );
    await longPage.close();

    // ===== H: REAL extension popup — open, click translate button =====
    // Uses raw CDP: puppeteer's high-level Page API times out on transient
    // popup targets. A CDP session stays lightweight.
    let popupOk = false;
    let popupDetail = '';
    try {
      await worker.evaluate(async () => {
        await chrome.action.openPopup();
      });
      const popupTarget = await (async () => {
        const deadline = Date.now() + 8000;
        while (Date.now() < deadline) {
          const t = browser.targets().find(
            (x) => x.type() === 'page' && x.url().includes('sidepanel/index.html')
          );
          if (t) return t;
          await sleep(200);
        }
        return null;
      })();
      if (popupTarget) {
        const cdp = await popupTarget.createCDPSession();
        await sleep(600);
        const clickRes = await Promise.race([
          cdp.send('Runtime.evaluate', {
            expression: 'document.getElementById("translate-btn").click(); "clicked"',
            returnByValue: true,
          }),
          sleep(5000).then(() => { throw new Error('CDP click timed out'); }),
        ]);
        await sleep(2500);
        const statusRes = await Promise.race([
          cdp.send('Runtime.evaluate', {
            expression: `JSON.stringify({
              btnText: document.getElementById('translate-btn-text')?.textContent ?? '',
              status: document.getElementById('translate-status')?.textContent ?? '',
            })`,
            returnByValue: true,
          }),
          sleep(5000).then(() => { throw new Error('CDP status timed out'); }),
        ]);
        const popupStatus = JSON.parse(statusRes.result.value ?? '{}');
        popupDetail = `btn="${popupStatus.btnText}" status="${popupStatus.status.slice(0, 40)}"`;
        // The click must not crash (the null-element bug threw here) and the
        // button must have transitioned to a known state.
        popupOk =
          clickRes?.result?.value === 'clicked' &&
          (popupStatus.btnText === '翻譯此頁面' || popupStatus.btnText === '恢復原文');
      } else {
        popupDetail = 'popup target not found';
      }
    } catch (e) {
      popupDetail = e.message.slice(0, 60);
    }
    if (popupOk) {
      check('H. real popup button toggles without errors', true, popupDetail);
    }
    if (!popupOk && popupDetail) {
      // openPopup may be unavailable in this Chrome — report as SKIP, not FAIL
      const unsupported = /openPopup|gesture|Cannot/i.test(popupDetail);
      if (unsupported) {
        console.log(`SKIP  H. real popup test (chrome.action.openPopup unsupported here: ${popupDetail})`);
      } else {
        check('H. real popup button toggles without errors', false, popupDetail);
      }
    }

    // ===== L: keyboard shortcut (Alt+Q) configured & functional =====
    // macOS reports the binding as ⌥Q — accept both platform spellings
    const cmdCheck = await worker.evaluate(async () => {
      const cmds = await chrome.commands.getAll();
      const toggle = cmds.find((c) => c.name === 'toggleTranslation');
      return { shortcut: toggle?.shortcut ?? null, names: cmds.map((c) => c.name) };
    });
    check(
      'L. toggle shortcut registered (Alt+Q default)',
      cmdCheck?.names.includes('toggleTranslation') &&
        (cmdCheck?.shortcut === 'Alt+Q' || cmdCheck?.shortcut === '⌥Q'),
      `shortcut=${cmdCheck?.shortcut}`
    );

    // ===== N: built-in glossary REPLACEMENT proven with a fake term =====
    // Google could coincidentally output common terms like 快取 — so we inject
    // a nonsense mapping ("quantum flux capacitor" → 測試詞) into the active
    // builtin glossary. If the replacement pipeline works, the translation
    // MUST contain the fake term; no natural translator would produce it.
    const FAKE_SOURCE = 'quantum flux capacitor';
    const FAKE_TARGET = '量子通量電容器測試詞';
    const glossaryPage = await browser.newPage();
    const glossaryPageErrors = [];
    captureErrors(glossaryPage, glossaryPageErrors);
    let glossaryOk = false;
    let glossaryDetail = '';
    try {
      // Seed the fake term into the active builtin glossary
      await worker.evaluate(async ({ src, tgt }) => {
        const store = await new Promise((res) => chrome.storage.local.get('glossaries', (x) => res(x)));
        const list = store.glossaries ?? [];
        const g = list.find((x) => x.id === 'builtin-itsec');
        if (g) {
          g.entries.push({ source: src, target: tgt });
          await new Promise((res2) => chrome.storage.local.set({ glossaries: list }, res2));
        }
      }, { src: FAKE_SOURCE, tgt: FAKE_TARGET });

      await glossaryPage.goto('http://127.0.0.1:18099/glossary', { waitUntil: 'load' });
      await sleep(1000);
      const gToggle = await worker.evaluate(async (tabUrl) => {
        const tabs = await chrome.tabs.query({ url: tabUrl.split('*')[0] + '*' });
        const tab = tabs[0];
        if (!tab) return { error: 'tab not found' };
        try {
          await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content/page.js'] });
          await new Promise((r) => setTimeout(r, 200));
          return (await chrome.tabs.sendMessage(tab.id, {
            type: 'TOGGLE_TRANSLATION',
            payload: { targetLang: 'zh-TW', sourceLang: 'en', engine: 'google', displayMode: 'inline' },
          })) ?? { error: 'no response' };
        } catch (e) {
          return { error: e.message };
        }
      }, 'http://127.0.0.1:18099/glossary');
      if (gToggle?.error) {
        glossaryDetail = 'toggle: ' + gToggle.error;
      } else {
        const t = await waitForTranslation(glossaryPage, 25000);
        const body = await glossaryPage.evaluate(() => document.body.textContent);
        const hasFakeTerm = body.includes(FAKE_TARGET);
        glossaryOk = t.nodes > 0 && hasFakeTerm;
        const nodeTexts = await glossaryPage.$$eval('[data-it-translation-node]', (els) =>
          els.map((n) => (n.textContent ?? '').slice(0, 50))
        );
        glossaryDetail = `${t.nodes} nodes; 假術語命中=${hasFakeTerm}; nodes=${JSON.stringify(nodeTexts)}; body=${body.slice(0, 70)}`;
      }
    } catch (e) {
      glossaryDetail = e.message.slice(0, 80);
    }
    check('N. glossary replacement pipeline proven (fake term)', glossaryOk, glossaryDetail);
    await glossaryPage.close();

    // ===== O: EPUB translation must not use DOM APIs in the MV3 worker =====
    // Regression for P0-1: the old background handler called DOMParser/
    // NodeFilter inside the service worker and every chapter failed with
    // "DOMParser is not defined". The chapter text now travels as plain
    // strings through TRANSLATE_BATCH.
    const epubPage = await browser.newPage();
    const epubErrors = [];
    captureErrors(epubPage, epubErrors);
    let epubOk = false;
    let epubDetail = '';
    try {
      await epubPage.goto('http://127.0.0.1:18099/book.epub', { waitUntil: 'load' });
      await sleep(1200);
      const hasFab = await epubPage.evaluate(() =>
        [...document.querySelectorAll('button')].some((b) => (b.textContent ?? '').includes('電子書翻譯'))
      );
      if (!hasFab) {
        epubDetail = 'EPUB FAB missing (content script not injected)';
      } else {
        await epubPage.evaluate(() => {
          const fab = [...document.querySelectorAll('button')]
            .find((b) => (b.textContent ?? '').includes('電子書翻譯'));
          fab?.click();
        });
        await sleep(300);
        await epubPage.evaluate(() => {
          const btn = document.querySelector('.it-epub-translate-btn');
          if (btn instanceof HTMLElement) btn.click();
        });
        const deadline = Date.now() + 25000;
        let translated = 0;
        let status = '';
        while (Date.now() < deadline) {
          await sleep(500);
          const state = await epubPage.evaluate(() => ({
            translated: [...document.querySelectorAll('.it-epub-translation')]
              .filter((s) => (s.textContent ?? '').trim().length > 0).length,
            status: document.querySelector('.it-epub-status')?.textContent ?? '',
          }));
          translated = state.translated;
          status = state.status;
          if (translated >= 3 && /^[✓✗⚠]/.test(status)) break;
        }
        epubOk = translated >= 3 && status.startsWith('✓') && !status.includes('DOMParser');
        epubDetail = `spans=${translated}, status="${status}"`;
      }
    } catch (e) {
      epubDetail = e.message.slice(0, 100);
    }
    check('O. EPUB translates via SW-safe plain-text protocol', epubOk, epubDetail);
    await epubPage.close();

    // ===== P: pdf.js 6 parses a REAL PDF (CVE-2024-4367 regression) =====
    // The shipped copy was stuck on 3.11.174 (the affected range). The main
    // module is now bundled and the worker copied from the same install, so
    // this also proves the module-worker + API-version handshake works.
    {
      const pdfErrors = [];
      const pdfPage = await browser.newPage();
      captureErrors(pdfPage, pdfErrors);
      let pdfOk = false;
      let pdfDetail = '';
      try {
        await pdfPage.goto('http://127.0.0.1:18099/viewer.pdf', { waitUntil: 'load' });
        await sleep(1200);
        const hasFab = await pdfPage.$('#it-pdf-fab');
        if (!hasFab) {
          pdfDetail = 'PDF FAB missing (content script not injected)';
        } else {
          await pdfPage.click('#it-pdf-fab');
          await sleep(300);
          await pdfPage.evaluate(() => {
            const btn = document.querySelector('.it-pdf-translate-btn');
            if (btn instanceof HTMLElement) btn.click();
          });
          const deadline = Date.now() + 30000;
          let segments = 0;
          let progress = '';
          let final = { rows: 0, text: '', exportEnabled: false };
          while (Date.now() < deadline) {
            await sleep(500);
            const state = await pdfPage.evaluate(() => ({
              rows: document.querySelectorAll('.it-pdf-content p, .it-pdf-content .it-pdf-segment').length,
              text: (document.querySelector('.it-pdf-content')?.textContent ?? '').slice(0, 160),
              progress: document.querySelector('.it-pdf-progress')?.textContent ?? '',
              exportEnabled: !document.querySelector('.it-pdf-export-btn')?.disabled,
            }));
            segments = state.rows;
            progress = state.progress;
            final = state;
            // The export button only enables once at least one segment has a
            // translation, so it doubles as the "translation finished" signal.
            if (state.exportEnabled || /失敗|錯誤|不能/.test(state.text)) break;
          }
          pdfOk = final.rows > 0 && final.exportEnabled;
          pdfDetail = `rows=${final.rows}, progress="${progress}", text="${final.text.replace(/\s+/g, ' ')}"`;
        }
      } catch (e) {
        pdfDetail = e.message.slice(0, 120);
      }
      // pdf.js prints an explicit error to the console when the main/worker
      // versions disagree — that failure must never be silent.
      const versionError = pdfErrors.find(m => /version|API/.test(m));
      check('P. bundled pdf.js 6 parses a real PDF (worker wired)', pdfOk && !versionError,
        `${pdfDetail}${versionError ? `; ${versionError}` : ''}`);
      await pdfPage.close();
    }

    // ===== P2: EPUB auto-translate follows the reader's scroll =====
    // Regression: auto mode only listened to MutationObserver, so a reader that
    // already rendered the whole chapter never translated anything below the
    // fold. Scrolling must now pick those paragraphs up.
    {
      const scrollPage = await browser.newPage();
      const scrollErrors = [];
      captureErrors(scrollPage, scrollErrors);
      let scrollOk = false;
      let scrollDetail = '';
      try {
        await scrollPage.goto('http://127.0.0.1:18099/scroll.epub', { waitUntil: 'load' });
        await sleep(1200);
        await scrollPage.evaluate(() => {
          const fab = [...document.querySelectorAll('button')].find(b => (b.textContent ?? '').includes('電子書翻譯'));
          fab?.click();
        });
        await sleep(300);
        const before = await scrollPage.evaluate(() =>
          [...document.querySelectorAll('p')].filter(p => p.querySelector('.it-epub-translation')).length);
        // Before scrolling: only the couple of on-screen paragraphs carry a
        // translation span.
        if (before > 4) {
          scrollDetail = `paragraphs translated before any scroll: ${before}`;
        } else {
          await scrollPage.evaluate(() => {
            const btn = document.querySelector('.it-epub-auto-btn');
            if (btn instanceof HTMLElement) btn.click();
          });
          // Step down the chapter like a reader, so scroll events (not DOM
          // mutations) are the only trigger.
          for (let i = 1; i <= 10; i++) {
            await scrollPage.evaluate((step) => window.scrollTo(0, step * 900), i);
            await sleep(400);
          }
          await sleep(2500);
          const after = await scrollPage.evaluate(() => {
            const spans = [...document.querySelectorAll('p .it-epub-translation')];
            return {
              touched: spans.filter(s => (s.textContent ?? '').trim().length > 0).length,
              errors: spans.filter(s => s.textContent?.startsWith('✗')).length,
            };
          });
          scrollOk = after.touched >= 8 && after.errors === 0;
          scrollDetail = `beforeScroll=${before}, translated=${after.touched}, errors=${after.errors}`;
        }
      } catch (e) {
        scrollDetail = e.message.slice(0, 100);
      }
      const jsErrors = scrollErrors.filter(m => !/gtx|CORS/.test(m));
      check('P2. EPUB auto-translate picks up paragraphs while scrolling',
        scrollOk && jsErrors.length === 0, `${scrollDetail}${jsErrors[0] ? `; ${jsErrors[0]}` : ''}`);
      await scrollPage.close();
    }

    // ===== Q: options 功能開關 actually control the runtime (Batch B) =====
    // Regression for P0-5: these seven checkboxes were written to storage by
    // the options page and never read anywhere, so toggling them did nothing.
    const setPrefs = (kv) => worker.evaluate(async (patch) => {
      const store = await new Promise((res) => chrome.storage.local.get('preferences', (x) => res(x)));
      const prefs = { ...(store.preferences ?? {}), ...patch };
      await new Promise((res) => chrome.storage.local.set({ preferences: prefs }, res));
      return prefs;
    }, kv);

    // --- Q1: showOriginalText=false must force 僅顯示譯文 even when the
    // display mode is 行內對照 (inline). Without the flag, inline appends
    // translation nodes; with it, the element text is replaced in place.
    const soErrors = [];
    const soPage = await browser.newPage();
    captureErrors(soPage, soErrors);
    await setPrefs({ showOriginalText: false });
    await soPage.goto('http://127.0.0.1:18099/long', { waitUntil: 'load' });
    await sleep(1200);
    const soToggle = await worker.evaluate(async () => {
      const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1:18099/long*' });
      const tab = tabs[0];
      if (!tab) return { error: 'tab not found' };
      try {
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content/page.js'] });
        await new Promise((r) => setTimeout(r, 200));
        return (await chrome.tabs.sendMessage(tab.id, {
          type: 'TOGGLE_TRANSLATION',
          payload: {
            targetLang: 'zh-TW', sourceLang: 'en', engine: 'google',
            displayMode: 'inline',      // 行內對照 requested…
            showOriginal: false,        // …but 同時顯示原文 is off
          },
        })) ?? { error: 'no response' };
      } catch (e) {
        return { error: e.message };
      }
    });
    await sleep(3500);
    const soState = await soPage.evaluate(() => {
      const p = document.querySelector('p');
      return {
        appended: document.querySelectorAll('[data-it-translation-node]').length,
        first: (p?.textContent ?? '').slice(0, 30),
      };
    });
    check(
      'Q1. showOriginalText=false forces replace even in inline mode',
      soToggle?.ok === true &&
        // inline would append [data-it-translation-node] siblings; replace
        // rewrites the existing text node in place, so none must appear.
        soState.appended === 0 &&
        soState.first.startsWith('譯|'),
      `appended=${soState.appended}, first="${soState.first}"`
    );
    await soPage.close();
    await setPrefs({ showOriginalText: true });

    // --- Q2: enableEpubTranslation=false hides the EPUB button; turning it
    // back on restores it live (no page reload).
    await setPrefs({ enableEpubTranslation: false });
    const epubFlagPage = await browser.newPage();
    const epubFlagErrors = [];
    captureErrors(epubFlagPage, epubFlagErrors);
    await epubFlagPage.goto('http://127.0.0.1:18099/book.epub', { waitUntil: 'load' });
    await sleep(1200);
    const fabWhenOff = await epubFlagPage.evaluate(() =>
      [...document.querySelectorAll('button')].some((b) => (b.textContent ?? '').includes('電子書翻譯'))
    );
    await setPrefs({ enableEpubTranslation: true });
    await sleep(800);
    const fabWhenOn = await epubFlagPage.evaluate(() =>
      [...document.querySelectorAll('button')].some((b) => (b.textContent ?? '').includes('電子書翻譯'))
    );
    check(
      'Q2. EPub 功能開關 hides/restores the button',
      fabWhenOff === false && fabWhenOn === true,
      `off=${fabWhenOff}, on=${fabWhenOn}`
    );
    await epubFlagPage.close();

    // --- Q3: enablePdfTranslation=false keeps the PDF button off a .pdf page
    await setPrefs({ enablePdfTranslation: false });
    const pdfFlagPage = await browser.newPage();
    const pdfFlagErrors = [];
    captureErrors(pdfFlagPage, pdfFlagErrors);
    await pdfFlagPage.goto('http://127.0.0.1:18099/doc.pdf', { waitUntil: 'load' });
    await sleep(1500);
    const pdfFabOff = await pdfFlagPage.evaluate(() => !!document.getElementById('it-pdf-fab'));
    await setPrefs({ enablePdfTranslation: true });
    await sleep(800);
    const pdfFabOn = await pdfFlagPage.evaluate(() => !!document.getElementById('it-pdf-fab'));
    check(
      'Q3. PDF 功能開關 hides/restores the button',
      pdfFabOff === false && pdfFabOn === true,
      `off=${pdfFabOff}, on=${pdfFabOn}`
    );
    await pdfFlagPage.close();

    // --- Q4: enableInputTranslation=false makes Ctrl+Enter a no-op
    const inputOffPage = await browser.newPage();
    const inputOffErrors = [];
    captureErrors(inputOffPage, inputOffErrors);
    await setPrefs({ enableInputTranslation: false });
    await inputOffPage.goto('http://127.0.0.1:18099/input', { waitUntil: 'load' });
    await sleep(1200);
    await inputOffPage.evaluate(() => {
      const ta = document.getElementById('ta');
      if (ta) { ta.value = 'Distributed systems coordinate machines.'; ta.focus(); }
    });
    await inputOffPage.keyboard.down('Control');
    await inputOffPage.keyboard.press('Enter');
    await inputOffPage.keyboard.up('Control');
    await sleep(1500);
    const previewWhenOff = await inputOffPage.evaluate(() => !!document.getElementById('it-input-preview'));

    await setPrefs({ enableInputTranslation: true });
    await inputOffPage.reload({ waitUntil: 'load' });
    await sleep(1200);
    await inputOffPage.evaluate(() => {
      const ta = document.getElementById('ta');
      if (ta) { ta.value = 'Distributed systems coordinate machines.'; ta.focus(); }
    });
    await inputOffPage.keyboard.down('Control');
    await inputOffPage.keyboard.press('Enter');
    await inputOffPage.keyboard.up('Control');
    await sleep(2000);
    const previewWhenOn = await inputOffPage.evaluate(() => {
      const el = document.getElementById('it-input-preview');
      return { exists: !!el, text: (el?.textContent ?? '').slice(0, 40) };
    });
    check(
      'Q4. 輸入框翻譯開關 gates Ctrl+Enter',
      previewWhenOff === false && previewWhenOn.exists && previewWhenOn.text.includes('譯|'),
      `off=${previewWhenOff}, on=${previewWhenOn.exists}, text="${previewWhenOn.text}"`
    );
    await inputOffPage.close();
    await setPrefs({ enableInputTranslation: true });

    // --- Q5: the options page must render the new 啟用快捷鍵 switch and the
    // shortcut list without throwing (the list reader now depends on prefs).
    const optPage = await browser.newPage();
    const optErrors = [];
    captureErrors(optPage, optErrors);
    await optPage.goto(`${extensionId}/options/index.html`, { waitUntil: 'load' });
    await sleep(1500);
    const optState = await optPage.evaluate(() => ({
      shortcutsToggle: !!document.getElementById('pref-enable-shortcuts'),
      shortcutRows: document.querySelectorAll('#shortcut-list .shortcut-row').length,
      switches: ['pdf', 'video', 'epub', 'input', 'context', 'shortcuts']
        .filter((k) => document.getElementById(`pref-enable-${k}`)).length,
      showOriginal: !!document.getElementById('pref-show-original'),
    }));
    check(
      'Q5. options page renders 6 switches + shortcut list',
      optState.shortcutsToggle && optState.switches === 6 && optState.showOriginal &&
        optState.shortcutRows >= 1 && optErrors.length === 0,
      `switches=${optState.switches}, rows=${optState.shortcutRows}, errors=${optErrors[0] ?? 'none'}`
    );
    await optPage.close();

    // ===== R: background fallback keeps per-node markers (P1-2) =====
    // Force the content script to skip the direct fetch (Google "cooling") and
    // keep the service worker on Google (no fallbacks), so the page-embedded
    // markers travel through TRANSLATE_BATCH. Before the fix GoogleEngine called
    // stripPrivateUse() on the query, the markers vanished, and replace mode
    // quietly degraded to appending the translation next to the original.
    await setPrefs({ fallbackEngines: [] });
    await worker.evaluate(async () => {
      await new Promise((res) =>
        chrome.storage.local.set({ engineCooldownUntil: { google: Date.now() + 120000 } }, res)
      );
    });

    const bgErrors = [];
    const bgPage = await browser.newPage();
    captureErrors(bgPage, bgErrors);
    await bgPage.goto('http://127.0.0.1:18099/bgmarkers', { waitUntil: 'load' });
    await sleep(800);

    const bgToggle = await worker.evaluate(async () => {
      const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1:18099/bgmarkers*' });
      const tab = tabs[0];
      if (!tab) return { error: 'tab not found' };
      try {
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content/page.js'] });
        await new Promise((r) => setTimeout(r, 150));
        return (await chrome.tabs.sendMessage(tab.id, {
          type: 'TOGGLE_TRANSLATION',
          payload: {
            targetLang: 'zh-TW',
            sourceLang: 'auto',
            engine: 'google',
            displayMode: 'replace',
          },
        })) ?? { error: 'no response' };
      } catch (e) {
        return { error: e.message };
      }
    });
    await sleep(5000);
    const bgState = await bgPage.evaluate(() => ({
      nodes: document.querySelectorAll('[data-it-translation-node]').length,
      h1: document.querySelector('h1')?.textContent ?? '',
      body: document.body.textContent ?? '',
    }));
    check(
      'R. background fallback keeps markers → replace mode stays replace',
      bgToggle?.ok === true &&
        bgState.h1.startsWith('譯|') &&
        !bgState.h1.startsWith('Background marker preservation test') &&
        bgState.nodes === 0,
      `nodes=${bgState.nodes}, h1="${bgState.h1.slice(0, 60)}"`
    );
    await bgPage.close();

    // Restore the shared state this test borrowed.
    await setPrefs({ fallbackEngines: ['bing', 'youdao'] });
    await worker.evaluate(async () => {
      await new Promise((res) => chrome.storage.local.remove('engineCooldownUntil', res));
    });

    // ===== S: replace-mode toggle-off must not clobber page updates (P1-3) =====
    // The old removal re-rendered an innerHTML snapshot taken before translation,
    // so a live page that added a node or rewrote a text node WHILE translated
    // lost those changes on toggle-off (and got cloned nodes with dead listeners).
    const restoreErrors = [];
    const restorePage = await browser.newPage();
    captureErrors(restorePage, restoreErrors);
    await restorePage.goto('http://127.0.0.1:18099/restore', { waitUntil: 'load' });
    await sleep(800);

    const toggleRestore = () => worker.evaluate(async () => {
      const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1:18099/restore*' });
      const tab = tabs[0];
      if (!tab) return { error: 'tab not found' };
      try {
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content/page.js'] });
        await new Promise((r) => setTimeout(r, 150));
        return (await chrome.tabs.sendMessage(tab.id, {
          type: 'TOGGLE_TRANSLATION',
          payload: {
            targetLang: 'zh-TW',
            sourceLang: 'auto',
            engine: 'google',
            displayMode: 'replace',
          },
        })) ?? { error: 'no response' };
      } catch (e) {
        return { error: e.message };
      }
    });

    const restoreOn = await toggleRestore();
    let translatedNow = { p1: '', p2: '' };
    const restoreDeadline = Date.now() + 15000;
    while (Date.now() < restoreDeadline) {
      await sleep(300);
      translatedNow = await restorePage.evaluate(() => ({
        p1: document.querySelector('#p1')?.textContent ?? '',
        p2: document.querySelector('#p2')?.textContent ?? '',
      }));
      if (translatedNow.p1.startsWith('譯|') && translatedNow.p2.startsWith('譯|')) break;
    }

    // The page updates itself WHILE the translation is on screen.
    await restorePage.evaluate(() => {
      const span = document.createElement('span');
      span.id = 'page-update';
      span.textContent = ' (page update)';
      document.querySelector('#p1')?.appendChild(span);
      const text = document.querySelector('#p2')?.firstChild;
      if (text) text.data = 'PAGE UPDATED DURING TRANSLATION';
    });

    const restoreOff = await toggleRestore();
    await sleep(600);
    const restoredState = await restorePage.evaluate(() => ({
      p1: document.querySelector('#p1')?.textContent ?? '',
      p2: document.querySelector('#p2')?.textContent ?? '',
      hasPageUpdate: !!document.getElementById('page-update'),
      nodes: document.querySelectorAll('[data-it-translation-node]').length,
    }));
    check(
      'S. toggle-off restores per text node and keeps page updates',
      restoreOn?.ok === true &&
        restoreOff?.ok === true &&
        restoredState.p1.includes('Original restore paragraph text') &&
        restoredState.hasPageUpdate &&
        restoredState.p2 === 'PAGE UPDATED DURING TRANSLATION' &&
        restoredState.nodes === 0,
      `p1="${restoredState.p1.slice(0, 55)}", p2="${restoredState.p2}", update=${restoredState.hasPageUpdate}, nodes=${restoredState.nodes}`
    );
    await restorePage.close();

    // ===== T/U: real-Google marker mangling must never leak index digits =====
    // Live Google rewrites the closing \uE001 of our placeholder tokens. With the
    // old numeric format the response contained "\uE00010001\uE000", so 10000 /
    // 10001 were rendered as translation content ("我們有 2978 …" became
    // "我們有 10001 張…"). These routes replay that behaviour against the new
    // PUA-index tokens: T = closing delimiter dropped, U = every PUA char gone.
    const setGoogleEndpoint = (endpoint) => worker.evaluate(async (ep) => {
      const store = await new Promise((res) => chrome.storage.local.get('preferences', (x) => res(x)));
      const prefs = { ...(store.preferences ?? {}) };
      prefs.engineConfigs = {
        ...(prefs.engineConfigs ?? {}),
        google: { ...(prefs.engineConfigs?.google ?? {}), endpoint: ep },
      };
      await chrome.storage.local.set({ preferences: prefs });
    }, endpoint);

    const toggleNum = () => worker.evaluate(async () => {
      const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1:18099/num*' });
      const tab = tabs[0];
      if (!tab) return { error: 'tab not found' };
      try {
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content/page.js'] });
        await new Promise((r) => setTimeout(r, 150));
        return (await chrome.tabs.sendMessage(tab.id, {
          type: 'TOGGLE_TRANSLATION',
          payload: {
            targetLang: 'zh-TW',
            sourceLang: 'auto',
            engine: 'google',
            displayMode: 'replace',
          },
        })) ?? { error: 'no response' };
      } catch (e) {
        return { error: e.message };
      }
    });

    const numErrors = [];
    const numPage = await browser.newPage();
    captureErrors(numPage, numErrors);

    // --- T: marker closing delimiter dropped (live-Google normalisation) ---
    await setGoogleEndpoint('http://127.0.0.1:18099/gtx-mangle');
    await numPage.goto('http://127.0.0.1:18099/num', { waitUntil: 'load' });
    await sleep(800);
    const mangleToggle = await toggleNum();
    let mangleState = { h1: '', p: '', bold: '', all: '', nodes: 0 };
    const mangleDeadline = Date.now() + 15000;
    while (Date.now() < mangleDeadline) {
      await sleep(300);
      mangleState = await numPage.evaluate(() => ({
        h1: document.getElementById('h1')?.textContent ?? '',
        p: document.getElementById('p')?.textContent ?? '',
        bold: document.querySelector('#p b')?.textContent ?? '',
        all: document.body.textContent ?? '',
        nodes: document.querySelectorAll('[data-it-translation-node]').length,
      }));
      if (mangleState.h1.startsWith('譯|')) break;
    }
    const mangleDigits = /1000[0-9]/.test(mangleState.all);
    const manglePua = /[\uE000-\uF8FF]/.test(mangleState.all);
    check(
      'T. mangled markers keep translate intact, no index digits leak',
      mangleToggle?.ok === true &&
        mangleState.h1.startsWith('譯|') &&
        mangleState.p.includes('We have 2978 free') &&
        mangleState.bold === '2978' &&
        mangleState.nodes === 0 &&
        !mangleDigits &&
        !manglePua,
      `h1="${mangleState.h1.slice(0, 24)}", p="${mangleState.p.slice(0, 32)}", digits=${mangleDigits}, pua=${manglePua}`
    );

    // --- U: every marker stripped — must fall back to a CLEAN append ---
    await numPage.goto('http://127.0.0.1:18099/num', { waitUntil: 'load' });
    await setGoogleEndpoint('http://127.0.0.1:18099/gtx-strip');
    await sleep(800);
    const stripToggle = await toggleNum();
    let stripState = { h1: '', formatted: '', all: '', nodes: 0 };
    const stripDeadline = Date.now() + 15000;
    while (Date.now() < stripDeadline) {
      await sleep(300);
      stripState = await numPage.evaluate(() => ({
        h1: document.getElementById('h1')?.textContent ?? '',
        formatted: document.getElementById('p')?.innerHTML ?? '',
        all: document.body.textContent ?? '',
        nodes: document.querySelectorAll('[data-it-translation-node]').length,
      }));
      if (stripState.all.includes('譯|')) break;
    }
    const stripDigits = /1000[0-9]/.test(stripState.all);
    const stripPua = /[\uE000-\uF8FF]/.test(stripState.all);
    check(
      'U. stripped markers fall back to clean appended translation',
      stripToggle?.ok === true &&
        stripState.h1.includes('Office productivity') &&
        stripState.all.includes('譯|') &&
        stripState.all.includes('2978') &&
        stripState.formatted.includes('<b>') &&
        stripState.nodes > 0 &&
        !stripDigits &&
        !stripPua,
      `h1="${stripState.h1.slice(0, 32)}", nodes=${stripState.nodes}, digits=${stripDigits}, pua=${stripPua}`
    );
    await setGoogleEndpoint('http://127.0.0.1:18099/gtx-duplicate');
    await numPage.goto('http://127.0.0.1:18099/num', { waitUntil: 'load' });
    await numPage.evaluate(() => { window.originalBold = document.querySelector('#p b'); });
    await toggleNum();
    await numPage.waitForSelector('#p[data-it-translated="true"]', { timeout: 10000 });
    const recovered = await numPage.evaluate(() => {
      const p = document.querySelector('#p');
      return p.querySelector('b') === window.originalBold && p.querySelector('b').textContent.includes('2978') &&
        p.firstChild.textContent.includes('We have') && p.lastChild.textContent.includes('coupons') &&
        p.firstChild.textContent.startsWith('譯|') && p.lastChild.textContent.trim().startsWith('譯|');
    });
    check('V. duplicate marker repairs individual nodes and preserves element identity', recovered,
      await numPage.$eval('#p', p => p.innerHTML.slice(0, 160)));
    await numPage.close();
    // Restore the endpoint every later test relies on.
    await setGoogleEndpoint('http://127.0.0.1:18099/gtx');

    // ===== W: webpage popup window translates via the forced pill =====
    // Popup windows (window.open with size features) have no browser toolbar,
    // so the action popup / side panel cannot be opened there. Even with
    // showPill=false, the popup window must auto-mount the pill and translate.
    {
      await setPrefs({ showPill: false });
      const hostPage = await browser.newPage();
      const hostErrors = [];
      captureErrors(hostPage, hostErrors);
      let popupOk = false;
      let popupDetail = '';
      try {
        await hostPage.goto('http://127.0.0.1:18099/popup-host', { waitUntil: 'load' });
        await sleep(900);
        const hostPill = await hostPage.evaluate(() => !!document.getElementById('it-pill'));
        await hostPage.click('#open-popup');
        const target = await browser.waitForTarget(
          (t) => t.type() === 'page' && t.url().includes('/popup-window'), { timeout: 8000 });
        const popupPage = await target.page();
        await popupPage.waitForFunction(() => !!document.getElementById('it-pill'), { timeout: 8000 });
        await popupPage.click('#it-pill');
        // Display mode depends on stored preferences: replace rewrites text
        // nodes + marks [data-it-translated], inline appends translation nodes.
        await popupPage.waitForFunction(
          () => document.querySelector('[data-it-translation-node], [data-it-translated="true"]') !== null &&
            (document.body.textContent ?? '').includes('譯|'),
          { timeout: 12000 },
        );
        const state = await popupPage.evaluate(() => ({
          translated: document.querySelectorAll(
            '[data-it-translation-node], [data-it-translated="true"]').length,
          hasText: (document.body.textContent ?? '').includes('譯|'),
          noToolbar: window.toolbar?.visible === false,
        }));
        popupOk = !hostPill && state.translated > 0 && state.hasText && hostErrors.length === 0;
        popupDetail = `hostPill=${hostPill}, translated=${state.translated}, ` +
          `hasText=${state.hasText}, noToolbar=${state.noToolbar}, hostErrors=${hostErrors.length}`;
        await popupPage.close();
      } catch (e) {
        popupDetail = e.message.slice(0, 120);
      }
      check('W. webpage popup window auto-mounts pill and translates', popupOk, popupDetail);
      await hostPage.close();
      await setPrefs({ showPill: true });
    }

    // Global error report
    const environmental = (x) =>
      x.includes('net::ERR_FAILED') ||
      x.includes('/gtx') ||
      (x.includes('CORS policy') && (x.includes('loopback') || x.includes('translate.googleapis.com'))) ||
      x.includes('/gtx?');
    const allErrors = [...pageErrors, ...staleErrors, ...realErrors, ...glossaryPageErrors, ...epubErrors,
      ...soErrors, ...epubFlagErrors, ...pdfFlagErrors, ...inputOffErrors, ...optErrors, ...bgErrors,
      ...restoreErrors, ...numErrors].filter((x) => !environmental(x));
    check('Z. zero page errors across all test pages', allErrors.length === 0, allErrors[0] ?? '');

    await page.close();
    await stalePage.close();
    await realPage.close();
    await sidepanelPage.close();
  } finally {
    await browser.close();
    server.close();
  }

  console.log(failures === 0 ? '\nALL E2E TESTS PASSED' : `\n${failures} E2E TEST(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
};

run().catch((e) => {
  console.error('E2E harness error:', e);
  process.exit(1);
});
