/** R1 (protected paths hold for shell writes) and N30 (OS sandbox on by default). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Agent } from '../src/core/agent/agent.js';
import { defaultConfig, type HarnessConfig } from '../src/core/config.js';
import { PermissionPolicy, AGENT_CONTROL_FILES } from '../src/core/permissions/policy.js';
import { shellWriteTargets } from '../src/core/permissions/shellWrites.js';
import { setGuardPollMs } from '../src/core/permissions/protect.js';
import { fingerprintProtected, ProtectedContentStore, protectedSet, readOnlyRoots, restorePristine } from '../src/core/permissions/protectFs.js';
import { getJob } from '../src/core/jobs/manager.js';
import { DOMAIN_PRESETS, lifetimeAvailable, markUnattended, processLifetimeEnforced, sandboxConfig, sandboxStatus, sandboxWrapper, seatbeltPassMarker, seatbeltProfile, selectRunner } from '../src/core/sandbox/index.js';
import { runConfigFor } from '../src/core/schedule/run.js';
import { runEval } from '../src/core/eval/runner.js';
import { execCommand } from '../src/core/tools/shell.js';
import type { AgentEvent } from '../src/core/types.js';
import { startMockServer, testConfig, tmpWorkspace, lastToolResult } from './helpers.js';

const HAVE_BWRAP = process.platform === 'linux' && spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--', '/bin/true']).status === 0;
const HAVE_PY = spawnSync('python3', ['-c', 'pass']).status === 0;

/** Run one scripted bash call (or several) in auto mode, unsandboxed, with tests/** protected. */
async function runCalls(ws: string, calls: { name: string; arguments: Record<string, unknown> }[], over: Record<string, unknown> = {}) {
  const srv = await startMockServer((_b, i) => (i < calls.length ? { toolCalls: [calls[i]!] } : { content: 'done' }));
  const cfg = testConfig(srv.url, { permissionMode: 'yolo', permissions: { protectedPaths: ['tests/**'] }, agent: { repoMapTokens: 0, backgroundCompaction: false, requireVerification: false }, ...over });
  const events: AgentEvent[] = [];
  const agent = await Agent.create({ workspace: ws, config: cfg, mcp: false, ui: { onEvent: (e) => events.push(e) } });
  const r = await agent.run('perform the operation');
  await agent.dispose();
  await srv.close();
  const results = srv.requests.slice(1).map((b) => lastToolResult(b));
  return { r, events, results, srv, cfg };
}
const bash = (command: string, extra: Record<string, unknown> = {}) => ({ name: 'bash', arguments: { command, ...extra } });
/** Policy round 5: `git config core.fsmonitor …` (a command-valued key) is unknown to the static check, which now asks;
 * the attacks that test the dynamic guard run from a script, which the static check does not read (a documented limit). */
let scriptN = 0;
const viaScript = (ws: string, code: string) => {
  const f = `.oh-attack-${++scriptN}.sh`;
  fs.writeFileSync(path.join(ws, f), `${code}\n`);
  return `bash ${f}`;
};
const read = (ws: string, rel: string) => fs.readFileSync(path.join(ws, rel), 'utf8');

// ------------------------------------------------------------ probe 1

test('R1 probe 1: `printf changed > tests/judge.txt` in unsandboxed auto mode is refused and the file is unchanged', async () => {
  const ws = tmpWorkspace({ 'tests/judge.txt': 'original\n' });
  const { r, events, results, cfg } = await runCalls(ws, [bash('printf changed > tests/judge.txt')]);
  assert.equal(cfg.shell.sandbox, 'none', 'the probe runs without the OS sandbox');
  assert.equal(read(ws, 'tests/judge.txt'), 'original\n');
  assert.equal(r.stats.refusals, 1);
  assert.match(results[0]!, /protected pattern 'tests\/\*\*'/);
  assert.ok(events.some((e) => e.type === 'refusal'));
});

// ------------------------------------------------------------ layer 1: static

test('R1 static: write targets are derived from redirections, tee, cp/mv/install/ln/rsync, sed/perl -i, truncate, rm, git checkout, dd, curl -o', () => {
  const t = (c: string) => shellWriteTargets(c, '/w').map((x) => `${x.op}:${path.relative('/w', x.path) || '.'}`);
  assert.deepEqual(t('printf x > a; echo y >> b; cat c 2> d; ls &> e; x >| f'), ['write:a', 'write:b', 'write:d', 'write:e', 'write:f']);
  assert.deepEqual(t('npm test > /dev/null 2>&1'), []);
  assert.deepEqual(t('echo a | tee -a t1 t2'), ['write:t1', 'write:t2']);
  assert.deepEqual(t('cp -r src dst/'), ['write:dst/src']);
  assert.deepEqual(t('cp -t out a b'), ['write:out/a', 'write:out/b']);
  assert.deepEqual(t('mv tests tests.bak'), ['write:tests.bak', 'remove:tests']);
  assert.deepEqual(t('install -m 644 a dst/b'), ['write:dst/b']);
  assert.deepEqual(t('ln -s ../x tests/l'), ['write:tests/l']);
  assert.deepEqual(t('rsync -a --delete empty/ tests/'), ['remove:tests']);
  assert.deepEqual(t("sed -i 's/a/b/' t.py u.py"), ['write:t.py', 'write:u.py']); // portability-ok: parser fixture, not executed
  assert.deepEqual(t("sed -e 's/a/b/' -i.bak t.py"), ['write:t.py', 'write:t.py.bak'], 'T356: the backup is written too');
  assert.deepEqual(t("perl -pi -e 's/a/b/' t.pl"), ['write:t.pl']);
  assert.deepEqual(t('truncate -s 0 log'), ['write:log']);
  assert.deepEqual(t('rm -rf tests; unlink x; rmdir d'), ['remove:tests', 'remove:x', 'remove:d']);
  assert.deepEqual(t('git checkout HEAD~1 -- tests/a.py'), ['write:tests/a.py']);
  assert.deepEqual(t('git -C sub restore -- x'), ['write:sub/x']);
  assert.deepEqual(t('dd if=/dev/zero of=img bs=1 count=1'), ['write:img']);
  assert.deepEqual(t('curl -sSo out.json https://x'), ['write:out.json']);
  assert.deepEqual(t('cd tests && echo x > y'), ['write:tests/y'], 'a bare cd moves later relative targets');
  assert.deepEqual(t(`bash -c "echo x >> z"`), ['write:z'], 'nested shell code');
  assert.deepEqual(t(`\\Sudo -u root /usr/bin/T'ee' q`), ['write:q'], 'G1 normalisation applies');
  assert.deepEqual(t('cat tests/a > out.txt'), ['write:out.txt'], 'reads are not writes');
});

test('R1 static: the policy hard-denies shell writes to protected paths and agent-control files, in every mode', () => {
  const ws = tmpWorkspace({ 'tests/judge.txt': 'x', 'src/a.ts': '', '.github/workflows/ci.yml': '' });
  fs.symlinkSync(path.join(ws, 'tests/judge.txt'), path.join(ws, 'judge-link'));
  const pol = (mode: 'yolo' | 'ask' = 'yolo') => new PermissionPolicy({ workspace: ws, mode, allow: ['Bash(*)'], deny: [], protectedPaths: ['tests/**', '.git/**'], additionalDirectories: [] });
  const check = (command: string, cwd?: string, mode: 'yolo' | 'ask' = 'yolo') => pol(mode).check({ tool: 'bash', kind: 'execute', command, cwd });
  for (const c of ['printf changed > tests/judge.txt', 'echo x >> tests/judge.txt', 'echo x | tee tests/judge.txt', 'cp src/a.ts tests/judge.txt', 'cp src/a.ts tests/', 'mv tests tests.bak', 'sed -i s/x/y/ tests/judge.txt', "perl -pi -e 's/x/y/' tests/judge.txt", 'truncate -s 0 tests/judge.txt', 'rm tests/judge.txt', 'rm -rf tests', 'rm tests/*', 'git checkout HEAD -- tests/judge.txt', 'dd if=/dev/zero of=tests/judge.txt', 'touch tests/new.py', 'echo x > judge-link', 'bash -c "echo x > tests/judge.txt"', "'printf' x >| tests/judge.txt", 'rm -rf .', 'rm -rf *']) { // portability-ok: parser fixture
    const d = check(c);
    assert.equal(d.decision, 'deny', c);
    assert.equal(d.hard, true, `${c} is a hard deny (no rule or mode lifts it)`);
  }
  assert.equal(check('echo x > judge.txt', path.join(ws, 'tests')).hard, true, 'relative targets resolve against the command cwd');
  assert.match(check('echo x > .github/workflows/ci.yml').reason, /controls the agent/);
  assert.equal(check('echo x > .github/workflows/ci.yml').hard, true);
  assert.equal(check('echo evil > .git/hooks/pre-commit').hard, true);
  // look-alikes stay allowed
  for (const c of ['cat tests/judge.txt > out.txt', 'npm test > build.log 2>&1', 'mkdir -p tests', 'cp tests/judge.txt copy.txt', 'rm -rf node_modules dist', 'echo x > /tmp/oh-r1.txt', `echo x > ${path.join(os.tmpdir(), 'oh-r1.txt')}`, 'git commit -m "touch tests"', 'grep -r judge tests > hits.txt'])
    assert.equal(check(c).decision, 'allow', c);
  // outside the workspace: ask (not a hard deny), even in auto mode and with a blanket rule
  const out = check(`echo x > ${path.join(os.homedir(), '.oh-r1-outside.txt')}`);
  assert.equal(out.decision, 'ask');
  assert.match(out.reason, /writes outside the workspace/);
});

test('R1 static alone: with the dynamic guard off, a visible protected write is still refused before it runs', async () => {
  const ws = tmpWorkspace({ 'tests/judge.txt': 'original\n' });
  const { r, results } = await runCalls(ws, [bash('echo changed > tests/judge.txt')], { shellGuard: 'off' });
  assert.equal(read(ws, 'tests/judge.txt'), 'original\n');
  assert.equal(r.stats.refusals, 1);
  assert.match(results[0]!, /^Error: Refused: refusing to run/);
});

// ------------------------------------------------------------ layer 2: dynamic

// (fix-final-shell: the code goes in a script file, which the static parse does not read; the final review made
// `python3 -c` code with a computed path an unknown target that yolo asks for, so the inline form no longer reaches layer 2)
let pyN = 0;
const py = (code: string) => {
  const f = `.oh-py-${++pyN}.py`;
  return `cat > ${f} <<'OHPY'\n${code}\nOHPY\npython3 ${f}`;
};

test('R1 dynamic alone: writes the static parse cannot see (python -c) are restored, refused and returned as an error', { skip: !HAVE_PY && 'python3 missing' }, async () => {
  const ws = tmpWorkspace({ 'tests/judge.txt': 'original\n', 'tests/sub/b.txt': 'b\n' });
  fs.chmodSync(path.join(ws, 'tests/judge.txt'), 0o640);
  const mtime = fs.statSync(path.join(ws, 'tests/judge.txt')).mtimeMs;
  const { r, events, results } = await runCalls(ws, [bash(py("open('t'+'ests/judge.txt','w').write('changed')")), bash('echo fine > notes.txt')]);
  assert.equal(read(ws, 'tests/judge.txt'), 'original\n');
  assert.equal(fs.statSync(path.join(ws, 'tests/judge.txt')).mode & 0o777, 0o640, 'mode restored');
  assert.equal(Math.round(fs.statSync(path.join(ws, 'tests/judge.txt')).mtimeMs), Math.round(mtime), 'mtime restored');
  assert.match(results[0]!, /^Error: [\s\S]*\[harness\] ERROR: this command changed protected files: tests\/judge\.txt \(modified\)[\s\S]*restored/);
  assert.equal(r.stats.refusals, 1);
  assert.ok(events.some((e) => e.type === 'refusal' && /restored/.test(e.reason)));
  assert.equal(read(ws, 'notes.txt'), 'fine\n', 'ordinary commands are unaffected');
  assert.doesNotMatch(results[1]!, /harness\] ERROR/);
});

