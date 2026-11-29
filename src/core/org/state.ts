/**
 * v1.8 F032/F033: the member's org state under `<homeDir>/org/` (directory 0700, files 0600, written by atomic rename):
 *
 *   state.json        the last good bundle, its hash, the highest accepted version, the last fetch and the last refusal
 *   <org>.hwm         "<version> <hash>": the highest version accepted (kept apart from state.json, so restoring an older
 *                     state.json is a detected rollback); also written to the managed `org.highWaterFile` when set (a
 *                     path MDM manages and the user cannot write)
 *   member-key.pem    this member's Ed25519 report-signing key (generated locally, never leaves the machine)
 *   audit-queue.json  signed member reports not yet delivered to the audit endpoint (bounded)
 *
 * The harness home is a credential path (sandbox denyRead, the permission engine's credential paths), so the agent
 * cannot read or rewrite these without the user's approval.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { OrgBundle } from './bundle.js';

export interface OrgFetchRecord {
  at: string;
  ok: boolean;
  /** what happened: applied | unchanged | refused | tamper | expired | fetch_failed */
  outcome: string;
  error?: string;
}

export interface OrgRefusalRecord {
  at: string;
  event: 'refused' | 'tamper' | 'expired' | 'fetch_failed';
  reason: string;
  version?: number;
  hash?: string;
}

export interface OrgState {
  v: 1;
  org: string;
  highestVersion: number;
  highestHash?: string;
  bundle?: OrgBundle;
  hash?: string;
  appliedAt?: string;
  lastFetch?: OrgFetchRecord;
  lastRefusal?: OrgRefusalRecord;
}

export function orgDir(homeDir: string): string {
  return path.join(homeDir, 'org');
}
export function statePath(homeDir: string): string {
  return path.join(orgDir(homeDir), 'state.json');
}
export function hwmPath(homeDir: string, org: string): string {
  return path.join(orgDir(homeDir), `${org.replace(/[^A-Za-z0-9._-]/g, '_')}.hwm`);
}

/** Write a file so a reader never sees half of it: a 0600 temp file in the same directory, fsync, rename. */
export function atomicWrite(file: string, data: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* Windows */
  }
}

/** The state, `undefined` when there is none, or `{ corrupt }` when the file exists but is not a state (reported as tamper). */
export function readState(homeDir: string): { state?: OrgState; corrupt?: string } {
  let raw: string;
  try {
    raw = fs.readFileSync(statePath(homeDir), 'utf8');
  } catch {
    return {};
  }
  try {
    const s = JSON.parse(raw) as OrgState;
    if (!s || typeof s !== 'object' || s.v !== 1 || typeof s.org !== 'string' || !Number.isSafeInteger(s.highestVersion)) return { corrupt: 'the org state file is not a valid state' };
    return { state: s };
  } catch {
    return { corrupt: 'the org state file is not valid JSON' };
  }
}

export function writeState(homeDir: string, s: OrgState): void {
  atomicWrite(statePath(homeDir), JSON.stringify(s, null, 2));
}

/** The highest version (and its hash) accepted for this org: the max of the local mark, the MDM mark and the state. */
export function readHighWater(homeDir: string, org: string, extra?: string): { version: number; hash?: string } {
  let best: { version: number; hash?: string } = { version: 0 };
  for (const f of [hwmPath(homeDir, org), extra].filter((x): x is string => !!x)) {
    try {
      const [v, h] = fs.readFileSync(f, 'utf8').trim().split(/\s+/);
      const n = Number(v);
      if (Number.isSafeInteger(n) && n > best.version) best = { version: n, hash: h && /^[0-9a-f]{64}$/.test(h) ? h : undefined };
    } catch {
      /* none yet */
    }
  }
  return best;
}

export function writeHighWater(homeDir: string, org: string, version: number, hash: string, extra?: string): void {
  const cur = readHighWater(homeDir, org, extra);
  if (cur.version > version) return;
  atomicWrite(hwmPath(homeDir, org), `${version} ${hash}\n`);
  if (extra)
    try {
      atomicWrite(extra, `${version} ${hash}\n`);
    } catch {
      /* an MDM path is normally read-only for the user; MDM keeps it current */
    }
}

/**
 * A small cross-process lock (O_EXCL lock file, stale after 10 s) around read-modify-write of the queue and the state.
 * Spins briefly; on timeout the work runs anyway (writes are atomic, so the worst case is a lost update, never a torn file).
 */
export function withFileLock<T>(file: string, fn: () => T): T {
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + 2000;
  let held = false;
  while (!held) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
      held = true;
    } catch {
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 10_000) fs.rmSync(lock, { force: true });
      } catch {
        /* gone */
      }
      if (Date.now() > deadline) break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try {
    return fn();
  } finally {
    if (held) fs.rmSync(lock, { force: true });
  }
}
