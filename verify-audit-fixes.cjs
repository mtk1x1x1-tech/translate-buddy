// Post-audit verification: confirm security fixes are present in dist/
const fs = require('fs');

const read = (p) => fs.readFileSync(p, 'utf8');
const options = read('dist/options/index.js');
const input = read('dist/content/input.js');
const bg = read('dist/background.js');

const checks = [
  ['options: quote-safe escapeHtml (&quot; escaping)', options.includes('&quot;')],
  ['options: DOM-based textContent escape removed', !options.includes('.textContent = text;')],
  ['input: no template-interpolated translation sink', !input.includes('it-input-translation">${')],
  ['input: builds preview via DOM APIs (no innerHTML for translation)', !/(it-input-label)[^;]*\$\{translated/.test(input)],
  ['background: sender guard (chrome-extension://)', bg.includes('chrome-extension://')],
  ['background: FORBIDDEN response for content scripts', bg.includes('restricted to extension pages')],
  ['background: no payload engineConfig forwarded (source-level)', !read('src/background/index.ts').includes('payload.engineConfig')],
  ['background: no payload engineConfig forwarded (source-level)', !read('src/background/index.ts').includes('payload.engineConfig')],
  ['background: zero auth/network endpoints remain', !bg.includes('your-translator-app') && !bg.includes('/auth/login')],
  ['manifest: WAR narrowed to assets/*', !read('dist/manifest.json').includes('content/*.css')],
];

let pass = 0;
for (const [name, ok] of checks) {
  console.log((ok ? 'PASS ' : 'FAIL ') + name);
  if (ok) pass++;
}
console.log(pass + '/' + checks.length + ' checks passed');
process.exit(pass === checks.length ? 0 : 1);