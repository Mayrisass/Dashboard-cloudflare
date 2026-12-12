/**
 * public/lib is a copy of src/lib, because Cloudflare serves static assets as
 * files and the browser needs to import the scan code directly.
 *
 * A copy that silently drifts is worse than no copy, so this fails whenever the
 * two disagree.
 */

import { readFile, readdir } from 'node:fs/promises';
import { syncWebLibs, WEB_LIBS } from '../scripts/sync-web-libs.mjs';

let fails = 0;
const check = (label, condition, extra) => {
  if (!condition) fails++;
  console.log(`${condition ? 'PASS' : 'FAIL'} ${label}${condition || extra === undefined ? '' : `\n  ${extra}`}`);
};

const generated = (await readdir(new URL('../public/lib', import.meta.url))).filter((name) => name.endsWith('.js'));

check('public/lib contains the browser modules', WEB_LIBS.every((name) => generated.includes(name)), generated.join(', '));
check('public/lib has no strays', generated.every((name) => WEB_LIBS.includes(name)), generated.join(', '));

for (const name of WEB_LIBS) {
  const source = await readFile(new URL(`../src/lib/${name}`, import.meta.url), 'utf8');
  const copy = await readFile(new URL(`../public/lib/${name}`, import.meta.url), 'utf8');
  const body = copy.replace(/^\/\/ GENERATED FILE[^\n]*\n\n/, '');
  check(`public/lib/${name} matches src/lib/${name}`, body === source, 'run `npm run sync:web`');
  check(`public/lib/${name} is marked generated`, copy.startsWith('// GENERATED FILE'));
}

// Regenerating must be a no-op when everything is in sync.
const written = await syncWebLibs();
check('sync:web is idempotent', written.length === WEB_LIBS.length);

console.log(fails ? `\n${fails} failure(s)` : '\nweb lib checks ok');
process.exit(fails ? 1 : 0);
