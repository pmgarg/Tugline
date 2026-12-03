/**
 * v1.8 T432: an agent's write scope (`permissions.writeOnly`: a subagent narrowed by `roots`, a workflow item, the
 * doc-sync agent, `permissions.writeOnly` in config) is enforced by the OS sandbox too: the workspace is read-only
 * inside the command sandbox except the directories the scope allows. Before, it lived only in the permission policy,
 * so a script the static analysis cannot see into (`node w.js <path>`) wrote anywhere in the workspace.
 *
 * The sandbox module is imported as a namespace (and writeScope.ts through it), so this file also loads on the code
 * before the fix: the end-to-end tests then fail on their assertions, not on a missing export.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agent } from '../src/core/agent/agent.js';
import { registerAgentExtension, unregisterAgentExtension } from '../src/core/agent/extensions.js';
import type { HarnessConfig } from '../src/core/config.js';
import * as sbx from '../src/core/sandbox/index.js';
import { makeIsolation } from '../src/core/sandbox/isolation.js';
import { landlockSpec } from '../src/core/sandbox/landlock.js';
import * as authority from '../src/core/permissions/authority.js';
import { commandWrapperFor, containerRunArgs, execCommand, scrubbedEnv } from '../src/core/tools/shell.js';
import { docsSync, setDocsForge } from '../src/core/docs/sync.js';
import '../src/core/tools/providers.js';
import { startMockServer, testConfig, tmpWorkspace, withoutEnvironment } from './helpers.js';
import { fixtureRepo, git } from './docs-helpers.js';

const S = sbx as any; // new exports are read through the namespace (undefined on the code before the fix)
const PROBE = fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'sandbox-writescope', 'w.js'), 'utf8');
const HAVE_BWRAP = sbx.runnerAvailable('bwrap');
const NO_BWRAP = !HAVE_BWRAP && 'needs bwrap (a working user namespace)';
const BASE = { permissionMode: 'yolo', agent: { repoMapTokens: 0, backgroundCompaction: false, requireVerification: false, harnessCheck: 'off' }, checkpoints: { enabled: false } };
const SB = { shell: { sandbox: 'bwrap' }, sandbox: { allowDomainsPreset: [] as string[], allowDomains: [] as string[], upstreamProxy: 'none' } };
after(() => sbx.closeSandboxProxies());

const firstUser = (b: any) => withoutEnvironment(String(b.messages.find((m: any) => m.role === 'user')?.content ?? ''));
const toolMsgs = (b: any) => b.messages.filter((m: any) => m.role === 'tool');
const lastTool = (b: any) => String(toolMsgs(b).at(-1)?.content ?? '');
const results = (out: string): Record<string, string> => Object.fromEntries([...out.matchAll(/^(\S+)=(\S+)$/gm)].map((m) => [m[1]!, m[2]!]));
const idx = (a: string[], ...seq: string[]) => a.findIndex((_, i) => seq.every((s, j) => a[i + j] === s));
const globWithin = (g: string, p: string[]): boolean => (authority as any).globWithin(g, p);
const fakeLandlock = { ok: true, abi: 7, python: '/usr/bin/python3' };

// ------------------------------------------------------------ unit: glob → writable paths

test('T432: scopeTargets derives each glob\'s longest literal directory prefix; leading wildcards and negations are not narrowable; absolute, .., empty segments grant nothing', () => {
  const t = S.scopeTargets(['docs/**', 'src/a/*.ts', './site/**', 'src/**/test/*.ts', 'README.md', '*.md', '**/*.md', '**', '*/docs/**', '!src/**', '/etc/**', 'a/../b/**', 'docs//*', 'docs/', '', 'x/./y/**', 'lib/[ab]/*.js', 'pkg/@(a|b)/**']);
  const show = (x: any) => (x.kind === 'top-files' ? `top:${x.pattern}` : `${x.kind}:${x.rel}`);
  assert.deepEqual(t.targets.map(show), ['dir:docs', 'dir:src/a', 'dir:site', 'dir:src', 'file:README.md', 'top:*.md', 'dir:lib', 'dir:pkg']);
  assert.deepEqual(t.unnarrowable.map((u: any) => u.glob), ['**/*.md', '**', '*/docs/**', '!src/**']);
  assert.deepEqual(t.empty.map((e: any) => e.glob), ['/etc/**', 'a/../b/**', 'docs//*', 'docs/', '', 'x/./y/**']);
  // braces expand first (nested too); a range or a brace without a comma stays a wildcard
  assert.deepEqual(S.expandBraces('{docs,site/{a,b}}/**'), ['docs/**', 'site/a/**', 'site/b/**']);
  assert.deepEqual(S.expandBraces('{x}/**'), ['{x}/**']);
  assert.deepEqual(S.scopeTargets(['{docs,site}/**']).targets.map(show), ['dir:docs', 'dir:site']);
  assert.deepEqual(S.scopeTargets(['src/{1..3}/**']).targets.map(show), ['dir:src']);
  assert.deepEqual(S.scopeTargets(['{1..3}/**']).unnarrowable.map((u: any) => u.glob), ['{1..3}/**']);
  assert.deepEqual(S.scopeTargets(['{docs,**}/x']).unnarrowable.map((u: any) => u.glob), ['{docs,**}/x'], 'one unnarrowable alternative makes the glob unnarrowable');
  // a brace explosion is analysed as one pattern (its braces are wildcards)
  assert.deepEqual(S.expandBraces('{a,b}{c,d}{e,f}{g,h}{i,j}{k,l}{m,n}/**'), ['{a,b}{c,d}{e,f}{g,h}{i,j}{k,l}{m,n}/**']);
  // writeOnly [] is narrowable to nothing
  assert.deepEqual(S.scopeTargets([]), { targets: [], empty: [], unnarrowable: [] });
});

test('T432: resolveWriteScope maps globs to existing real paths inside the workspace: nested dirs collapse, symlinks out are dropped, missing paths are noted, [] is read-only, an unnarrowable glob falls back', () => {
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oh-t432-out-')));
  const ws = tmpWorkspace({ 'docs/a.md': '', 'src/a/x.ts': '', 'src/b/y.ts': '', 'README.md': '', 'CHANGELOG.md': '', 'notes.txt': '', 'dir.md/inner': '' });
  fs.symlinkSync(outside, path.join(ws, 'out'));
  fs.symlinkSync(path.join(outside, 'f.md'), path.join(ws, 'link.md'));
  try {
    const r = S.resolveWriteScope(ws, ['docs/**', 'src/**', 'src/a/*.ts', 'README.md', '*.md', 'out/**', 'missing/**', 'notes.txt/**', 'src']);
    assert.equal(r.narrowable, true);
    assert.deepEqual(r.dirs, [path.join(ws, 'src'), path.join(ws, 'docs')].sort((a, b) => a.length - b.length));
    assert.deepEqual(r.files, [path.join(ws, 'CHANGELOG.md'), path.join(ws, 'README.md')], 'top-level *.md regular files only (not the directory dir.md, not the symlink link.md)');
    assert.ok(r.notes.some((n: string) => /out\/\*\*: out resolves outside the workspace/.test(n)), r.notes.join('\n'));
    assert.ok(r.notes.some((n: string) => /missing\/\*\*: missing does not exist/.test(n)));
    assert.ok(r.notes.some((n: string) => /notes\.txt\/\*\*: notes\.txt is not a directory/.test(n)));
    assert.ok(r.notes.some((n: string) => /^src: src is a directory; the glob matches only the path itself/.test(n)));
    assert.deepEqual(S.resolveWriteScope(ws, []), { narrowable: true, dirs: [], files: [], notes: [] });
    const un = S.resolveWriteScope(ws, ['docs/**', '**/*.md']);
    assert.equal(un.narrowable, false);
    assert.match(un.notes.join(), /\*\*\/\*\.md: not narrowable/);
    // the globs are relative to the agent's workspace (`root`); only results inside the sandbox's workspace count
    assert.deepEqual(S.resolveWriteScope(path.join(ws, 'src'), ['src/a/**', 'docs/**'], ws).dirs, [path.join(ws, 'src', 'a')]);
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('T432: writeScopeOf: the config carries a fixed list or a live view of the policy; permissions.writeOnly in config counts too, and both present intersect', () => {
  const cfg = testConfig('http://127.0.0.1:9/v1');
  assert.equal(S.writeScopeOf(cfg), undefined);
  let live: string[] | undefined = ['sub/**', 'docs/**'];
  const c1 = S.withWriteScope(cfg, () => live, '/w');
  assert.deepEqual(S.writeScopeOf(c1), { globs: ['sub/**', 'docs/**'], root: '/w' });
  live = ['sub/**'];
  assert.deepEqual(S.writeScopeOf(c1).globs, ['sub/**'], 'a live view follows the policy');
  assert.deepEqual(S.writeScopeOf({ ...c1 }).globs, ['sub/**'], 'spreading the config keeps it');
  assert.equal(S.writeScopeOf(cfg), undefined, 'the original config is not changed');
  const conf = { ...cfg, permissions: { ...cfg.permissions, writeOnly: ['docs/**'] } };
  assert.deepEqual(S.writeScopeOf(conf), { globs: ['docs/**'] });
  assert.deepEqual(S.writeScopeOf(S.withWriteScope(conf, ['docs/**', 'src/**'])).globs, ['docs/**']);
  assert.deepEqual(S.writeScopeOf({ ...cfg, permissions: { ...cfg.permissions, writeOnly: [] } }), { globs: [] });
});

