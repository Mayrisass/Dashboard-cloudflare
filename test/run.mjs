#!/usr/bin/env node
/**
 * Test runner: executes each *.check.mjs in this folder and reports a summary.
 * No test framework, because the whole project deliberately has zero runtime
 * dependencies.
 */

import { spawn } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

function run(file) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [join(HERE, file)], { stdio: 'inherit' });
    child.on('exit', (code) => resolve({ file, code: code ?? 1, ms: Date.now() - started }));
  });
}

const files = (await readdir(HERE)).filter((name) => name.endsWith('.check.mjs')).sort();

let failed = 0;
for (const file of files) {
  console.log(`\n── ${file} ${'─'.repeat(Math.max(0, 52 - file.length))}`);
  const result = await run(file);
  if (result.code !== 0) failed++;
  console.log(`${result.code === 0 ? '✓' : '✗'} ${file} (${result.ms}ms)`);
}

console.log(`\n${failed === 0 ? '✓ all suites passed' : `✗ ${failed} suite(s) failed`} — ${files.length} file(s)`);
process.exit(failed === 0 ? 0 : 1);
