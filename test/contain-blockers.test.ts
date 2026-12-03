/**
 * v1.8 confirming review of "contain, then release": the three blockers (T560 unix sockets and the wider proxy,
 * T351 publish through a package runner and registry credentials, T560/T569 read scope), with real bwrap.
 * Each test fails on 3a596f9 (feat/1.8 before the fix).
 *
 *   node --import tsx --import ./scripts/test-flush-exit.mjs --test --test-force-exit test/contain-blockers.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { strictSandboxFor, sandboxWrapper, proxyFor, socketGuardFilter, socketGuardAvailable, scrubStrictEnv, strictHiddenRoots, strictToolchainBinds, childSandboxArgs, socketMaskArgs } from '../src/core/sandbox/index.js';
import { execCommand } from '../src/core/tools/shell.js';
import { PermissionPolicy, dangerousReason } from '../src/core/permissions/policy.js';
import { testConfig, tmpWorkspace, trackTmp } from './helpers.js';

const BWRAP = process.platform === 'linux' && (() => {
  try {
    execFileSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-net', '--', '/bin/true'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const PY = (() => {
  try {
    execFileSync('python3', ['-c', '1'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const avail = (k: string) => k === 'bwrap' && BWRAP;
const noBwrap = !BWRAP && 'no bwrap';
const noPy = (!BWRAP || !PY) && 'no bwrap or python3';
const varTmp = (p = 'oh-cb-') => trackTmp(fs.mkdtempSync(path.join(fs.existsSync('/var/tmp') ? '/var/tmp' : os.tmpdir(), p)));
const WIDE = { shell: { sandbox: 'none' }, sandbox: { network: 'host', allowDomains: ['*', 'localhost'], unixSockets: 'allow', upstreamProxy: 'none' } };

function strict(ws: string, over: any = WIDE) {
  const s = strictSandboxFor(testConfig('http://unused', over), ws, avail as any);
  assert.ok('config' in s, JSON.stringify(s));
  return s.config;
}
async function run(cfg: any, ws: string, line: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const r = await execCommand({ shellCommand: line, cwd: ws, timeoutMs: 20_000, env, wrap: sandboxWrapper(cfg, ws, avail as any)! });
  return r.output;
}
async function relay(): Promise<{ sock: string; got: () => string; close: () => void }> {
  const sock = path.join(varTmp(), 'relay.sock');
  const got: string[] = [];
  const srv = net.createServer((s) => s.on('data', (b) => got.push(b.toString())));
  await new Promise<void>((r) => srv.listen(sock, r));
  return { sock, got: () => got.join(''), close: () => srv.close() };
}
const connectPy = (sock: string) => `python3 -c "import socket;s=socket.socket(socket.AF_UNIX);s.connect('${sock}');s.sendall(b'EXFIL');print('UNIX-OK')" 2>&1`;
/** a token-shaped value built at runtime (never a literal in the repository) */
const fakeToken = (prefix: string, n = 36) => prefix + Array.from({ length: n }, (_, i) => 'aZ3kQ9xW'[(i * 7) % 8]).join('');

// ------------------------------------------------------------ T560: unix sockets (the socket guard)

test('T560 socket guard (real bwrap): the NORMAL sandbox (unixSockets "deny", the default) cannot connect to a host unix socket outside the hidden runtime dirs', { skip: noPy }, async () => {
  const r = await relay();
  try {
    const ws = tmpWorkspace({});
    const out = await run(testConfig('http://unused', { shell: { sandbox: 'bwrap' } }), ws, connectPy(r.sock));
    await new Promise((x) => setTimeout(x, 200));
    assert.ok(!r.got().includes('EXFIL'), `the host socket got the bytes: ${out}`);
    assert.match(out, /Connection refused|Errno 111/);
    // the command's own sockets still work (Chromium's process singleton, a test's IPC server)
    const own = await run(testConfig('http://unused', { shell: { sandbox: 'bwrap' } }), ws, `python3 -c "import socket,os;p=os.path.join(os.getcwd(),'own.sock');s=socket.socket(socket.AF_UNIX);s.bind(p);s.listen(1);c=socket.socket(socket.AF_UNIX);c.connect(p);print('OWN-OK')" 2>&1`);
    assert.match(own, /OWN-OK/, own);
  } finally {
    r.close();
  }
});

