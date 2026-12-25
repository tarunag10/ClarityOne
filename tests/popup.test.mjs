/**
 * Unit tests for popup.js settings UI logic: render/collect, per-site override
 * merge, reset defaults, scan report rendering, and CSV escaping.
 * Run with: node --test tests/popup.test.mjs
 */

import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

const POPUP_HTML = readFileSync(new URL('../clarityone/src/popup.html', import.meta.url), 'utf8');
const POPUP_SRC = readFileSync(new URL('../clarityone/src/popup.js', import.meta.url), 'utf8');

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

const clone = (value) => JSON.parse(JSON.stringify(value));

function createPopupEnv(options = {}) {
  const dom = new JSDOM(POPUP_HTML, {
    url: 'chrome-extension://clarityone/popup.html',
    runScripts: 'outside-only'
  });
  const { window } = dom;
  window.Element.prototype.scrollIntoView = function scrollIntoView() {};
  window.HTMLAnchorElement.prototype.click = function click() {};

  let settings = clone(options.settings || DEFAULT_SETTINGS);
  let presets = clone(options.presets || [
    {
      id: 'preset-reading',
      name: 'Reading',
      builtIn: true,
      settings: {
        enabled: true, readingMode: true, contrastMode: 'light', colorBlindMode: 'none',
        fontScale: 1.3, lineHeight: 2.0, letterSpacing: 0.03, wordSpacing: 0.1,
        paragraphSpacing: 1.6, readableFont: true, dyslexiaFont: false, enhancedFocus: true
      }
    },
    {
      id: 'preset-custom-1',
      name: 'Mine',
      builtIn: false,
      settings: { ...DEFAULT_SETTINGS, contrastMode: 'dark' }
    }
  ]);
  let rules = clone(options.rules || []);
  const sent = [];

  window.chrome = {
    tabs: {
      query(_query, callback) {
        callback([{ id: 1, url: options.activeUrl ?? 'https://example.com/article' }]);
      }
    },
    runtime: {
      sendMessage(message, callback) {
        sent.push(clone(message));
        const reply = (response) => callback?.(clone(response));
        switch (message.type) {
          case 'GET_SETTINGS':
            reply({ settings });
            break;
          case 'GET_PRESETS':
            reply({ presets });
            break;
          case 'GET_RULES':
            reply({ rules });
            break;
          case 'SAVE_SETTINGS':
            settings = clone(message.settings);
            reply({ ok: true });
            break;
          case 'SAVE_SITE_SETTINGS':
            settings.siteOverrides = {
              ...settings.siteOverrides,
              [message.hostname]: clone(message.overrides)
            };
            reply({ ok: true });
            break;
          case 'REMOVE_SITE_SETTINGS': {
            const next = { ...settings.siteOverrides };
            delete next[message.hostname];
            settings = { ...settings, siteOverrides: next };
            reply({ ok: true });
            break;
          }
          case 'RESET_SETTINGS':
            settings = clone(DEFAULT_SETTINGS);
            reply({ settings: clone(DEFAULT_SETTINGS) });
            break;
          case 'SAVE_PRESET': {
            const idx = presets.findIndex((preset) => preset.id === message.preset.id);
            if (idx >= 0) presets[idx] = { ...presets[idx], ...clone(message.preset) };
            else presets.push(clone(message.preset));
            reply({ ok: true, presets });
            break;
          }
          case 'DELETE_PRESET':
            presets = presets.filter((preset) => preset.id !== message.id || preset.builtIn);
            reply({ ok: true, presets });
            break;
          case 'ADD_RULE':
            rules = [...rules, clone(message.rule)];
            reply({ ok: true, rules });
            break;
          case 'TOGGLE_RULE':
            rules = rules.map((rule) => (rule.id === message.id ? { ...rule, enabled: message.enabled } : rule));
            reply({ ok: true, rules });
            break;
          case 'DELETE_RULE':
            rules = rules.filter((rule) => rule.id !== message.id);
            reply({ ok: true, rules });
            break;
          default:
            reply({ ok: true });
        }
      }
    }
  };

  window.eval(POPUP_SRC);
  const document = window.document;
  return { window, document, sent, getSettings: () => settings };
}

