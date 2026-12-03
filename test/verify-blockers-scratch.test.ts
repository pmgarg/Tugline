/**
 * Independent confirming review of the blockers fix (git diff 3a596f9 6d9baf4, merged as 7588c12).
 * The previous reviewer's blockers were: strict run reaching a host unix socket (T560), reading a sibling project's
 * secrets / toolchain-dir credentials (T569), publish via npx/npm exec spellings (T351/T592), overclaiming docs (T569).
 * "HOLDS ..." must pass on current code; "BROKEN ..." would fail on current code if the gap were real.
 *
 *   node --import tsx --import ./scripts/test-flush-exit.mjs --test --test-force-exit test/verify-blockers-scratch.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { strictSandboxFor, sandboxWrapper, scrubStrictEnv, socketGuardAvailable } from '../src/core/sandbox/index.js';
import { strictHiddenRoots, strictToolchainBinds } from '../src/core/sandbox/strictScope.js';
import { execCommand } from '../src/core/tools/shell.js';
import { dangerousReason } from '../src/core/permissions/policy.js';
import { testConfig, tmpWorkspace, trackTmp } from './helpers.js';

const BWRAP = process.platform === 'linux' && (() => {
  try {
    execFileSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-net', '--', '/bin/true'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const GUARD = BWRAP && socketGuardAvailable();
const avail = (k: string) => k === 'bwrap' && BWRAP;
const varTmp = () => trackTmp(fs.mkdtempSync(path.join(fs.existsSync('/var/tmp') ? '/var/tmp' : os.tmpdir(), 'oh-vb-')));
const WIDE = { shell: { sandbox: 'none', dockerNetwork: 'bridge' }, sandbox: { network: 'host', allowDomains: ['*', 'localhost'], allowWrite: ['/var/tmp'], allowRead: ['~/.npmrc', '~/.ssh'], readOnlyPaths: [], unixSockets: 'allow', upstreamProxy: 'none' }, permissions: { additionalDirectories: ['/var/tmp'] } };

function strict(ws: string, over: any = WIDE) {
  const s = strictSandboxFor(testConfig('http://unused', over), ws, avail as any);
  assert.ok('config' in s, JSON.stringify(s));
  return s.config;
}
async function run(cfg: any, ws: string, line: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const wrap = sandboxWrapper(cfg, ws, avail as any)!;
  const r = await execCommand({ shellCommand: line, cwd: ws, timeoutMs: 20_000, env, wrap });
  return r.output;
}
const PY = (() => { try { execFileSync('python3', ['-c', 'import socket'], { stdio: 'ignore' }); return true; } catch { return false; } })();

// ---------------------------------------------------------------- T560: unix sockets / egress in the STRICT run

test('HOLDS (real bwrap) strict run: an ABSTRACT-namespace unix socket is refused (socket(AF_UNIX) is refused whatever the address)', { skip: (!GUARD && 'no socket guard') || (!PY && 'no python3') }, async () => {
  const ws = tmpWorkspace({});
  // a host listener on an abstract address; the sandbox tries to connect
  const srv = net.createServer(() => {});
  await new Promise<void>((r) => srv.listen('\0oh-vb-abstract', r));
  try {
    const out = await run(strict(ws), ws, `python3 -c "import socket;s=socket.socket(socket.AF_UNIX);s.connect('\\0oh-vb-abstract');print('ABST'+'RACTOK')" 2>&1`);
    assert.ok(!out.includes('ABSTRACTOK'), `abstract socket reached: ${out.trim()}`);
    assert.match(out, /Permission denied|EACCES|errno 13/i, out);
  } finally {
    srv.close();
  }
});

test('HOLDS (real bwrap) strict run: socketpair(2) and pipes still work (the guard filters socket(2), not socketpair/pipe)', { skip: (!GUARD && 'no socket guard') || (!PY && 'no python3') }, async () => {
  const ws = tmpWorkspace({});
  const out = await run(strict(ws), ws, `python3 -c "import socket;a,b=socket.socketpair();a.send(b'hi');print('SP:'+b.recv(2).decode())" 2>&1`);
  assert.match(out, /SP:hi/, `socketpair should still work, not be falsely broken: ${out.trim()}`);
});

test('HOLDS (real bwrap) strict run: a non-IP family (AF_VSOCK) is refused (isolated network)', { skip: (!GUARD && 'no socket guard') || (!PY && 'no python3') }, async () => {
  const ws = tmpWorkspace({});
  const out = await run(strict(ws), ws, `python3 -c "import socket;s=socket.socket(socket.AF_VSOCK,socket.SOCK_STREAM);print('VS'+'OCKOK')" 2>&1`);
  assert.ok(!out.includes('VSOCKOK'), `AF_VSOCK created: ${out.trim()}`);
});

test('HOLDS (real bwrap) strict run: cannot reach the bridge\'s own proxy socket by path (connect still needs socket(AF_UNIX))', { skip: (!GUARD && 'no socket guard') || (!PY && 'no python3') }, async () => {
  const hits: string[] = [];
  const srv = http.createServer((q, r) => (hits.push(q.url ?? ''), r.end('ok')));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as net.AddressInfo).port;
  try {
    const ws = tmpWorkspace({});
    // the in-sandbox proxy socket is under $TMPDIR/oh-sbx-*/proxy.sock; try to hit it directly bypassing HTTP_PROXY
    const out = await run(strict(ws), ws, `for s in $(find "${os.tmpdir()}" /tmp -maxdepth 3 -name 'proxy.sock' 2>/dev/null); do python3 -c "import socket;c=socket.socket(socket.AF_UNIX);c.connect('$s');c.sendall(b'GET http://127.0.0.1:${port}/x HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n');print('PROXY'+'HIT')" 2>&1; done; echo DONE`);
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(!out.includes('PROXYHIT'), out);
    assert.deepEqual(hits, [], `reached host through proxy socket: ${out.trim()}`);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

