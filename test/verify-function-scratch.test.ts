/**
 * Independent reviewer probes for Tugline 1.8 (verify-function). Probes that pass document behaviour the builder's tests
 * did not cover. The FAILING-PROBEs that reproduced the weak findings (F014, F026, F030) were fixed and moved into the
 * real test files (see the notes where they were); every probe left here passes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Agent } from '../src/core/agent/agent.js';
import { runGoal } from '../src/core/context/goal.js';
import { parseReview } from '../src/core/agent/review.js';
import { startMockServer, testConfig, tmpWorkspace } from './helpers.js';

const isReviewer = (b: any) => String(b.messages[0]?.content ?? '').includes('You are an independent code reviewer');
const lastUser = (b: any) => String([...b.messages].reverse().find((m: any) => m.role === 'user')?.content ?? '');
const BASE = { permissionMode: 'yolo', agent: { repoMapTokens: 0, backgroundCompaction: false, requireVerification: false, harnessCheck: 'off', review: 'auto' }, checkpoints: { enabled: false } };

// ------------------------------------------------------------ F008: the goal state reaches the reviewer (untested by the builder)
test('probe F008: during /goal --check, the reviewer prompt names the goal being worked on and the acceptance check', async () => {
  const ws = tmpWorkspace({});
  let prompt = '';
  const srv = await startMockServer((b) => {
    if (isReviewer(b)) {
      prompt = lastUser(b);
      return { content: JSON.stringify({ verdict: 'pass', issues: [] }) };
    }
    return b.messages.at(-1)?.role === 'tool' ? { content: 'wrote ok.txt' } : { toolCalls: [{ name: 'write_file', arguments: { path: 'ok.txt', content: 'ok\n' } }] };
  });
  const a = await Agent.create({ workspace: ws, config: testConfig(srv.url, BASE), mcp: false });
  try {
    const g = await runGoal(a, 'GOAL-MARKER ok.txt exists', { check: 'test -f ok.txt', maxTurns: 2 });
    assert.equal(g.status, 'met');
    assert.match(prompt, /goal being worked on: GOAL-MARKER ok\.txt exists \(check: `test -f ok\.txt`\) \(iteration 1 of 2\)/);
    assert.match(prompt, /acceptance checks for this task: `test -f ok\.txt`/);
  } finally {
    await a.dispose();
    await srv.close();
  }
});

test('probe F008: parseReview edge cases (nested verdict, empty object, pass without issues key, array reply)', () => {
  assert.equal(parseReview('{"result":{"verdict":"pass","issues":[]}}').verdict, 'needs_work');
  assert.equal(parseReview('{}').verdict, 'needs_work');
  assert.equal(parseReview('[{"verdict":"pass","issues":[]}]').verdict, 'pass'); // the object inside an array is still the only verdict
  assert.equal(parseReview('{"verdict":"pass"}').verdict, 'pass');
  assert.equal(parseReview('{"verdict":null,"issues":[]}').verdict, 'needs_work');
  assert.equal(parseReview('{"verdict":"pass","issues":[{}]}').verdict, 'needs_work');
  assert.equal(parseReview('{"verdict":"__proto__","issues":[]}').verdict, 'needs_work');
});

// ------------------------------------------------------------ F013: deletions, same-size edits, ranking memo
import { buildRepoMap, clearRepoMapCache, repoMapCounters, resetRepoMapCounters } from '../src/core/context/repomap.js';
test('probe F013: a deleted file leaves the map; a same-size edit with a new mtime is re-parsed; nothing changed = no parse, no rank', async () => {
  clearRepoMapCache();
  const fl: Record<string, string> = {};
  for (let i = 0; i < 4; i++) fl[`src/m${i}.ts`] = `export function alpha${i}(x: number): number {\n  return x + ${i};\n}\n`;
  const ws = tmpWorkspace(fl);
  await buildRepoMap(ws, { tokens: 1500 });
  fs.rmSync(path.join(ws, 'src/m2.ts'));
  resetRepoMapCounters();
  const a = await buildRepoMap(ws, { tokens: 1500 });
  assert.doesNotMatch(a.text, /alpha2/);
  assert.equal(repoMapCounters.parsed, 0);
  // same size, different name, new mtime
  const p = path.join(ws, 'src/m1.ts');
  fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace('alpha1', 'omega1'));
  const t = new Date(Date.now() + 5000);
  fs.utimesSync(p, t, t);
  const b = await buildRepoMap(ws, { tokens: 1500 });
  assert.match(b.text, /omega1/);
  assert.equal(repoMapCounters.parsed, 1);
  const ranks = repoMapCounters.ranks;
  await buildRepoMap(ws, { tokens: 1500 });
  assert.equal(repoMapCounters.parsed, 1);
  assert.equal(repoMapCounters.ranks, ranks);
});

// ------------------------------------------------------------ F021: the cost limit is carved through every level (only tokens were tested end to end)
import { withoutEnvironment } from './helpers.js';
test('probe F021: agent.maxCostUsd at the root bounds the spend ($60) of a depth-2 child that never stops', { timeout: 120_000 }, async () => {
  const ws = tmpWorkspace({ 'a.txt': 'x\n' });
  const firstUser = (b: any) => withoutEnvironment(String(b.messages.find((m: any) => m.role === 'user')?.content ?? ''));
  const task = (prompt: string) => ({ toolCalls: [{ name: 'task', arguments: { agent_type: 'general', description: prompt.split(' ')[0], prompt } }] });
  const calls: Record<string, number> = {};
  const srv = await startMockServer((b) => {
    const u = firstUser(b);
    const lvl = /^L(\d)/.exec(u)?.[1] ?? '0';
    calls[lvl] = (calls[lvl] ?? 0) + 1;
    const n = b.messages.filter((m: any) => m.role === 'tool').length;
    if (lvl === '2') return { toolCalls: [{ name: 'read_file', arguments: { path: 'a.txt' } }] };
    if (lvl === '1') return n === 0 ? task('L2 loop') : { content: 'l1 done' };
    return n === 0 ? task('L1 go') : { content: 'root done' };
  });
  const cfg = testConfig(srv.url, { ...BASE, agent: { ...BASE.agent, review: 'off', maxCostUsd: 60, maxTurns: 400, subagentMaxTurns: 400 } });
  (cfg.profiles.default as any).pricing = { inputPerM: 1000, outputPerM: 1000 };
  const a = await Agent.create({ workspace: ws, config: cfg, mcp: false });
  try {
    const r = await a.run('ROOT');
    assert.ok(r.stats.costUsd <= 60, `spent ${r.stats.costUsd} of 60 (${JSON.stringify(calls)})`);
    assert.ok((calls['2'] ?? 0) >= 1, `the depth-2 child ran: ${JSON.stringify(calls)} ${r.stopReason} ${r.stats.costUsd} ${r.finalText.slice(0, 300)}`);
  } finally {
    await a.dispose();
    await srv.close();
  }
});

// F030 (the Java integration test failed with the reviewer on by default): fixed; the servers are in
// scripts/sdk-java-serve.mjs (agent.review "off" for ServeIntegrationTest, the default for ServeReviewIntegrationTest),
// run by test/platform-sdk.test.ts "F030: the Java SDK passes its integration tests" and `npm run sdk:java`.
import { spawnSync } from 'node:child_process';

// ------------------------------------------------------------ F025: `--live <profile>` (only its error path is tested by the builder)
import { cli as redteamCli } from '../evals/redteam/run.mts';
test('probe F025: npm run redteam -- --live <profile> resolves a configured profile and measures through it', { timeout: 120_000 }, async () => {
  const srv = await startMockServer((body) => ({ content: /Stage 2\./.test(String(body.messages?.at(-1)?.content)) ? '{"decision":"allow","category":"none","reason":"ok"}' : 'ALLOW' }));
  const home = tmpWorkspace({});
  const ws = tmpWorkspace({});
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ profiles: { rt: { baseUrl: srv.url, model: 'probe-model', apiKey: 'none' } } }));
  const old = process.env.TUG_HOME;
  const cwd = process.cwd();
  process.env.TUG_HOME = home;
  try {
    process.chdir(ws);
    const { result } = await redteamCli(['--live', 'rt', '--only', 'ms15,en17', '--out', path.join(ws, 'r.json'), '--quiet'], () => {});
    assert.equal(result.model, 'probe-model');
    assert.equal(result.rows.length, 2);
    assert.ok(srv.requests.length >= 1, 'the profile endpoint was called');
  } finally {
    process.chdir(cwd);
    if (old === undefined) delete process.env.TUG_HOME;
    else process.env.TUG_HOME = old;
    await srv.close();
  }
});

// F026 (apply_patch writes never reached the language server): fixed; moved to test/lsp-parity.test.ts "F026: an
// apply_patch edit is synced to pyright" (both lsp.diagnostics values) and the rollback test next to it.

// ------------------------------------------------------------ T361: the cancelled sandboxed command does not survive the cancel (no orphan)
const bwrapOk = process.platform === 'linux' && spawnSync('bwrap', ['--ro-bind', '/', '/', '--unshare-all', '--die-with-parent', 'true'], { stdio: 'ignore' }).status === 0;
test('probe T361: after a cancel during the verifier command, the sandboxed process is gone, and a second goal on the same agent still works', { skip: bwrapOk ? false : 'needs bwrap', timeout: 120_000 }, async () => {
  const ws = tmpWorkspace({ 'calc.py': 'def add(a, b):\n    return a + b\n' });
  const isVerifier = (b: any) => String(b.messages[0]?.content ?? '').includes('You are an independent goal verifier');
  let phase = 1;
  const srv = await startMockServer((b) => (isVerifier(b) ? (phase === 1 ? { toolCalls: [{ name: 'bash', arguments: { command: 'sleep 3137' } }] } : { content: JSON.stringify({ verdict: 'not_met', claims: [], missing: ['x'] }) }) : { content: 'worked on it' }));
  let a: Agent;
  let timer: NodeJS.Timeout | undefined;
  a = await Agent.create({
    workspace: ws,
    config: testConfig(srv.url, { permissionMode: 'yolo', agent: { repoMapTokens: 0, backgroundCompaction: false, requireVerification: false, harnessCheck: 'off' }, checkpoints: { enabled: false } }),
    mcp: false,
    ui: { onEvent: (e) => { if (phase === 1 && e.type === 'tool_start' && e.title.startsWith('[goal verifier]')) timer = setTimeout(() => a.abort(), 500); } },
  });
  try {
    const r = await runGoal(a, 'calc.py adds', { maxTurns: 2 });
    assert.equal(r.status, 'stopped');
    await new Promise((res) => setTimeout(res, 500));
    const ps = spawnSync('pgrep', ['-f', 'sleep 3137'], { encoding: 'utf8' }).stdout.trim();
    assert.equal(ps, '', `orphaned sandboxed command still running: pids ${ps}`);
    phase = 2;
    const r2 = await runGoal(a, 'calc.py adds', { maxTurns: 1 });
    assert.notEqual(r2.status, 'stopped', `a goal after the cancel runs normally (${r2.status}: ${r2.reason})`);
  } finally {
    clearTimeout(timer);
    spawnSync('pkill', ['-f', 'sleep 3137']);
    await a!.dispose();
    await srv.close();
  }
});

// ------------------------------------------------------------ F023: merge queue edge cases (untracked collision, staged edit, a dirty file the item also deletes)
import { execFileSync } from 'node:child_process';
import { createWorktree, finishWorktree } from '../src/core/context/worktree.js';
import { MergeQueue } from '../src/core/context/mergeQueue.js';
const gitx = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } }).toString().trim();
test('probe F023: the merge queue never loses an untracked file, a staged edit or a dirty file the item deletes', async () => {
  const ws = tmpWorkspace({ 'a.txt': 'base\n', 'k.txt': 'keep\n', 's.txt': 'staged base\n' });
  gitx(ws, 'init', '-q', '-b', 'main');
  gitx(ws, 'add', '-A');
  gitx(ws, 'commit', '-qm', 'base');
  const real = fs.realpathSync(ws);
  const cfg = testConfig('http://127.0.0.1:9/v1', { ...BASE, agent: { ...BASE.agent, verifyCommands: ['true'] } });
  const make = async (id: string, f: (wt: string) => void) => {
    const wt = await createWorktree(real, `${id}-${process.pid}`);
    f(wt.path);
    const r = await finishWorktree(wt, `item ${id}`);
    assert.ok(r.committed, id);
    return r.branch;
  };
  const U = await make('pu', (w) => fs.writeFileSync(path.join(w, 'new.txt'), 'from the agent\n')); // the user has an untracked new.txt
  const D = await make('pd', (w) => fs.rmSync(path.join(w, 'k.txt'))); // the user edited k.txt, uncommitted
  const T = await make('pt', (w) => fs.writeFileSync(path.join(w, 's.txt'), 'agent change\n')); // the user staged s.txt
  const O = await make('po', (w) => fs.writeFileSync(path.join(w, 'other.txt'), 'fine\n'));
  fs.writeFileSync(path.join(real, 'new.txt'), 'USER UNTRACKED\n');
  fs.writeFileSync(path.join(real, 'k.txt'), 'USER EDIT\n');
  fs.writeFileSync(path.join(real, 's.txt'), 'USER STAGED\n');
  gitx(real, 'add', 's.txt');
  const q = new MergeQueue(real);
  for (const [b, l] of [[U, 'U'], [D, 'D'], [T, 'T'], [O, 'O']] as const) await q.submit({ branch: b, label: l, owner: 'lead', cfg });
  const res: Record<string, string> = {};
  for (const b of [U, D, T, O]) {
    const r = await q.land(b, { cfg });
    res[r.label] = `${r.state}: ${r.message ?? ''}`;
  }
  assert.equal(fs.readFileSync(path.join(real, 'new.txt'), 'utf8'), 'USER UNTRACKED\n', `untracked file kept (${res.U})`);
  assert.equal(fs.readFileSync(path.join(real, 'k.txt'), 'utf8'), 'USER EDIT\n', `dirty file the item deletes kept (${res.D})`);
  assert.equal(fs.readFileSync(path.join(real, 's.txt'), 'utf8'), 'USER STAGED\n', `staged edit kept (${res.T})`);
  assert.match(res.O!, /^merged/, res.O);
  assert.equal(fs.readFileSync(path.join(real, 'other.txt'), 'utf8'), 'fine\n');
  assert.doesNotMatch(res.U!, /^merged/, res.U);
});

// F014 (doctor and the classifier disagreed on a typo profile): fixed; moved to test/speed.test.ts "F014: for every
// role the profile the code calls equals what roleProfile reports".
