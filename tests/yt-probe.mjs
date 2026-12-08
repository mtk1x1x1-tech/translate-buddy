/** Probe v2: find getTranscriptEndpoint.params → call get_transcript → dump a segment. */
import puppeteer from 'puppeteer';

const browser = await puppeteer.launch({
  headless: true,
  args: ['--no-first-run', '--mute-audio', '--autoplay-policy=no-user-gesture-required'],
});
const page = await browser.newPage();
await page.setCookie({ name: 'CONSENT', value: 'YES+cb.20240101-00-p0.en+FX+100', domain: '.youtube.com' });
await page.goto('https://www.youtube.com/watch?v=dQw4w9WgXcQ&hl=en', { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForSelector('#movie_player', { timeout: 45000 });
await page.bringToFront();
await sleep(3000);

const probe = await page.evaluate(async () => {
  const cfg = window.ytcfg?.data_ ?? {};
  const key = cfg.INNERTUBE_API_KEY;
  const ctx = cfg.INNERTUBE_CONTEXT;
  const videoId = new URLSearchParams(location.search).get('v');
  if (!key || !ctx) return { error: 'ytcfg missing' };

  const findParams = (node, depth = 0) => {
    if (!node || typeof node !== 'object' || depth > 12) return null;
    if (Array.isArray(node)) {
      for (const item of node) { const r = findParams(item, depth + 1); if (r) return r; }
      return null;
    }
    for (const k of Object.keys(node)) {
      if (k === 'getTranscriptEndpoint' && typeof node[k]?.params === 'string') return node[k].params;
      const r = findParams(node[k], depth + 1);
      if (r) return r;
    }
    return null;
  };

  let params = findParams(window.ytInitialData);
  let via = 'ytInitialData';
  if (!params) {
    const nextRes = await fetch(`/youtubei/v1/next?key=${key}&prettyPrint=false`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ context: ctx, videoId }),
    });
    const nextJson = await nextRes.json().catch(() => null);
    params = nextJson ? findParams(nextJson) : null;
    via = 'next';
  }
  if (!params) return { error: 'no transcript params found', via };

  const res = await fetch(`/youtubei/v1/get_transcript?key=${key}&prettyPrint=false`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ context: ctx, params }),
  });
  const json = await res.json().catch(() => null);
  if (!json) return { error: 'get_transcript not json', status: res.status };
  const findSegments = (node, depth = 0) => {
    if (!node || typeof node !== 'object' || depth > 16) return null;
    if (Array.isArray(node)) {
      for (const item of node) { const r = findSegments(item, depth + 1); if (r) return r; }
      return null;
    }
    for (const k of Object.keys(node)) {
      if (k === 'transcriptSegmentRenderer') return node[k];
      const r = findSegments(node[k], depth + 1);
      if (r) return r;
    }
    return null;
  };
  const firstSegment = findSegments(json);
  return {
    status: res.status,
    via,
    paramsPrefix: String(params).slice(0, 24),
    segmentKeys: firstSegment ? Object.keys(firstSegment) : null,
    sample: firstSegment,
  };
});
console.log('PROBE:', JSON.stringify(probe, null, 2).slice(0, 4000));
await browser.close().catch(() => {});

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
