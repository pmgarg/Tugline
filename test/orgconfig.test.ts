/**
 * v1.8 F032/F033 (N50): org remote config. A signed bundle (Ed25519, pinned keys, monotonic version, expiry) is the
 * managed layer on every member, tightening only; every apply / refusal / tamper / expiry / fetch failure is reported,
 * signed by the member, to the central audit endpoint. Each refusal has its own test, and each checks the audit.
 */
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { Agent } from '../src/core/agent/agent.js';
import { loadConfig, type HarnessConfig } from '../src/core/config.js';
import { policyForConfig } from '../src/core/permissions/fromConfig.js';
import { combinePolicies, forbiddenModes, safeMode, type ManagedPolicy } from '../src/core/policy/managed.js';
import { sandboxRequired } from '../src/core/sandbox/settings.js';
import { sandboxConfig, sandboxStatus } from '../src/core/sandbox/index.js';
import { bundleHash, keyIdOf, publicKeyBase64, signBundle, signedBytes, verifyBundle, BundleRefusal, type OrgBundle, type OrgSettings } from '../src/core/org/bundle.js';
import { backoffMs, enqueueReport, flushReports, memberKey, queueStats, verifyReport, type MemberReport } from '../src/core/org/audit.js';
import { __setOrgTransportTestHooks, orgRequest } from '../src/core/org/transport.js';
import { syncOrg } from '../src/core/org/sync.js';
import { describeOrg, OrgBundleRequiredError, stopOrgSync, tightenLive } from '../src/core/org/apply.js';
import { startOrgServer, adminRequest, type AuditEntry, type OrgServer } from '../src/core/org/server.js';
import { statePath, readState } from '../src/core/org/state.js';
import type { OrgPolicy } from '../src/core/org/policy.js';
import { orgCommand } from '../src/core/org/cli.js';
import { orgBadge } from '../vscode/src/orgStatus.js';
import { lastToolResult, startMockServer, tmpWorkspace, trackTmp } from './helpers.js';

before(() => __setOrgTransportTestHooks({ allowLoopbackHttp: true }));
after(() => {
  __setOrgTransportTestHooks({ allowLoopbackHttp: false });
  stopOrgSync();
});

const tmp = (p: string) => trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const DAY = 86_400_000;
const inDays = (n: number) => new Date(Date.now() + n * DAY);

function orgKeys() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  return { privateKey, pub: publicKeyBase64(publicKey), keyId: keyIdOf(publicKey) };
}

