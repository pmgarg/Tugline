/**
 * v1.8 F032: the `org` section of the MANAGED policy file (root-owned / MDM-placed; see policy/managed.ts). It is the
 * only place the org endpoint and the pinned keys come from: user and project config, environment variables, CLI flags,
 * an N22 remote policy and the bundle itself can neither set nor change them.
 *
 *   "org": {
 *     "id": "acme",
 *     "url": "https://tugline.acme.example/org/bundle",        // the bundle (GET)
 *     "auditUrl": "https://tugline.acme.example/org/audit",    // member reports (POST)
 *     "publicKeys": ["<base64 raw Ed25519 key or SPKI PEM>"],   // pinned; several = key rotation
 *     "refreshSeconds": 3600,                                  // periodic fetch (default 3600, at least 60)
 *     "requireBundle": true,                                   // no good bundle → refuse to start (default true)
 *     "memberId": "…",                                         // default user@host
 *     "headers": { "Authorization": "Bearer …" },              // sent to the org endpoints; never logged or shown
 *     "timeoutMs": 10000,
 *     "highWaterFile": "/var/lib/tugline/org.hwm"              // optional MDM-managed rollback mark
 *   }
 */
import path from 'node:path';
import { keyIdOf, ORG_ID } from './bundle.js';
import { checkOrgUrl } from './transport.js';

export interface OrgPolicy {
  id: string;
  url: string;
  auditUrl?: string;
  publicKeys: string[];
  refreshSeconds?: number;
  requireBundle?: boolean;
  memberId?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  highWaterFile?: string;
}

const KEYS = new Set(['id', 'url', 'auditUrl', 'publicKeys', 'refreshSeconds', 'requireBundle', 'memberId', 'headers', 'timeoutMs', 'highWaterFile']);

/** Throws unless `o` is a usable org section (`file` names the managed file in the message). */
export function validateOrgPolicy(o: unknown, file: string): OrgPolicy {
  const bad = (m: string): never => {
    throw new Error(`managed policy ${file}: org.${m}`);
  };
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error(`managed policy ${file}: org must be an object`);
  const x = o as Record<string, unknown>;
  const unknown = Object.keys(x).filter((k) => !KEYS.has(k));
  if (unknown.length) bad(`${unknown.join(', ')}: unknown field(s)`);
  if (typeof x.id !== 'string' || !ORG_ID.test(x.id)) bad('id must be a short name (letters, digits, . _ -)');
  for (const k of ['url', 'auditUrl'] as const) {
    if (x[k] === undefined && k === 'auditUrl') continue;
    if (typeof x[k] !== 'string') bad(`${k} must be an https:// URL`);
    try {
      checkOrgUrl(x[k] as string, `org.${k}`);
    } catch (e) {
      bad(`${k}: ${(e as Error).message}`);
    }
  }
  if (!Array.isArray(x.publicKeys) || !x.publicKeys.length || x.publicKeys.some((k) => typeof k !== 'string')) bad('publicKeys must list at least one pinned Ed25519 public key');
  for (const k of x.publicKeys as string[]) {
    try {
      keyIdOf(k);
    } catch (e) {
      bad(`publicKeys: ${JSON.stringify(k.slice(0, 16))}… is not an Ed25519 public key (${(e as Error).message})`);
    }
  }
  if (x.refreshSeconds !== undefined && !(typeof x.refreshSeconds === 'number' && Number.isFinite(x.refreshSeconds) && x.refreshSeconds >= 60)) bad('refreshSeconds must be a number ≥ 60');
  if (x.timeoutMs !== undefined && !(typeof x.timeoutMs === 'number' && x.timeoutMs >= 100 && x.timeoutMs <= 120_000)) bad('timeoutMs must be between 100 and 120000');
  if (x.requireBundle !== undefined && typeof x.requireBundle !== 'boolean') bad('requireBundle must be true or false');
  if (x.memberId !== undefined && (typeof x.memberId !== 'string' || !x.memberId.trim() || x.memberId.length > 200)) bad('memberId must be a non-empty string');
  if (x.headers !== undefined && (!x.headers || typeof x.headers !== 'object' || Array.isArray(x.headers) || Object.values(x.headers).some((v) => typeof v !== 'string'))) bad('headers must map names to strings');
  if (x.highWaterFile !== undefined && (typeof x.highWaterFile !== 'string' || !path.isAbsolute(x.highWaterFile))) bad('highWaterFile must be an absolute path');
  return x as unknown as OrgPolicy;
}

export function refreshMs(o: OrgPolicy): number {
  return Math.max(60, o.refreshSeconds ?? 3600) * 1000;
}