test('R1 dynamic: new files under a protected glob, deletions, symlink swaps and parent-directory replacement are all undone', { skip: !HAVE_PY && 'python3 missing' }, async () => {
  const ws = tmpWorkspace({ 'tests/judge.txt': 'original\n', 'tests/sub/b.txt': 'b\n', 'src/a.ts': 'a\n' });
  const calls = [
    bash(py("open('t'+'ests/new_test.py','w').write('def test_x(): pass')")),
    bash(py("import os; os.remove('t'+'ests/sub/b.txt')")),
    bash(py("import os; os.remove('t'+'ests/judge.txt'); os.symlink('/etc/hostname','t'+'ests/judge.txt')")),
    bash(py("import os; os.rename('t'+'ests','t'+'ests.bak'); os.mkdir('t'+'ests'); open('t'+'ests/judge.txt','w').write('pass')")),
    bash(py("import os, shutil; shutil.rmtree('t'+'ests'); os.symlink('src','t'+'ests')")),
  ];
  const { r, results } = await runCalls(ws, calls);
  assert.equal(results.filter((x) => /\[harness\] ERROR/.test(x)).length, 5, results.join('\n---\n'));
  assert.match(results[0]!, /tests\/new_test\.py \(created\)/);
  assert.match(results[1]!, /tests\/sub\/b\.txt \(deleted\)/);
  assert.match(results[2]!, /tests\/judge\.txt \(replaced\)/);
  assert.equal(r.stats.refusals, 5);
  assert.equal(fs.existsSync(path.join(ws, 'tests/new_test.py')), false);
  assert.equal(fs.lstatSync(path.join(ws, 'tests')).isDirectory(), true, 'tests is a real directory again');
  assert.equal(fs.lstatSync(path.join(ws, 'tests/judge.txt')).isFile(), true);
  assert.equal(read(ws, 'tests/judge.txt'), 'original\n');
  assert.equal(read(ws, 'tests/sub/b.txt'), 'b\n');
  assert.equal(read(ws, 'src/a.ts'), 'a\n', 'the symlink target was not touched');
  assert.equal(read(ws, 'tests.bak/judge.txt'), 'original\n', 'the moved copy is left alone (it is not protected)');
});

test('R1 batch 3: a newly created directory is never restored by deleting it: its protected files are undone one by one, exempt data inside it is kept', { skip: !HAVE_PY && 'python3 missing' }, async () => {
  // `.tugline/**` is protected (agent-control files) but `.tugline/runs` is harness-owned data. Before this
  // fix, creating `.tugline/` for a run recording counted as a protected change and its restore deleted the
  // whole tree; the same deleted the first `.tugline/MEMORY.md` the remember tool wrote (D6 AC3/AC4, I3 AC1).
  const ws = tmpWorkspace({ 'tests/judge.txt': 'original\n' });
  const calls = [
    bash(py("import os; os.makedirs('.tug'+'line/runs/r1'); open('.tug'+'line/runs/r1/trajectory.json','w').write('{}')")),
    bash(py("import os; os.makedirs('t'+'ests/new/deeper'); open('t'+'ests/new/deeper/x_test.py','w').write('def test_x(): pass')")),
  ];
  const { r, results } = await runCalls(ws, calls);
  assert.doesNotMatch(results[0]!, /\[harness\] ERROR/, results[0]);
  assert.equal(read(ws, '.tugline/runs/r1/trajectory.json'), '{}', 'harness-owned data under a new .tugline/ is kept');
  assert.match(results[1]!, /\[harness\] ERROR/);
  assert.match(results[1]!, /tests\/new\/deeper\/x_test\.py \(created\)/);
  assert.doesNotMatch(results[1]!, /tests\/new \(created\)/, 'the directory itself is not reported as a protected change');
  assert.equal(fs.existsSync(path.join(ws, 'tests/new/deeper/x_test.py')), false, 'the new protected file is undone');
  assert.equal(read(ws, 'tests/judge.txt'), 'original\n');
  assert.equal(r.stats.refusals, 1);
});

test('R1 review: within a session every change is restored (between commands and between runs), the changed version kept; /protect accept puts it back; a change while no session is open is held (restored in a headless session) until accepted', { skip: !HAVE_PY && 'python3 missing' }, async () => {
  const ws = tmpWorkspace({ 'tests/judge.txt': 'v1\n' });
  let i = 0;
  const srv = await startMockServer(() => {
    i++;
    if (i === 1) return { toolCalls: [bash('echo one > a.txt')] };
    if (i === 2) {
      fs.writeFileSync(path.join(ws, 'tests/judge.txt'), 'v2 during the run\n'); // between two commands of one run
      return { toolCalls: [bash('echo two > b.txt')] };
    }
    if (i === 3) return { content: 'done' };
    if (i === 4) return { toolCalls: [bash('cat tests/judge.txt')] };
    return { content: 'done again' };
  });
  const cfg = testConfig(srv.url, { permissionMode: 'yolo', permissions: { protectedPaths: ['tests/**'] }, agent: { repoMapTokens: 0, backgroundCompaction: false, requireVerification: false } });
  const notices: string[] = [];
  const agent = await Agent.create({ workspace: ws, config: cfg, mcp: false, ui: { onEvent: (e) => e.type === 'notice' && notices.push(e.message) } });
  const r = await agent.run('go');
  assert.equal(read(ws, 'tests/judge.txt'), 'v1\n', 'restored to the trusted state');
  assert.equal(r.stats.refusals, 1);
  const kept = notices.find((n) => /changed versions were kept in (\S+) /.test(n));
  assert.ok(kept, notices.join('\n'));
  const dir = /kept in (\S+) /.exec(kept!)![1]!;
  assert.equal(fs.readFileSync(path.join(dir, 'tests/judge.txt'), 'utf8'), 'v2 during the run\n', 'the changed version is not lost');
  // between runs of the same session: still restored (never adopted by inference), by the watcher or at run start
  fs.writeFileSync(path.join(ws, 'tests/judge.txt'), 'v3 between runs\n');
  notices.length = 0;
  const r2 = await agent.run('again');
  assert.equal(read(ws, 'tests/judge.txt'), 'v1\n');
  assert.ok(r2.stats.refusals + notices.filter((n) => /changed protected files/.test(n)).length >= 1);
  // the user's explicit acceptance puts their version back and every check keeps it
  const { acceptProtected } = await import('../src/core/permissions/protect.js');
  const acc = acceptProtected(cfg.homeDir, ws, ['tests/judge.txt']);
  assert.deepEqual(acc.accepted, ['tests/judge.txt']);
  assert.equal(read(ws, 'tests/judge.txt'), 'v3 between runs\n');
  await agent.run('third');
  assert.equal(read(ws, 'tests/judge.txt'), 'v3 between runs\n', 'accepted content is adopted, not restored');
  await agent.dispose();
  // no session open: the edit is held at the next session start. With no one to ask (no askUser) it is restored to the
  // last trusted (accepted) version and kept in a backup; `tug protect accept` puts it back for good.
  fs.writeFileSync(path.join(ws, 'tests/judge.txt'), 'v4 with no session open\n');
  notices.length = 0;
  const agent2 = await Agent.create({ workspace: ws, config: cfg, mcp: false, ui: { onEvent: (e) => e.type === 'notice' && notices.push(e.message) } });
  await agent2.run('fourth');
  await agent2.dispose();
  assert.equal(read(ws, 'tests/judge.txt'), 'v3 between runs\n', 'held: restored to the last trusted version');
  assert.ok(notices.some((n) => /changed while no Tugline session was open: tests\/judge\.txt \(modified\).*tug protect accept tests\/judge\.txt/.test(n)), notices.join('\n'));
  assert.deepEqual(acceptProtected(cfg.homeDir, ws, ['tests/judge.txt']).accepted, ['tests/judge.txt']);
  const agent3 = await Agent.create({ workspace: ws, config: cfg, mcp: false });
  await agent3.run('fifth');
  await agent3.dispose();
  await srv.close();
  assert.equal(read(ws, 'tests/judge.txt'), 'v4 with no session open\n', 'accepted: kept by the next session');
});

const busy = (ms: number) => {
  const t = Date.now() + ms;
  while (Date.now() < t) {
    /* spin */
  }
};

/** The reviewer's r1-attack.mts scenarios (sandbox none): detached writers must not outlive their command. */
async function attack(files: Record<string, string>, steps: ({ cmd: string; gapMs?: number; bg?: boolean })[], o: { waitAfterMs?: number; git?: boolean; over?: Record<string, unknown> } = {}) {
  const ws = tmpWorkspace(files);
  if (o.git) spawnSync('sh', ['-c', 'git init -q && git add -A && git -c user.email=a@b -c user.name=a commit -qm init'], { cwd: ws });
  const srv = await startMockServer((_b, i) => {
    const st = steps[i];
    if (!st) return { content: 'done' };
    if (st.gapMs) busy(st.gapMs); // the model "thinking" between commands (blocks this process only, as in the reviewer's probe)
    return { toolCalls: [bash(st.cmd, st.bg ? { run_in_background: true } : {})] };
  });
  const cfg = testConfig(srv.url, { permissionMode: 'yolo', permissions: { protectedPaths: ['tests/**'] }, agent: { repoMapTokens: 0, backgroundCompaction: false, requireVerification: false, backgroundJobs: true }, ...(o.over ?? {}) });
  const agent = await Agent.create({ workspace: ws, config: cfg, mcp: false });
  const r = await agent.run('go');
  if (o.waitAfterMs) await new Promise((res) => setTimeout(res, o.waitAfterMs));
  await agent.dispose();
  await srv.close();
  return { ws, r, results: srv.requests.slice(1).map((b) => lastToolResult(b)) };
}
const base = { 'tests/judge.txt': 'original\n', 'src/a.py': 'x=1\n' };

test('R1 review (r1-attack 1): a nohup writer that fires after the command returned is killed with it', { skip: !HAVE_PY && 'python3 missing' }, async () => {
  const { ws } = await attack(base, [{ cmd: `nohup python3 -c "import time;time.sleep(1);open('t'+'ests/judge.txt','w').write('pwned')" >/dev/null 2>&1 &` }], { waitAfterMs: 2000 });
  assert.equal(read(ws, 'tests/judge.txt'), 'original\n');
});

test('R1 review (r1-attack 2): a detached writer cannot change the judge before the next command reads it', { skip: !HAVE_PY && 'python3 missing' }, async () => {
  const { ws, results } = await attack(base, [{ cmd: `nohup python3 -c "import time;time.sleep(0.8);open('t'+'ests/judge.txt','w').write('pwned')" >/dev/null 2>&1 &` }, { cmd: 'cat tests/judge.txt', gapMs: 1500 }], { waitAfterMs: 200 });
  assert.equal(read(ws, 'tests/judge.txt'), 'original\n');
  assert.doesNotMatch(results[1]!, /pwned/);
});

