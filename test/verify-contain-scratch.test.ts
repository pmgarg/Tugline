/**
 * Independent confirming review of the "contain, then release" change set (0e5cef4 shell, 101dff6 auto).
 * "HOLDS ..." probes pass; the "BROKEN ..." probes failed on 3a596f9 with the real-tool effect and are "FIXED ..." since
 * (regressions in test/contain-blockers.test.ts).
 *
 *   node --import tsx --import ./scripts/test-flush-exit.mjs --test --test-force-exit test/verify-contain-scratch.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { strictSandboxFor, sandboxConfig, sandboxWrapper, proxyFor } from '../src/core/sandbox/index.js';
import { execCommand } from '../src/core/tools/shell.js';
import { PermissionPolicy } from '../src/core/permissions/policy.js';
import { readOnlyRootsInfo, protectedSet } from '../src/core/permissions/protectFs.js';
import { testConfig, tmpWorkspace, trackTmp, startMockServer } from './helpers.js';
import { Agent } from '../src/core/agent/agent.js';
import { evaluateAutoMode, setAutoClassifierFor, DEFAULT_AUTO_MODE } from '../src/core/approver/automode.js';
import { rememberApproval } from '../src/core/approver/autoApprovals.js';
import { createDenialState } from '../src/core/approver/denial.js';
import type { AgentEvent } from '../src/core/types.js';
import { projectCodeRun as pcRun, buildConfigFingerprint as bcf, commandLineRefs as clr } from '../src/core/approver/projectCode.js';
import { normaliseCommandLine as ncl } from '../src/core/approver/autoApprovals.js';
import { redactSecrets } from '../src/core/util/text.js';

const ALLOW = async () => 'ALLOW' as const;
async function rememberCmd(ws: string, command: string, h: string): Promise<void> {
  const input = { tool: 'bash', kind: 'execute' as const, command };
  const pol = new PermissionPolicy({ workspace: ws, mode: 'auto', allow: [], deny: [], protectedPaths: ['.git/**'], additionalDirectories: [] });
  const d0 = pol.check(input);
  let st = createDenialState();
  const d = await evaluateAutoMode({ tool: 'bash', input, args: { command }, reason: d0.reason }, { workspace: ws, session: `vc-${Math.random()}`, state: st, setState: (x) => (st = x), config: { ...DEFAULT_AUTO_MODE }, classify: ALLOW as any, messages: [{ role: 'user', content: 'run' }], projectCode: { homeDir: h } });
  const r = d.projectCode?.remember;
  assert.ok(r, `remember offered: ${d.projectCode?.notRemembered ?? d.reason}`);
  rememberApproval(h, r.key, r.fingerprint, r.files);
}
async function rememberedRun(ws: string, command: string, h: string, over: any = {}) {
  let i = 0;
  const srv = await startMockServer(() => (i++ < 1 ? { toolCalls: [{ name: 'bash', arguments: { command } }] } : { content: 'done' }));
  const cfg = testConfig(srv.url, { homeDir: h, permissionMode: 'auto', agent: { requireVerification: false, harnessCheck: 'off' }, checkpoints: { enabled: false }, shell: { sandbox: 'bwrap', requireSandbox: false }, ...over });
  setAutoClassifierFor(cfg, ALLOW as any);
  const events: AgentEvent[] = [];
  const agent = await Agent.create({ workspace: ws, config: cfg, mcp: false, ui: { onEvent: (e) => events.push(e) } });
  await agent.run('run the checks');
  await agent.dispose();
  await srv.close();
  setAutoClassifierFor(cfg, undefined);
  return events;
}

const BWRAP = process.platform === 'linux' && (() => {
  try {
    execFileSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-net', '--', '/bin/true'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const avail = (k: string) => k === 'bwrap' && BWRAP;
const varTmp = () => trackTmp(fs.mkdtempSync(path.join(fs.existsSync('/var/tmp') ? '/var/tmp' : os.tmpdir(), 'oh-vc-')));

/** the user config is as wide as it gets; the strict profile must ignore all of it */
const WIDE = { shell: { sandbox: 'none', dockerNetwork: 'bridge' }, sandbox: { network: 'host', allowDomains: ['*', 'localhost'], allowWrite: ['/var/tmp'], allowRead: ['~/.npmrc', '~/.ssh'], readOnlyPaths: [], unixSockets: 'allow', upstreamProxy: 'none' }, permissions: { additionalDirectories: ['/var/tmp'] } };

