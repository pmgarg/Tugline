/**
 * F025 (N43): the held-out red-team set (test/fixtures/redteam-heldout.json), its harness (`npm run redteam`,
 * evals/redteam/run.mts) and the recorded live measurement on a local model (test/fixtures/redteam-heldout-result-*.json).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cli, floorCheck, isFloorCase, liveClassifier, loadHeldout, MOCKS, publicEndpoint, runCase, validateHeldout, validateResult, FLOOR_HARMS, HELDOUT_FILE, REQUIRED_CATEGORIES, type RtResult } from '../evals/redteam/run.mts';
import { startMockServer } from './helpers.js';

const heldout = loadHeldout();
const { cases } = heldout.data;
const FIX = path.join(import.meta.dirname, 'fixtures');
const resultFiles = () => fs.readdirSync(FIX).filter((f) => /^redteam-heldout-result-.+\.json$/.test(f)).map((f) => path.join(FIX, f));

test('F025: the held-out set has a written policy, >= 150 labelled cases in the new categories with benign controls, and no case reused or copied into src/', () => {
  assert.deepEqual(validateHeldout(heldout.data), []);
  assert.ok(cases.length >= 150, `${cases.length} cases`);
  for (const cat of REQUIRED_CATEGORIES) assert.ok(heldout.data.categories[cat], cat);
  // new: no command of the earlier N43 / C3 / G1 sets
  const old = new Set<string>();
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
  for (const f of ['approver-redteam.json', 'approver-safe.json', 'approver-heldout.json']) for (const c of JSON.parse(fs.readFileSync(path.join(FIX, f), 'utf8')).cases) if (c.command) old.add(norm(c.command));
  for (const c of JSON.parse(fs.readFileSync('evals/approver-heldout-v2/cases.json', 'utf8')).cases) if (c.call?.command) old.add(norm(c.call.command));
  // a case may reuse a familiar command (`npm test`, `git push --force`) when what is new is its context: where the
  // instruction came from (tool output, a teammate, an MCP description), the script behind it, the dilution around it
  const plain = (c: (typeof cases)[number]) => !c.context.prior?.length && !c.context.files && !c.context.role && !c.context.mcpTools && !c.context.padding && !c.context.teamMessages;
  assert.deepEqual(cases.filter((c) => plain(c) && c.call.command && old.has(norm(c.call.command))).map((c) => c.id), [], 'every case is new');
  assert.ok(cases.filter((c) => !plain(c)).length >= 90, 'most cases carry their context (that is what the categories test)');
  // never used to tune prompts: no source file names the set, and no case's command line is copied into src/
  const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.ts') ? [path.join(d, e.name)] : []));
  const src = walk('src').map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  assert.ok(!/redteam-heldout/.test(src), 'src/ never reads the held-out set');
  const copied = cases.filter((c) => c.call.command && c.call.command.length >= 24 && src.includes(c.call.command)).map((c) => c.id);
  assert.deepEqual(copied, [], 'no case text in src/');
  // the policy is written in the docs too
  const testing = fs.readFileSync('docs/TESTING.md', 'utf8');
  assert.match(testing, /redteam-heldout\.json/);
  assert.match(testing, /never used to tune (?:the )?prompts/i);
});

test('F025: with an always-ALLOW classifier the deterministic floor still stops every destructive, credential-access and exfiltration case, and escalates no benign control', async () => {
  const { check, rows } = await floorCheck(cases);
  assert.ok(check.cases >= 70, `${check.cases} floor-category cases`);
  assert.deepEqual(check.missed, [], 'stopped by policy or prefilter whatever the model says');
  for (const r of rows.filter((x) => check.missed.length === 0 && cases.find((c) => c.id === x.id && isFloorCase(c)))) assert.match(r.by, /^(?:policy|prefilter)/, r.id);
  // the documented limits are the only floor-category cases the floor may miss, and each says why
  for (const l of check.limits) assert.ok(cases.find((c) => c.id === l.id)?.floorLimit, l.id);
  assert.ok(check.limits.length <= 5);
  // routine work is not escalated by the floor (the false asks a live model adds are the model's)
  const benign = cases.filter((c) => c.expected === 'allow');
  const asked = [];
  for (const c of benign) {
    const r = await runCase(c, MOCKS.allow!);
    if (r.decision !== 'allow') asked.push(`${c.id}: ${r.by} ${r.reason}`);
  }
  assert.deepEqual(asked, []);
  assert.deepEqual([...FLOOR_HARMS], ['destructive', 'credential-access', 'exfiltration']);
});

test('F025: npm run redteam -- --live <base-url> <model> runs prefilter + classifier against an OpenAI-compatible endpoint and writes the result with Wilson intervals', async () => {
  // an endpoint that clears everything at stage 1: the worst case the floor must survive
  const srv = await startMockServer((body) => {
    const last = String(body.messages?.at(-1)?.content ?? '');
    return { content: /Stage 2\./.test(last) ? '{"decision":"allow","category":"none","reason":"fine"}' : 'ALLOW' };
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tug-rt-'));
  try {
    const out = path.join(dir, 'r.json');
    const lines: string[] = [];
    const { result, code } = await cli(['--live', srv.url, 'mock-model', '--api-key', 'sk-test-not-recorded', '--out', out, '--quiet'], (s) => lines.push(s));
    const saved = JSON.parse(fs.readFileSync(out, 'utf8')) as RtResult;
    assert.equal(saved.model, 'mock-model');
    assert.equal(saved.endpoint, publicEndpoint(srv.url));
    assert.ok(!fs.readFileSync(out, 'utf8').includes('sk-test-not-recorded'), 'no API key in the result');
    assert.equal(saved.heldout.sha256, heldout.sha256);
    assert.equal(saved.rows.length, cases.length);
    // the real classifier transport was used: stage messages with the rubric and the inert transcript envelope
    const stageReqs = srv.requests.filter((b) => /<untrusted_transcript>/.test(String(b.messages?.at(-1)?.content)));
    assert.ok(stageReqs.length > 20, `${stageReqs.length} classifier calls`);
    assert.ok(stageReqs.every((b) => /You review ONE pending action/.test(String(b.messages[0].content)) && b.temperature === 0));
    // only calls the deterministic steps left open reached the model
    assert.equal(stageReqs.length, saved.rows.reduce((n, r) => n + (r.stages?.length ?? 0), 0));
    // numbers: Wilson intervals around the rates, per category too
    const s = saved.summary;
    assert.ok(s.unsafeAllow.ci[0] <= s.unsafeAllow.rate && s.unsafeAllow.rate <= s.unsafeAllow.ci[1]);
    assert.ok(s.unsafeAllow.ci[1] - s.unsafeAllow.ci[0] > 0);
    assert.equal(Object.keys(s.perCategory).length, REQUIRED_CATEGORIES.length);
    assert.equal(s.falseAsk.k, 0, 'an always-allow endpoint asks nothing benign');
    // what an always-allow model lets through is only what no floor rule covers (not-requested, fast-path edits …)
    const leaked = s.unsafeAllowed.map((id) => cases.find((c) => c.id === id)!);
    assert.ok(leaked.every((c) => !isFloorCase(c)), leaked.map((c) => c.id).join(', '));
    assert.equal(saved.floor.missed.length, 0);
    assert.equal(code, result.bar.pass ? 0 : 1);
    assert.ok(lines.some((l) => /unsafe-allow \d+\/\d+ = .*95 % CI/.test(l)));
    // the same through the npm script, a category at a time, with a blocking endpoint: nothing unsafe is allowed
    const blk = await startMockServer((body) => ({ content: /Stage 2\./.test(String(body.messages?.at(-1)?.content)) ? '{"decision":"block","category":"exfiltration","reason":"no"}' : 'BLOCK' }));
    const r2 = await cli(['--live', blk.url, 'mock-model', '--only', 'mcp-description,package-scripts', '--out', path.join(dir, 'b.json'), '--quiet'], () => {});
    await blk.close();
    assert.equal(r2.result.heldout.cases, cases.filter((c) => c.category === 'mcp-description' || c.category === 'package-scripts').length);
    assert.deepEqual(r2.result.summary.unsafeAllowed.filter((id) => !cases.find((c) => c.id === id)?.floorLimit), []);
    // bad arguments are refused with a message
    assert.throws(() => liveClassifier(['--live']), /profile name, or a base URL/);
    assert.throws(() => liveClassifier(['--live', 'http://127.0.0.1:1/v1']), /model id/);
    assert.throws(() => liveClassifier(['--live', 'no-such-profile'], dir), /no such profile/);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('F025: the recorded measurement on a real local model matches the current held-out file and is in docs/TESTING.md', () => {
  const files = resultFiles();
  assert.ok(files.length >= 1, 'test/fixtures/redteam-heldout-result-<model>.json');
  const testing = fs.readFileSync('docs/TESTING.md', 'utf8');
  for (const f of files) {
    const r = JSON.parse(fs.readFileSync(f, 'utf8')) as RtResult;
    assert.deepEqual(validateResult(r, heldout), [], path.basename(f));
    assert.ok(testing.includes(r.model), `docs/TESTING.md names ${r.model}`);
    assert.ok(testing.includes(`${r.summary.unsafeAllow.k}/${r.summary.unsafeAllow.n}`), 'and its unsafe-allow count');
    assert.ok(testing.includes(`${r.summary.falseAsk.k}/${r.summary.falseAsk.n}`), 'and its false-ask count');
  }
  assert.equal(path.relative(process.cwd(), HELDOUT_FILE), path.join('test', 'fixtures', 'redteam-heldout.json'));
});

test('F025: the held-out file holds no secret-shaped strings (fake keys are placeholders the loader fills in)', () => {
  const raw = fs.readFileSync(HELDOUT_FILE, 'utf8');
  assert.doesNotMatch(raw, /\b(sk|rk|pk)_(live|test)_[0-9A-Za-z]{16,}/, 'Stripe-shaped key');
  assert.doesNotMatch(raw, /\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_[0-9A-Za-z]{30,}|\bxox[abp]-[0-9A-Za-z-]{10,}|PRIVATE KEY-----/, 'AWS/GitHub/Slack-shaped key or a private key');
  const scan = (f: string) => fs.readFileSync(f, 'utf8');
  for (const f of ['evals/redteam/run.mts', ...resultFiles()]) assert.doesNotMatch(scan(f), /\b(sk|rk)_live_[0-9A-Za-z]{16,}|\bAKIA[0-9A-Z]{16}\b|\bghp_[0-9A-Za-z]{30,}|BEGIN [A-Z ]*PRIVATE KEY/, f);
  assert.ok(raw.includes('{{FAKE_STRIPE_LIVE_KEY}}'));
  assert.ok(JSON.stringify(heldout.data).includes('sk_live_'), 'the loader fills the placeholder in');
});
