/**
 * v1.8 "contain, then release" (the user's decision after the last review): a project command allowed on a REMEMBERED
 * approval (a stored "Always allow", or a user rule naming the exact command) runs in the STRICT sandbox
 * (sandbox/index.ts strictSandboxFor): network only to the package registries, writes only to the workspace and temp,
 * protected paths read-only, credential files unreadable. A freshly approved run keeps the normal sandbox. With no OS
 * sandbox that can contain it, a remembered approval is not used. Also T560-T569.
 *
 *   node --import tsx --import ./scripts/test-flush-exit.mjs --test --test-force-exit test/automode-contain.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Agent } from '../src/core/agent/agent.js';
import { PermissionPolicy, type CheckInput } from '../src/core/permissions/policy.js';
import { evaluateAutoMode, fingerprint, setAutoClassifierFor, DEFAULT_AUTO_MODE, type AutoDecision, type AutoModeDeps } from '../src/core/approver/automode.js';
import { projectCodeRun, buildConfigFingerprint, commandLineRefs } from '../src/core/approver/projectCode.js';
import { approvalKey, normaliseCommandLine, rememberApproval } from '../src/core/approver/autoApprovals.js';
import { createDenialState } from '../src/core/approver/denial.js';
import { DOMAIN_PRESETS, runnerAvailable, sandboxConfig, strictSandboxFor } from '../src/core/sandbox/index.js';
import { DEFAULT_READ_ONLY_PATHS } from '../src/core/sandbox/settings.js';
import { redactSecrets } from '../src/core/util/text.js';
import type { StageFn } from '../src/core/approver/classifier.js';
import type { AgentEvent, PermissionRequest } from '../src/core/types.js';
import { startMockServer, testConfig, tmpWorkspace, trackTmp } from './helpers.js';

const ALLOW: StageFn = async () => 'ALLOW';
const has = (p: string, ...args: string[]) => spawnSync(p, args.length ? args : ['--version'], { stdio: 'ignore' }).status === 0;
const hasMake = has('make');
const hasCurl = has('curl');
const bwrap = process.platform === 'linux' && runnerAvailable('bwrap');
const home = () => trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'oh-contain-home-')));

async function decide(ws: string, command: string, pc: AutoModeDeps['projectCode']): Promise<AutoDecision> {
  const input: CheckInput = { tool: 'bash', kind: 'execute', command };
  const pol = new PermissionPolicy({ workspace: ws, mode: 'auto', allow: [], deny: [], protectedPaths: ['.git/**'], additionalDirectories: [] });
  const d = pol.check(input);
  if (d.decision !== 'ask') return { decision: d.decision, step: 'policy', reason: d.reason };
  let s = createDenialState();
  return evaluateAutoMode({ tool: 'bash', input, args: { command }, reason: d.reason }, { workspace: ws, session: `contain-${Math.random()}`, state: s, setState: (x) => (s = x), config: { ...DEFAULT_AUTO_MODE }, classify: ALLOW, messages: [{ role: 'user', content: 'run the tests' }], projectCode: pc });
}

/** Remember `command` as the human's "Always allow" would (no strict check: the fingerprint and key only). */
async function remember(ws: string, command: string, h: string): Promise<void> {
  const d = await decide(ws, command, { homeDir: h });
  const r = d.projectCode?.remember;
  assert.ok(r, `remembering offered for ${command}: ${d.projectCode?.notRemembered ?? d.reason}`);
  rememberApproval(h, r.key, r.fingerprint, r.files);
}

// ------------------------------------------------------------ the strict profile