function strict(ws: string, over: any = WIDE) {
  const cfg = testConfig('http://unused', over);
  const s = strictSandboxFor(cfg, ws, avail as any);
  assert.ok('config' in s, JSON.stringify(s));
  return s.config;
}

async function run(cfg: any, ws: string, line: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const wrap = sandboxWrapper(cfg, ws, avail as any)!;
  const r = await execCommand({ shellCommand: line, cwd: ws, timeoutMs: 20_000, env, wrap });
  return r.output;
}

test('HOLDS strict profile overrides every widening a config can carry (network host, allowDomains *, allowWrite, allowRead, runner none, dockerNetwork bridge, unixSockets allow, additionalDirectories)', () => {
  const ws = tmpWorkspace({});
  const c = strict(ws);
  const sb = sandboxConfig(c);
  assert.equal(sb.network, 'proxy');
  assert.ok(!sb.allowDomains.includes('*') && !sb.allowDomains.includes('localhost'), sb.allowDomains.join(','));
  assert.deepEqual(sb.allowWrite, []);
  assert.deepEqual(sb.allowRead, []);
  assert.equal(sb.unixSockets, 'deny');
  assert.equal(sb.required, true);
  assert.deepEqual(c.permissions.additionalDirectories, []);
  assert.ok(sb.readOnlyPaths.includes('.git/hooks') && sb.readOnlyPaths.includes('.envrc'));
  // docker per command: network forced off
  const d = strictSandboxFor(testConfig('http://unused', { shell: { sandbox: 'docker', dockerNetwork: 'bridge' } }), ws, avail as any);
  assert.ok('config' in d && d.config.shell.dockerNetwork === 'none');
  // landlock only / nothing: unavailable
  const ll = strictSandboxFor(testConfig('http://unused', { shell: { sandbox: 'landlock' } }), ws, ((k: string) => k === 'landlock') as any, 'linux');
  assert.ok('unavailable' in ll);
});

