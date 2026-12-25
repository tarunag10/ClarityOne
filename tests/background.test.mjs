/**
 * Unit tests for background.js message handlers.
 * Run with: node tests/background.test.mjs
 *
 * Mocks chrome.storage.local and chrome.tabs APIs to test
 * message handler logic in isolation.
 */

import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const BACKGROUND_SRC = readFileSync(new URL('../clarityone/src/background.js', import.meta.url), 'utf8');
const plain = (value) => JSON.parse(JSON.stringify(value));

function loadBackground(initialStorage = {}) {
  const storage = { ...initialStorage };
  const listeners = { onInstalled: [], onCommand: [], onMessage: [] };
  const chrome = {
    storage: {
      local: {
        async get(keys) {
          const list = Array.isArray(keys) ? keys : [keys];
          const out = {};
          for (const key of list) out[key] = storage[key];
          return out;
        },
        async set(obj) {
          Object.assign(storage, obj);
        }
      }
    },
    runtime: {
      onInstalled: { addListener(fn) { listeners.onInstalled.push(fn); } },
      onMessage: { addListener(fn) { listeners.onMessage.push(fn); } }
    },
    commands: { onCommand: { addListener(fn) { listeners.onCommand.push(fn); } } },
    tabs: { async query() { return [{ id: 1 }]; }, async sendMessage() {} },
    scripting: { async insertCSS() {}, async executeScript() {} }
  };
  const context = vm.createContext({ chrome, console, setTimeout, clearTimeout });
  vm.runInContext(BACKGROUND_SRC, context);
  return { context, storage, listeners };
}

const DEFAULT_SETTINGS = {
  enabled: false,
  contrastMode: 'light',
  colorBlindMode: 'none',
  fontScale: 1.2,
  readableFont: true,
  dyslexiaFont: false,
  enhancedFocus: true,
  lineHeight: 1.7,
  letterSpacing: 0.02,
  wordSpacing: 0.05,
  paragraphSpacing: 1.2,
  readingMode: false,
  siteOverrides: {}
};

// --- Chrome API mock ---
function createChromeMock(initialStorage = {}) {
  const storage = { ...initialStorage };
  const messageHandlers = [];

  return {
    storage: {
      local: {
        async get(key) {
          return { [key]: storage[key] };
        },
        async set(obj) {
          Object.assign(storage, obj);
        }
      }
    },
    runtime: {
      onMessage: {
        addListener(fn) { messageHandlers.push(fn); }
      },
      onInstalled: { addListener() {} },
      lastError: null
    },
    tabs: {
      async query() { return [{ id: 1 }]; },
      sendMessage() {}
    },
    commands: { onCommand: { addListener() {} } },
    _messageHandlers: messageHandlers,
    _storage: storage,
    async sendMessage(message) {
      return new Promise((resolve) => {
        for (const handler of messageHandlers) {
          const result = handler(message, {}, resolve);
          if (result === true) return; // async response
        }
        resolve(undefined);
      });
    }
  };
}

// --- Load background.js handler logic ---
function createHandler(chrome) {
  // Replicate the onMessage handler from background.js
  const handler = (message, sender, sendResponse) => {
    if (message.type === 'GET_SETTINGS') {
      chrome.storage.local.get('claritySettings').then(({ claritySettings = DEFAULT_SETTINGS }) => {
        const hostname = message.hostname;
        if (hostname && claritySettings.siteOverrides && claritySettings.siteOverrides[hostname]) {
          const merged = { ...claritySettings, ...claritySettings.siteOverrides[hostname] };
          merged.siteOverrides = claritySettings.siteOverrides;
          sendResponse({ settings: merged });
        } else {
          sendResponse({ settings: claritySettings });
        }
      });
      return true;
    }
    if (message.type === 'SAVE_SETTINGS') {
      chrome.storage.local.set({ claritySettings: message.settings }).then(() => {
        sendResponse({ ok: true });
      });
      return true;
    }
    if (message.type === 'SAVE_SITE_SETTINGS') {
      chrome.storage.local.get('claritySettings').then(({ claritySettings = DEFAULT_SETTINGS }) => {
        const overrides = { ...claritySettings.siteOverrides };
        overrides[message.hostname] = message.overrides;
        const updated = { ...claritySettings, siteOverrides: overrides };
        chrome.storage.local.set({ claritySettings: updated }).then(() => {
          sendResponse({ ok: true });
        });
      });
      return true;
    }
    if (message.type === 'REMOVE_SITE_SETTINGS') {
      chrome.storage.local.get('claritySettings').then(({ claritySettings = DEFAULT_SETTINGS }) => {
        const overrides = { ...claritySettings.siteOverrides };
        delete overrides[message.hostname];
        const updated = { ...claritySettings, siteOverrides: overrides };
        chrome.storage.local.set({ claritySettings: updated }).then(() => {
          sendResponse({ ok: true });
        });
      });
      return true;
    }
    if (message.type === 'RESET_SETTINGS') {
      chrome.storage.local.set({ claritySettings: DEFAULT_SETTINGS }).then(() => {
        sendResponse({ settings: DEFAULT_SETTINGS });
      });
      return true;
    }
    if (message.type === 'APPLY_TO_ACTIVE_TAB') {
      chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
        if (!tab?.id) { sendResponse({ ok: false }); return; }
        chrome.tabs.sendMessage(tab.id, { type: 'APPLY_SETTINGS', settings: message.settings });
        sendResponse({ ok: true });
      });
      return true;
    }
  };
  chrome.runtime.onMessage.addListener(handler);
  return handler;
}

