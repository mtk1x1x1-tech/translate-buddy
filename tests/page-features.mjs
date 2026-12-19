import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import puppeteer from 'puppeteer';

const sent = [];
const prompts = [];
const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const part of req) chunks.push(part);
  const body = Buffer.concat(chunks).toString();
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.url.startsWith('/gtx')) {
    const q = new URLSearchParams(body).get('q');
    sent.push(q);
    const value = q.includes('broken') ? '數字消失' : '譯|' + q;
    res.end(JSON.stringify([[[value, q]], null, 'en']));
  } else if (req.url.endsWith('/chat/completions')) {
    const input = JSON.parse(body).messages[1].content;
    prompts.push(input);
    const text = input.startsWith('{') ? JSON.parse(input).text : input;
    res.end(JSON.stringify({ choices: [{ message: { content: '已翻譯|' + text } }] }));
  } else {
    res.setHeader('Content-Type', 'text/html');
    res.end('<main><p>Jane Smith arrived in Taipei.</p><p>Jane Smith called OpenAI.</p><p>There are 42 broken items.</p></main>');
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const dist = path.resolve('dist');
const browser = await puppeteer.launch({ headless: true, args: [
  `--disable-extensions-except=${dist}`, `--load-extension=${dist}`,
] });
try {
  const worker = await (await browser.waitForTarget(t => t.type() === 'service_worker')).worker();
  await worker.evaluate(async base => {
    const { preferences = {} } = await chrome.storage.local.get('preferences');
    await chrome.storage.local.set({ preferences: { ...preferences, fallbackEngines: ['user-test'],
      activeGlossaryId: null, pageCache: true, autoTerms: true,
      customEngines: [{ id: 'user-test', name: 'Fixture', protocol: 'custom' }],
      engineConfigs: { google: { endpoint: base + '/gtx' }, 'user-test': { endpoint: base + '/v1', batchSize: 1 } },
    } });
  }, base);
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  const start = (engine = 'google', displayMode = 'inline') => worker.evaluate(async opts => {
    const tab = (await chrome.tabs.query({})).find(t => t.url === opts.url);
    return chrome.tabs.sendMessage(tab.id, { type: 'TOGGLE_TRANSLATION', payload: {
      engine: opts.engine, displayMode: opts.displayMode, scope: 'main', aiContext: opts.engine !== 'google',
      sourceLang: 'en', targetLang: 'zh-TW',
    } });
  }, { url: page.url(), engine, displayMode });
  const cacheCount = () => worker.evaluate(async () =>
    Object.keys(await chrome.storage.local.get(null)).filter(k => k.startsWith('pageCache:')).length);
  const setGoogleEndpoint = (endpoint) => worker.evaluate(async endpoint => {
    const { preferences = {} } = await chrome.storage.local.get('preferences');
    const google = { ...(preferences.engineConfigs?.google ?? {}) };
    if (endpoint) google.endpoint = endpoint; else delete google.endpoint;
    await chrome.storage.local.set({
      preferences: { ...preferences, engineConfigs: { ...(preferences.engineConfigs ?? {}), google } },
    });
  }, endpoint);
  const done = () => page.waitForFunction(() => document.querySelectorAll('p[data-it-translated=true]').length === 3);
  await page.goto(base);
  await start();
  await done();
  assert(sent.every(q => !q.includes('Jane Smith') && !q.includes('OpenAI')));
  assert.match(await page.$eval('p [data-it-translation-node]', el => el.textContent), /Jane Smith/);
  assert.match(await page.$eval('p:last-child [data-it-translation-node]', el => el.textContent), /已翻譯.*42/);
  assert.equal(await cacheCount(), 2);
  sent.length = 0;
  await page.reload();
  await start();
  await done();
  assert(sent.length && sent.every(q => q.includes('broken')), 'only the rejected primary should be retried');
  console.log('PASS terminology, number-loss recovery, persisted cache and fallback isolation');
  prompts.length = 0;
  await page.reload();
  await start('user-test');
  await done();
  assert.match(JSON.parse(prompts[1]).reference, /已翻譯.*Taipei/);
  console.log('PASS earlier translation available to the next AI request');

  const before = await cacheCount();
  sent.length = 0;
  // Discord is https: point Google at its default public URL and fulfill the
  // request inside Puppeteer, so the page's direct fetch path runs (a page
  // cannot fetch the loopback HTTP mock — Private Network Access blocks it).
  await setGoogleEndpoint(undefined);
  await page.setRequestInterception(true);
  let fixture = `<nav>private channel</nav>
      <main><h3>PrivateName</h3><div id="message-content-1">First public sentence.
      <span class="mention_x">PrivateMention</span><code>privateCode</code></div>
      <div id="message-content-2">Keep this unchanged.</div><div contenteditable="true">PrivateDraft</div></main>`;
  page.on('request', r => {
    if (r.isNavigationRequest()) return r.respond({ contentType: 'text/html', body: fixture });
    if (r.url().startsWith('https://translate.googleapis.com/translate_a/single')) {
      const q = new URLSearchParams(r.postData() || '').get('q') ?? '';
      sent.push(q);
      const out = q.split('\n').map(line => '譯|' + line.replace(/[\uE000-\uF8FF]/g, '')).join('\n');
      const body = JSON.stringify([[[out, q, '', []]], null, 'en']);
      return setTimeout(() => r.respond({
        status: 200, contentType: 'application/json',
        headers: { 'Access-Control-Allow-Origin': '*' }, body,
      }), 10);
    }
    return r.url().startsWith(base) ? r.continue() : r.abort();
  });
  await page.goto('https://discord.com/channels/fixture/chat');
  await start('google', 'replace');
  await page.waitForSelector('#message-content-2[data-it-translated=true]');
  await page.waitForSelector('#message-content-1[data-it-translated=true]');
  // Discord chat messages are grouped into ONE newline-joined Google request
  // instead of one request per message; replace mode still swaps a single-node
  // message in place.
  assert.equal(sent.length, 1, 'initial Discord messages should share one batched request');
  assert.equal(sent[0], 'First public sentence.\nKeep this unchanged.');
  assert.match(await page.$eval('#message-content-2', el => el.textContent), /^譯\|Keep this unchanged\./);
  assert.match(await page.$eval('#message-content-1', el => el.childNodes[0].data), /^譯\|First public sentence\./);
  await page.evaluate(() => {
    document.querySelector('#message-content-1').firstChild.data = 'Edited public sentence.';
    document.querySelector('main').insertAdjacentHTML('beforeend', '<div id="message-content-3">Another incoming sentence.</div>');
  });
  await page.waitForSelector('#message-content-3[data-it-translated=true]');
  await page.waitForFunction(() => document.querySelector('#message-content-1').textContent.includes('譯|') &&
    document.querySelector('#message-content-1').textContent.includes('Edited'));
  assert.equal(sent.length, 2, 'edited and newly inserted messages should batch together');
  assert.equal(sent[1], 'Edited public sentence.\nAnother incoming sentence.');
  await page.evaluate(() => document.querySelector('#message-content-3').remove());
  await page.waitForFunction(() => document.querySelectorAll('[data-it-translated=true]').length === 2);
  assert(!sent.some(q => /private/i.test(q)));
  assert.equal(sent.filter(q => q.includes('unchanged')).length, 1);
  assert.equal(await cacheCount(), before);
  await start('google', 'replace');
  await page.waitForFunction(() => !document.body.textContent.includes('譯|'));
  assert.match(await page.$eval('#message-content-1', el => el.textContent), /Edited public sentence/);
  // Burst: 20 rendered messages must collapse into a few newline-joined Google
  // requests (at most ceil(20/8) plus scheduling slack), never 20 requests.
  sent.length = 0;
  fixture = `<main>${Array.from({ length: 20 }, (_, i) =>
    `<div id="message-content-b${i}">Burst message number ${i} with enough words.</div>`).join('')}</main>`;
  await page.goto('https://discord.com/channels/fixture/burst');
  await start('google', 'replace');
  await page.waitForFunction(() => {
    const nodes = [...document.querySelectorAll('[id^="message-content-b"]')];
    return nodes.length === 20 && nodes.every(el => el.getAttribute('data-it-translated') === 'true');
  });
  assert(sent.length <= 4, `20 Discord messages should batch into <=4 requests, got ${sent.length}`);
  const burstLines = sent.flatMap(q => q.split('\n'));
  assert.equal(burstLines.length, 20);
  for (let i = 0; i < 20; i++) {
    assert(burstLines.some(line => line.startsWith(`Burst message number ${i} `)), `message ${i} missing from batch`);
  }
  sent.length = 0;
  fixture = `<main><div id="message-content-9">Chat comes later.</div></main>
    <nav id="channels"><h3 role="button" aria-expanded="true"><span class="name_ab">Important Stuff</span></h3>
    <a href="/channels/1/2"><svg></svg><div class="channelName_ab">color-roles</div></a>
    <div class="name_ab">PrivateVoiceMember</div></nav>
    <nav><div class="channelName_ab">PrivateDM</div></nav>`;
  await page.goto('https://discord.com/channels/fixture/menu');
  await start('google', 'replace');
  await page.waitForSelector('.channelName_ab[data-it-translated=true]');
  await page.waitForSelector('#message-content-9[data-it-translated=true]');
  assert.deepEqual(sent, ['Important Stuff\ncolor roles', 'Chat comes later.']);
  assert.equal(await page.$eval('#channels a', el => el.textContent), '譯|color roles');
  await page.evaluate(() => document.querySelector('#channels').insertAdjacentHTML('beforeend',
    '<div class="channelName_ab" id="new-channel">build-archive</div>'));
  await page.waitForSelector('#new-channel[data-it-translated=true]');
  await start('google', 'replace');
  await page.waitForFunction(() => !document.body.textContent.includes('譯|'));
  assert.equal(await page.$eval('#channels a[href="/channels/1/2"] svg', el => el.parentElement.textContent), 'color-roles');
  assert.equal(await page.$eval('h3[aria-expanded=true]', el => el.textContent), 'Important Stuff');
  await setGoogleEndpoint(base + '/gtx');
  console.log('PASS Discord filtering, chat batching, incremental changes, restore and persistent-cache exclusion');

  for (const [host, attr] of [
    ['github.com', 'class="markdown-body"'], ['www.reddit.com', 'slot="text-body"'],
    ['x.com', 'data-testid="tweetText"'], ['www.youtube.com', 'id="content-text"'],
    ['kakuyomu.jp', 'class="widget-episodeBody"'],
  ]) {
    sent.length = 0;
    fixture = `<main><p>Skip this toolbar.</p><div ${attr}>Translate this article.<code>skipCode</code></div></main>`;
    await page.goto(`https://${host}/fixture`);
    await start();
    await page.waitForSelector('main div[data-it-translated=true]');
    assert.equal(sent.length, 1, host);
    assert.match(sent[0], /Translate this article/);
    assert.doesNotMatch(sent[0], /skip/i);
  }
  console.log('PASS GitHub, Reddit, X, YouTube and novel site scope rules');
} finally {
  await browser.close();
  server.close();
}