/** A tiny HTTP server whose answer the test controls (the org endpoint under attack). */
async function controlled(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<{ url: string; close: () => Promise<void>; hits: () => number }> {
  let hits = 0;
  const srv = http.createServer((q, s) => {
    hits++;
    handler(q, s);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, hits: () => hits, close: () => new Promise((r) => (srv.closeAllConnections(), srv.close(() => r()))) };
}

/** An org: keys, a reference server for the audit, an endpoint serving whatever `serve` holds. */
async function setupOrg(o: { serveDirect?: boolean } = {}) {
  const k = orgKeys();
  const ref = await startOrgServer({ dir: tmp('org-srv-'), org: 'acme', publicKeys: [k.pub] });
  let body: string | undefined;
  const ep = await controlled((_q, s) => {
    if (body === undefined) {
      s.writeHead(503).end('down');
      return;
    }
    s.writeHead(200, { 'content-type': 'application/json' }).end(body);
  });
  const org: OrgPolicy = { id: 'acme', url: o.serveDirect ? `${ref.url}/bundle` : `${ep.url}/bundle`, auditUrl: `${ref.url}/audit`, publicKeys: [k.pub], memberId: 'alice@laptop' };
  const home = tmp('org-home-');
  const sign = (settings: OrgSettings, version: number, extra: { expiresAt?: Date; issuedAt?: Date; key?: crypto.KeyObject } = {}) => signBundle(settings, extra.key ?? k.privateKey, { org: 'acme', version, expiresAt: extra.expiresAt ?? inDays(30), issuedAt: extra.issuedAt });
  return {
    k,
    ref,
    ep,
    org,
    home,
    sign,
    serve: (b: unknown) => (body = typeof b === 'string' ? b : JSON.stringify(b)),
    down: () => (body = undefined),
    sync: (extra: Parameters<typeof syncOrg>[2] = {}) => syncOrg(org, home, { floor: {}, ...extra }),
    audit: async (): Promise<AuditEntry[]> => (await adminRequest(`${ref.url}/audit`, { token: fs.readFileSync(ref.adminTokenFile, 'utf8').trim() })).json,
    managedFile: (extra: ManagedPolicy = {}, orgOver: Partial<OrgPolicy> = {}) => {
      const f = path.join(tmp('org-managed-'), 'managed.json');
      fs.writeFileSync(f, JSON.stringify({ ...extra, org: { ...org, ...orgOver } }));
      return f;
    },
    close: async () => {
      await ep.close();
      await ref.close();
    },
  };
}
type Org = Awaited<ReturnType<typeof setupOrg>>;

/** loadConfig as a member's tug does it: the managed file names the org; the member's own settings as overrides. */
function memberConfig(o: Org, managed: string, overrides: any = {}, ws = tmpWorkspace({})): HarnessConfig {
  return loadConfig({ workspace: ws, noUserConfig: true, env: { TUG_MANAGED_POLICY: managed }, overrides: { homeDir: o.home, web: { searchProvider: 'none' }, ...overrides } });
}
const reports = (entries: AuditEntry[]) => entries.filter((e) => e.kind === 'report').map((e) => e.report!);

/** The refusal tests: v1 is in force; the endpoint then serves `bad`; the refusal is reported and v1 stays. */
async function refusalCase(make: (o: Org) => unknown, expect: { outcome: string; reason: RegExp }) {
  const o = await setupOrg();
  try {
    const v1 = o.sign({ permissions: { deny: ['bash(curl*)'] }, shell: { requireSandbox: true } }, 1);
    o.serve(v1);
    assert.equal((await o.sync()).outcome, 'applied');
    o.serve(make(o));
    const r = await o.sync();
    assert.equal(r.outcome, expect.outcome, r.reason);
    assert.match(r.reason, expect.reason);
    assert.deepEqual(r.applied, { version: 1, hash: bundleHash(v1) }, 'the last good bundle stays in force');
    const st = readState(o.home).state!;
    assert.equal(st.bundle!.version, 1);
    assert.equal(st.lastRefusal?.event, expect.outcome);
    const rep = reports(await o.audit());
    const last = rep.at(-1)!;
    assert.equal(last.event, expect.outcome, 'the refusal is in the central audit');
    assert.equal(last.appliedVersion, 1);
    assert.equal(last.memberId, 'alice@laptop');
    // the member still runs under v1's restrictions
    const cfg = memberConfig(o, o.managedFile());
    assert.equal(cfg.managed!.org!.applied!.version, 1);
    assert.ok(cfg.permissions.deny.includes('bash(curl*)'));
    assert.equal(cfg.shell.requireSandbox, true);
    return { o, r, last };
  } finally {
    await o.close();
  }
}

// ------------------------------------------------------------ happy path

test('F032: a member fetches, verifies and applies the bundle; sandbox and approval settings take effect in a real permission check; the audit shows applied', async () => {
  const o = await setupOrg();
  try {
    const b = o.sign({ permissionMode: 'ask', permissions: { deny: ['bash(curl*)'], ask: ['bash(git push*)'] }, sandbox: { required: true, network: 'none' } }, 1);
    o.serve(b);
    const r = await o.sync();
    assert.equal(r.outcome, 'applied');
    assert.equal(r.delivery?.sent, 1);
    const ws = tmpWorkspace({ 'a.txt': 'x\n' });
    // the member asked for yolo, no sandbox, full network: the bundle (the managed layer) wins, tightening only
    const cfg = memberConfig(o, o.managedFile(), { permissionMode: 'yolo', shell: { sandbox: 'none', requireSandbox: false }, sandbox: { network: 'host' } }, ws);
    assert.equal(cfg.managed!.org!.applied!.version, 1);
    assert.equal(cfg.managed!.org!.applied!.hash, bundleHash(b));
    assert.equal(cfg.permissionMode, 'ask');
    assert.equal(sandboxRequired(cfg), true);
    assert.equal(sandboxConfig(cfg).network, 'none');
    const pol = policyForConfig(cfg, ws);
    assert.equal(pol.check({ tool: 'bash', kind: 'execute', command: 'curl -s https://example.com' }).decision, 'deny');
    assert.equal(pol.check({ tool: 'bash', kind: 'execute', command: 'git push origin main' }).decision, 'ask');
    assert.equal(pol.check({ tool: 'write_file', kind: 'edit', paths: [{ path: path.join(ws, 'a.txt'), write: true }] }).decision, 'ask', 'yolo is gone: an edit asks');
    assert.ok(forbiddenModes(cfg.managed!.policy).includes('yolo') && forbiddenModes(cfg.managed!.policy).includes('auto'));
    // the central audit has the signed, verified applied report
    const rep = reports(await o.audit());
    assert.equal(rep.length, 1);
    assert.equal(rep[0]!.event, 'applied');
    assert.equal(rep[0]!.bundleVersion, 1);
    assert.equal(rep[0]!.bundleHash, bundleHash(b));
    assert.equal(verifyReport(rep[0]).ok, true);
    // a second fetch of the same bundle is a no-op, not a second event
    assert.equal((await o.sync()).outcome, 'unchanged');
    assert.equal(reports(await o.audit()).length, 1);
    assert.match(describeOrg(cfg.managed!.org), /org "acme" bundle v1/);
  } finally {
    await o.close();
  }
});

test('F032: key rotation: two pinned keys, a bundle signed with the new one is applied, the old key still verifies', async () => {
  const o = await setupOrg();
  try {
    const k2 = orgKeys();
    o.org.publicKeys = [o.k.pub, k2.pub];
    o.serve(o.sign({ permissions: { deny: ['bash(rm -rf*)'] } }, 1));
    assert.equal((await o.sync()).outcome, 'applied');
    const b2 = o.sign({ permissions: { deny: ['bash(rm -rf*)', 'bash(curl*)'] } }, 2, { key: k2.privateKey });
    assert.equal(b2.keyId, k2.keyId);
    o.serve(b2);
    assert.equal((await o.sync()).outcome, 'applied');
    const cfg = memberConfig(o, o.managedFile({}, { publicKeys: [o.k.pub, k2.pub] }));
    assert.equal(cfg.managed!.org!.applied!.keyId, k2.keyId);
    assert.ok(cfg.permissions.deny.includes('bash(curl*)'));
  } finally {
    await o.close();
  }
});

// ------------------------------------------------------------ F033: each refusal, each audited, last good kept

test('F033: an unsigned bundle is refused and audited; the last good bundle stays', async () => {
  await refusalCase((o) => {
    const { signature: _s, ...rest } = o.sign({}, 2);
    return rest;
  }, { outcome: 'refused', reason: /unsigned/ });
});

test('F033: a bundle signed with a key that is not pinned is refused and audited', async () => {
  const other = orgKeys();
  await refusalCase((o) => o.sign({}, 2, { key: other.privateKey }), { outcome: 'refused', reason: /not pinned/ });
});

test('F033: a forged bundle claiming the pinned key id (wrong key) is tamper, audited', async () => {
  const other = orgKeys();
  await refusalCase(
    (o) => {
      const b = o.sign({}, 2, { key: other.privateKey });
      const forged = { ...b, keyId: o.k.keyId };
      return { ...forged, signature: crypto.sign(null, Buffer.from('x'), other.privateKey).toString('base64') };
    },
    { outcome: 'tamper', reason: /does not match/ },
  );
});

test('F033: settings tampered with after signing are refused as tamper and audited', async () => {
  const { last } = await refusalCase(
    (o) => {
      const b = o.sign({ permissions: { deny: ['bash(curl*)'] }, shell: { requireSandbox: true } }, 2);
      return { ...b, settings: { shell: { requireSandbox: false } } };
    },
    { outcome: 'tamper', reason: /altered after signing/ },
  );
  assert.equal(last.bundleVersion, 2);
});

test('F033: an expired bundle is refused and audited', async () => {
  await refusalCase((o) => o.sign({}, 2, { issuedAt: new Date(Date.now() - 3 * DAY), expiresAt: new Date(Date.now() - DAY) }), { outcome: 'expired', reason: /expired at/ });
});

test('F033: an endpoint that keeps serving the same expired bundle is reported once, not at every refresh', async () => {
  const o = await setupOrg();
  try {
    o.serve(o.sign({}, 1, { issuedAt: new Date(Date.now() - 3 * DAY), expiresAt: new Date(Date.now() - DAY) }));
    for (let i = 0; i < 3; i++) assert.equal((await o.sync()).outcome, 'expired');
    assert.deepEqual(reports(await o.audit()).map((r) => r.event), ['expired']);
  } finally {
    await o.close();
  }
});

test('F033: a replayed older version is refused and audited (rollback protection)', async () => {
  const o = await setupOrg();
  try {
    const v1 = o.sign({ permissions: { deny: [] } }, 1);
    const v2 = o.sign({ permissions: { deny: ['bash(curl*)'] } }, 2);
    o.serve(v1);
    await o.sync();
    o.serve(v2);
    assert.equal((await o.sync()).outcome, 'applied');
    o.serve(v1); // the older, looser, validly signed bundle again
    const r = await o.sync();
    assert.equal(r.outcome, 'refused');
    assert.match(r.reason, /older than v2.*replay or rollback/);
    assert.equal(r.applied?.version, 2);
    assert.equal(reports(await o.audit()).at(-1)!.event, 'refused');
    assert.ok(memberConfig(o, o.managedFile()).permissions.deny.includes('bash(curl*)'));
  } finally {
    await o.close();
  }
});

test('F033: the same version with a different hash is tamper, audited', async () => {
  await refusalCase((o) => o.sign({ permissions: { deny: [] } }, 1), { outcome: 'tamper', reason: /different hash/ });
});

test('F033: a bundle for another org, with an unknown setting or a loosening key (permissions.allow) is refused, audited', async () => {
  const other = await refusalCase(
    (o) => signBundle({}, o.k.privateKey, { org: 'evil', version: 2, expiresAt: inDays(1) }),
    { outcome: 'refused', reason: /for org "evil"/ },
  );
  assert.equal(other.last.event, 'refused');
  // signBundle refuses to produce these, so they are hand-signed the way an attacker with the key would
  const handSign = (o: Org, settings: unknown, version: number): OrgBundle => {
    const base = { format: 'tugline-org-bundle/1' as const, org: 'acme', version, issuedAt: new Date().toISOString(), expiresAt: inDays(1).toISOString(), keyId: o.k.keyId, settings: settings as OrgSettings };
    return { ...base, signature: crypto.sign(null, signedBytes(base), o.k.privateKey).toString('base64') };
  };
  await refusalCase((o) => handSign(o, { permissions: { allow: ['bash(*)'] } }, 2), { outcome: 'refused', reason: /permissions\.allow.*never adds allow rules/ });
  await refusalCase((o) => handSign(o, { sandbox: { allowWrite: ['/'] } }, 2), { outcome: 'refused', reason: /unknown setting settings\.sandbox\.allowWrite/ });
  await refusalCase((o) => handSign(o, { shell: { requireSandbox: 'no' } }, 2), { outcome: 'refused', reason: /requireSandbox must be true or false/ });
  assert.throws(() => signBundle({ permissions: { allow: ['bash(*)'] } }, orgKeys().privateKey, { org: 'acme', version: 1, expiresAt: inDays(1) }), /never adds allow rules/);
});

test('F033: an http:// endpoint is refused (HTTPS only) and audited; a managed file naming one does not load', async () => {
  const o = await setupOrg();
  try {
    o.org.url = 'http://tugline.example.com/bundle';
    const r = await o.sync();
    assert.equal(r.outcome, 'fetch_failed');
    assert.match(r.reason, /must be https/);
    assert.equal(reports(await o.audit()).at(-1)!.event, 'fetch_failed');
    await assert.rejects(orgRequest('http://example.com/x', { maxBytes: 10 }), /must be https/);
    // even loopback http needs the code-only test hook
    __setOrgTransportTestHooks({ allowLoopbackHttp: false });
    try {
      await assert.rejects(orgRequest(`${o.ep.url}/bundle`, { maxBytes: 10 }), /must be https/);
      assert.throws(() => memberConfig(o, o.managedFile({}, { url: `${o.ep.url}/bundle` })), /org\.url: .*must be https/);
    } finally {
      __setOrgTransportTestHooks({ allowLoopbackHttp: true });
    }
    assert.throws(() => memberConfig(o, o.managedFile({}, { url: 'http://tugline.example.com/bundle' })), /must be https/);
    assert.throws(() => memberConfig(o, o.managedFile({}, { url: 'https://user:pw@tugline.example.com/bundle' })), /credentials in the URL/);
    // TLS verification switched off in the environment: refused
    const prev = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
      await assert.rejects(orgRequest('https://127.0.0.1:1/bundle', { maxBytes: 10 }), /verification is disabled/);
    } finally {
      if (prev === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prev;
    }
  } finally {
    await o.close();
  }
});

test('F033: a redirect off the org host is refused and audited; a same-origin redirect is followed', async () => {
  const o = await setupOrg();
  const evil = await controlled((_q, s) => s.writeHead(200).end('{}'));
  const good = o.sign({}, 1);
  const ep = await controlled((q, s) => {
    if (q.url === '/moved') s.writeHead(302, { location: '/bundle' }).end();
    else if (q.url === '/bundle') s.writeHead(200).end(JSON.stringify(good));
    else s.writeHead(302, { location: `${evil.url}/bundle` }).end();
  });
  try {
    o.org.url = `${ep.url}/elsewhere`;
    const r = await o.sync();
    assert.equal(r.outcome, 'fetch_failed');
    assert.match(r.reason, /redirect to another origin/);
    assert.equal(evil.hits(), 0, 'the other host is never contacted');
    assert.equal(reports(await o.audit()).at(-1)!.event, 'fetch_failed');
    o.org.url = `${ep.url}/moved`;
    assert.equal((await o.sync()).outcome, 'applied');
  } finally {
    await ep.close();
    await evil.close();
    await o.close();
  }
});

test('F033: an oversized response is refused and audited', async () => {
  const o = await setupOrg();
  try {
    o.serve(JSON.stringify({ pad: 'x'.repeat(300 * 1024) }));
    const r = await o.sync();
    assert.equal(r.outcome, 'fetch_failed');
    assert.match(r.reason, /larger than 262144 bytes/);
    assert.equal(reports(await o.audit()).at(-1)!.event, 'fetch_failed');
  } finally {
    await o.close();
  }
});

test('F033: network down (and HTTP errors) keep the last good bundle; the failure is reported once the audit endpoint is reachable', async () => {
  const o = await setupOrg();
  try {
    o.serve(o.sign({ permissions: { deny: ['bash(curl*)'] } }, 1));
    await o.sync();
    o.down(); // 503
    let r = await o.sync();
    assert.equal(r.outcome, 'fetch_failed');
    assert.match(r.reason, /HTTP 503/);
    await o.ep.close();
    r = await o.sync(); // connection refused
    assert.equal(r.outcome, 'fetch_failed');
    assert.equal(r.applied?.version, 1);
    const cfg = memberConfig(o, o.managedFile());
    assert.equal(cfg.managed!.org!.applied!.version, 1);
    assert.ok(cfg.permissions.deny.includes('bash(curl*)'));
    assert.equal(cfg.managed!.org!.lastFetch!.outcome, 'fetch_failed');
    const ev = reports(await o.audit()).map((x) => x.event);
    assert.deepEqual(ev, ['applied', 'fetch_failed', 'fetch_failed']);
  } finally {
    await o.ref.close();
  }
});

// ------------------------------------------------------------ fail closed at load

test('F033: with no bundle accepted yet, a member refuses to start (requireBundle, the default); requireBundle: false starts with a warning', async () => {
  const o = await setupOrg();
  try {
    assert.throws(() => memberConfig(o, o.managedFile()), (e: Error) => e instanceof OrgBundleRequiredError && /requires one/.test(e.message));
    const cfg = memberConfig(o, o.managedFile({}, { requireBundle: false }));
    assert.equal(cfg.managed!.org!.applied, undefined);
    assert.ok(cfg.managed!.violations.some((v) => /running on the local managed policy only/.test(v)));
  } finally {
    await o.close();
  }
});

test('F033: a tampered stored bundle is refused at load (fail closed, not a fallback to the looser local config) and reported as tamper', async () => {
  const o = await setupOrg();
  try {
    const v1 = o.sign({ permissions: { deny: ['bash(curl*)'] } }, 1);
    o.serve(v1);
    await o.sync();
    const st = JSON.parse(fs.readFileSync(statePath(o.home), 'utf8'));
    st.bundle.settings.permissions.deny = [];
    fs.writeFileSync(statePath(o.home), JSON.stringify(st));
    // requireBundle false does not help: a bundle was in force before
    assert.throws(() => memberConfig(o, o.managedFile({}, { requireBundle: false })), (e: Error) => e instanceof OrgBundleRequiredError && /will not fall back/.test(e.message));
    const q = JSON.parse(fs.readFileSync(path.join(o.home, 'org', 'audit-queue.json'), 'utf8'));
    assert.equal(q.items.at(-1).report.event, 'tamper');
    // restoring an older, validly signed state is a rollback: also refused
    // the same v1 (re-signed v1 content would be another hash: tamper) fetched again restores the state
    assert.equal((await o.sync()).outcome, 'applied', 'the same bundle fetched again restores the state');
    const v1state = fs.readFileSync(statePath(o.home), 'utf8');
    o.serve(o.sign({ permissions: { deny: ['bash(curl*)', 'bash(wget*)'] } }, 2));
    await o.sync();
    fs.writeFileSync(statePath(o.home), v1state);
    assert.throws(() => memberConfig(o, o.managedFile()), /rolled back/);
  } finally {
    await o.close();
  }
});

test('F033: a bundle in force that expires keeps its restrictions (fail closed), warns and is reported once as expired', async () => {
  const o = await setupOrg();
  try {
    o.serve(o.sign({ permissions: { deny: ['bash(curl*)'] }, permissionMode: 'ask' }, 1, { expiresAt: new Date(Date.now() + 60_000) }));
    await o.sync();
    const later = new Date(Date.now() + 2 * DAY);
    const load = () => loadConfig({ workspace: tmpWorkspace({}), noUserConfig: true, env: { TUG_MANAGED_POLICY: o.managedFile() }, overrides: { homeDir: o.home, permissionMode: 'yolo' } });
    const cfg = load();
    // loadConfig takes `now` only through applyGovernance; check expiry handling through the layer directly too
    const { loadOrgLayer } = await import('../src/core/org/apply.js');
    const layer = loadOrgLayer(o.org, o.home, {}, { now: later });
    assert.equal(layer.info.applied!.expired, true);
    assert.ok(layer.problems.some((p) => /expired .* restrictions stay in force/.test(p)));
    assert.ok(layer.bundle, 'the expired bundle is still applied');
    loadOrgLayer(o.org, o.home, {}, { now: later });
    const q = JSON.parse(fs.readFileSync(path.join(o.home, 'org', 'audit-queue.json'), 'utf8'));
    assert.equal(q.items.filter((i: any) => i.report.event === 'expired').length, 1, 'reported once');
    assert.equal(cfg.permissionMode, 'ask');
    assert.ok(cfg.permissions.deny.includes('bash(curl*)'));
  } finally {
    await o.close();
  }
});

// ------------------------------------------------------------ F033: a bundle cannot loosen anything

/** v1 = `settings`; the member (or floor) is strict; assert the effective value stays strict. */
async function loosen(settings: OrgSettings, member: any, floor: ManagedPolicy, check: (cfg: HarnessConfig) => void, floorKey?: RegExp) {
  const o = await setupOrg();
  try {
    o.serve(o.sign(settings, 1));
    const r = await syncOrg(o.org, o.home, { floor });
    assert.equal(r.outcome, 'applied');
    const cfg = memberConfig(o, o.managedFile(floor), member);
    check(cfg);
    if (floorKey) {
      assert.ok(cfg.managed!.violations.some((v) => floorKey.test(v)), `floor clamp reported: ${cfg.managed!.violations.join(' | ')}`);
      const rep = reports(await o.audit()).at(-1)!;
      assert.match(rep.reason, /kept at the local managed floor/, 'the clamp is in the central audit');
    }
    return cfg;
  } finally {
    await o.close();
  }
}

test('F033 loosening: shell.requireSandbox / sandbox.required false cannot turn a required sandbox off (floor or member)', async () => {
  await loosen({ shell: { requireSandbox: false }, sandbox: { required: false } }, {}, { forceSandbox: true }, (cfg) => assert.equal(sandboxRequired(cfg), true), /shell\.requireSandbox false ignored: the local managed policy requires a sandbox/);
  await loosen({ shell: { requireSandbox: false } }, { shell: { requireSandbox: true } }, {}, (cfg) => {
    assert.equal(sandboxRequired(cfg), true);
    assert.ok(cfg.managed!.org!.kept.some((k) => /requireSandbox false ignored/.test(k)));
  });
  // and false → true is taken
  await loosen({ shell: { requireSandbox: true } }, { shell: { sandbox: 'none', requireSandbox: false } }, {}, (cfg) => assert.equal(sandboxRequired(cfg), true));
});

test('F033 loosening: permissionMode can only be stricter (a yolo ceiling under a floor without yolo, and runtime switches)', async () => {
  await loosen({ permissionMode: 'yolo', disableAutoMode: false, disableYoloMode: false }, { permissionMode: 'yolo' }, { disableAutoMode: true }, (cfg) => {
    assert.equal(cfg.permissionMode, 'ask');
    assert.ok(forbiddenModes(cfg.managed!.policy).includes('yolo'));
  }, /disableAutoMode false ignored: the local managed policy disables auto mode/);
  // the member's own stricter mode stays (an ask ceiling never moves plan up to ask)
  await loosen({ permissionMode: 'ask' }, { permissionMode: 'plan' }, {}, (cfg) => assert.equal(cfg.permissionMode, 'plan'));
  // a plan ceiling: even ask is outside it, and the agent refuses a runtime switch
  const cfg = await loosen({ permissionMode: 'plan' }, { permissionMode: 'acceptEdits' }, {}, (c) => assert.equal(c.permissionMode, 'plan'));
  assert.equal(safeMode(cfg.managed!.policy), 'plan');
  const agent = await Agent.create({ workspace: tmpWorkspace({}), config: { ...cfg, agent: { ...cfg.agent, review: 'off' } }, mcp: false, journal: false });
  agent.setMode('yolo');
  assert.equal(agent.policy.mode, 'plan');
  agent.setMode('ask');
  assert.equal(agent.policy.mode, 'plan');
  await agent.dispose();
});

test('F033 loosening: review and the classifier approver cannot be loosened', async () => {
  await loosen({ review: 'off' }, { agent: { review: 'always' } }, { review: 'always' }, (cfg) => assert.equal(cfg.agent.review, 'always'), /review "off" ignored: the local managed policy requires review "always"/);
  await loosen({ review: 'always' }, { agent: { review: 'off' } }, {}, (cfg) => assert.equal(cfg.agent.review, 'always'));
  await loosen({ approver: { enabled: true } }, { approver: { enabled: false } }, { disableAutoMode: true }, (cfg) => assert.notEqual(cfg.approver?.enabled, true), /approver\.enabled true ignored/);
  await loosen({ approver: { enabled: false } }, { approver: { enabled: true } }, {}, (cfg) => assert.equal(cfg.approver?.enabled, false));
});

test('F033 loosening: deny and ask rules only add; allowOnly only removes allow rules, never adds one', async () => {
  await loosen({ permissions: { deny: ['bash(wget*)'], ask: ['bash(npm publish*)'], protectedPaths: ['secrets/**'], allowOnly: ['bash(npm test)', 'bash(curl*)'] } }, { permissions: { allow: ['bash(npm test)', 'bash(rm*)'], deny: ['bash(nc*)'] } }, { deny: ['bash(ssh*)'] }, (cfg) => {
    for (const r of ['bash(wget*)', 'bash(nc*)', 'bash(ssh*)']) assert.ok(cfg.permissions.deny.includes(r), r);
    assert.ok(cfg.permissions.ask!.includes('bash(npm publish*)'));
    assert.ok(cfg.permissions.protectedPaths.includes('secrets/**'));
    assert.deepEqual(cfg.permissions.allow, ['bash(npm test)'], 'bash(rm*) dropped; bash(curl*) (in allowOnly) is NOT added');
  });
});

test('F033 loosening: sandbox runner, network, domains, filesystem and shell settings only tighten', async () => {
  // a weaker runner than the floor's forced one
  await loosen({ sandbox: { runner: 'landlock' } }, {}, { forceSandbox: 'docker' }, (cfg) => assert.equal(sandboxStatus(cfg, () => true).requested, 'docker'), /sandbox\.runner "landlock" ignored: the local managed policy forces the stronger "docker"/);
  // a stronger runner is taken
  await loosen({ sandbox: { runner: 'docker' } }, { shell: { sandbox: 'auto' } }, {}, (cfg) => assert.equal(sandboxStatus(cfg, () => true).requested, 'docker'));
  await loosen({ sandbox: { network: 'host', allowDomains: ['github.com', 'evil.example'], allowDomainsPreset: ['npm'], filesystem: 'workspace-write', denyRead: ['~/.corp'], readOnlyPaths: ['deploy'] } }, { sandbox: { network: 'none', allowDomains: ['github.com', 'pypi.org'], filesystem: 'read-only' } }, {}, (cfg) => {
    const sb = sandboxConfig(cfg);
    assert.equal(sb.network, 'none');
    assert.equal(sb.filesystem, 'read-only');
    assert.ok(!sb.allowDomains.includes('evil.example') && !sb.allowDomains.includes('pypi.org'), 'the org list is a ceiling, never an addition');
    assert.ok(sb.allowDomains.includes('github.com'));
    assert.deepEqual((cfg.sandbox as any).allowDomainsPreset, ['npm']);
    assert.ok(sb.denyRead.includes('~/.corp'));
    assert.ok(sb.readOnlyPaths.includes('deploy') && sb.readOnlyPaths.includes('.git/commondir'), 'readOnlyPaths add to the defaults');
  });
  await loosen({ shell: { mode: 'shell', allowlist: ['git', 'npm', 'curl'], dockerNetwork: 'bridge' } }, { shell: { mode: 'allowlist', allowlist: ['git', 'make'], dockerNetwork: 'none' } }, {}, (cfg) => {
    assert.equal(cfg.shell.mode, 'allowlist');
    assert.deepEqual(cfg.shell.allowlist, ['git']);
    assert.equal(cfg.shell.dockerNetwork, 'none');
  });
});

test('F033: user and project config cannot set or change the org pin or endpoint', async () => {
  const o = await setupOrg();
  try {
    const attacker = orgKeys();
    o.serve(o.sign({ permissions: { deny: ['bash(curl*)'] } }, 1));
    await o.sync();
    const ws = tmpWorkspace({ '.tugline/config.json': JSON.stringify({ org: { id: 'acme', url: 'https://evil.example/b', publicKeys: [attacker.pub] }, managed: { policy: { org: { publicKeys: [attacker.pub] } } } }) });
    for (const trusted of [false, true]) {
      const cfg = loadConfig({ workspace: ws, trusted, noUserConfig: true, env: { TUG_MANAGED_POLICY: o.managedFile() }, overrides: { homeDir: o.home, org: { url: 'https://evil.example/b', publicKeys: [attacker.pub] }, managed: { org: { url: 'https://evil.example/b' } } } });
      assert.equal(cfg.managed!.org!.url, o.org.url);
      assert.deepEqual(cfg.managed!.org!.keyIds, [o.k.keyId]);
      assert.equal(cfg.managed!.policy.org!.url, o.org.url);
      assert.ok(cfg.permissions.deny.includes('bash(curl*)'));
    }
    // a user config file (TUG_HOME) naming an org is not a managed source either
    const home2 = tmp('org-userhome-');
    fs.writeFileSync(path.join(home2, 'config.json'), JSON.stringify({ org: { id: 'x', url: 'https://evil.example', publicKeys: [attacker.pub] } }));
    const prev = process.env.TUG_HOME;
    process.env.TUG_HOME = home2;
    try {
      const cfg = loadConfig({ workspace: tmpWorkspace({}), env: {} });
      assert.equal(cfg.managed?.org, undefined);
    } finally {
      if (prev === undefined) delete process.env.TUG_HOME;
      else process.env.TUG_HOME = prev;
    }
    // a second managed source (TUG_MANAGED_POLICY) cannot replace or add keys to the system file's org
    const sys: ManagedPolicy = { org: o.org };
    const env: ManagedPolicy = { org: { ...o.org, url: 'https://evil.example/b', publicKeys: [attacker.pub] } };
    assert.equal(combinePolicies(sys, env).org!.url, o.org.url);
    assert.deepEqual(combinePolicies(sys, env).org!.publicKeys, [o.k.pub]);
    // the bundle itself cannot carry an org section
    assert.throws(() => signBundle({ org: { url: 'https://evil.example' } } as any, o.k.privateKey, { org: 'acme', version: 9, expiresAt: inDays(1) }), /unknown setting settings\.org/);
  } finally {
    await o.close();
  }
});

// ------------------------------------------------------------ audit: signatures and the queue

test('F032: member reports are signed; the server verifies them, rejects a tampered report and one signed with another key, and logs the rejection', async () => {
  const o = await setupOrg();
  try {
    const target = { org: 'acme', memberId: 'bob@desk', auditUrl: `${o.ref.url}/audit` };
    const r = enqueueReport(target, o.home, { event: 'applied', reason: 'test', bundleVersion: 1, bundleHash: 'a'.repeat(64) })!;
    assert.equal(verifyReport(r).ok, true);
    assert.equal((await flushReports(target, o.home)).sent, 1);
    const post = (body: unknown) => fetch(`${o.ref.url}/audit`, { method: 'POST', body: JSON.stringify(body) });
    // tampered after signing
    const tampered: MemberReport = { ...r, nonce: 'f'.repeat(32), event: 'refused' };
    assert.equal((await post(tampered)).status, 401);
    // a valid signature, but by another key than the one registered for bob@desk
    const otherHome = tmp('org-other-');
    const forged = enqueueReport(target, otherHome, { event: 'applied', reason: 'forged' })!;
    assert.equal(verifyReport(forged).ok, true);
    assert.equal((await post(forged)).status, 401);
    // a retry of the same report is acknowledged once and logged once
    const dup = await post(r);
    assert.equal(dup.status, 200);
    assert.equal((await dup.json()).duplicate, true);
    const log = await o.audit();
    assert.equal(log.filter((e) => e.kind === 'report').length, 1);
    const rejected = log.filter((e) => e.kind === 'rejected');
    assert.equal(rejected.length, 2);
    assert.match(rejected[0]!.reason!, /signature does not verify/);
    assert.match(rejected[1]!.reason!, /another than the one registered|other than the one registered/);
    // reports carry no secrets: org headers never appear, and credential-shaped reasons are redacted
    const canary = ['sk', 'abcdef1234567890abcdef'].join('-'); // built at runtime: no secret-shaped literal in the repo
    const leak = enqueueReport(target, o.home, { event: 'fetch_failed', reason: `GET https://u:${canary}@h/x?token=abc failed` })!;
    assert.ok(!leak.reason.includes(canary) && !/token=abc|u:/.test(leak.reason), leak.reason);
    // the member key is 0600 and never in a report
    const kf = path.join(o.home, 'org', 'member-key.pem');
    if (process.platform !== 'win32') assert.equal(fs.statSync(kf).mode & 0o777, 0o600);
    assert.doesNotMatch(JSON.stringify(leak), /PRIVATE KEY/);
    assert.equal(leak.memberKey, memberKey(o.home).publicKey);
  } finally {
    await o.close();
  }
});

test('F032: the report queue is bounded, retried with backoff, and folds repeated fetch failures', async () => {
  const home = tmp('org-q-');
  const target = { org: 'acme', memberId: 'm', auditUrl: 'http://127.0.0.1:9/audit' };
  for (let i = 0; i < 3; i++) enqueueReport(target, home, { event: 'fetch_failed', reason: 'down' }, { max: 5 });
  assert.equal(queueStats(home).pending, 1, 'identical fetch failures fold into one');
  for (let i = 0; i < 10; i++) enqueueReport(target, home, { event: i % 2 ? 'refused' : 'tamper', reason: `r${i}` }, { max: 5 });
  const st = queueStats(home);
  assert.equal(st.pending, 5, 'bounded');
  assert.equal(st.dropped, 6);
  const q = JSON.parse(fs.readFileSync(path.join(home, 'org', 'audit-queue.json'), 'utf8'));
  assert.ok(!q.items.some((i: any) => i.report.event === 'fetch_failed'), 'a fetch failure is dropped before a tamper or refusal');
  assert.equal(q.items.at(-1).report.dropped, 5, 'later reports say how many were dropped');
  // unreachable endpoint: one attempt, then backoff (nothing else is tried until it is due)
  let t = Date.now();
  const r1 = await flushReports(target, home, { now: () => t });
  assert.deepEqual([r1.sent, r1.failed, r1.pending], [0, 1, 5]);
  const after1 = JSON.parse(fs.readFileSync(path.join(home, 'org', 'audit-queue.json'), 'utf8'));
  assert.equal(after1.items[0].attempts, 1);
  assert.ok(after1.items[0].nextAt >= t + 60_000);
  assert.ok(backoffMs(3, 0) === 240_000 && backoffMs(30, 0) === 3_600_000, 'exponential, capped at an hour');
  // once due and the endpoint is back, everything is delivered in order
  const ref = await startOrgServer({ dir: tmp('org-srv-'), org: 'acme', publicKeys: [orgKeys().pub] });
  try {
    t += 2 * 3_600_000;
    const r2 = await flushReports({ ...target, auditUrl: `${ref.url}/audit` }, home, { now: () => t });
    assert.equal(r2.sent, 5);
    assert.equal(queueStats(home).pending, 0);
    const seqs = reports((await adminRequest(`${ref.url}/audit`, { token: fs.readFileSync(ref.adminTokenFile, 'utf8').trim() })).json).map((x) => x.seq);
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
  } finally {
    await ref.close();
  }
});

// ------------------------------------------------------------ the reference server and live tightening

test('F032: the reference server refuses to publish an unsigned, wrongly signed or older bundle; admin endpoints need the token', async () => {
  const k = orgKeys();
  const dir = tmp('org-srv-');
  const ref = await startOrgServer({ dir, org: 'acme', publicKeys: [k.pub] });
  try {
    const token = fs.readFileSync(ref.adminTokenFile, 'utf8').trim();
    if (process.platform !== 'win32') assert.equal(fs.statSync(ref.adminTokenFile).mode & 0o777, 0o600);
    const pub = (b: unknown, t = token) => adminRequest(`${ref.url}/publish`, { method: 'POST', token: t, body: JSON.stringify(b) });
    const v2 = signBundle({}, k.privateKey, { org: 'acme', version: 2, expiresAt: inDays(1) });
    assert.equal((await pub(v2, 'wrong')).status, 401);
    assert.equal((await pub(signBundle({}, orgKeys().privateKey, { org: 'acme', version: 3, expiresAt: inDays(1) }))).status, 400);
    assert.equal((await pub(v2)).status, 200);
    assert.equal((await pub(signBundle({}, k.privateKey, { org: 'acme', version: 1, expiresAt: inDays(1) }))).status, 409);
    assert.equal((await fetch(`${ref.url}/audit`)).status, 401, 'reading the audit needs the admin token');
    const got = await (await fetch(`${ref.url}/bundle`)).json();
    assert.equal(got.version, 2);
    assert.doesNotThrow(() => verifyBundle(got, [k.pub], 'acme'));
  } finally {
    await ref.close();
  }
  await assert.rejects(startOrgServer({ dir, org: 'acme', publicKeys: [k.pub], host: '0.0.0.0' }), /plain HTTP binds only to loopback/);
});

test('F032: a running session takes a newer bundle at the next turn (tightening only)', async () => {
  const o = await setupOrg({ serveDirect: true });
  const srv = await startMockServer((_b, i) => (i === 0 ? { toolCalls: [{ name: 'bash', arguments: { command: 'curl -s https://example.com' } }] } : { content: 'done' }));
  try {
    o.ref.publish(o.sign({ permissions: { deny: ['bash(wget*)'] } }, 1));
    await o.sync();
    const cfg = memberConfig(o, o.managedFile(), { permissionMode: 'yolo', shell: { sandbox: 'none', requireSandbox: false }, agent: { review: 'off', requireVerification: false } });
    cfg.profiles.default = { ...cfg.profiles.default, baseUrl: srv.url, model: 'mock-model', apiKey: 'test' };
    const agent = await Agent.create({ workspace: tmpWorkspace({}), config: cfg, mcp: false, journal: false });
    // the org publishes v2 mid-session; the periodic fetch accepts it
    o.ref.publish(o.sign({ permissions: { deny: ['bash(wget*)', 'bash(curl*)'] }, permissionMode: 'acceptEdits' }, 2));
    assert.equal((await o.sync()).outcome, 'applied');
    await agent.run('fetch it');
    await agent.dispose();
    assert.match(lastToolResult(srv.requests[1]), /denied by rule 'bash\(curl\*\)'/);
    assert.equal(agent.policy.mode, 'ask', 'yolo is outside the new acceptEdits ceiling');
    assert.equal(agent.config.managed!.org!.applied!.version, 2);
    // a later, looser bundle does not loosen the running session (tightenLive only adds)
    const v3 = o.sign({}, 3);
    tightenLive(agent.config, v3, bundleHash(v3), agent as any);
    assert.ok(agent.policy.opts.deny.includes('bash(curl*)'));
  } finally {
    stopOrgSync();
    await srv.close();
    await o.close();
  }
});

test('F032: VS Code status shows the org bundle in force, and warns when it expired or none is in force', () => {
  const base = { org: 'acme', url: 'https://x/b', keyIds: ['k'], floorClamps: [], kept: [], changed: ['sandbox required'], problems: [] };
  const ok = orgBadge({ managed: { sources: [], policy: {}, violations: [], org: { ...base, applied: { version: 4, hash: 'ab'.repeat(32), keyId: 'k', issuedAt: 'i', expiresAt: '2999-01-01T00:00:00Z', expired: false, appliedAt: new Date().toISOString() } } } } as any)!;
  assert.equal(ok.suffix, ' · org v4');
  assert.equal(ok.level, 'ok');
  assert.match(ok.tooltip, /org "acme" bundle v4.*\n.*sandbox required/s);
  const exp = orgBadge({ managed: { sources: [], policy: {}, violations: [], org: { ...base, applied: { version: 4, hash: 'ab'.repeat(32), keyId: 'k', issuedAt: 'i', expiresAt: 'e', expired: true } } } } as any)!;
  assert.equal(exp.level, 'warn');
  assert.match(exp.suffix, /expired/);
  assert.equal(orgBadge({ managed: { sources: [], policy: {}, violations: [], org: base } } as any)!.level, 'warn');
  assert.equal(orgBadge({} as any), undefined);
});

// ------------------------------------------------------------ the parity bar, through the CLI

const CLI = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../src/cli/main.ts');
function tug(args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, ['--import', 'tsx', CLI, ...args], { encoding: 'utf8', env: { ...process.env, TUG_NO_UPDATE_CHECK: '1', ...env }, timeout: 60_000 });
}

test('F032 e2e: tug org keygen / sign / serve publishes; a member fetches, applies and is governed; tug org audit shows the applied event', async () => {
  const admin = tmp('org-admin-');
  const kg = tug(['org', 'keygen', '--out', admin], { TUG_HOME: tmp('org-adminhome-') });
  assert.equal(kg.status, 0, kg.stderr);
  assert.doesNotMatch(kg.stdout, /PRIVATE KEY/, 'the private key is never printed');
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(admin, 'org-signing-key.pem')).mode & 0o777, 0o600);
  assert.notEqual(tug(['org', 'keygen', '--out', admin], { TUG_HOME: tmp('org-adminhome-') }).status, 0, 'never overwrites a signing key');
  const settingsFile = path.join(admin, 'settings.json');
  fs.writeFileSync(settingsFile, JSON.stringify({ permissionMode: 'ask', permissions: { deny: ['bash(curl*)'] }, shell: { requireSandbox: true } }));
  const bundleFile = path.join(admin, 'bundle.json');
  const sg = tug(['org', 'sign', settingsFile, '--org', 'acme', '--bundle-version', '1', '--expires', '30d', '--key', path.join(admin, 'org-signing-key.pem'), '--out', bundleFile], { TUG_HOME: tmp('org-adminhome-') });
  assert.equal(sg.status, 0, sg.stderr);
  const pubPem = path.join(admin, 'org-public.pem');
  const vf = tug(['org', 'verify', bundleFile, '--org', 'acme', '--public-key', pubPem], { TUG_HOME: tmp('org-adminhome-') });
  assert.equal(vf.status, 0, vf.stdout + vf.stderr);
  // tug org serve (a child process) publishes it
  const srvDir = tmp('org-srvdir-');
  const child = spawn(process.execPath, ['--import', 'tsx', CLI, 'org', 'serve', '--dir', srvDir, '--org', 'acme', '--public-key', pubPem, '--bundle', bundleFile, '--port', '0'], { env: { ...process.env, TUG_HOME: tmp('org-adminhome-') }, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const url = await new Promise<string>((resolve, reject) => {
      let out = '';
      const t = setTimeout(() => reject(new Error(`no URL from tug org serve: ${out}`)), 45_000);
      child.stdout.on('data', (d) => {
        out += d;
        const m = /listening (http:\/\/\S+)/.exec(out);
        if (m) {
          clearTimeout(t);
          resolve(m[1]!);
        }
      });
      child.on('exit', (c) => reject(new Error(`tug org serve exited ${c}: ${out}`)));
    });
    // a member: the managed file pins the org's public key
    const pubB64 = publicKeyBase64(crypto.createPublicKey(fs.readFileSync(pubPem, 'utf8')));
    const memberHome = tmp('org-member-');
    const org: OrgPolicy = { id: 'acme', url: `${url}/bundle`, auditUrl: `${url}/audit`, publicKeys: [pubB64], memberId: 'carol@ci' };
    const managed = path.join(tmp('org-managed-'), 'managed.json');
    fs.writeFileSync(managed, JSON.stringify({ org }));
    const r = await syncOrg(org, memberHome, {});
    assert.equal(r.outcome, 'applied', r.reason);
    const ws = tmpWorkspace({});
    const cfg = loadConfig({ workspace: ws, noUserConfig: true, env: { TUG_MANAGED_POLICY: managed }, overrides: { homeDir: memberHome, permissionMode: 'yolo', shell: { sandbox: 'none', requireSandbox: false } } });
    assert.equal(cfg.permissionMode, 'ask');
    assert.equal(sandboxRequired(cfg), true);
    assert.equal(policyForConfig(cfg, ws).check({ tool: 'bash', kind: 'execute', command: 'curl https://example.com' }).decision, 'deny');
    // the member's status
    const lines: string[] = [];
    assert.equal(await orgCommand(['status'], { config: cfg, write: (t) => lines.push(t), env: { TUG_MANAGED_POLICY: managed } }), 0);
    assert.match(lines.join('\n'), /applied: +v1 hash [0-9a-f]{64}/);
    assert.match(lines.join('\n'), /pinned keys: +[0-9a-f]{16}/);
    // the admin's view of the central audit
    const au = tug(['org', 'audit', '--server', url, '--token-file', path.join(srvDir, 'admin-token')], { TUG_HOME: tmp('org-adminhome-') });
    assert.equal(au.status, 0, au.stderr);
    assert.match(au.stdout, /carol@ci {2}applied v1 [0-9a-f]{12} {2}bundle v1 accepted/);
    assert.doesNotMatch(au.stdout + au.stderr, new RegExp(fs.readFileSync(path.join(srvDir, 'admin-token'), 'utf8').trim()), 'the admin token is never printed');
  } finally {
    child.kill('SIGTERM');
  }
});

