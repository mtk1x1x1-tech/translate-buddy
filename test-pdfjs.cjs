// Smoke test: bundled pdf.js initializes and can parse a minimal PDF
// Note: package.json has "type":"module", so copy the UMD bundle to .cjs
// for the test to force CommonJS evaluation.
const fs = require('fs');
const path = require('path');

const tmpCjs = path.join(__dirname, '.pdfjs-test-copy.cjs');
const tmpWorkerCjs = path.join(__dirname, '.pdfjs-test-worker.cjs');

function cleanup() {
  for (const f of [tmpCjs, tmpWorkerCjs]) {
    try { fs.unlinkSync(f); } catch { /* ignore */ }
  }
}

try {
  fs.copyFileSync(path.join(__dirname, 'dist/assets/pdf/pdf.min.js'), tmpCjs);
  fs.copyFileSync(path.join(__dirname, 'dist/assets/pdf/pdf.worker.min.js'), tmpWorkerCjs);

  const pdfjsLib = require(tmpCjs);
  // Node test uses the fake worker, which requires the worker script by path
  pdfjsLib.GlobalWorkerOptions.workerSrc = tmpWorkerCjs;

  // Minimal valid PDF: "Hello" via one text object (1 page)
  const minimalPdf = Buffer.from(
    `%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj
4 0 obj << /Length 44 >> stream
BT /F1 12 Tf 20 50 Td (Hello PDF) Tj ET
endstream endobj
5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj
trailer << /Root 1 0 R >>
%%EOF`,
    'latin1'
  );

  (async () => {
    const doc = await pdfjsLib.getDocument({ data: new Uint8Array(minimalPdf) }).promise;
    const page = await doc.getPage(1);
    const content = await page.getTextContent();
    const text = content.items.map(i => i.str).join(' ');
    console.log('pdfjs version:', pdfjsLib.version);
    console.log('pages:', doc.numPages);
    console.log('extracted text:', JSON.stringify(text));
    if (text.includes('Hello')) {
      console.log('PASS: pdf.js bundle works');
      cleanup();
      process.exit(0);
    } else {
      console.log('FAIL: unexpected text');
      cleanup();
      process.exit(1);
    }
  })().catch(e => {
    console.error('FAIL:', e.message);
    cleanup();
    process.exit(1);
  });
} catch (e) {
  console.error('FAIL:', e.message);
  cleanup();
  process.exit(1);
}