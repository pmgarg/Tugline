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
import { hardenedGitSync } from '../src/core/context/worktreeGit.js';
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