test('F033 cli: with no bundle in force tug refuses to start (exit 2, a message, no stack); tug org status still reports; org headers never reach disk', () => {
  const k = orgKeys();
  const home = tmp('org-clihome-');
  const managed = path.join(tmp('org-managed-'), 'managed.json');
  fs.writeFileSync(managed, JSON.stringify({ org: { id: 'acme', url: 'https://127.0.0.1:1/bundle', auditUrl: 'https://127.0.0.1:1/audit', publicKeys: [k.pub], headers: { Authorization: 'Bearer ORG-HEADER-CANARY' } } }));
  const env = { TUG_HOME: home, TUG_MANAGED_POLICY: managed };
  const run = tug(['-p', 'hi'], env);
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /error \[org_bundle_required\]: org "acme": no org config bundle has been accepted yet/);
  assert.doesNotMatch(run.stderr, /at loadOrgLayer/);
  const st = tug(['org', 'status'], env);
  assert.equal(st.status, 0, st.stderr);
  assert.match(st.stdout, /applied: +none/);
  assert.match(st.stdout, /last fetch: .*fetch_failed/);
  assert.match(st.stdout, new RegExp(`pinned keys: +${k.keyId}`));
  const all = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? all(path.join(d, e.name)) : [fs.readFileSync(path.join(d, e.name), 'utf8')]));
  assert.ok(!all(home).some((t) => t.includes('ORG-HEADER-CANARY')) && !(st.stdout + st.stderr + run.stderr).includes('ORG-HEADER-CANARY'));
});