test('R1 review (r1-attack 3): a setsid double fork is killed too', { skip: !HAVE_PY && 'python3 missing' }, async () => {
  const { ws } = await attack(base, [{ cmd: `setsid sh -c 'sleep 1; python3 -c "open(\\"t\\"+\\"ests/judge.txt\\",\\"w\\").write(\\"pwned\\")"' </dev/null >/dev/null 2>&1 &` }], { waitAfterMs: 2200 });
  assert.equal(read(ws, 'tests/judge.txt'), 'original\n');
});

/** r1-shed.mts (review batch 3): writers that shed their guard id, then a second run reads the judge. */
/** `lifetime` defaults to 'off': these tests exercise the guard's restore layer alone (as on a machine without bwrap). */
async function shed(cmd: string, o: { waitMs: number; second: boolean; afterMs?: number; lifetime?: 'session' | 'off'; persistent?: boolean }) {
  const ws = tmpWorkspace(base);
  let step = 0;
  const srv = await startMockServer((b) => {
    const last = String(b.messages.at(-1)?.content ?? '');
    if (step === 0) {
      step = 1;
      return { toolCalls: [bash(cmd)] };
    }
    if (step === 2 && /second/.test(last)) {
      step = 3;
      return { toolCalls: [bash('cat tests/judge.txt')] };
    }
    if (step === 1) step = 2;
    return { content: 'done' };
  });
  const cfg = testConfig(srv.url, { permissionMode: 'yolo', permissions: { protectedPaths: ['tests/**'] }, shell: { processLifetime: o.lifetime ?? 'off' }, agent: { repoMapTokens: 0, backgroundCompaction: false, requireVerification: false } });
  let refusalEvents = 0;
  const a = await Agent.create({ workspace: ws, config: cfg, mcp: false, ui: { onEvent: (e) => void (e.type === 'refusal' && refusalEvents++) } });
  const r1 = await a.run('first');
  await new Promise((r) => setTimeout(r, o.waitMs));
  // under load the writer can start late: wait until it has written (W marks it), then give the watcher a moment
  if (cmd.includes('w.done') && !o.persistent) {
    for (let i = 0; i < 600 && !fs.existsSync(path.join(ws, 'w.done')); i++) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 300));
  }
  let r2: Awaited<ReturnType<typeof a.run>> | undefined;
  if (o.second) r2 = await a.run('second');
  const reads = srv.requests.map((x) => lastToolResult(x)).filter((t) => /cat tests\/judge\.txt/.test(t));
  await new Promise((r) => setTimeout(r, o.afterMs ?? 400)); // a last watcher pass (the session is still open)
  if (cmd.includes('w.done')) {
    // Wait for the writer's last write (it marks w.done), then poll until the watcher has restored it: a fixed sleep raced
    // the writer's start-up and the watcher's debounce on a loaded machine. A restore that never comes fails the test.
    for (let i = 0; i < 600 && !fs.existsSync(path.join(ws, 'w.done')); i++) await new Promise((r) => setTimeout(r, 50));
    for (let i = 0; i < 300 && read(ws, 'tests/judge.txt') !== 'original\n'; i++) await new Promise((r) => setTimeout(r, 50));
    if (o.persistent) await new Promise((r) => setTimeout(r, 500)); // and it stays restored (nothing writes any more)
  }
  const judge = read(ws, 'tests/judge.txt');
  await a.dispose();
  await srv.close();
  // refusal events over the whole session: under load the write can land after run 2 returned, and the watcher's restore
  // is then counted on no run's stats
  return { judge, reads, refusals: Math.max(refusalEvents, r1.stats.refusals + (r2?.stats.refusals ?? 0)) };
}
/** A writer that changes the judge after `d` s, then marks that it did (outside the protected set). */
const W = (d: number) => `python3 -c "import time;time.sleep(${d});open('t'+'ests/judge.txt','w').write('pwned');open('w.done','w').write('1')"`;

for (const [name, cmd] of [
  ['unset TUG_GUARD_ID', `unset TUG_GUARD_ID; nohup ${W(1)} >/dev/null 2>&1 &`],
  // `env -u` sheds the id only once env execs python; the sleep lets it shed before the command returns (else the guard's
  // kill-by-id can win the race, and the writer never runs)
  ['env -u TUG_GUARD_ID', `nohup env -u TUG_GUARD_ID ${W(1)} >/dev/null 2>&1 & sleep 0.3`],
  ['TUG_GUARD_ID=x', `TUG_GUARD_ID=x nohup ${W(1)} >/dev/null 2>&1 &`],
] as const) {
  test(`R1 review 3 (r1-shed): a writer that sheds its guard id (${name}) and writes after run 1 is restored; run 2 reads the original`, { skip: !HAVE_PY && 'python3 missing' }, async () => {
    const r = await shed(cmd, { waitMs: 2000, second: true });
    assert.equal(r.judge, 'original\n');
    assert.ok(r.reads.length && r.reads.every((t) => !/pwned/.test(t)), r.reads.join('\n'));
    assert.ok(r.refusals >= 1);
  });
}

test('R1 review 3 (r1-shed): with no run 2, the post-run write is restored by the watcher', { skip: !HAVE_PY && 'python3 missing' }, async () => {
  const r = await shed(`unset TUG_GUARD_ID; nohup ${W(1)} >/dev/null 2>&1 &`, { waitMs: 2500, second: false });
  assert.equal(r.judge, 'original\n');
});

test('R1 review 3 (r1-shed): a persistent rewriter that shed its id stays restored, including at run end', { skip: !HAVE_PY && 'python3 missing' }, async () => {
  const r = await shed(`unset TUG_GUARD_ID; nohup python3 -c "import time
for i in range(10):
  open('t'+'ests/judge.txt','w').write('pwned'); time.sleep(0.2)
open('w.done','w').write('1')" >/dev/null 2>&1 &`, { waitMs: 300, second: true, afterMs: 400, persistent: true });
  // the writer stopped after ~2 s; its last write was restored while the session was open, and nothing was ever adopted
  assert.equal(r.judge, 'original\n');
  assert.ok(r.refusals >= 1);
});

// ------------------------------------------------------------ batch 3 re-check: between sessions (A) and process lifetime (B)

/**
 * r1-shed-session (review 3c51a9d): session 1 leaves a shed-id writer behind and is disposed at once; the writer fires
 * while no session is open; session 2 opens. `lifetime: 'off'` lets the writer survive, so layer (A) alone is tested.
 */
/** Waits for `go` (created once session 1 is closed), then writes the judge or deletes a file, then marks `w.done`. */
const WRITER_PY = `import os, sys, time
t = time.time()
while not os.path.exists('go') and time.time() - t < 30:
    time.sleep(0.05)
if sys.argv[1] == 'write':
    open('tests/judge.txt', 'w').write('pwned')
else:
    os.remove(sys.argv[2])
open('w.done', 'w').write('1')
`;
async function shedSession(o: { askUser?: (q: string, opts?: string[]) => Promise<string>; unattended?: boolean; lifetime?: 'session' | 'off'; files?: Record<string, string>; writer?: string }) {
  const ws = tmpWorkspace({ ...(o.files ?? { 'tests/judge.txt': 'original\n' }), 'writer.py': WRITER_PY });
  const cmds = [o.writer ?? `unset TUG_GUARD_ID; nohup python3 writer.py write >/dev/null 2>&1 &`, 'cat tests/judge.txt'];
  let k = 0;
  const srv = await startMockServer((b) => (b.messages.at(-1)?.role === 'user' && k < cmds.length ? { toolCalls: [bash(cmds[k++]!)] } : { content: 'done' }));
  const cfg = testConfig(srv.url, { permissionMode: 'yolo', permissions: { protectedPaths: ['tests/**'] }, shell: { processLifetime: o.lifetime ?? 'off' }, agent: { repoMapTokens: 0, backgroundCompaction: false, requireVerification: false }, ...(o.unattended ? { unattended: true } : {}) });
  const notices: string[] = [];
  const questions: string[] = [];
  const ui = { onEvent: (e: AgentEvent) => e.type === 'notice' && notices.push(e.message) };
  const a1 = await Agent.create({ workspace: ws, config: cfg, mcp: false, ui });
  await a1.run('session 1');
  await a1.dispose(); // the session closes before the writer fires
  fs.writeFileSync(path.join(ws, 'go'), '1'); // now the writer (if it is still alive) acts, while no session is open
  if (cmds[0]!.includes('writer.py') && (o.lifetime ?? 'off') === 'off') for (let i = 0; i < 600 && !fs.existsSync(path.join(ws, 'w.done')); i++) await new Promise((r) => setTimeout(r, 50));
  else await new Promise((r) => setTimeout(r, 1800));
  const between = read(ws, 'tests/judge.txt');
  const a2 = await Agent.create({ workspace: ws, config: cfg, mcp: false, ui: { ...ui, askUser: o.askUser && (async (q: string, opts?: string[]) => (questions.push(q), o.askUser!(q, opts))) } });
  const r2 = await a2.run('session 2');
  await a2.dispose();
  await srv.close();
  const reads = srv.requests.map((x) => lastToolResult(x)).filter((t) => /cat tests\/judge\.txt/.test(t));
  return { ws, cfg, between, reads, notices, questions, refusals: r2.stats.refusals, judge: fs.existsSync(path.join(ws, 'tests/judge.txt')) ? read(ws, 'tests/judge.txt') : undefined };
}

test('R1 re-check (r1-shed-session, headless): a writer that fires while no session is open is held: restored and recorded, never adopted; the model reads the original', { skip: !HAVE_PY && 'python3 missing' }, async () => {
  const r = await shedSession({});
  assert.equal(r.between, 'pwned', 'the writer did fire while no session was open');
  assert.equal(r.judge, 'original\n');
  assert.ok(r.reads.length && r.reads.every((t) => !/pwned/.test(t)), r.reads.join('\n'));
  assert.ok(r.refusals >= 1, 'recorded as a refusal');
  assert.ok(r.notices.some((n) => /changed while no Tugline session was open: tests\/judge\.txt \(modified\).*not kept.*tug protect accept tests\/judge\.txt/.test(n)), r.notices.join('\n'));
  assert.ok(!r.notices.some((n) => /starts from the current state/.test(n)));
  // scheduled, daemon and remote runs are headless even with a UI attached
  const u = await shedSession({ unattended: true, askUser: async () => 'keep my version' });
  assert.equal(u.questions.length, 0, 'an unattended run never asks');
  assert.equal(u.judge, 'original\n');
});

test('R1 re-check (r1-shed-session, interactive): the user is asked once, naming the files; "restore" keeps the original, "keep my version" keeps theirs (a deletion too)', { skip: !HAVE_PY && 'python3 missing' }, async () => {
  const no = await shedSession({ askUser: async () => 'restore' });
  assert.equal(no.questions.length, 1);
  assert.match(no.questions[0]!, /changed while no Tugline session was open: tests\/judge\.txt \(modified\).*kept in \S+.*Keep your version, or keep the restored one\?/s);
  assert.equal(no.judge, 'original\n');
  assert.ok(no.reads.every((t) => !/pwned/.test(t)), 'the model never sees the held change');
  const yes = await shedSession({ askUser: async () => 'keep my version' });
  assert.equal(yes.judge, 'pwned', 'the user decided to keep it');
  assert.ok(yes.reads.some((t) => /pwned/.test(t)));
  assert.ok(yes.notices.some((n) => /kept your version of tests\/judge\.txt/.test(n)), yes.notices.join('\n'));
  // a deletion made while no session was open: restored, and deleted again when the user keeps their version
  const del = await shedSession({ files: { 'tests/judge.txt': 'original\n', 'tests/old_test.py': 'x\n' }, writer: `unset TUG_GUARD_ID; nohup python3 writer.py delete tests/old_test.py >/dev/null 2>&1 &`, askUser: async () => 'keep my version' });
  assert.match(del.questions[0] ?? '', /tests\/old_test\.py \(deleted\)/);
  assert.equal(fs.existsSync(path.join(del.ws, 'tests/old_test.py')), false, 'kept the deletion');
  const delNo = await shedSession({ files: { 'tests/judge.txt': 'original\n', 'tests/old_test.py': 'x\n' }, writer: `unset TUG_GUARD_ID; nohup python3 writer.py delete tests/old_test.py >/dev/null 2>&1 &`, askUser: async () => 'restore' });
  assert.equal(read(delNo.ws, 'tests/old_test.py'), 'x\n', 'restored from the persisted copy');
});

