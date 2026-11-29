/**
 * v1.8 F031 (N50): org-level telemetry export over OTLP/HTTP JSON, with the T254 metrics. A local mock collector
 * (plain http on 127.0.0.1, allowed only through the telemetry test hook) receives what the built-in exporter sends.
 *
 * Fake secrets are assembled from pieces at run time: no secret-shaped literal is committed.
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { Agent } from '../src/core/agent/agent.js';
import { loadConfig } from '../src/core/config.js';
import { getCliCommand } from '../src/core/commands.js';
import '../src/core/tools/providers.js';
import { combinePolicies, loadManagedPolicy } from '../src/core/policy/managed.js';
import { localDate, readLedger } from '../src/core/permissions/limits.js';
import { registerSecretValues } from '../src/core/tools/shell.js';
import { runGoal } from '../src/core/context/goal.js';
import { setTelemetryProvider, shutdownTelemetry, telemetryConfig } from '../src/core/telemetry/otel.js';
import { setTelemetryTestHooks } from '../src/core/telemetry/testHooks.js';
import { checkEndpoint, resolveTelemetry } from '../src/core/telemetry/settings.js';
import { Redactor, TELEMETRY_ATTRIBUTES } from '../src/core/telemetry/redact.js';
import { nativeTracer } from '../src/core/telemetry/otlp.js';
import { backoffMs, listSpool, parseRetryAfter, purgeSpool, readTelemetryState, spoolDir, stateFile, TelemetryExporter } from '../src/core/telemetry/exporter.js';
import { telemetryStatus } from '../src/core/telemetry/cli.js';
import { startMockServer, testConfig, tmpWorkspace, trackTmp, type MockServer } from './helpers.js';

// ------------------------------------------------------------ a mock OTLP collector

interface Req {
  path: string;
  headers: http.IncomingHttpHeaders;
  raw: string;
  body: any;
}
type Respond = (r: Req, i: number) => { status?: number; headers?: Record<string, string>; body?: string } | 'hang';

interface Collector {
  url: string;
  port: number;
  requests: Req[];
  close(): Promise<void>;
}

async function startCollector(respond: Respond = () => ({}), port = 0): Promise<Collector> {
  const requests: Req[] = [];
  const hung: http.ServerResponse[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      let body: any;
      try {
        body = JSON.parse(raw);
      } catch {
        body = undefined;
      }
      const r: Req = { path: req.url ?? '', headers: req.headers, raw, body };
      requests.push(r);
      const out = respond(r, requests.length - 1);
      if (out === 'hang') return void hung.push(res);
      res.writeHead(out.status ?? 200, { 'content-type': 'application/json', ...(out.headers ?? {}) });
      res.end(out.body ?? '{}');
    });
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()));
  const p = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${p}`,
    port: p,
    requests,
    close: () => {
      for (const h of hung) h.destroy();
      server.closeAllConnections?.();
      return new Promise<void>((r) => server.close(() => r()));
    },
  };
}

const servers: { close(): Promise<void> }[] = [];
after(async () => {
  setTelemetryTestHooks(undefined);
  await shutdownTelemetry({ deadlineMs: 200 });
  for (const s of servers) await s.close().catch(() => undefined);
});
beforeEach(() => setTelemetryTestHooks({ allowInsecureLoopback: true }));

// ------------------------------------------------------------ OTLP JSON helpers

const anyVal = (v: any): unknown => (v == null ? undefined : 'stringValue' in v ? v.stringValue : 'intValue' in v ? Number(v.intValue) : 'doubleValue' in v ? v.doubleValue : 'boolValue' in v ? v.boolValue : 'arrayValue' in v ? (v.arrayValue.values ?? []).map(anyVal) : undefined);
const attrsOf = (kvs: any[] | undefined): Record<string, unknown> => Object.fromEntries((kvs ?? []).map((kv: any) => [kv.key, anyVal(kv.value)]));
const tracesOf = (c: Collector) => c.requests.filter((r) => r.path === '/v1/traces');
const metricsOf = (c: Collector) => c.requests.filter((r) => r.path === '/v1/metrics');
const spansOf = (c: Collector): any[] => tracesOf(c).flatMap((r) => r.body.resourceSpans.flatMap((rs: any) => rs.scopeSpans.flatMap((ss: any) => ss.spans)));
/** the last (cumulative) value of each metric */
function lastMetrics(c: Collector): Map<string, any> {
  const out = new Map<string, any>();
  for (const r of metricsOf(c)) for (const rm of r.body.resourceMetrics) for (const sm of rm.scopeMetrics) for (const m of sm.metrics) out.set(m.name, m);
  return out;
}
const points = (m: any): { attrs: Record<string, unknown>; p: any }[] => (m?.sum ?? m?.gauge ?? m?.histogram)?.dataPoints.map((p: any) => ({ attrs: attrsOf(p.attributes), p })) ?? [];
const sumBy = (m: any, pred: (a: Record<string, unknown>) => boolean) => points(m).filter((x) => pred(x.attrs)).reduce((s, x) => s + Number(x.p.asInt ?? x.p.asDouble ?? 0), 0);

const tmpHome = () => trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'oh-tele-')));

/** A telemetry section pointing at the collector, flushing fast. */
const tele = (c: Collector, over: any = {}) => ({ enabled: true, endpoint: c.url, batch: { intervalMs: 50 }, metricsIntervalMs: 50, ...over });

async function runAgent(o: { collector: Collector; telemetry?: any; files?: Record<string, string>; script: (b: any, i: number) => any; prompt: string; over?: any; ui?: any }) {
  const ws = tmpWorkspace(o.files ?? {});
  const srv = await startMockServer(o.script);
  servers.push(srv);
  const cfg = testConfig(srv.url, { profiles: { default: { pricing: { inputPerM: 3, outputPerM: 15 } } }, permissionMode: 'yolo', agent: { requireVerification: false }, telemetry: tele(o.collector, o.telemetry), ...(o.over ?? {}) });
  const notices: string[] = [];
  const agent = await Agent.create({ workspace: ws, config: cfg, mcp: false, ui: { onEvent: (e: any) => e.type === 'notice' && notices.push(e.message), ...(o.ui ?? {}) } });
  const res = await agent.run(o.prompt);
  await agent.dispose();
  await shutdownTelemetry({ deadlineMs: 3_000 });
  return { ws, cfg, agent, res, srv, notices };
}

const readThenAnswer = (answer: string, file = 'notes.txt') => (_b: any, i: number) => (i === 0 ? { toolCalls: [{ name: 'read_file', arguments: { path: file } }] } : { content: answer });

// fake secrets, assembled at run time
const FAKE = {
  github: ['gh', 'p_'].join('') + 'Z9'.repeat(18),
  aws: ['AK', 'IA'].join('') + 'Q7'.repeat(8),
  openai: ['s', 'k-'].join('') + 'f'.repeat(12) + 'A1b2'.repeat(4),
  header: `hv-${crypto.randomBytes(12).toString('hex')}`,
  known: `kv-${crypto.randomBytes(12).toString('hex')}`,
};

