/**
 * Feature-flag wiring test (Batch B / P0-5).
 *
 * The seven 功能開關 checkboxes used to be written to storage by the options
 * page and never read by any runtime path, so toggling them did nothing.
 * e2e.mjs proves the runtime behaviour for four of them (Q1–Q4). This test
 * pins the two background-side gates that are hard to observe from a page
 * (context menus, keyboard commands) plus the per-bundle isolation.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const dist = path.join(__dirname, '..', 'dist');
let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  if (!ok) failures++;
};

const read = (rel) => fs.readFileSync(path.join(dist, rel), 'utf8');
const count = (haystack, needle) => (haystack.match(new RegExp(needle, 'g')) || []).length;

// 1) Background gates
const bg = read('background.js');
check('background reads enableContextMenu', count(bg, 'enableContextMenu') >= 2);
check('background reads enableShortcuts', count(bg, 'enableShortcuts') >= 2);
check(
  'context-menu builder returns early when disabled',
  /enableContextMenu!==!1|enableContextMenu\s*!==\s*!1|!prefs\.enableContextMenu/.test(bg) ||
    /if\(!?\w*enableContextMenu/.test(bg)
);

// 2) Each content bundle reads ONLY its own flag and has a live change listener
const bundles = {
  'content/pdf.js': 'enablePdfTranslation',
  'content/video.js': 'enableVideoSubtitles',
  'content/epub.js': 'enableEpubTranslation',
  'content/input.js': 'enableInputTranslation',
};
const flags = Object.values(bundles);
for (const [file, flag] of Object.entries(bundles)) {
  const src = read(file);
  const own = count(src, flag);
  const others = flags.filter((f) => f !== flag).reduce((n, f) => n + count(src, f), 0);
  check(
    `${path.basename(file)} reads ${flag} only`,
    own >= 1 && others === 0,
    `own=${own}, others=${others}`
  );
  check(
    `${path.basename(file)} reacts to live flag changes`,
    /storage\.onChanged/.test(src) && /local/.test(src)
  );
}

// 3) Options page exposes and persists the shortcuts toggle
const optionsHtml = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'options', 'index.html'),
  'utf8'
);
const optionsTs = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'options', 'index.ts'),
  'utf8'
);
check(
  'options page has pref-enable-shortcuts checkbox',
  optionsHtml.includes('id="pref-enable-shortcuts"')
);
check(
  'options page saves prefs.enableShortcuts',
  optionsTs.includes('enableShortcuts: $<HTMLInputElement>') &&
    optionsTs.includes("'pref-enable-shortcuts'")
);

if (failures > 0) {
  console.error(`\nFAILED: ${failures} feature-flag check(s)`);
  process.exit(1);
}
console.log('\nPASS: feature-flag wiring (toggles are read, not just stored)');