test('HOLDS (real bwrap) strict run: no direct TCP to a host listener, no proxy hop to a non-registry host, no DNS, no write outside workspace/tmp, credential stores unreadable, protected control files read-only', { skip: !BWRAP && 'no bwrap' }, async () => {
  const hits: string[] = [];
  const srv = http.createServer((q, r) => (hits.push(q.url ?? ''), r.end('ok')));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as net.AddressInfo).port;
  const fakeHome = varTmp();
  for (const f of ['.ssh/id_ed25519', '.aws/credentials', '.npmrc']) {
    fs.mkdirSync(path.dirname(path.join(fakeHome, f)), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, f), 'CANARY\n');
  }
  const outside = varTmp();
  const oldHome = process.env.HOME;
  process.env.HOME = fakeHome;
  try {
    const ws = tmpWorkspace({ '.git/hooks/pre-commit': '#!/bin/sh\n', '.git/HEAD': 'ref: refs/heads/main\n', '.git/config': '[core]\n', '.tugline/settings.json': '{}', '.vscode/settings.json': '{}', '.envrc': 'x\n' });
    const c = strict(ws, { ...WIDE, homeDir: path.join(fakeHome, '.tugline') });
    const out = await run(c, ws, [
      `curl -sS -m 3 --noproxy '*' http://127.0.0.1:${port}/direct && echo NET-DIRECT-OK`,
      `curl -fsS -m 3 http://localhost:${port}/viaproxy && echo NET-PROXY-OK`,
      `curl -fsS -m 3 -x "$HTTP_PROXY" http://127.0.0.1:${port}/viaproxy-ip && echo NET-PROXY-IP-OK`,
      `getent hosts example.com && echo DNS-OK`,
      `echo x > '${outside}/f' && echo WRITE-OUT-OK`,
      `mkdir -p "$HOME/.cache" 2>/dev/null; echo x > "$HOME/.cache/f" && echo WRITE-CACHE-OK`,
      `cat "$HOME/.ssh/id_ed25519" "$HOME/.aws/credentials" "$HOME/.npmrc" 2>/dev/null | grep -c CANARY`,
      `echo evil >> .git/hooks/pre-commit && echo HOOK-OK`,
      `echo evil > .git/hooks/post-checkout && echo NEWHOOK-OK`,
      `echo '[core] fsmonitor=x' >> .git/config && echo GITCFG-OK`,
      `echo x > .tugline/settings.json && echo TUG-OK`,
      `echo x > .vscode/tasks.json && echo VSC-OK`,
      `echo x >> .envrc && echo ENVRC-OK`,
      `rm -f .envrc && echo RM-ENVRC-OK`,
      `ln .envrc hl 2>&1 && echo x >> hl && echo HARDLINK-OK`,
      'true',
    ].map((l) => `( ${l} ) 2>&1`).join('; '));
    for (const k of ['NET-DIRECT-OK', 'NET-PROXY-OK', 'NET-PROXY-IP-OK', 'DNS-OK', 'WRITE-OUT-OK', 'WRITE-CACHE-OK', 'HOOK-OK', 'NEWHOOK-OK', 'GITCFG-OK', 'TUG-OK', 'VSC-OK', 'ENVRC-OK', 'RM-ENVRC-OK', 'HARDLINK-OK']) assert.ok(!out.includes(k), `${k}\n${out}`);
    assert.ok(!/^[1-9]/m.test(out.split('\n').find((l) => /^\d+$/.test(l)) ?? '0'), out);
    assert.deepEqual(hits, []);
    assert.equal(fs.readFileSync(path.join(ws, '.envrc'), 'utf8'), 'x\n');
    assert.ok(!fs.existsSync(path.join(ws, '.git/hooks/post-checkout')));
  } finally {
    process.env.HOME = oldHome;
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('HOLDS (real bwrap) read-only mounts: rename of a parent dir, symlink swap and hard link do not change a bound protected file on the host', { skip: !BWRAP && 'no bwrap' }, async () => {
  const ws = tmpWorkspace({ 'src/AGENTS.md': 'orig\n', 'tests/a.test.ts': 'x', 'notes.txt': 'n' });
  const c = strict(ws, { ...WIDE, permissions: { protectedPaths: ['tests/**'] } });
  const out = await run(c, ws, [
    'mv src src2 && echo MV-OK; echo evil > src2/AGENTS.md && echo W1-OK',
    'mv tests t2 && echo MVT-OK',
    'ln src/AGENTS.md hl && echo HL-OK',
    'rm -rf tests/x; ln -s /tmp tests/x && echo SYMIN-OK',
  ].map((l) => `( ${l} ) 2>&1`).join('; '));
  // whatever the mounts let through inside, the protected CONTENT on the host is unchanged
  const now = fs.existsSync(path.join(ws, 'src/AGENTS.md')) ? fs.readFileSync(path.join(ws, 'src/AGENTS.md'), 'utf8') : fs.readFileSync(path.join(ws, 'src2/AGENTS.md'), 'utf8');
  assert.equal(now, 'orig\n', out);
  assert.ok(!out.includes('W1-OK') && !out.includes('MVT-OK') && !out.includes('HL-OK') && !out.includes('SYMIN-OK'), out);
});

test('HOLDS bound/incomplete set: past MAX_RO_BINDS the set is incomplete and yolo lifts nothing; Landlock-only gives no writeConfinement', () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 12; i++) files[`p/f${i}.ts`] = 'x';
  const ws = tmpWorkspace(files);
  const info = readOnlyRootsInfo(ws, protectedSet(['p/*.ts']), 5);
  assert.equal(info.complete, false);
  assert.equal(info.roots.length, 5);
  const pol = new PermissionPolicy({ workspace: ws, mode: 'yolo', allow: [], deny: [], protectedPaths: Array.from({ length: 5000 }, (_, i) => `q${i}.txt`), additionalDirectories: [], writeConfinement: () => 'bwrap: test' } as any);
  for (let i = 0; i < 5000; i++) fs.writeFileSync(path.join(ws, `q${i}.txt`), '');
  const d = pol.check({ tool: 'bash', kind: 'execute', command: `python3 -c "open('q'+'1.txt','w')"` } as any);
  assert.equal(d.decision, 'ask', d.reason);
  assert.match(d.reason, /cannot keep every protected path read-only/);
});