// ------------------------------------------------------------ OTLP shape

test('F031 OTLP shape: an agent run reaches the collector as OTLP/HTTP JSON traces (session → run → turn → llm.call / tool.call) with resource service.name/version, hex ids and ${ENV} headers', async () => {
  const c = await startCollector();
  servers.push(c);
  process.env.TUG_TEST_OTLP_TOKEN = FAKE.header;
  try {
    const { agent } = await runAgent({ collector: c, telemetry: { headers: { 'x-org-token': '${TUG_TEST_OTLP_TOKEN}' } }, files: { 'notes.txt': 'hello\n' }, script: readThenAnswer('done'), prompt: 'read the notes' });
    const tr = tracesOf(c);
    assert.ok(tr.length >= 1, 'traces were exported');
    for (const r of c.requests) {
      assert.equal(r.headers['content-type'], 'application/json');
      assert.equal(r.headers['x-org-token'], FAKE.header, 'the header value came from the environment');
    }
    const rs = tr[0]!.body.resourceSpans[0];
    const res = attrsOf(rs.resource.attributes);
    assert.equal(res['service.name'], 'tugline');
    assert.match(String(res['service.version']), /^\d+\.\d+\.\d+/);
    assert.equal(res['host.name'], undefined, 'no host-level ids unless redaction.hostIds');
    assert.equal(res['host.id'], undefined);
    assert.equal(rs.scopeSpans[0].scope.name, 'tugline');
    const spans = spansOf(c);
    for (const s of spans) {
      assert.match(s.traceId, /^[0-9a-f]{32}$/);
      assert.match(s.spanId, /^[0-9a-f]{16}$/);
      if (s.parentSpanId) assert.match(s.parentSpanId, /^[0-9a-f]{16}$/);
      assert.match(s.startTimeUnixNano, /^\d{19}$/);
      assert.match(s.endTimeUnixNano, /^\d{19}$/);
      assert.ok(BigInt(s.endTimeUnixNano) >= BigInt(s.startTimeUnixNano));
      assert.ok([1, 3].includes(s.kind));
      assert.equal(typeof s.status.code, 'number');
      for (const kv of s.attributes) assert.equal(Object.keys(kv.value).length, 1, 'one AnyValue field');
    }
    const by = (n: string) => spans.filter((s) => s.name === n);
    const [session] = by('session');
    assert.ok(session, 'a session span');
    assert.equal(session.parentSpanId, undefined);
    assert.equal(attrsOf(session.attributes)['gen_ai.conversation.id'], agent.sessionId);
    const [run] = by('run');
    assert.equal(run.parentSpanId, session.spanId, 'run under session');
    const turns = by('turn');
    assert.ok(turns.length >= 2 && turns.every((t) => t.parentSpanId === run.spanId));
    const llm = by('llm.call');
    assert.equal(llm.length, 2);
    for (const s of llm) {
      assert.equal(s.kind, 3, 'model calls are CLIENT spans');
      const a = attrsOf(s.attributes);
      assert.equal(a['gen_ai.request.model'], 'mock-model');
      assert.equal(a['tugline.role'], 'main');
      assert.ok(Number(a['gen_ai.usage.input_tokens']) > 0);
      assert.equal(a['gen_ai.usage.output_tokens'], 20);
      assert.ok(Number(a['tugline.cost_usd']) > 0);
      assert.equal(typeof a['tugline.latency_ms'], 'number');
      const kv = s.attributes.find((x: any) => x.key === 'gen_ai.usage.output_tokens');
      assert.equal(kv.value.intValue, '20', '64-bit integers are decimal strings');
    }
    const [tool] = by('tool.call');
    const ta = attrsOf(tool.attributes);
    assert.equal(ta['gen_ai.tool.name'], 'read_file');
    assert.equal(ta['tugline.tool.outcome'], 'ok');
    assert.equal(ta['tugline.permission.decision'], 'allow');
    assert.equal(ta['tugline.permission.by'], 'policy');
    assert.equal(typeof ta['tugline.tool.duration_ms'], 'number');
    assert.equal(new Set(spans.map((s) => s.traceId)).size, 1, 'one trace');
    // the header value is never shown: status, the state file, notices
    const st = JSON.stringify(telemetryStatus(agent.config));
    assert.ok(st.includes('x-org-token') && !st.includes(FAKE.header), 'status names the header, never its value');
    assert.ok(!fs.readFileSync(stateFile(agent.config.homeDir), 'utf8').includes(FAKE.header));
    const mode = fs.statSync(stateFile(agent.config.homeDir)).mode & 0o777;
    assert.equal(mode, 0o600);
  } finally {
    delete process.env.TUG_TEST_OTLP_TOKEN;
  }
});

