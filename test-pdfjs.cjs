/**
 * pdf.js bundling check (round 4, item 1).
 *
 * The old build hand-copied `assets/pdf/pdf.min.js` + `pdf.worker.min.js` and
 * never refreshed them: `npm install pdfjs-dist@latest` changed nothing in the
 * shipped extension, and the copy shipped on 3.11.174 — the affected range of
 * CVE-2024-4367 (arbitrary JS execution when opening a malicious PDF).
 *
 * Now the main module is bundled into content/pdf.js and the worker is copied
 * from the installed package at build time. pdf.js refuses to run when the two
 * sides disagree, so assert they agree and that neither file is the old build.
 * The real parse path (open a PDF, extract text, translate) is covered by the
 * e2e "P" test, which loads an actual PDF file.
 */
const fs = require('fs');
const path = require('path');

const root = __dirname;
const worker = path.join(root, 'dist/assets/pdf/pdf.worker.min.mjs');
const content = path.join(root, 'dist/content/pdf.js');

function read(file) {
  if (!fs.existsSync(file)) throw new Error(`missing: ${path.relative(root, file)}`);
  return fs.readFileSync(file, 'utf8');
}

const versionOf = (text) => {
  const found = [...text.matchAll(/["']?(\d+\.\d+\.\d+)["']?/g)].map((m) => m[1]);
  const versions = [...new Set(found)];
  if (versions.length !== 1) throw new Error(`expected one version, found: ${versions.join(', ')}`);
  return versions[0];
};

const workerText = read(worker);
const contentText = read(content);
const workerVersion = versionOf(workerText);
const contentVersion = versionOf(contentText);

if (workerVersion !== contentVersion) {
  throw new Error(`pdf.js main (${contentVersion}) and worker (${workerVersion}) versions differ — the worker must be copied from the same install`);
}
if (workerVersion.startsWith('3.11.174') || contentText.includes('3.11.174')) {
  throw new Error('a stale 3.11.174 pdf.js copy is still being shipped (CVE-2024-4367)');
}
// The worker must be reachable from the page: content/pdf.js has to reference
// the path it copies to, or pdf.js cannot spawn its worker.
if (!contentText.includes('assets/pdf/pdf.worker.min.mjs')) {
  throw new Error('content/pdf.js does not point at the copied worker file');
}

const obsolete = ['dist/assets/pdf/pdf.min.js', 'dist/assets/pdf/pdf.worker.min.js']
  .map((p) => path.join(root, p))
  .filter((p) => fs.existsSync(p));
if (obsolete.length) {
  throw new Error(`obsolete pdf.js build files present: ${obsolete.map((p) => path.basename(p)).join(', ')}`);
}

console.log(`PASS: pdf.js main+worker both ${workerVersion}, worker wired up`);