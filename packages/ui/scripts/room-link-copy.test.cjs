const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const vue = require('vue');
const { parse } = require('@vue/compiler-sfc');

function component(path, imports = {}) {
  const { descriptor } = parse(fs.readFileSync(require.resolve(path), 'utf8'));
  const code = ts.transpileModule(descriptor.script.content, {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText;
  const exports = {};
  new Function('require', 'exports', code)((id) => {
    if (id === 'vue') return vue;
    return imports[id] || {};
  }, exports);
  return exports.default;
}

const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');

function restore(name, descriptor) {
  if (descriptor) Object.defineProperty(globalThis, name, descriptor);
  else delete globalThis[name];
}

afterEach(() => {
  restore('navigator', originalNavigator);
  restore('window', originalWindow);
});

function setNavigator(value) {
  Object.defineProperty(globalThis, 'navigator', { value, configurable: true, writable: true });
}

function startPanel() {
  const messages = [];
  const options = component('../src/components/view/panels/StartPanel.vue', {
    'vue-i18n': { useI18n: () => ({ t: (key) => key, locale: vue.ref('en') }) },
    '@/router/paths': require('../src/router/paths.js'),
    '@/store': { useStore: () => ({ state: { profile: null } }) },
    '@/api/socket': { socket: { emit() {} } },
    '@/helpers/event-bus': { default: { emit: (event, message) => messages.push([event, message]) } },
  });
  Object.defineProperty(globalThis, 'window', {
    value: { location: { href: 'https://avalon-game.com/ru/room/Game-ID/' } },
    configurable: true,
    writable: true,
  });
  const state = options.setup({ roomState: vue.reactive({ roomID: 'Game-ID', players: [], stage: 'created' }) });
  return { state, messages };
}

function pendingClipboard() {
  const clipboard = { calls: [] };
  clipboard.writeText = (text) =>
    new Promise((resolve, reject) => {
      clipboard.calls.push(text);
      clipboard.resolve = resolve;
      clipboard.reject = reject;
    });
  return clipboard;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test('copy link shows success only after the clipboard write resolves', async () => {
  const { state, messages } = startPanel();
  const clipboard = pendingClipboard();
  setNavigator({ clipboard });

  const copying = state.onCopyClick();
  await flush();
  assert.deepEqual(clipboard.calls, ['https://avalon-game.com/room/Game-ID/']);
  assert.deepEqual(messages, []);

  clipboard.resolve();
  await copying;
  assert.deepEqual(messages, [['infoMessage', 'infoMessage.linkCopied']]);
});

test('copy link shows an error when the clipboard write is rejected', async () => {
  const { state, messages } = startPanel();
  const clipboard = pendingClipboard();
  setNavigator({ clipboard });

  const copying = state.onCopyClick();
  await flush();
  assert.deepEqual(messages, []);

  clipboard.reject(new DOMException('Write permission denied', 'NotAllowedError'));
  await copying;
  assert.deepEqual(messages, [['infoMessage', 'infoMessage.linkCopyFailed']]);
});

test('copy link shows an error when the Clipboard API is unavailable', async () => {
  const { state, messages } = startPanel();
  setNavigator({});

  await state.onCopyClick();
  assert.deepEqual(messages, [['infoMessage', 'infoMessage.linkCopyFailed']]);
});