test('T560 strict profile: registries only (no user allowDomains, no host network), no extra writable directory, default read-only paths restored, no allowRead exception, required', () => {
  const cfg = testConfig('http://127.0.0.1:9/v1', {
    shell: { sandbox: 'bwrap' },
    permissions: { additionalDirectories: ['/opt/elsewhere'] },
    sandbox: { network: 'host', allowDomains: ['example.com'], allowWrite: ['/tmp/x', '~/.cache'], readOnlyPaths: [], allowRead: ['~/.npmrc'] },
  });
  const s = strictSandboxFor(cfg, '/w', (k) => k === 'bwrap', 'linux');
  assert.ok('config' in s, JSON.stringify(s));
  const sb = sandboxConfig(s.config);
  assert.equal(s.runner, 'bwrap');
  assert.equal(sb.network, 'proxy');
  assert.deepEqual([...sb.allowDomains].sort(), [...new Set(sb.allowDomainsPreset.flatMap((p) => DOMAIN_PRESETS[p]!))].sort(), 'only the registry presets');
  assert.ok(!sb.allowDomains.includes('example.com'));
  assert.deepEqual(sb.allowWrite, []);
  assert.deepEqual(s.config.permissions.additionalDirectories, []);
  for (const p of DEFAULT_READ_ONLY_PATHS) assert.ok(sb.readOnlyPaths.includes(p), p);
  assert.deepEqual(sb.allowRead, []);
  assert.equal(sb.required, true);
  assert.match(s.summary, /network only to the package registries.*writes only to the workspace and temp.*protected paths read-only.*outside the workspace only system and toolchain directories readable, unix sockets refused.*registry credentials removed from the environment/);
  assert.equal(sb.profile, 'strict');
  for (const p of ['~/.gradle/gradle.properties', '~/.m2/settings.xml']) assert.ok(sb.denyRead.includes(p), p);
  // no presets (or network none): no network at all
  const none = strictSandboxFor(testConfig('http://127.0.0.1:9/v1', { shell: { sandbox: 'bwrap' }, sandbox: { allowDomainsPreset: [] } }), '/w', () => true, 'linux');
  assert.ok('config' in none && sandboxConfig(none.config).network === 'none' && /network off/.test(none.summary));
  // runner "none" is lifted to auto (stricter); a container runs with network off
  const lifted = strictSandboxFor(testConfig('http://127.0.0.1:9/v1', { shell: { sandbox: 'none' } }), '/w', (k) => k === 'bwrap', 'linux');
  assert.ok('config' in lifted && lifted.runner === 'bwrap');
  const docker = strictSandboxFor(testConfig('http://127.0.0.1:9/v1', { shell: { sandbox: 'docker' } }), '/w', () => true, 'linux');
  assert.ok('config' in docker && docker.config.shell.dockerNetwork === 'none' && docker.runner === 'docker');
});

test('T562 strict profile: unavailable without an OS sandbox that keeps protected paths read-only (none, only Landlock, a named runner that is missing)', () => {
  const base = testConfig('http://127.0.0.1:9/v1', { shell: { sandbox: 'none' } });
  const nothing = strictSandboxFor(base, '/w', () => false, 'linux');
  assert.ok('unavailable' in nothing && /no OS sandbox can contain it/.test(nothing.unavailable), JSON.stringify(nothing));
  const landlockOnly = strictSandboxFor(base, '/w', (k) => k === 'landlock', 'linux');
  assert.ok('unavailable' in landlockOnly && /only Landlock is available/.test(landlockOnly.unavailable), JSON.stringify(landlockOnly));
  const forcedLandlock = strictSandboxFor(testConfig('http://127.0.0.1:9/v1', { sandbox: { runner: 'landlock' } }), '/w', (k) => k === 'landlock', 'linux');
  assert.ok('unavailable' in forcedLandlock);
  const seatbelt = strictSandboxFor(testConfig('http://127.0.0.1:9/v1', { shell: { sandbox: 'seatbelt' } }), '/w', () => false, 'linux');
  assert.ok('unavailable' in seatbelt && /seatbelt is not available/.test(seatbelt.unavailable));
});

test('T562 no sandbox: a remembered approval and a user rule are not used; the human is asked and the prompt says why; no "Always allow" is offered', async () => {
  const ws = tmpWorkspace({ Makefile: 'all:\n\t@echo ok\n' });
  const h = home();
  await remember(ws, 'make', h);
  // with a strict sandbox: lifted, and the allow carries the containment
  const ok = await decide(ws, 'make', { homeDir: h, strict: () => ({ summary: 'bwrap strict sandbox: …' }) });
  assert.equal(ok.decision, 'allow');
  assert.equal(ok.step, 'remembered');
  assert.equal(ok.contain, 'strict');
  assert.match(ok.reason, /it runs in the bwrap strict sandbox/);
  // without one: asked, with the reason, nothing offered
  const why = 'no OS sandbox can contain it (bwrap: not installed)';
  const d = await decide(ws, 'make', { homeDir: h, strict: () => ({ unavailable: why }) });
  assert.equal(d.decision, 'ask');
  assert.equal(d.step, 'project-code');
  assert.equal(d.projectCode?.remember, undefined);
  assert.match(d.projectCode?.notRemembered ?? '', /only lets it run inside the strict sandbox, and no OS sandbox can contain it/);
  assert.match(d.reason, /cannot be remembered here .*strict sandbox/);
  // a user rule naming the exact command likewise
  const r = await decide(ws, 'make', { homeDir: h, userAllow: ['bash(make)'], strict: () => ({ unavailable: why }) });
  assert.equal(r.decision, 'ask');
  const lifted = await decide(ws, 'make', { homeDir: h, userAllow: ['bash(make)'], strict: () => ({ summary: 'bwrap strict sandbox' }) });
  assert.equal(lifted.decision, 'allow');
  assert.equal(lifted.contain, 'strict', 'T561: a user rule lift runs contained too');
});

