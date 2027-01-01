/**
 * esbuild configuration for Immersive Translator Chrome Extension (MV3)
 * Builds background, content scripts, sidepanel, and options pages
 */

import { build, context } from 'esbuild';
import { copyFileSync, mkdirSync, existsSync, readdirSync, statSync, readFileSync } from 'fs';
import { join, resolve, extname, basename } from 'path';
import fs from 'fs';

// Read version directly from package.json (process.env.npm_package_version
// is only set by npm scripts, not by `node build.js` — this previously left
// the built manifest stuck at an old version).
const pkgVersion = JSON.parse(readFileSync(resolve('package.json'), 'utf8')).version;

const isProduction = process.argv.includes('--production');
const isWatch = process.argv.includes('--watch');

const outDir = resolve('dist');
const srcDir = resolve('src');
const publicDir = resolve('public');
const assetsDir = resolve('assets');

// Ensure output directories exist
[outDir, join(outDir, 'content'), join(outDir, 'sidepanel'), join(outDir, 'options'), join(outDir, 'assets')].forEach(dir => {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
});

// Copy static assets
function copyAssets() {
  // Copy public files
  if (existsSync(publicDir)) {
    copyDir(publicDir, outDir);
  }
  // Copy assets (icons, bundled pdf.js — paths must match content/pdf.ts loader)
  if (existsSync(assetsDir)) {
    copyDir(assetsDir, join(outDir, 'assets'));
  }
  const ocrDir = join(outDir, 'ocr');
  mkdirSync(ocrDir, { recursive: true });
  // pdf.js worker: kept as a file (pdf.js needs a real URL to spawn its
  // worker) and copied from the installed package, so the shipped version can
  // never drift below the dependency again.
  const pdfDir = join(outDir, 'assets', 'pdf');
  mkdirSync(pdfDir, { recursive: true });
  copyFileSync(resolve('node_modules', 'pdfjs-dist/build/pdf.worker.min.mjs'), join(pdfDir, 'pdf.worker.min.mjs'));
  for (const [source, name] of [
    ['tesseract.js/dist', 'worker.min.js'],
    ['tesseract.js-core', 'tesseract-core-lstm.wasm.js'],
    ['tesseract.js-core', 'tesseract-core-simd-lstm.wasm.js'],
    ['tesseract.js-core', 'tesseract-core-relaxedsimd-lstm.wasm.js'],
    ['tesseract.js-core', 'LICENSE'],
    ['onnxruntime-web/dist', 'ort.wasm.min.js'],
    ['onnxruntime-web/dist', 'ort-wasm-simd-threaded.mjs'],
    ['onnxruntime-web/dist', 'ort-wasm-simd-threaded.wasm'],
    // WebGPU execution provider: used only by the optional GPU detector iframe.
    // This ORT build loads the `asyncify` wasm variant, not `jsep`.
    ['onnxruntime-web/dist', 'ort.webgpu.min.js'],
    ['onnxruntime-web/dist', 'ort-wasm-simd-threaded.asyncify.mjs'],
    ['onnxruntime-web/dist', 'ort-wasm-simd-threaded.asyncify.wasm'],
  ]) {
    copyFileSync(resolve('node_modules', source, name), join(ocrDir, name));
  }
  copyFileSync(join(srcDir, 'ocr/index.html'), join(ocrDir, 'index.html'));
  mkdirSync(join(ocrDir, 'gpu'), { recursive: true });
  copyFileSync(join(srcDir, 'ocr/gpu/index.html'), join(ocrDir, 'gpu/index.html'));
  copyFileSync(join(srcDir, 'ocr/yolo26n.onnx'), join(ocrDir, 'yolo26n.onnx'));
  copyFileSync(join(srcDir, 'ocr/MODEL-NOTICE.txt'), join(ocrDir, 'MODEL-NOTICE.txt'));
  // TinyASR（可選的本機語音辨識）：WASM 引擎隨擴充功能打包；語言包與
  // Silero VAD 執行期從 huggingface.co 下載並快取（見 src/asr/engine.ts）。
  copyFileSync(join(srcDir, 'asr/tinyasr.wasm'), join(ocrDir, 'tinyasr.wasm'));
  copyFileSync(join(srcDir, 'asr/MODEL-NOTICE.txt'), join(ocrDir, 'ASR-MODEL-NOTICE.txt'));
  // Old build layout: pdf.js main+worker were hand-copied into assets/pdf and
  // never refreshed. Delete leftovers so a stale dist cannot ship the
  // vulnerable 3.11.174 copy (CVE-2024-4367).
  for (const stale of ['pdf.min.js', 'pdf.worker.min.js']) {
    const stalePath = join(pdfDir, stale);
    if (existsSync(stalePath)) fs.unlinkSync(stalePath);
  }
}