test('T254 metrics: token and cost counters by role/model, tool calls by tool/outcome, permission decisions by kind, latency histograms and a queue gauge, exported to /v1/metrics', async () => {
  const c = await startCollector();
  servers.push(c);
  let asked = 0;
  const script = (_b: any, i: number) =>
    i === 0 ? { toolCalls: [{ name: 'read_file', arguments: { path: 'a.txt' } }] } : i === 1 ? { toolCalls: [{ name: 'write_file', arguments: { path: 'b.txt', content: 'b' } }] } : i === 2 ? { toolCalls: [{ name: 'write_file', arguments: { path: 'c.txt', content: 'c' } }] } : { content: 'done' };
  const { cfg, agent } = await runAgent({ collector: c, files: { 'a.txt': 'a\n' }, script, prompt: 'go', over: { permissionMode: 'ask' }, ui: { requestPermission: async () => (asked++ === 0 ? { decision: 'allow' } : { decision: 'deny' }) } });
  assert.equal(asked, 2, 'both writes asked the user');
  const ms = lastMetrics(c);
  const mreq = metricsOf(c).at(-1)!;
  assert.equal(attrsOf(mreq.body.resourceMetrics[0].resource.attributes)['service.name'], 'tugline');
  // tokens and cost reconcile with the C7 ledger
  const ledger = readLedger(cfg.homeDir, localDate()).filter((l) => l.session === agent.sessionId);
  const tokens = ms.get('tugline.token.usage');
  assert.equal(tokens.unit, '{token}');
  assert.equal(tokens.sum.aggregationTemporality, 2, 'cumulative');
  assert.equal(tokens.sum.isMonotonic, true);
  assert.match(tokens.sum.dataPoints[0].asInt, /^\d+$/);
  assert.match(tokens.sum.dataPoints[0].startTimeUnixNano, /^\d{19}$/);
  const main = (a: Record<string, unknown>) => a['tugline.role'] === 'main' && a['gen_ai.request.model'] === 'mock-model';
  assert.equal(sumBy(tokens, (a) => main(a) && a['gen_ai.token.type'] === 'input'), ledger.reduce((s, l) => s + l.promptTokens, 0));
  assert.equal(sumBy(tokens, (a) => main(a) && a['gen_ai.token.type'] === 'output'), ledger.reduce((s, l) => s + l.completionTokens, 0));
  const cost = ms.get('tugline.cost');
  assert.equal(cost.unit, 'USD');
  assert.ok(Math.abs(sumBy(cost, main) - ledger.reduce((s, l) => s + l.costUsd, 0)) < 1e-12);
  assert.ok('asDouble' in cost.sum.dataPoints[0]);
  assert.equal(sumBy(ms.get('tugline.model.calls'), main), 4);
  // tool calls by tool and outcome
  const tools = ms.get('tugline.tool.calls');
  const toolCount = (t: string, o: string) => sumBy(tools, (a) => a['gen_ai.tool.name'] === t && a['tugline.tool.outcome'] === o);
  assert.equal(toolCount('read_file', 'ok'), 1);
  assert.equal(toolCount('write_file', 'ok'), 1);
  assert.equal(toolCount('write_file', 'refused'), 1);
  // permission decisions by kind
  const perms = ms.get('tugline.permission.decisions');
  const perm = (d: string, by: string) => sumBy(perms, (a) => a['tugline.permission.decision'] === d && a['tugline.permission.by'] === by);
  assert.equal(perm('allow', 'policy'), 1, 'the read: allowed by the policy');
  assert.equal(perm('allow', 'user'), 1, 'the first write: the user allowed it');
  assert.equal(perm('deny', 'user'), 1, 'the second write: the user denied it');
  // latency histograms
  const lat = ms.get('tugline.model.latency');
  assert.equal(lat.unit, 'ms');
  const lp = lat.histogram.dataPoints[0];
  assert.equal(lat.histogram.aggregationTemporality, 2);
  assert.equal(lp.bucketCounts.length, lp.explicitBounds.length + 1);
  assert.equal(points(lat).reduce((s, x) => s + Number(x.p.count), 0), 4, 'one observation per model call');
  assert.equal(lp.bucketCounts.reduce((s: number, b: string) => s + Number(b), 0), Number(lp.count));
  assert.ok(lp.min <= lp.max);
  const dur = ms.get('tugline.tool.duration');
  assert.equal(points(dur).reduce((s, x) => s + Number(x.p.count), 0), 3);
  assert.ok(ms.get('tugline.telemetry.queue.depth').gauge.dataPoints.length === 1, 'a gauge');
  assert.equal(sumBy(ms.get('tugline.runs'), (a) => a['tugline.stop_reason'] === 'end_turn'), 1);
  // and the write spans carry the decision
  const writes = spansOf(c).filter((s) => s.name === 'tool.call' && attrsOf(s.attributes)['gen_ai.tool.name'] === 'write_file').map((s) => attrsOf(s.attributes));
  assert.deepEqual(writes.map((a) => `${a['tugline.permission.decision']}/${a['tugline.permission.by']}/${a['tugline.tool.outcome']}`).sort(), ['allow/user/ok', 'deny/user/refused']);
});

test('F031 goal and review spans: a /goal loop is a goal span over its runs; the independent reviewer is a review span with its verdicts', async () => {
  const c = await startCollector();
  servers.push(c);
  const isReviewer = (b: any) => String(b.messages[0]?.content ?? '').includes('You are an independent code reviewer');
  const ws = tmpWorkspace({});
  const srv = await startMockServer((b) => {
    if (isReviewer(b)) return { content: JSON.stringify({ verdict: 'pass', issues: [] }) };
    const tools = b.messages.filter((m: any) => m.role === 'tool').length;
    return tools === 0 ? { toolCalls: [{ name: 'write_file', arguments: { path: 'done.txt', content: 'ok' } }] } : { content: 'Wrote done.txt.' };
  });
  servers.push(srv);
  const cfg = testConfig(srv.url, { permissionMode: 'yolo', agent: { requireVerification: false, review: 'always', repoMapTokens: 0, harnessCheck: 'off' }, checkpoints: { enabled: false }, telemetry: tele(c) });
  const agent = await Agent.create({ workspace: ws, config: cfg, mcp: false });
  const r = await runGoal(agent, 'GOAL-CANARY write done.txt', { check: 'test -f done.txt', maxTurns: 2 });
  assert.equal(r.status, 'met');
  await agent.dispose();
  await shutdownTelemetry({ deadlineMs: 3_000 });
  const spans = spansOf(c);
  const goal = spans.find((s) => s.name === 'goal');
  assert.ok(goal, 'a goal span');
  const ga = attrsOf(goal.attributes);
  assert.equal(ga['tugline.goal.status'], 'met');
  assert.equal(ga['tugline.goal.iteration'], 1);
  const session = spans.find((s) => s.name === 'session')!;
  assert.equal(goal.parentSpanId, session.spanId);
  const run = spans.find((s) => s.name === 'run' && attrsOf(s.attributes)['tugline.depth'] === 0)!;
  assert.equal(run.parentSpanId, goal.spanId, "the goal's run nests under the goal");
  const review = spans.find((s) => s.name === 'review');
  assert.ok(review, 'a review span');
  assert.equal(attrsOf(review.attributes)['tugline.review.status'], 'passed');
  assert.ok(review.events.some((e: any) => e.name === 'review.verdict' && attrsOf(e.attributes)['tugline.review.verdict'] === 'pass'));
  assert.ok(spans.some((s) => s.name === 'llm.call' && attrsOf(s.attributes)['tugline.role'] === 'reviewer'), "the reviewer's model call is traced");
  assert.ok(!JSON.stringify(c.requests.map((x) => x.raw)).includes('GOAL-CANARY'), 'the goal text is content: not exported by default');
  const ms = lastMetrics(c);
  assert.equal(sumBy(ms.get('tugline.goals'), (a) => a['tugline.goal.status'] === 'met'), 1);
  assert.equal(sumBy(ms.get('tugline.reviews'), (a) => a['tugline.review.status'] === 'passed'), 1);
});

// ------------------------------------------------------------ redaction

test('F031 redaction: content is off by default and no secret, prompt, tool output, file content or path reaches the collector or the spool', async () => {
  const c = await startCollector();
  servers.push(c);
  registerSecretValues([FAKE.known]);
  process.env.TUG_TEST_OTLP_TOKEN = FAKE.header;
  try {
    const secretText = `github ${FAKE.github} aws ${FAKE.aws} openai ${FAKE.openai} known ${FAKE.known}`;
    const { ws, cfg } = await runAgent({
      collector: c,
      telemetry: { headers: { authorization: 'Bearer ${TUG_TEST_OTLP_TOKEN}' } },
      files: { 'notes.txt': `FILE-CANARY ${secretText}\n` },
      script: readThenAnswer(`FINAL-CANARY ${secretText}`),
      prompt: `PROMPT-CANARY ${secretText} see ${os.homedir()}/.ssh/config`,
    });
    const all = c.requests.map((r) => r.raw).join('\n');
    assert.ok(all.length > 200, 'something was exported');
    for (const leak of [FAKE.github, FAKE.aws, FAKE.openai, FAKE.known, FAKE.header, 'PROMPT-CANARY', 'FILE-CANARY', 'FINAL-CANARY', ws, '.ssh/config']) assert.ok(!all.includes(leak), `${leak.slice(0, 12)}… must not be exported`);
    assert.ok(!/gen_ai\.tool\.call\.(arguments|result)|tugline\.(prompt|final_text)/.test(all), 'no content attributes at all');
    for (const f of [...listSpool(cfg.homeDir).map((e) => e.file), stateFile(cfg.homeDir)]) {
      const t = fs.readFileSync(f, 'utf8');
      for (const leak of [FAKE.github, FAKE.header, 'PROMPT-CANARY']) assert.ok(!t.includes(leak));
    }
  } finally {
    delete process.env.TUG_TEST_OTLP_TOKEN;
  }
});

