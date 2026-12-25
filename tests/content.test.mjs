/**
 * Unit tests for content.js DOM logic (text scaling, reading mode isolation,
 * issue highlighting, and scanPage heuristics).
 * Run with: node --test tests/content.test.mjs
 *
 * Loads clarityone/src/content.js into a jsdom window with a minimal
 * chrome.runtime mock so the injected script runs without a browser.
 */

import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

const CONTENT_SRC = readFileSync(new URL('../clarityone/src/content.js', import.meta.url), 'utf8');

// Values created inside the jsdom realm carry foreign prototypes; normalize for deepEqual.
const plain = (value) => JSON.parse(JSON.stringify(value));

function createContentEnv(html, options = {}) {
  const dom = new JSDOM(html, {
    url: options.url || 'https://example.com/page',
    runScripts: 'outside-only',
    pretendToBeVisual: true
  });
  const { window } = dom;
  if (!window.CSS) window.CSS = {};
  if (typeof window.CSS.escape !== 'function') {
    window.CSS.escape = (value) => String(value).replace(/[^a-zA-Z0-9_-]/g, (ch) => `\\${ch}`);
  }
  window.Element.prototype.scrollIntoView = function scrollIntoView() {
    this.dataset.scrolledIntoView = 'true';
  };

  const messages = [];
  const messageHandlers = [];
  window.chrome = {
    runtime: {
      onMessage: { addListener(fn) { messageHandlers.push(fn); } },
      sendMessage(message, callback) {
        messages.push(message);
        callback?.(options.settingsResponse ? { settings: options.settingsResponse } : undefined);
      },
      lastError: null
    }
  };

  window.eval(CONTENT_SRC);
  // jsdom starts in readyState "loading"; content.js listens for DOMContentLoaded.
  window.document.dispatchEvent(new window.Event('DOMContentLoaded'));

  return { dom, window, document: window.document, messages, messageHandlers };
}

test('applyTextScale does not compound on nested elements and clearTextScale restores inline styles', () => {
  const { window } = createContentEnv(`<!doctype html><html><body>
    <p id="outer" style="font-size: 16px !important">Outer text <span id="inner">Inner text</span>
      <span id="sized" style="font-size: 20px">Sized text</span>
    </p>
  </body></html>`);
  const outer = window.document.getElementById('outer');
  const inner = window.document.getElementById('inner');
  const sized = window.document.getElementById('sized');

  window.applyTextScale(1.5);

  assert.equal(outer.style.getPropertyValue('font-size'), '24px');
  assert.equal(inner.style.getPropertyValue('font-size'), '24px', 'nested span inherits base size, not parent scaled size');
  assert.equal(sized.style.getPropertyValue('font-size'), '30px');
  assert.equal(outer.getAttribute('data-clarityone-base-font-size'), '16');
  assert.equal(inner.getAttribute('data-clarityone-base-font-size'), '16');

  // Re-applying a different scale still uses the original base size.
  window.applyTextScale(2);
  assert.equal(outer.style.getPropertyValue('font-size'), '32px');
  assert.equal(inner.style.getPropertyValue('font-size'), '32px');
  assert.equal(sized.style.getPropertyValue('font-size'), '40px');

  window.clearTextScale();

  assert.equal(outer.style.getPropertyValue('font-size'), '16px');
  assert.equal(outer.style.getPropertyPriority('font-size'), 'important');
  assert.equal(inner.style.getPropertyValue('font-size'), '');
  assert.equal(sized.style.getPropertyValue('font-size'), '20px');
  assert.equal(outer.getAttribute('data-clarityone-base-font-size'), null);
  assert.equal(inner.getAttribute('data-clarityone-original-font-size'), null);
});

test('applyReadingModeIsolation mutes siblings and clearReadingModeIsolation restores prior attributes', () => {
  const { window, document } = createContentEnv(`<!doctype html><html><body>
    <header id="hdr"><nav>Nav</nav></header>
    <main id="main"><article id="art"><p>Article text</p></article></main>
    <aside id="aside" aria-hidden="false">Aside</aside>
    <footer id="footer" inert>Footer</footer>
  </body></html>`);
  const header = document.getElementById('hdr');
  const main = document.getElementById('main');
  const article = document.getElementById('art');
  const aside = document.getElementById('aside');
  const footer = document.getElementById('footer');

  window.applyReadingMode(true);

  assert.ok(document.documentElement.classList.contains('clarityone-reading-mode'));
  assert.ok(article.classList.contains('clarityone-reading-target'));
  assert.ok(header.classList.contains('clarityone-reading-muted'));
  assert.equal(header.getAttribute('inert'), '');
  assert.equal(header.getAttribute('aria-hidden'), 'true');
  assert.equal(aside.getAttribute('aria-hidden'), 'true');
  assert.equal(footer.getAttribute('inert'), '');
  assert.ok(!main.classList.contains('clarityone-reading-muted'), 'ancestor of target stays visible');
  assert.equal(main.getAttribute('inert'), null);
  assert.equal(footer.getAttribute('inert'), '');

  window.clearReadingModeIsolation();

  assert.ok(!header.classList.contains('clarityone-reading-muted'));
  assert.equal(header.getAttribute('inert'), null);
  assert.equal(header.getAttribute('aria-hidden'), null);
  assert.equal(aside.getAttribute('aria-hidden'), 'false', 'pre-existing aria-hidden value restored');
  assert.equal(footer.getAttribute('inert'), '', 'pre-existing inert kept');
  assert.equal(footer.getAttribute('aria-hidden'), null);

  window.applyReadingMode(false);
  assert.ok(!document.documentElement.classList.contains('clarityone-reading-mode'));
  assert.ok(!article.classList.contains('clarityone-reading-target'));
});