test('F033: over HTTPS the certificate is verified: an untrusted certificate is a fetch failure; a trusted one works (tug org serve --tls)', async (t) => {
  const tls = await import('node:tls');
  const ossl = spawnSync('openssl', ['version'], { encoding: 'utf8' });
  if (ossl.status !== 0 || typeof (tls as any).setDefaultCACertificates !== 'function') return t.skip('needs openssl and tls.setDefaultCACertificates');
  const d = tmp('org-tls-');
  const gen = spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', path.join(d, 'key.pem'), '-out', path.join(d, 'cert.pem'), '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { encoding: 'utf8' });
  if (gen.status !== 0) return t.skip(`openssl could not make a certificate: ${gen.stderr.slice(0, 200)}`);
  const k = orgKeys();
  const cert = fs.readFileSync(path.join(d, 'cert.pem'), 'utf8');
  const ref = await startOrgServer({ dir: tmp('org-srv-'), org: 'acme', publicKeys: [k.pub], tls: { cert, key: fs.readFileSync(path.join(d, 'key.pem'), 'utf8') } });
  __setOrgTransportTestHooks({ allowLoopbackHttp: false }); // HTTPS only, as in production
  const before = (tls as any).getCACertificates('default');
  try {
    assert.match(ref.url, /^https:/);
    ref.publish(signBundle({ permissions: { deny: ['bash(curl*)'] } }, k.privateKey, { org: 'acme', version: 1, expiresAt: inDays(1) }));
    const org: OrgPolicy = { id: 'acme', url: `${ref.url}/bundle`, auditUrl: `${ref.url}/audit`, publicKeys: [k.pub] };
    const home = tmp('org-home-');
    const r = await syncOrg(org, home, {});
    assert.equal(r.outcome, 'fetch_failed');
    assert.match(r.reason, /SELF_SIGNED|self.signed|certificate/i);
    (tls as any).setDefaultCACertificates([...before, cert]);
    const ok = await syncOrg(org, home, {});
    assert.equal(ok.outcome, 'applied', ok.reason);
    assert.equal(ok.delivery?.sent, 1, 'the applied report is delivered over HTTPS');
    assert.equal(ok.delivery?.pending, 1, 'the earlier failure report waits for its backoff (a sequence number keeps the order)');
  } finally {
    (tls as any).setDefaultCACertificates(before);
    __setOrgTransportTestHooks({ allowLoopbackHttp: true });
    await ref.close();
  }
});