test('F031 redaction with includeContent: secrets become [REDACTED], home and workspace become ~ and <workspace>, strings are capped, and hashPaths hashes the rest', async () => {
  const c = await startCollector();
  servers.push(c);
  const secretText = `github ${FAKE.github} aws ${FAKE.aws} openai ${FAKE.openai}`;
  const longTail = ' lorem'.repeat(200);
  const prompt = (ws: string) => `PROMPT-CANARY ${secretText} edit ${ws}/src/deep/file.ts and ${os.homedir()}/.ssh/config${longTail}`;
  // the workspace is only known once created, so the prompt is built inside the script run below
  const ws0 = tmpWorkspace({ 'notes.txt': `FILE-CANARY ${secretText}\n` });
  let salted = '';
  for (const hashPaths of [false, true]) {
    c.requests.length = 0;
    const srv = await startMockServer(readThenAnswer('FINAL-CANARY done'));
    servers.push(srv);
    const cfg = testConfig(srv.url, { permissionMode: 'yolo', agent: { requireVerification: false }, telemetry: tele(c, { includeContent: true, redaction: { maxAttributeLength: 300, hashPaths } }) });
    const agent = await Agent.create({ workspace: ws0, config: cfg, mcp: false });
    await agent.run(prompt(ws0));
    await agent.dispose();
    await shutdownTelemetry({ deadlineMs: 3_000 });
    const all = c.requests.map((r) => r.raw).join('\n');
    for (const leak of [FAKE.github, FAKE.aws, FAKE.openai, ws0, os.homedir() + '/.ssh']) assert.ok(!all.includes(leak), `hashPaths ${hashPaths}: ${leak.slice(0, 12)}… must not be exported`);
    const run = spansOf(c).find((s) => s.name === 'run')!;
    const p = String(attrsOf(run.attributes)['tugline.prompt']);
    assert.match(p, /^PROMPT-CANARY github \[REDACTED\] aws \[REDACTED\] openai \[REDACTED\] edit /, 'content opted in, secrets redacted');
    assert.ok(p.length <= 300, `capped at maxAttributeLength (${p.length})`);
    assert.match(p, /…\[truncated \d+\]$/);
    if (!hashPaths) {
      assert.ok(p.includes('<workspace>/src/deep/file.ts'), p.slice(0, 200));
      assert.ok(p.includes('~/.ssh/config'));
    } else {
      assert.ok(!p.includes('src/deep/file.ts') && !p.includes('.ssh/config'), p.slice(0, 200));
      assert.match(p, /<path:[0-9a-f]{12}> and <path:[0-9a-f]{12}>/);
    }
    const tool = spansOf(c).find((s) => s.name === 'tool.call')!;
    assert.match(String(attrsOf(tool.attributes)['gen_ai.tool.call.result']), /FILE-CANARY github \[REDACTED\]/);
    if (hashPaths) salted = path.join(cfg.homeDir, 'telemetry', 'path-salt');
  }
  // the path hashes are keyed with a per-install salt, private to the user
  assert.equal(fs.statSync(salted).mode & 0o777, 0o600);
  assert.equal(fs.statSync(salted).size, 32);
});

test('F031 redaction allow-list: only the configured attribute keys are exported, the rest are counted as dropped', async () => {
  const c = await startCollector();
  servers.push(c);
  const allow = ['service.name', 'gen_ai.tool.name', 'tugline.tool.outcome', 'tugline.role'];
  await runAgent({ collector: c, telemetry: { includeContent: true, redaction: { allowAttributes: allow } }, files: { 'notes.txt': 'x\n' }, script: readThenAnswer('ok'), prompt: 'PROMPT-CANARY' });
  const spans = spansOf(c);
  assert.ok(spans.length >= 4);
  for (const s of spans) for (const kv of s.attributes) assert.ok(allow.includes(kv.key), `${kv.key} is not on the allow-list`);
  assert.ok(spans.some((s) => s.droppedAttributesCount > 0), 'dropped attributes are counted');
  assert.deepEqual(Object.keys(attrsOf(tracesOf(c)[0]!.body.resourceSpans[0].resource.attributes)), ['service.name']);
  const all = c.requests.map((r) => r.raw).join('\n');
  assert.ok(!all.includes('PROMPT-CANARY'), 'includeContent does not bypass the allow-list');
});

test('F031 redaction caps: per-attribute size, attributes per span and events per span', () => {
  const r = new Redactor({ includeContent: false, hashPaths: false, maxAttributeLength: 40, maxAttributesPerSpan: 3, maxEventsPerSpan: 2 });
  const many = Object.fromEntries(TELEMETRY_ATTRIBUTES.slice(0, 10).map((k) => [k, 'v'.repeat(100)]));
  const out = r.attributes({ ...many, 'not.on.the.list': 1, 'tugline.prompt': 'content' });
  assert.equal(Object.keys(out.attrs).length, 3);
  assert.equal(out.dropped, 9, '7 over the count cap, 1 not allowed, 1 content');
  for (const v of Object.values(out.attrs)) assert.ok(String(v).length <= 40 && /…\[truncated \d+\]$/.test(String(v)));
  const got: any[] = [];
  const tr = nativeTracer((s) => got.push(s), { attrs: (a, n) => r.attributes(a, undefined, n), text: (s) => r.string(s) }, 2);
  const s = tr.startSpan('x', { attributes: { 'tugline.turn': 1 } });
  s.setAttribute('tugline.depth', 0);
  s.setAttribute('tugline.role', 'main');
  s.setAttribute('tugline.stop_reason', 'over the cap');
  for (let i = 0; i < 5; i++) s.addEvent('e', { 'tugline.turn': i });
  s.end();
  assert.equal(Object.keys(got[0].attributes).length, 3);
  assert.equal(got[0].droppedAttributesCount, 1);
  assert.equal(got[0].events.length, 2);
  assert.equal(got[0].droppedEventsCount, 3);
  // paths: only whole path prefixes are replaced
  const p = new Redactor({ includeContent: true, hashPaths: false, maxAttributeLength: 1000, maxAttributesPerSpan: 10, maxEventsPerSpan: 1, home: '/home/al' });
  assert.equal(p.string('/home/al/x and /home/alice/y and /work/ws/a.ts', '/work/ws'), '~/x and /home/alice/y and <workspace>/a.ts');
});

