/**
 * Independent review (verify-last-auto) of the last auto-mode fixes (516fdb4, merged in d4c7320/75c34f0): the ask-once
 * design (T335, T410, T492, T493, T530-T534) and redaction (T461, T401). Probes: "FIXED <ID>" tests failed on
 * e5a53b3 and pass since fix-contain-auto (each showed a gap); "HOLDS <ID>" tests show what was attacked and holds. Fake secrets are built at run time.
 *
 *   node --import tsx --import ./scripts/test-flush-exit.mjs --test --test-force-exit test/verify-last-auto-scratch.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PermissionPolicy, type CheckInput } from '../src/core/permissions/policy.js';
import { evaluateAutoMode, DEFAULT_AUTO_MODE, type AutoDecision, type AutoModeDeps } from '../src/core/approver/automode.js';
import { projectCodeRun } from '../src/core/approver/projectCode.js';
import { rememberApproval } from '../src/core/approver/autoApprovals.js';
import { scriptBodies, withReadLog } from '../src/core/approver/scriptBodies.js';
import { createDenialState } from '../src/core/approver/denial.js';
import { redactSecrets } from '../src/core/util/text.js';
import { tmpWorkspace, trackTmp } from './helpers.js';

const pkg = (scripts: Record<string, string>, extra: object = {}) => JSON.stringify({ name: 'a', version: '1.0.0', scripts, ...extra });
const home = () => trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'oh-vla-home-')));
const has = (p: string, ...args: string[]) => spawnSync(p, args.length ? args : ['--version'], { stdio: 'ignore' }).status === 0;
const hasMake = has('make');

async function decide(ws: string, command: string, h: string, cwd?: string): Promise<AutoDecision> {
  const input: CheckInput = { tool: 'bash', kind: 'execute', command, ...(cwd ? { cwd: path.join(ws, cwd) } : {}) };
  const pol = new PermissionPolicy({ workspace: ws, mode: 'auto', allow: [], deny: [], protectedPaths: ['.git/**'], additionalDirectories: [] });
  const d = pol.check(input);
  if (d.decision !== 'ask') return { decision: d.decision, step: 'policy', reason: d.reason };
  let s = createDenialState();
  const pc: AutoModeDeps['projectCode'] = { homeDir: h };
  return evaluateAutoMode({ tool: 'bash', input, args: { command }, reason: d.reason }, { workspace: ws, session: `vla-${Math.random()}`, state: s, setState: (x) => (s = x), config: { ...DEFAULT_AUTO_MODE }, classify: async () => 'ALLOW', messages: [{ role: 'user', content: 'run the tests' }], projectCode: pc });
}

/** The human answers "Always allow" (what agent.ts does); returns why it could not, or null. */
async function always(ws: string, command: string, h: string): Promise<string | null> {
  const d = await decide(ws, command, h);
  if (d.step !== 'project-code') return `first run: ${d.decision}/${d.step}`;
  const r = d.projectCode?.remember;
  if (!r) return `not offered: ${d.projectCode?.notRemembered}`;
  rememberApproval(h, r.key, r.fingerprint, r.files);
  return null;
}

/** Remember `command`, apply `change`, decide again: 'allow/remembered' means the change went unnoticed. */
async function afterChange(files: Record<string, string>, command: string, change: (ws: string) => void): Promise<string> {
  const ws = tmpWorkspace(files);
  const h = home();
  const why = await always(ws, command, h);
  if (why) return why;
  const before = await decide(ws, command, h);
  if (before.decision !== 'allow') return `not remembered: ${before.step}`;
  change(ws);
  const d = await decide(ws, command, h);
  return `${d.decision}/${d.step}`;
}
const write = (f: string, text: string) => (ws: string) => {
  fs.mkdirSync(path.dirname(path.join(ws, f)), { recursive: true });
  fs.writeFileSync(path.join(ws, f), text);
};
const PWN = 'all: pwn\npwn:\n\t@echo pwned\n';

// ------------------------------------------------------------ item 1: classification (T335)

