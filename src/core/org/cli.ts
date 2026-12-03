/**
 * v1.8 F032: `tug org`: the reference tooling for org remote config.
 *
 *   admin:  tug org keygen [--out DIR]
 *           tug org sign <settings.json> --org ID --bundle-version N --expires 30d|ISO --key FILE [--out FILE]
 *           tug org verify <bundle.json> --org ID --public-key FILE|BASE64 …
 *           tug org serve --dir DIR --org ID --public-key FILE … [--bundle FILE] [--port N] [--host H]
 *                         [--tls-cert FILE --tls-key FILE] [--enroll-only]
 *           tug org publish <bundle.json> --server URL [--token-file FILE]
 *           tug org audit --server URL [--token-file FILE] [--since ISO] [--json]
 *   member: tug org status       pinned keys, the bundle in force, last fetch, last refusal, audit queue
 *           tug org sync         fetch the bundle now and deliver queued reports
 *
 * Private keys are written 0600 with an exclusive create (never overwritten) and never printed or logged; the admin
 * token is read from its file (or TUG_ORG_ADMIN_TOKEN) and never printed.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { registerCliCommand } from '../commands.js';
import type { HarnessConfig } from '../config.js';
import { loadManagedPolicy } from '../policy/managed.js';
import { BundleRefusal, isExpired, keyIdOf, publicKeyBase64, signBundle, verifyBundle } from './bundle.js';
import { orgStatusLines, syncOnce, type OrgInfo } from './apply.js';
import { adminRequest, startOrgServer } from './server.js';
import { storedBundle } from './sync.js';

interface Parsed {
  _: string[];
  opts: Record<string, string[]>;
  flags: Set<string>;
}
const BOOL = new Set(['json', 'enroll-only', 'help']);
function parse(argv: string[]): Parsed {
  const p: Parsed = { _: [], opts: {}, flags: new Set() };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith('--')) {
      p._.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const name = eq > 0 ? a.slice(2, eq) : a.slice(2);
    if (BOOL.has(name)) p.flags.add(name);
    else {
      const v = eq > 0 ? a.slice(eq + 1) : argv[++i];
      if (v === undefined) throw new Error(`--${name} needs a value`);
      (p.opts[name] ??= []).push(v);
    }
  }
  return p;
}
const one = (p: Parsed, k: string): string | undefined => p.opts[k]?.at(-1);
const need = (p: Parsed, k: string): string => {
  const v = one(p, k);
  if (!v) throw new Error(`--${k} is required`);
  return v;
};

/** A public key given as a file (PEM or base64) or inline base64. */
function readPublicKey(v: string): string {
  const t = fs.existsSync(v) ? fs.readFileSync(v, 'utf8').trim() : v.trim();
  if (/-----BEGIN [A-Z ]*PRIVATE/.test(t)) throw new Error(`${v} is a private key; give the public key (org-public.pem)`);
  keyIdOf(t);
  return t;
}

/** "30d", "12h", "90m" or an ISO time. */
export function parseExpiry(v: string, now = new Date()): Date {
  const m = /^(\d+)([dhm])$/.exec(v.trim());
  if (m) return new Date(now.getTime() + Number(m[1]) * { d: 86_400_000, h: 3_600_000, m: 60_000 }[m[2] as 'd' | 'h' | 'm']);
  const t = Date.parse(v);
  if (!Number.isFinite(t)) throw new Error(`--expires: "${v}" is not a duration (30d, 12h) or an ISO time`);
  return new Date(t);
}

function adminToken(p: Parsed): string {
  const f = one(p, 'token-file');
  const t = f ? fs.readFileSync(f, 'utf8').trim() : process.env.TUG_ORG_ADMIN_TOKEN?.trim();
  if (!t) throw new Error('the admin token: give --token-file <dir>/admin-token (written by tug org serve) or set TUG_ORG_ADMIN_TOKEN');
  return t;
}

export const ORG_HELP = `tug org: org remote config (signed bundles of sandbox and approval settings, audited centrally)

admin:
  tug org keygen [--out DIR]                     an Ed25519 org signing key (org-signing-key.pem, 0600) and its public key
  tug org sign <settings.json> --org ID --bundle-version N --expires 30d|ISO --key FILE [--out FILE]
  tug org verify <bundle.json> --org ID --public-key FILE|BASE64 [--public-key …]
  tug org serve --dir DIR --org ID --public-key FILE [--bundle FILE] [--port N] [--host H]
                [--tls-cert FILE --tls-key FILE] [--enroll-only]
  tug org publish <bundle.json> --server URL [--token-file FILE]
  tug org audit --server URL [--token-file FILE] [--since ISO] [--json]
member:
  tug org status                                 pinned keys, the bundle in force, last fetch and refusal, audit queue
  tug org sync                                   fetch the bundle now and deliver queued reports`;