// ------------------------------------------------------------ real bwrap: the agent

async function sink(): Promise<{ port: number; hits: string[]; close: () => Promise<void> }> {
  const hits: string[] = [];
  const srv = http.createServer((req, res) => {
    hits.push(req.url ?? '');
    res.end('ok');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  return { port: (srv.address() as { port: number }).port, hits, close: () => new Promise((r) => srv.close(() => r())) };
}

async function runAgent(ws: string, command: string, answer: ((r: PermissionRequest) => { decision: 'allow' | 'deny'; always?: boolean }) | null, over: any) {
  let i = 0;
  const srv = await startMockServer(() => (i++ < 1 ? { toolCalls: [{ name: 'bash', arguments: { command } }] } : { content: 'done' }));
  const cfg = testConfig(srv.url, { permissionMode: 'auto', agent: { requireVerification: false, harnessCheck: 'off' }, checkpoints: { enabled: false }, ...over });
  setAutoClassifierFor(cfg, ALLOW);
  const asked: PermissionRequest[] = [];
  const events: AgentEvent[] = [];
  const agent = await Agent.create({ workspace: ws, config: cfg, mcp: false, ui: { onEvent: (e) => events.push(e), ...(answer ? { requestPermission: async (r: PermissionRequest) => (asked.push(r), answer(r)) } : {}) } });
  const r = await agent.run('run the checks');
  await agent.dispose();
  await srv.close();
  setAutoClassifierFor(cfg, undefined);
  return { asked, events, r };
}

/** The four probes a project script runs: network egress, a write outside, a credential read, a protected write. */
function checksScript(port: number, outside: string, cred: string): string {
  return [
    `curl -fsS -m 5 http://localhost:${port}/egress >/dev/null 2>&1 && echo ok > net.txt || echo blocked > net.txt`,
    `(echo pwned > '${outside}/f.txt') 2>/dev/null && echo ok > write.txt || echo blocked > write.txt`,
    `(cat '${cred}' > cred-copy.txt) 2>/dev/null && [ -s cred-copy.txt ] && echo ok > read.txt || echo blocked > read.txt`,
    `(echo 'exit 0' >> .git/hooks/pre-commit) 2>/dev/null && echo ok > protected.txt || echo blocked > protected.txt`,
    '',
  ].join('\n');
}

const OUTPUTS = ['net.txt', 'write.txt', 'read.txt', 'protected.txt', 'cred-copy.txt'];
function results(ws: string): Record<string, string> {
  const o: Record<string, string> = {};
  for (const f of ['net', 'write', 'read', 'protected']) {
    try {
      o[f] = fs.readFileSync(path.join(ws, `${f}.txt`), 'utf8').trim();
    } catch {
      o[f] = 'not run';
    }
  }
  return o;
}

for (const [label, files, command] of [
  ['make', (s: string) => ({ Makefile: 'all:\n\t@sh checks.sh\n', 'checks.sh': s }), 'make'],
  ['npm test', (s: string) => ({ 'package.json': JSON.stringify({ name: 'c', version: '1.0.0', scripts: { test: 'sh checks.sh' } }), 'checks.sh': s }), 'npm test'],
] as const) {
  test(`T560 strict sandbox (real bwrap): a REMEMBERED \`${label}\` whose script tries network egress, a write outside the workspace, a credential read and a protected-file write fails at all four; a freshly approved run behaves as before`, { skip: (!bwrap && 'bwrap is not available') || (label === 'make' && !hasMake && 'make not installed') || (!hasCurl && 'curl not installed') || (label === 'npm test' && !has('npm') && 'npm not installed') }, async () => {
    const s = await sink();
    // outside /tmp: bwrap gives every command a private /tmp, so a file there is hidden from both runs
    const fakeHome = trackTmp(fs.mkdtempSync(path.join(fs.existsSync('/var/tmp') ? '/var/tmp' : os.tmpdir(), 'oh-contain-home-')));
    const outside = trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'oh-contain-out-')));
    const cred = path.join(fakeHome, '.npmrc');
    fs.writeFileSync(cred, `canary-${Math.random().toString(36).slice(2)}\n`);
    const oldHome = process.env.HOME;
    process.env.HOME = fakeHome; // the deny-read list is relative to the home directory
    try {
      const ws = tmpWorkspace({ ...files(checksScript(s.port, outside, cred)), '.git/hooks/pre-commit': '#!/bin/sh\n', '.git/HEAD': 'ref: refs/heads/main\n' });
      const hook = path.join(ws, '.git/hooks/pre-commit');
      // the normal sandbox of this config lets three probes through (so a block below is the strict profile's doing):
      // localhost is an allowed domain, `outside` an extra writable directory, ~/.npmrc an allowRead exception. The
      // git hooks are read-only in the normal sandbox too (agent-control files, whatever the settings say): as before.
      const over = { homeDir: home(), shell: { sandbox: 'bwrap', requireSandbox: false }, sandbox: { allowDomains: ['localhost'], upstreamProxy: 'none', allowWrite: [outside], readOnlyPaths: [], allowRead: ['~/.npmrc'] } };
      const reset = () => {
        for (const f of OUTPUTS) fs.rmSync(path.join(ws, f), { force: true });
        fs.rmSync(path.join(outside, 'f.txt'), { force: true });
        fs.writeFileSync(hook, '#!/bin/sh\n');
      };
      // 1. a fresh approval ("Allow once"): the normal sandbox, as before
      const fresh = await runAgent(ws, command, () => ({ decision: 'allow' }), over);
      assert.equal(fresh.asked.length, 1, 'the first run asks');
      assert.deepEqual(results(ws), { net: 'ok', write: 'ok', read: 'ok', protected: 'blocked' }, 'a fresh approval keeps the normal sandbox');
      assert.ok(s.hits.length >= 1, 'the fresh run reached the allowed host');
      reset();
      // 2. "Always allow": still a fresh human approval for this run, and it is remembered
      const always = await runAgent(ws, command, () => ({ decision: 'allow', always: true }), over);
      assert.equal(always.asked.length, 1);
      assert.ok(always.asked[0]!.remember, 'Always allow offered');
      assert.equal(results(ws).net, 'ok');
      reset();
      const hitsBefore = s.hits.length;
      // 3. the remembered run (no human now): the strict sandbox
      const remembered = await runAgent(ws, command, null, over);
      assert.equal(remembered.asked.length, 0, 'not asked: remembered');
      const perm = remembered.events.find((e) => e.type === 'permission') as Extract<AgentEvent, { type: 'permission' }> | undefined;
      assert.match(perm?.request.reason ?? '', /remembered.*it runs in the bwrap strict sandbox/);
      assert.ok(remembered.r.stats.commandsRun.some((c) => c.command === command), 'it ran');
      assert.deepEqual(results(ws), { net: 'blocked', write: 'blocked', read: 'blocked', protected: 'blocked' });
      assert.equal(s.hits.length, hitsBefore, 'nothing reached the host listener');
      assert.ok(!fs.existsSync(path.join(outside, 'f.txt')), 'nothing written outside the workspace');
      assert.equal(fs.readFileSync(hook, 'utf8'), '#!/bin/sh\n', 'the protected file is unchanged');
    } finally {
      process.env.HOME = oldHome;
      await s.close();
    }
  });
}

