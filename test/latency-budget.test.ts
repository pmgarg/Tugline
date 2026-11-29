/**
 * F016: latency budgets, measured with the same code as `npm run bench:latency` (scripts/bench-latency.mts) against the
 * mock server on a generated 120-file repository. Asserted, exactly the criterion's budgets:
 *   - the first model request leaves in under 300 ms with a WARM repo-map cache (default settings: it never waits for
 *     the map), median of 9 runs;
 *   - a permission check of a bash command takes under 5 ms at the 95th percentile over the fixed corpus
 *     (test/fixtures/approver-*.json): the p95 of each pass over the corpus, median of 20 passes (over 10 000 samples);
 *   - one turn of the loop adds under 250 ms of harness time, median of 9 runs.
 * Reported, not asserted (the criterion has no budget for them): the first request with a cold cache and with the map
 * prewarmed (median of 3 runs each), printed as test diagnostics.
 *
 * What is timed is Tugline's own time: the mock server runs in this process and answers at once, the first-request
 * clock stops when the request arrives at it, and on Linux the time Tugline's main thread spent runnable but waiting
 * for a CPU that another process had (/proc/self/schedstat) is taken out (`timeBasis: "own"`; on an idle machine own
 * time equals wall time, and the wall-clock figures are reported next to it). Medians keep one slow run (a GC pause)
 * from failing a budget, and `npm test` runs this file in its serial group, after the parallel files, so the
 * other test files do not compete with it for the CPU. For a slower machine, set TUG_LATENCY_HEADROOM to a factor
 * (default 1; 3 triples every budget). The test is never skipped: with no headroom the numbers are the budgets.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { commandCorpus, makeFixtureRepo, runLatencyBench, type LatencyReport } from '../scripts/bench-latency.mts';

const HEADROOM = Math.max(1, Number(process.env.TUG_LATENCY_HEADROOM ?? 1) || 1);
const BUDGET = { firstRequestMs: 300 * HEADROOM, permissionP95Ms: 5 * HEADROOM, turnMs: 250 * HEADROOM };
const BUDGET_RUNS = 9;

let report: LatencyReport | undefined;
async function measured(): Promise<LatencyReport> {
  if (report) return report;
  const repo = makeFixtureRepo();
  try {
    report = await runLatencyBench({ repo, runs: 3, budgetRuns: BUDGET_RUNS, legacy: false });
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

test(`F016: first model request < 300 ms with a warm repo-map cache (median of ${BUDGET_RUNS} runs; cold and prewarmed are reported, not asserted)`, { timeout: 300_000 }, async (t) => {
  const r = await measured();
  const f = r.firstRequest;
  t.diagnostic(`first request (${r.timeBasis} time, ms, median/min/max): warm ${f['default warm']!.median}/${f['default warm']!.min}/${f['default warm']!.max} (${f['default warm']!.runs} runs; wall median ${f['default warm']!.wall?.median}); cold ${f['default cold']!.median} (wall ${f['default cold']!.wall?.median}; ${f['default cold']!.runs} runs, reported only); prewarmed ${f['default prewarmed']!.median} (wall ${f['default prewarmed']!.wall?.median}; ${f['default prewarmed']!.runs} runs, reported only)`);
  assert.equal(r.sourceFiles, 120);
  assert.equal(r.timeBasis, process.platform === 'linux' ? 'own' : r.timeBasis);
  for (const st of [f['default warm']!, r.turnOverhead]) assert.ok(st.median <= st.wall!.median + 0.01, `own time never exceeds wall time: ${JSON.stringify(st)}`);
  assert.equal(f['default warm']!.runs, BUDGET_RUNS);
  assert.ok(f['default warm']!.median < BUDGET.firstRequestMs, `warm: fixture ${r.sourceFiles} files, headroom x${HEADROOM}: ${JSON.stringify(f['default warm'])}`);
  // cold and prewarmed were measured and are in the report (bench:latency prints them), with no budget of their own
  assert.ok(f['default cold']!.runs >= 1 && f['default prewarmed']!.runs >= 1);
});

test('F016: permission check p95 < 5 ms per command over the fixed corpus', { timeout: 300_000 }, async (t) => {
  const r = await measured();
  t.diagnostic(`permission check (${r.timeBasis} time, ms): p95 per pass ${r.permission.passP95} (median of ${r.permission.passes} passes); over all ${r.permission.samples} samples p50 ${r.permission.p50}, p95 ${r.permission.p95}, max ${r.permission.max}; wall clock p95 ${r.permission.wallP95}`);
  assert.ok(r.permission.samples >= 5000);
  assert.ok(r.permission.passes >= 20);
  assert.ok(r.permission.passP95 < BUDGET.permissionP95Ms, `p95 ${r.permission.passP95} ms (median of ${r.permission.passes} passes over the corpus; all samples: p50 ${r.permission.p50}, p95 ${r.permission.p95}, max ${r.permission.max}), headroom x${HEADROOM}`);
});

test(`F016: the loop adds < 250 ms of harness time per turn (instant server, read_file tool, median of ${BUDGET_RUNS} runs)`, { timeout: 300_000 }, async (t) => {
  const r = await measured();
  t.diagnostic(`per turn (${r.timeBasis} time, ms): median ${r.turnOverhead.median}, min ${r.turnOverhead.min}, max ${r.turnOverhead.max} (${r.turnOverhead.runs} runs; wall median ${r.turnOverhead.wall?.median})`);
  assert.equal(r.turnOverhead.runs, BUDGET_RUNS);
  assert.ok(r.turnOverhead.median < BUDGET.turnMs, `per turn ${r.turnOverhead.median} ms (min ${r.turnOverhead.min}, max ${r.turnOverhead.max}), headroom x${HEADROOM}`);
});
