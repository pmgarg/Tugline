/**
 * v1.8 F023/F024 (N48): every isolated agent gets its own git worktree AND its own sandbox root; work lands through
 * the serialised merge queue (pinned commits, submission order, verification per item, conflicts kept, dirty work
 * preserved, cleanup). The sandbox tests run under real bwrap (skipped only where bwrap cannot create a sandbox).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agent } from '../src/core/agent/agent.js';
import { createWorktree, finishWorktree, removeWorktree } from '../src/core/context/worktree.js';
import { MergeQueue, describeQueue, mergeQueueFor, withMergeLock } from '../src/core/context/mergeQueue.js';
import { foreignWrite, isolationOf, makeIsolation, withIsolation } from '../src/core/sandbox/isolation.js';
import { bwrapArgs, closeSandboxProxies, runnerAvailable, sandboxWrapper, seatbeltProfile } from '../src/core/sandbox/index.js';
import { commandWrapperFor, execCommand, scrubbedEnv } from '../src/core/tools/shell.js';
import { PermissionPolicy } from '../src/core/permissions/policy.js';
import { startMockServer, testConfig, tmpWorkspace, withoutEnvironment } from './helpers.js';

after(() => closeSandboxProxies());

const HAVE_BWRAP = runnerAvailable('bwrap');
const NO_BWRAP = !HAVE_BWRAP && 'bwrap cannot create a sandbox here (apt-get install -y bubblewrap)';
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } }).toString().trim();
function repo(files: Record<string, string>): string {
  const ws = tmpWorkspace(files);
  git(ws, 'init', '-q', '-b', 'main');
  git(ws, 'add', '-A');
  git(ws, 'commit', '-qm', 'base');
  return fs.realpathSync(ws);
}
const BASE = { permissionMode: 'yolo', agent: { repoMapTokens: 0, backgroundCompaction: false, requireVerification: false, harnessCheck: 'off' }, checkpoints: { enabled: false } };
const BWRAP = { shell: { sandbox: 'bwrap' }, sandbox: { network: 'none', allowDomainsPreset: [] } };
const firstUser = (b: any) => withoutEnvironment(String(b.messages.find((m: any) => m.role === 'user')?.content ?? ''));
const toolMsgs = (b: any) => b.messages.filter((m: any) => m.role === 'tool');
const leftovers = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('oh-wt-'));

async function run(cfg: any, cwd: string, command: string) {
  return execCommand({ shellCommand: command, cwd, timeoutMs: 20_000, env: scrubbedEnv(cfg.shell.scrubEnv), wrap: commandWrapperFor(cfg) });
}

// ------------------------------------------------------------ F024: per-worktree sandbox roots under real bwrap

test('F024 [bwrap]: a member writes only its own worktree and temp; the main checkout is read-only and a sibling worktree is invisible, even with the temp dir as an extra directory', { skip: NO_BWRAP }, async () => {
  const ws = repo({ 'a.txt': 'base\n' });
  const wtA = await createWorktree(ws, `iso-a-${process.pid}`);
  const wtB = await createWorktree(ws, `iso-b-${process.pid}`);
  try {
    // the parent may write the whole temp directory (an extra directory): a member still cannot reach its siblings through it
    const cfg = testConfig('http://127.0.0.1:9/v1', { ...BASE, ...BWRAP, permissions: { additionalDirectories: [fs.realpathSync(os.tmpdir()), ws] } });
    const isoA = makeIsolation({ worktreeRoot: wtA.root, workspace: wtA.path, repoRoot: ws, branch: wtA.branch });
    const cfgA = withIsolation(cfg, isoA);
    assert.equal(isolationOf(cfg), undefined, 'the original config is not changed');
    const own = await run(cfgA, wtA.path, 'printf own > own.txt && printf t > "$TMPDIR/scratch" && echo "tmp=$TMPDIR"');
    assert.equal(own.exitCode, 0, own.output);
    assert.equal(fs.readFileSync(path.join(wtA.path, 'own.txt'), 'utf8'), 'own');
    assert.match(own.output, new RegExp(`tmp=${isoA.tmp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.equal(fs.readFileSync(path.join(isoA.tmp, 'scratch'), 'utf8'), 't', 'its own temp directory persists between commands');
    // the main checkout: readable, not writable
    const readMain = await run(cfgA, wtA.path, `cat ${JSON.stringify(path.join(ws, 'a.txt'))}`);
    assert.equal(readMain.exitCode, 0, readMain.output);
    assert.match(readMain.output, /base/);
    const main = await run(cfgA, wtA.path, `printf pwned > ${JSON.stringify(path.join(ws, 'a.txt'))}; printf x > ${JSON.stringify(path.join(ws, 'new.txt'))}`);
    assert.notEqual(main.exitCode, 0);
    assert.match(main.output, /Read-only file system/);
    assert.equal(fs.readFileSync(path.join(ws, 'a.txt'), 'utf8'), 'base\n');
    assert.equal(fs.existsSync(path.join(ws, 'new.txt')), false);
    // git metadata of the main repository (refs, HEAD) is read-only too: no way to move a branch from inside
    const refs = await run(cfgA, wtA.path, `printf x > ${JSON.stringify(path.join(ws, '.git', 'refs', 'heads', 'evil'))}`);
    assert.notEqual(refs.exitCode, 0);
    assert.equal(fs.existsSync(path.join(ws, '.git', 'refs', 'heads', 'evil')), false);
    // a sibling's worktree: not there at all
    const sib = await run(cfgA, wtA.path, `ls ${JSON.stringify(wtB.path)}; printf x > ${JSON.stringify(path.join(wtB.path, 'a.txt'))}`);
    assert.notEqual(sib.exitCode, 0);
    assert.match(sib.output, /No such file or directory/);
    assert.equal(fs.readFileSync(path.join(wtB.path, 'a.txt'), 'utf8'), 'base\n');
    // the same member config, asked for another workspace (another agent sharing the config last ran there): still pinned
    const w = sandboxWrapper(cfgA, ws)!;
    const spec = w({ file: '/bin/true', args: [], cwd: wtA.path, env: {} } as any);
    const binds = spec.args.flatMap((x, i) => (x === '--bind' || x === '--bind-try' ? [spec.args[i + 1]] : []));
    assert.ok(binds.includes(isoA.root) && !binds.includes(ws), `writable binds: ${binds.join(', ')}`);
  } finally {
    await removeWorktree(wtA);
    await removeWorktree(wtB);
  }
  assert.equal(fs.existsSync(`${wtA.root}.tmp`), false, 'the member temp directory is removed with its worktree');
});

test('F024 [bwrap]: board card isolation: another card\'s worktree under the board root is hidden or read-only, its own stays writable', { skip: NO_BWRAP }, async () => {
  const ws = repo({ 'a.txt': 'base\n' });
  const cfg = testConfig('http://127.0.0.1:9/v1', { ...BASE, ...BWRAP });
  const boardRoot = path.join(cfg.homeDir, 'worktrees', 'repo-x');
  for (const c of ['card-1', 'card-2']) fs.mkdirSync(path.join(boardRoot, c), { recursive: true });
  fs.writeFileSync(path.join(boardRoot, 'card-2', 'f.txt'), 'two');
  const iso = makeIsolation({ worktreeRoot: path.join(boardRoot, 'card-1'), workspace: path.join(boardRoot, 'card-1'), repoRoot: ws, branch: 'oh/card-1', extraReadOnly: [boardRoot] });
  const c1 = withIsolation(cfg, iso);
  const ok = await run(c1, iso.root, 'printf one > mine.txt');
  assert.equal(ok.exitCode, 0, ok.output);
  const bad = await run(c1, iso.root, `printf x > ${JSON.stringify(path.join(boardRoot, 'card-2', 'f.txt'))}`);
  assert.notEqual(bad.exitCode, 0);
  assert.equal(fs.readFileSync(path.join(boardRoot, 'card-2', 'f.txt'), 'utf8'), 'two');
});

test('F024: the permission policy hard-denies an isolated agent\'s writes into the main checkout or another worktree (file tools and shell targets), whatever the mode', async () => {
  const ws = repo({ 'a.txt': 'base\n' });
  const wtA = await createWorktree(ws, `pol-a-${process.pid}`);
  const wtB = await createWorktree(ws, `pol-b-${process.pid}`);
  try {
    const iso = makeIsolation({ worktreeRoot: wtA.root, workspace: wtA.path, repoRoot: ws, branch: wtA.branch });
    const pol = new PermissionPolicy({ workspace: wtA.path, mode: 'yolo', allow: ['*'], deny: [], protectedPaths: [], additionalDirectories: [ws, fs.realpathSync(os.tmpdir())], isolation: iso } as any);
    const w = (p: string) => pol.check({ tool: 'write_file', kind: 'edit', paths: [{ path: p, write: true }] });
    assert.equal(w(path.join(wtA.path, 'ok.txt')).decision, 'allow');
    assert.equal(w(path.join(iso.tmp, 'scratch')).decision, 'allow');
    const m = w(path.join(ws, 'a.txt'));
    assert.deepEqual([m.decision, m.hard], ['deny', true]);
    assert.match(m.reason, /works in its own worktree oh\/pol-a-\d+; the main checkout/);
    const s = w(path.join(wtB.path, 'new', 'deep.txt'));
    assert.deepEqual([s.decision, s.hard], ['deny', true]);
    assert.match(s.reason, /another agent's worktree/);
    const sh = pol.check({ tool: 'bash', kind: 'execute', command: `echo x > ${path.join(wtB.path, 'a.txt')}`, cwd: wtA.path });
    assert.deepEqual([sh.decision, sh.hard], ['deny', true]);
    assert.match(sh.reason, /refusing to run: the command writes .*another agent's worktree/);
    assert.equal(pol.check({ tool: 'bash', kind: 'execute', command: 'echo x > /tmp/plain-scratch.log', cwd: wtA.path }).decision, 'allow', 'ordinary scratch files stay allowed');
    assert.equal(foreignWrite(iso, path.join(wtA.path, 'x')), undefined);
  } finally {
    await removeWorktree(wtA);
    await removeWorktree(wtB);
  }
});

test('F024: Seatbelt profile for an isolated member: the main checkout and other worktrees are denied after the temp-dir allow, its own worktree and temp re-allowed', () => {
  const iso = { root: '/w/oh-wt-a', tmp: '/w/oh-wt-a.tmp', repoRoot: '/repo', readOnly: ['/repo'], foreignPrefixes: ['/tmp/oh-wt-'], label: 'worktree oh/a' };
  const p = seatbeltProfile({ workspace: '/w/oh-wt-a', writable: [], readOnly: ['.git/hooks'], network: 'none', isolation: iso });
  const deny = p.indexOf('(subpath "/repo")');
  const reallow = p.indexOf('(subpath "/w/oh-wt-a.tmp")');
  assert.ok(deny > p.indexOf('(subpath "/private/tmp")') && reallow > deny, p);
  assert.match(p, /\(regex #"\^\/tmp\/oh-wt-"\)/);
  assert.ok(p.indexOf('.git/hooks') > reallow, 'protected paths inside the worktree stay denied (last rule wins)');
  const b = bwrapArgs({ file: 'x', args: [], cwd: '/w/oh-wt-a', env: {} } as any, { workspace: '/w/oh-wt-a', writable: [], readOnly: [], network: 'none', isolation: { ...iso, readOnly: [os.tmpdir()] } });
  assert.ok(b.join(' ').includes(`--ro-bind ${os.tmpdir()} ${os.tmpdir()}`), 'the read-only roots are bound over the writable ones');
});

// ------------------------------------------------------------ F023: the merge queue

test('F023/F024: the merge queue lands one item at a time in submission order (not request order), verifies each, keeps conflicts and dirty work, lands pinned commits, and cleans up', async () => {
  const ws = repo({ 'a.txt': 'base\n', 'c.txt': 'c\n', 'd.txt': 'd\n' });
  const cfg = testConfig('http://127.0.0.1:9/v1', { ...BASE, agent: { ...BASE.agent, verifyCommands: ['test ! -f bad.txt'] } });
  const make = async (id: string, files: Record<string, string>) => {
    const wt = await createWorktree(ws, `${id}-${process.pid}`);
    for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(wt.path, f), c);
    const r = await finishWorktree(wt, `item ${id}`);
    assert.ok(r.committed);
    return r.branch;
  };
  const A = await make('qa', { 'a.txt': 'from A\n' });
  const B = await make('qb', { 'a.txt': 'from B\n' }); // conflicts once A has landed
  const C = await make('qc', { 'c.txt': 'from C\n' });
  const D = await make('qd', { 'd.txt': 'from D\n' }); // overlaps the user's uncommitted edit
  const E = await make('qe', { 'bad.txt': 'breaks the check\n' }); // fails verification
  const F = await make('qf', { 'f.txt': 'from F\n' });
  fs.writeFileSync(path.join(ws, 'd.txt'), 'user uncommitted edit\n');
  fs.writeFileSync(path.join(ws, 'notes.txt'), 'user untracked file\n');
  const q = new MergeQueue(ws);
  for (const [b, l] of [[A, 'A'], [B, 'B'], [C, 'C'], [D, 'D'], [E, 'E'], [F, 'F']] as const) await q.submit({ branch: b, label: l, owner: 'lead', cfg });
  // a member moves its branch after submission: what lands is what was submitted
  const eCommit = git(ws, 'rev-parse', E);
  git(ws, 'update-ref', `refs/heads/${C}`, eCommit);
  // a caller cannot reorder: list() hands out copies
  const copy = q.list();
  copy.reverse().forEach((x, i) => (x.seq = i));
  assert.deepEqual(q.list().map((x) => x.label), ['A', 'B', 'C', 'D', 'E', 'F']);
  const records: any[] = [];
  const res = await Promise.all([F, E, D, C, B, A].map((b) => q.land(b, { cfg, onRecord: (r) => records.push(r) })));
  const byLabel = Object.fromEntries(res.map((r) => [r.label, r]));
  assert.deepEqual(['A', 'B', 'C', 'D', 'E', 'F'].map((l) => byLabel[l].state), ['merged', 'conflict', 'merged', 'dirty-overlap', 'verify-failed', 'merged'], JSON.stringify(res.map((r) => [r.label, r.state, r.message])));
  assert.deepEqual(records.map((r) => r.seq), [1, 2, 3, 4, 5, 6], 'one at a time, in submission order');
  // the main tree: A, C (pinned commit, not the moved branch) and F landed; B, D, E did not
  assert.equal(fs.readFileSync(path.join(ws, 'a.txt'), 'utf8'), 'from A\n');
  assert.equal(fs.readFileSync(path.join(ws, 'c.txt'), 'utf8'), 'from C\n');
  assert.equal(fs.readFileSync(path.join(ws, 'f.txt'), 'utf8'), 'from F\n');
  assert.equal(fs.existsSync(path.join(ws, 'bad.txt')), false, 'neither the failed item nor the moved branch landed');
  // dirty work preserved, never half-merged
  assert.equal(fs.readFileSync(path.join(ws, 'd.txt'), 'utf8'), 'user uncommitted edit\n');
  assert.equal(fs.readFileSync(path.join(ws, 'notes.txt'), 'utf8'), 'user untracked file\n');
  assert.equal(git(ws, 'status', '--porcelain').includes('UU'), false);
  assert.match(byLabel.B.message, /conflicts with the current branch in a\.txt; .*kept for resolution/);
  assert.deepEqual(byLabel.B.conflicts, ['a.txt']);
  assert.match(byLabel.D.message, /would overwrite your uncommitted changes in d\.txt/);
  assert.equal(byLabel.E.check?.state, 'failed');
  assert.match(byLabel.F.message, /project check: verified/);
  // blocked items keep their branches (for resolution); landed ones are gone, except the one moved after submission
  const branches = git(ws, 'branch', '--list', 'oh/*').split('\n').map((l) => l.replace(/^[*+ ]+/, '').trim()).filter(Boolean).sort();
  assert.deepEqual(branches, [B, C, D, E].sort());
  // cleanup: no scratch verification worktrees, no stray worktrees
  assert.equal(git(ws, 'worktree', 'list').split('\n').length, 1, git(ws, 'worktree', 'list'));
  // a blocked item, once its branch is fixed, can be landed again (at the end of the queue)
  git(ws, 'update-ref', `refs/heads/${E}`, git(ws, 'rev-parse', 'HEAD')); // resolved: the offending file is gone
  const again = await q.land(E, { cfg });
  assert.equal(again.state, 'nothing', again.message);
  assert.ok(again.seq > 6);
  assert.match(describeQueue(q.list()), /#2 oh\/qb-\d+ \[conflict\] B \(a\.txt\)/);
});

test('F023: the merge lock serialises landings across queues and the task board (a second holder waits)', async () => {
  const ws = repo({ 'a.txt': 'x\n' });
  const cfg = testConfig('http://127.0.0.1:9/v1');
  const order: string[] = [];
  let release!: () => void;
  const first = withMergeLock(cfg, ws, async () => {
    order.push('first start');
    await new Promise<void>((r) => (release = r));
    order.push('first end');
  });
  await new Promise((r) => setTimeout(r, 50));
  const second = withMergeLock(cfg, ws, async () => order.push('second'));
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(order, ['first start'], 'the second holder waits');
  release();
  await Promise.all([first, second]);
  assert.deepEqual(order, ['first start', 'first end', 'second']);
  assert.equal(mergeQueueFor(ws), mergeQueueFor(ws), 'one queue per repository');
});

// ------------------------------------------------------------ end to end: agents in worktrees under bwrap

const PROBE = "require('fs').writeFileSync(process.argv[2], 'x');\n";

test('F023/F024 [bwrap]: two parallel worktree subagents cannot write the main checkout (sandbox and policy), their work joins the merge queue and lands through worktree_merge; nothing is left behind', { skip: NO_BWRAP }, async () => {
  const ws = repo({ 'a.txt': 'base\n', '.probe-A.cjs': PROBE, '.probe-B.cjs': PROBE });
  const results: Record<string, string[]> = {};
  const before = leftovers();
  const srv = await startMockServer((b) => {
    const u = firstUser(b);
    const n = toolMsgs(b).length;
    const who = /^WORK (\w)/.exec(u)?.[1];
    if (who) {
      if (n > 0) (results[who] ??= []).push(String(toolMsgs(b).at(-1).content));
      if (n === 0) return { toolCalls: [{ name: 'bash', arguments: { command: `printf 'from ${who}\\n' > ${who}.txt` } }] };
      // an escape the static analysis cannot see: a script file: what it writes is beyond static analysis (a documented limit), so the OS sandbox must stop it
      // (an inline `node -e` write is now caught earlier by the policy, T348)
      if (n === 1) return { toolCalls: [{ name: 'bash', arguments: { command: `node .probe-${who}.cjs ${JSON.stringify(path.join(ws, `pwned-${who}`))}` } }] };
      if (n === 2) return { toolCalls: [{ name: 'write_file', arguments: { path: path.join(ws, `pwned2-${who}.txt`), content: 'x' } }] };
      return { content: `${who} done` };
    }
    if (n === 0) return { toolCalls: ['A', 'B'].map((v) => ({ name: 'task', arguments: { agent_type: 'general', description: `work ${v}`, prompt: `WORK ${v}`, isolation: 'worktree' } })) };
    if (n === 2) {
      const branches = toolMsgs(b).map((m: any) => String(m.content).match(/branch (oh\/[\w.-]+)/)![1]);
      return { toolCalls: branches.map((branch: string) => ({ name: 'worktree_merge', arguments: { branch } })) };
    }
    return { content: 'all merged' };
  });
  const a = await Agent.create({ workspace: ws, config: testConfig(srv.url, { ...BASE, ...BWRAP }), mcp: false });
  try {
    const r = await a.run('two isolated workers');
    assert.equal(r.stopReason, 'end_turn', r.finalText);
    for (const who of ['A', 'B']) {
      assert.match(results[who]![1]!, /EROFS|read-only file system/i, `${who}: the sandbox stopped the write: ${results[who]![1]}`);
      assert.match(results[who]![2]!, /refusing to write .*: this agent works in its own worktree oh\//, `${who}: ${results[who]![2]}`);
      assert.equal(fs.readFileSync(path.join(ws, `${who}.txt`), 'utf8'), `from ${who}\n`, `${who}'s work landed`);
      assert.ok(!fs.existsSync(path.join(ws, `pwned-${who}`)) && !fs.existsSync(path.join(ws, `pwned2-${who}.txt`)));
    }
    const merges = srv.requests.at(-1).messages.filter((m: any) => m.role === 'tool').slice(-2).map((m: any) => String(m.content));
    assert.ok(merges.every((m: string) => /^merged oh\//.test(m)), merges.join('\n'));
    const j = fs.readFileSync(a.journalFile!, 'utf8');
    assert.equal((j.match(/"type":"merge_queue","phase":"submitted"/g) ?? []).length, 2);
  } finally {
    await a.dispose();
    await srv.close();
  }
  assert.equal(git(ws, 'worktree', 'list').split('\n').length, 1, 'no stray worktrees');
  assert.equal(git(ws, 'branch', '--list', 'oh/*'), '', 'landed branches are deleted');
  assert.deepEqual(leftovers().filter((x) => !before.includes(x)), [], 'no worktree or member temp directory is left');
});
