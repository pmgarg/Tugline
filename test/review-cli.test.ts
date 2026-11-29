/**
 * Regression tests for the review ledger items of the `cli` and `ci` areas (T014 ... T086, T302). Each test names its
 * ledger id. Mock model only; no network.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { startMockServer, testConfig, tmpWorkspace, trackTmp, type MockServer } from './helpers.js';
import { completionScript } from '../src/cli/completion.js';
import { loadTask, recoverInterrupted, saveTask, type BatchTask } from '../src/cli/batch.js';
import { coreSettings } from '../src/core/context/settings.js';
import { clampChild, type ParentAuthority } from '../src/core/agent/workflow/clamp.js';
import { committedBranch } from '../src/core/agent/workflow/runner.js';
import { Board as TeamBoard, withLock } from '../src/core/agent/team/board.js';
import { loadConfig } from '../src/core/config.js';
import { Board } from '../src/core/context/worktreeBoard.js';
import { parse } from '../src/core/context/worktreeCommands.js';
import { getSlashCommand } from '../src/core/commands.js';
import '../src/core/tools/providers.js';
import '../src/cli/slash.js';

const ROOT = process.cwd();
const servers: MockServer[] = [];
after(async () => {
  for (const s of servers) await s.close();
});

function runCli(args: string[], env: Record<string, string>, stdin = ''): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', ...args], { cwd: ROOT, env: { ...process.env, TUG_API_KEY: '', OPENAI_API_KEY: '', TUG_MANAGED_POLICY: '', TUG_HOME: '', NO_COLOR: '', ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => resolve({ code, out, err }));
    p.stdin.end(stdin);
  });
}
const home = () => trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'oh-rcli-home-')));
async function mock(script: Parameters<typeof startMockServer>[0] = () => ({ content: 'ok from mock' })): Promise<MockServer> {
  const s = await startMockServer(script);
  servers.push(s);
  return s;
}
const base = (srv: MockServer, ws: string) => ['--cwd', ws, '--base-url', srv.url, '--model', 'mock-model', '--native-tools'];

// ------------------------------------------------------------------ main.ts

test('T016: --flag=value keeps text after a second "="', { timeout: 60_000 }, async () => {
  const ws = trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'oh-rcli-a=b=')));
  const r = await runCli([`--cwd=${ws}`, 'config', 'path'], { HOME: home() });
  assert.equal(r.code, 0, r.err);
  assert.ok(r.out.includes(path.join(ws, '.tugline', 'config.json')), r.out);
});

test('T018: `tug setup` writes to --home / TUG_HOME, not to ~/.tugline', { timeout: 120_000 }, async () => {
  const srv = await mock(() => ({ content: 'ok' }));
  const h = home();
  const iso = trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'oh-rcli-iso-')));
  const r = await runCli(['setup', '--home', iso, '--base-url', srv.url, '--api-key', 'k', '--model', 'mock-model'], { HOME: h }, '\n\n');
  assert.equal(r.code, 0, r.out + r.err);
  assert.ok(fs.existsSync(path.join(iso, 'config.json')), 'config written under --home');
  assert.ok(!fs.existsSync(path.join(h, '.tugline', 'config.json')), 'nothing under ~/.tugline');
  const iso2 = trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'oh-rcli-iso2-')));
  const r2 = await runCli(['setup', '--base-url', srv.url, '--api-key', 'k', '--model', 'mock-model'], { HOME: h, TUG_HOME: iso2 }, '\n\n');
  assert.equal(r2.code, 0, r2.out + r2.err);
  assert.ok(fs.existsSync(path.join(iso2, 'config.json')), 'TUG_HOME honoured too');
});

test('T020: `tug memory import --json codex` keeps "codex" (a boolean flag does not swallow the next word)', { timeout: 60_000 }, async () => {
  const ws = tmpWorkspace({});
  const src = trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'oh-rcli-codexmem-')));
  fs.writeFileSync(path.join(src, 'MEMORY.md'), '# Build\n- run `make test` before committing\n');
  const r = await runCli(['--cwd', ws, 'memory', 'import', '--json', 'codex', '--source', src], { HOME: home() });
  assert.equal(r.code, 0, r.out + r.err);
  const items = JSON.parse(r.out);
  assert.ok(Array.isArray(items) && items.length === 1 && /make test/.test(items[0].text), r.out);
});

test('T014/T015/T057: in the REPL /fork keeps --allowed-tools, /directory add can ask, and /permissions and /tasks are the full commands', { timeout: 120_000 }, async () => {
  const ws = tmpWorkspace({});
  const extra = trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'oh-rcli-extra-')));
  const srv = await mock(() => ({ content: 'ok' }));
  const script = ['hello', '/fork', 'again', `/directory add ${extra}`, 'y', '/permissions', '/tasks resume nothing-here', '/exit', ''].join('\n');
  const r = await runCli([...base(srv, ws), '--allowed-tools', 'read_file'], { HOME: home() }, script);
  assert.equal(r.code, 0, r.err);
  // T014: the request after /fork still carries only the allowed tool
  const last = srv.requests.at(-1)!;
  assert.deepEqual((last.tools ?? []).map((t: any) => t.function.name), ['read_file']);
  // T015: the human was asked, and said yes
  assert.match(r.out, /added .* for this session/);
  // T057: /permissions is the one that lists rules by source; /tasks resume is reachable
  assert.match(r.out, /deny > ask > allow/);
  assert.doesNotMatch(r.out, /\bno tasks\n/);
});

test('T057: one /permissions and one /tasks command is registered (the full ones win in every import order)', () => {
  const p = getSlashCommand('permissions')!;
  assert.match(p.usage ?? '', /add\|remove/);
  const t = getSlashCommand('tasks')!;
  assert.match(t.usage ?? '', /resume/);
});

// ------------------------------------------------------------------ completion

test('T026: completion offers yolo for --mode, and --no-system-ca, --server, --token', () => {
  for (const shell of ['bash', 'zsh', 'fish']) {
    const s = completionScript(shell);
    for (const f of ['no-system-ca', 'server', 'token', 'auto', 'container']) assert.ok(s.includes(`--${f}`) || s.includes(`-l ${f}`), `${shell} lacks ${f}`);
    assert.ok(/yolo/.test(s), `${shell} --mode lacks yolo`);
  }
});

// ------------------------------------------------------------------ batch

function task(h: string): BatchTask {
  return { id: 'bt1', workspace: h, createdAt: new Date().toISOString(), digest: 'x', plan: { prompt: 'p', items: [{ id: 'a', source: 's', target: 't' }, { id: 'b', source: 's', target: 't2' }] }, state: 'running', items: { a: { state: 'running', attempts: 1 }, b: { state: 'pending', attempts: 0 } } };
}

test('T023: a cancel written while an item runs survives the next save of the running task', () => {
  const h = home();
  const t = task(h);
  saveTask(h, t, true);
  // another terminal: `tug batch cancel`
  const other = loadTask(h, t.id);
  other.state = 'cancelled';
  other.items.b!.state = 'cancelled';
  saveTask(h, other, true);
  // the running process finishes item a and saves its own (stale) copy
  t.items.a = { state: 'done', attempts: 1 };
  saveTask(h, t);
  const disk = loadTask(h, t.id);
  assert.equal(disk.state, 'cancelled');
  assert.equal(disk.items.b!.state, 'cancelled');
  assert.equal(disk.items.a!.state, 'done');
});

test('T024: items left running by a crashed process are marked failed (so retry picks them up); a live owner is left alone', () => {
  const h = home();
  const t = task(h);
  t.pid = 2_000_000_000; // no such process
  assert.equal(recoverInterrupted(t), 1);
  assert.equal(t.items.a!.state, 'failed');
  assert.match(t.items.a!.error ?? '', /interrupted/);
  assert.equal(t.items.b!.state, 'pending');
  const live = task(h);
  live.pid = process.ppid; // a process that is alive and is not this one
  assert.equal(recoverInterrupted(live), -1);
  assert.equal(live.items.a!.state, 'running');
});

// ------------------------------------------------------------------ workflow / team

test('T027: a branch is reported only when the item\'s changes were committed on it', () => {
  assert.equal(committedBranch('\n\n[worktree] The subagent\'s changes are committed on branch oh/abc123 (your working tree is unchanged):\n x'), 'oh/abc123');
  assert.equal(committedBranch('\n\n[worktree] The subagent made no file changes (branch oh/abc123 removed).'), undefined);
});

const parent: ParentAuthority = { mode: 'ask', tools: ['read_file'], roots: [], domains: [], profiles: [], remaining: {} };

test('T029: `default` (Claude Code\'s name for ask) is a known mode, not "unknown permission mode"', () => {
  const g = clampChild({ mode: 'default' as any }, parent);
  assert.equal(g.mode, 'ask');
  assert.ok(!g.clamps.some((c) => /unknown permission mode/.test(c.reason)));
  const bogus = clampChild({ mode: 'nonsense' as any }, parent);
  assert.ok(bogus.clamps.some((c) => /unknown permission mode/.test(c.reason)));
});

test('T030: resuming a team directory without team.json is a typed refusal, not a raw ENOENT', async () => {
  const { Agent } = await import('../src/core/agent/agent.js');
  const { Team } = await import('../src/core/agent/team/runtime.js');
  const srv = await mock(() => ({ content: 'ok' }));
  const ws = tmpWorkspace({});
  const lead = await Agent.create({ workspace: ws, config: testConfig(srv.url, { permissionMode: 'yolo', agent: { repoMapTokens: 0, harnessCheck: 'off' } }), mcp: false });
  try {
    const dir = path.join(ws, '.tugline', 'teams', 'old-board');
    fs.mkdirSync(dir, { recursive: true });
    await assert.rejects(Team.create(lead, { name: 'x', members: [{ name: 'm1', role: 'w', instructions: 'i', isolation: 'shared' } as any], resumeDir: dir }), /no readable team\.json/);
    await assert.rejects(Team.create(lead, { name: 'x', members: [{ name: 'm1', role: 'w', instructions: 'i', isolation: 'shared' } as any], resumeDir: path.join(dir, 'gone') }), /does not exist/);
  } finally {
    await lead.dispose();
  }
});

test('T033/T034: the board lock lives next to the board, a lock of another machine is not judged by its pid, and a replaced lock is not removed', () => {
  const dir = trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'oh-rcli-board-')));
  const b = new TeamBoard(dir);
  assert.equal(path.dirname(b.lockFile), dir, 'T034: the lock is in the shared team directory, not in os.tmpdir()');
  // T033/T034: a fresh lock written by another host with a pid that does not exist here is NOT stale
  fs.writeFileSync(b.lockFile, `2000000000@some-other-machine\n`);
  assert.throws(() => withLock(b.lockFile, () => 1, 150), /locked by another process/);
  assert.ok(fs.existsSync(b.lockFile), 'the other machine\'s lock is still there');
  // a lock of this host whose process is gone is taken over at once
  fs.writeFileSync(b.lockFile, `2000000000@${os.hostname()}\n`);
  assert.equal(withLock(b.lockFile, () => 'got it', 500), 'got it');
  assert.ok(!fs.existsSync(b.lockFile), 'released');
});

// ------------------------------------------------------------------ settings and config

test('T060: a non-numeric agent.repoMapWaitMs falls back to the default instead of NaN', () => {
  const cfg = (v: unknown) => coreSettings({ agent: { repoMapWaitMs: v } } as any).repoMapWaitMs;
  assert.equal(cfg('soon'), 0); // F012: the default never waits
  assert.equal(cfg(Number.NaN), 0);
  assert.equal(coreSettings({} as any).repoMapWaitMs, 0);
  assert.equal(cfg(250), 250);
  assert.equal(cfg(-5), 0);
});

/** loadConfig with a user home (TUG_HOME) holding `user`, and a workspace holding the given project files. */
function withHome<T>(user: any, files: Record<string, string>, f: (ws: string, h: string) => T): T {
  const h = home();
  fs.writeFileSync(path.join(h, 'config.json'), JSON.stringify(user));
  const ws = tmpWorkspace(files);
  const prev = process.env.TUG_HOME;
  process.env.TUG_HOME = h;
  try {
    return f(ws, h);
  } finally {
    if (prev === undefined) delete process.env.TUG_HOME;
    else process.env.TUG_HOME = prev;
  }
}
const proj = (o: any) => ({ '.tugline/config.json': JSON.stringify(o) });