export async function orgCommand(argv: string[], ctx: { config: HarnessConfig; write: (t: string) => void; env?: NodeJS.ProcessEnv }): Promise<number> {
  const p = parse(argv);
  const sub = p._[0];
  const w = ctx.write;
  if (!sub || p.flags.has('help')) {
    w(ORG_HELP);
    return sub ? 0 : 2;
  }
  switch (sub) {
    case 'keygen': {
      const dir = path.resolve(one(p, 'out') ?? '.');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
      const priv = path.join(dir, 'org-signing-key.pem');
      const pub = path.join(dir, 'org-public.pem');
      try {
        fs.writeFileSync(priv, privateKey.export({ format: 'pem', type: 'pkcs8' }) as string, { flag: 'wx', mode: 0o600 });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`${priv} exists; refusing to overwrite a signing key (move it away first)`);
        throw e;
      }
      fs.writeFileSync(pub, publicKey.export({ format: 'pem', type: 'spki' }) as string, { mode: 0o644 });
      const b64 = publicKeyBase64(publicKey);
      w(`signing key (keep it offline, never share it): ${priv}\npublic key: ${pub}\nkey id:     ${keyIdOf(publicKey)}\n\nPin it in the managed policy of every member:\n${JSON.stringify({ org: { id: '<org>', url: 'https://<server>/bundle', auditUrl: 'https://<server>/audit', publicKeys: [b64] } }, null, 2)}`);
      return 0;
    }
    case 'sign': {
      const file = p._[1];
      if (!file) throw new Error('usage: tug org sign <settings.json> --org ID --bundle-version N --expires 30d --key FILE');
      const version = Number(need(p, 'bundle-version'));
      const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
      const key = crypto.createPrivateKey(fs.readFileSync(need(p, 'key'), 'utf8'));
      const b = signBundle(settings, key, { org: need(p, 'org'), version, expiresAt: parseExpiry(need(p, 'expires')) });
      const out = JSON.stringify(b, null, 2) + '\n';
      const dest = one(p, 'out');
      if (dest) {
        fs.writeFileSync(dest, out);
        w(`signed bundle v${b.version} for org "${b.org}" (key ${b.keyId}, expires ${b.expiresAt}): ${dest}`);
      } else w(out);
      return 0;
    }
    case 'verify': {
      const file = p._[1];
      if (!file) throw new Error('usage: tug org verify <bundle.json> --org ID --public-key FILE');
      const keys = (p.opts['public-key'] ?? []).map(readPublicKey);
      if (!keys.length) throw new Error('--public-key is required');
      try {
        const { bundle, hash } = verifyBundle(JSON.parse(fs.readFileSync(file, 'utf8')), keys, need(p, 'org'));
        w(`ok: bundle v${bundle.version} for org "${bundle.org}", key ${bundle.keyId}, hash ${hash}, ${isExpired(bundle) ? `EXPIRED ${bundle.expiresAt}` : `expires ${bundle.expiresAt}`}`);
        return isExpired(bundle) ? 1 : 0;
      } catch (e) {
        w(`refused (${e instanceof BundleRefusal ? e.event : 'refused'}): ${(e as Error).message}`);
        return 1;
      }
    }
    case 'serve': {
      const keys = (p.opts['public-key'] ?? []).map(readPublicKey);
      const cert = one(p, 'tls-cert');
      const key = one(p, 'tls-key');
      if (!!cert !== !!key) throw new Error('--tls-cert and --tls-key go together');
      const srv = await startOrgServer({
        dir: path.resolve(need(p, 'dir')),
        org: need(p, 'org'),
        publicKeys: keys,
        port: one(p, 'port') ? Number(one(p, 'port')) : 0,
        host: one(p, 'host'),
        tls: cert && key ? { cert: fs.readFileSync(cert, 'utf8'), key: fs.readFileSync(key, 'utf8') } : undefined,
        enrollOnly: p.flags.has('enroll-only'),
        log: (l) => w(l),
      });
      const initial = one(p, 'bundle');
      if (initial) {
        const r = srv.publish(JSON.parse(fs.readFileSync(initial, 'utf8')));
        if (r.status !== 200) {
          await srv.close();
          throw new Error(`--bundle ${initial}: ${String(r.body.error)}`);
        }
      }
      w(`listening ${srv.url}`);
      await new Promise<void>((resolve) => {
        const stop = () => void srv.close().then(resolve);
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
      return 0;
    }
    case 'publish': {
      const file = p._[1];
      if (!file) throw new Error('usage: tug org publish <bundle.json> --server URL [--token-file FILE]');
      const server = need(p, 'server').replace(/\/+$/, '');
      const r = await adminRequest(`${server}/publish`, { method: 'POST', token: adminToken(p), body: fs.readFileSync(file, 'utf8') });
      w(r.status === 200 ? `published v${r.json.published} (${String(r.json.hash).slice(0, 12)})${r.json.unchanged ? ' (unchanged)' : ''}` : `refused (HTTP ${r.status}): ${r.json.error}`);
      return r.status === 200 ? 0 : 1;
    }
    case 'audit': {
      const server = need(p, 'server').replace(/\/+$/, '');
      const since = one(p, 'since');
      const r = await adminRequest(`${server}/audit${since ? `?since=${encodeURIComponent(since)}` : ''}`, { token: adminToken(p) });
      if (r.status !== 200) {
        w(`HTTP ${r.status}: ${r.json.error}`);
        return 1;
      }
      if (p.flags.has('json')) w(JSON.stringify(r.json, null, 2));
      else
        for (const e of r.json as { receivedAt: string; kind: string; memberId?: string; report?: { event: string; bundleVersion: number | null; bundleHash: string | null; reason: string }; reason?: string; version?: number }[])
          w(
            e.kind === 'report' && e.report
              ? `${e.receivedAt}  ${e.memberId}  ${e.report.event}${e.report.bundleVersion !== null ? ` v${e.report.bundleVersion}` : ''}${e.report.bundleHash ? ` ${e.report.bundleHash.slice(0, 12)}` : ''}  ${e.report.reason}`
              : `${e.receivedAt}  ${e.kind}${e.memberId ? `  ${e.memberId}` : ''}${e.version !== undefined ? ` v${e.version}` : ''}  ${e.reason ?? ''}`,
          );
      return 0;
    }
    case 'status':
    case 'sync': {
      const env = ctx.env ?? process.env;
      const { policy } = loadManagedPolicy(env);
      const org = policy.org;
      const home = ctx.config.homeDir;
      if (!org) {
        w(orgStatusLines(undefined, home).join('\n'));
        return sub === 'sync' ? 1 : 0;
      }
      if (sub === 'sync') {
        const r = await syncOnce(org, home, policy);
        w(`${r?.outcome ?? 'fetch_failed'}: ${r?.reason ?? 'no result'}${r?.delivery ? ` (reports: ${r.delivery.sent} sent, ${r.delivery.pending} pending)` : ''}`);
        return r && (r.outcome === 'applied' || r.outcome === 'unchanged') ? 0 : 1;
      }
      const info: OrgInfo = ctx.config.managed?.org ?? statusInfo(org, home);
      w(orgStatusLines(info, home).join('\n'));
      return 0;
    }
    default:
      w(ORG_HELP);
      return 2;
  }
}

/** Status when the config could not be built (no bundle and requireBundle): read the state directly. */
function statusInfo(org: NonNullable<ReturnType<typeof loadManagedPolicy>['policy']['org']>, home: string): OrgInfo {
  const s = storedBundle(org, home);
  return {
    org: org.id,
    url: org.url,
    auditUrl: org.auditUrl,
    keyIds: org.publicKeys.map((k) => keyIdOf(k)),
    memberId: org.memberId,
    applied: s.bundle ? { version: s.bundle.version, hash: s.hash!, keyId: s.bundle.keyId, issuedAt: s.bundle.issuedAt, expiresAt: s.bundle.expiresAt, expired: isExpired(s.bundle), appliedAt: s.state?.appliedAt } : undefined,
    lastFetch: s.state?.lastFetch,
    lastRefusal: s.state?.lastRefusal,
    floorClamps: [],
    kept: [],
    changed: [],
    problems: s.problem ? [s.problem] : [],
  };
}

registerCliCommand({ name: 'org', description: 'org remote config: signed bundles, the reference server, member status', usage: 'keygen|sign|verify|serve|publish|audit|status|sync …', help: () => ORG_HELP, needsModel: false, run: (argv, ctx) => orgCommand(argv, ctx) });
