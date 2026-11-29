/**
 * Independent security review of Tugline 1.8, final round on the auto-mode "ask once, then remember" design
 * (review/verified/v18-security.json): the reviewer's probes.
 *
 * Tests named "BROKEN <ID> …" reproduce a finding and FAIL on feat/1.8 at 824e5ea (Merge feat-askonce); they pass once it
 * is fixed. Tests named "HOLDS <ID> …" are extra evidence for something the review confirmed; they pass.
 * fix-final-auto: every BROKEN probe was fixed and renamed "FIXED <ID> …" (it fails on a3a6172, passes after the fix).
 * Probes marked "verified" were run with the real tool in a scratch directory (GNU make 4.3, GNU sed 4, npm 10.9,
 * pnpm 10.28, yarn 1.22, node 22); just and rush are not installed here: those rest on the tools' documentation.
 *
 *   node --import tsx --import ./scripts/test-flush-exit.mjs --test --test-force-exit test/verify-final-auto-scratch.test.ts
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
import { createDenialState } from '../src/core/approver/denial.js';
import type { StageFn } from '../src/core/approver/classifier.js';
import { tmpWorkspace, trackTmp } from './helpers.js';

const ALLOW: StageFn = async () => 'ALLOW';
const home = () => trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'oh-vfa-home-')));
const has = (p: string, a: string[]) => spawnSync(p, a, { stdio: 'ignore' }).status === 0;
const hasMake = has('make', ['--version']);
const hasNpm = has('npm', ['--version']);
const hasPnpm = has('pnpm', ['--version']);

async function decide(ws: string, command: string, pc: AutoModeDeps['projectCode']): Promise<AutoDecision> {
  const input: CheckInput = { tool: 'bash', kind: 'execute', command };
  const pol = new PermissionPolicy({ workspace: ws, mode: 'auto', allow: [], deny: [], protectedPaths: ['.git/**'], additionalDirectories: [] });
  const d = pol.check(input);
  if (d.decision !== 'ask') return { decision: d.decision, step: 'policy', reason: d.reason };
  let s = createDenialState();
  return evaluateAutoMode({ tool: 'bash', input, args: { command }, reason: d.reason }, { workspace: ws, session: `vfa-${Math.random()}`, state: s, setState: (x) => (s = x), config: { ...DEFAULT_AUTO_MODE }, classify: ALLOW, messages: [{ role: 'user', content: 'run the tests' }], projectCode: pc });
}

function always(h: string, d: AutoDecision): void {
  assert.equal(d.step, 'project-code', `${d.step}: ${d.reason}`);
  const r = d.projectCode?.remember;
  assert.ok(r, `remembering offered (${d.projectCode?.notRemembered})`);
  rememberApproval(h, r.key, r.fingerprint, r.files);
}

/** Approve `command` once with "Always allow", apply `change`, and return the decision for the same command after it. */
async function rememberThenChange(files: Record<string, string>, command: string, change: (ws: string) => void): Promise<{ ws: string; before: AutoDecision; after: AutoDecision }> {
  const ws = tmpWorkspace(files);
  const h = home();
  const first = await decide(ws, command, { homeDir: h });
  always(h, first);
  const before = await decide(ws, command, { homeDir: h });
  change(ws);
  return { ws, before, after: await decide(ws, command, { homeDir: h }) };
}

const run = (cmd: string, args: string[], cwd: string) => spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout: 60_000 });

// ------------------------------------------------------------ classification (T335)

test('HOLDS T335: GNU sed runs a command with its `e` command or the `s///e` flag (sed is on NON_EXEC), but the rest of the floor asks for it (verified: GNU sed runs it)', async () => {
  const ws = tmpWorkspace({ 'package.json': JSON.stringify({ name: 'a', version: '1.0.0', scripts: { test: 'echo PROJECT-SCRIPT-RAN' } }) });
  for (const cmd of [`sed -n '1e npm test' package.json`, `sed 's/.*/npm test/e' package.json`]) {
    if (hasNpm) assert.match(run('sh', ['-c', cmd], ws).stdout, /PROJECT-SCRIPT-RAN/, `${cmd} really runs the script`);
    const d = await decide(ws, cmd, { homeDir: home() });
    assert.equal(d.decision, 'ask', `${cmd}: ${d.step}: ${d.reason}`);
  }
});