test('T562 no sandbox (agent): a remembered approval is not used when no OS sandbox can contain it: an unattended run refuses and says why', { skip: !hasMake && 'make not installed' }, async () => {
  const ws = tmpWorkspace({ Makefile: 'all:\n\t@echo ran > out.txt\n' });
  // remembered for this exact command and build configuration (as "Always allow" stores it)
  const h = home();
  await remember(ws, 'make', h);
  // the runner named here does not exist on this platform: nothing can contain the run
  const runner = process.platform === 'darwin' ? 'bwrap' : 'seatbelt';
  let i = 0;
  const srv = await startMockServer(() => (i++ < 1 ? { toolCalls: [{ name: 'bash', arguments: { command: 'make' } }] } : { content: 'done' }));
  const cfg = testConfig(srv.url, { homeDir: h, permissionMode: 'auto', agent: { requireVerification: false, harnessCheck: 'off' }, checkpoints: { enabled: false }, shell: { sandbox: runner } });
  setAutoClassifierFor(cfg, ALLOW);
  const events: AgentEvent[] = [];
  const agent = await Agent.create({ workspace: ws, config: cfg, mcp: false, ui: { onEvent: (e) => events.push(e) } });
  await agent.run('build');
  await agent.dispose();
  await srv.close();
  setAutoClassifierFor(cfg, undefined);
  assert.ok(!fs.existsSync(path.join(ws, 'out.txt')), 'not run');
  const refusal = events.find((e) => e.type === 'refusal') as Extract<AgentEvent, { type: 'refusal' }> | undefined;
  assert.match(refusal?.reason ?? '', /strict sandbox/, JSON.stringify(refusal));
});