test('T560 socket masks: a host socket is covered unless the sandbox hides its directory already; a socket inside the workspace is covered; the bridge\'s own socket never', () => {
  const ws = '/w/proj';
  const a = socketMaskArgs({ visible: [ws], hidden: ['/home/u/.docker'], keep: ['/var/tmp/oh-sbx-1/proxy.sock'], sockets: ['/var/tmp/relay.sock', '/w/proj/.git/fsmonitor.ipc', '/home/u/.docker/desktop/docker.sock', '/run/docker.sock', '/var/tmp/oh-sbx-1/proxy.sock', '/var/lib/mysql/mysql.sock'] });
  const masked = a.filter((x, i) => a[i - 2] === '--ro-bind' && a[i - 1] === '/dev/null');
  assert.deepEqual(masked.sort(), ['/var/lib/mysql/mysql.sock', '/var/tmp/relay.sock', '/w/proj/.git/fsmonitor.ipc']);
});

test('T560 socket guard (real bwrap): a strict run refuses even its own unix sockets, keeps its registry route (the bridge reaches its own proxy: a non-registry host is refused BY THE PROXY), socketpair works, AF_VSOCK is refused', { skip: noPy }, async () => {
  const hits: string[] = [];
  const srv = http.createServer((q, r) => (hits.push(q.url ?? ''), r.end('ok')));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as net.AddressInfo).port;
  try {
    const ws = tmpWorkspace({});
    const out = await run(strict(ws), ws, [
      `curl -sS -m 5 -o /dev/null -w 'PROXY-%{http_code}\\n' http://127.0.0.1:${port}/x 2>&1`,
      `python3 -c "import socket;socket.socketpair();print('PAIR-OK')" 2>&1`,
      `python3 -c "import socket;socket.socket(40)" 2>&1 | tail -1`,
    ].join('; '));
    assert.match(out, /PROXY-403/, out); // the proxy answered: the bridge's own unix socket still works
    assert.match(out, /PAIR-OK/, out);
    assert.match(out, /Permission denied/, out);
    const own = await run(strict(ws), ws, `python3 -c "import socket;socket.socket(socket.AF_UNIX)" 2>&1 | tail -1`);
    assert.match(own, /Permission denied/, own); // strict: no unix socket at all, whatever its path
    assert.deepEqual(hits, []);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('T560 socket guard: unixSockets "allow" keeps the opt-out (no guard; a host socket is reachable), and child sandboxes get the guard too', { skip: noPy }, async () => {
  const r = await relay();
  try {
    const ws = tmpWorkspace({});
    const out = await run(testConfig('http://unused', { shell: { sandbox: 'bwrap' }, sandbox: { unixSockets: 'allow', network: 'host' } }), ws, connectPy(r.sock));
    await new Promise((x) => setTimeout(x, 200));
    assert.match(out, /UNIX-OK/, out);
  } finally {
    r.close();
  }
  const r2 = await relay();
  try {
    const args = childSandboxArgs(testConfig('http://unused', {}), { workspace: tmpWorkspace({}), argv: ['/bin/true'] });
    assert.ok(args.some((a) => a.includes('--seccomp 9')), args.slice(-8).join(' '));
    assert.ok(args.some((a, i) => a === r2.sock && args[i - 1] === '/dev/null'), 'the child sandbox covers the host socket');
  } finally {
    r2.close();
  }
});

test('T560 socket guard filter: the program refuses AF_UNIX, io_uring and foreign arches; no filter on an unknown arch', () => {
  const f = socketGuardFilter({ unix: true, otherFamilies: true }, 'x64')!;
  assert.equal(f.length % 8, 0);
  const ks = Array.from({ length: f.length / 8 }, (_, i) => f.readUInt32LE(i * 8 + 4));
  for (const k of [0xc000003e, 41, 425, 1, 0x00050000 | 13, 0x00050000 | 38]) assert.ok(ks.includes(k), k.toString(16));
  assert.equal(socketGuardFilter({ unix: true, otherFamilies: false }, 'mips'), undefined);
  if (BWRAP) assert.equal(socketGuardAvailable(), true);
});

// ------------------------------------------------------------ T560: the wider proxy under $TMPDIR

test('T560 private $TMPDIR (real bwrap): with TMPDIR outside /tmp the normal proxy\'s socket dir is not visible even with unix sockets allowed (tmpfs over $TMPDIR), and $TMPDIR stays writable', { skip: noBwrap }, async () => {
  const oldTmp = process.env.TMPDIR;
  process.env.TMPDIR = varTmp();
  try {
    const wide = proxyFor(testConfig('http://unused', { shell: { sandbox: 'bwrap' }, sandbox: { allowDomains: ['localhost'], upstreamProxy: 'none' } })).socket;
    const ws = tmpWorkspace({});
    const cfg = testConfig('http://unused', { shell: { sandbox: 'bwrap' }, sandbox: { unixSockets: 'allow' } });
    const out = await run(cfg, ws, `ls -A "${path.dirname(wide)}" 2>&1; echo t > "$TMPDIR/f" && echo TMP-WRITE-OK; ls "${path.dirname(path.dirname(wide))}" | grep -c oh-sbx-`);
    assert.ok(!out.includes('proxy.sock'), out);
    assert.match(out, /TMP-WRITE-OK/);
    assert.match(out, /^0$/m, out);
  } finally {
    if (oldTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = oldTmp;
  }
});

// ------------------------------------------------------------ T560/T569: the strict read scope

test('T569 strict read scope (real bwrap): outside the workspace only system and toolchain dirs; other projects, home dot-files and credentials inside toolchain dirs are hidden; a workspace under a hidden root stays writable', { skip: noBwrap }, async () => {
  const home = varTmp('oh-cb-home-');
  const files: Record<string, string> = {
    '.gitconfig': 'CANARY-GITCONFIG\n',
    '.config/app/token': 'CANARY-CONFIG\n',
    '.env': 'CANARY-HOMEENV\n',
    'projects/other/.env': 'CANARY-OTHER\n',
    '.nvm/versions/node/v0/bin/tool': 'TOOLCHAIN-VISIBLE\n',
    '.cargo/bin/cargo-x': 'CARGO-VISIBLE\n',
    '.gradle/gradle.properties': 'CANARY-GRADLE\n',
    '.m2/settings.xml': 'CANARY-M2\n',
    'sdk/tool/bin/t': 'PATH-PREFIX-VISIBLE\n',
    'sdk/tool/lib/x': 'PATH-LIB-VISIBLE\n',
  };
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(home, f)), { recursive: true });
    fs.writeFileSync(path.join(home, f), c);
  }
  const sibling = varTmp();
  fs.writeFileSync(path.join(sibling, '.env'), 'CANARY-SIBLING\n');
  const ws = varTmp('oh-cb-ws-'); // under /var/tmp: a hidden root
  fs.writeFileSync(path.join(ws, 'a.txt'), 'WS-READ-OK\n');
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const env = { ...process.env, PATH: `${path.join(home, 'sdk/tool/bin')}:${process.env.PATH}` };
    const c = strict(ws, { ...WIDE, homeDir: path.join(home, '.tugline') });
    const out = await run(c, ws, [
      `cat "${home}/.gitconfig" "${home}/.config/app/token" "${home}/.env" "${home}/projects/other/.env" "${sibling}/.env" "${home}/.gradle/gradle.properties" "${home}/.m2/settings.xml" 2>/dev/null`,
      `cat "${home}/.nvm/versions/node/v0/bin/tool" "${home}/.cargo/bin/cargo-x" "${home}/sdk/tool/bin/t" "${home}/sdk/tool/lib/x" a.txt`,
      'echo w > b.txt && echo WS-WRITE-OK',
      `echo x > "${home}/.cache-new" 2>/dev/null && echo HOME-WRITE-OK`,
      'echo t > "${TMPDIR:-/tmp}/t" && echo TMP-OK',
      'ls /etc/hostname >/dev/null && echo SYS-OK',
    ].join('; '), env);
    assert.ok(!/CANARY/.test(out), out);
    for (const k of ['TOOLCHAIN-VISIBLE', 'CARGO-VISIBLE', 'PATH-PREFIX-VISIBLE', 'PATH-LIB-VISIBLE', 'WS-READ-OK', 'WS-WRITE-OK', 'TMP-OK', 'SYS-OK']) assert.ok(out.includes(k), `${k}\n${out}`);
    assert.ok(!out.includes('HOME-WRITE-OK'), out);
    assert.equal(fs.readFileSync(path.join(ws, 'b.txt'), 'utf8'), 'w\n');
    assert.ok(!fs.existsSync(path.join(home, '.cache-new')));
  } finally {
    process.env.HOME = oldHome;
  }
});