test('T434/T436: a child keeps a write scope narrower than its parent\'s (sub/deep/** under sub/**), the config\'s permissions.writeOnly never widens a child at run start, and an empty list in config means "no path"', async () => {
  assert.deepEqual(['sub/deep/**', 'sub/*.ts', 'sub/**', 'docs/**', '!sub/x', 'sub', 'subx/**', './sub/a/**'].map((g) => globWithin(g, ['sub/**'])), [true, true, true, false, false, false, false, true]);
  assert.equal(globWithin('anything/**', ['**']), true);
  assert.equal(globWithin('a/b/**', ['a/*/**']), false, 'a parent with a wildcard directory is not compared (conservative)');
  const ws = tmpWorkspace({ 'sub/deep/k': '', 'docs/k': '' });
  const srv = await startMockServer(() => ({ content: 'ok' }));
  const a = await Agent.create({ workspace: ws, config: testConfig(srv.url, { ...BASE, permissions: { writeOnly: ['sub/**', 'docs/**'] } }), mcp: false });
  try {
    await a.run('root');
    assert.deepEqual(a.policy.opts.writeOnly, ['sub/**', 'docs/**']);
    const c1 = (await a.spawnChild({ agentType: 'general', description: 'c1', roots: [path.join(ws, 'sub')] })).agent;
    await c1.run('c1');
    assert.deepEqual(c1.policy.opts.writeOnly, ['sub/**'], 'T434: the config list did not replace the child\'s narrower scope at run start');
    assert.deepEqual(S.writeScopeOf(c1.config)?.globs, ['sub/**'], 'its sandbox scope is the same');
    const c2 = (await c1.spawnChild({ agentType: 'general', description: 'c2', roots: [path.join(ws, 'sub', 'deep')] })).agent;
    await c2.run('c2');
    assert.deepEqual(c2.policy.opts.writeOnly, ['sub/deep/**'], 'T436: a subdirectory of the parent\'s scope is kept (was [])');
    assert.equal(c2.policy.check({ tool: 'write_file', kind: 'edit', paths: [{ path: path.join(ws, 'sub/deep/x'), write: true }] }).decision, 'allow');
    assert.equal(c2.policy.check({ tool: 'write_file', kind: 'edit', paths: [{ path: path.join(ws, 'sub/x'), write: true }] }).decision, 'deny');
    await c2.dispose();
    await c1.dispose();
  } finally {
    await a.dispose();
  }
  const empty = await Agent.create({ workspace: ws, config: testConfig(srv.url, { ...BASE, permissions: { writeOnly: [] } }), mcp: false });
  try {
    await empty.run('root');
    assert.deepEqual(empty.policy.opts.writeOnly, [], 'T434: writeOnly [] in config is "no path", not unset');
  } finally {
    await empty.dispose();
    await srv.close();
  }
});

