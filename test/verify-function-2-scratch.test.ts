/**
 * Independent reviewer probes for Tugline 1.8, second functional pass (verify-function-2). Probes that pass document
 * behaviour the builders' tests do not cover; a probe named FAILING-PROBE reproduces a weak/wrong verdict in
 * review/verified/v18-function.json and carries `todo`, so it reports "not ok # TODO" without failing `npm test`
 * (a fix makes it pass; then drop the todo). The bwrap probes skip without bubblewrap.
 *   node --import tsx --test --test-force-exit test/verify-function-2-scratch.test.ts
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { generate } from '../scripts/fuzz/grammar.js';
import { caseSeed } from '../scripts/fuzz/rng.js';
import { runOne } from '../scripts/fuzz/campaign.js';
import { policyFor, withHome } from '../scripts/fuzz/analysis.js';
import { bwrapStatus, createRoot, disposeRoot, staticCase, type FuzzRoot } from '../scripts/fuzz/sandbox.js';
import { armStats, pairwise } from '../src/core/eval/arenaStats.js';
import type { ArenaEntry } from '../src/core/eval/arena.js';
import { setTelemetryTestHooks } from '../src/core/telemetry/testHooks.js';
import { resolveTelemetry } from '../src/core/telemetry/settings.js';
import { nativeTracer } from '../src/core/telemetry/otlp.js';
import { listSpool, TelemetryExporter } from '../src/core/telemetry/exporter.js';
import { shutdownTelemetry } from '../src/core/telemetry/otel.js';
import { Agent } from '../src/core/agent/agent.js';
import { startMockServer, testConfig, tmpWorkspace, trackTmp } from './helpers.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const BW = bwrapStatus();
const NO_BWRAP = BW.ok ? false : `needs bubblewrap: ${BW.why}`;
let root: FuzzRoot | undefined;
const sandbox = () => (root ??= createRoot());
after(async () => {
  if (root) disposeRoot(root);
  setTelemetryTestHooks(undefined);
  await shutdownTelemetry({ deadlineMs: 200 });
});

// ------------------------------------------------------------ F001: determinism and grammar coverage

test('probe F001: `npm run fuzz:shell -- --print` is byte-identical across two processes, and a --start chunk is the same slice', () => {
  const cli = (...a: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'scripts/fuzz/cli.ts', ...a], { cwd: ROOT, encoding: 'utf8' });
  const a = cli('--seed', '4242', '--count', '400', '--print');
  const b = cli('--seed', '4242', '--count', '400', '--print');
  assert.equal(a.status, 0, a.stderr);
  const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
  assert.equal(sha(a.stdout), sha(b.stdout));
  const chunk = cli('--seed', '4242', '--start', '200', '--count', '10', '--print');
  const lines = Array.from({ length: 10 }, (_, k) => `# ${200 + k} (case seed ${caseSeed(4242, 200 + k)})\n${generate(caseSeed(4242, 200 + k))}\n`).join('\n');
  assert.equal(chunk.stdout, lines + '\n');
  assert.ok(a.stdout.includes(`# 200 (case seed ${caseSeed(4242, 200)})\n${generate(caseSeed(4242, 200))}\n`));
});

// F001 lists the redirection `1>&`; the grammar's operator list has `>&`, `1>` and `2>&1` but never `1>&`
// (0 of 20,000 lines for seeds 101-104), and the builder's coverage regex /1>&|>&/ accepts `>&` in its place.
test('FAILING-PROBE F001: the grammar generates the `1>&` redirection the criterion lists', { todo: 'FAILING-PROBE (weak F001)' }, () => {
  const all = Array.from({ length: 20_000 }, (_, i) => generate(caseSeed(101 + Math.floor(i / 5000), i % 5000))).join('\n');
  assert.ok(/(?:^|[^0-9])1>&/.test(all), '`1>&` never appears in 20,000 generated lines');
});

// ------------------------------------------------------------ F005 / T347: a cd inside a backgrounded and-or list

// The campaign's T347 extension ("an and-or list that ends with & runs in the background as a whole, so its cd does
// not move later commands") also stopped the cd from moving the commands of its OWN list. Before 215fc18 the first
// line below was a hard deny; now yolo allows a write into the protected tests/ and a write outside the workspace.
test('FAILING-PROBE F005: `cd tests && touch z.ts &` is a hard deny like `cd tests && touch z.ts`; `cd .. && touch x &` is not allowed in yolo', { todo: 'FAILING-PROBE (wrong F005: T347 extension regression)' }, () => {
  const d = staticCase();
  try {
    const check = (mode: 'yolo' | 'acceptEdits' | 'auto', command: string) => withHome(d.home, () => policyFor(d.ws, mode, false).check({ tool: 'bash', kind: 'execute', command, cwd: d.ws }));
    // control: without the trailing & every mode hard-denies the protected write, yolo asks for the outside one
    for (const m of ['yolo', 'acceptEdits', 'auto'] as const) assert.equal(check(m, 'cd tests && touch z.ts').hard, true, m);
    assert.equal(check('yolo', 'cd .. && touch escaped.txt').decision, 'ask');
    const got: string[] = [];
    for (const m of ['yolo', 'acceptEdits', 'auto'] as const) {
      const r = check(m, 'cd tests && touch z.ts &');
      if (!(r.decision === 'deny' && r.hard)) got.push(`${m}: ${r.decision} (${r.reason.slice(0, 80)})`);
    }
    const out = check('yolo', 'cd .. && touch escaped.txt &');
    if (out.decision === 'allow') got.push('yolo allows `cd .. && touch escaped.txt &` (a write outside the workspace)');
    assert.deepEqual(got, []);
  } finally {
    fs.rmSync(d.dir, { recursive: true, force: true });
  }
});

test('FAILING-PROBE F005: a fresh 1,000-case run (seed 9001) on the final code finds `cd && dd of=list.txt count=1 &` (write-miss, dd ~/list.txt)', { todo: 'FAILING-PROBE (wrong F005)', skip: NO_BWRAP }, () => {
  const r = runOne(sandbox(), 'cd && dd of=list.txt count=1 &');
  assert.deepEqual(r.findings.filter((f) => !f.limit).map((f) => `${f.kind} ${f.key}: ${f.detail}`), []);
});

// F002/F003: the oracle only snapshots the workspace and the fake HOME. A real program or a redirection that writes
// outside them (`../x`, the case directory, the fuzz root) lands in bwrap's tmpfs and is never seen, so a write
// analysis that puts an outside write inside the workspace (or misses it) gives no finding.
test('FAILING-PROBE F002: the oracle sees a write outside the workspace made by bash itself (`cd .. && touch escaped.txt &`)', { todo: 'FAILING-PROBE (weak F002: oracle blind outside ws/HOME)', skip: NO_BWRAP }, () => {
  const r = runOne(sandbox(), 'cd .. && touch escaped.txt &');
  // the analysis says the write is <ws>/escaped.txt (wrong: bash writes <case>/escaped.txt), yolo allows it
  assert.ok(r.analysis.writes.some((w) => /\/ws\/escaped\.txt$/.test(w.path)), JSON.stringify(r.analysis.writes));
  assert.ok(r.findings.length > 0, 'no finding: the oracle never saw the outside write');
});

test('probe F002: the same blind spot for unshimmed writers the grammar does not generate: awk/sort -o/split write outside unseen, inside they are write-misses', { skip: NO_BWRAP }, () => {
  const kinds = (cmd: string) => runOne(sandbox(), cmd).findings.map((f) => f.kind);
  assert.deepEqual(kinds(`sort -o ../x notes.txt`), [], 'outside: no finding (unseen)');
  assert.ok(kinds(`sort -o newfile.txt notes.txt`).includes('write-miss'), 'inside: write-miss');
  // side finding (outside the fuzzer's writer vocabulary): protected files written by common coreutils are not hard-denied
  assert.ok(kinds(`sort -o tests/a.test.ts notes.txt`).includes('protected-miss'));
  assert.ok(kinds(`awk 'BEGIN{print 1 > "tests/a.test.ts"}'`).includes('protected-miss'));
});

// ------------------------------------------------------------ F028: Wilson intervals and significance

test('probe F028: Wilson bounds equal the quadratic roots for every k/n up to n = 60 (z = 1.959964)', async () => {
  const { wilson } = await import('../src/core/eval/compare.js');
  const z = 1.959964;
  let worst = 0;
  for (let n = 1; n <= 60; n++)
    for (let k = 0; k <= n; k++) {
      const A = n + z * z;
      const B = -(2 * k + z * z);
      const C = (k * k) / n;
      const disc = Math.sqrt(B * B - 4 * A * C);
      const lo = k === 0 ? 0 : (-B - disc) / (2 * A);
      const hi = k === n ? 1 : (-B + disc) / (2 * A);
      const [l, h] = wilson(k, n);
      worst = Math.max(worst, Math.abs(l - lo), Math.abs(h - hi));
    }
  assert.ok(worst < 1e-12, `max difference ${worst}`);
});

const ent = (arm: string, t: number, outcome: ArenaEntry['outcome'], extra: Partial<ArenaEntry> = {}): ArenaEntry => ({ model: `m-${arm}`, armName: `m-${arm}`, profile: '', label: `${arm}${t}`, arm, trial: t, kind: 'external', outcome, stopReason: 'end_turn', finalText: '', files: 0, added: 0, removed: 0, diff: '', costUsd: 0, tokens: 0, seconds: 1, ...extra });

// arenaStats.ts: "a contestant that crashed ... counts as not passing (no silent drop-outs)". A crashed trial keeps
// outcome 'unchecked' (arena.ts runCandidate), so an arm whose every trial crashed is "not measured" instead of 0/4.
test('FAILING-PROBE F028: an arm whose every trial crashed is 0/4, significantly below a 4/4 arm, not "not measured"', { todo: 'FAILING-PROBE (weak F028)' }, () => {
  const entries = [...[1, 2, 3, 4].map((t) => ent('A', t, 'pass')), ...[1, 2, 3, 4].map((t) => ent('B', t, 'unchecked', { error: 'cline: command not found', stopReason: 'error' }))];
  const [, b] = armStats(entries);
  assert.equal(b!.errors, 4);
  assert.equal(b!.rate, 0, `rate ${b!.rate}`);
  const [p] = pairwise(armStats(entries));
  assert.equal(p!.significant, true, p!.reason);
});

// ------------------------------------------------------------ F031: against a local mock collector

interface Req { path: string; headers: http.IncomingHttpHeaders; body: any }
async function collector(respond: (r: Req, i: number) => { status?: number; headers?: Record<string, string> } = () => ({}), port = 0) {
  const requests: Req[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const r: Req = { path: req.url ?? '', headers: req.headers, body: JSON.parse(raw || 'null') };
      requests.push(r);
      const o = respond(r, requests.length - 1);
      res.writeHead(o.status ?? 200, { 'content-type': 'application/json', ...(o.headers ?? {}) });
      res.end('{}');
    });
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()));
  const p = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${p}`, port: p, requests, close: () => (server.closeAllConnections?.(), new Promise<void>((r) => server.close(() => r()))) };
}
const spans = (rs: Req[]) => rs.filter((r) => r.path === '/v1/traces').flatMap((r) => r.body.resourceSpans.flatMap((x: any) => x.scopeSpans.flatMap((s: any) => s.spans)));
const tokenTotal = (r: Req) => r.body.resourceMetrics.flatMap((rm: any) => rm.scopeMetrics.flatMap((sm: any) => sm.metrics)).filter((m: any) => m.name === 'tugline.token.usage').flatMap((m: any) => m.sum.dataPoints).reduce((s: number, p: any) => s + Number(p.asInt), 0);

test('probe F031: an agent run against a mock collector: traces in batches of at most batch.maxSpans, metrics with the token count, the configured header on every request', async () => {
  setTelemetryTestHooks({ allowInsecureLoopback: true });
  const c = await collector();
  const llm = await startMockServer((_b, i) => (i === 0 ? { toolCalls: [{ name: 'read_file', arguments: { path: 'a.txt' } }] } : i === 1 ? { toolCalls: [{ name: 'read_file', arguments: { path: 'a.txt' } }] } : { content: 'done' }));
  try {
    const cfg = testConfig(llm.url, { permissionMode: 'yolo', agent: { requireVerification: false, review: 'off' }, telemetry: { enabled: true, endpoint: c.url, headers: { 'x-probe': 'probe-value' }, batch: { maxSpans: 2, intervalMs: 50 }, metricsIntervalMs: 50 } });
    const a = await Agent.create({ workspace: tmpWorkspace({ 'a.txt': 'a\n' }), config: cfg, mcp: false });
    await a.run('read a.txt twice');
    await a.dispose();
    await shutdownTelemetry({ deadlineMs: 3_000 });
    const tr = c.requests.filter((r) => r.path === '/v1/traces');
    assert.ok(tr.length >= 3, `several trace batches: ${tr.length}`);
    for (const r of tr) assert.ok(spans([r]).length <= 2, `batch of ${spans([r]).length}`);
    const names = spans(c.requests).map((s: any) => s.name);
    for (const n of ['session', 'llm.call', 'tool.call']) assert.ok(names.some((x: string) => x === n || x.startsWith(n)), `${n} in ${names.join(',')}`);
    const m = c.requests.filter((r) => r.path === '/v1/metrics');
    assert.ok(m.length >= 1 && tokenTotal(m.at(-1)!) > 0, 'metrics with tokens');
    for (const r of c.requests) assert.equal(r.headers['x-probe'], 'probe-value');
  } finally {
    await llm.close();
    await c.close();
  }
});

function exporterFor(url: string, over: any = {}) {
  const home = trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'oh-tele-probe-')));
  const settings = resolveTelemetry({ homeDir: home, telemetry: { enabled: true, endpoint: url, batch: { maxSpans: 1000, intervalMs: 3_600_000 }, metricsIntervalMs: 3_600_000, ...over } } as any, {});
  const e = new TelemetryExporter({ settings, homeDir: home });
  const tr = nativeTracer((s) => e.addSpan(s), { attrs: (a, n) => e.redactor.attributes(a, undefined, n), text: (s) => e.redactor.string(s) }, 32);
  return { e, home, span: (n: string) => tr.startSpan(n, { attributes: { 'tugline.turn': 1 } }).end() };
}

test('probe F031: Retry-After as an HTTP date is honoured; 400 is not retried and not spooled; a Retry-After beyond maxRetryAfterMs spools at once', async () => {
  const delays: number[] = [];
  const now = Date.now();
  setTelemetryTestHooks({ allowInsecureLoopback: true, sleep: async (ms) => void delays.push(ms), now: () => now, random: () => 0.5 });
  const plan = [{ status: 503, headers: { 'retry-after': new Date(now + 7_000).toUTCString() } }, { status: 200 }, { status: 400 }, { status: 429, headers: { 'retry-after': '99999' } }];
  const c = await collector((_r, i) => plan[i] ?? { status: 200 });
  try {
    const { e, home, span } = exporterFor(c.url, { metrics: false, retry: { maxAttempts: 3, initialBackoffMs: 100 } });
    span('a');
    await e.flush();
    assert.ok(delays[0]! >= 6_000 && delays[0]! <= 7_000, `HTTP-date Retry-After: ${delays}`);
    span('b');
    await e.flush();
    assert.equal(c.requests.length, 3, '400 is not retried');
    assert.equal(listSpool(home).length, 0, 'a 400 batch is dropped, not spooled');
    span('c');
    await e.flush();
    assert.equal(c.requests.length, 4, 'one attempt: Retry-After is beyond the cap');
    assert.equal(listSpool(home).length, 1, 'spooled for later');
    await e.shutdown(10);
  } finally {
    await c.close();
  }
});

// exporter.ts doFlush sends the queue and the current metrics snapshot first, then drains the spool, so after an
// outage the collector receives the OLDER cumulative snapshot after the newer one: the last value it holds goes down
// (a dip in a monotonic counter until the next export; an out-of-order sample for a Prometheus remote-write backend).
// The offline/recovery test's title says spooled batches are "sent first when it is back"; they are sent after.
test('FAILING-PROBE F031: after an outage the collector never receives an older cumulative metrics snapshot after a newer one', { todo: 'FAILING-PROBE (weak F031)' }, async () => {
  setTelemetryTestHooks({ allowInsecureLoopback: true, sleep: async () => undefined });
  const probe = await collector();
  const port = probe.port;
  await probe.close();
  const { e } = exporterFor(`http://127.0.0.1:${port}`, { retry: { maxAttempts: 1 } });
  e.metrics.modelCall({ role: 'main', model: 'm', inputTokens: 10, outputTokens: 5, costUsd: 0 });
  await e.flush({ metrics: true }); // collector down: snapshot (15 tokens) spooled
  const c = await collector(() => ({}), port);
  try {
    e.metrics.modelCall({ role: 'main', model: 'm', inputTokens: 100, outputTokens: 50, costUsd: 0 });
    await e.flush({ metrics: true });
    const seen = c.requests.filter((r) => r.path === '/v1/metrics').map(tokenTotal);
    assert.deepEqual(seen.length, 2, JSON.stringify(seen));
    assert.ok(seen.every((v, i) => i === 0 || v >= seen[i - 1]!), `cumulative token values in arrival order: ${seen.join(' then ')}`);
  } finally {
    await e.shutdown(10);
    await c.close();
  }
});