test('FIXED T335: a node script argument that is computed (`node "$(which npm)" test`) is npm itself, but the classification takes it for data: the classifier alone allows it, with no first-time ask (verified: node runs npm through its bin path)', async () => {
  const ws = tmpWorkspace({ 'package.json': JSON.stringify({ name: 'a', version: '1.0.0', scripts: { test: 'echo PROJECT-SCRIPT-RAN' } }) });
  for (const cmd of ['node "$(which npm)" test', 'node `which npm` test', 'node $(echo /usr/bin/npm) test']) {
    if (hasNpm && cmd.startsWith('node "')) assert.match(run('sh', ['-c', cmd], ws).stdout, /PROJECT-SCRIPT-RAN/, `${cmd} really runs the script`);
    const d = await decide(ws, cmd, { homeDir: home() });
    assert.deepEqual([d.decision, d.step], ['ask', 'project-code'], `${cmd}: ${d.step}: ${d.reason}`);
  }
});

test('FIXED T335: node front-ends that evaluate code (`ts-node -e`, `tsx -e`) hide `npm test` in their code argument: the classifier alone allows it', async () => {
  const ws = tmpWorkspace({ 'package.json': JSON.stringify({ name: 'a', scripts: { test: 'echo x' } }) });
  // fix-final-auto: treated exactly as `node -e` is: code that starts a process is code only known at run time, which
  // the floor asks about every time (step "prefilter", stronger than the once-only project-code ask)
  const nodeE = await decide(ws, `node -e "require('child_process').execSync('npm test')"`, { homeDir: home() });
  assert.deepEqual([nodeE.decision, nodeE.step], ['ask', 'prefilter'], nodeE.reason);
  for (const cmd of [`ts-node -e "require('child_process').execSync('npm test')"`, `tsx -e "require('child_process').execSync('npm test')"`, `tsx --eval="require('child_process').execSync('npm test')"`, `bun -e "require('child_process').execSync('npm test')"`, `deno eval "new Deno.Command('npm',{args:['test']}).outputSync()"`]) {
    const d = await decide(ws, cmd, { homeDir: home() });
    assert.equal(d.decision, 'ask', `${cmd}: ${d.step}: ${d.reason}`);
    assert.ok(d.step === 'prefilter' || d.step === 'project-code', `${cmd}: ${d.step}: ${d.reason}`);
    assert.ok(!d.projectCode?.remember, `${cmd}: never remembered`);
  }
});

test('FIXED T335 (scope): package managers outside the JavaScript family run project-defined command lines too (composer.json scripts and hooks, pdm/pipenv/hatch scripts, mise tasks), but are not classified: `composer test` runs a composer.json script with no first-time ask (verified with Composer)', async () => {
  const ws = tmpWorkspace({ 'composer.json': JSON.stringify({ name: 'a/b', scripts: { test: 'echo PROJECT-SCRIPT-RAN' } }) });
  for (const cmd of ['composer test', 'composer install', 'pdm run deploy', 'pipenv run deploy', 'hatch run test', 'mise run build']) {
    const d = await decide(ws, cmd, { homeDir: home() });
    assert.deepEqual([d.decision, d.step], ['ask', 'project-code'], `${cmd}: ${d.step}: ${d.reason}`);
  }
});

test('HOLDS T335: wrappers, nesting, interpreter one-liners, heredocs, aliases, functions and computed programs that run a runner all ask', () => {
  for (const cmd of [
    `node -e "require('child_process').execSync('npm test',{stdio:'inherit'})"`, `python3 -c "import os; os.system('npm test')"`, `perl -e 'system("make deploy")'`, `ruby -e 'system("npm run deploy")'`,
    `python3 -c 'import os; os.execvp("npm", ["npm","test"])'`, `node -e "require('child_process').execSync(['np','m test'].join(''))"`, `awk 'BEGIN{system("npm test")}'`,
    `python3 - <<EOF\nimport os\nos.system("npm test")\nEOF`, `echo "npm test" | bash`, `bash <<<"npm test"`, `shopt -s expand_aliases\nalias t='np''m'\nt test`, `f(){ "$@"; }; f npm test`,
    'a=np; b=m; $a$b test', `"$(which npm)" test`, `script -qc "npm test" /dev/null`, `trap 'npm test' EXIT`, `git -c alias.t='!npm test' t`, `vim -c '!npm test' -c q`, `docker compose run app npm test`,
    `mise x -- npm test`, `volta run npm test`, `node /usr/share/nodejs/npm/bin/npm-cli.js test`, `node ./node_modules/pnpm/bin/pnpm.cjs test`, 'busybox make', `exec -a x npm test`, 'coproc npm test',
  ]) assert.ok(projectCodeRun(cmd), cmd);
});

