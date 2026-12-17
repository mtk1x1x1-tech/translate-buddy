const assert = require('node:assert/strict');
const test = require('node:test');
const { buildSync } = require('esbuild');
const bundle = buildSync({
  entryPoints: ['src/shared/translation-lane.ts'], bundle: true, platform: 'node', write: false,
});
const mod = { exports: {} };
new Function('module', bundle.outputFiles[0].text)(mod);
const { TranslationLane } = mod.exports;

test('visible duplicate promotes queued prefetch without sending it twice', async () => {
  const lane = new TranslationLane();
  const started = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const jobs = Array.from({ length: 4 }, (_, i) => lane.run(String(i), 1, 1, () => gate));
  const run = (key, priority) => lane.run(key, priority, 1, async () => started.push(key));
  const page = run('page', 1);
  const video = run('video', 2);
  assert.equal(video, run('video', 0));
  release();
  await Promise.all([...jobs, page, video]);
  assert.deepEqual(started, ['video', 'page']);
});

test('429 reduces batch and concurrency; fast results recover within user cap', async () => {
  const lane = new TranslationLane();
  await assert.rejects(lane.run('bad', 1, 8, async () => { throw { code: 'RATE_LIMITED' }; }));
  assert.equal(lane.size(8), 4);
  let active = 0, peak = 0;
  await Promise.all(Array.from({ length: 4 }, (_, i) => lane.run(String(i), 1, 4, async () => {
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
  })));
  assert.equal(peak, 2);
  assert.equal(lane.size(8), 5);
  assert.equal(lane.size(3), 3);
});