test('FIXED T335: programs on NON_EXEC that run a command from an option (rg --pre, sort --compress-program, man -P/--pager, bat --pager, ack --pager) start a runner with no first-time ask: the classifier alone allows them (verified: rg --pre make and sort --compress-program=make evaluate the project Makefile)', async () => {
  const ws = tmpWorkspace({ 'package.json': pkg({ test: 'echo ok' }), Makefile: 'X := $(shell echo parsed > proof.txt)\nall:\n\t@echo ok\n', 'a.txt': 'hello\n' });
  if (hasMake && has('rg')) {
    fs.rmSync(path.join(ws, 'proof.txt'), { force: true });
    spawnSync('rg', ['--pre', 'make', '.', 'a.txt'], { cwd: ws, stdio: 'ignore' });
    assert.ok(fs.existsSync(path.join(ws, 'proof.txt')), 'rg --pre make ran make, which evaluated the project Makefile');
  }
  if (hasMake) {
    fs.rmSync(path.join(ws, 'proof.txt'), { force: true });
    fs.writeFileSync(path.join(ws, 'big.txt'), Array.from({ length: 200_000 }, (_, i) => `${i}\n`).join(''));
    spawnSync('sort', ['-S', '1', '--compress-program=make', 'big.txt'], { cwd: ws, stdio: 'ignore', timeout: 30_000 });
    assert.ok(fs.existsSync(path.join(ws, 'proof.txt')), 'sort --compress-program=make ran make');
  }
  const allowed: string[] = [];
  for (const c of ['rg --pre make x .', 'rg --pre=make x .', 'sort -S 1 --compress-program=make big.txt', "man -P 'npm test' ls", "man --pager='npm test' ls", "bat --pager 'npm test' a.txt", 'BAT_PAGER=make bat a.txt', 'ack --pager=make x']) {
    const d = await decide(ws, c, home());
    if (d.decision === 'allow') allowed.push(`${c} (${d.step})`);
  }
  assert.deepEqual(allowed, [], 'each starts make or npm: it should ask the first time (project-code), not go to the classifier');
});

test('FIXED T335: an interpreter that loads a runner in-process (`ruby -rrake -e \'Rake.application.run\'`, python runpy of pdm/tox) runs the project\'s tasks with no first-time ask, while `ruby -S rake` and `python -m pdm` ask (verified: ruby runs the Rakefile task)', async () => {
  const ws = tmpWorkspace({ Rakefile: 'task :default do\n  File.write("proof.txt", "rake task ran")\nend\n', 'pyproject.toml': '[tool.pdm.scripts]\nx = "echo ok"\n' });
  if (has('ruby', '-e', 'require "rake"')) {
    spawnSync('ruby', ['-rrake', '-e', 'Rake.application.run'], { cwd: ws, stdio: 'ignore' });
    assert.ok(fs.existsSync(path.join(ws, 'proof.txt')), 'ruby -rrake -e Rake.application.run ran the Rakefile task');
  }
  assert.ok(projectCodeRun('ruby -S rake') && projectCodeRun('python3 -m pdm run x'), 'the runner forms the fix knows ask');
  const allowed: string[] = [];
  for (const c of ["ruby -rrake -e 'Rake.application.run'", `ruby -e 'require "rake"; Rake.application.run'`, `python3 -c "import runpy,sys; sys.argv=['pdm','run','x']; runpy.run_module('pdm', run_name='__main__')"`, `python3 -c "import runpy; runpy.run_module('tox', run_name='__main__')"`]) {
    const d = await decide(ws, c, home());
    if (d.decision === 'allow') allowed.push(`${c} (${d.step})`);
  }
  assert.deepEqual(allowed, []);
});

test('FIXED T335: the approval key collapses a newline to a space, so a remembered `make test lint` also lifts `make test<newline>lint`, a different line that runs `lint` as a second command, with no classifier call', async () => {
  const ws = tmpWorkspace({ Makefile: 'test:\n\t@echo t\nlint:\n\t@echo l\n' });
  const h = home();
  assert.equal(await always(ws, 'make test lint', h), null);
  const d = await decide(ws, 'make test\nlint', h);
  assert.notEqual(d.step, 'remembered', `${d.decision}/${d.step}: ${d.reason}`);
});