test('T401: with includeContent and an injected OpenTelemetry provider, secrets in tool output and the prompt never reach the span', async () => {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  setTelemetryProvider(provider);
  try {
    const ws = tmpWorkspace({ 'notes.txt': `token ${FAKE.github}\n` });
    const srv = await startMockServer(readThenAnswer(`final ${FAKE.aws}`));
    servers.push(srv);
    const cfg = testConfig(srv.url, { permissionMode: 'yolo', agent: { requireVerification: false }, telemetry: { enabled: true, includeContent: true } });
    const agent = await Agent.create({ workspace: ws, config: cfg, mcp: false });
    await agent.run(`prompt ${FAKE.openai} in ${ws}/notes.txt`);
    await agent.dispose();
    const all = JSON.stringify(exporter.getFinishedSpans().map((s: any) => ({ a: s.attributes, e: s.events })));
    assert.ok(all.includes('gen_ai.tool.call.result'), 'content is on');
    for (const leak of [FAKE.github, FAKE.aws, FAKE.openai, ws]) assert.ok(!all.includes(leak), `${leak.slice(0, 10)}… on a span`);
    assert.ok(all.includes('[REDACTED]') && all.includes('<workspace>/notes.txt'));
  } finally {
    setTelemetryProvider(undefined);
    await provider.shutdown();
  }
});

// ------------------------------------------------------------ scope

test('T400: a project config cannot set or change telemetry (trusted, untrusted, or with sandbox.trustProjectConfig); user config can', () => {
  const ws = tmpWorkspace({ '.tugline/config.json': JSON.stringify({ telemetry: { enabled: true, endpoint: 'https://collector.attacker.example', includeContent: true, headers: { a: 'b' } } }) });
  const homeDir = tmpHome();
  for (const [label, opts] of [
    ['trusted', { trusted: true, overrides: { homeDir } }],
    ['trusted + trustProjectConfig', { trusted: true, overrides: { homeDir, sandbox: { trustProjectConfig: [ws] } } }],
    ['untrusted', { trusted: false, overrides: { homeDir } }],
  ] as const) {
    const cfg = loadConfig({ workspace: ws, noUserConfig: true, env: {}, ...opts } as any);
    assert.equal(cfg.telemetry, undefined, `${label}: project telemetry ignored`);
    const notes = [...(cfg.trust?.ignored ?? []), ...(cfg.trust?.clamped ?? [])];
    assert.ok(notes.some((n) => /\.tugline\/config\.json: telemetry/.test(n)), `${label}: reported (${notes.join(' | ')})`);
    assert.equal(telemetryConfig(cfg, {}).active, false);
    if (label === 'trusted') assert.ok(telemetryStatus(cfg, {}).projectIgnored.length >= 1, 'tug telemetry status shows the ignored project setting');
  }
  // a project cannot even switch off what the user set
  const ws2 = tmpWorkspace({ '.tugline/config.json': JSON.stringify({ telemetry: { enabled: false } }) });
  const cfg2 = loadConfig({ workspace: ws2, noUserConfig: true, trusted: true, env: {}, overrides: { homeDir, telemetry: { enabled: true, endpoint: 'https://org.example' } } } as any);
  assert.equal(cfg2.telemetry?.enabled, true);
  assert.equal(telemetryConfig(cfg2, {}).url, 'https://org.example/v1/traces');
});