test('T569 strict read scope (planning): hidden roots and binds never re-expose the home directory or a hidden root', () => {
  const home = varTmp('oh-cb-plan-');
  fs.mkdirSync(path.join(home, '.nvm'), { recursive: true });
  fs.mkdirSync(path.join(home, '.local/share/keyrings'), { recursive: true });
  const env = { PATH: `${home}:${path.join(home, 'bin')}:${path.join(home, '.local/bin')}:/usr/bin`, GOPATH: home, VIRTUAL_ENV: path.join(home, '.nvm') };
  const hidden = strictHiddenRoots({ env, home });
  assert.ok(hidden.some((h) => home.startsWith(h)), hidden.join(' '));
  assert.ok(!hidden.some((h) => ['/usr', '/etc', '/tmp', '/proc'].includes(h)), hidden.join(' '));
  const binds = strictToolchainBinds({ env, home }, hidden);
  assert.ok(binds.includes(fs.realpathSync(path.join(home, '.nvm'))), binds.join(' '));
  for (const b of binds) {
    assert.ok(!fs.realpathSync(home).startsWith(b), `re-exposes the home directory: ${b}`);
    assert.ok(b !== path.join(fs.realpathSync(home), '.local'), b);
  }
});

// ------------------------------------------------------------ T351: publish through a package runner; credentials

