/**
 * v1.8 F032: the reference org server (`tug org serve`): publishes the signed bundle to members and receives, verifies
 * and logs their signed reports. A reference for what an org runs behind its own TLS front end, kept small on purpose.
 *
 *   GET  /bundle    the published bundle (members fetch this; no auth of its own: put it behind your SSO/mTLS proxy,
 *                   whose headers members send as managed `org.headers`)
 *   POST /publish   admin (Bearer token): publish a bundle. It must verify against the server's pinned keys and org,
 *                   not be expired, and have a higher version than the one published (same version + same hash: a no-op)
 *   POST /audit     a member report. Verified with the member's registered key; a member's first report registers its
 *                   key (trust on first use) unless --enroll-only, where only members listed in members.json are taken.
 *                   A report with a bad signature, another key, or unknown fields is rejected (401/400) and the rejection
 *                   is itself logged. A repeated nonce (a retry) is acknowledged once and logged once.
 *   GET  /audit     admin: the audit log (verified reports, rejections, publishes), newest last; ?since=ISO
 *   GET  /members   admin: the registered members and their key ids
 *
 * State lives in --dir: bundle.json, bundles/<version>.json, members.json, audit.jsonl, admin-token (0600, generated on
 * first start; its path is printed, never the token). Plain HTTP only binds to loopback (members require HTTPS: give
 * --tls-cert/--tls-key, or put it behind a TLS proxy).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { BundleRefusal, isExpired, verifyBundle, keyIdOf, type OrgBundle } from './bundle.js';
import { verifyReport, type MemberReport } from './audit.js';
import { atomicWrite } from './state.js';

export interface OrgServerOptions {
  dir: string;
  org: string;
  /** pinned org public keys (the same ones the members pin) */
  publicKeys: string[];
  port?: number;
  host?: string;
  tls?: { cert: string; key: string };
  enrollOnly?: boolean;
  log?: (line: string) => void;
  now?: () => Date;
}

export interface OrgServer {
  url: string;
  adminTokenFile: string;
  /** publish a bundle as POST /publish does (the same checks) */
  publish(doc: unknown): { status: number; body: Record<string, unknown> };
  close(): Promise<void>;
}

export interface AuditEntry {
  receivedAt: string;
  kind: 'report' | 'rejected' | 'published' | 'publish_refused';
  memberId?: string;
  report?: MemberReport;
  reason?: string;
  version?: number;
  hash?: string;
}

const MAX_BODY = 64 * 1024;
const isLoopbackHost = (h: string) => h === '127.0.0.1' || h === '::1' || h === 'localhost';

