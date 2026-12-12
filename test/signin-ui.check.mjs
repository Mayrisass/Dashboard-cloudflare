#!/usr/bin/env node
/**
 * What the tab does when /api is behind Cloudflare Access.
 *
 * jsdom + the real public/app.js, two cold starts (module cache busted between
 * them) because the interesting behaviour is what boot() does on the first
 * request — before any chain list exists.
 */

import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { handleApi } from '../src/lib/api.js';

let failures = 0;
function check(name, condition, detail = '') {
  if (condition) console.log(`PASS ${name}`);
  else {
    failures += 1;
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
const tick = (ms = 250) => new Promise((resolve) => setTimeout(resolve, ms));

async function coldStart({ fetchImpl, tag }) {
  const dom = new JSDOM(html, {
    url: 'http://localhost:8787/#chain=ethereum&address=0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const consoleErrors = [];
  window.console.error = (...args) => consoleErrors.push(args.join(' '));
  window.fetch = fetchImpl;
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });

  for (const key of ['window', 'document', 'location', 'history', 'localStorage', 'navigator', 'HTMLElement', 'Node', 'Event', 'CustomEvent', 'crypto']) {
    Object.defineProperty(globalThis, key, { value: window[key], configurable: true, writable: true });
  }
  globalThis.fetch = window.fetch;

  await import(`../public/app.js?${tag}`);
  await tick();
  return { window, document: window.document, consoleErrors };
}

/* ------------------------------------------- 1. Access says "who are you?" */

const signInRequired = new Response(
  JSON.stringify({
    ok: false,
    error: 'Sign-in required',
    hint: 'This dashboard is behind Cloudflare Access.',
    detail: 'Missing Cf-Access-Jwt-Assertion',
  }),
  { status: 401, headers: { 'content-type': 'application/json' } },
);

const first = await coldStart({ fetchImpl: async () => signInRequired.clone(), tag: 'case=signin' });
const errorBanner = first.document.querySelector('#error-banner');
check('a 401 is surfaced instead of an empty picker', !errorBanner.classList.contains('hidden'));
check(
  'the 401 is reported as a sign-in problem',
  first.document.querySelector('#error-title').textContent === 'Sign-in required',
  first.document.querySelector('#error-title').textContent,
);
check(
  'the reason Access gave is shown',
  /Cf-Access-Jwt-Assertion/.test(first.document.querySelector('#error-detail').textContent),
  first.document.querySelector('#error-detail').textContent,
);
check('no chain list is invented from a 401', first.document.querySelectorAll('#chain option').length === 0);
check(
  'the sign-in failure logs no console error',
  first.consoleErrors.length === 0,
  first.consoleErrors.join(' | '),
);
check('the identity chip stays hidden when Access is off', first.document.querySelector('#auth-chip').classList.contains('hidden'));

/* --------------------------------- 2. signed in: the chip names the account */

const second = await coldStart({
  tag: 'case=whoami',
  fetchImpl: async (input) => {
    const url = new URL(String(input), 'http://localhost:8787');
    if (url.pathname === '/api/whoami') {
      return new Response(
        JSON.stringify({
          ok: true,
          access: 'enforced',
          email: 'owner@example.com',
          sub: 'user-123',
          note: 'This request carried a valid Cloudflare Access session.',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return handleApi(url, { DEMO: '1' }, {});
  },
});

const chip = second.document.querySelector('#auth-chip');
check('a signed-in session shows the identity chip', !chip.classList.contains('hidden'));
check('the chip names the signed-in address', /owner@example\.com/.test(chip.textContent), chip.textContent);
check('the dashboard still loads its chain list when signed in', second.document.querySelectorAll('#chain option').length > 0);
check(
  'no console errors while signed in',
  second.consoleErrors.length === 0,
  second.consoleErrors.join(' | '),
);

console.log('');
if (failures > 0) {
  console.error(`${failures} sign-in UI check(s) failed`);
  process.exit(1);
}
console.log('Sign-in UI checks ok');