const fire = (el, type) => el.dispatchEvent(
  new el.ownerDocument.defaultView.Event(type, { bubbles: true })
);

const click = (el) => fire(el, 'click');

test('popup renders global settings and exposes the active hostname', () => {
  const { document } = createPopupEnv();
  assert.equal(document.getElementById('hostnameLabel').textContent, 'example.com');
  assert.equal(document.getElementById('siteOverrideRow').hidden, false);
  assert.equal(document.getElementById('enabled').checked, false);
  assert.equal(document.getElementById('contrastMode').value, 'light');
  assert.equal(document.getElementById('fontScale').value, '1.2');
  assert.equal(document.getElementById('fontScaleValue').textContent, '1.2x');
  assert.equal(document.getElementById('siteOverride').checked, false);
});

test('popup loads an existing site override merged over global settings', () => {
  const { document } = createPopupEnv({
    settings: {
      ...DEFAULT_SETTINGS,
      enabled: true,
      siteOverrides: { 'example.com': { contrastMode: 'dark', fontScale: 1.8 } }
    }
  });
  assert.equal(document.getElementById('siteOverride').checked, true);
  assert.equal(document.getElementById('contrastMode').value, 'dark');
  assert.equal(document.getElementById('fontScale').value, '1.8');
  assert.equal(document.getElementById('enabled').checked, true, 'unrelated global setting preserved');
});

test('changing a control in site-override mode saves only the differing keys for that hostname', () => {
  const initial = {
    ...DEFAULT_SETTINGS,
    enabled: true,
    siteOverrides: { 'example.com': { contrastMode: 'dark', fontScale: 1.8 } }
  };
  const { window, document, sent, getSettings } = createPopupEnv({ settings: initial });
  sent.length = 0;

  document.getElementById('contrastMode').value = 'yellow';
  fire(document.getElementById('contrastMode'), 'input');

  const saveSite = sent.find((message) => message.type === 'SAVE_SITE_SETTINGS');
  assert.ok(saveSite, 'SAVE_SITE_SETTINGS sent');
  assert.equal(saveSite.hostname, 'example.com');
  assert.deepEqual(saveSite.overrides, { contrastMode: 'yellow', fontScale: 1.8 });

  const apply = sent.find((message) => message.type === 'APPLY_TO_ACTIVE_TAB');
  assert.ok(apply, 'APPLY_TO_ACTIVE_TAB sent');
  assert.equal(apply.settings.contrastMode, 'yellow');
  assert.equal(apply.settings.fontScale, 1.8);
  assert.equal(apply.settings.enabled, true);

  // Global storage changed only via siteOverrides; global contrast stays "light".
  assert.equal(getSettings().contrastMode, 'light');
  assert.deepEqual(getSettings().siteOverrides['example.com'], { contrastMode: 'yellow', fontScale: 1.8 });
  assert.ok(!sent.some((message) => message.type === 'SAVE_SETTINGS'));
  assert.equal(window.document.getElementById('contrastMode').value, 'yellow');
});

test('enabling and disabling site override writes and removes the override', () => {
  const { document, sent, getSettings } = createPopupEnv({ settings: { ...DEFAULT_SETTINGS, enabled: true } });
  sent.length = 0;

  const toggle = document.getElementById('siteOverride');
  toggle.checked = true;
  fire(toggle, 'change');

  document.getElementById('fontScale').value = '1.6';
  fire(document.getElementById('fontScale'), 'input');

  const saveSite = sent.find((message) => message.type === 'SAVE_SITE_SETTINGS');
  assert.deepEqual(saveSite.overrides, { fontScale: 1.6 });
  assert.deepEqual(getSettings().siteOverrides['example.com'], { fontScale: 1.6 });

  toggle.checked = false;
  fire(toggle, 'change');

  assert.ok(sent.some((message) => message.type === 'REMOVE_SITE_SETTINGS' && message.hostname === 'example.com'));
  assert.equal(getSettings().siteOverrides['example.com'], undefined);
  assert.equal(document.getElementById('fontScale').value, '1.2', 'global settings restored in UI');
});

