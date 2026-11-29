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

// ------------------------------------------------------------ F008: probe 'during /goal --check, the reviewer prompt names the goal …' was promoted to
// test/reviewer.test.ts ("F008 goal state: …", "F008 acceptance checks: …").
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

// ------------------------------------------------------------ F021: probe 'agent.maxCostUsd at the root bounds the spend …' was promoted to
// test/nesting.test.ts ("F021: agent.maxCostUsd is carved down to depth 3 …", "F021: … parallel siblings …").

// F030 (the Java integration test failed with the reviewer on by default): fixed; the servers are in
// scripts/sdk-java-serve.mjs (agent.review "off" for ServeIntegrationTest, the default for ServeReviewIntegrationTest),
// run by test/platform-sdk.test.ts "F030: the Java SDK passes its integration tests" and `npm run sdk:java`.
import { spawnSync } from 'node:child_process';

// ------------------------------------------------------------ F025: probe '--live <profile>' was promoted to test/redteam-heldout.test.ts
// ("F025: `npm run redteam -- --live <profile>` end to end …").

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