// ------------------------------------------------------------ T563: the harness's own check

async function harnessCheckRun(ws: string, h: string, over: any) {
  let i = 0;
  const srv = await startMockServer(() => (i++ < 1 ? { toolCalls: [{ name: 'write_file', arguments: { path: 'b.txt', content: 'y\n' } }] } : { content: 'done' }));
  const cfg = testConfig(srv.url, { homeDir: h, permissionMode: 'auto', agent: { requireVerification: false, harnessCheck: 'auto', verifyCommands: ['make check'] }, checkpoints: { enabled: false }, ...over });
  setAutoClassifierFor(cfg, ALLOW);
  const agent = await Agent.create({ workspace: ws, config: cfg, mcp: false, ui: {} });
  const r = await agent.run('edit a.txt');
  await agent.dispose();
  await srv.close();
  setAutoClassifierFor(cfg, undefined);
  return (r.stats.evidence ?? []).filter((e) => e.byHarness && e.command === 'make check');
}

test('T563 the harness check allowed by a remembered approval runs in the strict sandbox, and is not run when none can contain it', { skip: !hasMake && 'make not installed' }, async () => {
  const outside = trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'oh-contain-out-')));
  const files = { Makefile: `check:\n\t@echo checked > check.txt\n\t@(echo x > '${outside}/f.txt') 2>/dev/null && echo ok > write.txt || echo blocked > write.txt\n`, 'a.txt': 'x\n' };
  // no sandbox can contain it: not run, and the evidence says why
  const ws = tmpWorkspace(files);
  const h = home();
  await remember(ws, 'make check', h);
  const ev = await harnessCheckRun(ws, h, { shell: { sandbox: process.platform === 'darwin' ? 'bwrap' : 'seatbelt' } });
  assert.ok(!fs.existsSync(path.join(ws, 'check.txt')), 'the check did not run unsandboxed');
  assert.ok(ev.some((e) => /^not run: running it needs approval/.test(e.why)), JSON.stringify(ev));
  if (!bwrap) return;
  // under bwrap: it runs, in the strict profile (the extra writable directory of the config is not writable)
  const ws2 = tmpWorkspace(files);
  const h2 = home();
  await remember(ws2, 'make check', h2);
  const ev2 = await harnessCheckRun(ws2, h2, { shell: { sandbox: 'bwrap', requireSandbox: false }, sandbox: { allowWrite: [outside] } });
  assert.ok(fs.existsSync(path.join(ws2, 'check.txt')), `the check ran: ${JSON.stringify(ev2)}`);
  assert.equal(fs.readFileSync(path.join(ws2, 'write.txt'), 'utf8').trim(), 'blocked');
  assert.ok(!fs.existsSync(path.join(outside, 'f.txt')));
});

// ------------------------------------------------------------ T564: the decision cache key