test('saving without site override writes full settings and preserves siteOverrides', () => {
  const initial = {
    ...DEFAULT_SETTINGS,
    siteOverrides: { 'other.test': { contrastMode: 'dark' } }
  };
  const { document, sent } = createPopupEnv({ settings: initial });
  sent.length = 0;

  document.getElementById('fontScale').value = '1.4';
  fire(document.getElementById('fontScale'), 'input');

  const save = sent.find((message) => message.type === 'SAVE_SETTINGS');
  assert.ok(save);
  assert.equal(save.settings.fontScale, 1.4);
  assert.deepEqual(save.settings.siteOverrides, { 'other.test': { contrastMode: 'dark' } });
  assert.ok(!sent.some((message) => message.type === 'SAVE_SITE_SETTINGS'));
});

test('reset to defaults sends RESET_SETTINGS, clears overrides and unchecks the toggle', () => {
  const { document, sent, getSettings } = createPopupEnv({
    settings: {
      ...DEFAULT_SETTINGS,
      enabled: true,
      fontScale: 1.9,
      siteOverrides: { 'example.com': { fontScale: 1.9 } }
    }
  });
  sent.length = 0;

  click(document.getElementById('resetButton'));

  assert.ok(sent.some((message) => message.type === 'RESET_SETTINGS'));
  assert.deepEqual(getSettings(), DEFAULT_SETTINGS);
  assert.equal(getSettings().siteOverrides['example.com'], undefined);
  assert.equal(document.getElementById('siteOverride').checked, false);
  assert.equal(document.getElementById('enabled').checked, false);
  assert.equal(document.getElementById('fontScale').value, '1.2');
  const apply = sent.find((message) => message.type === 'APPLY_TO_ACTIVE_TAB');
  assert.ok(apply);
  assert.deepEqual(apply.settings, DEFAULT_SETTINGS);
});

test('popup hides the site override row for browser-internal URLs', () => {
  const { document } = createPopupEnv({ activeUrl: 'chrome://extensions/' });
  assert.equal(document.getElementById('hostnameLabel').textContent, '');
  assert.equal(document.getElementById('siteOverrideRow').hidden, true);
});

test('scan report escapes HTML, counts severities, and exports quoted CSV', async () => {
  const { window, document } = createPopupEnv();
  const report = {
    version: 'v3',
    totalIssues: 3,
    issues: [
      { severity: 'high', type: '<b>Image</b>', message: 'Missing "alt", needs text', suggestion: 'Add alt', selector: '#img' },
      { severity: 'medium', type: 'Heading', message: 'Jump', suggestion: '', selector: '' },
      { severity: 'low', type: 'Link', message: 'Ambiguous', suggestion: '', selector: '#link' }
    ]
  };

  window.renderScanReport(report);
  assert.equal(document.getElementById('scanSummary').textContent, '3 issue(s): 1 high, 1 medium, 1 low.');
  const resultsHtml = document.getElementById('scanResults').innerHTML;
  assert.ok(resultsHtml.includes('&lt;b&gt;Image&lt;/b&gt;'));
  assert.ok(!resultsHtml.includes('<b>Image</b>'));
  assert.ok(document.getElementById('scanResults').textContent.includes('Missing "alt", needs text'));

  let exportedBlob = null;
  window.URL.createObjectURL = (blob) => {
    exportedBlob = blob;
    return 'blob:clarityone';
  };
  window.URL.revokeObjectURL = () => {};

  click(document.getElementById('exportCsvButton'));

  assert.ok(exportedBlob, 'CSV blob created');
  const csv = await exportedBlob.text();
  const lines = csv.split('\n');
  assert.equal(lines[0], '"severity","type","message","suggestion","selector"');
  assert.equal(lines[1], '"high","<b>Image</b>","Missing ""alt"", needs text","Add alt","#img"');
  assert.equal(lines.length, 4);
});