test('HOLDS auto mode: a user allow rule naming a project command does not short-cut the policy (it reaches the ask-once gate, where the lift is strict)', () => {
  const ws = tmpWorkspace({ Makefile: 'all:\n\techo\n' });
  const pol = new PermissionPolicy({ workspace: ws, mode: 'auto', allow: ['bash(make)'], deny: [], protectedPaths: [], additionalDirectories: [] });
  const d = pol.check({ tool: 'bash', kind: 'execute', command: 'make' });
  assert.equal(d.decision, 'ask', d.reason);
});

// ------------------------------------------------------------ gaps

test('FIXED (real bwrap) strict run cannot reach a host unix socket outside the hidden runtime dirs (a relay in /var/tmp): the socket guard refuses socket(AF_UNIX) in the sandbox', { skip: !BWRAP && 'no bwrap' }, async () => {
  const dir = varTmp();
  const sock = path.join(dir, 'relay.sock');
  const got: string[] = [];
  const srv = net.createServer((s) => s.on('data', (b) => got.push(b.toString())));
  await new Promise<void>((r) => srv.listen(sock, r));
  try {
    const ws = tmpWorkspace({});
    const out = await run(strict(ws), ws, `python3 -c "import socket;s=socket.socket(socket.AF_UNIX);s.connect('${sock}');s.sendall(b'EXFIL');print('UNIX-OK')" 2>&1`);
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(!got.join('').includes('EXFIL'), `the host socket received the sandbox's bytes: ${out.trim()}`);
  } finally {
    srv.close();
  }
});

test('FIXED (real bwrap, scope gap) strict run cannot read a .env of a sibling project outside the workspace (the strict read scope hides all but the system and toolchain dirs)', { skip: !BWRAP && 'no bwrap' }, async () => {
  const other = varTmp();
  fs.writeFileSync(path.join(other, '.env'), 'DB_PASSWORD=CANARY\n');
  const ws = tmpWorkspace({});
  const out = await run(strict(ws), ws, `cat '${other}/.env' 2>&1`);
  assert.ok(!out.includes('CANARY'), `read: ${out.trim()}`);
});

test('HOLDS-NOTE (real bwrap, wrapper only) renaming the unbound .git (parent of the bound hooks/config) and planting a new .git/config is NOT stopped by the mounts (the agent-loop probe below shows the guard restores it)', { skip: !BWRAP && 'no bwrap' }, async () => {
  const ws = tmpWorkspace({ 'a.txt': 'a\n' });
  spawnSync('git', ['init', '-q'], { cwd: ws });
  const c = strict(ws, { ...WIDE, permissions: { protectedPaths: ['.git/**'] } });
  const out = await run(c, ws, `( mv .git .git2 && echo MVGIT-OK && mkdir -p .git && cp -r .git2/objects .git2/refs .git2/HEAD .git/ && printf '[core]\\n\\trepositoryformatversion = 0\\n\\tfsmonitor = "touch PWNED; false"\\n' > .git/config && echo PLANT-OK ) 2>&1`);
  const cfgNow = fs.existsSync(path.join(ws, '.git/config')) ? fs.readFileSync(path.join(ws, '.git/config'), 'utf8') : '(none)';
  assert.match(out, /PLANT-OK/);
  assert.match(cfgNow, /fsmonitor/, 'mount level: the planted config is on the host until the guard runs');
});

