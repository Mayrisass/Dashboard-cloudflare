/**
 * Renders the real dashboard (public/app.js) against the real API handler in
 * jsdom, so template/selector errors surface as test failures instead of a
 * blank screen in the browser.
 */
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { handleApi } from '../src/lib/api.js';
import { scanProxy } from '../src/lib/fiat-token.js';
import { createMockFetch } from '../src/lib/mock-rpc.js';
import { chainByKey } from '../src/lib/chains.js';

const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
const address = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';

const dom = new JSDOM(html, {
  url: `http://localhost:8787/#chain=ethereum&address=${address}`,
  pretendToBeVisual: true,
});

const { window } = dom;
const errors = [];
window.console.error = (...args) => errors.push(args.join(' '));

// Minimal fetch shim: every request goes to the real API handler in demo mode.
window.fetch = async (input) => {
  const url = new URL(String(input), 'http://localhost:8787');
  return handleApi(url, { DEMO: '1' }, {});
};

for (const key of ['window', 'document', 'location', 'history', 'localStorage', 'HTMLElement', 'Node', 'Event']) {
  // Some Node globals (navigator) are getter-only; defineProperty keeps both
  // the test and the harness happy.
  Object.defineProperty(globalThis, key, { value: window[key], configurable: true, writable: true });
}
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true });
globalThis.fetch = window.fetch;
globalThis.console = window.console;

let fails = 0;
const check = (label, condition) => {
  if (!condition) fails++;
  console.log(`${condition ? 'PASS' : 'FAIL'} ${label}`);
};

await import('../public/app.js');

// Let boot() finish: chains -> scan -> render.
for (let i = 0; i < 100 && document.querySelector('#results').classList.contains('hidden'); i++) {
  await new Promise((resolve) => setTimeout(resolve, 20));
}

const text = document.body.textContent.replace(/\s+/g, ' ');

check('results visible', !document.querySelector('#results').classList.contains('hidden'));
check('demo banner shown', !document.querySelector('#demo-banner').classList.contains('hidden'));
check('no console errors', errors.length === 0);
if (errors.length) console.log('  errors:', errors.slice(0, 3).join('\n  '));
check('chain select populated', document.querySelectorAll('#chain option').length === 6);
check('preset chips rendered', document.querySelectorAll('#presets [data-address]').length >= 1);
check('token name rendered', text.includes('Demo USD Coin'));
check('supply rendered', text.includes('26,150,000,000'));
check('admin address rendered', text.toLowerCase().includes('0x9a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d'));
check('findings rendered', document.querySelectorAll('.finding').length >= 3);
check('legacy slot table present', document.querySelectorAll('table').length === 2);
check('timeline rendered', document.querySelectorAll('.tl-item').length === 2);
check('meta strip rendered', text.includes('chain 1'));
check('raw json rendered', document.querySelector('#raw-json').textContent.length > 500);

// Pin interaction
const pinButton = document.querySelector('[data-pin]');
check('pin button present', Boolean(pinButton));
pinButton.click();
check('pin stored', Object.keys(localStorage).some((k) => k.startsWith('ftpm:pin:')));
check('pin badge rendered', document.body.textContent.includes('hash matches pin'));

// Error path: bad address should not explode
document.querySelector('#address').value = 'nope';
document.querySelector('#refresh').click();
await new Promise((resolve) => setTimeout(resolve, 60));
check('invalid address shows error', !document.querySelector('#error-banner').classList.contains('hidden'));
check('invalid address marks input', document.querySelector('#address').classList.contains('invalid'));

/* ------------------------------------------------------------ browser-direct */

// jsdom does not execute module scripts, so stand in for public/direct.js. The
// point is to exercise app.js's dispatch: toggle -> /api/endpoints -> directScan
// -> render, without a server-side RPC.
window.directScan = async ({ chain, address: target, endpoints }) => {
  const scan = await scanProxy(chainByKey(chain), target, {
    fetchImpl: createMockFetch('standard'),
    demo: true,
  });
  return { scan, endpoint: endpoints[0], attempts: [{ endpoint: endpoints[0], ok: true, ms: 12 }] };
};

