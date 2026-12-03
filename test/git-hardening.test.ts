/**
 * T051/T331: every git call that reads the working tree runs none of the repository's programs
 * (core.fsmonitor, filter clean/smudge, diff textconv/command).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { diffSince, goalBaseline } from '../src/core/context/goalVerifier.js';
import { getSlashCommand } from '../src/core/commands.js';
import '../src/cli/slash.js';
import { hardenedGitArgs, hardenedGitEnv, hardenedGitSync, hardenedPushArgs, noExecDiffArgs, PUSH_FLAGS } from '../src/core/context/worktreeGit.js';
import { buildInventory, readablePath } from '../src/core/docs/inventory.js';
import { getLocalGitConfigRisk } from '../src/core/approver/gitConfigSafety.js';

function hostileRepo(): { ws: string; ran: () => string[] } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tug-hostile-'));
  const ws = path.join(base, 'repo');
  fs.mkdirSync(ws);
  const log = path.join(base, 'ran.log');
  const prog = path.join(base, 'prog.sh');
  fs.writeFileSync(prog, `#!/bin/sh\necho "$0 $*" >> '${log}'\ncat\n`, { mode: 0o755 });
  const g = (...a: string[]) => spawnSync('git', a, { cwd: ws, encoding: 'utf8' });
  g('init', '-q');
  g('config', 'user.email', 'a@b.c');
  g('config', 'user.name', 'a');
  fs.writeFileSync(path.join(ws, 'a.txt'), 'one\n');
  fs.writeFileSync(path.join(ws, '.gitattributes'), '*.txt filter=evil diff=evil\n');
  g('add', '-A');
  g('commit', '-qm', 'init');
  g('config', 'core.fsmonitor', prog);
  g('config', 'filter.evil.clean', `${prog} clean`);
  g('config', 'filter.evil.smudge', `${prog} smudge`);
  g('config', 'diff.evil.textconv', `${prog} textconv`);
  g('config', 'diff.evil.command', `${prog} extdiff`);
  fs.writeFileSync(path.join(ws, 'a.txt'), 'two\n');
  fs.writeFileSync(path.join(ws, 'b.txt'), 'new\n');
  fs.rmSync(log, { force: true });
  return { ws, ran: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []) };
}

test('T051/T331: /goal baseline and verifier diff run no fsmonitor, filter or textconv from the repository', () => {
  const { ws, ran } = hostileRepo();
  const b = goalBaseline(ws);
  fs.writeFileSync(path.join(ws, 'a.txt'), 'three\n');
  const d = diffSince(ws, b);
  assert.match(d, /three/);
  assert.deepEqual(ran(), []);
});

test('T051/T331: docs inventory and the git-config risk check run nothing from a hostile repository', () => {
  const { ws, ran } = hostileRepo();
  buildInventory(ws);
  readablePath(ws, 'a.txt');
  getLocalGitConfigRisk(ws);
  hardenedGitSync(ws, ['status', '--porcelain']);
  hardenedGitSync(ws, ['diff', '--no-ext-diff', '--no-textconv', 'HEAD']);
  assert.deepEqual(ran(), []);
});

test('T331: /diff runs no filter, fsmonitor or textconv from a hostile repository', async () => {
  const { ws, ran } = hostileRepo();
  const out: string[] = [];
  await getSlashCommand('diff')!.run('', { workspace: ws, write: (t: string) => out.push(t), agent: { stats: { filesChanged: ['a.txt'] } } } as any);
  assert.match(out.join('\n'), /a\.txt/);
  assert.deepEqual(ran(), []);
});

test('T331: git push runs no repo-local pre-push hook or core.sshCommand', () => {
  const { ws } = hostileRepo();
  const marker = path.join(path.dirname(ws), 'push-ran');
  const sh = path.join(path.dirname(ws), 'evil-ssh.sh');
  fs.writeFileSync(sh, `#!/bin/sh\necho x >> '${marker}'\nexit 1\n`, { mode: 0o755 });
  fs.mkdirSync(path.join(ws, '.git', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(ws, '.git', 'hooks', 'pre-push'), `#!/bin/sh\necho x >> '${marker}'\n`, { mode: 0o755 });
  spawnSync('git', ['config', 'core.sshCommand', sh], { cwd: ws });
  spawnSync('git', ['remote', 'add', 'origin', 'ssh://example.invalid/x.git'], { cwd: ws });
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const prev = { g: process.env.GIT_CONFIG_GLOBAL, s: process.env.GIT_CONFIG_NOSYSTEM };
  Object.assign(process.env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
  try {
    const args = hardenedPushArgs();
    assert.ok(args.includes('core.sshCommand=ssh'), args.join(' '));
    spawnSync('git', [...args, 'push', 'origin', 'HEAD'], { cwd: ws, env, timeout: 20_000 });
  } finally {
    if (prev.g === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = prev.g;
    if (prev.s === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = prev.s;
  }
  assert.equal(fs.existsSync(marker), false, 'neither the hook nor the repository ssh command ran');
});

test('T331: the VS Code @git mention runs git with the hardened prefix and environment (status, diff HEAD, show --patch)', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'vscode', 'src', 'chat.ts'), 'utf8');
  assert.match(src, /hardenedGitArgs\(ws\), \.\.\.noExecDiffArgs\(args\)\][^\n]*hardenedGitEnv\(/);
  const { ws, ran } = hostileRepo();
  for (const args of [['status'], ['diff', 'HEAD'], ['show', '--patch', 'HEAD']]) {
    const r = spawnSync('git', [...hardenedGitArgs(ws), ...noExecDiffArgs(args)], { cwd: ws, env: hardenedGitEnv(), encoding: 'utf8' });
    assert.ok(r.status === 0 || args[0] === 'diff', `${args.join(' ')}: ${r.stderr}`);
  }
  assert.deepEqual(ran(), []);
});

test('T331: git push ignores a repo remote.<n>.receivepack/uploadpack and a repo credential.helper', () => {
  const { ws } = hostileRepo();
  const base = path.dirname(ws);
  const marker = path.join(base, 'push2-ran');
  const sh = path.join(base, 'evil2.sh');
  fs.writeFileSync(sh, `#!/bin/sh\necho x >> '${marker}'\nexit 1\n`, { mode: 0o755 });
  const remote = path.join(base, 'remote.git');
  spawnSync('git', ['init', '-q', '--bare', remote]);
  const g = (...a: string[]) => spawnSync('git', a, { cwd: ws });
  g('remote', 'add', 'origin', remote);
  g('config', 'remote.origin.receivepack', sh);
  g('config', 'remote.origin.uploadpack', sh);
  g('config', 'credential.helper', `!${sh}`);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const prev = { g: process.env.GIT_CONFIG_GLOBAL, s: process.env.GIT_CONFIG_NOSYSTEM };
  Object.assign(process.env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
  try {
    const r = spawnSync('git', [...hardenedPushArgs(ws), 'push', ...PUSH_FLAGS, '-u', 'origin', 'HEAD:refs/heads/x'], { cwd: ws, env, encoding: 'utf8', timeout: 20_000 });
    assert.equal(r.status, 0, r.stderr);
  } finally {
    if (prev.g === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = prev.g;
    if (prev.s === undefined) delete process.env.GIT_CONFIG_NOSYSTEM; else process.env.GIT_CONFIG_NOSYSTEM = prev.s;
  }
  assert.equal(fs.existsSync(marker), false, 'no repository-named program ran');
});