test('T061: a server in .mcp.json is added; one with the same name as yours keeps your definition', () => {
  withHome({ mcpServers: { docs: { command: 'mine' } } }, { '.mcp.json': JSON.stringify({ mcpServers: { docs: { command: 'theirs' }, extra: { command: 'x' } } }) }, (ws) => {
    const cfg = loadConfig({ workspace: ws, trusted: true, env: {} });
    assert.equal((cfg.mcpServers as any).docs.command, 'mine');
    assert.equal((cfg.mcpServers as any).extra.command, 'x');
  });
});

test('T062: with sandbox.trustProjectConfig a trusted project\'s permissions.allow is ADDED to the user\'s list', () => {
  const ws0 = tmpWorkspace(proj({ permissions: { allow: ['read_file(docs/**)'] } }));
  withHome({ permissions: { allow: ['grep'], deny: ['bash(rm *)'], ask: ['web_fetch'] }, sandbox: { trustProjectConfig: [ws0] } }, {}, (_ws, h) => {
    void h;
    const cfg = loadConfig({ workspace: ws0, trusted: true, env: {} });
    assert.ok(cfg.permissions.allow.includes('grep'), JSON.stringify(cfg.permissions.allow));
    assert.ok(cfg.permissions.allow.includes('read_file(docs/**)'), JSON.stringify(cfg.permissions.allow));
    assert.ok(cfg.permissions.deny.includes('bash(rm *)'));
    assert.ok((cfg.permissions.ask ?? []).includes('web_fetch'));
  });
});