export async function startOrgServer(o: OrgServerOptions): Promise<OrgServer> {
  const host = o.host ?? '127.0.0.1';
  if (!o.tls && !isLoopbackHost(host)) throw new Error('tug org serve: plain HTTP binds only to loopback; give --tls-cert and --tls-key to listen on other addresses');
  if (!o.publicKeys.length) throw new Error('tug org serve: at least one org public key is required (--public-key)');
  const keyIds = o.publicKeys.map((k) => keyIdOf(k));
  fs.mkdirSync(path.join(o.dir, 'bundles'), { recursive: true, mode: 0o700 });
  const tokenFile = path.join(o.dir, 'admin-token');
  if (!fs.existsSync(tokenFile)) fs.writeFileSync(tokenFile, crypto.randomBytes(32).toString('hex') + '\n', { flag: 'wx', mode: 0o600 });
  const adminToken = fs.readFileSync(tokenFile, 'utf8').trim();
  const now = o.now ?? (() => new Date());
  const log = o.log ?? (() => undefined);
  const auditFile = path.join(o.dir, 'audit.jsonl');
  const membersFile = path.join(o.dir, 'members.json');
  const bundleFile = path.join(o.dir, 'bundle.json');
  const readMembers = (): Record<string, { key: string; keyId?: string; firstSeen?: string; lastSeq?: number }> => {
    try {
      return JSON.parse(fs.readFileSync(membersFile, 'utf8'));
    } catch {
      return {};
    }
  };
  const seen = new Set<string>();
  try {
    for (const l of fs.readFileSync(auditFile, 'utf8').split('\n')) {
      if (!l.trim()) continue;
      const e = JSON.parse(l) as AuditEntry;
      if (e.kind === 'report' && e.report) seen.add(`${e.report.memberId}\0${e.report.nonce}`);
    }
  } catch {
    /* no log yet */
  }
  const append = (e: AuditEntry) => fs.appendFileSync(auditFile, JSON.stringify(e) + '\n', { mode: 0o600 });
  const current = (): { bundle: OrgBundle; hash: string } | undefined => {
    try {
      return verifyBundle(JSON.parse(fs.readFileSync(bundleFile, 'utf8')), o.publicKeys, o.org, now());
    } catch {
      return undefined;
    }
  };
  const isAdmin = (req: http.IncomingMessage) => {
    const h = String(req.headers.authorization ?? '');
    const m = /^Bearer (.+)$/.exec(h);
    if (!m) return false;
    const a = Buffer.from(m[1]!.trim());
    const b = Buffer.from(adminToken);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };
  const send = (res: http.ServerResponse, status: number, body: unknown) => {
    const t = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(t), 'cache-control': 'no-store' });
    res.end(t);
  };
  const readBody = (req: http.IncomingMessage) =>
    new Promise<string>((resolve, reject) => {
      let n = 0;
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => {
        n += c.length;
        if (n > MAX_BODY) {
          reject(new Error('body too large'));
          req.destroy();
        } else chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });

  /** Publish a bundle (also used for --bundle at start). */
  const publish = (doc: unknown): { status: number; body: Record<string, unknown> } => {
    let v: { bundle: OrgBundle; hash: string };
    try {
      v = verifyBundle(doc, o.publicKeys, o.org, now());
    } catch (e) {
      const r = e as BundleRefusal;
      append({ receivedAt: now().toISOString(), kind: 'publish_refused', reason: r.message, version: r.version });
      return { status: 400, body: { error: r.message } };
    }
    if (isExpired(v.bundle, now())) return { status: 400, body: { error: `bundle v${v.bundle.version} is already expired` } };
    const cur = current();
    if (cur && cur.hash === v.hash) return { status: 200, body: { published: v.bundle.version, hash: v.hash, unchanged: true } };
    if (cur && v.bundle.version <= cur.bundle.version) {
      append({ receivedAt: now().toISOString(), kind: 'publish_refused', reason: `version ${v.bundle.version} is not above the published ${cur.bundle.version}`, version: v.bundle.version, hash: v.hash });
      return { status: 409, body: { error: `version ${v.bundle.version} is not above the published v${cur.bundle.version} (members refuse older and same-version bundles)` } };
    }
    const text = JSON.stringify(v.bundle, null, 2);
    atomicWrite(path.join(o.dir, 'bundles', `${v.bundle.version}.json`), text);
    atomicWrite(bundleFile, text);
    append({ receivedAt: now().toISOString(), kind: 'published', version: v.bundle.version, hash: v.hash });
    log(`published bundle v${v.bundle.version} (${v.hash.slice(0, 12)})`);
    return { status: 200, body: { published: v.bundle.version, hash: v.hash } };
  };

  const onAudit = (text: string): { status: number; body: Record<string, unknown> } => {
    let doc: unknown;
    try {
      doc = JSON.parse(text);
    } catch {
      append({ receivedAt: now().toISOString(), kind: 'rejected', reason: 'not JSON' });
      return { status: 400, body: { error: 'not JSON' } };
    }
    const memberId = typeof (doc as MemberReport)?.memberId === 'string' ? (doc as MemberReport).memberId.slice(0, 200) : undefined;
    if (memberId !== undefined && (!/^[^\u0000-\u001f\u007f]{1,200}$/.test(memberId) || ['__proto__', 'constructor', 'prototype'].includes(memberId))) {
      append({ receivedAt: now().toISOString(), kind: 'rejected', reason: 'invalid member id' });
      return { status: 400, body: { error: 'invalid member id' } };
    }
    const members = readMembers();
    const registered = memberId && Object.hasOwn(members, memberId) ? members[memberId]!.key : undefined;
    if (memberId && !registered && o.enrollOnly) {
      append({ receivedAt: now().toISOString(), kind: 'rejected', memberId, reason: 'member not enrolled' });
      return { status: 403, body: { error: 'member not enrolled' } };
    }
    const v = verifyReport(doc, registered);
    if (!v.ok) {
      append({ receivedAt: now().toISOString(), kind: 'rejected', memberId, reason: v.reason });
      log(`rejected a report${memberId ? ` from ${memberId}` : ''}: ${v.reason}`);
      return { status: 401, body: { error: v.reason } };
    }
    if (v.report.org !== o.org) {
      append({ receivedAt: now().toISOString(), kind: 'rejected', memberId, reason: `report for org ${v.report.org}` });
      return { status: 400, body: { error: 'wrong org' } };
    }
    const k = `${v.report.memberId}\0${v.report.nonce}`;
    if (seen.has(k)) return { status: 200, body: { ok: true, duplicate: true } };
    seen.add(k);
    if (!registered) {
      members[v.report.memberId] = { key: v.report.memberKey, keyId: keyIdOf(v.report.memberKey), firstSeen: now().toISOString(), lastSeq: v.report.seq };
    } else members[v.report.memberId] = { ...members[v.report.memberId]!, lastSeq: Math.max(members[v.report.memberId]!.lastSeq ?? 0, v.report.seq) };
    atomicWrite(membersFile, JSON.stringify(members, null, 2));
    append({ receivedAt: now().toISOString(), kind: 'report', memberId: v.report.memberId, report: v.report });
    log(`${v.report.memberId}: ${v.report.event}${v.report.bundleVersion !== null ? ` v${v.report.bundleVersion}` : ''} ${v.report.reason}`);
    return { status: 200, body: { ok: true } };
  };

  const handler = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    try {
      const u = new URL(req.url ?? '/', 'http://x');
      if (req.method === 'GET' && u.pathname === '/bundle') {
        const cur = current();
        return cur ? send(res, 200, cur.bundle) : send(res, 404, { error: 'no bundle published' });
      }
      if (req.method === 'POST' && u.pathname === '/audit') {
        const r = onAudit(await readBody(req));
        return send(res, r.status, r.body);
      }
      if (u.pathname === '/publish' || u.pathname === '/audit' || u.pathname === '/members') {
        if (!isAdmin(req)) return send(res, 401, { error: 'admin token required' });
        if (req.method === 'POST' && u.pathname === '/publish') {
          let doc: unknown;
          try {
            doc = JSON.parse(await readBody(req));
          } catch {
            return send(res, 400, { error: 'not JSON' });
          }
          const r = publish(doc);
          return send(res, r.status, r.body);
        }
        if (req.method === 'GET' && u.pathname === '/audit') {
          const since = u.searchParams.get('since');
          const t = since ? Date.parse(since) : NaN;
          let lines: AuditEntry[] = [];
          try {
            lines = fs.readFileSync(auditFile, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as AuditEntry);
          } catch {
            /* empty */
          }
          return send(res, 200, Number.isFinite(t) ? lines.filter((e) => Date.parse(e.receivedAt) >= t) : lines);
        }
        if (req.method === 'GET' && u.pathname === '/members') return send(res, 200, Object.fromEntries(Object.entries(readMembers()).map(([k, v]) => [k, { keyId: v.keyId ?? keyIdOf(v.key), firstSeen: v.firstSeen, lastSeq: v.lastSeq }])));
      }
      send(res, 404, { error: 'not found' });
    } catch (e) {
      send(res, 400, { error: (e as Error).message });
    }
  };
  const server = o.tls ? https.createServer({ cert: o.tls.cert, key: o.tls.key }, (q, s) => void handler(q, s)) : http.createServer((q, s) => void handler(q, s));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(o.port ?? 0, host, () => resolve());
  });
  const addr = server.address() as { port: number };
  const url = `${o.tls ? 'https' : 'http'}://${host.includes(':') ? `[${host}]` : host}:${addr.port}`;
  log(`org "${o.org}" server on ${url} (pinned keys ${keyIds.join(', ')}); admin token in ${tokenFile}`);
  return {
    url,
    adminTokenFile: tokenFile,
    publish,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

/** Admin requests to a reference server (`tug org publish`, `tug org audit`): https, or http to loopback only; no redirects. */
export async function adminRequest(url: string, o: { method?: 'GET' | 'POST'; token: string; body?: string; timeoutMs?: number }): Promise<{ status: number; json: any }> {
  const u = new URL(url);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopbackHost(u.hostname.replace(/^\[|\]$/g, '')))) throw new Error(`${url}: use https:// (plain http only to this machine)`);
  const r = await fetch(u, { method: o.method ?? 'GET', headers: { authorization: `Bearer ${o.token}`, ...(o.body ? { 'content-type': 'application/json' } : {}) }, body: o.body, redirect: 'error', signal: AbortSignal.timeout(o.timeoutMs ?? 15_000) });
  const text = await r.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = { error: text.slice(0, 200) };
  }
  return { status: r.status, json };
}
