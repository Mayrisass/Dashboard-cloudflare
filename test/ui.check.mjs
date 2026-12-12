/**
 * Renders the real dashboard (public/app.js) against the real API handler in
 * jsdom, so template/selector errors surface as test failures instead of a
 * blank screen in the browser.
 */
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { handleApi } from '../src/lib/api.js';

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

console.log(fails ? `\n${fails} failure(s)` : '\nUI checks ok');
process.exit(fails ? 1 : 0);
