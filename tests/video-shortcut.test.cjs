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

function fakeNode() {
  return {
    style: {
      cssText: '',
      set values(value) { this._values = value; },
      setProperty(name, value, priority) {
        this.applied ??= {};
        this.applied[name] = { value, priority };
      },
      removeProperty() {},
    },
    children: [],
    attributes: {},
    append(child) { this.children.push(child); },
    setAttribute(name, value) { this.attributes[name] = value; },
    addEventListener() {},
    remove() { this.removed = true; },
    parentElement: null,
  };
}

test('hovering a video shows the translate button beside it', () => {
  const listeners = {};
  const host = fakeNode();
  let attachedShadow;
  host.attachShadow = () => (attachedShadow ??= { append() {} });
  const documentElement = { appended: [], append(node) { this.appended.push(node); } };
  const videos = [{
    isConnected: true,
    getBoundingClientRect: () => ({ left: 100, top: 50, right: 500, bottom: 300, width: 400, height: 250 }),
  }];
  const document = {
    createElement: tag => (tag === 'div' ? host : fakeNode()),
    querySelectorAll: () => videos,
    addEventListener: (type, fn) => { listeners[type] = fn; },
    documentElement,
    fullscreenElement: null,
  };
  const { installVideoShortcut } = load('src/content/video-shortcut.ts', {
    runtime: { getURL: () => 'chrome-extension://test/assets/icons/icon32.png' },
  }, {
    document,
    window: { addEventListener: (type, fn) => { listeners[type] = fn; } },
    innerWidth: 1024,
    innerHeight: 768,
  });

  installVideoShortcut(() => {});
  listeners.pointerover({ target: {}, clientX: 200, clientY: 100 });
  assert.ok(documentElement.appended.includes(host), 'button host is attached to the page');
  assert.deepEqual(host.style.applied.left, { value: '460px', priority: 'important' });
  assert.deepEqual(host.style.applied.top, { value: '56px', priority: 'important' });
});

test('moving off the video hides the button and clearing the pointer does not show it', () => {
  const listeners = {};
  const host = fakeNode();
  host.attachShadow = () => ({ append() {} });
  const documentElement = { append() {} };
  const videos = [{
    isConnected: true,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 400, bottom: 300, width: 400, height: 300 }),
  }];
  const document = {
    createElement: () => host,
    querySelectorAll: () => videos,
    addEventListener: (type, fn) => { listeners[type] = fn; },
    documentElement,
    fullscreenElement: null,
  };
  const { installVideoShortcut } = load('src/content/video-shortcut.ts', {
    runtime: { getURL: () => '' },
  }, {
    document,
    window: { addEventListener() {} },
    innerWidth: 1024,
    innerHeight: 768,
  });
  installVideoShortcut(() => {});
  listeners.pointerover({ target: {}, clientX: 200, clientY: 100 });
  assert.equal(host.removed, undefined);
  listeners.pointerover({ target: {}, clientX: 900, clientY: 700 });
  assert.equal(host.removed, true, 'pointer away from the video removes the button');
});