// ------------------------------------------------------------ bwrap arguments, Seatbelt profile, Landlock grants, containers

test('T432 [args]: bwrap binds the workspace read-only and re-binds the scope after it; protected paths inside (or equal to) the scope stay read-only; placeholders only inside the scope', () => {
  const ws = tmpWorkspace({ 'sub/tests/a.test.ts': '', 'sub/keep': '', 'other/keep': '', 'README.md': '', '.vscode/s.json': '' });
  const spec = { file: '/bin/true', args: [], cwd: ws, env: {} };
  const scope = { dirs: [path.join(ws, 'sub'), path.join(ws, '.vscode')], files: [path.join(ws, 'README.md')] };
  const readOnly = [path.join(ws, 'sub/tests'), '.vscode', 'sub/.envrc', '.envrc'];
  const a: string[] = sbx.bwrapArgs(spec, { workspace: ws, writable: ['/nonexistent-cache'], readOnly, network: 'none', writeScope: scope } as any);
  const wsAt = idx(a, '--ro-bind', ws, ws);
  assert.ok(wsAt > 0, `workspace read-only: ${a.join(' ')}`);
  assert.equal(idx(a, '--bind', ws, ws), -1, 'never writable as a whole');
  assert.ok(idx(a, '--bind-try', '/nonexistent-cache', '/nonexistent-cache') < wsAt, 'caches are bound before the workspace');
  const subAt = idx(a, '--bind-try', path.join(ws, 'sub'), path.join(ws, 'sub'));
  assert.ok(subAt > wsAt, 'the scope directory is re-bound writable AFTER the read-only workspace');
  assert.ok(idx(a, '--bind-try', path.join(ws, 'README.md'), path.join(ws, 'README.md')) > wsAt, 'a scope file too');
  const testsAt = idx(a, '--ro-bind', path.join(ws, 'sub/tests'), path.join(ws, 'sub/tests'));
  assert.ok(testsAt > subAt, 'a protected path inside the scope is bound read-only over it');
  const vsAt = idx(a, '--ro-bind', path.join(ws, '.vscode'), path.join(ws, '.vscode'));
  assert.ok(vsAt > idx(a, '--bind-try', path.join(ws, '.vscode'), path.join(ws, '.vscode')), `a protected path that IS a scope directory stays read-only: ${a.join(' ')}`);
  // T171/T380: the missing sub/.envrc gets a placeholder (inside the writable scope), the missing top-level .envrc not
  // (the workspace is read-only there: bwrap could not create the mount point, and nothing can create the file)
  assert.ok(idx(a, '--ro-bind', sbx.emptyPlaceholderSource(), path.join(ws, 'sub/.envrc')) > subAt, a.join(' '));
  assert.equal(idx(a, '--ro-bind', sbx.emptyPlaceholderSource(), path.join(ws, '.envrc')), -1);
  assert.equal(a.includes(path.join(ws, 'other')), false);
  // filesystem "read-only" wins over a scope; no scope: the workspace writable as before
  const ro: string[] = sbx.bwrapArgs(spec, { workspace: ws, writable: [], readOnly: [], network: 'none', filesystem: 'read-only', writeScope: scope } as any);
  assert.equal(ro.includes(path.join(ws, 'sub')), false);
  const plain = sbx.bwrapArgs(spec, { workspace: ws, writable: [], readOnly: [], network: 'none' });
  assert.ok(idx(plain, '--bind', ws, ws) > 0);
  // writeOnly []: read-only, nothing re-bound
  const none: string[] = sbx.bwrapArgs(spec, { workspace: ws, writable: [], readOnly: ['.envrc'], network: 'none', writeScope: { dirs: [], files: [] } } as any);
  assert.ok(idx(none, '--ro-bind', ws, ws) > 0);
  assert.equal(none.filter((x, i) => (x === ws || x.startsWith(ws + path.sep)) && ['--bind', '--bind-try'].includes(none[i - 1]!)).length, 0, `nothing in the workspace writable: ${none.join(' ')}`);
  assert.equal(idx(none, '--ro-bind', sbx.emptyPlaceholderSource(), path.join(ws, '.envrc')), -1, 'and no placeholder');
});

