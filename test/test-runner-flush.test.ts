/**
 * T437: with --test-force-exit a test file's report could be cut off when the parent read its stdout slowly, so tests
 * silently went missing with exit code 0. scripts/test-flush-exit.mjs makes process.exit() wait for stdout first.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PRELOAD = pathToFileURL(path.resolve('scripts/test-flush-exit.mjs')).href;
const CHILD = `const chunk = 'x'.repeat(64 * 1024) + '\\n'; for (let i = 0; i < 64; i++) process.stdout.write(chunk); process.stdout.write('END\\n'); process.exit(3);`;

/** Runs the child and reads its stdout slowly (paused at first, as a busy parent would). */
function runSlow(preload: boolean): Promise<{ bytes: number; end: boolean; code: number | null }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...(preload ? ['--import', PRELOAD] : []), '-e', CHILD], { stdio: ['ignore', 'pipe', 'inherit'] });
    let bytes = 0;
    let tail = '';
    child.stdout.pause();
    setTimeout(() => child.stdout.resume(), 300);
    child.stdout.on('data', (d: Buffer) => ((bytes += d.length), (tail = (tail + d.toString()).slice(-8))));
    let code: number | null = null;
    child.on('exit', (c) => (code = c));
    child.on('close', () => resolve({ bytes, end: tail.includes('END'), code }));
  });
}

test('T437: process.exit() in a test process waits until its report is written out to a slow reader, and keeps the exit code', async () => {
  const r = await runSlow(true);
  assert.equal(r.code, 3);
  assert.ok(r.end, `the whole output arrived (${r.bytes} bytes)`);
  assert.equal(r.bytes, 64 * (64 * 1024 + 1) + 4);
});

test('T437: scripts/run-tests.mjs loads the preload into every test process', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync('scripts/run-tests.mjs', 'utf8');
  assert.match(src, /test-flush-exit\.mjs/);
  assert.match(src, /--test-force-exit/);
});