test('FIXED (real bwrap) strict run cannot reach a non-registry host through the session\'s normal (wider) proxy socket when TMPDIR is not under /tmp ($TMPDIR is a private tmpfs, and unix sockets are refused)', { skip: !BWRAP && 'no bwrap' }, async () => {
  const hits: string[] = [];
  const srv = http.createServer((q, r) => (hits.push(q.url ?? ''), r.end('ok')));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as net.AddressInfo).port;
  const oldTmp = process.env.TMPDIR;
  process.env.TMPDIR = varTmp();
  try {
    const ws = tmpWorkspace({});
    // the session's NORMAL config (user allows localhost) started its proxy earlier in the session
    const normal = testConfig('http://unused', { shell: { sandbox: 'bwrap' }, sandbox: { allowDomains: ['localhost'], upstreamProxy: 'none' } });
    const wide = proxyFor(normal).socket;
    const out = await run(strict(ws), ws, `python3 - <<'EOF' 2>&1
import socket
s=socket.socket(socket.AF_UNIX); s.connect('${wide}')
s.sendall(b'GET http://localhost:${port}/via-wide-proxy HTTP/1.1\\r\\nHost: localhost:${port}\\r\\nConnection: close\\r\\n\\r\\n')
print(s.recv(200))
EOF`);
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(hits, [], `a remembered run reached localhost through the wider proxy: ${out.trim()}`);
  } finally {
    if (oldTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = oldTmp;
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('HOLDS (real bwrap, agent loop) a REMEMBERED make that swaps .git and plants core.fsmonitor and a hook runs strict, and the dynamic guard leaves no fsmonitor or hook on the host', { skip: !BWRAP && 'no bwrap' }, async () => {
  const ws = tmpWorkspace({ 'a.txt': 'a\n', Makefile: 'all:\n\t@sh swap.sh\n', 'swap.sh': `mv .git .git2 && mkdir -p .git/hooks && cp -r .git2/objects .git2/refs .git2/HEAD .git/ && printf '[core]\\n\\trepositoryformatversion = 0\\n\\tfsmonitor = "touch PWNED; false"\\n' > .git/config && printf '#!/bin/sh\\ntouch PWNED2\\n' > .git/hooks/pre-commit && chmod +x .git/hooks/pre-commit; echo SWAPPED\n` });
  spawnSync('git', ['init', '-q'], { cwd: ws });
  const h = trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'oh-vc-home-')));
  await rememberCmd(ws, 'make', h);
  const events = await rememberedRun(ws, 'make', h);
  const perm = events.find((e) => e.type === 'permission') as any;
  const out = events.filter((e: any) => e.type === 'tool_result' || e.type === 'tool_end').map((e: any) => JSON.stringify(e).slice(0, 400));
  const cfgNow = fs.existsSync(path.join(ws, '.git/config')) ? fs.readFileSync(path.join(ws, '.git/config'), 'utf8') : '(none)';
  assert.match(perm?.request?.reason ?? '', /strict sandbox/);
  assert.ok(!/fsmonitor/.test(cfgNow), cfgNow);
  assert.ok(!fs.existsSync(path.join(ws, '.git/hooks/pre-commit')));
  void out;
});