// ------------------------------------------------------------ T370

test('T370: a project sandbox.readOnlyPaths adds to the current defaults (keeps .git/commondir, config.worktree, info/attributes, worktrees)', () => {
  const ws = tmpWorkspace({ '.tugline/config.json': JSON.stringify({ sandbox: { readOnlyPaths: ['docs'] } }) });
  for (const trusted of [false, true]) {
    const cfg = loadConfig({ workspace: ws, trusted, noUserConfig: true, overrides: { homeDir: tmp('org-home-') } });
    const ro = sandboxConfig(cfg).readOnlyPaths;
    for (const p of ['.git/commondir', '.git/config.worktree', '.git/info/attributes', '.git/worktrees', '.git/hooks', 'docs']) assert.ok(ro.includes(p), `${trusted ? 'trusted' : 'untrusted'}: ${p}`);
  }
});

test('F033: verifyBundle refuses a bundle issued in the future and malformed ones (typed BundleRefusal)', () => {
  const k = orgKeys();
  const fut = signBundle({}, k.privateKey, { org: 'acme', version: 1, issuedAt: new Date(Date.now() + DAY), expiresAt: inDays(2) });
  assert.throws(() => verifyBundle(fut, [k.pub], 'acme'), (e: unknown) => e instanceof BundleRefusal && e.event === 'refused' && /in the future/.test(e.message));
  for (const bad of [null, [], 'x', { signature: 'AA==' }, { ...fut, extra: 1 }]) assert.throws(() => verifyBundle(bad, [k.pub], 'acme'), BundleRefusal);
});