function copyDir(src, dest) {
  if (!existsSync(dest)) mkdirSync(dest, { recursive: true });
  for (const entry of readdirSync(src)) {
    const srcPath = join(src, entry);
    const destPath = join(dest, entry);
    if (statSync(srcPath).isDirectory()) {
      copyDir(srcPath, destPath);
    } else {
      copyFileSync(srcPath, destPath);
    }
  }
}

// Entry points
const entries = {
  'background': join(srcDir, 'background/index.ts'),
  'content/page': join(srcDir, 'content/page.ts'),
  'content/pdf': join(srcDir, 'content/pdf.ts'),
  'content/video': join(srcDir, 'content/video.ts'),
  'content/epub': join(srcDir, 'content/epub.ts'),
  'content/input': join(srcDir, 'content/input.ts'),
  'content/image': join(srcDir, 'content/image.ts'),
  'ocr/index': join(srcDir, 'ocr/index.ts'),
  'sidepanel/index': join(srcDir, 'sidepanel/index.ts'),
  'options/index': join(srcDir, 'options/index.ts'),
};

// Copy HTML + CSS alongside built JS
function copyUiAssets() {
  const uiFiles = [
    { from: join(srcDir, 'sidepanel'), files: ['index.html', 'index.css'], to: join(outDir, 'sidepanel') },
    { from: join(srcDir, 'options'), files: ['index.html', 'index.css'], to: join(outDir, 'options') },
    { from: join(srcDir, 'content'), files: ['page.css', 'pdf.css', 'video.css', 'epub.css'], to: join(outDir, 'content') },
  ];
  for (const { from, files, to } of uiFiles) {
    if (!existsSync(to)) mkdirSync(to, { recursive: true });
    for (const file of files) {
      const src = join(from, file);
      if (existsSync(src)) copyFileSync(src, join(to, file));
    }
  }
}

const sharedOptions = {
  bundle: true,
  target: 'chrome100',
  platform: 'browser',
  splitting: false,
  sourcemap: isProduction ? false : 'inline',
  sourcesContent: !isProduction,
  minify: isProduction,
  treeShaking: true,
  legalComments: 'none',
  define: {
    'process.env.NODE_ENV': isProduction ? '"production"' : '"development"',
    'process.env.EXTENSION_VERSION': `"${process.env.npm_package_version || '1.0.0'}"`,
  },
  loader: {
    '.png': 'file',
    '.jpg': 'file',
    '.svg': 'file',
    '.woff': 'file',
    '.woff2': 'file',
  },
  banner: {
    js: '// 翻譯小助手 - Built with esbuild',
  },
  alias: {
    // pdfjs-dist ships a large dev build at its package root; the min build is
    // what we want inside the PDF content script.
    'pdfjs-dist': 'pdfjs-dist/build/pdf.min.mjs',
  },
};

async function buildAll() {
  copyAssets();
  copyUiAssets();

  // CRITICAL: content scripts MUST be IIFE. All content scripts of one
  // extension share a single isolated world per frame — top-level function
  // declarations from separate ESM bundles would collide and silently
  // overwrite each other (this caused the "toggle does nothing" bug).
  await Promise.all([
    // Background: module service worker (needs ESM for static imports)
    build({
      entryPoints: { background: entries.background },
      outdir: outDir,
      format: 'esm',
      ...sharedOptions,
    }),
    // Content scripts: isolated worlds — IIFE, zero global leakage
    build({
      entryPoints: {
        'content/page': entries['content/page'],
        'content/pdf': entries['content/pdf'],
        'content/video': entries['content/video'],
        'content/epub': entries['content/epub'],
        'content/input': entries['content/input'],
        'content/image': entries['content/image'],
      },
      outdir: outDir,
      format: 'iife',
      ...sharedOptions,
    }),
    // UI pages: loaded via classic <script src> — IIFE
    build({
      entryPoints: {
        'sidepanel/index': entries['sidepanel/index'],
        'options/index': entries['options/index'],
        'ocr/index': entries['ocr/index'],
        'ocr/gpu/index': join(srcDir, 'ocr/gpu/index.ts'),
        // TinyASR worker：獨立 IIFE，offscreen 页面用 new Worker 載入。
        'ocr/asr-worker': join(srcDir, 'asr/worker.ts'),
      },
      outdir: outDir,
      format: 'iife',
      ...sharedOptions,
    }),
  ]).catch((e) => {
    console.error(e);
    process.exit(1);
  });

  // Generate manifest.json in dist
  generateManifest();

  console.log(`Build ${isProduction ? 'production' : 'development'} complete!`);
}