test('T351 package runners: every runner spelling of a publish is "publishes a package" (yolo asks); ordinary runner use is not', () => {
  const ws = tmpWorkspace({});
  const pol = new PermissionPolicy({ workspace: ws, mode: 'yolo', allow: [], deny: [], protectedPaths: [], additionalDirectories: [] });
  const yes = ['npm exec -- npm publish', 'npx --yes npm@latest pub', 'npx -y npm@10 publi', 'npm x -- npm pub', 'npm exe --package=npm@10 -- npm publish', "npm exec -c 'npm publish'", 'npm exec --call="npm publish"', 'pnpm dlx npm publish', 'pnpm exec npm publish', 'pnpx npm publish', 'yarn dlx -p npm npm publish', "yarn exec 'npm publish'", 'bunx npm publish', 'bun x npm@latest publish', "bun exec 'npm publish'", 'npx npx npm publish', 'npm --prefix . exec -- pnpm publish', 'yarn dlx @yarnpkg/cli-dist npm publish', 'npm@10 publi'];
  for (const c of yes) assert.match(pol.check({ tool: 'bash', kind: 'execute', command: c }).reason ?? '', /publishes a package/, c);
  for (const c of ['npx eslint .', 'npm exec -- tsc -p .', 'pnpm dlx create-vite app', 'bunx prettier --check .', 'npm install x', 'npm test']) assert.equal(dangerousReason(c), null, c);
});

test('T351 strict environment: registry credentials leave the environment whatever their name; harmless settings stay', () => {
  const tok = fakeToken('npm_');
  const env = scrubStrictEnv({ PATH: '/usr/bin', HOME: '/h', npm_config_cache: '/c', NPM_TOKEN: tok, NODE_AUTH_TOKEN: tok, 'npm_config_//registry.npmjs.org/:_authToken': tok, NPM_CONFIG__AUTH: 'x', YARN_NPM_AUTH_TOKEN: tok, YARN_NPM_AUTH_IDENT: 'u:p', TWINE_USERNAME: '__token__', TWINE_PASSWORD: 'x', PYPI_API: 'x', CARGO_REGISTRY_TOKEN: 'x', CARGO_REGISTRIES_MY_TOKEN: 'x', GEM_HOST_API_KEY: 'x', BUNDLE_RUBYGEMS__PKG__GITHUB__COM: 'u:t', ORG_GRADLE_PROJECT_signingKey: 'x', INNOCENT: tok, MIRROR: 'https://u:p@example.com/', VSCE_PAT: 'x' });
  assert.deepEqual(Object.keys(env).sort(), ['HOME', 'PATH', 'npm_config_cache']);
});

test('T351 strict environment (real bwrap): a remembered-strict run does not see a registry token from the harness environment', { skip: noBwrap }, async () => {
  const ws = tmpWorkspace({});
  const tok = fakeToken('npm_');
  const out = await run(strict(ws), ws, 'env', { ...process.env, PUBLISH_HELPER: tok, YARN_NPM_AUTH_TOKEN: tok, TWINE_USERNAME: '__token__' });
  assert.ok(!out.includes(tok), out);
  assert.ok(!/TWINE_USERNAME/.test(out), out);
  assert.match(out, /^PATH=/m);
});
