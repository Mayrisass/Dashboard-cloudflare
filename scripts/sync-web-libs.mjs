#!/usr/bin/env node
/**
 * Copy the dependency-free scan libraries into ./public/lib so the browser can
 * run the same code as the Worker.
 *
 * Why a copy instead of a symlink: Cloudflare's static assets are deployed as
 * files, so the browser needs the modules inside ./public. To stop the copies
 * drifting, `test/web-libs.check.mjs` fails if any file differs from its source
 * in src/lib.
 */

import { readdir, readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'src', 'lib');
const DEST = join(ROOT, 'public', 'lib');

/** Browser-safe modules: no Node APIs, no KV, no mock fixtures. */
export const WEB_LIBS = ['keccak.js', 'abi.js', 'rpc.js', 'chains.js', 'fiat-token.js'];

export const GENERATED_MARKER = 'GENERATED FILE — source: src/lib/%s. Edit the source and run `npm run sync:web`.';

export async function syncWebLibs() {
  await mkdir(DEST, { recursive: true });
  const written = [];
  for (const name of WEB_LIBS) {
    const source = await readFile(join(SRC, name), 'utf8');
    const banner = `// ${GENERATED_MARKER.replace('%s', name)}\n\n`;
    await writeFile(join(DEST, name), banner + source);
    written.push(name);
  }
  return written;
}

/** Names currently in public/lib, for the drift test. */
export async function listWebLibs() {
  try {
    return (await readdir(DEST)).filter((name) => name.endsWith('.js')).sort();
  } catch {
    return [];
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const written = await syncWebLibs();
  console.log(`synced ${written.length} module(s) into public/lib: ${written.join(', ')}`);
}
