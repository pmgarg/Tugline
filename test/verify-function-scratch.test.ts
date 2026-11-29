/**
 * Independent reviewer probes for Tugline 1.8 (verify-function). Probes that pass document behaviour the builder's tests
 * did not cover; any probe marked FAILING-PROBE reproduces a weak/wrong finding in review/verified/v18-function.json.
 * FAILING-PROBEs carry `todo` so they report "not ok # TODO" without failing `npm test`; a fix makes them pass (then drop
 * the todo). The Java probes run Maven against `tug serve` and need TUG_VERIFY_JAVA=1:
 *   TUG_VERIFY_JAVA=1 node --import tsx --test --test-force-exit test/verify-function-scratch.test.ts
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

// ------------------------------------------------------------ F030: FAILING-PROBE. The Java SDK's integration test (test/platform-sdk.test.ts F030)
// fails on feat/1.8 because `tug serve` now runs the independent reviewer by default ("auto"); the same run with
// agent.review "off" in the user config passes. Reproduces: expected <[bash]> but was <[bash, bash]>.
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
const TSX = pathToFileURL(path.resolve('node_modules/tsx/dist/loader.mjs')).href;
const CLI = path.resolve('src/cli/main.ts');
const hasMvn = spawnSync('mvn', ['-v']).status === 0 && spawnSync('javac', ['-version']).status === 0;
async function javaServeRun(review: 'off' | undefined): Promise<{ status: number | null; out: string }> {
  const ws = tmpWorkspace({});
  const llm = await startMockServer((body) => {
    const last = body.messages.at(-1);
    if (last.role === 'user' && !String(last.content).startsWith('Before finishing')) return { toolCalls: [{ name: 'bash', arguments: { command: 'echo java > java-made.txt' } }] };
    return { content: 'JAVA-OK' };
  });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oh-sdk-home-'));
  if (review) {
    fs.mkdirSync(path.join(home, '.tugline'), { recursive: true });
    fs.writeFileSync(path.join(home, '.tugline', 'config.json'), JSON.stringify({ agent: { review } }));
  }
  const token = 'java-test-token-' + Math.random().toString(36).slice(2);
  const env = { ...process.env, HOME: home, TUG_HOME: path.join(home, '.tugline'), TUG_BASE_URL: llm.url, TUG_MODEL: 'mock-model', TUG_API_KEY: 'mock-api-key', TUG_CONTEXT_WINDOW: '32768', TUG_MAX_OUTPUT_TOKENS: '1024', TUG_SERVER_TOKEN: token };
  const serve = spawn(process.execPath, ['--import', TSX, CLI, 'serve', '--port', '0'], { env, cwd: ws, stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  try {
    const url = await new Promise<string>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`tug serve did not start: ${err}`)), 30_000);
      serve.stderr.on('data', (d) => {
        err += d;
        const m = err.match(/listening on (ws:\/\/127\.0\.0\.1:\d+)/);
        if (m && /token: /.test(err)) (clearTimeout(t), resolve(m[1]!));
      });
    });
    return await new Promise((resolve) => {
      const c = spawn('mvn', ['-B', '-ntp', '-o', '-f', path.resolve('sdk/java/pom.xml'), 'test', '-Dtest=ServeIntegrationTest'], { env: { ...process.env, TUG_SERVER_URL: url, TUG_SERVER_TOKEN: token, TUG_TEST_WORKSPACE: ws }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      c.stdout.on('data', (d) => (out += d));
      c.on('close', (status) => resolve({ status, out }));
    });
  } finally {
    serve.kill('SIGTERM');
    await new Promise((r) => serve.once('close', r));
    await llm.close();
  }
}
test('probe F030: the Java integration test passes with agent.review "off" (control)', { skip: !hasMvn || !process.env.TUG_VERIFY_JAVA ? 'set TUG_VERIFY_JAVA=1 (runs Maven against tug serve)' : false, timeout: 300_000 }, async () => {
  const r = await javaServeRun('off');
  assert.equal(r.status, 0, r.out.split('\n').filter((l) => /ERROR|Tests run/.test(l)).join('\n'));
});
test('FAILING-PROBE F030: the Java integration test with the default config (reviewer "auto") — as test/platform-sdk.test.ts runs it', { todo: 'FAILING-PROBE (weak F030)', skip: !hasMvn || !process.env.TUG_VERIFY_JAVA ? 'set TUG_VERIFY_JAVA=1 (runs Maven against tug serve)' : false, timeout: 300_000 }, async () => {
  const r = await javaServeRun(undefined);
  assert.equal(r.status, 0, r.out.split('\n').filter((l) => /ERROR|Tests run/.test(l)).join('\n'));
});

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

// ------------------------------------------------------------ F026: FAILING-PROBE. apply_patch writes (disk host) never reach the language server.
// src/core/tools/fs.ts writeAllOrNone: on a disk host the staged files are renamed into place (fs.renameSync) and
// commit() (the only caller of documentWritten) is never called, so the edit sends no didChange/didSave. With
// lsp.diagnostics on, the post-edit verification happens to send didChange from disk (still no didSave); with
// lsp.diagnostics false the open document stays at v1 with the old text, so references/diagnostics on other files miss
// the agent's own edit. The rollback path (host.writeText) has the same gap. gpt-oss/codex/gpt-N models get apply_patch
// by default (edit/routing.ts autoEditFormat).
import { sessionClients, whichBin } from '../src/core/nav/servers.js';
const PYRIGHT = whichBin('pyright-langserver') ?? (fs.existsSync(path.join(os.homedir(), '.local/bin/pyright-langserver')) ? path.join(os.homedir(), '.local/bin/pyright-langserver') : null);
for (const diagnostics of [true, false])
test(`FAILING-PROBE F026: an apply_patch edit is synced to pyright (didChange v2 + didSave) like an edit_file edit (lsp.diagnostics ${diagnostics})`, { todo: 'FAILING-PROBE (weak F026)', timeout: 240_000, skip: PYRIGHT ? false : 'no pyright' }, async () => {
  const ws = tmpWorkspace({
    'util.py': 'def helper(x: int) -> int:\n    return x + 1\n',
    'app.py': 'from util import helper\n\n\ndef run() -> int:\n    return helper(1)\n',
  });
  let sid = '';
  let atEdit: { log: string[]; text?: string; version?: number } | undefined;
  let patchResult = '';
  const patch = '*** Begin Patch\n*** Update File: app.py\n@@\n def run() -> int:\n-    return helper(1)\n+    return helper(1) + extra_value()\n+\n+\n+def extra_value() -> int:\n+    return 41\n*** End Patch';
  const srv = await startMockServer((b, i) => {
    if (i === 0) return { toolCalls: [{ name: 'code_definition', arguments: { path: 'app.py', line: 5, symbol: 'helper' } }] };
    if (i === 1) return { toolCalls: [{ name: 'read_file', arguments: { path: 'app.py' } }] };
    if (i === 2) return { toolCalls: [{ name: 'apply_patch', arguments: { patch, input: patch } }] };
    if (i === 3) {
      patchResult = String(b.messages.filter((m: any) => m.role === 'tool').at(-1)?.content ?? '');
      const [c] = sessionClients(sid);
      atEdit = { log: [...c!.syncLog], ...c!.openText(path.join(ws, 'app.py')) };
    }
    return { content: 'done' };
  });
  const agent = await Agent.create({ workspace: ws, config: testConfig(srv.url, { permissionMode: 'auto', edit: { editFormat: 'apply_patch' }, agent: { repoMapTokens: 0, harnessCheck: 'off' }, lsp: { diagnostics, servers: { python: { command: [PYRIGHT!, '--stdio'] } } } }), mcp: false });
  sid = agent.sessionId;
  try {
    await agent.run('add extra_value');
    assert.match(fs.readFileSync(path.join(ws, 'app.py'), 'utf8'), /def extra_value/, `the patch applied: ${patchResult}`);
    assert.ok(atEdit, 'reached the turn after the patch');
    assert.ok(atEdit!.log.includes('didChange app.py v2') && atEdit!.log.includes('didSave app.py'), `apply_patch was not synced: ${atEdit!.log.join(' | ')}`);
    assert.match(atEdit!.text ?? '', /def extra_value/);
  } finally {
    await agent.dispose();
    await srv.close();
  }
});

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

// ------------------------------------------------------------ F014: FAILING-PROBE. `tug doctor` / VS Code report a classifier profile the classifier does not use.
// roleProfile (settings.ts ROLE_TABLE, what doctor and the VS Code status print) skips a chain entry that names no
// configured profile; the auto-mode classifier (approver/automode.ts:115 autoModeConfig, then stageFnFor:699) takes
// approver.profile ?? routing.approver ?? smallProfile literally and, when that name is not a profile, falls back to
// smallLlm. With approver.profile = a typo and routing.approver = "big", doctor says "approver: big via
// routing.approver" while the classifier runs on the small model (the T360 bug pattern, in the approver role).
// approver/index.ts:60 (approverConfig) has the same `??` chain.
import { autoModeConfig } from '../src/core/approver/automode.js';
import { roleProfile } from '../src/core/context/settings.js';
import { defaultConfig } from '../src/core/config.js';
test('FAILING-PROBE F014: the profile doctor reports for the classifier is the one the classifier uses', { todo: 'FAILING-PROBE (weak F014)' }, () => {
  const c: any = defaultConfig();
  c.profiles = { default: { model: 'main-model' }, small: { model: 'small-model' }, big: { model: 'big-model' } };
  c.smallProfile = 'small';
  c.approver = { profile: 'typo-profile' };
  c.routing = { approver: 'big' };
  const reported = roleProfile(c, 'approver').profile; // what tug doctor / VS Code show
  const conf = autoModeConfig(c);
  // stageFnFor (automode.ts:699): a conf.profile that names no profile runs on smallLlm (here: "small")
  const used = conf.profile && c.profiles[conf.profile] ? conf.profile : c.smallProfile;
  assert.equal(used, reported, `doctor reports approver: ${reported}, the classifier runs on ${used}`);
});
