/**
 * YouTube real-page e2e — the tests the user kept having to run by hand.
 *
 * Chain under test (real Chrome, real youtube.com):
 *   Y1  extension session starts (IT_VIDEO_TOGGLE)
 *   Y2  timedtext: playerResponse captionTracks → json3 → cues → overlay
 *       shows ORIGINAL text without CC being enabled
 *   Y3  batch translation fills the translated line (mocked gtx endpoint,
 *       deterministic — no live-Google flakiness)
 *   Y4  KTV: forced-on via prefs → .it-karaoke class + fill clip-path animates
 *   Z   zero uncaught page errors from our content script
 *
 * Requires the installed Google Chrome (H.264 playback), so this is NOT part
 * of test:fast — run via `npm run test:youtube` before delivering anything
 * that touches the video pipeline.
 */
import puppeteer from 'puppeteer';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distPath = path.resolve(__dirname, '..', 'dist');
const VIDEO_URL = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&hl=en&gl=US';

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
    if (sw) {
      const worker = await sw.worker();
      return { worker };
    }
    await sleep(250);
  }
  const seen = browser.targets().map((t) => `${t.type()}:${t.url().slice(0, 60)}`).join('\n  ');
  throw new Error('Extension service worker not found. Targets:\n  ' + (seen || '(none)'));
}