document.querySelector('#address').value = address;
document.querySelector('#address').classList.remove('invalid');

const directToggle = document.querySelector('#direct');
directToggle.checked = true;
directToggle.dispatchEvent(new window.Event('change'));

for (let i = 0; i < 80; i++) {
  if (!document.querySelector('#direct-banner').classList.contains('hidden')) break;
  await new Promise((resolve) => setTimeout(resolve, 20));
}

check('direct mode shows its banner', !document.querySelector('#direct-banner').classList.contains('hidden'));
check('direct mode names the endpoint used', document.querySelector('#direct-endpoint').textContent.startsWith('https://'));
check('mode badge says browser-direct', document.querySelector('#mode-badge').textContent === 'browser-direct');
check('direct mode renders a scan', document.body.textContent.includes('Demo USD Coin'));
check('direct mode hides the demo banner', document.querySelector('#demo-banner').classList.contains('hidden'));
check('direct preference is remembered', localStorage.getItem('ftpm:direct') === '1');

// All endpoints failing must surface per-endpoint reasons, not a dead screen.
window.directScan = async () => {
  const error = new Error('No RPC endpoint answered from your browser (2 tried).');
  error.attempts = [
    { endpoint: 'https://a.example', ok: false, error: 'CORS' },
    { endpoint: 'https://b.example', ok: false, error: 'timeout' },
  ];
  throw error;
};
document.querySelector('#refresh').click();
for (let i = 0; i < 60; i++) {
  if (!document.querySelector('#error-banner').classList.contains('hidden')) break;
  await new Promise((resolve) => setTimeout(resolve, 20));
}
check('direct failure is reported', !document.querySelector('#error-banner').classList.contains('hidden'));
check('direct failure lists each endpoint', document.querySelector('#error-detail').textContent.includes('https://a.example'));

// Back to server mode for the remaining checks.
window.directScan = undefined;
directToggle.checked = false;
directToggle.dispatchEvent(new window.Event('change'));
await new Promise((resolve) => setTimeout(resolve, 40));

/* ------------------------------------------------------------------ xss path */

// A hostile contract controls name/symbol/version, and a hostile RPC controls
// everything else. Push a malicious name through the real decode path and make
// sure the dashboard renders it as text rather than markup.
const HOSTILE = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
const scriptBaseline = document.querySelectorAll('script').length;

globalThis.fetch = async (input) => {
  const url = new URL(String(input), 'http://localhost:8787');
  if (url.pathname === '/api/scan') {
    const scan = await scanProxy(chainByKey('ethereum'), address, {
      fetchImpl: createMockFetch('standard', { tokenName: HOSTILE, symbol: HOSTILE }),
      demo: true,
    });
    return new Response(JSON.stringify({ ok: true, scan, demo: true, scenario: 'standard' }), {
      headers: { 'content-type': 'application/json' },
    });
  }
  return handleApi(url, { DEMO: '1' }, {});
};

document.querySelector('#address').value = address;
document.querySelector('#refresh').click();
for (let i = 0; i < 60; i++) {
  if (document.body.textContent.includes('onerror')) break;
  await new Promise((resolve) => setTimeout(resolve, 20));
}

check('hostile token name produced no <img> element', document.querySelectorAll('img').length === 0);
check(
  'hostile token name injected no <script> element',
  document.querySelectorAll('script').length === scriptBaseline,
  `${scriptBaseline} before, ${document.querySelectorAll('script').length} after`,
);
check('hostile markup is rendered as text', document.body.textContent.includes('onerror="alert(1)"'));
check(
  'the raw payload panel is text, not markup',
  document.querySelector('#raw-json').children.length === 0,
);
check('no console errors while rendering hostile input', errors.length === 0, errors.slice(0, 2).join(' | '));

console.log(fails ? `\n${fails} failure(s)` : '\nUI checks ok');
process.exit(fails ? 1 : 0);
