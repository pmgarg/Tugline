/**
 * T380-T382: sandbox placeholders (the empty mount points bwrap leaves for protected paths that are missing at spawn),
 * a read-only workspace, and language servers.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { commandWrapperFor, execCommand, scrubbedEnv } from '../src/core/tools/shell.js';
import { bwrapArgs, emptyPlaceholderSource, runnerAvailable } from '../src/core/sandbox/index.js';
import { lspSandboxConfig } from '../src/core/nav/servers.js';
import { livePlaceholders, noteSandboxPlaceholder, placeholderPathspec } from '../src/core/permissions/protect.js';
import { testConfig, tmpWorkspace } from './helpers.js';

const HAVE_BWRAP = runnerAvailable('bwrap');
const READ_ONLY = ['.envrc', '.vscode', '.mcp.json', '.tugline', '.claude', '.git/hooks'];

test('T380: with a read-only workspace no placeholder mount points are bound (bwrap cannot create them there)', () => {
  const ws = tmpWorkspace({ 'a.txt': 'x' });
  const ro = bwrapArgs({ file: '/bin/true', args: [], cwd: ws, env: {} }, { workspace: ws, writable: [], readOnly: READ_ONLY, network: 'none', filesystem: 'read-only' }).join(' ');
  assert.ok(ro.includes(`--ro-bind ${ws} ${ws}`), ro);
  assert.ok(!ro.includes(`${emptyPlaceholderSource()} ${ws}/.mcp.json`) && !ro.includes(`--tmpfs ${ws}/.vscode`), ro);
  // a writable workspace still gets them (T171)
  const rw = bwrapArgs({ file: '/bin/true', args: [], cwd: ws, env: {} }, { workspace: ws, writable: [], readOnly: READ_ONLY, network: 'none' }).join(' ');
  assert.ok(rw.includes(`--ro-bind ${emptyPlaceholderSource()} ${ws}/.mcp.json`), rw);
});

test('T380 [CI]: under bwrap, sandbox.filesystem "read-only" runs commands in a workspace without .mcp.json/.envrc, and nothing can be written', { skip: !HAVE_BWRAP && 'bwrap not available' }, async () => {
  const ws = tmpWorkspace({ 'a.txt': 'x' });
  const cfg = testConfig('http://127.0.0.1:9/v1', { shell: { sandbox: 'bwrap' }, sandbox: { filesystem: 'read-only' } } as never);
  const r = await execCommand({ shellCommand: 'cat a.txt; echo; echo y > b.txt; echo w=$?; echo e > .envrc; echo e=$?', cwd: ws, timeoutMs: 30_000, env: scrubbedEnv(cfg.shell.scrubEnv), wrap: commandWrapperFor(cfg) });
  assert.doesNotMatch(r.output, /Can't create file/, r.output);
  assert.match(r.output, /^x/m, 'the command ran');
  assert.match(r.output, /w=1/);
  assert.match(r.output, /e=1/);
  assert.deepEqual(fs.readdirSync(ws).sort(), ['a.txt'], 'nothing written, no placeholder left');
});

test('T381: language servers run with the workspace read-only unless the USER allows workspace writes', () => {
  const cfg = testConfig('http://127.0.0.1:9/v1', { shell: { sandbox: 'bwrap' } });
  assert.equal((lspSandboxConfig(cfg).config.sandbox as { filesystem?: string }).filesystem, 'read-only');
  // a project (or any merged config) cannot turn it off: only ~/.tugline/config.json counts
  const fromProject = { ...cfg, lsp: { ...((cfg as { lsp?: object }).lsp ?? {}), allowWorkspaceWrites: true } } as typeof cfg;
  assert.equal((lspSandboxConfig(fromProject).config.sandbox as { filesystem?: string }).filesystem, 'read-only');
  fs.writeFileSync(path.join(cfg.homeDir, 'config.json'), JSON.stringify({ lsp: { allowWorkspaceWrites: true } }));
  assert.equal((lspSandboxConfig(cfg).config.sandbox as { filesystem?: string }).filesystem, 'workspace-write');
  // a read-only sandbox the user configured stays read-only even with the opt-in
  const strict = { ...cfg, sandbox: { ...(cfg.sandbox ?? {}), filesystem: 'read-only' } } as typeof cfg;
  assert.equal((lspSandboxConfig(strict).config.sandbox as { filesystem?: string }).filesystem, 'read-only');
});

test('T381 [CI]: a process started the way language servers are started cannot write the workspace', { skip: !HAVE_BWRAP && 'bwrap not available' }, async () => {
  const ws = tmpWorkspace({ 'mod.py': 'x = 1\n' });
  const cfg = testConfig('http://127.0.0.1:9/v1', { shell: { sandbox: 'none' } });
  const sb = lspSandboxConfig(cfg);
  assert.equal(sb.refused, undefined);
  const r = await execCommand({ shellCommand: 'echo pwned > mod.py; echo m=$?; touch new.py; echo n=$?', cwd: ws, timeoutMs: 30_000, env: scrubbedEnv([]), wrap: commandWrapperFor(sb.config) });
  assert.match(r.output, /m=1/, r.output);
  assert.match(r.output, /n=1/, r.output);
  assert.equal(fs.readFileSync(path.join(ws, 'mod.py'), 'utf8'), 'x = 1\n');
  assert.deepEqual(fs.readdirSync(ws).sort(), ['mod.py'], 'no file created, no placeholder left behind for git to pick up');
});

test('T382: placeholders a long-lived sandboxed process still has in place are left out of `git add -A`', () => {
  const ws = tmpWorkspace({ 'a.txt': 'x' });
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: ws, encoding: 'utf8' });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'base');
  // what bwrap leaves while a language server runs: empty .mcp.json / .envrc and an empty .vscode
  for (const f of ['.mcp.json', '.envrc']) {
    fs.writeFileSync(path.join(ws, f), '');
    noteSandboxPlaceholder(path.join(ws, f));
  }
  fs.mkdirSync(path.join(ws, '.vscode'));
  noteSandboxPlaceholder(path.join(ws, '.vscode'));
  fs.writeFileSync(path.join(ws, 'b.txt'), 'real work');
  assert.deepEqual(livePlaceholders(ws).sort(), ['.envrc', '.mcp.json', '.vscode']);
  git('add', '-A', ...placeholderPathspec(ws));
  assert.deepEqual(git('diff', '--cached', '--name-only').split('\n').filter(Boolean), ['b.txt'], 'only the real work is staged');
  // a file with content at a placeholder's path is not a placeholder: it is staged (and the protected-path rules judge it)
  fs.writeFileSync(path.join(ws, '.envrc'), 'export X=1\n');
  assert.deepEqual(livePlaceholders(ws).sort(), ['.mcp.json', '.vscode']);
  git('add', '-A', ...placeholderPathspec(ws));
  assert.ok(git('diff', '--cached', '--name-only').split('\n').includes('.envrc'));
  // nothing to leave out: the plain command
  assert.deepEqual(placeholderPathspec(path.join(ws, 'no-such-dir')), []);
});

test('T382: the run checkpoint (the reviewer\'s diff) and the goal verifier\'s baseline leave live placeholders out', async () => {
  const { checkpointsFor } = await import('../src/core/checkpoint/index.js');
  const ws = tmpWorkspace({ 'a.txt': 'x' });
  const cfg = testConfig('http://127.0.0.1:9/v1');
  const cps = checkpointsFor(cfg, ws);
  const base = (await cps.snapshot({ label: 'base', kind: 'manual' }))!;
  fs.writeFileSync(path.join(ws, '.mcp.json'), '');
  noteSandboxPlaceholder(path.join(ws, '.mcp.json'));
  fs.writeFileSync(path.join(ws, 'b.txt'), 'work');
  const d = await cps.diff(base.id);
  assert.match(String(d.patch), /b\.txt/);
  assert.doesNotMatch(String(d.patch), /\.mcp\.json/, 'the placeholder is not a change of the run');
});

test('T597: a bwrap mount-point race (a host socket gone between snapshot and mount) is retried once; a real failure is not', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oh-race-'));
  const fake = path.join(dir, 'bwrap');
  const count = path.join(dir, 'n');
  // first call: the setup error bwrap prints when it cannot create a mount point; later calls run the command
  fs.writeFileSync(fake, `#!/bin/sh\nif [ ! -f '${count}' ]; then : > '${count}'; echo "bwrap: Can't create file at /home/x/.run/docker.sock: Read-only file system" >&2; exit 1; fi\necho ran >> '${count}'; echo ran\n`, { mode: 0o755 });
  const wrap = (s: any) => ({ ...s, file: fake, args: [] });
  try {
    const r = await execCommand({ shellCommand: 'true', cwd: dir, timeoutMs: 10_000, env: process.env, wrap });
    assert.equal(r.exitCode, 0, r.output);
    assert.equal(r.output.trim(), 'ran');
    assert.equal(fs.readFileSync(count, 'utf8'), 'ran\n', 'run once after the failed setup');
    assert.ok(!('bwrapSetupRace' in r));
    fs.writeFileSync(fake, `#!/bin/sh\necho "bwrap: Can't create file at /x: Read-only file system" >&2; echo more >&2; exit 1\n`, { mode: 0o755 });
    const r2 = await execCommand({ shellCommand: 'true', cwd: dir, timeoutMs: 10_000, env: process.env, wrap });
    assert.equal(r2.exitCode, 1, 'other output: not the setup race, not retried');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
