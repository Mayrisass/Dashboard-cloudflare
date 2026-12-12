#!/usr/bin/env node
/**
 * Documentation consistency.
 *
 * Docs rot in one specific way that hides from reviewers: a sentence says "see
 * README §X" and X was renamed or never written. Nothing breaks, so nothing
 * complains. This suite does the complaining.
 */

import { readdir, readFile } from 'node:fs/promises';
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

const headings = (text) =>
  [...text.matchAll(/^#{1,6}\s+(.+)$/gm)].map((match) => match[1].trim());

const readme = await readFile(join(ROOT, 'README.md'), 'utf8');
const readmeHeadings = new Set(headings(readme));

const docsDir = join(ROOT, 'docs');
const docNames = (await readdir(docsDir)).filter((name) => name.endsWith('.md'));

/* ------------------------- "README §X" must name a real heading */

for (const name of docNames) {
  const text = await readFile(join(docsDir, name), 'utf8');
  for (const match of text.matchAll(/README §"([^"]+)"/g)) {
    check(
      `docs/${name} points at an existing README section: "${match[1]}"`,
      readmeHeadings.has(match[1]),
      'no such heading in README.md',
    );
  }
}

/* ------------------------- relative doc links must resolve */

const targets = [
  ['README.md', readme],
  ...(await Promise.all(docNames.map(async (name) => [`docs/${name}`, await readFile(join(docsDir, name), 'utf8')]))),
];

const linkPattern = /\]\(((?:docs\/)?[\w./-]+\.md)(#[^)]+)?\)/g;
for (const [where, text] of targets) {
  for (const match of text.matchAll(linkPattern)) {
    const target = match[1];
    const resolved = target.startsWith('docs/') ? join(ROOT, target) : join(ROOT, 'docs', target);
    let exists = true;
    try {
      await readFile(resolved, 'utf8');
    } catch {
      exists = false;
    }
    check(`${where} links to a file that exists: ${target}`, exists, resolved);
  }
}

/* ------------------------- documented scripts must exist */

const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));
const documentedScripts = new Set();
for (const [, text] of targets) {
  for (const match of text.matchAll(/npm run ([\w:-]+)/g)) documentedScripts.add(match[1]);
}
for (const script of documentedScripts) {
  check(`npm run ${script} is defined in package.json`, Boolean(pkg.scripts?.[script]));
}

/* ------------------------- measured claims cite a live number */

const suiteCount = (await readdir(join(ROOT, 'test'))).filter((name) => name.endsWith('.check.mjs')).length;
const claimed = readme.match(/(\d+)\s+(?:test\s+)?suites/i);
check(
  'the README does not claim a suite count the folder contradicts',
  !claimed || Number(claimed[1]) === suiteCount,
  `README says ${claimed?.[1]}, test/ holds ${suiteCount}`,
);

console.log('');
if (failures > 0) {
  console.error(`${failures} documentation check(s) failed`);
  process.exit(1);
}
console.log('documentation checks ok');