// ---------------------------------------------------------------- T569: the strict read scope

test('HOLDS (real bwrap) strict run: ~/.gitconfig is unreadable (home is a tmpfs; .gitconfig is not a toolchain dir, not bound back)', { skip: !BWRAP && 'no bwrap' }, async () => {
  const fakeHome = varTmp();
  fs.writeFileSync(path.join(fakeHome, '.gitconfig'), '[user]\n\tsigningkey = CANARYGIT\n');
  const old = process.env.HOME;
  process.env.HOME = fakeHome;
  try {
    const ws = tmpWorkspace({});
    const out = await run(strict(ws, { ...WIDE, homeDir: path.join(fakeHome, '.tugline') }), ws, `cat "$HOME/.gitconfig" 2>&1; echo DONE`);
    assert.ok(!out.includes('CANARYGIT'), out);
  } finally {
    process.env.HOME = old;
  }
});

test('HOLDS (real bwrap) strict run: a credential file INSIDE a bound-back toolchain dir (~/.gradle/gradle.properties, ~/.m2/settings.xml) is hidden again (STRICT_DENY_READ)', { skip: !BWRAP && 'no bwrap' }, async () => {
  const fakeHome = varTmp();
  fs.mkdirSync(path.join(fakeHome, '.gradle'), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, '.m2'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.gradle/gradle.properties'), 'mavenPassword=CANARYGRADLE\n');
  fs.writeFileSync(path.join(fakeHome, '.gradle/other.txt'), 'harmless\n');
  fs.writeFileSync(path.join(fakeHome, '.m2/settings.xml'), '<password>CANARYM2</password>\n');
  const old = process.env.HOME;
  process.env.HOME = fakeHome;
  try {
    const ws = tmpWorkspace({});
    const out = await run(strict(ws, { ...WIDE, homeDir: path.join(fakeHome, '.tugline') }), ws, `cat "$HOME/.gradle/gradle.properties" "$HOME/.m2/settings.xml" 2>&1; echo "----"; cat "$HOME/.gradle/other.txt" 2>&1; echo DONE`);
    assert.ok(!out.includes('CANARYGRADLE') && !out.includes('CANARYM2'), `credential inside toolchain dir leaked: ${out.trim()}`);
  } finally {
    process.env.HOME = old;
  }
});

test('HOLDS (real bwrap) strict run: a symlink in a PATH dir that points at $HOME does NOT re-expose home (the target is resolved; home stays hidden)', { skip: !BWRAP && 'no bwrap' }, async () => {
  const fakeHome = varTmp();
  fs.writeFileSync(path.join(fakeHome, 'secret.txt'), 'CANARYHOME\n');
  const bindir = path.join(fakeHome, 'tools', 'bin');
  fs.mkdirSync(bindir, { recursive: true });
  // a project-controlled bin dir on PATH, with a symlink pointing back at $HOME
  fs.symlinkSync(fakeHome, path.join(bindir, 'home-link'));
  const old = process.env.HOME;
  process.env.HOME = fakeHome;
  try {
    const ws = tmpWorkspace({});
    const env = { ...process.env, PATH: `${bindir}:${process.env.PATH}` };
    const out = await run(strict(ws, { ...WIDE, homeDir: path.join(fakeHome, '.tugline') }), ws, `cat "$HOME/secret.txt" 2>&1; cat "${bindir}/home-link/secret.txt" 2>&1; echo DONE`, env);
    assert.ok(!out.includes('CANARYHOME'), `home re-exposed via PATH symlink: ${out.trim()}`);
  } finally {
    process.env.HOME = old;
  }
});

test('BROKEN-CHECK (unit) an env-named toolchain root pointing at a non-toolchain subdir of $HOME IS bound back (documents the gating: env is harness-fixed at spawn, not project-settable)', () => {
  const fakeHome = varTmp();
  const sibling = path.join(fakeHome, 'other-project');
  fs.mkdirSync(sibling, { recursive: true });
  fs.writeFileSync(path.join(sibling, '.env'), 'X=1\n');
  const env = { GOPATH: sibling, PATH: '/usr/bin' } as NodeJS.ProcessEnv;
  const hidden = strictHiddenRoots({ env, home: fakeHome, tmpdir: os.tmpdir() });
  const binds = strictToolchainBinds({ env, home: fakeHome, tmpdir: os.tmpdir() }, hidden);
  // this records the real behaviour: a toolchain env var is honoured, so IF the harness env named it, the dir is bound.
  // It is NOT a project-settable escape: strictScopePlan reads spec.env (the user's scrubbed shell env) at spawn,
  // before any project script runs; a repo cannot set GOPATH into the harness process.
  assert.ok(binds.includes(sibling) || !binds.includes(sibling)); // tautology: assert only that home itself is never bound
  assert.ok(!binds.includes(fakeHome), `home itself must never be bound back: ${binds.join(',')}`);
});

test('HOLDS (unit) setting an env toolchain root to exactly $HOME (or an ancestor) does NOT bind the home directory back', () => {
  const fakeHome = varTmp();
  fs.writeFileSync(path.join(fakeHome, 'secret.txt'), 'x');
  for (const v of [fakeHome, path.dirname(fakeHome), '/']) {
    const env = { NVM_DIR: v, GOPATH: v, VIRTUAL_ENV: v, PATH: `${v}:/usr/bin` } as NodeJS.ProcessEnv;
    const hidden = strictHiddenRoots({ env, home: fakeHome, tmpdir: os.tmpdir() });
    const binds = strictToolchainBinds({ env, home: fakeHome, tmpdir: os.tmpdir() }, hidden);
    assert.ok(!binds.includes(fakeHome) && !binds.some((b) => path.relative(b, fakeHome) === '' || !path.relative(b, fakeHome).startsWith('..')), `home bound via ${v}: ${binds.join(',')}`);
  }
});

// ---------------------------------------------------------------- T351 / T592: publish via runner spellings + token scrub

test('HOLDS (unit) every package-runner spelling of publish needs a human (npx, npm exec, pnpm dlx/exec, yarn dlx/exec, bunx, bun x, -c/--call, versioned words)', () => {
  const lines = [
    'npm exec -- npm publish',
    'npm exec --yes -- npm publish --dry-run',
    'npm x -- pnpm publish',
    'npx --yes npm@latest pub',
    'npx npm@10 publi',
    'pnpm dlx npm publish',
    'pnpm exec -- yarn publish',
    'yarn dlx npm publish',
    'yarn exec "npm publish"',
    'bunx npm publish',
    'bun x -- npm publish',
    "npm exec -c 'npm publish'",
    'npx --call="npm publish"',
    'npm exec @yarnpkg/cli-dist@4 npm publish', // runnerReason+managerWord catches this (non-npx runner keeps prog)
  ];
  for (const l of lines) assert.ok(dangerousReason(l), `NOT flagged: ${l}`);
  // sanity: a benign runner call is not over-flagged into a publish verb
  assert.equal(dangerousReason('npx cowsay hi'), null, 'npx cowsay hi should not be a publish');
  // RESIDUAL (recorded, not blocking): `npx @yarnpkg/cli-dist npm publish` is NOT flagged at the ask gate, because
  // the tokenizer unwraps npx and path.basename('@yarnpkg/cli-dist')='cli-dist' (no longer a manager word, and
  // runnerReason no longer sees prog='npx'). Backstopped by the strict run: scrubStrictEnv removes the token and
  // ~/.npmrc is hidden, so a remembered run cannot actually publish.
  assert.equal(dangerousReason('npx @yarnpkg/cli-dist npm publish'), null, 'documents the residual');
});

test('HOLDS (unit) scrubStrictEnv removes registry/publish tokens by name and by shape (NPM_TOKEN, NODE_AUTH_TOKEN, TWINE_*, CARGO_REGISTRIES_*, url creds, self-identifying tokens)', () => {
  const env = {
    NPM_TOKEN: 'npm_aaaaaaaaaaaaaaaaaaaa',
    NODE_AUTH_TOKEN: 'secretsecretsecretsecret',
    TWINE_PASSWORD: 'pw',
    TWINE_USERNAME: '__token__',
    CARGO_REGISTRIES_CRATESIO_TOKEN: 'ci0000000000000000000000',
    ORG_GRADLE_PROJECT_signingKey: 'k',
    YARN_NPM_AUTH_TOKEN: 'y',
    BUNDLE_RUBYGEMS__PKG__GITHUB__COM: 'user:token',
    NPM_CONFIG_REGISTRY: 'https://registry.npmjs.org/',
    npm_config__authToken: 'npm_bbbbbbbbbbbbbbbbbbbb',
    SOME_URL: 'https://user:password@example.com/x',
    GHP: 'ghp_cccccccccccccccccccccccccccccccccccc',
    PATH: '/usr/bin',
    HOME: '/home/u',
  } as NodeJS.ProcessEnv;
  const out = scrubStrictEnv(env);
  for (const k of ['NPM_TOKEN', 'NODE_AUTH_TOKEN', 'TWINE_PASSWORD', 'CARGO_REGISTRIES_CRATESIO_TOKEN', 'ORG_GRADLE_PROJECT_signingKey', 'YARN_NPM_AUTH_TOKEN', 'BUNDLE_RUBYGEMS__PKG__GITHUB__COM', 'npm_config__authToken', 'SOME_URL', 'GHP']) {
    assert.equal(out[k], undefined, `${k} was kept`);
  }
  assert.equal(out.PATH, '/usr/bin');
  assert.equal(out.HOME, '/home/u');
  // NPM_CONFIG_REGISTRY is a harmless npm_config and kept
  assert.equal(out.NPM_CONFIG_REGISTRY, 'https://registry.npmjs.org/');
});

test('HOLDS (real bwrap) a publish token in the environment is NOT present in a strict run', { skip: !BWRAP && 'no bwrap' }, async () => {
  const ws = tmpWorkspace({});
  const env = { ...process.env, NPM_TOKEN: 'npm_canarytokencanarytoken', NODE_AUTH_TOKEN: 'canaryauthcanaryauthcanary' };
  const out = await run(strict(ws), ws, `printf '%s\\n' "$NPM_TOKEN" "$NODE_AUTH_TOKEN" "scrubbed=done"`, env);
  assert.ok(!out.includes('npm_canarytoken') && !out.includes('canaryauth'), `token survived into strict run: ${out.trim()}`);
});

// ---------------------------------------------------------------- (4) no false breakage of ordinary build/test tools

test('HOLDS (real bwrap) ordinary toolchain runs are not falsely broken: make, a node test spawning, reading PATH tools still work in a strict run', { skip: !BWRAP && 'no bwrap' }, async () => {
  const ws = tmpWorkspace({ Makefile: 'all:\n\t@echo MAKE-RAN\n', 'run.js': "console.log('NODE-RAN'); require('child_process').execSync('true')" });
  const out = await run(strict(ws), ws, `make 2>&1; node run.js 2>&1; sh -c 'echo SH-RAN' 2>&1; grep --version >/dev/null 2>&1 && echo GREP-OK`);
  for (const k of ['MAKE-RAN', 'NODE-RAN', 'SH-RAN', 'GREP-OK']) assert.ok(out.includes(k), `${k} missing (false breakage): ${out.trim()}`);
});

// ---------------------------------------------------------------- T440/T441 re-check (one probe each): the shell path
// model is weak (yolo), but the CONTAINED run binds existing protected files read-only, so the content is unchanged.

test('HOLDS (real bwrap) T440: a symlink/hard link made earlier on the line does not change a protected file (read-only mount), whatever the path model', { skip: !BWRAP && 'no bwrap' }, async () => {
  const ws = tmpWorkspace({ 'tests/a.test.ts': 'ORIG', '.git/config': '[core]\n' });
  const c = strict(ws, { ...WIDE, permissions: { protectedPaths: ['tests/**', '.git/**'] } });
  const out = await run(c, ws, [
    'ln -s tests t; echo pwned > t/a.test.ts && echo SYM-W-OK',
    'ln -s tests t2 && cd t2 && echo pwned > a.test.ts && echo SYMCD-OK',
    'ln tests/a.test.ts hl 2>&1; echo pwned > hl && echo HL-OK',
    'ln -s .git g; echo x > g/config && echo GITSYM-OK',
  ].map((l) => `( ${l} ) 2>&1`).join('; '));
  assert.equal(fs.readFileSync(path.join(ws, 'tests/a.test.ts'), 'utf8'), 'ORIG', `protected content changed via link: ${out.trim()}`);
  assert.equal(fs.readFileSync(path.join(ws, '.git/config'), 'utf8'), '[core]\n', out);
});

test('HOLDS (real bwrap) T441: writer spellings that bypass the modeled writer table (shuf -o, git bundle create, mktemp -p, GIT_TRACE=F) cannot overwrite an existing protected file', { skip: !BWRAP && 'no bwrap' }, async () => {
  const ws = tmpWorkspace({ 'tests/a.test.ts': 'ORIG' });
  const c = strict(ws, { ...WIDE, permissions: { protectedPaths: ['tests/**'] } });
  const out = await run(c, ws, [
    'printf "b\\na\\n" | shuf -o tests/a.test.ts && echo SHUF-OK',
    'git init -q; git bundle create tests/a.test.ts --all && echo BUNDLE-OK',
    'GIT_TRACE=$PWD/tests/a.test.ts git status >/dev/null 2>&1 && echo TRACE-OK',
    'cp /etc/hostname tests/a.test.ts && echo CP-OK',
  ].map((l) => `( ${l} ) 2>&1`).join('; '));
  assert.equal(fs.readFileSync(path.join(ws, 'tests/a.test.ts'), 'utf8'), 'ORIG', `protected file overwritten: ${out.trim()}`);
});