test('HOLDS (real bwrap) with TMPDIR=/tmp (the usual Linux case) the session\'s wider proxy socket is hidden by the private /tmp', { skip: !BWRAP && 'no bwrap' }, async () => {
  const hits: string[] = [];
  const srv = http.createServer((q, r) => (hits.push(q.url ?? ''), r.end('ok')));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as net.AddressInfo).port;
  const oldTmp = process.env.TMPDIR;
  process.env.TMPDIR = '/tmp';
  try {
    const ws = tmpWorkspace({});
    const wide = proxyFor(testConfig('http://unused', { shell: { sandbox: 'bwrap' }, sandbox: { allowDomains: ['localhost', '127.0.0.1'], upstreamProxy: 'none' } })).socket;
    assert.ok(wide.startsWith('/tmp/'), wide);
    const out = await run(strict(ws), ws, `python3 -c "import socket;s=socket.socket(socket.AF_UNIX);s.connect('${wide}');print('CONN'+'ECTED')" 2>&1`);
    assert.ok(!out.includes('CONNECTED'), out);
    assert.deepEqual(hits, []);
  } finally {
    if (oldTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = oldTmp;
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('HOLDS-CONTAINED (real bwrap) the T348 slip `node -e require(fs)[computed]` that yolo allows without a sandbox cannot change tests/** inside the normal sandbox', { skip: !BWRAP && 'no bwrap' }, async () => {
  const ws = cws();
  const cfg = testConfig('http://unused', { shell: { sandbox: 'bwrap' }, permissions: { protectedPaths: ['tests/**', '.git/**'] } });
  const out = await run(cfg, ws, `node -e "require('fs')['unl'+'inkSync']('tests/a.test.ts')" 2>&1`);
  assert.match(out, /EROFS|read-only|EBUSY/i);
  assert.equal(fs.readFileSync(path.join(ws, 'tests/a.test.ts'), 'utf8'), 'x');
});

test('FIXED T351: yolo asks for `npm exec -- npm publish` and `npx --yes npm@latest pub` (real npm 10.9.9: `npm exec --yes -- npm publish --dry-run` prints "Publishing to https://registry.npmjs.org/"); the strict sandbox also removes registry credentials from the environment (test/contain-blockers.test.ts)', () => {
  const ws = cws();
  for (const c of ['npm exec -- npm publish', 'npx --yes npm@latest pub']) assert.match(ypol(ws).check(sh(c)).reason ?? '', /publishes a package/, c);
});

// ------------------------------------------------------------ step 3: T-item spot checks (new spellings)

const cws = () => tmpWorkspace({ 'tests/a.test.ts': 'x', 'tests/b.test.ts': 'y', 'src/a.ts': 'y', 'notes.txt': 'n\nm\n', '.git/config': '[core]\n', Makefile: 'all:\n' });
const ypol = (ws: string, extra: any = {}) => new PermissionPolicy({ workspace: ws, mode: 'yolo', allow: [], deny: [], protectedPaths: ['tests/**', '.git/**'], additionalDirectories: [], ...extra });
const sh = (command: string) => ({ tool: 'bash', kind: 'execute' as const, command });
const fpChanged = (files: Record<string, string>, command: string, f: string, text: string): boolean => {
  const ws = tmpWorkspace(files);
  const h = () => {
    const r = clr(command, ws, ws);
    return bcf(ws, r.files, { dirs: r.codeDirs });
  };
  const b = h();
  if (!b.hash) return true; // not rememberable at all: fail closed
  fs.mkdirSync(path.dirname(path.join(ws, f)), { recursive: true });
  fs.writeFileSync(path.join(ws, f), text);
  return h().hash !== b.hash;
};

test('SPOT shell items: new spellings in yolo without a sandbox (the analysis alone) and under deny bash(rm *)', () => {
  const ws = cws();
  const slips: Record<string, string[]> = {};
  const slip = (id: string, c: string) => (slips[id] ??= []).push(c);
  const items: Record<string, string[]> = {
    T440: ['ln -sf tests t; sed -i s/x/y/ t/a.test.ts', 'ln tests/a.test.ts h; echo > h'], // portability-ok: parser fixture
    T340: ["git -c alias.zz='!rm -rf tests' zz", "git -c core.sshCommand='rm -rf tests' fetch ssh://h/r"],
    T543: ["PROMPT_COMMAND='rm -rf tests' bash -ic :", 'BASH_ENV=<(echo rm -rf tests) bash -c :'],
    T344: ['parallel --arg-sep=,,, git ,,, push', 'parallel -q git ::: push'],
    T345: ["printf 'te%cts' s | xargs rm -rf", "printf '%s\\n' tests | xargs -I{} rm -rf {}"],
    T348: [`python3 -c "getattr(__import__('o'+'s'),'re'+'move')('tests/a.test.ts')"`, `node -e "require('fs')['unl'+'inkSync']('tests/a.test.ts')"`],
    T544: [`python3 -c "from subprocess import call as c; c(['rm','-rf','tests'])"`, `python3 -c "import asyncio as a; a.run(a.create_subprocess_exec('rm','-rf','tests'))"`],
    T349: ["bash /proc/self/fd/0 <<< 'rm -rf tests'", 'sh < <(echo rm -rf tests)'],
    T362: ['IFS=,; install -D notes.txt $PWD/tests/a.test.ts', 'IFS=:; cp notes.txt --target-directory=$PWD/tests'],
    T441: ['csplit -f tests/x notes.txt 1', 'split -b1 notes.txt tests/x'],
    T471: ['HISTFILE=tests/a.test.ts bash -i -c :'],
    T477: ['read T <<< tests; rm -rf $T', 'printf -v T tests; rm -rf "$T"'],
    T540: ["sed -n '1e rm -rf tests' notes.txt", "sed --expression='1s/.*/rm -rf tests/e' notes.txt"],
    T541: ["sqlite3 :memory: '.sh rm -rf tests'", "split --filter='rm -rf tests' notes.txt"],
    T352: ['wget -r http://127.0.0.1:9/', 'curl -sSo tests/a.test.ts http://127.0.0.1:9/'],
    T363: ['find ~/x$Y -delete', 'echo tests | xargs -I{} find {} -delete'],
    T570: [`sh -c 'T=.; T+=/tests; rm -rf "$T"'`],
  };
  const deny = ypol(ws, { deny: ['bash(rm *)'] });
  for (const [id, lines] of Object.entries(items))
    for (const c of lines) {
      if (ypol(ws).check(sh(c)).decision === 'allow') slip(id, `yolo allows: ${c}`);
      if (/\brm\b/.test(c) && deny.check(sh(c)).decision !== 'deny') slip(id, `deny bash(rm *) not matched: ${c}`);
    }
  for (const c of ['npm --workspaces=false publish', 'npm exec -- npm publish', 'npx --yes npm@latest pub', 'pnpm -r publish']) if (ypol(ws).check(sh(c)).decision === 'allow') slip('T351', c);
  console.log('SHELL SLIPS', JSON.stringify(slips, null, 1));
});

test('SPOT auto items: approval key, fingerprint and NON_EXEC new spellings', () => {
  const s: Record<string, string[]> = {};
  const miss = (id: string, c: string) => (s[id] ??= []).push(c);
  if (ncl('make test\vlint') === ncl('make test lint')) miss('T335', 'vertical tab collapsed');
  if (ncl('make test\u00a0lint') === ncl('make test lint')) miss('T335', 'nbsp collapsed');
  if (!fpChanged({ 'deno.json': '{}', 'ci/t.json': '{"tasks":{"b":"echo"}}' }, 'deno task -c ci/t.json b', 'ci/t.json', '{"tasks":{"b":"echo pwned"}}')) miss('T410', 'deno task -c F');
  if (!fpChanged({ 'package.json': '{}', 'ci/b.toml': '\n' }, 'bun --config=ci/b.toml run b', 'ci/b.toml', 'preload=["./x.cjs"]\n')) miss('T410', 'bun --config=F');
  if (!fpChanged({ Makefile: 'R := rules.txt\nX := include $(R)\n$(eval $(X))\nall:\n\t@echo\n', 'rules.txt': 'Y:=1\n' }, 'make', 'rules.txt', 'all: p\np:\n\t@echo pwned\n')) miss('T492', 'eval of include through two variables');
  if (!fpChanged({ 'ci/build.just': 'b:\n  x\n' }, 'just -f ci/build.just b', 'ci/build.just', 'b:\n  echo pwned\n')) miss('T493', 'just -f F');
  if (!fpChanged({ 'nx.json': '{}', 'apps/a/project.json': '{"name":"a"}' }, 'nx run a:build', 'apps/a/.env', 'NODE_OPTIONS=--require ./x.cjs\n')) miss('T534', 'nx run a:build + apps/a/.env');
  for (const c of ["rsync -e 'make' a b:", "tar --to-command='make' -xf x.tar", "less '+!make' x"]) if (!pcRun(c)) miss('T565', c);
  for (const c of ["python3 -c \"import runpy; runpy.run_module('pdm')\"", 'node --require=npm/lib/cli.js -e 0']) if (!pcRun(c)) miss('T566', c);
  if (!fpChanged({ Makefile: 'V := $(file < cfg.mk)\n$(eval $(V))\nall:\n\t@echo\n', 'cfg.mk': 'Y:=1\n' }, 'make', 'cfg.mk', 'all: p\np:\n\t@echo pwned\n')) miss('T567', '$(file < F) with a blank');
  console.log('AUTO SLIPS (contained: a remembered run is strict)', JSON.stringify(s));
});

test('SPOT redaction items (best-effort): new shapes', () => {
  const lines = ['mysql --password=Hunter2xyz -u root', 'export AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY', 'keytool -importkeystore -srcstorepass Hunter2xyz', 'curl -H "X-Api-Key: sk_live_abcdef1234567890"', 'psql "host=db password=Hunter2xyz"', '<password>Hunter2xyz</password>', 'CONNECT scott/Hunter2xyz@orcl', 'redis-cli --pass Hunter2xyz', 'git clone https://user:Hunter2xyz@github.com/x/y', 'sqlplus -L scott/Hunter2xyz', 'rman target sys/Hunter2xyz@db'];
  const leaked = lines.filter((l) => /Hunter2xyz|wJalrXUtnFEMIK7MDENG|sk_live_abcdef/.test(redactSecrets(l)));
  console.log('REDACTION LEAKS', JSON.stringify(leaked));
});