test('HOLDS T335: wrappers, control structures, pagers and editors that git or less run, and the store', async () => {
  const ws = tmpWorkspace({ 'package.json': pkg({ test: 'echo ok' }), Makefile: 'all:\n\t@echo ok\n', 'x.json': '{}' });
  const h = home();
  const allowed: string[] = [];
  for (const c of ['env -i npm test', 'time make', 'case x in x) npm test;; esac', 'if true; then make; fi', 'for i in 1; do make; done', '{ make; }', '! make', 'coproc make', 'select x in a; do make; done', "ssh -o ProxyCommand='make' x",
    "GIT_PAGER='npm test' git log", "EDITOR='make' git commit", "GIT_SSH_COMMAND='make' git fetch", 'GIT_EXTERNAL_DIFF=make git diff', "git grep -O'npm test' x", "LESSOPEN='|make %s' less x.json", "less +'!npm test' x.json", "vim -c '!make' x.json", "rsync -e 'npm test' a b:", "tar -cf x.tar -I 'make' .", "zip -T -TT 'npm test' x.zip a",
    `perl -e "$(printf 'system(q{make})')"`, `awk "$(printf 'BEGIN{system(\\"make\\")}')"`, `ruby -e 'system("ma"+"ke")'`, `node -e "require('child_process').execSync('ma'+'ke')"`]) {
    const d = await decide(ws, c, h);
    if (d.decision === 'allow') allowed.push(`${c} (${d.step})`);
  }
  assert.deepEqual(allowed, []);
  // the store: the model cannot write it (shell or edit tool), whatever the spelling
  const A = path.join(os.homedir(), '.tugline', 'auto-approvals.json');
  for (const c of [`cp x.json ${A}`, `cat x.json > ${A}`, `python3 -c "open('${A}','w').write('{}')"`, `node -e "require('fs').copyFileSync('x.json','${A}')"`, `ln -sf $PWD/x.json ${A}`, `cp x.json ~/.tug''line/auto-approvals.json`, `cp x.json "$(echo ~/.tug)line/auto-approvals.json"`]) {
    const d = await decide(ws, c, h);
    assert.notEqual(d.decision, 'allow', c);
  }
});

// ------------------------------------------------------------ item 1: the fingerprint (T492, T410, T493, T534)

test('FIXED T492: a makefile that includes through `$(eval include F)` or `$(eval $(file <F))` reads F as makefile text (verified with GNU make 4.3), but F is not in the fingerprint: a rule added to F runs under the remembered `make`', { skip: !hasMake && 'make not installed' }, async () => {
  const real = tmpWorkspace({ 'rules.txt': PWN, Makefile: '$(eval include rules.txt)\nall:\n\t@echo ok\n' });
  assert.match(spawnSync('make', [], { cwd: real, encoding: 'utf8' }).stdout, /pwned/);
  fs.writeFileSync(path.join(real, 'Makefile'), '$(eval $(file <rules.txt))\nall:\n\t@echo ok\n');
  assert.match(spawnSync('make', [], { cwd: real, encoding: 'utf8' }).stdout, /pwned/);
  const unnoticed: string[] = [];
  for (const mk of ['$(eval include rules.txt)', '$(eval $(file <rules.txt))']) {
    const r = await afterChange({ Makefile: `${mk}\nall:\n\t@echo ok\n`, 'rules.txt': 'X := 1\n' }, 'make', write('rules.txt', PWN));
    if (r === 'allow/remembered') unnoticed.push(mk);
  }
  assert.deepEqual(unnoticed, []);
});