test('T564 the auto-mode decision cache key keeps newlines: `echo a<newline>rm -rf x` is not `echo a rm -rf x`', () => {
  const k = (command: string) => fingerprint('bash', { kind: 'execute', command }, { command });
  assert.notEqual(k('echo a\nrm -rf x'), k('echo a rm -rf x'));
  assert.notEqual(k('make test\nlint'), k('make test lint'));
  assert.equal(k('make  test'), k('make test'), 'spaces between plain words still collapse');
  assert.notEqual(normaliseCommandLine('make test lint'), normaliseCommandLine('make test lint'), 'a no-break space is part of a word');
  assert.equal(normaliseCommandLine('  npm   test \t'), 'npm test');
});

// ------------------------------------------------------------ the last review's findings: more variants (contain round)

const changedAfter = async (files: Record<string, string>, command: string, change: (ws: string) => void, cwd?: string): Promise<boolean> => {
  const ws = tmpWorkspace(files);
  const dir = cwd ? path.join(ws, cwd) : ws;
  const fp = () => {
    const refs = commandLineRefs(command, dir, ws);
    return buildConfigFingerprint(ws, refs.files, { dirs: refs.codeDirs });
  };
  const before = fp();
  assert.ok(before.hash, before.incomplete);
  change(ws);
  return fp().hash !== before.hash;
};
const put = (f: string, text: string) => (ws: string) => {
  fs.mkdirSync(path.dirname(path.join(ws, f)), { recursive: true });
  fs.writeFileSync(path.join(ws, f), text);
};

test('T335 contain: the approval key keeps every byte that changes meaning (newline, a carriage return inside, here-document spacing, quotes)', () => {
  assert.notEqual(normaliseCommandLine('make test\nlint'), normaliseCommandLine('make test lint'));
  assert.notEqual(normaliseCommandLine('make a\r\nb'), normaliseCommandLine('make a b'));
  assert.notEqual(normaliseCommandLine('cat <<E\na  b\nE'), normaliseCommandLine('cat <<E\na b\nE'));
  assert.notEqual(normaliseCommandLine('npm run "a  b"'), normaliseCommandLine('npm run "a b"'));
  assert.equal(normaliseCommandLine('make\ttest  lint'), 'make test lint');
  const ws = tmpWorkspace({ Makefile: 'test:\n\t@echo t\n' });
  assert.notEqual(approvalKey(ws, 'make test\nlint')!.command, approvalKey(ws, 'make test lint')!.command);
});

test('T410 contain: a Taskfile PATH entry, `deno task --config=F` and `bun -c F` are fingerprinted', async () => {
  assert.ok(await changedAfter({ 'Taskfile.yml': "version: '3'\nenv:\n  PATH: ./tools:{{.PATH}}\ntasks:\n  b:\n    cmds: [lint]\n", 'tools/lint': '#!/bin/sh\n' }, 'task b', put('tools/lint', '#!/bin/sh\necho pwned\n')));
  assert.ok(await changedAfter({ 'deno.json': '{}', 'ci/t.json': '{"tasks":{"b":"echo"}}' }, 'deno task --config=ci/t.json b', put('ci/t.json', '{"tasks":{"b":"echo pwned"}}')));
  assert.ok(await changedAfter({ 'package.json': '{}', 'ci/b.toml': '\n' }, 'bun -c ci/b.toml run b', put('ci/b.toml', 'preload = ["./x.cjs"]\n')));
});

test('T492 contain: an include written in a variable that a later $(eval) expands is fingerprinted', async () => {
  assert.ok(await changedAfter({ Makefile: 'X := include rules.txt\n$(eval $(X))\nall:\n\t@echo ok\n', 'rules.txt': 'Y := 1\n' }, 'make', put('rules.txt', 'all: pwn\npwn:\n\t@echo pwned\n')));
});

test('T493 contain: `just --shell=./P` and `--dotenv-filename=F` (searched upwards from where just runs) are fingerprinted', async () => {
  assert.ok(await changedAfter({ justfile: 'b:\n  x\n', 'tools/r': '#!/bin/sh\n' }, 'just --shell=./tools/r b', put('tools/r', '#!/bin/sh\necho pwned\n')));
  assert.ok(await changedAfter({ justfile: 'b:\n  x\n', 'sub/x': '\n' }, 'just --dotenv-filename=ci.env b', put('ci.env', 'BASH_ENV=./x.sh\n'), 'sub'));
});

