'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { buildSync } = require('esbuild');

function load(relativePath, chrome, globals = {}) {
  const { outputFiles } = buildSync({
    entryPoints: [path.join(__dirname, '..', relativePath)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
  });
  const module = { exports: {} };
  new Function('module', 'chrome', ...Object.keys(globals), outputFiles[0].text)(
    module, chrome, ...Object.values(globals),
  );
  return module.exports;
}

test('manga sorts blocks within each row while preserving their coordinates', () => {
  const { orderMangaBlocks } = load('src/shared/image.ts');
  const left = { text: 'left', x: .1, y: .05, width: .2, height: .1 };
  const right = { ...left, text: 'right', x: .6, y: .09 };
  const bottom = { ...left, text: 'bottom', y: .4 };
  assert.deepEqual(orderMangaBlocks([bottom, right, left], true), [right, left, bottom]);
  assert.deepEqual(orderMangaBlocks([bottom, right, left], false), [left, right, bottom]);
});

test('layout description gives reading order, coordinates, direction and SFX marks', () => {
  const { describeMangaLayout } = load('src/shared/image.ts');
  const description = describeMangaLayout([
    { text: 'a', x: .1, y: .2, width: .1, height: .05, vertical: true, sfx: true },
    { text: 'b', x: .5, y: .3, width: .1, height: .05 },
  ]);
  assert.ok(description.includes('1(10,20,豎,音效)'));
  assert.ok(description.includes('2(50,30,橫)'));
  assert.ok(description.includes('音效'));
});

test('launching on Korean webtoon readers auto-switches to Korean OCR', () => {
  const { mangaLaunch } = load('src/shared/image.ts');
  const settings = { language: 'eng', direction: 'rtl', quality: 'hybrid', specialized: true };
  assert.deepEqual(mangaLaunch(settings), {
    mode: 'manga-rtl', language: 'jpn_vert', automatic: true,
    fastManga: false, specializedManga: true, quality: 'hybrid', continuous: undefined, webtoon: false,
  });
  assert.deepEqual(mangaLaunch(settings, 'https://comic.naver.com/webtoon/detail?titleId=1&no=2'), {
    mode: 'image', language: 'kor', automatic: true,
    fastManga: false, specializedManga: false, quality: 'hybrid', continuous: undefined, webtoon: true,
  });
  assert.equal(mangaLaunch(settings, 'https://comic.naver.com/series/detail?x').language, 'jpn_vert');
  assert.equal(mangaLaunch(settings, 'https://example.com/webtoon/detail').language, 'jpn_vert');
});

test('scrolling a tall image translates the newly visible unscanned band', () => {
  const { uncoveredBand } = load('src/shared/image.ts');
  assert.deepEqual(uncoveredBand(.2, .7, [[0, .4]]), [.4, .7]);
  assert.deepEqual(uncoveredBand(.1, .4, [[.2, .5], [0, .3]]), [.1, .1]);
  assert.deepEqual(uncoveredBand(.1, .8, [[.3, .7]]), [.1, .3]);
});

test('manga OCR finds enclosed dialogue areas without merging adjacent balloons', () => {
  const { findMangaBubbles } = load('src/ocr/bubbles.ts');
  const width = 160;
  const height = 150;
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  const black = (x, y) => data.fill(0, (y * width + x) * 4, (y * width + x) * 4 + 3);
  for (const left of [20, 95]) {
    for (let y = 30; y <= 103; y++) {
      for (let x = left; x <= left + 34; x++) {
        if (y === 30 || y === 103 || x === left || x === left + 34 ||
            (x >= left + 14 && x < left + 19 && y >= 55 && y < 78 && y % 6 < 3)) black(x, y);
      }
    }
  }
  const bubbles = findMangaBubbles({ data, width, height }).sort((a, b) => a.x - b.x);
  assert.deepEqual(bubbles.map(bubble => Math.round(bubble.x * width)), [21, 96]);
  assert.deepEqual(bubbles.map(bubble => Math.round(bubble.height * height)), [72, 72]);
  assert.deepEqual(bubbles[0].spans[30], [0, 1]);
});

test('model boxes map back to a portrait page and discard padding and duplicates', () => {
  const { detectorBoxes } = load('src/ocr/detector.ts');
  const detections = new Float32Array([
    120, 128, 620, 520, .9, 0,
    125, 132, 616, 515, .8, 0,
    0, 50, 250, 250, .95, 0,
    650, 200, 800, 600, .2, 0,
    820, 640, 900, 960, .75, 0,
  ]);
  const boxes = detectorBoxes(detections, 600, 1200);
  assert.equal(boxes.length, 2);
  assert.equal(boxes[0].x, 0);
  assert.ok(Math.abs(boxes[0].y - .1) < .001);
  assert.ok(Math.abs(boxes[1].y - .5) < .001);
  assert.ok(Math.abs(boxes[1].x - .78125) < .001);
  const scaled = Float32Array.from(detections, (value, i) => i % 6 < 4 ? value * .8 : value);
  const fast = detectorBoxes(scaled, 600, 1200, 1024);
  assert.deepEqual(fast.map(box => Math.round(box.y * 100)), boxes.map(box => Math.round(box.y * 100)));
  const weaker = detectorBoxes(new Float32Array([620, 160, 780, 480, .28, 0]), 600, 1200);
  assert.equal(weaker.length, 1);
  assert.ok(weaker[0].confidence < .35);
});

test('CharSpot keeps model reading order and maps confirmed glyphs to the crop', () => {
  const { charspotGrid, readCharspotOutput } = load('src/ocr/charspot.ts');
  const grid = charspotGrid(100, 240, 196);
  assert.equal(grid.w % 16, 0);
  assert.equal(grid.h % 16, 0);
  assert.ok(grid.w * grid.h / 256 <= 196);
  assert.ok(Math.abs(grid.rh / grid.rw - 2.4) < .04);
  const boxes = new Float32Array([40, 44, 52, 58, 64, 8, 76, 21, 120, 15, 128, 24]);
  const scores = new Float32Array([.83, .93, .98]);
  const ids = new BigInt64Array([0n, 1n, 2n]);
  const order = new BigInt64Array([1n, 0n, 2n]);
  const hit = readCharspotOutput(boxes, scores, ids, order, ['室', '教', '外'], 100, 100, .5);
  assert.equal(hit.text, '教室');
  assert.equal(hit.x, .4);
  assert.equal(hit.y, .08);
  assert.equal(readCharspotOutput(boxes, scores, ids, order, ['室', '教', '外'], 100, 100, .96), undefined);
});

test('manga keeps uncertain OCR and untranslated Japanese off the overlay', () => {
  const { cleanJapaneseOcr } = load('src/ocr/bubbles.ts');
  const { cleanMangaTranslation } = load('src/shared/image.ts');
  assert.equal(cleanJapaneseOcr('笹 原 は\nあ れ か ら', 89), '笹原はあれから');
  assert.equal(cleanJapaneseOcr('教室', 92), '教室');
  assert.equal(cleanJapaneseOcr('ん？', 90), 'ん?');
  assert.equal(cleanJapaneseOcr('A#zI 事 ^@', 85), undefined);
  assert.equal(cleanJapaneseOcr('人 人 人 人 。', 84), undefined);
  assert.equal(cleanJapaneseOcr('笹原みたい', 33), undefined);
  assert.equal(cleanMangaTranslation('あんなこと言わなきゃよかった', 'あんなこと言わなきゃよかった', 'zh-TW'), '');
  assert.equal(cleanMangaTranslation('ABC 123', '予鈴だ', 'zh-TW'), '');
  assert.equal(cleanMangaTranslation('早知道就不說那種話了……', 'あんなこと言わなきゃよかった', 'zh-TW'), '早知道就不說那種話了……');
});

test('manga settings map onto the image pipeline', () => {
  const { mangaSettings, mangaLaunch } = load('src/shared/image.ts');
  const saved = mangaSettings({
    specializedMangaOcr: true, mangaOcrQuality: 'fast', mangaAutoMode: 'manual', mangaDirection: 'ltr',
    imageOcrLanguage: 'jpn_vert', mangaTypography: { font: 'kai', size: 20 },
  });
  assert.deepEqual(saved, {
    language: 'jpn_vert', typography: { font: 'kai', size: 20 },
    specialized: true, quality: 'fast', autoMode: 'manual', direction: 'ltr', gpu: false, continuous: false,
    tone: 'off',
  });
  assert.deepEqual(mangaLaunch(saved), {
    mode: 'manga-ltr', language: 'jpn_vert', automatic: false, fastManga: false, specializedManga: true,
    quality: 'fast', continuous: false, webtoon: false,
  });
  assert.deepEqual(mangaLaunch(mangaSettings(undefined)), {
    mode: 'manga-rtl', language: 'jpn_vert', automatic: true, fastManga: false, specializedManga: false,
    quality: 'hybrid', continuous: false, webtoon: false,
  });

  // Stored junk must fall back instead of breaking the side panel buttons.
  const junk = mangaSettings({
    mangaOcrQuality: 'ultra', mangaAutoMode: 'x', mangaDirection: 'up',
    imageOcrLanguage: 'xx', mangaTypography: { font: 'comic', size: 400 },
  });
  assert.equal(junk.language, 'eng');
  assert.deepEqual(junk.typography, { font: 'sourcehan', size: 0 });
  assert.equal(junk.quality, 'hybrid');
  assert.equal(junk.gpu, false);
  assert.equal(junk.continuous, false);
  assert.equal(mangaLaunch(junk).mode, 'manga-rtl');
  assert.equal(mangaLaunch(junk).automatic, true);
  assert.equal(mangaLaunch(mangaSettings({ mangaGpu: true, mangaContinuous: true })).continuous, true);
});

test('capturing requires a fresh selection in the same document and active tab', async () => {
  const values = {};
  const tab = { id: 1, windowId: 2, url: 'https://example.test/' };
  const sender = { tab, url: tab.url, frameId: 0, documentId: 'doc-1' };
  const activationListeners = new Set();
  let active = tab;
  let token;
  let captures = 0;
  let ocrCalls = 0;
  const warmRequests = [];
  let lastOcr;
  let downloads = 0;
  let offscreenOpen = false;
  let offscreenCreates = 0;
  const chrome = {
    storage: { session: {
      set: async entries => Object.assign(values, entries),
      get: async key => ({ [key]: values[key] }),
      remove: async key => { delete values[key]; },
    } },
    scripting: {
      executeScript: async ({ func }) => [{ documentId: sender.documentId, result: Boolean(func) }],
    },
    tabs: {
      query: async () => [active],
      onRemoved: { addListener() {} },
      onUpdated: { addListener() {} },
      onActivated: {
        addListener: listener => activationListeners.add(listener),
        removeListener: listener => activationListeners.delete(listener),
      },
      captureVisibleTab: async () => { captures++; return 'screenshot'; },
      sendMessage: async (_tabId, message) => { token = message.token; },
    },
    runtime: {
      getURL: path => `chrome-extension://test/${path}`,
      getContexts: async () => offscreenOpen ? [{}] : [],
      sendMessage: async (message) => {
        if (message.type === 'WARM_MANGA_OCR') {
          warmRequests.push(message);
          return true;
        }
        ocrCalls++;
        lastOcr = message;
        return { blocks: [] };
      },
    },
    offscreen: {
      createDocument: async () => { offscreenOpen = true; offscreenCreates++; },
      closeDocument: async () => { offscreenOpen = false; },
      Reason: { WORKERS: 'WORKERS' },
    },
  };
  const { startImageSelection, captureImage, stopImageSelection } = load('src/background/image.ts', chrome, {
    fetch: async (url, options) => {
      downloads++;
      assert.equal(url.hostname, 'cdn.example.com');
      assert.equal(options.credentials, 'omit');
      assert.equal(options.redirect, 'error');
      return new Response('test', { headers: { 'Content-Type': 'image/webp' } });
    },
  });
  const box = { x: .1, y: .1, width: .5, height: .5 };
  await startImageSelection(tab.id, 'eng', 'image');
  await assert.rejects(captureImage({ token, box }, { ...sender, documentId: 'doc-2' }), /框選已失效/);
  active = { ...tab, id: 3 };
  await assert.rejects(captureImage({ token, box }, sender), /請切回原分頁/);
  assert.equal(captures, 0);
  assert.equal(ocrCalls, 0);

  active = tab;
  await startImageSelection(tab.id, 'eng', 'image');
  assert.deepEqual(await captureImage({ token, box }, sender), { blocks: [], mode: 'image' });
  await assert.rejects(captureImage({ token, box }, sender), /框選已失效/);
  assert.equal(captures, 1);
  assert.equal(ocrCalls, 1);
  assert.equal(activationListeners.size, 0);

  await startImageSelection(tab.id, 'jpn_vert', 'manga-rtl', undefined, true, true, true, 'hybrid', true);
  const imageData = 'data:image/jpeg;base64,dGVzdA==';
  const automatic = { token, box, imageData };
  await captureImage(automatic, sender);
  await captureImage(automatic, sender);
  assert.equal(captures, 1);
  assert.equal(ocrCalls, 3);
  assert.deepEqual(warmRequests, [{ type: 'WARM_MANGA_OCR', specializedManga: true, mangaQuality: 'hybrid' }]);
  assert.equal(lastOcr.language, 'jpn_vert');
  assert.equal(lastOcr.fastManga, true);
  assert.equal(lastOcr.specializedManga, true);
  assert.equal(lastOcr.mangaQuality, 'hybrid');
  assert.equal(lastOcr.screenshot, imageData);
  assert.deepEqual(lastOcr.box, { x: 0, y: 0, width: 1, height: 1 });
  const direct = await captureImage({ token, box, imageUrl: 'https://cdn.example.com/manga.webp' }, sender);
  assert.equal(direct.wholeImage, true);
  assert.equal(downloads, 1);
  assert.equal(captures, 1);
  assert.equal(offscreenCreates, 1);
  assert.equal(lastOcr.screenshot, 'data:image/webp;base64,dGVzdA==');
  await stopImageSelection(token, sender);
  await assert.rejects(captureImage(automatic, sender), /框選已失效/);
});

test('image and manga place long translations over the OCR coordinates', async () => {
  class Node extends EventTarget {
    children = [];
    isConnected = true;
    style = {
      setProperty(name, value) { this[name] = value; },
      removeProperty(name) { delete this[name]; },
    };
    classList = {
      add: name => { this.className += ` ${name}`; },
      toggle() {},
    };
    get childElementCount() { return this.children.length; }
    offsetHeight = 90;
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
    remove() { this.isConnected = false; }
    querySelectorAll() { return []; }
    focus() {}
    select() {}
    setAttribute() {}
    attachShadow() { return this.shadow = new Node(); }
  }
  const translation = '這段譯文比原圖上的單行文字長，仍應在圖上顯示完整內容。';
  const url = 'https://example.test/picture.png';
  class ImageNode extends EventTarget {}
  const image = Object.assign(new ImageNode(), {
    currentSrc: url, isConnected: true,
    closest() { return this; },
    getBoundingClientRect: () => ({ left: 100, top: 50, right: 500, bottom: 250, width: 400, height: 200 }),
  });
  for (const mode of ['image', 'manga-rtl']) {
    const root = new Node();
    let listener;
    let storageListener;
    const requests = [];
    load('src/content/image.ts', {
      storage: {
        local: { get: async () => ({ mangaTypography: { font: 'kai', size: 24 } }) },
        onChanged: { addListener: fn => { storageListener = fn; }, removeListener() {} },
      },
      runtime: {
        id: 'test',
        getURL: path => `chrome-extension://test/${path}`,
        onMessage: {
          addListener: fn => { listener ??= fn; },
          removeListener() {},
        },
        sendMessage: async request => {
          requests.push(request);
          return {
            ok: true,
            data: request.payload.correction ? { translated: '修正後的譯文' } : {
              blocks: [{ text: 'Original', x: .25, y: .5, width: .1, height: .05, vertical: mode === 'manga-rtl' }],
              translations: [translation],
            },
          };
        },
      },
    }, {
      globalThis: {},
      document: {
        images: [image], documentElement: root, createElement: () => new Node(), elementsFromPoint: () => [image],
        getElementById: () => null,
      },
      innerWidth: 800, innerHeight: 600, scrollX: 0, scrollY: 0, window: new EventTarget(),
      HTMLImageElement: ImageNode,
      devicePixelRatio: 1,
      ResizeObserver: class { observe() {} disconnect() {} },
      requestAnimationFrame: queueMicrotask,
    });
    listener({ type: 'SELECT_IMAGE_REGION', token: 'test', mode, imageUrl: url }, { id: 'test' }, () => {});
    await new Promise(resolve => setImmediate(resolve));

    const shadow = root.children[0].shadow;
    const layer = shadow.children.find(node => node.className === 'marks');
    const [label] = layer.children;
    assert.equal(layer.style.left, '100px');
    if (mode === 'manga-rtl') {
      assert.equal(label.className, 'mark manga vertical');
      assert.ok(Math.abs(parseFloat(label.style.right) - 260) < .01);
      assert.match(shadow.children[0].textContent, /writing-mode: vertical-rl/);
      assert.match(layer.style['--manga-font'], /DFKai-SB/);
      assert.equal(layer.style['--manga-size'], '24px');
      storageListener({ mangaTypography: { newValue: { font: 'serif', size: 0 } } }, 'local');
      assert.match(layer.style['--manga-font'], /Noto Serif/);
      assert.equal(layer.style['--manga-size'], undefined);
    } else {
      assert.equal(label.style.left, '100px');
    }
    assert.ok(Math.abs(parseFloat(label.style.top) - 100) < .01);
    assert.equal(label.children[0].textContent, translation);
    const panel = shadow.children.find(node => node.children[0]?.children[1]?.textContent === '查看原圖');
    const toggle = panel.children[0].children[1];
    toggle.dispatchEvent(new Event('click'));
    assert.equal(layer.hidden, true);
    toggle.dispatchEvent(new Event('click'));
    assert.equal(layer.hidden, false);
    if (mode === 'manga-rtl') {
      const edit = panel.children.at(-1).children[1].children[0].children.at(-1);
      edit.dispatchEvent(new Event('click'));
      const editor = shadow.children.at(-1);
      editor.children[1].value = '修正した原文';
      editor.children.find(node => node.textContent === '只重翻這一格').dispatchEvent(new Event('click'));
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(requests[1].payload, {
        correction: { text: '修正した原文', vertical: true, mode: 'manga-rtl' },
        // v1.8.8: corrections persist keyed to this image's URL.
        imageKey: 'https://example.test/picture.png',
      });
      assert.equal(layer.children[0].children[0].textContent, '修正後的譯文');
      assert.equal(requests.length, 2, 'editing one bubble should not repeat OCR');
    }
  }
});