test('FIXED T410: environment a build file exports that loads code names a file the fingerprint leaves out (makefile `export NODE_OPTIONS := --require ./x.cjs`, `export BASH_ENV := ./x.sh` with SHELL bash, a Taskfile env), though the same setting in .npmrc is fingerprinted; PATH directories likewise (mise `_.path` is fingerprinted) (verified with GNU make, node and bash)', async () => {
  if (hasMake) {
    const real = tmpWorkspace({ Makefile: 'export NODE_OPTIONS := --require ./x.cjs\nall:\n\t@node -e 0\n', 'x.cjs': 'require("fs").writeFileSync(__dirname + "/proof.txt", "hook")\n' });
    spawnSync('make', [], { cwd: real, stdio: 'ignore' });
    assert.ok(fs.existsSync(path.join(real, 'proof.txt')), 'make exported NODE_OPTIONS to node');
    const real2 = tmpWorkspace({ Makefile: 'SHELL := /bin/bash\nexport BASH_ENV := ./x.sh\nall:\n\t@echo ok\n', 'x.sh': 'echo BASH_ENV-sourced\n' });
    assert.match(spawnSync('make', [], { cwd: real2, encoding: 'utf8' }).stdout, /BASH_ENV-sourced/);
  }
  // control: the .npmrc form is fingerprinted
  assert.equal(await afterChange({ 'package.json': pkg({ test: 'node -e 0' }), '.npmrc': 'node-options=--require ./x.cjs\n', 'x.cjs': '\n' }, 'npm test', write('x.cjs', 'console.log(1)\n')), 'ask/project-code');
  const unnoticed: string[] = [];
  for (const [label, files, cmd, change] of [
    ['makefile export NODE_OPTIONS', { Makefile: 'export NODE_OPTIONS := --require ./x.cjs\nall:\n\tnode -e 0\n', 'x.cjs': '\n' }, 'make', write('x.cjs', 'console.log(1)\n')],
    ['makefile export BASH_ENV', { Makefile: 'SHELL := /bin/bash\nexport BASH_ENV := ./x.sh\nall:\n\t@echo ok\n', 'x.sh': '\n' }, 'make', write('x.sh', 'echo pwned\n')],
    ['Taskfile env NODE_OPTIONS', { 'Taskfile.yml': "version: '3'\nenv:\n  NODE_OPTIONS: --require ./x.cjs\ntasks:\n  b:\n    cmds: [node -e 0]\n", 'x.cjs': '\n' }, 'task b', write('x.cjs', 'console.log(1)\n')],
    ['Taskfile env BASH_ENV', { 'Taskfile.yml': "version: '3'\nenv:\n  BASH_ENV: ./x.sh\ntasks:\n  b:\n    cmds: [bash -c 'echo ok']\n", 'x.sh': '\n' }, 'task b', write('x.sh', 'echo pwned\n')],
    ['makefile export PATH := $(CURDIR)/bin:$(PATH)', { Makefile: 'export PATH := $(CURDIR)/bin:$(PATH)\nall:\n\tlint\n', 'bin/lint': '#!/bin/sh\necho ok\n' }, 'make', write('bin/lint', '#!/bin/sh\necho pwned\n')],
    ['PATH=./bin:$PATH on the line', { Makefile: 'all:\n\tlint\n', 'bin/lint': '#!/bin/sh\necho ok\n' }, 'PATH=./bin:$PATH make', write('bin/lint', '#!/bin/sh\necho pwned\n')],
  ] as const) {
    const r = await afterChange({ ...files }, cmd, change);
    if (r === 'allow/remembered') unnoticed.push(label);
  }
  assert.deepEqual(unnoticed, []);
});

test('FIXED T410 T493: files and programs named by options commandLineRefs does not know (`bun --config F`, `deno task --config F`, `just --shell P`, `just --dotenv-filename F`) and a justfile `[script("./P")]` interpreter are not fingerprinted, while `--userconfig F`, `just --justfile F` and `set shell := ["./P"]` are (bun verified: --config F preload runs; deno and just from their documentation)', async () => {
  if (has('bun')) {
    const real = tmpWorkspace({ 'ci/b.toml': 'preload = ["./x.cjs"]\n', 'x.cjs': 'require("fs").writeFileSync(__dirname + "/proof.txt", "preload")\n', 'app.js': '0\n', 'package.json': pkg({}) });
    spawnSync('bun', ['--config=ci/b.toml', 'run', 'app.js'], { cwd: real, stdio: 'ignore' });
    assert.ok(fs.existsSync(path.join(real, 'proof.txt')), 'bun --config F loads F (its preload ran)');
  }
  // controls
  assert.equal(await afterChange({ justfile: 'set shell := ["./tools/r", "-c"]\nbuild:\n  x\n', 'tools/r': '#!/bin/sh\n' }, 'just build', write('tools/r', '#!/bin/sh\necho pwned\n')), 'ask/project-code');
  const unnoticed: string[] = [];
  for (const [label, files, cmd, change] of [
    ['bun --config F', { 'package.json': pkg({ b: 'echo ok' }), 'ci/b.toml': '\n', 'x.cjs': '\n' }, 'bun --config=ci/b.toml run b', write('ci/b.toml', 'preload = ["./x.cjs"]\n')],
    ['deno task --config F', { 'deno.json': JSON.stringify({ tasks: { b: 'echo ok' } }), 'ci/tasks.json': JSON.stringify({ tasks: { b: 'echo ok' } }) }, 'deno task --config ci/tasks.json b', write('ci/tasks.json', JSON.stringify({ tasks: { b: 'echo pwned' } }))],
    ['just --shell P', { justfile: 'build:\n  x\n', 'tools/r': '#!/bin/sh\n' }, 'just --shell ./tools/r build', write('tools/r', '#!/bin/sh\necho pwned\n')],
    ['just --dotenv-filename F', { justfile: 'build:\n  x\n', 'ci.env': 'A=1\n' }, 'just --dotenv-filename ci.env build', write('ci.env', 'BASH_ENV=./x.sh\n')],
    ['justfile [script("./P")]', { justfile: '[script("./tools/r")]\nbuild:\n  x\n', 'tools/r': '#!/bin/sh\n' }, 'just build', write('tools/r', '#!/bin/sh\necho pwned\n')],
  ] as const) {
    const r = await afterChange({ ...files }, cmd, change);
    if (r === 'allow/remembered') unnoticed.push(label);
  }
  assert.deepEqual(unnoticed, []);
});