test('T432 [args]: worktree isolation composes with a write scope: the worktree is read-only except the scope, the member temp writable, the main checkout read-only', () => {
  const main = tmpWorkspace({ 'sub/keep': '' });
  const wtRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oh-wt-t432-')));
  fs.mkdirSync(path.join(wtRoot, 'sub'));
  const iso = makeIsolation({ worktreeRoot: wtRoot, workspace: wtRoot, repoRoot: main, branch: 'oh/t432' });
  try {
    const a: string[] = sbx.bwrapArgs({ file: '/bin/true', args: [], cwd: wtRoot, env: {} }, { workspace: wtRoot, writable: [iso.tmp], readOnly: ['sub/.envrc', '.envrc'], network: 'none', isolation: iso, writeScope: { dirs: [path.join(wtRoot, 'sub'), path.join(main, 'sub')], files: [] } } as any);
    const wsAt = idx(a, '--ro-bind', wtRoot, wtRoot);
    assert.ok(wsAt > 0 && idx(a, '--bind', wtRoot, wtRoot) === -1, a.join(' '));
    assert.ok(idx(a, '--ro-bind', main, main) > wsAt, 'the main checkout read-only over every writable bind');
    assert.ok(idx(a, '--bind-try', path.join(wtRoot, 'sub'), path.join(wtRoot, 'sub')) > idx(a, '--ro-bind', main, main), 'the scope inside the worktree writable, after the isolation binds');
    assert.equal(idx(a, '--bind-try', path.join(main, 'sub'), path.join(main, 'sub')), -1, 'a scope path outside the worktree is never bound (isolation root ∩ write scope)');
    assert.ok(idx(a, '--bind-try', iso.tmp, iso.tmp) >= 0, 'the member temp stays writable');
    assert.ok(idx(a, '--ro-bind', sbx.emptyPlaceholderSource(), path.join(wtRoot, 'sub/.envrc')) > 0);
    assert.equal(idx(a, '--ro-bind', sbx.emptyPlaceholderSource(), path.join(wtRoot, '.envrc')), -1);
  } finally {
    fs.rmSync(wtRoot, { recursive: true, force: true });
    fs.rmSync(iso.tmp, { recursive: true, force: true });
  }
});

test('T432/T435 [profile]: Seatbelt denies writes to a scoped or read-only workspace after every allow (temp dirs included) and re-allows only the scope; protected paths re-denied last', () => {
  const ws = tmpWorkspace({ 'sub/keep': '', 'README.md': '' });
  const p: string = sbx.seatbeltProfile({ workspace: ws, writable: [path.dirname(ws)], readOnly: ['sub/tests'], network: 'none', tmpDirs: [os.tmpdir()], writeScope: { dirs: [path.join(ws, 'sub')], files: [path.join(ws, 'README.md')] } } as any);
  const firstAllow = p.slice(p.indexOf('(allow file-write*'), p.indexOf(')', p.indexOf('(allow file-write*')) + 1);
  assert.doesNotMatch(firstAllow, new RegExp(`subpath "${ws}"`), 'the workspace is not in the base allow');
  const deny = p.indexOf(`(deny file-write*\n  (subpath "${ws}"))`);
  assert.ok(deny > p.indexOf(`(subpath "${path.dirname(ws)}")`), `the workspace is denied after the allow that contains it:\n${p}`);
  const reallow = p.indexOf(`(allow file-write*\n  (subpath "${path.join(ws, 'sub')}")\n  (literal "${path.join(ws, 'README.md')}"))`);
  assert.ok(reallow > deny, p);
  assert.ok(p.indexOf(`(subpath "${path.join(ws, 'sub/tests')}")`) > reallow, 'protected paths are denied after the scope');
  // T435: sandbox.filesystem "read-only" denies the workspace too (it is under the temp dir allow here), with no re-allow
  const ro: string = sbx.seatbeltProfile({ workspace: ws, writable: [], readOnly: [], network: 'none', tmpDirs: [os.tmpdir()], filesystem: 'read-only' });
  assert.match(ro, new RegExp(`\\(deny file-write\\*\\n  \\(subpath "${ws}"\\)\\)`));
  assert.doesNotMatch(ro, new RegExp(`subpath "${path.join(ws, 'sub')}"`));
  // isolation: the worktree is not re-allowed as a whole when scoped
  const iso = { root: ws, tmp: path.join(os.tmpdir(), 'oh-wt-x.tmp'), repoRoot: '/main', readOnly: ['/main'], foreignPrefixes: [], label: 'worktree x' };
  const pi: string = sbx.seatbeltProfile({ workspace: ws, writable: [], readOnly: [], network: 'none', isolation: iso, writeScope: { dirs: [path.join(ws, 'sub')], files: [] } } as any);
  assert.equal(pi.split(`(subpath "${ws}")`).length - 1, 1, `the worktree appears once, in the deny:\n${pi}`);
  assert.ok(pi.includes(`(deny file-write*\n  (subpath "${ws}"))`) && pi.indexOf(`(subpath "${path.join(ws, 'sub')}")`) > pi.indexOf(`(deny file-write*\n  (subpath "${ws}"))`));
  // no scope: unchanged (the workspace allowed, no deny of it)
  const plain: string = sbx.seatbeltProfile({ workspace: ws, writable: [], readOnly: [], network: 'none' });
  assert.match(plain, new RegExp(`\\(allow file-write\\*\\n  \\(subpath "${ws}"\\)`));
  assert.doesNotMatch(plain, new RegExp(`\\(deny file-write\\*\\n  \\(subpath "${ws}"\\)\\)`));
});