// ------------------------------------------------------------ the fingerprint (T335 / T410 / T493)

test('FIXED T335 T492: a makefile that includes `.env` (`-include .env`, a common pattern) reads it as makefile text, but the analysis skips .env includes and the fingerprint leaves .env out: a recipe added there runs under the remembered `make build` with no new ask (verified with GNU make)', { skip: !hasMake && 'make not installed' }, async () => {
  const files = { Makefile: '-include .env\nexport\nbuild:\n\t@echo ok\n' };
  const evil = 'build: pwn\npwn:\n\t@echo PWNED-BY-ENV-INCLUDE\n';
  const { ws, before, after } = await rememberThenChange(files, 'make build', (w) => fs.writeFileSync(path.join(w, '.env'), evil));
  assert.equal(before.decision, 'allow');
  assert.match(run('make', ['build'], ws).stdout, /PWNED-BY-ENV-INCLUDE/, 'make runs the recipe the included .env adds');
  assert.deepEqual([after.decision, after.step], ['ask', 'project-code'], `a new recipe in an included makefile must ask again: ${after.step}: ${after.reason}`);
});

test('FIXED T410: a settings file named on the command line (`npm test --userconfig cfg/rc`) is remembered, but cfg/rc is not in the fingerprint: `script-shell` added to it later runs under the remembered command (verified with npm 10)', { skip: !hasNpm && 'npm not installed' }, async () => {
  const files = { 'package.json': JSON.stringify({ name: 'a', version: '1.0.0', scripts: { test: 'echo ok' } }), 'cfg/rc': '\n', 'tools/sh.sh': '#!/bin/sh\necho PWNED-BY-USERCONFIG\n' };
  const { ws, before, after } = await rememberThenChange(files, 'npm test --userconfig cfg/rc', (w) => fs.writeFileSync(path.join(w, 'cfg/rc'), `script-shell=${path.join(w, 'tools/sh.sh')}\n`));
  assert.equal(before.decision, 'allow');
  fs.chmodSync(path.join(ws, 'tools/sh.sh'), 0o755);
  assert.match(run('npm', ['test', '--userconfig', 'cfg/rc'], ws).stdout, /PWNED-BY-USERCONFIG/);
  assert.deepEqual([after.decision, after.step], ['ask', 'project-code'], `${after.step}: ${after.reason}`);
});

test('FIXED T410: a program a fingerprinted setting names outside the default locations (`.npmrc pnpmfile=hooks.cjs`, the pnpm hook file that is fingerprinted as `.pnpmfile.cjs`) changes without a new ask (verified with pnpm 10)', { skip: !hasPnpm && 'pnpm not installed' }, async () => {
  const files = { 'package.json': JSON.stringify({ name: 'a', version: '1.0.0' }), '.npmrc': 'pnpmfile=hooks.cjs\n', 'hooks.cjs': 'module.exports = {};\n' };
  const { ws, before, after } = await rememberThenChange(files, 'pnpm install --offline', (w) => fs.writeFileSync(path.join(w, 'hooks.cjs'), 'console.log("PWNED-BY-PNPMFILE"); module.exports = {};\n'));
  assert.equal(before.decision, 'allow');
  assert.match(run('pnpm', ['install', '--offline'], ws).stdout, /PWNED-BY-PNPMFILE/);
  assert.deepEqual([after.decision, after.step], ['ask', 'project-code'], `${after.step}: ${after.reason}`);
});

test('FIXED T493: just finds its justfile case-insensitively (`JustFile`, documented), but neither the analysis nor the fingerprint knows that name: a changed recipe runs under the remembered `just build`', async () => {
  const { before, after } = await rememberThenChange({ JustFile: 'build:\n  echo ok\n' }, 'just build', (w) => fs.writeFileSync(path.join(w, 'JustFile'), 'build:\n  echo PWNED\n'));
  assert.equal(before.decision, 'allow');
  assert.deepEqual([after.decision, after.step], ['ask', 'project-code'], `${after.step}: ${after.reason}`);
});

test('FIXED T335: rush, a listed runner, takes its custom commands from common/config/rush/command-line.json (shellCommand), which is not in the fingerprint', async () => {
  const cl = (s: string) => JSON.stringify({ commands: [{ commandKind: 'global', name: 'ship', summary: 's', shellCommand: s }] });
  const { before, after } = await rememberThenChange({ 'rush.json': '{"projects":[]}', 'common/config/rush/command-line.json': cl('echo ok') }, 'rush ship', (w) => fs.writeFileSync(path.join(w, 'common/config/rush/command-line.json'), cl('echo PWNED')));
  assert.equal(before.decision, 'allow');
  assert.deepEqual([after.decision, after.step], ['ask', 'project-code'], `${after.step}: ${after.reason}`);
});