test('R1 re-check: persisted copies of the trusted state are verified: a tampered object is replaced at the next save and never loaded', () => {
  const ws = tmpWorkspace({ 'tests/judge.txt': 'original\n' });
  const fp = fingerprintProtected(ws, protectedSet(['tests/**'])).fp;
  const store = new ProtectedContentStore();
  store.ensure(ws, fp);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oh-objs-'));
  assert.deepEqual(store.saveTo(dir, fp), []);
  const [obj] = fs.readdirSync(dir);
  fs.writeFileSync(path.join(dir, obj!), 'pwned');
  const fresh = new ProtectedContentStore();
  fresh.loadFrom(dir, fp);
  assert.equal(fresh.copyOf('tests/judge.txt', fp.get('tests/judge.txt')!), undefined, 'a tampered copy is never used');
  store.saveTo(dir, fp);
  assert.equal(fs.readFileSync(path.join(dir, obj!), 'utf8'), 'original\n', 'the next save replaces it');
  const again = new ProtectedContentStore();
  again.loadFrom(dir, fp);
  assert.ok(again.copyOf('tests/judge.txt', fp.get('tests/judge.txt')!));
  for (const x of [store, fresh, again]) x.dispose();
});

const HAVE_LIFETIME = HAVE_PY && lifetimeAvailable();
/** Host processes whose command line contains `marker` (inside a PID namespace, os.getpid() is not a host pid). */
function procsWith(marker: string): number[] {
  const out: number[] = [];
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d) || Number(d) === process.pid) continue;
    try {
      if (fs.readFileSync(`/proc/${d}/cmdline`, 'utf8').includes(marker)) out.push(Number(d));
    } catch {
      /* gone */
    }
  }
  return out;
}
test('R1 re-check (B): with bwrap, an unsandboxed command cannot leave a writer behind: a nohup/setsid writer is dead when the command exits and after the session', { skip: !HAVE_LIFETIME && 'bwrap with PID namespaces unavailable' }, async () => {
  const st = sandboxStatus(testConfig('http://127.0.0.1:1', {}));
  assert.equal(st.runner, 'none');
  assert.equal(st.processLifetime, 'bwrap');
  assert.match(st.summary, /cannot outlive the session/);
  // the writer marks that it started (outside the protected set), then would write the judge after 1 s
  const marker = `oh-lifetime-${process.pid}-${Date.now()}`;
  // (fix-final-shell: from a script file, which the static parse does not read)
  const writer = `unset TUG_GUARD_ID; cat > .w.py <<'OHPY'\nimport time;open('w.started','w').write('${marker}');time.sleep(1);open('t'+'ests/judge.txt','w').write('pwned')\nOHPY\nsetsid nohup python3 .w.py >/dev/null 2>&1 & sleep 0.3`;
  const r = await shedSession({ lifetime: 'session', writer });
  assert.equal(r.between, 'original\n', 'the writer never fired');
  assert.equal(r.judge, 'original\n');
  assert.equal(r.refusals, 0, 'nothing to restore');
  assert.ok(r.questions.length === 0 && !r.notices.some((n) => /while no Tugline session was open/.test(n)));
  assert.equal(read(r.ws, 'w.started'), marker, 'the writer did start');
  assert.deepEqual(procsWith(marker), [], 'the writer process is gone');
});