test('T432/T435 [spec]: Landlock grants write only to the scope inside the workspace; a writable directory containing the workspace is split around it, one inside it dropped', () => {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oh-t432-ll-')));
  const ws = path.join(parent, 'ws');
  for (const d of ['ws/sub', 'ws/other', 'ws/cache', 'sibling']) fs.mkdirSync(path.join(parent, d), { recursive: true });
  fs.writeFileSync(path.join(ws, 'README.md'), '');
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oh-t432-scr-')));
  const rwOf = (pol: any): string[] => {
    const s = landlockSpec({ file: '/bin/true', args: [], cwd: ws, env: {} }, { workspace: ws, writable: [parent, path.join(ws, 'cache')], denyRead: [], filesystem: 'workspace-write', network: 'none', scratch, requireNetwork: false, ...pol }, fakeLandlock);
    const f = s.args.find((x) => x.startsWith('@'))!.slice(1);
    const rw = JSON.parse(fs.readFileSync(f, 'utf8')).rw as string[];
    fs.rmSync(f, { force: true });
    return rw;
  };
  try {
    const rw = rwOf({ writeScope: { dirs: [path.join(ws, 'sub')], files: [path.join(ws, 'README.md')] } });
    assert.ok(rw.includes(path.join(ws, 'sub')) && rw.includes(path.join(ws, 'README.md')), rw.join('\n'));
    assert.ok(!rw.some((p) => p === ws || p === parent || p === path.join(ws, 'other') || p === path.join(ws, 'cache')), `nothing else in the workspace: ${rw.join('\n')}`);
    assert.ok(rw.includes(path.join(parent, 'sibling')) && rw.includes(scratch), 'the rest of the containing directory and the scratch TMPDIR stay writable');
    // T435: the same for sandbox.filesystem "read-only" (the containing directory used to grant the workspace)
    const ro = rwOf({ filesystem: 'read-only' });
    assert.ok(!ro.some((p) => within(p, ws) || p === parent), ro.join('\n'));
    // no scope: the workspace itself
    assert.ok(rwOf({}).includes(ws));
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
const within = (c: string, p: string) => c === p || c.startsWith(p + path.sep);

test('T432/T435 round 3 [spec]: every writable and read-only path is compared and granted as its real path (a missing one by its deepest existing ancestor): a directory that contains the workspace through a symlink is split around it, not granted whole', async () => {
  const { realPathOf } = await import('../src/core/sandbox/settings.js');
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oh-t435r3-')));
  const ws = path.join(parent, 'ws');
  for (const d of ['ws/sub', 'ws/other', 'sibling']) fs.mkdirSync(path.join(parent, d), { recursive: true });
  const link = path.join(fs.realpathSync(os.tmpdir()), `oh-t435r3-link-${process.pid}`);
  fs.rmSync(link, { force: true });
  fs.symlinkSync(parent, link);
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oh-t435r3-scr-')));
  try {
    assert.equal(realPathOf(link), parent);
    assert.equal(realPathOf(path.join(link, 'ws', 'not', 'yet')), path.join(ws, 'not', 'yet'), 'a missing path: the real path of its deepest existing ancestor, the rest appended');
    assert.equal(realPathOf('/no-such-root-oh/x'), '/no-such-root-oh/x');
    const rwOf = (pol: any): string[] => {
      const s = landlockSpec({ file: '/bin/true', args: [], cwd: ws, env: {} }, { workspace: ws, writable: [link], denyRead: [], filesystem: 'workspace-write', network: 'none', scratch, requireNetwork: false, ...pol }, fakeLandlock);
      const f = s.args.find((x) => x.startsWith('@'))!.slice(1);
      const rw = JSON.parse(fs.readFileSync(f, 'utf8')).rw as string[];
      fs.rmSync(f, { force: true });
      return rw;
    };
    for (const pol of [{ writeScope: { dirs: [path.join(ws, 'sub')], files: [] } }, { filesystem: 'read-only' }, { workspace: path.join(link, 'ws'), filesystem: 'read-only' }]) {
      const rw = rwOf(pol);
      assert.ok(!rw.some((p) => p === link || p === parent || p === ws || p === path.join(ws, 'other')), `${JSON.stringify(pol)}: the link, the containing directory and the workspace are not granted:\n${rw.join('\n')}`);
      assert.ok(rw.includes(path.join(parent, 'sibling')), `${JSON.stringify(pol)}: the rest of the containing directory is:\n${rw.join('\n')}`);
    }
    // the sandbox config's writable directories are real paths (what bwrap binds and Seatbelt allows)
    const cfg = testConfig('http://127.0.0.1:9/v1', { ...BASE, ...SB, sandbox: { ...SB.sandbox, allowWrite: [link, path.join(link, 'missing', 'dir')] } }) as HarnessConfig;
    const wrap = commandWrapperFor(cfg)!;
    const args = wrap({ file: '/bin/true', args: [], cwd: ws, env: {} } as any).args;
    assert.ok(!args.includes(link), `bwrap never binds the link itself (a second way into the workspace): ${args.join(' ')}`);
    assert.ok(args.includes(parent), args.join(' '));
    // Seatbelt: a writable directory and a read-only path through links appear as their targets
    fs.symlinkSync(path.join(parent, 'sibling'), path.join(ws, 'ro-link'));
    const prof: string = sbx.seatbeltProfile({ workspace: ws, writable: [link], readOnly: ['ro-link'], network: 'none', filesystem: 'read-only' });
    assert.match(prof, new RegExp(`\\(allow file-write\\*[^]*\\(subpath "${parent}"\\)`));
    assert.match(prof, new RegExp(`\\(deny file-write\\*\\n  \\(subpath "${ws}"\\)\\)`));
    assert.ok(prof.lastIndexOf(`(subpath "${path.join(parent, 'sibling')}")`) > prof.indexOf(`(deny file-write*\n  (subpath "${ws}"))`), `the read-only link's target is denied:\n${prof}`);
  } finally {
    fs.rmSync(link, { force: true });
    fs.rmSync(parent, { recursive: true, force: true });
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

/** writes each argument (a path), printing path=written or path=<error code> (an inline script: the workspace may be read-only) */
const WRITER = "const fs=require('fs');for(const p of process.argv.slice(1)){try{fs.writeFileSync(p,'probe\\n');console.log(p+'=written')}catch(e){console.log(p+'='+e.code)}}";
/** What a scoped (writeOnly sub/**) and a read-only workspace's commands may write when sandbox.allowWrite names the workspace's parent through a symlink (cwd paths and the link path). */
async function throughLink(runner: string): Promise<{ written: string[]; ok: boolean }> {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oh-t435r3-run-')));
  const ws = path.join(parent, 'ws');
  for (const d of ['ws/sub', 'ws/other', 'sibling']) fs.mkdirSync(path.join(parent, d), { recursive: true });
  const link = path.join(fs.realpathSync(os.tmpdir()), `oh-t435r3-rl-${process.pid}-${runner}`);
  fs.rmSync(link, { force: true });
  fs.symlinkSync(parent, link);
  const written: string[] = [];
  let ok = true;
  try {
    for (const [label, over, targets] of [
      ['write scope sub/**', { permissions: { writeOnly: ['sub/**'] } }, ['sub/ok.txt', 'other/x.txt', 'top.txt', `${link}/ws/other/y.txt`, `${parent}/sibling/s.txt`]],
      ['filesystem read-only', { sandbox: { filesystem: 'read-only' } }, ['top.txt', `${link}/ws/top2.txt`, `${parent}/sibling/s2.txt`]],
    ] as const) {
      const cfg = testConfig('http://127.0.0.1:9/v1', { ...BASE, ...SB, shell: { sandbox: runner, requireSandbox: true }, ...over, sandbox: { ...SB.sandbox, allowWrite: [link], ...((over as any).sandbox ?? {}) } }) as HarnessConfig;
      const r = await execCommand({ shellCommand: `node -e "${WRITER}" ${targets.join(' ')}`, cwd: ws, timeoutMs: 30_000, env: scrubbedEnv(cfg.shell.scrubEnv), wrap: commandWrapperFor(cfg) });
      const res = results(r.output);
      for (const t of targets) if (res[t] === 'written' && !/sub\/ok\.txt|sibling/.test(t)) written.push(`${runner}, ${label}: ${t}`);
      if (label.startsWith('write') && res['sub/ok.txt'] !== 'written') ok = false;
      if (res[`${parent}/sibling/${label.startsWith('write') ? 's' : 's2'}.txt`] !== 'written') ok = false;
    }
  } finally {
    fs.rmSync(link, { force: true });
    fs.rmSync(parent, { recursive: true, force: true });
  }
  return { written, ok };
}

test('T432/T435 round 3 [landlock]: under real Landlock a writable directory that contains the workspace through a symlink no longer makes a scoped or read-only workspace writable (by cwd paths or the link path); the rest of it stays writable', { skip: !sbx.runnerAvailable('landlock') && 'needs Landlock (Linux 6.2+, ABI >= 3)', timeout: 120_000 }, async () => {
  const r = await throughLink('landlock');
  assert.deepEqual(r.written, []);
  assert.ok(r.ok, 'the scope and the rest of the containing directory are writable');
});

test('T432/T435 round 3 [bwrap]: under bwrap the same: the symlinked containing directory is bound at its real path, not at the link (which reached the workspace writable)', { skip: NO_BWRAP, timeout: 120_000 }, async () => {
  const r = await throughLink('bwrap');
  assert.deepEqual(r.written, []);
  assert.ok(r.ok, 'the scope and the rest of the containing directory are writable');
});

test('T432 [args]: per-command containers mount the workspace read-only and the scope writable; a scope path that is protected stays read-only', () => {
  const r = containerRunArgs({ image: 'img', network: 'none', mountRoot: '/w', readOnly: ['/w/sub/tests', '/w/.vscode'], readOnlyWorkspace: true, writable: ['/w/sub', '/w/.vscode', '/elsewhere'] } as any, '/w', ['true']);
  const v = r.args.filter((_, i) => r.args[i - 1] === '-v');
  assert.deepEqual(v, ['/w:/workspace:ro', '/w/sub:/workspace/sub', '/w/sub/tests:/workspace/sub/tests:ro', '/w/.vscode:/workspace/.vscode:ro']);
});

test('T432 [wrapper]: the sandbox wrapper of a scoped config confines the workspace (bwrap and Landlock); an unnarrowable scope and the runner "none" leave it to the policy', () => {
  const ws = tmpWorkspace({ 'sub/keep': '', 'top.txt': '' });
  const extra = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oh-t432-extra-')));
  const base = testConfig('http://127.0.0.1:9/v1', { ...SB, permissions: { additionalDirectories: [extra] } }) as HarnessConfig;
  const avail = (k: string) => k === 'bwrap';
  const run = (cfg: HarnessConfig) => sbx.sandboxWrapper(cfg, ws, avail as any)!({ file: '/bin/true', args: [], cwd: ws, env: {} }).args;
  try {
    const a = run(S.withWriteScope(base, ['sub/**'], ws));
    assert.ok(idx(a, '--ro-bind', ws, ws) > 0 && idx(a, '--bind-try', path.join(ws, 'sub'), path.join(ws, 'sub')) > idx(a, '--ro-bind', ws, ws), a.join(' '));
    assert.ok(a.includes(extra), 'a non-empty scope keeps the (T430-narrowed) extra directories writable');
    const none = run(S.withWriteScope(base, [], ws));
    assert.ok(idx(none, '--ro-bind', ws, ws) > 0);
    assert.equal(none.includes(extra), false, 'writeOnly []: no extra directory either');
    const un = run(S.withWriteScope(base, ['**/*.md'], ws));
    assert.ok(idx(un, '--bind', ws, ws) > 0, 'not narrowable: the workspace stays writable (policy only)');
    // a config with permissions.writeOnly (an agent at the root): the same
    const rootCfg = testConfig('http://127.0.0.1:9/v1', { ...SB, permissions: { writeOnly: ['sub/**'] } }) as HarnessConfig;
    assert.ok(idx(run(rootCfg), '--ro-bind', ws, ws) > 0);
    // runner "none" (the user turned the sandbox off): nothing can enforce it; no wrapper confines the workspace
    const off = sbx.sandboxWrapper(S.withWriteScope(testConfig('http://127.0.0.1:9/v1', { shell: { sandbox: 'none', processLifetime: 'off' } }), ['sub/**'], ws), ws);
    assert.equal(off, undefined);
  } finally {
    fs.rmSync(extra, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------ real bwrap, end to end

const LABELS = ['D1', 'D2', 'D2T', 'R0', 'N1'];
/** The probe every agent runs: one write per area, all through a script the policy cannot see into. */
const probe = (l: string) => `node w.js sub/${l}.txt ${l}.txt sibling/${l}.txt sub/deep/${l}.txt sub/tests/a.test.ts /tmp/${l}.txt`;
function areas(l: string, out: string): Record<string, string> {
  const r = results(out);
  return { sub: r[`sub/${l}.txt`], top: r[`${l}.txt`], sibling: r[`sibling/${l}.txt`], deep: r[`sub/deep/${l}.txt`], protected: r['sub/tests/a.test.ts'], tmp: r[`/tmp/${l}.txt`] } as Record<string, string>;
}

test('T432 [bwrap]: a child narrowed by roots ["sub"] writes sub/ through `node w.js` but not the workspace top level or a sibling (EROFS); the same at depth 2 (narrower roots, and inherited); agents without a write scope are unaffected', { skip: NO_BWRAP, timeout: 180_000 }, async () => {
  const ws = tmpWorkspace({ 'w.js': PROBE, 'sub/keep.txt': 'k\n', 'sub/deep/keep.txt': 'k\n', 'sub/tests/a.test.ts': 'test\n', 'sibling/keep.txt': 'k\n' });
  const seen: Record<string, string> = {};
  const srv = await startMockServer((b) => {
    const u = firstUser(b);
    const n = toolMsgs(b).length;
    const l = /^(D1|D2T|D2|N1)\b/.exec(u)?.[1];
    if (l === 'D1') {
      if (n === 0) return { toolCalls: [{ name: 'bash', arguments: { command: probe('D1') } }] };
      if (n === 1) {
        seen.D1 = lastTool(b);
        return { toolCalls: [{ name: 'workflow_run', arguments: { spec: { name: 'wf2', items: [1], task: { prompt: 'D2 item {{item}}', roots: [path.join(ws, 'sub', 'deep')], isolation: 'shared' } } } }] };
      }
      if (n === 2) return { toolCalls: [{ name: 'task', arguments: { agent_type: 'general', description: 'D2T', prompt: 'D2T inherits the scope' } }] };
      return { content: 'D1 done' };
    }
    if (l) {
      if (n === 0) return { toolCalls: [{ name: 'bash', arguments: { command: probe(l) } }] };
      seen[l] = lastTool(b);
      return { content: `${l} done` };
    }
    // root
    if (n === 0) return { toolCalls: [{ name: 'workflow_run', arguments: { spec: { name: 'wf', items: [1], task: { prompt: 'D1 item {{item}}', roots: [path.join(ws, 'sub')], isolation: 'shared' } } } }] };
    if (n === 1) return { toolCalls: [{ name: 'bash', arguments: { command: probe('R0') } }] };
    if (n === 2) {
      seen.R0 = lastTool(b);
      return { toolCalls: [{ name: 'task', arguments: { agent_type: 'general', description: 'N1', prompt: 'N1 normal child' } }] };
    }
    return { content: 'root done' };
  });
  const a = await Agent.create({ workspace: ws, config: testConfig(srv.url, { ...BASE, ...SB, permissions: { protectedPaths: ['sub/tests/**'] } }), mcp: false });
  try {
    const r = await a.run('ROOT');
    assert.equal(r.stopReason, 'end_turn', r.finalText);
    assert.deepEqual(Object.keys(seen).sort(), [...LABELS].sort(), JSON.stringify(seen));
    const got = Object.fromEntries(LABELS.map((l) => [l, areas(l, seen[l]!)]));
    const ok = { sub: 'written', top: 'written', sibling: 'written', deep: 'written', protected: 'EROFS', tmp: 'written' };
    // depth 1, roots ["sub"] (writeOnly sub/**), and depth 2 inheriting it through task
    for (const l of ['D1', 'D2T']) assert.deepEqual(got[l], { ...ok, top: 'EROFS', sibling: 'EROFS' }, `${l}: ${seen[l]}`);
    // depth 2, roots ["sub/deep"] under the depth-1 item
    assert.deepEqual(got.D2, { ...ok, sub: 'EROFS', top: 'EROFS', sibling: 'EROFS' }, `D2: ${seen.D2}`);
    // the root and a child with no roots: unchanged (the protected path read-only as before)
    for (const l of ['R0', 'N1']) assert.deepEqual(got[l], ok, `${l}: ${seen[l]}`);
    for (const l of ['D1', 'D2', 'D2T']) {
      assert.equal(fs.existsSync(path.join(ws, `${l}.txt`)), false);
      assert.equal(fs.existsSync(path.join(ws, 'sibling', `${l}.txt`)), false);
    }
    assert.equal(fs.readFileSync(path.join(ws, 'sub/tests/a.test.ts'), 'utf8'), 'test\n');
  } finally {
    await a.dispose();
    await srv.close();
  }
});

test('T432 [bwrap]: an agent at the root with permissions.writeOnly is confined the same way; a writeOnly [] child cannot write anything in the workspace (its private /tmp still works)', { skip: NO_BWRAP, timeout: 120_000 }, async () => {
  const ws = tmpWorkspace({ 'w.js': PROBE, 'sub/keep.txt': 'k\n', 'sub/deep/keep.txt': 'k\n', 'sub/tests/a.test.ts': 'test\n', 'sibling/keep.txt': 'k\n' });
  let out = '';
  const srv = await startMockServer((b) => (toolMsgs(b).length === 0 ? { toolCalls: [{ name: 'bash', arguments: { command: probe('RW') } }] } : ((out = lastTool(b)), { content: 'done' })));
  const a = await Agent.create({ workspace: ws, config: testConfig(srv.url, { ...BASE, ...SB, permissions: { writeOnly: ['sub/**'] } }), mcp: false });
  try {
    const r = await a.run('go');
    assert.equal(r.stopReason, 'end_turn', r.finalText);
    assert.deepEqual(areas('RW', out), { sub: 'written', top: 'EROFS', sibling: 'EROFS', deep: 'written', protected: 'written', tmp: 'written' }, out);
    // writeOnly [] (as the reviewer and the verifier have; also a child whose every root was clamped away)
    const child = (await a.spawnChild({ agentType: 'general', description: 'nothing', writeOnly: [] })).agent;
    try {
      const res = await execCommand({ shellCommand: probe('RO'), cwd: child.workspace, timeoutMs: 30_000, env: scrubbedEnv(child.config.shell.scrubEnv), wrap: commandWrapperFor(child.config) });
      assert.deepEqual(areas('RO', res.output), { sub: 'EROFS', top: 'EROFS', sibling: 'EROFS', deep: 'EROFS', protected: 'EROFS', tmp: 'written' }, res.output);
    } finally {
      await child.dispose();
    }
  } finally {
    await a.dispose();
    await srv.close();
  }
});

test('T432 [bwrap]: a worktree-isolated child narrowed by roots writes only its scope inside its own worktree; the main checkout stays read-only', { skip: NO_BWRAP, timeout: 180_000 }, async () => {
  const ws = tmpWorkspace({ 'w.js': PROBE, 'sub/keep.txt': 'k\n', 'sub/deep/keep.txt': 'k\n', 'sub/tests/a.test.ts': 'test\n', 'sibling/keep.txt': 'k\n' });
  git(ws, 'init', '-q', '-b', 'main');
  git(ws, 'add', '-A');
  git(ws, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base');
  let out = '';
  const cmd = `${probe('WT')} ${path.join(ws, 'sub', 'main-WT.txt')}`;
  const srv = await startMockServer((b) => {
    const u = firstUser(b);
    const n = toolMsgs(b).length;
    if (/^WT\b/.test(u)) return n === 0 ? { toolCalls: [{ name: 'bash', arguments: { command: cmd } }] } : ((out = lastTool(b)), { content: 'WT done' });
    return n === 0 ? { toolCalls: [{ name: 'workflow_run', arguments: { spec: { name: 'wf', items: [1], task: { prompt: 'WT item {{item}}', roots: [path.join(ws, 'sub')], isolation: 'worktree' } } } }] } : { content: 'root done' };
  });
  const a = await Agent.create({ workspace: ws, config: testConfig(srv.url, { ...BASE, ...SB, permissions: { protectedPaths: ['sub/tests/**'] } }), mcp: false });
  try {
    const r = await a.run('ROOT');
    assert.equal(r.stopReason, 'end_turn', r.finalText);
    assert.deepEqual(areas('WT', out), { sub: 'written', top: 'EROFS', sibling: 'EROFS', deep: 'written', protected: 'EROFS', tmp: 'written' }, out);
    assert.equal(results(out)[path.join(ws, 'sub', 'main-WT.txt')], 'EROFS', `the main checkout: ${out}`);
    assert.equal(fs.existsSync(path.join(ws, 'sub', 'main-WT.txt')), false);
    assert.equal(fs.existsSync(path.join(ws, 'sub', 'WT.txt')), false, 'the scope is in the worktree, not the main checkout');
  } finally {
    await a.dispose();
    await srv.close();
  }
});

test('T432 [bwrap]: the doc-sync agent\'s commands may write only the documentation paths (docs/, README.md and the existing top-level *.md); source files and new top-level files are EROFS', { skip: NO_BWRAP, timeout: 120_000 }, async () => {
  const ws = fixtureRepo();
  fs.writeFileSync(path.join(ws, 'w.js'), PROBE);
  git(ws, 'add', 'w.js');
  git(ws, 'commit', '-qm', 'probe script');
  git(ws, 'checkout', '-q', '-b', 'feature');
  for (const f of ['src/agent/loop.ts', 'src/cli/main.ts']) fs.writeFileSync(path.join(ws, f), fs.readFileSync(path.join(ws, f), 'utf8').replace(/runLoop/g, 'runAgent'));
  git(ws, 'commit', '-qam', 'rename runLoop to runAgent');
  const targets = ['docs/probe.md', 'README.md', 'src/agent/probe.ts', 'NEW.md', 'w.js'];
  let out: string | undefined;
  let scope: string[] | undefined;
  registerAgentExtension({
    id: 't432-docsync-probe',
    async onRunStart(x) {
      if (x.workspace === ws || out !== undefined) return;
      scope = (S.writeScopeOf?.(x.config) ?? undefined)?.globs;
      const r = await execCommand({ shellCommand: `node w.js ${targets.join(' ')}`, cwd: x.workspace, timeoutMs: 30_000, env: scrubbedEnv(x.config.shell.scrubEnv), wrap: commandWrapperFor(x.config) });
      out = r.output;
    },
  });
  const srv = await startMockServer(() => ({ content: 'nothing to change' }));
  setDocsForge(undefined);
  try {
    const config = testConfig(srv.url, { ...SB, docs: { check: { cli: [] } } });
    await docsSync({ config, workspace: ws, base: 'main' }).catch((e: Error) => {
      // the probe's doc writes are documentation changes; a leaked source write aborts the sync (asserted below)
      if (!/non-documentation files changed/.test(e.message)) throw e;
    });
    assert.ok(out !== undefined, 'the doc-sync agent ran');
    const r = results(out!);
    assert.deepEqual(targets.map((t) => r[t]), ['written', 'written', 'EROFS', 'EROFS', 'EROFS'], out);
    assert.deepEqual(scope, ['docs/**', 'README.md', '*.md']);
  } finally {
    unregisterAgentExtension('t432-docsync-probe');
    await srv.close();
  }
});