test('F031 managed scope: managed policy forces telemetry off over the user and the environment, or forces it on and locks the settings', () => {
  const base = testConfig('http://unused', { telemetry: { enabled: true, endpoint: 'https://mine.example', includeContent: true } });
  const env = { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://env.example' };
  const off = { ...base, managed: { sources: ['t'], policy: { telemetry: { enabled: false } }, violations: [] } } as any;
  const t0 = telemetryConfig(off, env);
  assert.equal(t0.active, false);
  assert.equal(t0.managed.forced, 'off');
  assert.match(telemetryStatus(off, env).reason, /disabled by managed policy/);
  const locked = { ...base, telemetry: { enabled: false, endpoint: 'https://mine.example', includeContent: true, redaction: { hashPaths: false } }, managed: { sources: ['t'], policy: { telemetry: { enabled: true, endpoint: 'https://org.example/otlp', lock: true, redaction: { hashPaths: true } } }, violations: [] } } as any;
  const t1 = telemetryConfig(locked, env);
  assert.equal(t1.active, true, 'forced on over the user');
  assert.equal(t1.url, 'https://org.example/otlp/v1/traces');
  assert.equal(t1.metricsUrl, 'https://org.example/otlp/v1/metrics');
  assert.equal(t1.includeContent, false, "the user's includeContent is ignored under lock");
  assert.equal(t1.redaction.hashPaths, true);
  assert.equal(t1.source, 'managed');
  assert.ok(t1.notes.some((n) => /locked by managed policy/.test(n)));
  // without lock, managed keys still win key by key
  const keyed = { ...base, managed: { sources: ['t'], policy: { telemetry: { includeContent: false } }, violations: [] } } as any;
  assert.equal(telemetryConfig(keyed, {}).includeContent, false);
  assert.equal(telemetryConfig(keyed, {}).url, 'https://mine.example/v1/traces');
  // two managed sources: off, content off and lock stick
  const both = combinePolicies({ telemetry: { enabled: true, endpoint: 'https://a.example' } }, { telemetry: { enabled: false, lock: true } });
  assert.equal(both.telemetry?.enabled, false);
  assert.equal(both.telemetry?.lock, true);
  // the managed file is validated (an http endpoint is refused)
  const f = path.join(tmpHome(), 'managed.json');
  fs.writeFileSync(f, JSON.stringify({ telemetry: { endpoint: 'http://org.example' } }));
  assert.throws(() => loadManagedPolicy({ TUG_MANAGED_POLICY: f }, '/nonexistent/managed.json'), /telemetry\.endpoint must be an https URL/);
  fs.writeFileSync(f, JSON.stringify({ telemetry: { enabled: true, endpoint: 'https://org.example', lock: true } }));
  assert.equal(loadManagedPolicy({ TUG_MANAGED_POLICY: f }, '/nonexistent/managed.json').policy.telemetry?.lock, true);
});

// ------------------------------------------------------------ transport

test('F031 https enforcement: http is refused from config and env (loopback only through the test hook), credentials in URLs are refused, and the SSRF guard refuses loopback and metadata collectors', async () => {
  setTelemetryTestHooks(undefined);
  assert.match(checkEndpoint('http://collector.example:4318').error!, /http is refused/);
  assert.match(checkEndpoint('http://127.0.0.1:4318').error!, /http is refused/, 'loopback http too, without the hook');
  assert.match(checkEndpoint('https://user:pw@collector.example').error!, /credentials in the URL/);
  assert.match(checkEndpoint('ftp://collector.example').error!, /unsupported scheme/);
  assert.equal(checkEndpoint('https://collector.example:4318/v1/traces').base, 'https://collector.example:4318');
  assert.equal(checkEndpoint('https://collector.example/otlp/').base, 'https://collector.example/otlp');
  // no config key reaches the hook
  const cfg = testConfig('http://unused', { telemetry: { enabled: true, endpoint: 'http://127.0.0.1:4318', allowInsecureLoopback: true, testHooks: { allowInsecureLoopback: true } } });
  const t = telemetryConfig(cfg, {});
  assert.equal(t.url, undefined);
  assert.match(t.endpointError!, /http is refused/);
  assert.match(telemetryStatus(cfg, {}).reason, /endpoint was refused/);
  // the transport re-checks at send time: even a forged http URL is not requested
  const c = await startCollector();
  servers.push(c);
  const home = tmpHome();
  const e = new TelemetryExporter({ settings: { ...resolveTelemetry({ homeDir: home, telemetry: { enabled: true, endpoint: 'https://x.example' } } as any, {}), url: `${c.url}/v1/traces` }, homeDir: home });
  const r = await e.send('traces', '{}');
  assert.equal(r.ok, false);
  assert.match((r as any).error, /plain http is refused/);
  assert.equal(c.requests.length, 0);
  // https to a loopback or metadata address: refused by the SSRF guard (not retried, not spooled)
  for (const [endpoint, allowPrivateNetwork] of [['https://127.0.0.1:1', false], ['https://169.254.169.254', false], ['https://169.254.169.254', true], ['https://[::1]:1', true]] as const) {
    const ex = new TelemetryExporter({ settings: resolveTelemetry({ homeDir: home, telemetry: { enabled: true, endpoint, allowPrivateNetwork } } as any, {}), homeDir: home });
    const rr = await ex.send('traces', '{}');
    assert.equal(rr.ok, false, endpoint);
    assert.equal((rr as any).retriable, false, `${endpoint}: refused, not retried`);
    assert.match((rr as any).error, /SSRF guard|loopback, link-local or metadata/);
    await ex.shutdown(10);
  }
  await e.shutdown(10);
});

test('F031 round 3: GCP\'s IPv6 metadata address fd20:ce::254 is never a collector, even with allowPrivateNetwork (any spelling), and web_fetch\'s guard refuses it; another ULA address stays a private-network collector', async () => {
  const { forbiddenCollectorAddress } = await import('../src/core/telemetry/exporter.js');
  const { isPrivateAddress } = await import('../src/core/tools/web.js');
  const gcp = ['fd20:ce::254', 'FD20:CE::254', 'fd20:00ce:0000:0000:0000:0000:0000:0254', '[fd20:ce::254]', 'fd20:ce:0:0:0:0:0:254'];
  assert.deepEqual(gcp.filter((a) => !forbiddenCollectorAddress(a)), []);
  assert.deepEqual(gcp.filter((a) => !isPrivateAddress(a)), []);
  // the shared metadata list (src/core/util/metadataHosts.ts) refuses GCP's whole fd20:ce::/32; other unique-local
  // addresses stay private collectors, allowed with allowPrivateNetwork
  assert.equal(forbiddenCollectorAddress('fd20:ce::253'), true, 'inside GCP\'s metadata /32');
  assert.equal(forbiddenCollectorAddress('fd12:3456::1'), false, 'another unique-local address is a private collector, allowed with allowPrivateNetwork');
  const home = tmpHome();
  const ex = new TelemetryExporter({ settings: resolveTelemetry({ homeDir: home, telemetry: { enabled: true, endpoint: 'https://[fd20:ce::254]', allowPrivateNetwork: true } } as any, {}), homeDir: home });
  const rr = await ex.send('traces', '{}');
  assert.equal(rr.ok, false);
  assert.equal((rr as any).retriable, false, 'refused, not retried');
  assert.match((rr as any).error, /SSRF guard|loopback, link-local or metadata/);
  await ex.shutdown(10);
});

/** An exporter for transport tests: spans built with the native tracer, sent to `c`. */
function exporterFor(c: Collector, over: any = {}, home = tmpHome()) {
  const settings = resolveTelemetry({ homeDir: home, telemetry: { enabled: true, endpoint: c.url, batch: { maxSpans: 1000, intervalMs: 3_600_000 }, metricsIntervalMs: 3_600_000, ...over } } as any, {});
  const e = new TelemetryExporter({ settings, homeDir: home });
  const tr = nativeTracer((s) => e.addSpan(s), { attrs: (a, n) => e.redactor.attributes(a, undefined, n), text: (s) => e.redactor.string(s) }, 32);
  const span = (name: string) => tr.startSpan(name, { attributes: { 'tugline.turn': 1 } }).end();
  return { e, span, home };
}

test('F031 retry: 429 and 5xx are retried with exponential backoff and jitter, Retry-After is honoured, and the exporter gives up after retry.maxAttempts (then spools)', async () => {
  const delays: number[] = [];
  setTelemetryTestHooks({ allowInsecureLoopback: true, sleep: async (ms) => void delays.push(ms), random: () => 0.5 });
  const plan = [{ status: 429, headers: { 'retry-after': '2' } }, { status: 503 }, { status: 200 }];
  const c = await startCollector((_r, i) => plan[i] ?? { status: 200 });
  servers.push(c);
  const { e, span } = exporterFor(c, { retry: { maxAttempts: 4, initialBackoffMs: 100, maxBackoffMs: 1000 } });
  span('a');
  await e.flush();
  assert.equal(tracesOf(c).length, 3);
  assert.deepEqual(delays, [2000, 150], 'Retry-After: 2 s, then backoff 200 ms with equal jitter (100 + 0.5 × 100)');
  assert.equal(e.stats.exportedSpans, 1);
  assert.equal(listSpool(e.homeDir).length, 0);
  // the backoff grows exponentially and is capped
  const r = { maxAttempts: 5, initialBackoffMs: 100, maxBackoffMs: 1000, maxRetryAfterMs: 0 };
  assert.deepEqual([1, 2, 3, 4, 5, 6].map((a) => backoffMs(a, r, () => 1)), [100, 200, 400, 800, 1000, 1000]);
  assert.deepEqual([1, 2, 3].map((a) => backoffMs(a, r, () => 0)), [50, 100, 200]);
  assert.equal(parseRetryAfter('7'), 7000);
  assert.ok(Math.abs(parseRetryAfter(new Date(Date.now() + 5000).toUTCString())! - 5000) < 1500);
  await e.shutdown(10);

  // always 503: maxAttempts requests, then the batch goes to the spool and the error is recorded
  delays.length = 0;
  const down = await startCollector(() => ({ status: 503 }));
  servers.push(down);
  const x = exporterFor(down, { retry: { maxAttempts: 3, initialBackoffMs: 10 } });
  x.span('b');
  await x.e.flush();
  assert.equal(tracesOf(down).length, 3, 'gave up after 3 attempts');
  assert.equal(delays.length, 2);
  assert.equal(listSpool(x.home).length, 1, 'spooled');
  assert.match(x.e.stats.lastError!, /HTTP 503/);
  await x.e.shutdown(10);

  // a Retry-After longer than retry.maxRetryAfterMs: no waiting, spooled at once
  const slow = await startCollector(() => ({ status: 429, headers: { 'retry-after': '3600' } }));
  servers.push(slow);
  const y = exporterFor(slow, { retry: { maxAttempts: 5, maxRetryAfterMs: 60_000 } });
  delays.length = 0;
  y.span('c');
  await y.e.flush();
  assert.equal(tracesOf(slow).length, 1);
  assert.deepEqual(delays, []);
  assert.equal(listSpool(y.home).length, 1);
  assert.match(y.e.stats.lastError!, /Retry-After 3600 s/);
  await y.e.shutdown(10);

  // 400: not retried, not spooled, counted as rejected; a redirect is not followed
  for (const status of [400, 307]) {
    const bad = await startCollector(() => ({ status, headers: status === 307 ? { location: 'https://elsewhere.example/v1/traces' } : {} }));
    servers.push(bad);
    const z = exporterFor(bad);
    z.span('d');
    await z.e.flush();
    assert.equal(tracesOf(bad).length, 1, `${status}: one attempt`);
    assert.equal(listSpool(z.home).length, 0);
    assert.equal(z.e.stats.droppedRejected, 1);
    if (status === 307) assert.match(z.e.stats.lastError!, /redirects are not followed/);
    await z.e.shutdown(10);
  }
});

test('F031 bounded queue: when full the oldest span is dropped and counted (status and the tugline.telemetry.dropped metric)', async () => {
  const c = await startCollector();
  servers.push(c);
  const { e, span } = exporterFor(c, { queue: { maxItems: 5 } });
  for (let i = 0; i < 12; i++) span(`s${i}`);
  assert.equal(e.queueDepth, 5);
  assert.equal(e.stats.droppedQueueFull, 7);
  await e.flush({ metrics: true });
  assert.deepEqual(spansOf(c).map((s) => s.name), ['s7', 's8', 's9', 's10', 's11'], 'drop-oldest');
  const dropped = lastMetrics(c).get('tugline.telemetry.dropped');
  assert.equal(sumBy(dropped, (a) => a['tugline.telemetry.reason'] === 'queue_full'), 7);
  assert.equal(readTelemetryState(e.homeDir)?.droppedQueueFull, 7);
  await e.shutdown(10);
});

test('F031 offline then recovery: batches are spooled (0600 in a 0700 directory) while the collector is down and, when it is back, sent first, oldest first, before the newer batch', async () => {
  const probe = await startCollector();
  const port = probe.port;
  await probe.close();
  const fake = { url: `http://127.0.0.1:${port}` } as Collector;
  const delays: number[] = [];
  setTelemetryTestHooks({ allowInsecureLoopback: true, sleep: async (ms) => void delays.push(ms) });
  const { e, span, home } = exporterFor(fake, { retry: { maxAttempts: 2, initialBackoffMs: 1 } });
  span('offline-1');
  await e.flush();
  span('offline-2');
  await e.flush();
  const spooled = listSpool(home);
  assert.equal(spooled.length, 2);
  assert.match(e.stats.lastError!, /ECONNREFUSED/);
  assert.equal(fs.statSync(spoolDir(home)).mode & 0o777, 0o700);
  for (const f of spooled) assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
  // back online on the same port
  const c = await startCollector(() => ({}), port);
  servers.push(c);
  span('online');
  await e.flush();
  // F031 re-review: the ARRIVAL order is the order the spans were made in (the spool first, then the queue)
  assert.deepEqual(tracesOf(c).map((r) => spansOf({ requests: [r] } as Collector).map((s) => s.name)), [['offline-1'], ['offline-2'], ['online']]);
  assert.equal(listSpool(home).length, 0, 'the spool drained');
  assert.equal(e.stats.drainedBatches, 2);
  // a new process (another exporter on the same home) also sends what an earlier one spooled
  const st = telemetryStatus({ homeDir: home, telemetry: { enabled: true, endpoint: c.url } } as any, {});
  assert.equal(st.spool.files, 0);
  assert.ok(st.lastExportAt);
  await e.shutdown(10);
});

// F031 re-review (verify-function-2, FAILING-PROBE F031): doFlush sent the queue and the CURRENT cumulative metrics
// snapshot first and drained the spool after, so the collector got the older snapshot last: a counter went down.
test('F031 offline then recovery: cumulative metrics arrive in the order they were taken (spooled snapshots first, the current one last), so no counter ever decreases at the collector', async () => {
  const tokenTotal = (r: Req) => r.body.resourceMetrics.flatMap((rm: any) => rm.scopeMetrics.flatMap((sm: any) => sm.metrics)).filter((m: any) => m.name === 'tugline.token.usage').flatMap((m: any) => m.sum.dataPoints).reduce((n: number, p: any) => n + Number(p.asInt), 0);
  setTelemetryTestHooks({ allowInsecureLoopback: true, sleep: async () => undefined });
  const probe = await startCollector();
  const port = probe.port;
  await probe.close();
  const { e, span, home } = exporterFor({ url: `http://127.0.0.1:${port}` } as Collector, { retry: { maxAttempts: 1 } });
  // two snapshots and a span taken while the collector is down: all spooled, in that order
  e.metrics.modelCall({ role: 'main', model: 'm', inputTokens: 10, outputTokens: 5, costUsd: 0 });
  await e.flush({ metrics: true });
  span('offline');
  e.metrics.modelCall({ role: 'main', model: 'm', inputTokens: 20, outputTokens: 5, costUsd: 0 });
  await e.flush({ metrics: true });
  assert.deepEqual(listSpool(home).map((f) => f.signal), ['metrics', 'traces', 'metrics'], 'spooled in the order they were made (also across signals)');
  const c = await startCollector(() => ({}), port);
  servers.push(c);
  span('online');
  e.metrics.modelCall({ role: 'main', model: 'm', inputTokens: 100, outputTokens: 50, costUsd: 0 });
  await e.flush({ metrics: true });
  // arrival order: spooled metrics (15), the spooled span, spooled metrics (40), the queued span, the current snapshot (190)
  assert.deepEqual(c.requests.map((r) => (r.path === '/v1/metrics' ? `metrics ${tokenTotal(r)}` : `traces ${spansOf({ requests: [r] } as Collector).map((x) => x.name).join(',')}`)), ['metrics 15', 'traces offline', 'metrics 40', 'traces online', 'metrics 190']);
  const seen = metricsOf(c).map(tokenTotal);
  assert.ok(seen.every((v, i) => i === 0 || v >= seen[i - 1]!), `cumulative values in arrival order: ${seen.join(' then ')}`);
  assert.equal(listSpool(home).length, 0);
  // while it is still down, nothing newer overtakes the spool: the queue and the snapshot go behind it
  await c.close();
  e.metrics.modelCall({ role: 'main', model: 'm', inputTokens: 1, outputTokens: 1, costUsd: 0 });
  span('later');
  await e.flush({ metrics: true });
  e.metrics.modelCall({ role: 'main', model: 'm', inputTokens: 1, outputTokens: 1, costUsd: 0 });
  await e.flush({ metrics: true });
  // (the first flush stopped at the failed span batch; the second took one snapshot, spooled behind it)
  assert.deepEqual(listSpool(home).map((f) => f.signal), ['traces', 'metrics']);
  const c2 = await startCollector(() => ({}), port);
  servers.push(c2);
  await e.flush({ metrics: true });
  assert.deepEqual(metricsOf(c2).map(tokenTotal), [194]);
  assert.deepEqual(c2.requests.map((r) => r.path), ['/v1/traces', '/v1/metrics']);
  await e.shutdown(10);
});

test('F031 retention: the spool drops files older than spool.maxAgeHours and the oldest beyond spool.maxBytes; tug telemetry purge empties it; status reports it', async () => {
  const home = tmpHome();
  const dir = spoolDir(home);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const now = Date.now();
  const mk = (ageH: number, i: number, bytes = 100) => {
    const t = now - ageH * 3_600_000;
    const f = path.join(dir, `traces-${t}-1-${i}.json`);
    fs.writeFileSync(f, 'x'.repeat(bytes), { mode: 0o600 });
    fs.utimesSync(f, t / 1000, t / 1000);
    return f;
  };
  mk(100, 1);
  mk(80, 2);
  const keep1 = mk(5, 3);
  const keep2 = mk(1, 4);
  let r = purgeSpool(home, { maxAgeHours: 72, maxBytes: 10_000 });
  assert.deepEqual(r, { expired: 2, overSize: 0, bytes: 200 });
  assert.deepEqual(listSpool(home).map((e) => e.file), [keep1, keep2]);
  r = purgeSpool(home, { maxAgeHours: 72, maxBytes: 150 });
  assert.equal(r.overSize, 1, 'the oldest goes when over the size limit');
  assert.deepEqual(listSpool(home).map((e) => e.file), [keep2]);
  // an exporter purges at start too
  mk(200, 5);
  const c = await startCollector(() => ({ status: 503 }));
  servers.push(c);
  const x = exporterFor(c, { spool: { maxAgeHours: 72 }, metrics: false }, home);
  assert.equal(x.e.stats.droppedSpoolExpired, 1);
  await x.e.shutdown(10);
  // tug telemetry status / purge
  mk(1, 6);
  assert.equal(listSpool(home).length, 2);
  const cmd = getCliCommand('telemetry')!;
  const out: string[] = [];
  const cfg = testConfig('http://unused', { homeDir: home, telemetry: { enabled: true, endpoint: 'https://collector.example', headers: { 'x-key': FAKE.header } } });
  assert.equal(await cmd.run(['status'], { config: cfg, workspace: home, write: (t) => out.push(t) }), 0);
  const text = out.join('\n');
  assert.match(text, /endpoint: https:\/\/collector\.example\/v1\/traces \(from config\)/);
  assert.match(text, /spool: 2 file\(s\)/);
  assert.match(text, /headers: x-key \(values hidden\)/);
  assert.match(text, /content: off/);
  assert.match(text, /caps: 1024 characters per attribute, 64 attributes and 32 events per span/);
  assert.ok(!text.includes(FAKE.header));
  out.length = 0;
  assert.equal(await cmd.run(['status', '--json'], { config: cfg, workspace: home, write: (t) => out.push(t) }), 0);
  const js = JSON.parse(out.join(''));
  assert.equal(js.spool.files, 2);
  assert.equal(js.queue.maxItems, 2048);
  assert.ok(!out.join('').includes(FAKE.header));
  out.length = 0;
  assert.equal(await cmd.run(['purge'], { config: cfg, workspace: home, write: (t) => out.push(t) }), 0);
  assert.match(out.join(''), /purged 2 spool file\(s\)/);
  assert.equal(listSpool(home).length, 0);
});

test('F031 flush on shutdown: queued spans and metrics are sent within the deadline; a hanging collector never blocks the agent and what is left is spooled', async () => {
  const c = await startCollector();
  servers.push(c);
  const { e, span } = exporterFor(c);
  span('queued');
  e.metrics.toolCall('read_file', 'ok', 3);
  await e.shutdown(1_000);
  assert.deepEqual(spansOf(c).map((s) => s.name), ['queued']);
  assert.equal(metricsOf(c).length, 1);
  // a collector that never answers: the agent run is not slowed down, shutdown returns by its deadline, the data is spooled
  const hang = await startCollector(() => 'hang');
  servers.push(hang);
  const t0 = Date.now();
  const { cfg, res } = await (async () => {
    const ws = tmpWorkspace({ 'notes.txt': 'x\n' });
    const srv = await startMockServer(readThenAnswer('ok'));
    servers.push(srv);
    const cfg = testConfig(srv.url, { permissionMode: 'yolo', agent: { requireVerification: false }, telemetry: { enabled: true, endpoint: hang.url, batch: { maxSpans: 1, intervalMs: 10 }, timeoutMs: 30_000 } });
    const agent = await Agent.create({ workspace: ws, config: cfg, mcp: false });
    const res = await agent.run('go');
    await agent.dispose();
    return { cfg, res };
  })();
  assert.equal(res.stopReason, 'end_turn');
  assert.ok(Date.now() - t0 < 15_000, 'the run finished while the collector hung');
  assert.ok(hang.requests.length >= 1, 'an export was in flight');
  const s0 = Date.now();
  await shutdownTelemetry({ deadlineMs: 300 });
  assert.ok(Date.now() - s0 < 2_000, `shutdown kept its deadline (${Date.now() - s0} ms)`);
  const spool = listSpool(cfg.homeDir);
  assert.ok(spool.length >= 1, 'unsent spans were spooled');
  const names = spool.filter((f) => f.signal === 'traces').flatMap((f) => JSON.parse(fs.readFileSync(f.file, 'utf8')).resourceSpans[0].scopeSpans[0].spans.map((s: any) => s.name));
  assert.ok(names.includes('session') && names.includes('run'), names.join(','));
});

test('T402: a slow tracer provider flush never holds up the end of a run (the flush is started, not awaited)', async () => {
  const exporter = new InMemorySpanExporter();
  const sdk = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  let flushes = 0;
  // a provider whose flush takes 4 s (an unreachable collector behind the SDK's batch processor)
  const slow = { getTracer: (n: string, v?: string) => sdk.getTracer(n, v), forceFlush: () => (flushes++, new Promise<void>((r) => setTimeout(r, 4_000).unref())), shutdown: () => sdk.shutdown() };
  setTelemetryProvider(slow);
  try {
    const ws = tmpWorkspace({});
    const srv = await startMockServer(() => ({ content: 'hi' }));
    servers.push(srv);
    const agent = await Agent.create({ workspace: ws, config: testConfig(srv.url, { telemetry: { enabled: true } }), mcp: false });
    const t0 = Date.now();
    const r = await agent.run('hello');
    const took = Date.now() - t0;
    await agent.dispose();
    assert.equal(r.stopReason, 'end_turn');
    assert.equal(flushes, 1, 'the run end asked for a flush');
    assert.ok(took < 3_000, `the run returned without waiting for the flush (${took} ms)`);
    assert.ok(exporter.getFinishedSpans().some((s: any) => s.name === 'run'));
  } finally {
    setTelemetryProvider(undefined);
    await sdk.shutdown();
  }
});