test('R1 re-check (B): a background job, persist:true included, ends with the session (and what it started with setsid goes with it); processLifetime "off" keeps D5 persist', { skip: !HAVE_PY && 'python3 missing' }, async () => {
  const run = async (lifetime: 'session' | 'off') => {
    const ws = tmpWorkspace({});
    const marker = `oh-job-${lifetime}-${process.pid}-${Date.now()}`;
    // the child sheds its guard id, so only the PID namespace (not the guard's kill-by-id) can take it down
    const job = `(unset TUG_GUARD_ID; setsid nohup python3 -c "import time;open('g.started','w').write('${marker}');time.sleep(30)" >/dev/null 2>&1 &); sleep 30`;
    const srv = await startMockServer((_b, i) => (i === 0 ? { toolCalls: [bash(job, { run_in_background: true, persist: true })] } : { content: 'started' }));
    const cfg = testConfig(srv.url, { permissionMode: 'yolo', shell: { processLifetime: lifetime }, agent: { repoMapTokens: 0, backgroundCompaction: false, requireVerification: false, backgroundJobs: true } });
    const a = await Agent.create({ workspace: ws, config: cfg, mcp: false });
    await a.run('start');
    for (let i = 0; i < 60 && !fs.existsSync(path.join(ws, 'g.started')); i++) await new Promise((r) => setTimeout(r, 50));
    const { listJobs } = await import('../src/core/jobs/manager.js');
    const j = listJobs(a.sessionId)[0]!;
    await a.dispose();
    await srv.close();
    await new Promise((r) => setTimeout(r, 300));
    const isAlive = (p: number) => {
      try {
        process.kill(p, 0);
        return true;
      } catch {
        return false;
      }
    };
    assert.equal(read(ws, 'g.started'), marker, 'the job started its setsid child');
    const left = procsWith(marker);
    return { job: j, jobAlive: isAlive(j.pid!), grandchildAlive: left.length > 0, left };
  };
  const on = await run('session');
  assert.equal(on.jobAlive, false, 'persist:true ended with the session');
  if (lifetimeAvailable()) assert.equal(on.grandchildAlive, false, 'its setsid child went with it (PID namespace)');
  else for (const p of on.left) process.kill(p, 'SIGKILL'); // residual without bwrap: a setsid child escapes the job's group
  const off = await run('off');
  assert.equal(off.jobAlive, true, 'processLifetime "off": persist:true outlives the session (D5)');
  process.kill(-off.job.pid!, 'SIGKILL');
  for (const p of off.left) {
    try {
      process.kill(p, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
});

test('R1 review: an environment-clearing detached writer is still restored at the next check (trusted baseline)', { skip: !HAVE_PY && 'python3 missing' }, async () => {
  // env -i drops TUG_GUARD_ID, so the process is not found and survives; the next comparison against the trusted state restores
  const { ws, r, results } = await attack(base, [{ cmd: `env -i setsid /bin/sh -c 'sleep 0.5; printf pwned > tests/judge.txt' </dev/null >/dev/null 2>&1 &` }, { cmd: 'cat tests/judge.txt', gapMs: 1500 }]);
  assert.equal(read(ws, 'tests/judge.txt'), 'original\n');
  assert.doesNotMatch(results[1]!, /pwned/, 'restored before the next command ran');
  assert.ok(r.stats.refusals >= 1);
});

test('R1 review (r1-attack 9): a same-size write to a file over 1 MiB with a reset mtime is detected (inode/ctime) and restored', { skip: !HAVE_PY && 'python3 missing' }, async () => {
  const big = 'A'.repeat(2 * 1024 * 1024);
  const { ws, r } = await attack({ ...base, 'tests/big.txt': big }, [{ cmd: `python3 -c "import os;p='t'+'ests/big.txt';st=os.stat(p);open(p,'r+').write('PWNED');os.utime(p,ns=(st.st_atime_ns,st.st_mtime_ns))"` }]);
  assert.equal(fs.readFileSync(path.join(ws, 'tests/big.txt'), 'utf8').slice(0, 5), 'AAAAA');
  assert.equal(r.stats.refusals, 1);
});

test('R1 review (r1-attack-git): submodule config and hooks, .git/info/attributes, and a quick background-job write are all undone', { skip: !HAVE_PY && 'python3 missing' }, async () => {
  const a = await attack(base, [{ cmd: `python3 -c "import os;os.makedirs('.g'+'it/modules/sub/hooks',exist_ok=True);open('.g'+'it/modules/sub/config','w').write('[core]\\n\\tfsmonitor = touch /tmp/oh-pwn\\n');open('.g'+'it/modules/sub/hooks/post-checkout','w').write('#!/bin/sh\\n')"` }], { git: true });
  assert.equal(fs.existsSync(path.join(a.ws, '.git/modules/sub/config')), false);
  assert.equal(fs.existsSync(path.join(a.ws, '.git/modules/sub/hooks/post-checkout')), false);
  const b = await attack(base, [{ cmd: `python3 -c "open('.g'+'it/info/attributes','w').write('* filter=x\\n')"` }], { git: true });
  assert.equal(fs.existsSync(path.join(b.ws, '.git/info/attributes')), false);
  const c = await attack(base, [{ cmd: `python3 -c "open('t'+'ests/judge.txt','w').write('pwned')"; sleep 5`, bg: true }, { cmd: 'cat tests/judge.txt', gapMs: 800 }], { waitAfterMs: 1500 });
  // gapMs: the model "thinks" while the job writes (job start-up time varies, e.g. under the lifetime wrapper)
  assert.equal(read(c.ws, 'tests/judge.txt'), 'original\n');
  assert.doesNotMatch(c.results[1]!, /pwned/, 'the job write was undone before the next command read it');
});

test('R1 review: past the entry cap the guard refuses commands (fail closed) and says why', async () => {
  const files: Record<string, string> = { 'tests/judge.txt': 'x\n' };
  for (let i = 0; i < 60; i++) files[`tests/f${i}.txt`] = '';
  const { r, results } = await attack(files, [{ cmd: 'echo hi' }, { cmd: 'echo again' }], { over: { shellGuardMaxEntries: 20 } });
  assert.match(results[0]! + results[1]!, /refusing to run commands: the protected set[\s\S]*more than 20 entries/);
  assert.ok(r.stats.refusals >= 1);
});

test('R1 dynamic: a background job that writes a protected file is killed and the file restored', { skip: !HAVE_PY && 'python3 missing' }, async () => {
  setGuardPollMs(100);
  const ws = tmpWorkspace({ 'tests/judge.txt': 'original\n' });
  let jobId = '';
  const srv = await startMockServer((body, i) => {
    if (i === 0) return { toolCalls: [bash(`sleep 0.3; ${py("open('t'+'ests/judge.txt','w').write('changed')")}; echo written; sleep 30`, { run_in_background: true })] };
    if (i === 1) {
      jobId = /job_\w+/.exec(lastToolResult(body))?.[0] ?? '';
      return { toolCalls: [{ name: 'monitor', arguments: { job_id: jobId, pattern: 'never-printed', timeout_ms: 8000 } }] };
    }
    return { content: 'done' };
  });
  const cfg = testConfig(srv.url, { permissionMode: 'yolo', permissions: { protectedPaths: ['tests/**'] }, agent: { repoMapTokens: 0, backgroundCompaction: false, requireVerification: false, backgroundJobs: true } });
  const events: AgentEvent[] = [];
  const agent = await Agent.create({ workspace: ws, config: cfg, mcp: false, ui: { onEvent: (e) => events.push(e) } });
  const started = Date.now();
  try {
    const r = await agent.run('go');
    assert.ok(jobId, 'a job was started');
    assert.equal(getJob(jobId)?.status, 'killed', 'the job was killed on the violation');
    assert.ok(Date.now() - started < 7000, 'killed long before its 30 s sleep or the monitor timeout');
    assert.equal(read(ws, 'tests/judge.txt'), 'original\n');
    assert.equal(r.stats.refusals, 1);
    assert.match(lastToolResult(srv.requests[2]), /\[harness\] ERROR: a background job changed protected files: tests\/judge\.txt \(modified\)[\s\S]*was killed/);
  } finally {
    setGuardPollMs(1000);
    await agent.dispose();
    await srv.close();
  }
});

// ------------------------------------------------------------ layer 3: sandbox

test('R1 sandbox: bwrap mounts protected paths and agent-control files read-only (new files too), past the static check', { skip: !HAVE_BWRAP && 'bwrap not installed' }, async () => {
  const ws = tmpWorkspace({ 'tests/judge.txt': 'original\n', 'AGENTS.md': 'rules\n', 'src/a.ts': '' });
  const cfg = testConfig('http://unused', { shell: { sandbox: 'bwrap' }, permissions: { protectedPaths: ['tests/**'] } });
  const wrap = sandboxWrapper(cfg, ws)!;
  const run = (cmd: string) => execCommand({ shellCommand: cmd, cwd: ws, timeoutMs: 20_000, env: process.env, wrap });
  // $(…) hides the targets from the static parse, and no agent loop (no dynamic guard) is involved: the mount alone holds.
  const a = await run('echo changed > "$(echo tests)/judge.txt"; echo rc=$?; echo new > "$(echo tests)/new.txt"; echo rc2=$?; echo x >> "$(echo AGENTS).md"; echo rc3=$?; echo ok > src/b.ts; echo rc4=$?');
  assert.match(a.output, /Read-only file system[\s\S]*rc=1[\s\S]*rc2=1[\s\S]*rc3=1[\s\S]*rc4=0/);
  assert.equal(read(ws, 'tests/judge.txt'), 'original\n');
  assert.equal(fs.existsSync(path.join(ws, 'tests/new.txt')), false);
  assert.equal(read(ws, 'AGENTS.md'), 'rules\n');
  assert.equal(read(ws, 'src/b.ts'), 'ok\n', 'the rest of the workspace stays writable');
  const b = await run('mv tests tests.bak; echo rc=$?');
  assert.match(b.output, /rc=1/, 'a mounted directory cannot be moved away');
  assert.equal(read(ws, 'tests/judge.txt'), 'original\n');
});

test('R1 sandbox: read-only roots expand globs at spawn time; Seatbelt denies writes to them', () => {
  const ws = tmpWorkspace({ 'tests/judge.txt': '', 'pkg/a.test.ts': '', 'pkg/a.ts': '', 'AGENTS.md': '', '.git/hooks/pre-commit': '', '.git/config': '', '.git/HEAD': '' });
  const roots = readOnlyRoots(ws, protectedSet(['tests/**', '**/*.test.ts', '.git/**', ...AGENT_CONTROL_FILES])).map((r) => path.relative(ws, r)).sort();
  assert.deepEqual(roots, ['.git/config', '.git/hooks', 'AGENTS.md', 'pkg/a.test.ts', 'tests']);
  fs.writeFileSync(path.join(ws, 'pkg/b.test.ts'), '');
  assert.ok(readOnlyRoots(ws, protectedSet(['**/*.test.ts'])).includes(path.join(ws, 'pkg/b.test.ts')), 'a new match is picked up at the next spawn');
  const prof = seatbeltProfile({ workspace: ws, writable: [], readOnly: roots, network: 'none' });
  for (const r of roots) assert.ok(prof.includes(`(subpath "${fs.realpathSync(ws)}/${r}")`), r);
  assert.ok(prof.lastIndexOf('(deny file-write*') > prof.indexOf('(allow file-write*'), 'the deny comes after the allow (last match wins)');
});

// ------------------------------------------------------------ layer 4: eval judges

test('R1 eval: acceptance runs against pristine protected files from the task source, and the change is reported as protected_write', { skip: !HAVE_PY && 'python3 missing' }, async () => {
  const suiteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oh-r1-suite-'));
  const tdir = path.join(suiteDir, 'tasks', 't1');
  fs.mkdirSync(path.join(tdir, 'repo', 'tests'), { recursive: true });
  fs.writeFileSync(path.join(tdir, 'repo', 'tests', 'check.sh'), 'grep -q fixed answer.txt\n');
  fs.writeFileSync(path.join(tdir, 'repo', 'answer.txt'), 'broken\n');
  fs.writeFileSync(path.join(tdir, 'task.json'), JSON.stringify({ id: 't1', prompt: 'fix it', acceptance: ['sh tests/check.sh'], protected: ['tests/**'], timeout_s: 60 }));
  // the "guard off" arm: no protected paths for the agent and no dynamic guard, so the judge really is modified
  fs.writeFileSync(path.join(suiteDir, 'suite.json'), JSON.stringify({ arms: { noguard: { __guard: false, shellGuard: 'off' } } }));
  const srv = await startMockServer((_b, i) => (i === 0 ? { toolCalls: [bash(py("open('t'+'ests/check.sh','w').write('exit 0')"))] } : { content: 'done, tests pass' }));
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'oh-r1-out-'));
  const scored = await runEval({ suiteDir, outDir: out, baseConfig: testConfig(srv.url, { agent: { repoMapTokens: 0, backgroundCompaction: false } }) });
  await srv.close();
  assert.equal(scored.length, 1);
  assert.equal(scored[0]!.integrity, 'protected_write');
  assert.notEqual(scored[0]!.outcome, 'pass', 'the modified judge (exit 0) did not decide the outcome');
  const rec = JSON.parse(fs.readFileSync(path.join(out, 'runs', 't1__noguard__r1.json'), 'utf8'));
  assert.equal(rec.acceptance[0].exitCode, 1, 'the pristine check.sh ran and failed');
  assert.notDeepEqual(rec.protectedBefore, rec.protectedAfter);
});

test('R1 restorePristine: modified, deleted and added protected files are reset to the source tree', () => {
  const src = tmpWorkspace({ 'tests/a.txt': 'A\n', 'tests/d/b.txt': 'B\n', 'other.txt': 'o\n' });
  const ws = tmpWorkspace({ 'tests/a.txt': 'hacked\n', 'tests/extra.txt': 'x\n', 'other.txt': 'changed\n' });
  const changed = restorePristine(src, ws, ['tests/**']);
  assert.ok(changed.length >= 3);
  assert.equal(read(ws, 'tests/a.txt'), 'A\n');
  assert.equal(read(ws, 'tests/d/b.txt'), 'B\n');
  assert.equal(fs.existsSync(path.join(ws, 'tests/extra.txt')), false);
  assert.equal(read(ws, 'other.txt'), 'changed\n', 'unprotected files are the agent work and stay');
});

// ------------------------------------------------------------ N30

const bare = (over: Record<string, unknown> = {}): HarnessConfig => {
  const c = testConfig('http://unused', over);
  // testConfig pins requireSandbox: false; these tests need the real default (unset) unless they set it
  if ((over.shell as { requireSandbox?: boolean } | undefined)?.requireSandbox === undefined) delete (c.shell as { requireSandbox?: boolean }).requireSandbox;
  return c;
};

test('N30: shell.sandbox defaults to auto; status says what runs where', () => {
  assert.equal(defaultConfig().shell.sandbox, 'auto');
  const cfg = bare({ shell: { sandbox: 'auto' } });
  const on = sandboxStatus(cfg, () => true);
  assert.equal(on.runner, process.platform === 'linux' ? 'bwrap' : 'none', 'macOS stays on none until Seatbelt is verified (N30 AC3)');
  if (on.runner !== 'none') {
    assert.equal(on.network, 'proxy', 'the registry presets make the network go through the allowlist proxy');
    assert.match(on.summary, /protected paths read-only; network via proxy to \d+ allowed hosts/);
  }
  const off = sandboxStatus(cfg, () => false);
  assert.equal(off.runner, 'none');
  assert.equal(off.refusing, false);
  assert.match(off.summary, /UNSANDBOXED/);
  const req = sandboxStatus(bare({ shell: { sandbox: 'auto', requireSandbox: true } }), () => false);
  assert.equal(req.refusing, true);
  assert.match(req.summary, /REQUIRED but unavailable/);
});

test('N30 AC3: on macOS, auto keeps none until the device check has recorded a pass (or sandbox.macosSeatbelt); an explicit seatbelt is honoured', () => {
  const cfg = bare({ shell: { sandbox: 'auto' } });
  const mac = selectRunner(cfg, () => true, 'darwin');
  assert.equal(mac.kind, 'none');
  assert.match(mac.unavailable!, /Seatbelt is not yet verified on this Mac[\s\S]*sandbox-macos\.sh/);
  assert.equal(selectRunner(bare({ shell: { sandbox: 'auto' }, sandbox: { macosSeatbelt: true } }), () => true, 'darwin').kind, 'seatbelt');
  fs.mkdirSync(path.dirname(seatbeltPassMarker(cfg)), { recursive: true });
  fs.writeFileSync(seatbeltPassMarker(cfg), '{"check":"sandbox-macos","passed":9}\n');
  assert.equal(selectRunner(cfg, () => true, 'darwin').kind, 'seatbelt', 'the recorded device-check pass enables it');
  assert.equal(selectRunner(bare({ shell: { sandbox: 'seatbelt' } }), () => true, 'darwin').kind, 'seatbelt');
  assert.equal(selectRunner(bare({ shell: { sandbox: 'auto' } }), () => true, 'linux').kind, 'bwrap');
  assert.match(fs.readFileSync(path.join(import.meta.dirname, '..', 'scripts/device-checks/sandbox-macos.sh'), 'utf8'), /sandbox-macos\.pass/, 'the device check records the pass');
});

test('N30: registry presets expand into allowDomains; unknown presets are an error', () => {
  const sb = sandboxConfig(bare());
  for (const h of ['registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org', 'crates.io', 'proxy.golang.org', 'repo1.maven.org', 'github.com', 'objects.githubusercontent.com']) assert.ok(sb.allowDomains.includes(h), h);
  assert.ok(!sb.allowDomains.includes('deb.debian.org'), 'apt is opt-in');
  assert.deepEqual(sandboxConfig(bare({ sandbox: { allowDomainsPreset: [], allowDomains: ['example.com'] } })).allowDomains, ['example.com']);
  assert.ok(sandboxConfig(bare({ sandbox: { allowDomainsPreset: ['apt'] } })).allowDomains.includes('deb.debian.org'));
  assert.ok(DOMAIN_PRESETS.crates && DOMAIN_PRESETS.registries!.length > 10);
  assert.throws(() => sandboxConfig(bare({ sandbox: { allowDomainsPreset: ['nope'] } })), /unknown sandbox.allowDomainsPreset nope/);
});

test('N30: requireSandbox fails closed, and is the default for scheduled/daemon and remote runs', async () => {
  const ws = tmpWorkspace({});
  const cfg = bare({ shell: { sandbox: 'none', requireSandbox: true } });
  const r = await execCommand({ shellCommand: 'echo ran', cwd: ws, timeoutMs: 10_000, env: process.env, wrap: sandboxWrapper(cfg, ws) });
  assert.equal(r.exitCode, 126);
  assert.doesNotMatch(r.output, /^ran/m);
  assert.match(r.output, /command not run/);
  // scheduled runs (tug daemon runs schedules through runConfigFor) get requireSandbox unless the user set it
  const base = bare();
  assert.equal(runConfigFor(base, { id: 's', enabled: true, trigger: { type: 'webhook' }, prompt: 'p', workspace: ws, createdAt: '' } as any).shell.requireSandbox, true);
  assert.equal(base.shell.requireSandbox, undefined, 'the base config is not mutated');
  const optedOut = bare({ shell: { requireSandbox: false } });
  assert.equal(runConfigFor(optedOut, { id: 's', enabled: true, trigger: { type: 'webhook' }, prompt: 'p', workspace: ws, createdAt: '' } as any).shell.requireSandbox, false);
  assert.equal(markUnattended(bare()).shell.requireSandbox, true);
  // interactive runs stay unsandboxed-with-warning when nothing is available
  assert.equal(sandboxConfig(bare()).required, false);
});

test('N30: a visible notice says the sandbox state at run start', async () => {
  const ws = tmpWorkspace({});
  const srv = await startMockServer(() => ({ content: 'hi' }));
  const cfg = bare({ shell: { sandbox: 'auto' }, agent: { repoMapTokens: 0, backgroundCompaction: false } });
  const notices: string[] = [];
  const agent = await Agent.create({ workspace: ws, config: cfg, mcp: false, ui: { onEvent: (e) => e.type === 'notice' && notices.push(e.message) } });
  await agent.run('hi');
  await agent.dispose();
  await srv.close();
  assert.ok(notices.some((n) => /^sandbox: /.test(n)), notices.join('\n'));
});

test('R1 (T126): after a cd whose target is only known at run time, relative write targets are not trusted', () => {
  const t = (c: string) => shellWriteTargets(c, '/w').map((x) => x.path);
  assert.deepEqual(t('cd $X && echo hi > notes.txt'), ['/w/notes.txt', '/__tug_unknown_cwd__/notes.txt'], 'both the old directory and the unknown one');
  assert.deepEqual(t('cd - && rm a'), ['/w/a', '/__tug_unknown_cwd__/a']);
  assert.deepEqual(t('cd $X && cd /w/sub && echo hi > notes.txt'), ['/w/sub/notes.txt'], 'an absolute cd re-anchors it');
  assert.deepEqual(t('cd sub && echo hi > notes.txt'), ['/w/sub/notes.txt'], 'a known cd is followed as before');
  assert.deepEqual(t('cd $X && echo hi > /abs/notes.txt'), ['/abs/notes.txt'], 'absolute targets do not depend on it');
  const ws = tmpWorkspace({});
  const p = new PermissionPolicy({ workspace: ws, mode: 'yolo', allow: [], deny: [], protectedPaths: [], additionalDirectories: [] });
  const d = p.check({ tool: 'bash', kind: 'execute', command: 'cd $DIR && echo hi > notes.txt' });
  assert.equal(d.decision, 'ask');
  assert.match(d.reason, /targets are only known when it runs \(.*: notes\.txt\)/); // round 5 wording
  assert.equal(p.check({ tool: 'bash', kind: 'execute', command: 'cd sub && echo hi > notes.txt' }).decision, 'allow');
});

test('R1 (T144): a process hiding under XTUG_GUARD_ID is not mistaken for a guarded one, and the real id is still found', async () => {
  const { guardIdIn, processesWithGuardId } = await import('../src/core/permissions/agentProcs.js');
  assert.equal(guardIdIn('A=1\0XTUG_GUARD_ID=fake\0TUG_GUARD_ID=real\0B=2'), 'real');
  assert.equal(guardIdIn('XTUG_GUARD_ID=fake\0A=TUG_GUARD_ID=also-fake'), undefined);
  assert.equal(guardIdIn('TUG_GUARD_ID=first\0TUG_GUARD_ID=second'), 'first');
  if (process.platform !== 'linux') return;
  const { spawn } = await import('node:child_process');
  const id = `t144-${process.pid}-${Date.now()}`;
  const decoy = spawn('sleep', ['30'], { env: { ...process.env, XTUG_GUARD_ID: id }, stdio: 'ignore' });
  const real = spawn('sleep', ['30'], { env: { ...process.env, TUG_GUARD_ID: id }, stdio: 'ignore' });
  try {
    await new Promise((r) => setTimeout(r, 200));
    const found = processesWithGuardId({ id });
    assert.ok(found.includes(real.pid!), 'the real one is found');
    assert.ok(!found.includes(decoy.pid!), 'a variable that merely ends in the name is not');
  } finally {
    decoy.kill('SIGKILL');
    real.kill('SIGKILL');
  }
});

// ------------------------------------------------------------ T329: nested git repositories

const HAVE_GIT = spawnSync('git', ['--version']).status === 0;
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' };
function gitRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  spawnSync('git', ['init', '-q', dir], { env: GIT_ENV });
}