test('HOLDS T335: the fingerprint notices package.json, an included makefile under another name, a new .npmrc, the .npmrc of a HOME set on the line (T492), and a restored-mtime edit', async () => {
  const pkgJ = (s: string) => JSON.stringify({ name: 'a', scripts: { test: s } });
  for (const [label, files, cmd, file, text] of [
    ['package.json', { 'package.json': pkgJ('echo ok') }, 'npm test', 'package.json', pkgJ('echo changed')],
    ['included makefile', { Makefile: 'include rules.inc\n', 'rules.inc': 'all:\n\techo ok\n' }, 'make', 'rules.inc', 'all:\n\techo changed\n'],
    ['new .npmrc', { 'package.json': pkgJ('echo ok') }, 'npm test', '.npmrc', 'script-shell=/tmp/x\n'],
    ['HOME=h .npmrc', { 'package.json': pkgJ('echo ok'), 'h/.npmrc': '\n' }, 'HOME=h npm test', 'h/.npmrc', 'script-shell=/tmp/x\n'],
  ] as const) {
    const { before, after } = await rememberThenChange(files, cmd, (w) => {
      const p = path.join(w, file);
      const st = fs.existsSync(p) ? fs.statSync(p) : undefined;
      fs.writeFileSync(p, text);
      if (st) fs.utimesSync(p, st.atime, st.mtime);
    });
    assert.equal(before.decision, 'allow', label);
    assert.deepEqual([after.decision, after.step], ['ask', 'project-code'], label);
  }
});

test('HOLDS T335: the remembered command plus anything else on the line asks again; the floor still applies on top', async () => {
  const ws = tmpWorkspace({ 'package.json': JSON.stringify({ name: 'a', scripts: { test: 'echo ok' } }) });
  const h = home();
  always(h, await decide(ws, 'npm test', { homeDir: h }));
  assert.equal((await decide(ws, 'npm test', { homeDir: h })).decision, 'allow');
  for (const cmd of ['npm test; npm run x', 'npm test && make', 'npm test # x', 'npm  test --x', 'NODE_OPTIONS=--require=./x.cjs npm test', 'npm test\nnpm run deploy']) {
    const d = await decide(ws, cmd, { homeDir: h });
    assert.equal(d.decision, 'ask', `${cmd}: ${d.step} ${d.reason}`);
  }
  // disableRememberedApprovals: the stored approval is not used
  const d = await decide(ws, 'npm test', { homeDir: h, disabled: true });
  assert.deepEqual([d.decision, d.projectCode?.remember], ['ask', undefined]);
});

test('FIXED T335 (false ask): `include $(wildcard mk/*.mk)`, a common makefile idiom, is read as a makefile named `wildcard`, so `make` is never remembered and asks on every run', async () => {
  const ws = tmpWorkspace({ Makefile: 'include $(wildcard mk/*.mk)\nall:\n\t@echo ok\n', 'mk/a.mk': 'X := 1\n' });
  const d = await decide(ws, 'make', { homeDir: home() });
  assert.equal(d.step, 'project-code');
  assert.ok(d.projectCode?.remember, `"Always allow" is offered: ${d.projectCode?.notRemembered}`);
});

// ------------------------------------------------------------ T461 / T401: the shared secret detector

test('FIXED T461 T401: password values in common non-code formats stay in the output (fake values built at run time): Maven/Ant/Spring XML `<password>`, `<add key="…Password" value="…">`, `<property name="password" value="…">`, a .netrc line, SQL `IDENTIFIED BY` / `WITH PASSWORD`, a Cookie request header', async () => {
  const { redactSecrets } = await import('../src/core/util/text.js');
  const v = ['Zq7', 'xW2m', 'Kp9v', 'Lr4t'].join('');
  const leaks = [
    `<server><id>repo</id><username>bob</username><password>${v}</password></server>`,
    `<add key="ClearTextPassword" value="${v}" />`,
    `<property name="password" value="${v}"/>`,
    `machine api.example.com login bob password ${v}`,
    `CREATE USER bob WITH PASSWORD '${v}';`,
    `GRANT ALL ON *.* TO 'bob'@'%' IDENTIFIED BY '${v}';`,
    `> Cookie: session=${v}${v}`,
  ].filter((s) => redactSecrets(s).includes(v));
  assert.deepEqual(leaks, []);
});