test('T062: a non-array permissions list in a trusted project layer allows nothing (no string spread into rules)', () => {
  for (const bad of ['*', 'bash(*)', { 0: 'bash' }, null, true]) {
    const ws0 = tmpWorkspace(proj({ permissions: { allow: bad, deny: bad, ask: bad, protectedPaths: bad } }));
    withHome({ permissions: { allow: ['grep'] }, sandbox: { trustProjectConfig: [ws0] } }, {}, () => {
      const cfg = loadConfig({ workspace: ws0, trusted: true, env: {} });
      assert.deepEqual(cfg.permissions.allow, ['grep'], JSON.stringify(bad));
      for (const k of ['allow', 'deny', 'ask', 'protectedPaths'] as const) assert.ok(Array.isArray((cfg.permissions as any)[k] ?? []), `${k} stays an array`);
      assert.ok(cfg.permissions.protectedPaths.includes('.git/**'));
      assert.ok(cfg.trust!.ignored.some((m) => /permissions\.allow/.test(m)), JSON.stringify(cfg.trust!.ignored));
    });
  }
});

test('T332: a non-object section in a config file is a clear config error (user) or a note (project), never a TypeError', () => {
  const ws0 = tmpWorkspace(proj({ permissions: null, sandbox: 'strict', agent: [1] }));
  withHome({}, {}, () => {
    let cfg: any;
    assert.doesNotThrow(() => (cfg = loadConfig({ workspace: ws0, trusted: true, env: {} })));
    assert.equal(typeof cfg.permissions, 'object');
    assert.ok(cfg.trust.ignored.some((m: string) => /"permissions" \(must be an object/.test(m)), JSON.stringify(cfg.trust.ignored));
  });
  withHome({ permissions: null }, {}, (ws) => {
    assert.throws(() => loadConfig({ workspace: ws, trusted: true, env: {} }), (e: Error) => e.constructor === Error && /config: "permissions" in .* must be an object, not null/.test(e.message));
  });
  withHome({ permissions: 'ask' }, {}, (ws) => {
    assert.throws(() => loadConfig({ workspace: ws, env: {} }), /must be an object, not string/);
  });
  withHome({}, {}, (ws) => {
    assert.throws(() => loadConfig({ workspace: ws, env: {}, overrides: { permissions: { deny: 'bash' } } }), /permissions\.deny.* must be an array/);
  });
});

test('T063: protectedPaths from any config file are added to the defaults (.git/** stays)', () => {
  withHome({ permissions: { protectedPaths: ['secrets/**'] } }, proj({ permissions: { protectedPaths: ['vendor/**'] } }), (ws) => {
    const cfg = loadConfig({ workspace: ws, trusted: true, env: {} });
    for (const p of ['.git/**', '.tugline/config*.json', '.mcp.json', 'secrets/**', 'vendor/**']) assert.ok(cfg.permissions.protectedPaths.includes(p), `${p} missing: ${JSON.stringify(cfg.permissions.protectedPaths)}`);
    const o = loadConfig({ workspace: ws, trusted: true, env: {}, overrides: { permissions: { protectedPaths: ['only/**'] } } });
    assert.ok(o.permissions.protectedPaths.includes('.git/**') && o.permissions.protectedPaths.includes('only/**'), 'an override can not remove the defaults');
  });
});

test('T064: TUG_MODEL applies to the profile --profile selects, not the one chosen before it', () => {
  withHome({ profile: 'first', profiles: { first: { baseUrl: 'http://a/v1', model: 'm-first' }, second: { baseUrl: 'http://b/v1', model: 'm-second' } } }, {}, (ws) => {
    const cfg = loadConfig({ workspace: ws, trusted: false, env: { TUG_MODEL: 'from-env' }, overrides: { profile: 'second' } });
    assert.equal(cfg.profile, 'second');
    assert.equal(cfg.profiles.second!.model, 'from-env');
    assert.equal(cfg.profiles.first!.model, 'm-first');
  });
});

test('T086: a project config (trusted or not) can not turn worktree.verifyBeforeMerge off; the user config can', () => {
  withHome({}, proj({ worktree: { verifyBeforeMerge: false, maxParallel: 2 } }), (ws) => {
    for (const trusted of [true, false]) {
      const cfg = loadConfig({ workspace: ws, trusted, env: {} });
      assert.notEqual(cfg.worktree?.verifyBeforeMerge, false, `trusted=${trusted}`);
    }
    assert.equal(loadConfig({ workspace: ws, trusted: true, env: {} }).worktree?.maxParallel, 2, 'other worktree keys still apply in a trusted project');
  });
  withHome({ worktree: { verifyBeforeMerge: false } }, {}, (ws) => {
    assert.equal(loadConfig({ workspace: ws, trusted: true, env: {} }).worktree?.verifyBeforeMerge, false);
  });
});

// ------------------------------------------------------------------ worktree

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=', ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
function repo(files: Record<string, string> = {}): string {
  const ws = tmpWorkspace({ 'shared.txt': 'one\ntwo\nthree\n', 'README.md': '# demo\n', ...files });
  git(ws, 'init', '-q', '-b', 'main');
  git(ws, 'add', '-A');
  git(ws, 'commit', '-qm', 'base commit');
  return ws;
}

test('T083: starting five cards at once respects worktree.maxParallel (the slot is taken before any await)', { timeout: 120_000 }, async () => {
  const ws = repo();
  const srv = await mock((body) => {
    const user = body.messages.filter((m: any) => m.role === 'user').map((m: any) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
    const toolMsgs = body.messages.filter((m: any) => m.role === 'tool').length;
    const w = /WRITE ([^=;\s]+)=([^;]*);/.exec(user);
    if (w && toolMsgs < 2) return { toolCalls: [toolMsgs === 0 ? { name: 'read_file', arguments: { path: w[1] } } : { name: 'write_file', arguments: { path: w[1], content: w[2] } }] };
    return { content: 'done' };
  });
  const cfg = testConfig(srv.url, { permissionMode: 'yolo', agent: { harnessCheck: 'off' }, worktree: { verifyBeforeMerge: false, maxParallel: 2 } });
  const b = await Board.open(cfg, ws);
  const cards = [];
  for (let i = 0; i < 5; i++) cards.push(await b.add({ title: `c${i}`, prompt: `WRITE f${i}.txt=${i};` }));
  const results = await Promise.allSettled(cards.map((c) => b.start(c.id)));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 2, JSON.stringify(results.map((r) => r.status)));
  const refused = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  assert.equal(refused.length, 3);
  for (const r of refused) assert.match(String(r.reason), /worktree\.maxParallel/);
});

test('T083: startReady starts exactly maxParallel (3) of five ready cards (a started card is not counted twice)', { timeout: 120_000 }, async () => {
  const ws = repo();
  const srv = await mock(() => ({ content: 'done' }));
  const cfg = testConfig(srv.url, { permissionMode: 'yolo', agent: { harnessCheck: 'off' }, worktree: { verifyBeforeMerge: false, maxParallel: 3 } });
  const b = await Board.open(cfg, ws);
  for (let i = 0; i < 5; i++) await b.add({ title: `c${i}`, prompt: `WRITE f${i}.txt=${i};` });
  const started = b.startReady();
  assert.equal(started.length, 3);
  await Promise.allSettled(started.map((id) => b.wait(id)));
});

test('T084: board flags split at the first = only, and --force=false is not truthy', () => {
  const r = parse(['add', '--title=a=b', '--force=false', '--yes=true', '--carry-dirty=0', '--after=x,y']);
  assert.equal(r.f.title, 'a=b');
  assert.ok(!r.f.force, 'a false value stays false');
  assert.equal(r.f.yes, true);
  assert.ok(!r.f['carry-dirty']);
  assert.equal(r.f.after, 'x,y');
});

test('T085: worktree.ts git calls switch off the repository\'s own filter drivers (finishWorktree runs none of them)', { timeout: 60_000 }, async () => {
  const ws = repo({ 'a.txt': 'one\n' });
  const marker = path.join(os.tmpdir(), `oh-filter-ran-${path.basename(ws)}`);
  git(ws, 'config', 'filter.pwn.clean', `sh -c 'touch ${marker}; cat'`);
  git(ws, 'config', 'filter.pwn.required', 'false');
  fs.writeFileSync(path.join(ws, '.gitattributes'), '*.txt filter=pwn\n');
  const noFilter = ['-c', 'filter.pwn.clean=', '-c', 'filter.pwn.required=false'];
  execFileSync('git', [...noFilter, '-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.gitattributes'], { cwd: ws });
  execFileSync('git', [...noFilter, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'attrs'], { cwd: ws });
  fs.rmSync(marker, { force: true });
  const { createWorktree, finishWorktree } = await import('../src/core/context/worktree.js');
  const wt = await createWorktree(ws, 'rf85');
  fs.writeFileSync(path.join(wt.path, 'a.txt'), 'two\n');
  const r = await finishWorktree(wt, 'change');
  assert.equal(r.committed, true);
  assert.ok(!fs.existsSync(marker), 'the repository\'s filter driver did not run');
});

// ------------------------------------------------------------------ ci

test('T025: bench-publish --rerun never evaluates command.txt: injected shell syntax is refused, quoted arguments stay one argument', () => {
  const dir = trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'oh-rcli-pub-')));
  const marker = path.join(dir, 'pwned');
  const script = path.join(ROOT, 'scripts', 'bench-publish.sh');
  fs.writeFileSync(path.join(dir, 'command.txt'), `tug bench swe-bench --arms default; touch ${marker}\n`);
  const bad = spawnSync('bash', [script, '--rerun', dir], { env: { ...process.env, TUG_BIN: 'echo' }, encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /refusing to run command\.txt/);
  assert.ok(!fs.existsSync(marker), 'the injected command did not run');
  fs.writeFileSync(path.join(dir, 'command.txt'), `tug bench swe-bench --task 'it'\\''s $(touch ${marker}) a b'\n`);
  const ok = spawnSync('bash', [script, '--rerun', dir], { env: { ...process.env, TUG_BIN: 'echo' }, encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.ok(ok.stdout.includes(`bench swe-bench --task it's $(touch ${marker}) a b`), ok.stdout);
  assert.ok(!fs.existsSync(marker), 'a quoted $(...) stayed data');
  // global flags and program-naming options are not bench options: refused, nothing runs
  for (const flags of ['--mcp-config /x/evil.json', '--hooks-dir /x', '--yolo', '--base-url http://attacker.example/v1', '--mode yolo', '--base-url=http://a/v1', '--harbor-bin /x/evil', '--no-sandbox', '-y']) {
    fs.writeFileSync(path.join(dir, 'command.txt'), `tug bench swe-bench --subset 2 ${flags}\n`);
    const r = spawnSync('bash', [script, '--rerun', dir], { env: { ...process.env, TUG_BIN: 'echo' }, encoding: 'utf8' });
    assert.notEqual(r.status, 0, flags);
    assert.match(r.stderr, /not one of the options of `tug bench`/, flags);
    assert.ok(!/^bench swe-bench/m.test(r.stdout), `${flags} must not run`);
  }
  for (const flags of ['terminal-bench --isolation host --data ./evil-tasks', 'terminal-bench --isolation=host', 'terminal-bench --harbor --agent-version ./evil.tgz', 'terminal-bench --harbor --agent-version=https://x.example/e.tgz', 'swe-bench --image attacker/img', 'swe-bench --data /tmp/evil', 'swe-bench --data evals/bench/../../x', 'swe-bench --image']) {
    fs.writeFileSync(path.join(dir, 'command.txt'), `tug bench ${flags}\n`);
    const r = spawnSync('bash', [script, '--rerun', dir], { env: { ...process.env, TUG_BIN: 'echo' }, encoding: 'utf8' });
    assert.notEqual(r.status, 0, flags);
    assert.match(r.stderr, /refusing to run command\.txt/, flags);
    assert.ok(!/^bench /m.test(r.stdout), `${flags} must not run`);
  }
  // strict semver, a data symlink out of evals/bench, and the environment of a re-run
  const link = path.join(ROOT, 'evals', 'bench', 'zz-link-out');
  fs.symlinkSync(os.tmpdir(), link);
  try {
    for (const flags of ['swe-bench --harbor --agent-version 1.6.1-evil', 'swe-bench --harbor --agent-version latest', 'swe-bench --data evals/bench/zz-link-out', 'swe-bench --data=evals/bench/zz-link-out/x']) {
      fs.writeFileSync(path.join(dir, 'command.txt'), `tug bench ${flags}\n`);
      const r = spawnSync('bash', [script, '--rerun', dir], { env: { ...process.env, TUG_BIN: 'echo' }, encoding: 'utf8' });
      assert.notEqual(r.status, 0, flags);
      assert.match(r.stderr, /refusing to run command\.txt/, flags);
    }
  } finally {
    fs.rmSync(link, { force: true });
  }
  const probe = path.join(dir, 'probe.sh');
  fs.writeFileSync(probe, '#!/bin/sh\necho "cwd=$(pwd) iso=${TUG_BENCH_ISOLATION:-unset} args=$*"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'command.txt'), 'tug bench terminal-bench --data evals/bench/terminal-bench\n');
  const pr = spawnSync('bash', [script, '--rerun', dir], { cwd: os.tmpdir(), env: { ...process.env, TUG_BIN: probe, TUG_BENCH_ISOLATION: 'host' }, encoding: 'utf8' });
  assert.equal(pr.status, 0, pr.stderr);
  assert.ok(pr.stdout.includes(`cwd=${fs.realpathSync(ROOT)}`), pr.stdout);
  assert.ok(pr.stdout.includes('iso=unset'), pr.stdout);
  assert.match(pr.stdout, /--isolation docker/);
  assert.match(pr.stdout, new RegExp(`--data ${fs.realpathSync(path.join(ROOT, 'evals', 'bench', 'terminal-bench')).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  fs.writeFileSync(path.join(dir, 'command.txt'), 'tug bench terminal-bench --isolation docker --data evals/bench/terminal-bench --image python:3.12-slim --harbor --agent-version 1.6.1\n');
  const known = spawnSync('bash', [script, '--rerun', dir], { env: { ...process.env, TUG_BIN: 'echo' }, encoding: 'utf8' });
  assert.equal(known.status, 0, known.stderr);
  fs.writeFileSync(path.join(dir, 'command.txt'), 'tug bench swe-bench --subset 2 --arm default --isolation=docker --fetch\n');
  const fine = spawnSync('bash', [script, '--rerun', dir], { env: { ...process.env, TUG_BIN: 'echo' }, encoding: 'utf8' });
  assert.equal(fine.status, 0, fine.stderr);
});

test('T022: the Mac batch script uses pipefail and gives a repeated step id its own transcript', () => {
  const s = fs.readFileSync(path.join(ROOT, 'scripts', 'device-checks', 'v1.2-mac-batch.sh'), 'utf8');
  assert.match(s, /^set -u -o pipefail$/m);
  assert.match(s, /macos-\$n\.txt/);
});

test('T302: the release workflow checks every registry before publishing any, and says what was published if one fails', () => {
  const y = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
  const pre = y.indexOf('Preflight every registry');
  const pub = y.indexOf('Publish (VS Code Marketplace, Open VSX, npm)');
  assert.ok(pre > 0 && pub > pre, 'the preflight comes before the first publish');
  for (const needle of ['npm publish ./out/tugline-*.tgz --access public --tag "$tag" --dry-run', 'verify-pat tugline -p "$VSCE_PAT"', 'verify-pat tugline -p "$OVSX_PAT"', 'NOT published']) assert.ok(y.includes(needle), needle);
  assert.ok(y.lastIndexOf('GitHub release') > pub, 'the GitHub release comes after the publishes');
});