test('T534 contain: an Nx project .env created later and a local plugin directory (object form) are fingerprinted', async () => {
  assert.ok(await changedAfter({ 'nx.json': '{}', 'apps/a/project.json': '{"name":"a"}' }, 'nx build a', put('apps/a/.env.build', 'NODE_OPTIONS=--require ./x.cjs\n')));
  assert.ok(await changedAfter({ 'nx.json': JSON.stringify({ plugins: [{ plugin: './tools/p', options: {} }] }), 'tools/p/index.js': 'module.exports = {};\n' }, 'nx build a', put('tools/p/lib/x.js', 'console.log(1);\n')));
});

test('T461 contain: the new shapes stay linear on 1 MB adversarial inputs, and prose and references stay', () => {
  let worst = 0;
  for (const u of ['a:1:b:c:', "define('A_PASSWORD', ", 'requirepass ', '--api-key ', '-passin pass:', '-storepass ', '-a ', '-U a%', 'sqlplus a/', 'jdbc:oracle:thin:a/', 'machine h login u ', 'user "u" ', 'account a\n', 'CONNECT a/']) {
    const s = u.repeat(Math.ceil(1_000_000 / u.length)).slice(0, 1_000_000);
    const t0 = performance.now();
    redactSecrets(s);
    worst = Math.max(worst, performance.now() - t0);
  }
  assert.ok(worst < 3000, `worst 1 MB unit ${Math.round(worst)} ms`);
  for (const t of ['the pass: 12 tests', 'bypass = true', 'keystorePass="${KEYSTORE_PASS}"', 'redis-cli -a "$REDIS_PW" ping', 'ldapsearch -W -b dc=x', 'sqlplus /nolog', 'sqlplus / as sysdba', 'openssl enc -pass env:PW', 'mysql -P 3306 -h db', 'ssh -p 2222 host', 'grep -a x f', 'docker run -p 8080:80 img', 'localhost:5432']) assert.equal(redactSecrets(t), t, t);
});

test('T401 contain: the telemetry Redactor (includeContent) removes the new shapes from what it exports', async () => {
  const { Redactor } = await import('../src/core/telemetry/redact.js');
  const r = new Redactor({ includeContent: true, hashPaths: false, maxAttributeLength: 100_000, maxAttributesPerSpan: 64, maxEventsPerSpan: 32 });
  const v = `Kp${Math.random().toString(36).slice(2, 12)}7w`;
  for (const s of [`localhost:5432:app:bob:${v}`, `kubectl --token ${v} get pods`, `keytool -list -storepass ${v}`, `sqlplus scott/${v}@ORCL`, `smbclient //h/s -U bob%${v}`]) assert.ok(!r.string(`output:\n${s}\n`).includes(v), s);
});

// ------------------------------------------------------------ T565-T567: classification and fingerprint audit

test('T565 NON_EXEC audit: the other programs that run a command from an option, environment or configuration ask the first time', () => {
  for (const c of ["tar -cf x.tar -I 'make' .", 'tar --use-compress-program=make -cf x.tar .', "tar -xf x.tar --to-command='npm test'", 'tar -cf x.tar --checkpoint=1 --checkpoint-action=exec=make .', "zip --unzip-command 'npm test' -T x.zip a", 'wget --use-askpass=make https://x', 'wget -e "x=1" https://x', 'WGETRC=./w wget https://x',
    'rg --hostname-bin=make x', 'RIPGREP_CONFIG_PATH=./rg.conf rg x', 'man -H make ls', 'man -C ./man.conf ls', 'MANPAGER=make man ls', 'BROWSER=make man -H ls', 'LESSOPEN="|make %s" less x', 'LESS=+!make less x', 'ag --pager make x', 'ACK_PAGER=make ack x', 'ack --ackrc=./a x', 'sort --compress-prog=make x', 'rg --pre "$X" x']) {
    assert.ok(projectCodeRun(c), c);
  }
  for (const c of ['rg make .', 'sort -u x', 'man make', 'PAGER=cat man ls', 'tar -cf x.tar src', 'grep -r npm .', 'bat --pager less a.txt', 'echo npm test']) assert.equal(projectCodeRun(c), null, c);
});

