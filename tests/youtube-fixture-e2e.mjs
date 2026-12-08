/**
 * YouTube pipeline e2e on a REAL youtube.com origin (request-intercepted) with
 * a faithful DOM fixture. Why not the live player: under automation YouTube
 * strips caption rendering (navigator.webdriver → no caption segments, no
 * timedtext fetches), which made every live-site run untestable. Everything
 * WE own — platform detection, CC enabling, scoped caption capture, segment
 * merging, batch translation, KTV fill, native-caption hiding, toggle — runs
 * against this fixture deterministically.
 *
 *   F1  IT_VIDEO_TOGGLE starts a session on a youtube.com page
 *   F2  CC enabling (our .ytp-subtitles-button click) → segments render →
 *       original text appears in the overlay (fake clock drives playback)
 *   F3  batch translation fills the translated line (mocked gtx → "Ķ|…")
 *   F4  KTV forced on: .it-karaoke class + fill clip-path animates
 *   F5  native captions hidden (it-hide-native-captions style injected)
 *   F6  second toggle stops the session and removes the overlay
 *   Z   zero content-script page errors
 */
import puppeteer from 'puppeteer';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distPath = path.resolve(__dirname, '..', 'dist');
const FIXTURE_URL = 'https://www.youtube.com/it-fixture?hl=en';

// 15 cues, 2s each, starting at t=3 — same shape YouTube renders.
const CUE_COUNT = 15;
const FIXTURE_HTML = `<!DOCTYPE html>
<html><head><title>IT Fixture Player</title></head>
<body>
<div class="html5-video-player ytp-hide-controls" id="movie_player">
  <video class="html5-main-video video-stream"></video>
  <div class="ytp-caption-window-container"><div class="ytp-caption-window-bottom" id="cap"></div></div>
  <button class="ytp-subtitles-button" aria-pressed="false" title="CC"></button>
</div>
<script>
(function () {
  var captionsOn = false;
  var clock = 0; // page-world render clock (the extension gets its own stub)
  var btn = document.querySelector('.ytp-subtitles-button');
  btn.addEventListener('click', function () {
    captionsOn = !captionsOn;
    btn.setAttribute('aria-pressed', captionsOn ? 'true' : 'false');
  });
  var CUES = [];
  for (var i = 0; i < ${CUE_COUNT}; i++) {
    CUES.push({ start: 3 + i * 2, end: 3 + i * 2 + 2, text: 'Lyric line ' + (i + 1) + '.' });
  }
  function render() {
    var cap = document.getElementById('cap');
    if (!captionsOn) { cap.textContent = ''; return; }
    var active = CUES.find(function (c) { return clock >= c.start && clock < c.end; });
    cap.textContent = '';
    if (active) {
      var seg = document.createElement('span');
      seg.className = 'ytp-caption-segment';
      seg.textContent = active.text;
      cap.appendChild(seg);
    }
  }
  setInterval(function () { clock += 0.25; render(); }, 250);
})();
</script>
</body></html>`;

// ---------- gtx mock (same shape as e2e.mjs) ----------
const server = http.createServer((req, res) => {
  if (req.url.startsWith('/gtx')) {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let q = '';
      try {
        q = req.method === 'POST'
          ? new URLSearchParams(Buffer.concat(chunks).toString('utf8')).get('q') ?? ''
          : new URL(req.url, 'http://x').searchParams.get('q') ?? '';
      } catch { q = ''; }
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
      });
      res.end(JSON.stringify([[[ 'Ķ|' + q, q, '', [] ]], null, 'en']));
    });
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<html><body>unused</body></html>');
});
const listen = (port) => new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getServiceWorker(browser, timeoutMs = 45000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const sw = browser.targets().find(
      (t) => t.type() === 'service_worker' && t.url().includes('chrome-extension://')
    );
    if (sw) return { worker: await sw.worker() };
    await sleep(250);
  }
  throw new Error('Extension service worker not found');
}

const errors = [];
function captureErrors(page, sink) {
  page.on('pageerror', (e) => sink.push('pageerror: ' + e.message));
  page.on('console', (m) => {
    const t = m.text();
    if (m.type() === 'error' && !/net::ERR_ABORTED/.test(t)) sink.push('console: ' + t.slice(0, 200));
  });
}

let passed = 0;
function ok(label, detail = '') {
  passed += 1;
  console.log(`PASS  ${label}${detail ? `  (${detail})` : ''}`);
}