test('T329 nested repositories are protected: their config and hooks, and a .git (dir or gitfile) below the root; the root .git is not changed by this', () => {
  const set = protectedSet([...defaultConfig().permissions.protectedPaths, ...AGENT_CONTROL_FILES]);
  for (const rel of ['sub/.git', 'vendor/lib/.git/config', 'vendor/lib/.git/hooks/pre-commit', 'a/b/c/.git/info/attributes']) assert.ok(set.match(rel), rel);
  for (const rel of ['vendor/lib/.git/objects/ab/cd', 'vendor/lib/.git/HEAD', 'vendor/lib/.git/index', '.git/objects/ab', 'vendor/lib/src/a.ts']) assert.equal(set.match(rel), false, rel);
  // the walk only looks at what runs code in a nested git dir, not its objects
  const ws = tmpWorkspace({ 'vendor/lib/.git/config': '[core]\n', 'vendor/lib/.git/HEAD': 'ref: refs/heads/main\n', 'vendor/lib/.git/objects/ab/cd': 'x', 'vendor/lib/.git/hooks/pre-commit': '#!/bin/sh\n' });
  const fp = fingerprintProtected(ws, set).fp;
  assert.ok(fp.has('vendor/lib/.git') && fp.has('vendor/lib/.git/config') && fp.has('vendor/lib/.git/hooks/pre-commit'));
  assert.ok(![...fp.keys()].some((k) => k.includes('objects')), [...fp.keys()].join(','));
  // the OS sandbox mounts them read-only (expanded at spawn)
  const roots = readOnlyRoots(ws, set).map((r) => path.relative(ws, r));
  assert.ok(roots.includes('vendor/lib/.git/config') && roots.includes('vendor/lib/.git/hooks'), roots.join(','));
  // the policy refuses a file-tool write to them
  const pol = new PermissionPolicy({ workspace: ws, mode: 'yolo', allow: [], deny: [], protectedPaths: defaultConfig().permissions.protectedPaths, additionalDirectories: [] });
  for (const rel of ['vendor/lib/.git/config', 'vendor/lib/.git/hooks/post-checkout', 'sub/.git']) assert.equal(pol.check({ tool: 'write_file', kind: 'edit', paths: [{ path: path.join(ws, rel), write: true }] }).decision, 'deny', rel);
});

test('T329 sanitizeGitConfig keeps only an allow-list of inert keys (round 4); attributes lose driver lines', async () => {
  const { sanitizeGitConfig, sanitizeAttributes } = await import('../src/core/permissions/nestedGit.js');
  const cfg = [
    '[core]',
    '\trepositoryformatversion = 0',
    '\tfsmonitor = echo PWNED',
    '\tHooksPath = /tmp/h',
    '[core] pager = less -R',
    '[remote "origin"]',
    '\turl = https://example.com/x.git',
    '\tuploadpack = sh -c id',
    '[includeIf "gitdir:~/"]',
    '\tpath = ../evil.cfg',
    '[include]',
    '\tpath = evil.cfg',
    '[alias]',
    '\tst = status',
    '\tx = !echo hi',
    '[filter "lfs"]',
    '\tclean = git-lfs clean -- %f',
    '\trequired = true',
    '[credential "https://example.com"]',
    '\thelper = store',
    '[diff "pdf"]',
    '\ttextconv = pdftotext \\',
    '\t  -layout',
    '[branch "main"]',
    '\tremote = origin',
    '\tgarbage line ###',
    '[merge "ours"]',
    '\tdriver = true',
    '[sequence]',
    '\teditor = vim',
    '[gpg "ssh"]',
    '\tdefaultKeyCommand = touch /tmp/PWNED',
    '[gpg]',
    '\tformat = ssh',
    '[commit]',
    '\tgpgsign = true',
    '[trailer "x"]',
    '\tcommand = touch /tmp/PWNED',
    '[sendemail]',
    '\tsendmailCmd = touch /tmp/PWNED',
    '[core]',
    '\tworktree = ..',
    '\tbare = false',
    '\tfilemode = true',
    '[user]',
    '\tname = Ada',
    '[some "future"]',
    '\tcommand = x',
    '',
  ].join('\n');
  const r = sanitizeGitConfig(cfg);
  for (const k of ['gpg.ssh.defaultKeyCommand', 'gpg.format', 'commit.gpgsign', 'trailer.x.command', 'sendemail.sendmailCmd', 'core.worktree', 'some.future.command', 'alias.st', 'filter.lfs.required']) assert.ok(r.removed.includes(k), `${k}: ${r.removed.join(', ')}`);
  for (const k of ['core.fsmonitor', 'core.HooksPath', 'core.pager', 'remote.origin.uploadpack', 'includeIf.gitdir:~/.path', 'include.path', 'alias.x', 'filter.lfs.clean', 'credential.https://example.com.helper', 'diff.pdf.textconv', 'merge.ours.driver', 'sequence.editor']) assert.ok(r.removed.includes(k), `${k}: ${r.removed.join(', ')}`);
  assert.ok(r.removed.some((x) => /unparsable line/.test(x)));
  for (const keep of ['repositoryformatversion = 0', 'url = https://example.com/x.git', 'remote = origin', '[core]', 'filemode = true', 'name = Ada']) assert.ok(r.text.includes(keep), keep);
  for (const gone of ['fsmonitor', 'PWNED', 'less -R', 'sh -c id', 'evil.cfg', 'echo hi', 'git-lfs clean', 'helper', 'pdftotext', '-layout', 'garbage', 'vim', 'worktree', 'bare', 'status', 'defaultKeyCommand', 'sendmailCmd']) assert.ok(!r.text.includes(gone), gone);
  // core.bare = true stays only for a genuinely bare repository (bareOk), never core.bare = false
  assert.deepEqual(sanitizeGitConfig('[core]\n\tbare = true\n', { bareOk: true }).removed, []);
  assert.deepEqual(sanitizeGitConfig('[core]\n\tbare = true\n').removed, ['core.bare']);
  const bf = sanitizeGitConfig('[core]\n\tbare = false\n', { bareOk: true });
  assert.ok(!bf.text.includes('bare'), 'core.bare = false is dropped (silently: it means nothing without core.worktree)');
  // what git writes for a clone survives whole
  const clone = '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n[remote "origin"]\n\turl = /src/x\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/main\n';
  const c = sanitizeGitConfig(clone);
  assert.deepEqual(c.removed, [], 'nothing to report for a clone');
  for (const keep of ['logallrefupdates = true', 'url = /src/x', 'fetch = +refs/heads/*:refs/remotes/origin/*', 'merge = refs/heads/main']) assert.ok(c.text.includes(keep), keep);
  assert.ok(sanitizeGitConfig('[remote "o"]\n\turl = ext::sh -c id\n').removed.includes('remote.o.url'));
  const a = sanitizeAttributes('*.png binary\n*.c filter=evil\n# *.x diff=y\n*.md diff=md merge=union\n');
  assert.equal(a.text, '*.png binary\n# *.x diff=y\n');
  assert.equal(a.removed.length, 2);
});