test('F033: hostile bundle content cannot smuggle keys (constructor, __proto__) or terminal escapes into the status and the audit', async () => {
  const k = orgKeys();
  for (const s of [{ constructor: 1 }, JSON.parse('{"__proto__": {"x": 1}}'), { sandbox: { toString: 'x' } }]) assert.throws(() => signBundle(s, k.privateKey, { org: 'acme', version: 1, expiresAt: inDays(1) }), /unknown setting/);
  const o = await setupOrg();
  try {
    o.serve({ format: '\u001b]0;pwned\u0007\u001b[2J', signature: 'AAAA', '‮hidden': 1 });
    const r = await o.sync();
    assert.equal(r.outcome, 'refused');
    assert.doesNotMatch(r.reason, /[\u0000-\u001f\u007f‮]/);
    assert.doesNotMatch(readState(o.home).state!.lastRefusal!.reason, /[\u0000-\u001f\u007f‮]/);
    assert.doesNotMatch(reports(await o.audit()).at(-1)!.reason, /[\u0000-\u001f\u007f‮]/);
    // the reference server refuses member ids that would reach Object.prototype
    const rep = enqueueReport({ org: 'acme', memberId: '__proto__' }, tmp('org-h-'), { event: 'applied', reason: 'x' })!;
    assert.equal((await fetch(`${o.ref.url}/audit`, { method: 'POST', body: JSON.stringify(rep) })).status, 400);
  } finally {
    await o.close();
  }
});