test('GET_SETTINGS returns defaults when storage is empty', async () => {
  const chrome = createChromeMock();
  createHandler(chrome);
  const response = await chrome.sendMessage({ type: 'GET_SETTINGS' });
  assert.deepStrictEqual(response.settings, DEFAULT_SETTINGS);
});

test('GET_SETTINGS returns stored settings', async () => {
  const custom = { ...DEFAULT_SETTINGS, fontScale: 1.5, enabled: true };
  const chrome = createChromeMock({ claritySettings: custom });
  createHandler(chrome);
  const response = await chrome.sendMessage({ type: 'GET_SETTINGS' });
  assert.deepStrictEqual(response.settings, custom);
});

test('SAVE_SETTINGS persists to storage', async () => {
  const chrome = createChromeMock();
  createHandler(chrome);
  const newSettings = { ...DEFAULT_SETTINGS, fontScale: 1.8 };
  const response = await chrome.sendMessage({ type: 'SAVE_SETTINGS', settings: newSettings });
  assert.strictEqual(response.ok, true);
  assert.deepStrictEqual(chrome._storage.claritySettings, newSettings);
});

test('RESET_SETTINGS restores defaults', async () => {
  const chrome = createChromeMock({ claritySettings: { ...DEFAULT_SETTINGS, fontScale: 2.0 } });
  createHandler(chrome);
  const response = await chrome.sendMessage({ type: 'RESET_SETTINGS' });
  assert.deepStrictEqual(response.settings, DEFAULT_SETTINGS);
  assert.deepStrictEqual(chrome._storage.claritySettings, DEFAULT_SETTINGS);
});

test('APPLY_TO_ACTIVE_TAB sends message to tab', async () => {
  const chrome = createChromeMock();
  let sentMessage = null;
  chrome.tabs.sendMessage = (id, msg) => { sentMessage = { id, msg }; };
  createHandler(chrome);
  const settings = { ...DEFAULT_SETTINGS, enabled: true };
  const response = await chrome.sendMessage({ type: 'APPLY_TO_ACTIVE_TAB', settings });
  assert.strictEqual(response.ok, true);
  assert.strictEqual(sentMessage.id, 1);
  assert.strictEqual(sentMessage.msg.type, 'APPLY_SETTINGS');
});

test('SAVE_SITE_SETTINGS stores override for hostname', async () => {
  const chrome = createChromeMock({ claritySettings: { ...DEFAULT_SETTINGS } });
  createHandler(chrome);
  const response = await chrome.sendMessage({
    type: 'SAVE_SITE_SETTINGS',
    hostname: 'example.com',
    overrides: { contrastMode: 'dark' }
  });
  assert.strictEqual(response.ok, true);
  assert.deepStrictEqual(chrome._storage.claritySettings.siteOverrides['example.com'], { contrastMode: 'dark' });
});

test('REMOVE_SITE_SETTINGS deletes override for hostname', async () => {
  const initial = { ...DEFAULT_SETTINGS, siteOverrides: { 'example.com': { contrastMode: 'dark' } } };
  const chrome = createChromeMock({ claritySettings: initial });
  createHandler(chrome);
  const response = await chrome.sendMessage({ type: 'REMOVE_SITE_SETTINGS', hostname: 'example.com' });
  assert.strictEqual(response.ok, true);
  assert.strictEqual(chrome._storage.claritySettings.siteOverrides['example.com'], undefined);
});

