/**
 * DOM consistency check: every element id referenced by the built UI JS
 * must exist in the corresponding HTML.
 *
 * This catches the bug class where JS calls document.getElementById('x')
 * but the HTML only has class="x" (real incident: translate-btn-text,
 * which crashed applyToggleResult after a successful translation toggle).
 *
 * Handles minified code: the `$ = id => document.getElementById(id)` helper
 * gets renamed by esbuild, so we discover its minified name dynamically.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(__dirname, '..', 'dist');

// ---------- Manifest lint: prevent Chrome load-time warnings ----------
function lintManifest() {
  const manifest = JSON.parse(fs.readFileSync(path.join(dist, 'manifest.json'), 'utf8'));
  const problems = [];

  // optional_host_permissions are redundant (and warned about by Chrome)
  // when host_permissions already grants <all_urls>
  const hosts = manifest.host_permissions ?? [];
  if (hosts.includes('<all_urls>')) {
    const optional = manifest.optional_host_permissions ?? [];
    if (optional.length > 0) {
      problems.push(`optional_host_permissions redundant with <all_urls>: ${optional.join(', ')}`);
    }
  }

  // CSP must not contain blob: (MV3 rejects it at load time)
  const csp = manifest.content_security_policy?.extension_pages ?? '';
  if (csp.includes('blob:')) {
    problems.push(`extension_pages CSP contains blob: — Chrome rejects it`);
  }

  if (problems.length === 0) {
    console.log('PASS  manifest lint: no redundant permissions / invalid CSP');
  } else {
    console.log(`FAIL  manifest lint: ${problems.join(' | ')}`);
    failures++;
  }
}

const pairs = [
  { js: 'sidepanel/index.js', html: 'sidepanel/index.html' },
  { js: 'options/index.js', html: 'options/index.html' },
];

let failures = 0;

lintManifest();

for (const pair of pairs) {
  const js = fs.readFileSync(path.join(dist, pair.js), 'utf8');
  const html = fs.readFileSync(path.join(dist, pair.html), 'utf8');

  const idRefs = new Set();

  // 1. Direct document.getElementById("...") calls
  let m;
  const direct = /getElementById\("([\w-]+)"\)/g;
  while ((m = direct.exec(js)) !== null) idRefs.add(m[1]);

  // 2. Minified helper: <name>=<arg>=>document.getElementById(<arg>)
  //    (single-statement arrow; body may have casts, so match loosely)
  const helperMatch = js.match(/(\w+)\s*=\s*\w+\s*=>\s*document\.getElementById\(\s*\w+\s*\)/);
  if (helperMatch) {
    const helperName = helperMatch[1];
    const callPattern = new RegExp(`\\b${helperName}\\("([\\w-]+)"\\)`, 'g');
    while ((m = callPattern.exec(js)) !== null) idRefs.add(m[1]);
  }

  // Ids defined in the HTML
  const htmlIds = new Set();
  const idPattern = /\bid="([\w-]+)"/g;
  while ((m = idPattern.exec(html)) !== null) htmlIds.add(m[1]);

  const missing = [...idRefs].filter((id) => !htmlIds.has(id));
  const label = pair.js.split('/')[0];
  if (missing.length === 0) {
    console.log(`PASS  ${label}: all ${idRefs.size} referenced element ids exist in HTML`);
  } else {
    console.log(`FAIL  ${label}: JS references missing HTML ids: ${missing.join(', ')}`);
    failures++;
  }
}

console.log(failures === 0 ? 'DOM consistency OK' : `${failures} DOM consistency failure(s)`);
process.exit(failures === 0 ? 0 : 1);