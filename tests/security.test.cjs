// Security regression tests (no framework; plain node asserts)
// Focus: escapeHtml must be safe in BOTH element-content and attribute
// contexts — the attribute case was a real XSS finding (SECURITY-AUDIT.md F-1).
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

// Bundle the shared utils (TS) to a temp cjs for testing
const tmp = path.join(__dirname, '.utils-test-bundle.cjs');
execSync(
  `npx esbuild src/shared/utils/index.ts --bundle --format=cjs --platform=node --outfile="${tmp}"`,
  { cwd: path.join(__dirname, '..'), stdio: 'pipe' }
);

try {
  const { escapeHtml } = require(tmp);

  // 1. Element-content contexts
  assert.strictEqual(escapeHtml('<script>alert(1)</script>'), '&lt;script&gt;alert(1)&lt;/script&gt;');
  assert.strictEqual(escapeHtml('a & b'), 'a &amp; b');

  // 2. Attribute contexts — quotes MUST be escaped (regression for F-1)
  assert.strictEqual(escapeHtml('x" onfocus="alert(1)'), 'x&quot; onfocus=&quot;alert(1)');
  assert.strictEqual(escapeHtml("x' onmouseover='alert(1)"), 'x&#39; onmouseover=&#39;alert(1)');

  // 3. Simulate the real sink from options glossary table
  const entry = '" onfocus="alert(1)" autofocus="';
  const html = `<input type="text" value="${escapeHtml(entry)}">`;
  assert.strictEqual(html.includes('" onfocus'), false, 'attribute breakout still possible!');
  assert.strictEqual(html, '<input type="text" value="&quot; onfocus=&quot;alert(1)&quot; autofocus=&quot;">');

  // 4. Normal text passes through unharmed
  assert.strictEqual(escapeHtml('Hello 世界 123'), 'Hello 世界 123');

  // 5. PDF panel error sink (content context) stays safe
  const msg = '<img src=x onerror=alert(1)>';
  assert.ok(!`<div>${escapeHtml(msg)}</div>`.includes('<img'));

  // 6. MV3 service worker must not reach for DOM tree APIs (P0-1 regression:
  //    DOMParser/NodeFilter do not exist in a service worker).
  const bgBundle = fs.readFileSync(path.join(__dirname, '..', 'dist', 'background.js'), 'utf8');
  assert.ok(!/createTreeWalker|NodeFilter/.test(bgBundle), 'DOM tree API leaked into the MV3 service worker');

  console.log('PASS: all security regression tests passed (6/6)');
  process.exit(0);
} catch (e) {
  console.error('FAIL:', e.message);
  process.exit(1);
} finally {
  try { fs.unlinkSync(tmp); } catch { /* ignore */ }
}