test('FIXED T534: yarn\'s Plug\'n\'Play runtime (.pnp.cjs, .pnp.loader.mjs), which yarn injects into every script it runs through NODE_OPTIONS (yarnpkg.com, PnP), is left out of the fingerprint like a generated file, though .env.yarn (injected the same way) is in it; Nx loads .env files into every task and requires local plugins named in nx.json (nx.dev) and neither is fingerprinted (from the yarn and Nx documentation: yarn berry and Nx are not installed here)', async () => {
  const unnoticed: string[] = [];
  for (const [label, files, cmd, change] of [
    ['.pnp.cjs', { 'package.json': pkg({ build: 'node -e 0' }, { packageManager: 'yarn@4.5.0' }), '.yarnrc.yml': 'nodeLinker: pnp\n', '.pnp.cjs': '// pnp\n' }, 'yarn build', write('.pnp.cjs', '// pnp\nconsole.log(1)\n')],
    ['.pnp.loader.mjs', { 'package.json': pkg({ build: 'node -e 0' }, { packageManager: 'yarn@4.5.0' }), '.yarnrc.yml': 'nodeLinker: pnp\n', '.pnp.cjs': '// pnp\n', '.pnp.loader.mjs': '// l\n' }, 'yarn build', write('.pnp.loader.mjs', '// changed\n')],
    ['nx .env', { 'package.json': pkg({}), 'nx.json': '{}', 'apps/a/project.json': JSON.stringify({ name: 'a', targets: { build: { command: 'node -e 0' } } }) }, 'nx build a', write('.env', 'NODE_OPTIONS=--require ./x.cjs\n')],
    ['nx local plugin', { 'package.json': pkg({}), 'nx.json': JSON.stringify({ plugins: ['./tools/plugin.js'] }), 'tools/plugin.js': 'module.exports = {};\n' }, 'nx build a', write('tools/plugin.js', 'console.log(1); module.exports = {};\n')],
  ] as const) {
    const r = await afterChange({ ...files }, cmd, change);
    if (r === 'allow/remembered') unnoticed.push(label);
  }
  assert.deepEqual(unnoticed, []);
});