test('highlightIssue escapes selectors, highlights the element, and clears prior highlights', () => {
  const { window, document } = createContentEnv(`<!doctype html><html><body>
    <div id="a:b"><p id="first">First paragraph</p></div>
    <section><p class="plain">Second paragraph</p></section>
  </body></html>`);
  const first = document.getElementById('first');
  const plainEl = document.querySelector('.plain');

  const byId = window.highlightIssue(window.toSelector(first));
  assert.deepEqual(plain(byId), { ok: true });
  assert.ok(first.classList.contains('clarityone-a11y-highlight'));
  assert.equal(first.dataset.scrolledIntoView, 'true');
  assert.equal(window.toSelector(first), '#first');

  const escapedIdSelector = window.toSelector(document.getElementById('a:b'));
  assert.equal(escapedIdSelector, '#a\\:b');

  // Selector without ids uses nth-of-type and round-trips through querySelector.
  const generated = window.toSelector(plainEl);
  assert.equal(generated, 'body > section:nth-of-type(1) > p:nth-of-type(1)');
  assert.deepEqual(plain(window.highlightIssue(generated)), { ok: true });
  assert.ok(plainEl.classList.contains('clarityone-a11y-highlight'));
  assert.ok(!first.classList.contains('clarityone-a11y-highlight'), 'previous highlight cleared');

  assert.deepEqual(plain(window.highlightIssue('#does-not-exist')), { ok: false });
  assert.deepEqual(plain(window.highlightIssue('')), { ok: false });
  assert.ok(!plainEl.classList.contains('clarityone-a11y-highlight'));
});

const CLEAN_PAGE = `<!doctype html><html><body>
  <h1>Accessible page</h1>
  <nav><a href="/docs">Documentation</a></nav>
  <main>
    <p style="font-size: 16px">This paragraph is long enough and has strong default contrast.</p>
  </main>
</body></html>`;

test('scanPage reports no issues for a clean accessible fixture', () => {
  const { window } = createContentEnv(CLEAN_PAGE);
  const report = window.scanPage();
  assert.equal(report.version, 'v3');
  assert.deepEqual(plain(report.issues), []);
  assert.equal(report.totalIssues, 0);
});

test('scanPage flags low contrast with WCAG ratios and counts violations', () => {
  const { window } = createContentEnv(`<!doctype html><html><body>
    <h1>Contrast fixture</h1>
    <nav><a href="/docs">Documentation</a></nav>
    <main>
      <p id="low" style="font-size: 16px; color: rgb(150, 150, 150); background-color: rgb(255, 255, 255)">Low contrast text on white</p>
    </main>
  </body></html>`);
  const report = window.scanPage();
  const contrastIssues = report.issues.filter((issue) => issue.type === 'Low contrast');
  assert.equal(contrastIssues.length, 1);
  assert.equal(report.totalIssues, 1);
  assert.match(contrastIssues[0].message, /Contrast ratio is 2\.9\d:1 \(requires 4\.5:1\)/);
  assert.equal(contrastIssues[0].severity, 'high');
  assert.equal(contrastIssues[0].selector, '#low');
});

test('scanPage uses the large-text contrast threshold for bold large text', () => {
  const { window } = createContentEnv(`<!doctype html><html><body>
    <h1>Large text fixture</h1>
    <nav><a href="/docs">Documentation</a></nav>
    <main>
      <p id="large" style="font-size: 20px; font-weight: 700; color: rgb(150, 150, 150)">Large bold text on white</p>
    </main>
  </body></html>`);
  const report = window.scanPage();
  const contrastIssues = report.issues.filter((issue) => issue.type === 'Low contrast');
  assert.equal(contrastIssues.length, 1);
  assert.match(contrastIssues[0].message, /requires 3\.0:1/);
  assert.equal(contrastIssues[0].severity, 'high');
});

test('scanPage finds images with missing alt text and ignores decorated images', () => {
  const { window } = createContentEnv(`<!doctype html><html><body>
    <h1>Image fixture</h1>
    <nav><a href="/docs">Documentation</a></nav>
    <main>
      <img id="no-alt" src="a.png">
      <img id="empty-alt" src="b.png" alt="  ">
      <img id="ok-alt" src="c.png" alt="Company logo">
      <p style="font-size: 16px">This paragraph is long enough and has strong default contrast.</p>
    </main>
  </body></html>`);
  const report = window.scanPage();
  const altIssues = report.issues.filter((issue) => issue.type === 'Image alt text');
  assert.equal(altIssues.length, 2);
  assert.deepEqual(plain(altIssues.map((issue) => issue.selector)), ['#no-alt', '#empty-alt']);
  assert.ok(altIssues.every((issue) => issue.severity === 'high'));
});