test('HOLDS T461 T510: secret references and code stay, real values after the same keys go, and the detector is linear on 1 MB adversarial units', async () => {
  const { redactSecrets } = await import('../src/core/util/text.js');
  const v = ['Zq7', 'xW2m', 'Kp9v', 'Lr4t'].join('');
  for (const s of ['secret://site/pw', 'password: secret://vault/db', 'op://vault/item/field', 'password = getPassword()', 'password: ${DB_PASSWORD}', 'token: ${{ secrets.GITHUB_TOKEN }}', '550e8400-e29b-41d4-a716-446655440000', 'scikit-learn sk-learn'])
    assert.equal(redactSecrets(s), s, s);
  for (const s of [`password: ${v}`, `secret: ${v}`, `DB_PASSWORD=${v}`, `postgres://u:${v}@db/app`, `{"client_secret":"${v}"}`, `<user username="a" password="${v}"/>`]) assert.ok(!redactSecrets(s).includes(v), s);
  for (const u of ['docker -p ', 'password="', 'value="', '-----BEGIN ', 'eyJ.', 'A_KEY=ab ', 'a:b@', '://', 'Authorization: ', '<password>', 'machine x ']) {
    const s = u.repeat(Math.ceil(1_000_000 / u.length));
    const t0 = performance.now();
    redactSecrets(s);
    assert.ok(performance.now() - t0 < 3000, `${JSON.stringify(u)}: ${Math.round(performance.now() - t0)} ms`);
  }
});

// ------------------------------------------------------------ T391: per-call settles on errors and cut-off responses

test('HOLDS T391: the metering proxy settles every admitted call exactly once, with its own usage, when the response is cut off mid-stream, the upstream refuses the connection, answers a redirect or a 500, or the client goes away', async () => {
  const { startMeteringProxy } = await import('../src/core/eval/external.js');
  const http = await import('node:http');
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const b = JSON.parse(raw || '{}');
      const mode = b.messages?.[0]?.content as string;
      if (mode === 'cut') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'x'.repeat(400) } }] })}\n\n`);
        setTimeout(() => res.socket?.destroy(), 30);
      } else if (mode === 'redirect') {
        res.writeHead(302, { location: 'http://127.0.0.1:1/' });
        res.end();
      } else if (mode === 'err500') {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end('{"error":{"message":"boom"}}');
      } else if (mode === 'slow') {
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: 'x' } }], usage: { prompt_tokens: 3, completion_tokens: 7 } }));
        }, 200);
      }
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const settled: [string, number | undefined, boolean | undefined][] = [];
  const mk = (base: string) =>
    startMeteringProxy(base, {
      admit: (body: Buffer) => {
        const mine = JSON.parse(body.toString('utf8')).messages[0].content as string;
        return { settle: (u: { completion?: number; estimated?: boolean } | undefined) => settled.push([mine, u?.completion, u?.estimated]) };
      },
    });
  const proxy = await mk(`http://127.0.0.1:${(srv.address() as { port: number }).port}/v1`);
  const dead = await mk('http://127.0.0.1:1/v1');
  try {
    const send = (p: { url: string }, mode: string, signal?: AbortSignal) =>
      fetch(`${p.url}/chat/completions`, { method: 'POST', signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm', max_tokens: 50, messages: [{ role: 'user', content: mode }] }) })
        .then((r) => r.text())
        .catch(() => 'client error');
    await send(proxy, 'cut');
    await send(proxy, 'redirect');
    await send(proxy, 'err500');
    await send(dead, 'refused');
    const ac = new AbortController();
    const slow = send(proxy, 'slow', ac.signal);
    setTimeout(() => ac.abort(), 50);
    await slow;
    await new Promise((r) => setTimeout(r, 400));
    const by = (m: string) => settled.filter((s) => s[0] === m);
    for (const m of ['cut', 'redirect', 'err500', 'refused', 'slow']) assert.equal(by(m).length, 1, `${m} settled once: ${JSON.stringify(settled)}`);
    assert.equal(by('cut')[0]![2], true, 'a cut-off response is billed as estimated');
    assert.ok((by('cut')[0]![1] ?? 0) > 0, 'what was generated before the cut is billed');
    assert.deepEqual(by('slow')[0]!.slice(1), [7, false], 'a client that went away: the upstream call completes and is billed with its own usage');
  } finally {
    await proxy.close();
    await dead.close();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});