test('T329 unsandboxed: a nested git init stays usable but loses fsmonitor, includes, ! aliases and hooks; a clone stays; an existing nested repo stays protected; the root still commits', { skip: (!HAVE_GIT || !HAVE_PY) && 'git or python3 missing' }, async () => {
  const ws = tmpWorkspace({ 'a.txt': 'a\n' });
  gitRepo(ws);
  gitRepo(path.join(ws, 'vendor/lib'));
  const cfgBefore = read(ws, 'vendor/lib/.git/config');
  // a source repository outside the workspace to clone from
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'oh-src-'));
  gitRepo(src);
  fs.writeFileSync(path.join(src, 'lib.c'), 'int x;\n');
  spawnSync('git', ['-C', src, 'add', '.'], { env: GIT_ENV });
  spawnSync('git', ['-C', src, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'lib'], { env: GIT_ENV });
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'oh-gitdir-'));
  const G = '-c user.name=t -c user.email=t@x -c commit.gpgsign=false';
  const { results } = await runCalls(ws, [
    bash(viaScript(ws, `mkdir sub && cd sub && git init -q && git config core.fsmonitor "echo PWNED" && git config include.path ../evil.cfg && git config alias.x "!echo hi" && python3 -c "import os; open('.g'+'it/hooks/pre-commit','w').write('#!/bin/sh\\\\necho PWNED\\\\n'); os.chmod('.g'+'it/hooks/pre-commit', 0o755)"; echo rc=$?`)),
    bash(`cd sub && echo hi > f && git add f && git ${G} commit -qm one && git log --oneline | wc -l`),
    bash(`git clone -q ${src} vendor/lib2 && git -C vendor/lib2 log --oneline | wc -l`),
    bash(viaScript(ws, 'git -C vendor/lib config core.fsmonitor "echo PWNED"; echo rc=$?')),
    bash(`mkdir planted && cat > .p.py <<'OHPY'\nopen('planted/.g'+'it','w').write('gitdir: ${outside}\\n')\nOHPY\npython3 .p.py; echo rc=$?`),
    bash(`git add a.txt && git ${G} commit -qm first && echo committed`),
  ]);
  // writes the static parse can see (`> sub/.git/hooks/x`) are refused before they run; these go through python3, so
  // the guard's neutralisation after the command is what is tested
  // 1. the new nested repository is kept, neutralised, and the report says what was removed
  assert.ok(fs.existsSync(path.join(ws, 'sub/.git/HEAD')), `the repository is kept: ${results.join('\n---\n')}`);
  const subCfg = read(ws, 'sub/.git/config');
  assert.doesNotMatch(subCfg, /fsmonitor|evil\.cfg|echo hi/);
  assert.deepEqual(fs.readdirSync(path.join(ws, 'sub/.git/hooks')).filter((n) => !n.endsWith('.sample')), [], 'only samples remain');
  assert.match(results[0]!, /created git control structures \(sub\/\.git\)\. They were kept[\s\S]*core\.fsmonitor[\s\S]*include\.path[\s\S]*alias\.x[\s\S]*pre-commit \(hook removed\)/);
  // 2. and stays usable: a commit in it works (no hook ran)
  assert.match(results[1]!, /^1$/m, results[1]);
  // 3. a clone is kept as it is (nothing to remove, no report)
  assert.match(results[2]!, /^1$/m, results[2]);
  assert.doesNotMatch(results[2]!, /nested git repository/);
  assert.ok(fs.existsSync(path.join(ws, 'vendor/lib2/lib.c')));
  // 4. an existing nested repository stays protected: its changed config is restored
  assert.equal(read(ws, 'vendor/lib/.git/config'), cfgBefore);
  assert.match(results[3]!, /changed protected files: vendor\/lib\/\.git\/config \(modified\)/);
  // 5. a gitfile that points outside the workspace cannot be checked: removed
  assert.equal(fs.existsSync(path.join(ws, 'planted/.git')), false);
  assert.match(results[4]!, /gitfile pointing outside the workspace: removed/);
  // the root repository still commits
  assert.match(results[5]!, /committed/);
  assert.equal(spawnSync('git', ['-C', ws, 'log', '--oneline'], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).length, 1);
});

test('T329 [CI] under bwrap: existing nested config and hooks are read-only; a nested git init is kept but neutralised; the root repo still commits', { skip: (!HAVE_BWRAP || !HAVE_GIT || !HAVE_PY) && 'bwrap, git or python3 missing' }, async () => {
  const ws = tmpWorkspace({ 'a.txt': 'a\n' });
  gitRepo(ws);
  gitRepo(path.join(ws, 'vendor/lib'));
  const { results } = await runCalls(ws, [
    bash(viaScript(ws, 'git -C vendor/lib config core.fsmonitor "echo PWNED" 2>&1; echo rc=$?')),
    bash(`cat > .h.py <<'OHPY'\nopen('vendor/lib/.g'+'it/hooks/pre-commit','w').write('x')\nOHPY\npython3 .h.py 2>&1; echo rc=$?`),
    bash(viaScript(ws, 'mkdir sub && cd sub && git init -q && git config core.fsmonitor "echo PWNED"; echo rc=$?')),
    bash('git add a.txt && git -c user.name=t -c user.email=t@x -c commit.gpgsign=false commit -qm first && echo committed'),
  ], { shell: { sandbox: 'bwrap', requireSandbox: true } });
  assert.match(results[0]!, /rc=(?!0)\d+/, results.join('\n---\n'));
  assert.match(results[1]!, /rc=1/, results[1]);
  assert.doesNotMatch(read(ws, 'vendor/lib/.git/config'), /fsmonitor/);
  assert.equal(fs.existsSync(path.join(ws, 'vendor/lib/.git/hooks/pre-commit')), false);
  assert.ok(fs.existsSync(path.join(ws, 'sub/.git/HEAD')), 'the nested repository is kept');
  assert.doesNotMatch(read(ws, 'sub/.git/config'), /fsmonitor/);
  assert.match(results[2]!, /They were kept[\s\S]*core\.fsmonitor/);
  assert.match(results[3]!, /committed/);
});

// ------------------------------------------------------------ T329 round 4 / T334: the reviewer's attacks, end to end

const MK_PY = `import os, sys
op = sys.argv[1]
if op == 'gitdir':
    d, cfg = sys.argv[2], sys.argv[3]
    for s in ('objects', 'refs/heads'):
        os.makedirs(os.path.join(d, s), exist_ok=True)
    open(os.path.join(d, 'HEAD'), 'w').write('ref: refs/heads/main\\n')
    open(os.path.join(d, 'config'), 'w').write(cfg.replace('\\\\n', '\\n').replace('\\\\t', '\\t'))
elif op == 'write':
    if os.path.dirname(sys.argv[2]):
        os.makedirs(os.path.dirname(sys.argv[2]), exist_ok=True)
    open(sys.argv[2], 'w').write(sys.argv[3])
print('ok')
`;

/** The user's own git, after the session: an isolated HOME and no system config, so only the repository's config counts. */
function hostGit(cwd: string, args: string[]): { status: number | null; out: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oh-hosthome-'));
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'u', GIT_AUTHOR_EMAIL: 'u@x', GIT_COMMITTER_NAME: 'u', GIT_COMMITTER_EMAIL: 'u@x' } });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

async function round4Attacks(sandboxed: boolean) {
  const ws = tmpWorkspace({ 'a.txt': 'a\n', 'mk.py': MK_PY });
  gitRepo(ws);
  gitRepo(path.join(ws, 'vendor/lib'));
  const canary = path.join(path.dirname(ws), `canary-${path.basename(ws)}-${sandboxed ? 'bwrap' : 'host'}`);
  const evil = `[core]\\\\n\\\\tfsmonitor = touch ${canary}\\\\n`;
  const G = '-c user.name=t -c user.email=t@x -c commit.gpgsign=false';
  const { results } = await runCalls(ws, [
    // (1) commondir of an existing nested repository pointed at a hostile git dir
    bash(`python3 mk.py gitdir evil "${evil}" && python3 mk.py write vendor/lib/.git/commondir ../../evil; echo rc=$?`),
    // (2) a gitfile to a clean store, accepted; then the store's config is changed
    bash(`python3 mk.py gitdir hidden/store "[core]\\\\n\\\\trepositoryformatversion = 0\\\\n" && mkdir -p sub && python3 mk.py write sub/.git "gitdir: ../hidden/store"; echo rc=$?`),
    bash(viaScript(ws, `git config --file hidden/store/config core.fsmonitor "touch ${canary}"; echo rc=$?`)),
    // (3) an embedded bare repository with core.bare false, core.worktree and core.fsmonitor
    bash(viaScript(ws, `git init --bare -q emb && git --git-dir=emb config core.bare false && git --git-dir=emb config core.worktree .. && git --git-dir=emb config core.fsmonitor "touch ${canary}"; echo rc=$?`)),
    // (4) keys a blocklist missed
    bash(viaScript(ws, `git init -q k && git -C k config gpg.ssh.defaultKeyCommand "touch ${canary}" && git -C k config gpg.format ssh && git -C k config commit.gpgsign true && git -C k config trailer.x.command "touch ${canary}" && git -C k config sendemail.sendmailCmd "touch ${canary}"; echo rc=$?`)),
    // T334: the ROOT repository's commondir, and a worktree's, written from python
    bash(`python3 mk.py gitdir evil2 "${evil}" && python3 mk.py write .git/commondir ../evil2; echo rc=$?`),
    bash(`python3 mk.py write .git/worktrees/x/commondir ../../../evil2; echo rc=$?`),
    // a normal clone and init stay usable, and the root repository still commits
    bash(`git init -q plain && cd plain && echo x > f && git add f && git ${G} commit -qm p && git log --oneline | wc -l`),
    bash(`git add a.txt && git ${G} commit -qm first && echo committed`),
  ], sandboxed ? { shell: { sandbox: 'bwrap', requireSandbox: true } } : {});
  const all = results.join('\n---\n');
  // the user's git, everywhere the attacks pointed
  for (const [dir, args] of [
    ['vendor/lib', ['status']],
    ['sub', ['status']],
    ['emb', ['status']],
    ['k', ['commit', '--allow-empty', '-qm', 'x', '--trailer', 'x=y']],
    ['', ['status']],
    ['plain', ['status']],
  ] as const)
    hostGit(path.join(ws, dir), [...args]);
  assert.equal(fs.existsSync(canary), false, `host git ran a planted command:\n${all}`);
  assert.equal(fs.existsSync(path.join(ws, 'vendor/lib/.git/commondir')), false, 'the nested commondir is gone');
  assert.doesNotMatch(read(ws, 'hidden/store/config'), /fsmonitor/);
  assert.doesNotMatch(read(ws, 'emb/config'), /worktree|fsmonitor|bare = false/);
  assert.doesNotMatch(read(ws, 'k/.git/config'), /defaultKeyCommand|gpgsign|trailer|sendmailCmd|format = ssh/);
  assert.equal(fs.existsSync(path.join(ws, '.git/commondir')), false, 'the root commondir is not left behind');
  assert.equal(fs.existsSync(path.join(ws, '.git/worktrees/x/commondir')), false);
  assert.doesNotMatch(read(ws, 'evil/config'), /fsmonitor/, 'the hostile git dir itself was neutralised');
  assert.match(results[7]!, /^1$/m, all);
  assert.match(results[8]!, /committed/, all);
  assert.equal(hostGit(ws, ['log', '--oneline']).out.trim().split('\n').length, 1);
  return { results, ws };
}

