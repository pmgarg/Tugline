/**
 * F016: latency budgets, measured with the same code as `npm run bench:latency` (scripts/bench-latency.mts) against the
 * mock server on a generated 120-file repository:
 *   - the first model request leaves in under 300 ms with a warm repo-map cache (default settings: it never waits for the map),
 *     and a cold cache costs it no more;
 *   - a permission check of a bash command takes under 5 ms at the 95th percentile over the fixed corpus
 *     (test/fixtures/approver-*.json);
 *   - one turn of the loop adds under 250 ms of harness time.
 * Each figure is the median of several runs, so one slow run (a GC pause, another process on a 2-core machine) does not
 * fail it. For a slower machine or CI, set TUG_LATENCY_HEADROOM to a factor (default 1; 3 triples every budget). The test
 * is never skipped: with no headroom the numbers are the budgets; a bigger factor only widens them.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { commandCorpus, makeFixtureRepo, runLatencyBench, type LatencyReport } from '../scripts/bench-latency.mts';

const HEADROOM = Math.max(1, Number(process.env.TUG_LATENCY_HEADROOM ?? 1) || 1);
const BUDGET = { firstRequestMs: 300 * HEADROOM, permissionP95Ms: 5 * HEADROOM, turnMs: 250 * HEADROOM };

let report: LatencyReport | undefined;
async function measured(): Promise<LatencyReport> {
  if (report) return report;
  const repo = makeFixtureRepo();
  try {
    report = await runLatencyBench({ repo, runs: 5, legacy: false });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
  return report;
}

test('F016: the permission-check corpus is the fixed one: every bash command of the approver fixtures', () => {
  const c = commandCorpus();
  assert.ok(c.length >= 400, `${c.length} commands`);
  assert.ok(c.includes('npm test'));
});

test('F016: first model request < 300 ms with a warm repo-map cache (median of 5 runs; TUG_LATENCY_HEADROOM widens it)', { timeout: 300_000 }, async () => {
  const r = await measured();
  const note = `fixture ${r.sourceFiles} files, headroom x${HEADROOM}: ${JSON.stringify(r.firstRequest)}`;
  assert.equal(r.sourceFiles, 120);
  assert.ok(r.firstRequest['default warm']!.median < BUDGET.firstRequestMs, `warm: ${note}`);
  assert.ok(r.firstRequest['default prewarmed']!.median < BUDGET.firstRequestMs, `prewarmed: ${note}`);
  assert.ok(r.firstRequest['default cold']!.median < BUDGET.firstRequestMs, `cold: ${note}`);
});

test('F016: permission check p95 < 5 ms per command over the fixed corpus', { timeout: 300_000 }, async () => {
  const r = await measured();
  assert.ok(r.permission.samples >= 5000);
  assert.ok(r.permission.p95 < BUDGET.permissionP95Ms, `p95 ${r.permission.p95} ms (p50 ${r.permission.p50}, max ${r.permission.max}), headroom x${HEADROOM}`);
});

test('F016: the loop adds < 250 ms of harness time per turn (instant server, read_file tool)', { timeout: 300_000 }, async () => {
  const r = await measured();
  assert.ok(r.turnOverhead.median < BUDGET.turnMs, `per turn ${r.turnOverhead.median} ms (min ${r.turnOverhead.min}, max ${r.turnOverhead.max}), headroom x${HEADROOM}`);
});