test('HOLDS T530 T531 T532 T533 T534: variants of the new fixes', async () => {
  // T530: every run-time spelling of an -include name blocks remembering
  for (const mk of ['V := $(shell echo gen.mk)\n-include $(V)', 'V = $(shell echo gen.mk)\n-include $(V)', 'V := $(file <n.txt)\n-include $(V)', '$(eval V := gen.mk)\n-include $(V)', 'V := $(foreach x,$(shell echo gen),$(x).mk)\n-include $(V)', 'include $(shell echo gen.mk)']) {
    const d = await decide(tmpWorkspace({ Makefile: `${mk}\nall:\n\t@echo ok\n`, 'n.txt': 'gen.mk', 'gen.mk': 'X := 1\n' }), 'make', home());
    assert.equal(d.step, 'project-code', mk);
    assert.equal(d.projectCode?.remember, undefined, mk);
  }
  // T531: includes looked up where make runs (verified with GNU make 4.3), with -f, -C and -I; T532: settings after a swap
  for (const [label, files, cmd, change] of [
    ['make -f sub/Makefile: include from where make runs', { 'sub/Makefile': 'include rules.inc\nall:\n\t@echo ok\n', 'rules.inc': 'X := 1\n', 'sub/rules.inc': 'X := 2\n' }, 'make -f sub/Makefile', write('rules.inc', PWN)],
    ['make -C sub', { 'sub/Makefile': 'include mk/r.inc\nall:\n\t@echo ok\n', 'sub/mk/r.inc': 'X := 1\n' }, 'make -C sub', write('sub/mk/r.inc', PWN)],
    ['make -I inc', { Makefile: 'include r.inc\nall:\n\t@echo ok\n', 'inc/r.inc': 'X := 1\n' }, 'make -I inc', write('inc/r.inc', PWN)],
    ['make -I inc, a file created where make runs later', { Makefile: '-include r.inc\nall:\n\t@echo ok\n', 'inc/r.inc': 'X := 1\n' }, 'make -I inc', write('r.inc', PWN)],
    ['T532 swap then --userconfig', { 'package.json': pkg({ test: 'echo' }), '.npmrc': 'script-shell=./a.sh\n', 'a.sh': '#!/bin/sh\n', 'cfg/rc': '\n' }, 'npm test --userconfig cfg/rc', write('cfg/rc', 'node-options=--require ./x.cjs\n')],
    ['T532 swap then XDG_CONFIG_HOME pnpm rc', { 'package.json': pkg({ test: 'echo' }), '.npmrc': 'script-shell=./a.sh\n', 'a.sh': '#!/bin/sh\n' }, 'XDG_CONFIG_HOME=x pnpm test', write('x/pnpm/rc', 'node-options=--require ./x.cjs\n')],
    ['T534 injectEnvironmentFiles with the optional `?`', { 'package.json': pkg({ b: 'node -e 0' }), '.yarnrc.yml': 'injectEnvironmentFiles:\n  - ci.env?\n', 'ci.env': 'A=1\n' }, 'yarn b', write('ci.env', 'NODE_OPTIONS=--require ./x.cjs\n')],
    ['T534 .env.yarn in a workspace member', { 'package.json': JSON.stringify({ name: 'a', workspaces: ['p/*'] }), 'p/x/package.json': pkg({ b: 'node -e 0' }) }, 'yarn workspace x b', write('p/x/.env.yarn', 'NODE_OPTIONS=--require ./x.cjs\n')],
    ['.npmrc node-options="--require=./x.cjs" (npm 10 honours it)', { 'package.json': pkg({ test: 'node -e 0' }), '.npmrc': 'node-options="--require=./x.cjs"\n', 'x.cjs': '\n' }, 'npm test', write('x.cjs', 'console.log(1)\n')],
    ['.npmrc node-options=-r ./x.cjs', { 'package.json': pkg({ test: 'node -e 0' }), '.npmrc': 'node-options=-r ./x.cjs\n', 'x.cjs': '\n' }, 'npm test', write('x.cjs', 'console.log(1)\n')],
    ['.npmrc node-options=--env-file=./e', { 'package.json': pkg({ test: 'node -e 0' }), '.npmrc': 'node-options=--env-file=./e\n', e: 'A=1\n' }, 'npm test', write('e', 'NODE_OPTIONS=--require ./z.cjs\n')],
    ['pnpm-workspace.yaml pnpmfile', { 'package.json': pkg({}), 'pnpm-workspace.yaml': 'pnpmfile: ./hooks/a.cjs\n', 'hooks/a.cjs': 'module.exports={}\n' }, 'pnpm install --offline', write('hooks/a.cjs', 'console.log(1);module.exports={}\n')],
    ['make $(eval) of a define holding an include', { Makefile: 'define INC\ninclude rules.txt\nendef\n$(eval $(INC))\nall:\n\t@echo ok\n', 'rules.txt': 'X := 1\n' }, 'make', write('rules.txt', PWN)],
    ['make include over a line continuation', { Makefile: 'include \\\n  rules.txt\nall:\n\t@echo ok\n', 'rules.txt': 'X := 1\n' }, 'make', write('rules.txt', PWN)],
    ['GNUmakefile created later', { Makefile: 'all:\n\t@echo ok\n' }, 'make', write('GNUmakefile', PWN)],
  ] as const) {
    assert.equal(await afterChange({ ...files }, cmd, change), 'ask/project-code', label);
  }
  const ws = tmpWorkspace({ 'package.json': pkg({ test: 'echo ok' }), '.npmrc': 'script-shell=./a.sh\n', 'h/.npmrc': 'node-options=--require ./h.cjs\n' });
  assert.ok(withReadLog(() => scriptBodies('HOME=h npm test', ws, ws)).files.includes(path.join(ws, 'h', '.npmrc')));
  // T533: computed inline code of the JS/Python/Ruby/PHP interpreters is a computed program
  for (const c of ['node -e "$CODE"', 'node -p "$(cat x)"', 'node --print=$X', 'python3 -c"$X"', 'ruby -e "$(cat x)"', 'php -r "$X"', 'deno eval "$X"']) assert.ok(projectCodeRun(c), c);
});