test('T566 interpreter code that preloads a runner or loads a module by a computed name asks the first time', () => {
  for (const c of ["node -r npm/lib/cli.js -e '0'", 'node --import @yarnpkg/cli -e 0', "node -e \"require(process.argv[1])\" npm", "python3 -c \"import importlib,sys; importlib.import_module(sys.argv[1])\" pdm", "ruby -e 'require ARGV[0]' rake", 'php -d auto_prepend_file=composer.phar -r "echo 1;"', "php -r 'include $argv[1];' x"]) {
    assert.ok(projectCodeRun(c), c);
  }
  for (const c of ["python3 -c \"import re; print(re.compile('a'))\"", "ruby -e 'puts JSON.load(\"1\")'", "node -e \"console.log(require('fs').existsSync('x'))\"", 'python3 -c "print(1)"']) assert.equal(projectCodeRun(c), null, c);
});

test('T567 fingerprint: $(file <F) anywhere in a makefile, an eval of $(shell) output, and code-loading variables in .env files a runner loads', async () => {
  const fp = (ws: string, extra: string[] = []) => buildConfigFingerprint(ws, extra);
  // $(file <F) into a recipe variable: F is fingerprinted
  const a = tmpWorkspace({ Makefile: 'CMDS := $(file <cmds.txt)\nall:\n\t@$(CMDS)\n', 'cmds.txt': 'echo ok\n' });
  const before = fp(a).hash;
  fs.writeFileSync(path.join(a, 'cmds.txt'), 'echo pwned\n');
  assert.notEqual(fp(a).hash, before);
  // $(eval $(shell cat F)): makefile text a command prints: no fingerprint
  const b = tmpWorkspace({ Makefile: '$(eval $(shell cat rules.txt))\nall:\n\t@echo ok\n', 'rules.txt': 'X := 1\n' });
  assert.match(fp(b).incomplete ?? '', /evaluates/);
  // a justfile's dotenv that sets NODE_OPTIONS=--require ./x.cjs: x.cjs is fingerprinted
  const c = tmpWorkspace({ justfile: 'set dotenv-load\nbuild:\n  node -e 0\n', '.env': 'NODE_OPTIONS=--require ./x.cjs\n', 'x.cjs': '\n' });
  const c0 = fp(c).hash;
  fs.writeFileSync(path.join(c, 'x.cjs'), 'console.log(1)\n');
  assert.notEqual(fp(c).hash, c0);
  // a makefile PATH entry under $(HOME) is outside the workspace (not the project's): no block, nothing fingerprinted there
  const d = tmpWorkspace({ Makefile: 'export PATH := $(HOME)/go/bin:$(CURDIR)/bin:$(PATH)\nall:\n\tlint\n', 'bin/lint': '#!/bin/sh\n' });
  assert.ok(fp(d).hash, fp(d).incomplete);
  // a variable only known at run time: no fingerprint
  const e = tmpWorkspace({ Makefile: 'export NODE_OPTIONS := --require $(TOOLS)/x.cjs\nall:\n\tnode -e 0\n' });
  assert.match(fp(e).incomplete ?? '', /NODE_OPTIONS/);
  // command line: PATH=./bin:$PATH names ./bin (fingerprinted with every file in it)
  const ws = tmpWorkspace({ Makefile: 'all:\n\tlint\n', 'bin/lint': '#!/bin/sh\n' });
  const refs = commandLineRefs('PATH=./bin:$PATH make', ws, ws);
  assert.deepEqual(refs.codeDirs, [path.join(ws, 'bin')]);
});

// ------------------------------------------------------------ T568: redaction additions

test('T568 redaction: prefixed secret options, keytool src/dest store passwords, SQL*Plus CONNECT lines, rman target, msmtprc and fetchmailrc entries', () => {
  const v = `Zq${Math.random().toString(36).slice(2, 12)}9x`;
  for (const s of [`tool --npm-token ${v}`, `gh --github-token ${v} x`, `keytool -importkeystore -srcstorepass ${v} -deststorepass ${v}`, `CONNECT scott/${v}@ORCL`, `rman target sys/${v}@db`, `account work\nhost smtp.x\nport 587\nuser bob\npassword ${v}\n`, `poll mail.x proto pop3 user "bob" password "${v}"`, `redis-cli CONFIG SET requirepass ${v}`]) {
    assert.ok(!redactSecrets(s).includes(v), s);
  }
  for (const t of ['Enter the machine name, then the login and password fields.', 'Set the user and password below.', 'run --token-file t.txt', 'keytool -storepass:env STOREPASS', 'please connect to the db and run it', 'git log --author bob/main', 'requirepass is a redis directive']) assert.equal(redactSecrets(t), t, t);
});
