#!/usr/bin/env node
/**
 * The single-file copy (`demo/dashboard.html`).
 *
 * Two things can go wrong with a generated convenience artifact: it drifts from
 * the source, or it is not actually self-contained. This suite asserts both, then
 * loads the committed file in jsdom with scripts enabled and checks that a real
 * scan renders — no server, no fetch, no network.
 */

import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM, VirtualConsole } from 'jsdom';
import { buildStandalone, OUT } from '../scripts/build-standalone.mjs';

let failures = 0;
function check(name, condition, detail = '') {
  if (condition) console.log(`PASS ${name}`);
  else {
    failures += 1;
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const committed = await readFile(OUT, 'utf8');

/* ------------------------------------------------------------- drift guard */

const fresh = await buildStandalone(join(tmpdir(), `standalone-${process.pid}.html`));
check(
  'the committed file matches a fresh build',
  fresh.page === committed,
  'demo/dashboard.html is stale — run: npm run build:standalone',
);

/* -------------------------------------------------------------- self-contained */

check('no <script src> survives', !/<script[^>]+src=/.test(committed));
check('no <link rel="stylesheet"> survives', !/<link[^>]+rel="stylesheet"/.test(committed));
check('the stylesheet is inlined', committed.includes('<style>') && committed.includes('--critical'));
check(
  'nothing points at the internet',
  !/(src|href)="https?:\/\//i.test(committed),
  (committed.match(/(src|href)="https?:\/\/[^"]+/i) || [])[0] || '',
);
check('the offline copy says so on the page', /Offline copy/.test(committed));
check(
  'the API shim ships inside the file',
  committed.includes('/api/') && /DEMO/.test(committed),
);

/* ------------------------------------------------------------ it actually runs */

const virtualConsole = new VirtualConsole();
const consoleErrors = [];
virtualConsole.on('jsdomError', (error) => consoleErrors.push(error.message));
virtualConsole.on('error', (...args) => consoleErrors.push(args.join(' ')));

/**
 * jsdom ships no fetch primitives, so the inlined shim would fail with
 * "Response is not defined" — a jsdom gap, not a page bug. Borrow Node's.
 */
function withFetchPrimitives(win) {
  for (const name of ['Response', 'Request', 'Headers', 'AbortController', 'TextEncoder', 'TextDecoder']) {
    if (!(name in win)) win[name] = globalThis[name];
  }
}

const dom = new JSDOM(committed, {
  runScripts: 'dangerously',
  pretendToBeVisual: true,
  url: 'https://offline.local/dashboard.html',
  virtualConsole,
  beforeParse: withFetchPrimitives,
});

const { window } = dom;
const tick = (ms = 400) => new Promise((resolve) => setTimeout(resolve, ms));
await tick(700);

const $ = (selector) => window.document.querySelector(selector);
const chainOptions = window.document.querySelectorAll('#chain option');
check('chains are populated from the inlined API', chainOptions.length >= 6, `${chainOptions.length} options`);
check('no console errors on boot', consoleErrors.length === 0, consoleErrors.join(' | '));

const badge = $('#mode-badge')?.textContent || '';
check('a scan rendered', /^(demo|live)\b/.test(badge), `badge = "${badge}"`);
check(
  'nothing reported an error',
  $('#error-banner').classList.contains('hidden'),
  `${$('#error-title').textContent} — ${$('#error-detail').textContent}`.slice(0, 160),
);

const bodyText = window.document.body.textContent || '';
check('the proxy summary rendered', /implementation/i.test(bodyText));
check('the demo banner is visible', !$('#demo-banner').classList.contains('hidden'));
check('the offline banner is visible', /Offline copy/.test(bodyText));

// The details a reader actually came for.
check('storage slots are shown', /slot/i.test(bodyText));
check('an admin address is shown', /0x[0-9a-fA-F]{40}/.test(bodyText));

/* --------------------------- and it still works with localStorage blocked */

const hostileDom = new JSDOM(committed, {
  runScripts: 'dangerously',
  pretendToBeVisual: true,
  url: 'https://offline.local/dashboard.html',
  virtualConsole,
  beforeParse(win) {
    withFetchPrimitives(win);
    // A sandboxed iframe or a locked-down private window throws on access.
    Object.defineProperty(win, 'localStorage', {
      get() {
        throw new Error('Access is denied for this document');
      },
    });
  },
});
await tick(700);
const hostileChains = hostileDom.window.document.querySelectorAll('#chain option');
check(
  'a blocked localStorage does not blank the page',
  hostileChains.length >= 6,
  `${hostileChains.length} options`,
);
check(
  'a blocked localStorage leaves the toggle usable',
  hostileDom.window.document.querySelector('#direct') !== null,
);

console.log('');
if (failures > 0) {
  console.error(`${failures} standalone check(s) failed`);
  process.exit(1);
}
console.log('standalone checks ok');