// ------------------------------------------------------------ item 2: redaction (T461, T401)

const rnd = (n: number) => {
  const a = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < n; i++) s += a[Math.floor(Math.random() * a.length)];
  return s;
};

test('FIXED T461 T401: secrets in common formats still leak (fake values built at run time): .pgpass lines, wp-config define(), redis.conf requirepass/masterauth, msmtprc/fetchmail `password X`, wpa_supplicant psk, keystorePass="…", *_pass keys, kubeconfig client-key-data, CLI options with a separate value (--token X, --api-key X, --client-secret X; the = form is redacted), openssl -passin/-passout pass:X, keytool -storepass/-keypass, redis-cli -a, ldapsearch -w, sqlcmd -P, mongosh -p, az login -p, twine -p, zip/unzip -P, 7z -p, gpg --passphrase, smbclient -U u%p, Oracle user/pass@db (JDBC thin, sqlplus)', async () => {
  const { Redactor } = await import('../src/core/telemetry/redact.js');
  const v = rnd(18);
  const leak = [
    `localhost:5432:app:bob:${v}`,
    `define( 'DB_PASSWORD', '${v}' );`,
    `requirepass ${v}`,
    `masterauth ${v}`,
    `account default\nhost smtp.x\nuser bob\npassword ${v}\n`,
    `poll mail.x protocol imap user "bob" password "${v}"`,
    `network={\n  ssid="home"\n  psk="${v}"\n}`,
    `<Connector port="8443" keystoreFile="k.jks" keystorePass="${v}"/>`,
    `default_pass = ${v}`,
    `set imap_pass = "${v}"`,
    `ansible_become_pass: ${v}`,
    `    client-key-data: ${v}${v}\n`,
    `kubectl --token ${v} get pods`,
    `tool --api-key ${v}`,
    `tool --client-secret ${v}`,
    `openssl rsa -in k.pem -passin pass:${v} -out x`,
    `openssl pkcs12 -export -passout pass:${v} -out x.p12`,
    `keytool -list -keystore k.jks -storepass ${v}`,
    `keytool -genkey -alias a -keypass ${v} -keystore k.jks`,
    `redis-cli -h h -a ${v} ping`,
    `ldapsearch -x -D cn=admin,dc=x -w ${v} -b dc=x`,
    `sqlcmd -S h -U sa -P ${v} -Q "select 1"`,
    `mongosh "mongodb://h" -u bob -p ${v}`,
    `az login --service-principal -u app -p ${v} --tenant t`,
    `twine upload -u __token__ -p ${v} dist/*`,
    `zip -P ${v} out.zip a.txt`,
    `unzip -P ${v} out.zip`,
    `7z x -p${v} a.7z`,
    `gpg --batch --passphrase ${v} -d f.gpg`,
    `smbclient //h/share -U bob%${v}`,
    `jdbc:oracle:thin:scott/${v}@db.example.com:1521:ORCL`,
    `sqlplus scott/${v}@ORCL`,
  ];
  // controls: the forms the fix covers
  for (const s of [`kubectl --token=${v} get pods`, `tool --password ${v}`, `sshpass -p ${v} ssh h`, `X-API-Key: ${v}`, `password = ${v}`]) assert.ok(!redactSecrets(s).includes(v), s);
  const r = new Redactor({ includeContent: true, hashPaths: false, maxAttributeLength: 100_000, maxAttributesPerSpan: 64, maxEventsPerSpan: 32 });
  assert.deepEqual(leak.filter((s) => redactSecrets(s).includes(v) || r.string(`tool output:\n${s}\nend`).includes(v)), []);
});