async function main() {
  await listen(18099);

  const browser = await puppeteer.launch({
    headless: true,
    args: [
      `--disable-extensions-except=${distPath}`,
      `--load-extension=${distPath}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--mute-audio',
      '--autoplay-policy=no-user-gesture-required',
    ],
  });

  try {
    const { worker } = await getServiceWorker(browser);
    ok('extension service worker up');

    await worker.evaluate(async (mockGtx) => {
      const prefs = await new Promise((res) =>
        chrome.storage.local.get('preferences', (r) => res(r.preferences ?? {}))
      );
      prefs.engineConfigs = {
        ...(prefs.engineConfigs ?? {}),
        google: { ...(prefs.engineConfigs?.google ?? {}), endpoint: mockGtx },
      };
      await chrome.storage.local.set({ preferences: prefs });
    }, 'http://127.0.0.1:18099/gtx');

    const page = await browser.newPage();
    captureErrors(page, errors);
    // The fixture must run on a real youtube.com origin — the content script
    // keys off the hostname. Intercept only our fixture URL, pass the rest.
    await page.setRequestInterception(true);
    page.on('request', (request) => {
      if (request.url().startsWith('https://www.youtube.com/it-fixture')) {
        request.respond({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: FIXTURE_HTML,
        });
      } else {
        request.continue();
      }
    });

    // ===== F1: open the youtube.com fixture and start a session =====
    await page.goto(FIXTURE_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sleep(800);
    const tabId = await worker.evaluate(() => new Promise((res) =>
      chrome.tabs.query({ url: 'https://www.youtube.com/*' }, (tabs) => res(tabs[0]?.id ?? null))
    ));
    if (!tabId) throw new Error('YouTube fixture tab not found');

    // Stub video.currentTime INSIDE the extension's isolated world (the same
    // world the content script reads from). Injected from the service worker
    // via chrome.scripting — page-world stubs are invisible across worlds.
    const stubbed = await worker.evaluate((id) => new Promise((res) => {
      chrome.scripting.executeScript({
        target: { tabId: id },
        func: () => {
          const video = document.querySelector('video');
          if (!video || (video).__itClock) return 'already';
          let clock = 0;
          Object.defineProperty(video, 'currentTime', { get: () => clock, configurable: true });
          Object.defineProperty(video, 'paused', { get: () => false, configurable: true });
          setInterval(() => { clock += 0.25; }, 250);
          (video).__itClock = true;
          return 'ok';
        },
      }, (r) => res(chrome.runtime.lastError ? 'exec error' : r?.[0]?.result));
    }), tabId);
    if (stubbed !== 'ok') throw new Error('currentTime stub failed: ' + stubbed);
    ok('currentTime stub injected into the isolated world');
    const toggle = await worker.evaluate((id) => new Promise((res) =>
      chrome.tabs.sendMessage(id, { type: 'IT_VIDEO_TOGGLE' }, (r) => res(r))
    ), tabId);
    if (!toggle?.ok) throw new Error('IT_VIDEO_TOGGLE failed: ' + JSON.stringify(toggle));
    ok('F1 session started via IT_VIDEO_TOGGLE (page.ts no longer answers first)');

    // ===== F2: CC enabling → segments → original text in the overlay =====
    await page.waitForSelector('.it-subtitle-overlay', { timeout: 20000 });
    try {
      await page.waitForFunction(
        () => /Lyric line \d+\./.test(document.querySelector('.it-sub-original')?.textContent ?? ''),
        { timeout: 25000, polling: 300 }
      );
    } catch (error) {
      const states = [];
      for (let i = 0; i < 4; i++) {
        states.push(await page.evaluate(() => {
          const video = document.querySelector('video');
          const cc = document.querySelector('.ytp-subtitles-button');
          return {
            currentTime: video?.currentTime,
            paused: video?.paused,
            readyState: video?.readyState,
            hasSrcObject: !!video?.srcObject,
            ccPressed: cc?.getAttribute('aria-pressed'),
            segments: document.querySelectorAll('.ytp-caption-segment').length,
            overlay: (document.querySelector('.it-sub-original')?.textContent ?? '').slice(0, 30),
          };
        }));
        await sleep(1000);
      }
      console.error('FIXTURE VIDEO STATE:', JSON.stringify(states, null, 1));
      throw error;
    }
    const originalSample = await page.evaluate(() =>
      (document.querySelector('.it-sub-original')?.textContent ?? '').trim().slice(0, 40)
    );
    ok('F2 original caption captured into overlay', `"${originalSample}"`);

    // ===== F3: translated line fills via the batch pipeline =====
    await page.waitForFunction(
      () => {
        const el = document.querySelector('.it-sub-translated');
        const text = el?.textContent ?? '';
        return text.startsWith('Ķ|') && !el.classList.contains('it-translation-error');
      },
      { timeout: 25000, polling: 300 }
    );
    const translatedSample = await page.evaluate(() =>
      (document.querySelector('.it-sub-translated')?.textContent ?? '').trim().slice(0, 40)
    );
    ok('F3 translated line rendered (mock gtx)', `"${translatedSample}"`);

    // ===== F4: KTV forced on via localStorage before session start =====
    // (set now + re-toggle would end the session; instead assert the toggle
    // path: class present only when karaoke is active, so force through prefs.)
    const karaokeState = await page.evaluate(() => {
      const overlay = document.querySelector('.it-subtitle-overlay');
      return {
        hasOverlay: !!overlay,
        karaokeClass: overlay?.classList.contains('it-karaoke') ?? false,
        fill: document.querySelector('.it-ktv-fill')?.style.clipPath ?? null,
      };
    });
    if (!karaokeState.hasOverlay) throw new Error('overlay missing');
    // Karaoke default = auto-detect; a fake page has no Music signals, so the
    // class may be off. Force it through the panel toggle path and re-check.
    await page.evaluate(() => {
      const raw = localStorage.getItem('it_video_sub_prefs');
      const prefs = raw ? JSON.parse(raw) : {};
      prefs.karaoke = true;
      localStorage.setItem('it_video_sub_prefs', JSON.stringify(prefs));
    });
    // Storage changes only apply on next session; verify via a fresh toggle.
    const stopToggle = await worker.evaluate((id) => new Promise((res) =>
      chrome.tabs.sendMessage(id, { type: 'IT_VIDEO_TOGGLE' }, (r) => res(r))
    ), tabId);
    if (!stopToggle?.ok) throw new Error('stop toggle failed: ' + JSON.stringify(stopToggle));
    await page.waitForFunction(() => !document.querySelector('.it-subtitle-overlay'), { timeout: 15000, polling: 300 });
    ok('F6 second toggle stops the session (overlay removed)');

    const startToggle = await worker.evaluate((id) => new Promise((res) =>
      chrome.tabs.sendMessage(id, { type: 'IT_VIDEO_TOGGLE' }, (r) => res(r))
    ), tabId);
    if (!startToggle?.ok) throw new Error('restart toggle failed: ' + JSON.stringify(startToggle));
    await page.waitForSelector('.it-subtitle-overlay.it-karaoke', { timeout: 25000, polling: 300 });
    // Sample the fill over 10s — if clip-path never moves, dump the timeline.
    const timeline = [];
    let animated = false;
    for (let i = 0; i < 20; i++) {
      const sample = await page.evaluate(() => ({
        clip: document.querySelector('.it-ktv-fill')?.style.clipPath ?? '(none)',
        original: (document.querySelector('.it-sub-original')?.textContent ?? '').slice(0, 30),
        translated: (document.querySelector('.it-sub-translated')?.textContent ?? '').slice(0, 20),
        clock: performance.now(),
      }));
      timeline.push(sample);
      if (i > 0 && sample.clip !== timeline[i - 1].clip) { animated = true; break; }
      await sleep(500);
    }
    if (!animated) {
      const dbg = await worker.evaluate((id) => new Promise((res) => {
        chrome.scripting.executeScript(
          { target: { tabId: id }, func: () => (window).__itVideoDebug ? (window).__itVideoDebug() : 'no hook' },
          (r) => res(chrome.runtime.lastError ? 'exec error' : r?.[0]?.result),
        );
      }), tabId);
      console.error('KTV TIMELINE:', JSON.stringify(timeline.slice(-6), null, 1));
      console.error('CONTENT STATE:', JSON.stringify(dbg));
      throw new Error('karaoke fill never animated');
    }
    ok('F4 KTV class + fill animates', `${timeline[0].clip} → …`);

    // ===== F5: native caption hiding injected =====
    const hidden = await page.evaluate(() => {
      const style = document.getElementById('it-hide-native-captions');
      return style ? style.textContent.includes('.ytp-caption-window-container') : false;
    });
    if (!hidden) throw new Error('it-hide-native-captions style missing');
    ok('F5 native caption hiding injected');

    // ===== Z: no uncaught content-script errors =====
    // CSP noise from the page-world bridge (blocked inline script on
    // youtube.com) is expected and handled by the scrape fallback.
    const real = errors.filter((e) => !/Executing inline script|Content Security Policy/i.test(e));
    if (real.length) throw new Error('content-script errors:\n' + real.join('\n'));
    ok('Z zero content-script page errors');

    console.log(`\nALL YOUTUBE FIXTURE E2E TESTS PASSED (${passed})`);
  } finally {
    await browser.close().catch(() => {});
    server.close();
  }
}

main().catch((error) => {
  console.error('YOUTUBE FIXTURE E2E FAILED:', error.message ?? error);
  if (errors.length) {
    console.error('--- captured errors ---');
    for (const line of errors.slice(-10)) console.error('  ' + line);
  }
  process.exit(1);
});