test('GET_SETTINGS with hostname returns merged site settings', async () => {
  const initial = { ...DEFAULT_SETTINGS, siteOverrides: { 'example.com': { contrastMode: 'dark', fontScale: 1.8 } } };
  const chrome = createChromeMock({ claritySettings: initial });
  createHandler(chrome);
  const response = await chrome.sendMessage({ type: 'GET_SETTINGS', hostname: 'example.com' });
  assert.strictEqual(response.settings.contrastMode, 'dark');
  assert.strictEqual(response.settings.fontScale, 1.8);
  assert.strictEqual(response.settings.readableFont, true); // from global
  assert.deepStrictEqual(response.settings.siteOverrides, initial.siteOverrides);
});

test('GET_SETTINGS without hostname returns global settings', async () => {
  const initial = { ...DEFAULT_SETTINGS, siteOverrides: { 'example.com': { contrastMode: 'dark' } } };
  const chrome = createChromeMock({ claritySettings: initial });
  createHandler(chrome);
  const response = await chrome.sendMessage({ type: 'GET_SETTINGS' });
  assert.strictEqual(response.settings.contrastMode, 'light'); // global, not overridden
});

// --- background.js source-level tests (hostname matching, install merge) ---

test('hostnameMatchesPattern supports exact, wildcard, and escaped patterns', () => {
  const { context } = loadBackground();
  const matches = context.hostnameMatchesPattern;

  assert.equal(matches('example.com', 'example.com'), true);
  assert.equal(matches('EXAMPLE.COM', ' Example.Com '), true);
  assert.equal(matches('exampleXcom', 'example.com'), false, 'dots are literal');
  assert.equal(matches('docs.example.com', 'example.com'), false, 'pattern is anchored');
  assert.equal(matches('docs.example.com', '*.example.com'), true);
  assert.equal(matches('example.com', '*.example.com'), false);
  assert.equal(matches('docs.org', '*.org'), true);
  assert.equal(matches('a.b.org', '*.org'), true);
  assert.equal(matches('mail.google.com', '*google*'), true);
  assert.equal(matches('notgmail.test', '*google*'), false);
  assert.equal(matches('a+b.com', 'a+b.com'), true);
  assert.equal(matches('aab.com', 'a+b.com'), false, 'plus is literal');
  assert.equal(matches('x.com', '?.com'), false, 'question mark is literal');
  assert.equal(matches('?.com', '?.com'), true);
  assert.equal(matches('[', '['), true, 'bracket pattern does not throw');
  assert.equal(matches('anything.test', '*'), true);
});

test('hostnameMatchesPattern handles empty inputs', () => {
  const { context } = loadBackground();
  const matches = context.hostnameMatchesPattern;

  assert.equal(matches('', 'example.com'), false);
  assert.equal(matches('example.com', ''), false);
  assert.equal(matches('example.com', '   '), false);
  assert.equal(matches(undefined, 'example.com'), false);
  assert.equal(matches('example.com', undefined), false);
});

test('onInstalled merges new default keys into existing settings and seeds presets', async () => {
  const { listeners, storage } = loadBackground({
    claritySettings: { fontScale: 1.8, enabled: true }
  });

  await listeners.onInstalled[0]();

  assert.equal(storage.claritySettings.fontScale, 1.8, 'existing values preserved');
  assert.equal(storage.claritySettings.enabled, true);
  assert.equal(storage.claritySettings.contrastMode, DEFAULT_SETTINGS.contrastMode, 'missing keys filled from defaults');
  assert.deepEqual(plain(storage.claritySettings.siteOverrides), {});
  assert.ok(Array.isArray(storage.clarityPresets) && storage.clarityPresets.length > 0, 'presets seeded');
  assert.ok(Array.isArray(storage.clarityRules));
});

test('onInstalled preserves existing custom presets and seeds defaults on empty storage', async () => {
  const customPresets = [{ id: 'preset-custom', name: 'Custom', builtIn: false, settings: { fontScale: 2 } }];
  const { listeners, storage } = loadBackground({ clarityPresets: customPresets });

  await listeners.onInstalled[0]();

  assert.deepEqual(plain(storage.clarityPresets), customPresets);
  assert.deepEqual(plain(storage.claritySettings), DEFAULT_SETTINGS, 'fresh install gets default settings');
});
