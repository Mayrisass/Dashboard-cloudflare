#!/usr/bin/env node
/**
 * Nothing secret may be committed.
 *
 * This repository is public, and the two ways a key escapes are boring and
 * common: someone pastes one into a doc, or a local `.env`/`.dev.vars` gets
 * `git add -A`'d. Both are cheap to catch here and embarrassing to catch later.
 *
 * Scope: tracked files at HEAD. History is not rescanned on every run (it cannot
 * be fixed by a later commit anyway) — see the note at the end.
 */

import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');

let failures = 0;
function check(name, condition, detail = '') {
  if (condition) console.log(`PASS ${name}`);
  else {
    failures += 1;
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' });
const tracked = git('ls-files').split('\n').filter(Boolean);

/* --------------------------------------------------------------- patterns */

const PATTERNS = [
  ['private key block', /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/],
  ['GitHub classic token', /\bgh[pousr]_[A-Za-z0-9]{36,}/],
  ['GitHub fine-grained token', /\bgithub_pat_[A-Za-z0-9_]{50,}/],
  ['OpenAI-style key', /\bsk-[A-Za-z0-9]{32,}/],
  ['AWS access key id', /\bAKIA[0-9A-Z]{16}\b/],
  ['Slack bot token', /\bxox[baprs]-[A-Za-z0-9-]{20,}/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['Cloudflare API token', /\bCLOUDFLARE_API_TOKEN\s*=\s*["']?[A-Za-z0-9_-]{30,}/],
  ['keyed provider RPC URL', /https:\/\/[^\s"'`)]*(?:alchemy|infura|quicknode|blastapi|getblock)[^\s"'`)]*\/(?:v2|v3)\/[A-Za-z0-9_-]{16,}/],
  ['JSON web token', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
];

const TEXT_EXTENSIONS = /\.(m?js|json|ya?ml|toml|md|txt|sol|html|css|example|vars)$|^\.gitignore$|^LICENSE$/;

const offenders = [];
let scanned = 0;
for (const file of tracked) {
  if (!TEXT_EXTENSIONS.test(file)) continue;
  let text;
  try {
    text = await readFile(join(ROOT, file), 'utf8');
  } catch {
    continue;
  }
  scanned += 1;
  for (const [label, pattern] of PATTERNS) {
    const match = text.match(pattern);
    if (match) offenders.push(`${file}: ${label} (${match[0].slice(0, 24)}…)`);
  }
}

check(`scanned ${scanned} tracked text files`, scanned > 20);
check('no secret-shaped strings in tracked files', offenders.length === 0, offenders.join('\n  '));

/* ------------------------------------------------- local env files stay local */

const gitignore = await readFile(join(ROOT, '.gitignore'), 'utf8');
for (const name of ['.dev.vars', '.env', '.env.local']) {
  check(`${name} is git-ignored`, gitignore.split('\n').map((line) => line.trim()).includes(name) || gitignore.includes(`${name}\n`) || gitignore.includes(name));
  check(`${name} is not tracked`, !tracked.includes(name));
}

check(
  'the local .dev.vars is not tracked',
  !tracked.some((file) => file.startsWith('.dev.vars') && file !== '.dev.vars.example'),
);

/* -------------------------------------- history is documented, not re-scanned */

console.log('');
if (failures > 0) {
  console.error(`${failures} secret check(s) failed`);
  console.error('  A leaked key must be rotated, not just deleted: git history keeps it.');
  process.exit(1);
}
console.log('secret checks ok');