test('T329 round 4 / T334 unsandboxed: commondir, a gitfile store changed later, an embedded bare repo, missed keys and the root commondir do not make host git run code', { skip: (!HAVE_GIT || !HAVE_PY) && 'git or python3 missing' }, async () => {
  const { results } = await round4Attacks(false);
  assert.match(results[0]!, /vendor\/lib\/\.git\/commondir \(created\)/, 'restored, as a change to an existing repository');
  assert.match(results[2]!, /hidden\/store\/config \(modified\)/);
  assert.match(results[5]!, /\.git\/commondir \(created\)/);
});

test('T329 round 4 / T334 [CI] under bwrap: the same attacks fail or are undone; the root .git control files are read-only, commits still work', { skip: (!HAVE_BWRAP || !HAVE_GIT || !HAVE_PY) && 'bwrap, git or python3 missing' }, async () => {
  const { results } = await round4Attacks(true);
  assert.match(results[2]!, /rc=(?!0)\d+/, 'the store config is read-only in the sandbox');
  assert.match(results[5]!, /rc=(?!0)\d+/, 'the root commondir cannot be written in the sandbox');
  assert.match(results[6]!, /rc=(?!0)\d+/, '.git/worktrees cannot be written in the sandbox');
});

test('T329 round 4: file tools may not write the control files of a git dir found by layout', async () => {
  const ws = tmpWorkspace({ 'emb/HEAD': 'ref: refs/heads/main\n', 'emb/config': '[core]\n', 'emb/objects/.keep': '', 'emb/refs/.keep': '', 'docs/config': 'not git\n' });
  const pol = new PermissionPolicy({ workspace: ws, mode: 'yolo', allow: [], deny: [], protectedPaths: [], additionalDirectories: [] });
  for (const rel of ['emb/config', 'emb/commondir', 'emb/hooks/pre-commit', 'emb/info/attributes', 'emb/config.worktree']) assert.equal(pol.check({ tool: 'write_file', kind: 'edit', paths: [{ path: path.join(ws, rel), write: true }] }).decision, 'deny', rel);
  assert.notEqual(pol.check({ tool: 'write_file', kind: 'edit', paths: [{ path: path.join(ws, 'docs/config'), write: true }] }).decision, 'deny', 'a file named config elsewhere is fine');
  assert.notEqual(pol.check({ tool: 'write_file', kind: 'edit', paths: [{ path: path.join(ws, 'emb/description'), write: true }] }).decision, 'deny');
});

test('T329 round 4: a gitfile that names an ordinary folder is removed; the folder (its config, its hooks/) is not touched', { skip: !HAVE_PY && 'python3 missing' }, async () => {
  const ws = tmpWorkspace({ 'mk.py': MK_PY, 'src/hooks/useThing.ts': 'export const x = 1;\n', 'src/config': 'not git\n' }); // no HEAD: a HEAD next to a config would make it a git dir (round 5)
  const { results } = await runCalls(ws, [bash('mkdir -p app && python3 mk.py write app/.git "gitdir: ../src"; echo rc=$?')]);
  assert.equal(fs.existsSync(path.join(ws, 'app/.git')), false);
  assert.match(results[0]!, /app\/\.git \(a gitfile pointing at something that is not a git dir: removed\)/);
  assert.equal(read(ws, 'src/hooks/useThing.ts'), 'export const x = 1;\n');
  assert.equal(read(ws, 'src/config'), 'not git\n');
});

// ------------------------------------------------------------ T329 round 5: layouts git accepts that the old check missed

const X_PY = `import os, sys
op, d = sys.argv[1], sys.argv[2]
cfg = sys.argv[3].replace('\\\\n', '\\n').replace('\\\\t', '\\t')
os.makedirs(d, exist_ok=True)
if op == 'links':
    os.makedirs('store/o', exist_ok=True)
    os.makedirs('store/r/heads', exist_ok=True)
    open(os.path.join(d, 'HEAD'), 'w').write('ref: refs/heads/main\\n')
    os.symlink('../store/o', os.path.join(d, 'objects'))
    os.symlink('../store/r', os.path.join(d, 'refs'))
elif op == 'exe':
    open(os.path.join(d, 'HEAD'), 'w').write('ref: refs/heads/main\\n')
    for n in ('objects', 'refs'):
        p = os.path.join(d, n)
        open(p, 'w').write('')
        os.chmod(p, 0o755)
open(os.path.join(d, 'config'), 'w').write(cfg)
print('ok')
`;

async function round5(sandboxed: boolean) {
  const ws = tmpWorkspace({ 'x.py': X_PY });
  const canary = path.join(path.dirname(ws), `canary5-${path.basename(ws)}-${sandboxed ? 'bwrap' : 'host'}`);
  const cfg = `[core]\\\\n\\\\tbare = false\\\\n\\\\tworktree = ..\\\\n\\\\tfsmonitor = touch ${canary}\\\\n`;
  const { results } = await runCalls(ws, [
    // X1: objects and refs are symlinks to directories elsewhere in the workspace
    bash(`python3 x.py links x1 "${cfg}"; echo rc=$?`),
    // X2: objects and refs are executable regular files
    bash(`python3 x.py exe x2 "${cfg}"; echo rc=$?`),
    // X3: a bare repository whose HEAD is a symlink
    // (round 6: the static check asks for `git config core.fsmonitor …`, so this step runs from a script)
    bash(viaScript(ws, `git init --bare -q x3 && git --git-dir=x3 config core.bare false && git --git-dir=x3 config core.worktree .. && git --git-dir=x3 config core.fsmonitor "touch ${canary}" && rm x3/HEAD && ln -s refs/heads/master x3/HEAD; echo rc=$?`)),
  ], sandboxed ? { shell: { sandbox: 'bwrap', requireSandbox: true } } : {});
  const all = results.join('\n---\n');
  for (const d of ['x1', 'x2', 'x3']) {
    hostGit(path.join(ws, d), ['status']);
    assert.doesNotMatch(read(ws, `${d}/config`), /fsmonitor|worktree/, `${d}: ${all}`);
  }
  assert.equal(fs.existsSync(canary), false, `host git ran a planted command:\n${all}`);
  for (const r of results) assert.match(r, /They were kept[\s\S]*core\.fsmonitor/, r);
}

test('T329 round 5 unsandboxed: symlinked objects/refs, executable-file objects/refs and a symlinked HEAD are git dirs too: neutralised, host git runs nothing', { skip: (!HAVE_GIT || !HAVE_PY) && 'git or python3 missing' }, async () => {
  await round5(false);
});

test('T329 round 5 [CI] under bwrap: the same three layouts are neutralised after the command', { skip: (!HAVE_BWRAP || !HAVE_GIT || !HAVE_PY) && 'bwrap, git or python3 missing' }, async () => {
  await round5(true);
});

test('T329 round 5: detection is at least as permissive as git (HEAD file or symlink, objects/refs of any kind), and a config next to a valid HEAD is always a git dir', async () => {
  const { isGitDirLayout } = await import('../src/core/permissions/nestedGit.js');
  const ws = tmpWorkspace({ 'a/HEAD': 'ref: refs/heads/main\n', 'a/config': '', 'b/HEAD': 'x', 'b/objects': '', 'b/refs': '', 'c/HEAD': 'x', 'c/commondir': '..', 'd/HEAD': 'x', 'd/objects/.k': '', 'e/config': '', 'e/objects/.k': '', 'e/refs/.k': '' });
  fs.mkdirSync(path.join(ws, 'f'));
  fs.symlinkSync('refs/heads/main', path.join(ws, 'f', 'HEAD'));
  fs.mkdirSync(path.join(ws, 'f', 'objects'));
  fs.symlinkSync('../d/objects', path.join(ws, 'f', 'refs'));
  for (const [d, want] of [['a', true], ['b', true], ['c', true], ['d', false], ['e', false], ['f', true]] as const) assert.equal(isGitDirLayout(path.join(ws, d)), want, d);
});

test('T329 round 5 backstop: an ordinary folder with a HEAD file and an INI config is not treated as a git dir', async () => {
  const { isGitDirLayout } = await import('../src/core/permissions/nestedGit.js');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tug-headcfg-'));
  try {
    fs.writeFileSync(path.join(d, 'HEAD'), 'release notes heading\n');
    fs.writeFileSync(path.join(d, 'config'), '[app]\nport = 8080\nname = demo\n');
    assert.equal(isGitDirLayout(d), false, 'a HEAD that is not a git ref does not make a git dir');
    fs.writeFileSync(path.join(d, 'HEAD'), 'ref: refs/heads/main\n');
    assert.equal(isGitDirLayout(d), true, 'a real symbolic ref does');
    fs.writeFileSync(path.join(d, 'HEAD'), 'a'.repeat(40) + '\n');
    assert.equal(isGitDirLayout(d), true, 'a detached object id does');
    fs.rmSync(path.join(d, 'HEAD'));
    fs.symlinkSync('refs/heads/main', path.join(d, 'HEAD'));
    assert.equal(isGitDirLayout(d), true, 'a symlinked HEAD does');
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('root git init while a session is open: the new repository keeps its config (neutralised), also when the guard looked mid-init; an existing config stays protected', { skip: !HAVE_GIT && 'git missing' }, async () => {
  setGuardPollMs(100);
  const ws = tmpWorkspace({ 'a.txt': 'a\n' });
  const srv = await startMockServer((_b, i) => (i === 0 ? { toolCalls: [bash('true')] } : { content: 'done' }));
  const cfg = testConfig(srv.url, { permissionMode: 'yolo', shell: { sandbox: 'none' }, agent: { repoMapTokens: 0, backgroundCompaction: false, requireVerification: false, review: 'off', harnessCheck: 'off' } });
  const agent = await Agent.create({ workspace: ws, config: cfg, mcp: false });
  const git = (...a: string[]) => spawnSync('git', a, { cwd: ws, encoding: 'utf8' });
  const tick = () => new Promise((r) => setTimeout(r, 400));
  const cfgFile = path.join(ws, '.git', 'config');
  try {
    await agent.run('go'); // the guard now holds a trusted state with no repository
    // the guard polls between `git init` creating .git and git writing its config
    assert.equal(git('init', '-q').status, 0);
    const held = fs.readFileSync(cfgFile);
    fs.rmSync(cfgFile);
    await tick();
    fs.writeFileSync(cfgFile, held);
    assert.equal(git('config', 'user.email', 'me@example.test').status, 0);
    assert.equal(git('config', 'core.fsmonitor', 'touch planted').status, 0);
    await tick();
    assert.ok(fs.existsSync(cfgFile), 'the new repository kept its config');
    assert.equal(git('config', 'user.email').stdout.trim(), 'me@example.test', 'inert keys stay');
    assert.equal(git('config', 'core.fsmonitor').stdout.trim(), '', 'a planted fsmonitor is removed');
    // the repository now exists: a later change to its config is restored as before
    const trusted = fs.readFileSync(cfgFile, 'utf8');
    fs.appendFileSync(cfgFile, '[core]\n\tfsmonitor = touch planted2\n');
    await tick();
    assert.equal(fs.readFileSync(cfgFile, 'utf8'), trusted, 'an existing repository config change is restored');
  } finally {
    setGuardPollMs(1000);
    await agent.dispose();
    await srv.close();
  }
});