function generateManifest() {
    const manifest = {
    name: "翻譯小助手",
    short_name: "翻譯小助手",
    version: pkgVersion,
    manifest_version: 3,
    description: "翻譯小助手 — Bilingual webpage translation with PDF, video subtitles, EPUB and custom glossaries.",
    default_locale: "zh_CN",
    icons: {
      "16": "assets/icons/icon16.png",
      "32": "assets/icons/icon32.png",
      "48": "assets/icons/icon48.png",
      "128": "assets/icons/icon128.png"
    },
    action: {
      default_popup: "sidepanel/index.html",
      default_title: "翻譯小助手",
      default_icon: {
        "16": "assets/icons/icon16.png",
        "32": "assets/icons/icon32.png",
        "48": "assets/icons/icon48.png",
        "128": "assets/icons/icon128.png"
      }
    },
    side_panel: {
      default_path: "sidepanel/index.html"
    },
    background: {
      service_worker: "background.js",
      type: "module"
    },
    content_scripts: [
      {
        matches: ["<all_urls>"],
        js: ["content/page.js"],
        css: ["content/page.css"],
        run_at: "document_idle",
        all_frames: true,
        match_about_blank: true
      },
      {
        matches: ["*://*/*.pdf"],
        js: ["content/pdf.js"],
        css: ["content/pdf.css"],
        run_at: "document_idle",
        all_frames: false
      },
      {
        // Video subtitles run everywhere so "自動適配字幕" can offer the
        // shortcut on any HTML5 video; without it the script only reacts to
        // the pointer hovering an actual <video>.
        matches: ["<all_urls>"],
        js: ["content/video.js"],
        css: ["content/video.css"],
        run_at: "document_idle",
        all_frames: true
      },
      {
        matches: ["*://*/*.epub", "*://*/*.epub*"],
        js: ["content/epub.js"],
        css: ["content/epub.css"],
        run_at: "document_idle",
        all_frames: false
      },
      {
        matches: ["<all_urls>"],
        js: ["content/input.js"],
        run_at: "document_idle",
        all_frames: true
      }
    ],
    options_page: "options/index.html",
    commands: {
      toggleTranslation: {
        suggested_key: { default: "Alt+Q" },
        description: "Toggle page translation"
      },
      openSidePanel: {
        suggested_key: { default: "Alt+P" },
        description: "Open side panel"
      },
      openOptions: {
        suggested_key: { default: "Alt+O" },
        description: "Open settings"
      },
      translateManga: {
        suggested_key: { default: "Alt+M" },
        description: "Translate manga on this page"
      }
    },
    // Cross-origin isolation is what unlocks SharedArrayBuffer, and with it the
    // multi-threaded ONNX runtime used by the manga detector and by CharSpot.
    cross_origin_embedder_policy: { value: "require-corp" },
    cross_origin_opener_policy: { value: "same-origin" },
    permissions: [
      "storage",
      "activeTab",
      "scripting",
      "sidePanel",
      "contextMenus",
      "downloads",
      "offscreen"
    ],
    host_permissions: [
      "<all_urls>"
    ],
    web_accessible_resources: [
      {
        // Only pdf.js bundle needs to be loadable from web pages
        // (loaded via injectScript). CSS is injected via manifest/JS, icons
        // via manifest — neither needs web accessibility.
        resources: ["assets/*"],
        matches: ["<all_urls>"]
      }
    ],
    content_security_policy: {
      extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'; worker-src 'self';"
    }
  };

  const manifestPath = join(outDir, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
}

if (isWatch) {
  // Watch mode: three contexts matching the production split
  const devOptions = {
    ...sharedOptions,
    sourcemap: 'inline',
    sourcesContent: true,
    minify: false,
    define: {
      'process.env.NODE_ENV': '"development"',
      'process.env.EXTENSION_VERSION': `"${pkgVersion}"`,
    },
    plugins: [{
      name: 'watch-copy',
      setup(b) {
        b.onEnd((result) => {
          if (result.errors.length === 0) {
            copyAssets();
            copyUiAssets();
            generateManifest();
            console.log('[watch] Rebuilt successfully');
          }
        });
      },
    }],
  };

  await Promise.all([
    context({
      entryPoints: { background: entries.background },
      outdir: outDir,
      format: 'esm',
      ...devOptions,
    }).then((c) => c.watch()),
    context({
      entryPoints: {
        'content/page': entries['content/page'],
        'content/pdf': entries['content/pdf'],
        'content/video': entries['content/video'],
        'content/epub': entries['content/epub'],
        'content/input': entries['content/input'],
        'content/image': entries['content/image'],
      },
      outdir: outDir,
      format: 'iife',
      ...devOptions,
    }).then((c) => c.watch()),
    context({
      entryPoints: {
        'sidepanel/index': entries['sidepanel/index'],
        'options/index': entries['options/index'],
        'ocr/index': entries['ocr/index'],
        'ocr/gpu/index': join(srcDir, 'ocr/gpu/index.ts'),
        'ocr/asr-worker': join(srcDir, 'asr/worker.ts'),
      },
      outdir: outDir,
      format: 'iife',
      ...devOptions,
    }).then((c) => c.watch()),
  ]);
  console.log('Watching for changes...');
} else {
  await buildAll();
}