// Benign YouTube noise — only OUR failures should fail the run.
const YT_NOISE = /googlevideo|doubleclick|adsystem|s\.youtube|playgoogle|accounts\.google|Refused to (load|connect)|net::ERR| Failed to load |www-widgetapi|favicon/i;
const diagnostics = [];
function captureErrors(page, sink) {
  page.on('pageerror', (e) => sink.push('pageerror: ' + e.message));
  page.on('console', (m) => {
    const t = m.text();
    if (t.includes('[IT-Video]')) diagnostics.push(t.slice(0, 220));
    if (m.type() === 'error' && !YT_NOISE.test(t)) sink.push('console: ' + t.slice(0, 200));
  });
  page.on('requestfailed', (r) => {
    const u = r.url();
    if (!YT_NOISE.test(u) && !u.includes('/gtx')) sink.push('requestfailed: ' + u.slice(0, 100));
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
    // Headed: headless Chromium never renders caption segments (player skips
    // caption rendering entirely), which is not the real-user scenario.
    headless: false,
    args: [
      `--disable-extensions-except=${distPath}`,
      `--load-extension=${distPath}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--mute-audio',
      '--autoplay-policy=no-user-gesture-required',
      '--window-size=1280,800',
    ],
  });

  const errors = [];
  try {
    const { worker } = await getServiceWorker(browser);
    ok('extension service worker up');

    // Mock the Google endpoint BEFORE the page translates anything.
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
    await page.bringToFront(); // hidden pages: YouTube skips caption rendering
    await page.setCookie({ name: 'CONSENT', value: 'YES+cb.20240101-00-p0.en+FX+100', domain: '.youtube.com' });

    // ===== Y1: open a real video and start the session =====
    await page.goto(VIDEO_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForSelector('#movie_player', { timeout: 45000 });
    // KTV forced on through the same localStorage the session reads.
    await page.evaluate(() => {
      localStorage.setItem('it_video_sub_prefs', JSON.stringify({ karaoke: true }));
    });
    await sleep(1500); // let the player mount fully

    const tabId = await worker.evaluate(() => new Promise((res) =>
      chrome.tabs.query({ url: 'https://www.youtube.com/*' }, (tabs) => res(tabs[0]?.id ?? null))
    ));
    if (!tabId) throw new Error('YouTube tab not found');
    const toggle = await worker.evaluate((id) => new Promise((res) =>
      chrome.tabs.sendMessage(id, { type: 'IT_VIDEO_TOGGLE' }, (r) => res(r))
    ), tabId);
    if (!toggle?.ok) throw new Error('IT_VIDEO_TOGGLE failed: ' + JSON.stringify(toggle));
    ok('Y1 session started via IT_VIDEO_TOGGLE');

    // Seek into the song immediately: at t=0 there is no caption yet, and the
    // 8-second "no captions" hint would otherwise fire before anything shows.
    // Skip a preroll ad first if one is showing.
    for (let i = 0; i < 30; i++) {
      const ad = await page.evaluate(() => !!document.querySelector('.ad-showing'));
      if (!ad) break;
      await page.evaluate(() => {
        document.querySelector('.ytp-skip-ad button, .videoAdUiSkipButton')?.click();
      }).catch(() => {});
      await sleep(1000);
    }
    await page.evaluate(() => {
      const video = document.querySelector('video');
      video.muted = true;
      video.play().catch(() => {});
      video.currentTime = 48;
    });

    // ===== Y2: timedtext pipeline displays original text =====
    // The 8-second "no captions" hint must NOT count as a subtitle.
    await page.waitForSelector('.it-subtitle-overlay', { timeout: 20000 });
    try {
      await page.waitForFunction(
        () => {
          const text = (document.querySelector('.it-sub-original')?.textContent ?? '').trim();
          return text.length > 0 && !text.includes('偵測不到字幕');
        },
        { timeout: 40000, polling: 500 }
      );
    } catch (error) {
      const state = await page.evaluate(() => {
        const video = document.querySelector('video');
        const cc = document.querySelector('.ytp-subtitles-button');
        return {
          url: location.href.slice(0, 90),
          videos: document.querySelectorAll('video').length,
          currentTime: video?.currentTime,
          paused: video?.paused,
          readyState: video?.readyState,
          mediaError: video?.error?.code ?? null,
          adShowing: !!document.querySelector('.ad-showing'),
          visibility: document.visibilityState,
          ccButton: cc ? { pressed: cc.getAttribute('aria-pressed'), disabled: cc.hasAttribute('disabled') } : null,
          captionSegments: document.querySelectorAll('.ytp-caption-segment').length,
          captionWindow: !!document.querySelector('.ytp-caption-window-container'),
          overlay: (document.querySelector('.it-sub-original')?.textContent ?? '').slice(0, 40),
        };
      });
      console.error('PLAYER STATE:', JSON.stringify(state, null, 2));
      throw error;
    }
    const originalSample = await page.evaluate(() =>
      (document.querySelector('.it-sub-original')?.textContent ?? '').trim().slice(0, 60)
    );
    ok('Y2 timedtext original displayed', `"${originalSample}"`);

    // ===== Y3: translated line fills (mock gtx → "Ķ|..." prefix) =====
    // Play muted and seek into the song so a cue is definitely active.
    await page.evaluate(() => {
      const video = document.querySelector('video');
      video.muted = true;
      video.play().catch(() => {});
      video.currentTime = Math.max(video.currentTime, 48);
    });
    await page.waitForFunction(
      () => {
        const el = document.querySelector('.it-sub-translated');
        const text = el?.textContent ?? '';
        return text && text !== '⋯' && !text.includes('偵測不到字幕')
          && !el.classList.contains('it-translation-error');
      },
      { timeout: 40000, polling: 500 }
    );
    const translatedSample = await page.evaluate(() =>
      (document.querySelector('.it-sub-translated')?.textContent ?? '').trim().slice(0, 60)
    );
    ok('Y3 translated line rendered', `"${translatedSample}"`);

    // ===== Y4: KTV forced on — class + animated fill =====
    await page.waitForSelector('.it-subtitle-overlay.it-karaoke', { timeout: 10000 });
    const fillChanged = await page.waitForFunction(
      () => {
        const fill = document.querySelector('.it-ktv-fill');
        if (!fill) return false;
        const before = fill.style.clipPath;
        return new Promise((resolve) => {
          setTimeout(() => resolve(fill.style.clipPath !== before), 600);
        });
      },
      { timeout: 20000, polling: 1000 }
    );
    if (!fillChanged) throw new Error('karaoke fill never animated');
    ok('Y4 KTV class + fill animation');

    // ===== Z: no uncaught errors from our content script =====
    const ours = errors.filter((e) =>
      /it-|itVideo|subtitle|translate/i.test(e) || e.startsWith('pageerror')
    );
    if (ours.length) throw new Error('content-script errors:\n' + ours.join('\n'));
    ok('Z zero content-script page errors');

    console.log(`\nALL YOUTUBE E2E TESTS PASSED (${passed})`);
  } catch (error) {
    if (diagnostics.length) {
      console.error('\n--- [IT-Video] diagnostics ---');
      for (const line of diagnostics.slice(-20)) console.error('  ' + line);
    }
    throw error;
  } finally {
    await browser.close().catch(() => {});
    server.close();
  }
}

main().catch((error) => {
  console.error('YOUTUBE E2E FAILED:', error.message ?? error);
  process.exit(1);
});