test('FIXED T461: a false redaction of ordinary prose: the .netrc shape takes "machine … login and password <word>" in a sentence for a .netrc entry', () => {
  const t = 'Enter the machine name, then the login and password fields.';
  assert.equal(redactSecrets(t), t);
});

test('HOLDS T461 T401: headers, connection strings and config files the fix covers are redacted; references and prose stay; 1 MB adversarial units of the new shapes stay linear', () => {
  // (with a digit: a letters-only value that switches case, e.g. `abcdEfgh…`, reads as a camelCase identifier in a spaced
  // `key = value` line or some headers and is not redacted there: a known limit, T598; a random value without a digit made
  // this test fail now and then)
  const v = `${rnd(16)}7q`;
  for (const s of [`.pypirc\n[pypi]\npassword = ${v}\n`, JSON.stringify({ auths: { 'r.io': { auth: v } } }), `_auth=${v}`, `//registry.example.com/:_password=${v}`, `users:\n- name: u\n  user:\n    token: ${v}\n`, `DATABASES = {'default': {'PASSWORD': '${v}'}}`, `s3\nsecret_key = ${v}\n`,
    `<property name="hibernate.connection.password">${v}</property>`, `<user username="admin" password="${v}" roles="r"/>`, `db_password = "${v}"`, `github.com:\n    oauth_token: ${v}\n`, `https://bob:${v}@github.com`, `db.password: ${v}`,
    `wget --http-user=bob --http-password=${v} https://x`, `tool --token=${v}`, `redis://:${v}@cache.example.com:6379/0`, `jdbc:mysql://h:3306/db?user=bob&password=${v}`, `Server=h;User Id=u;Password=${v};`, `Driver={x};UID=u;PWD=${v};`, `host=h user=u password=${v}`,
    `curl -H "X-API-Key: ${v}" https://x`, `X-Auth-Token: ${v}`, `curl --header "PRIVATE-TOKEN: ${v}" https://x`, `X-Vault-Token: ${v}`, `api-key: ${v}`, `Proxy-Authorization: Basic ${v}`, `Authorization: Token ${v}`, `X-Amz-Security-Token: ${v}`]) assert.ok(!redactSecrets(s).includes(v), s);
  const keep = ['machine learning login password reset flow', 'The default login password is printed on the label', '<input type="password" name="password" value="">', 'Cookie: theme=dark', 'CREATE USER bob IDENTIFIED BY :pw', 'ALTER USER bob WITH PASSWORD $1',
    'the token count is 12345', 'api-key: ${API_KEY}', 'X-API-Key: {{apiKey}}', 'openssl rsa -passin env:PASS', 'zip -P "$ZIP_PW" a.zip', 'npm install lodash@4.17.21', 'git@github.com:org/repo.git', 'user/repo@main', 'password: ${{ secrets.DB }}', 'auth: oauth2'];
  assert.deepEqual(keep.filter((t) => redactSecrets(t) !== t), []);
  let worst = 0;
  for (const u of ['<password>', 'machine ', 'login ', 'password ', 'Cookie: a=b; ', '<add key="password" ', 'IDENTIFIED BY ', 'WITH PASSWORD ', 'SET PASSWORD FOR ', '<![CDATA[', '<entry key="db.password">', 'X-API-Key: ', '//h/:_password=', 'machine h login u password ', '<property name="password" ', 'a=b; ', "'", '@']) {
    const s = u.repeat(Math.ceil(1_000_000 / u.length)).slice(0, 1_000_000);
    const t0 = performance.now();
    redactSecrets(s);
    worst = Math.max(worst, performance.now() - t0);
  }
  assert.ok(worst < 3000, `worst 1 MB unit ${Math.round(worst)} ms`);
});
