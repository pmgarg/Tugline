/**
 * v1.8 F032/F033 (N50): the signed org config bundle.
 *
 * A bundle carries the sandbox and approval settings an organisation pushes to every member:
 *
 *   { "format": "tugline-org-bundle/1", "org": "acme", "version": 7,
 *     "issuedAt": ISO, "expiresAt": ISO, "keyId": "<16 hex>", "settings": { … }, "signature": base64 }
 *
 * The signature is Ed25519 (node:crypto) over `BUNDLE_CONTEXT + canonicalJson({format, org, version, issuedAt,
 * expiresAt, keyId, settings})` (sorted keys, no whitespace; the same canonical form as the N22 remote policy). The
 * context prefix keeps a bundle signature from ever verifying as anything else (a member report, an N22 policy).
 *
 * The org public key(s) are pinned in the managed policy file only (`org.publicKeys`, more than one for rotation);
 * `keyId` (the first 16 hex of sha256 over the raw 32-byte key) names the pinned key that signed it. The bundle hash
 * (sha256 of the signed bytes) identifies its content: same version + same hash is the same bundle; same version with
 * another hash is tamper.
 *
 * `validateSettings` is strict: an unknown key, or a known key with the wrong type, refuses the whole bundle. There is
 * deliberately no key that adds an allow rule or turns a protection off (see merge.ts for what each key can do).
 */
import crypto from 'node:crypto';
import { canonicalJson, publicKeyFrom } from '../policy/remote.js';

export const BUNDLE_FORMAT = 'tugline-org-bundle/1';
const BUNDLE_CONTEXT = 'tugline org bundle v1\n';
/** A fetched bundle larger than this is refused (it is a few hundred bytes in practice). */
export const MAX_BUNDLE_BYTES = 256 * 1024;
/** Accepted clock skew for a bundle's issuedAt in the future. */
export const MAX_FUTURE_SKEW_MS = 5 * 60_000;

export const PERMISSION_MODES_ORDERED = ['plan', 'ask', 'acceptEdits', 'auto', 'yolo'] as const;
export type OrgPermissionMode = (typeof PERMISSION_MODES_ORDERED)[number];
export const ORG_RUNNERS = ['auto', 'landlock', 'bwrap', 'seatbelt', 'docker', 'podman'] as const;

/** The settings a bundle may carry. Every key only ever tightens (merge.ts); unknown keys are refused. */
export interface OrgSettings {
  /** The loosest permission mode a member may use (a ceiling): a member in a looser or sideways mode runs in "ask". */
  permissionMode?: OrgPermissionMode;
  /** true forbids auto and yolo (and the classifier approver); false is a no-op. */
  disableAutoMode?: boolean;
  /** true forbids yolo; false is a no-op. */
  disableYoloMode?: boolean;
  /** stricter of the member's and the bundle's (off < auto < always). */
  review?: 'off' | 'auto' | 'always';
  approver?: { enabled?: boolean };
  permissions?: {
    /** added to every member's deny rules (union) */
    deny?: string[];
    /** added to every member's ask rules (union) */
    ask?: string[];
    /** added to every member's protected paths (union) */
    protectedPaths?: string[];
    /** a ceiling: allow rules (from any layer) not in this list are dropped; never adds a rule */
    allowOnly?: string[];
  };
  sandbox?: {
    /** true: commands never run unsandboxed */
    required?: boolean;
    /** a minimum runner strength (none < auto < landlock < bwrap = seatbelt < docker = podman) */
    runner?: (typeof ORG_RUNNERS)[number];
    /** the stricter network (host < auto = proxy < none) */
    network?: 'none' | 'proxy' | 'auto' | 'host';
    /** a ceiling on the hosts commands may reach through the proxy (intersection) */
    allowDomains?: string[];
    /** a ceiling on the named host presets (intersection) */
    allowDomainsPreset?: string[];
    /** added to the credential paths hidden from reads (union) */
    denyRead?: string[];
    /** added to the workspace paths kept read-only (union) */
    readOnlyPaths?: string[];
    /** "read-only" keeps the workspace read-only; "workspace-write" is a no-op */
    filesystem?: 'read-only' | 'workspace-write';
  };
  shell?: {
    /** true: never run a model command unsandboxed (same as sandbox.required) */
    requireSandbox?: boolean;
    /** "allowlist" switches every member to argv-only allowlisted programs; "shell" is a no-op */
    mode?: 'allowlist' | 'shell';
    /** a ceiling on the allowlisted programs (intersection) */
    allowlist?: string[];
    /** "none": container commands get no network; "bridge" is a no-op */
    dockerNetwork?: 'none' | 'bridge';
  };
}

export interface OrgBundle {
  format: typeof BUNDLE_FORMAT;
  org: string;
  version: number;
  issuedAt: string;
  expiresAt: string;
  keyId: string;
  settings: OrgSettings;
  signature: string;
}

/** Why a bundle was refused, typed for the audit event. */
export class BundleRefusal extends Error {
  constructor(
    readonly event: 'refused' | 'tamper' | 'expired',
    message: string,
    readonly version?: number,
    readonly hash?: string,
  ) {
    super(message);
  }
}

function rawPublicKey(k: crypto.KeyObject): Buffer {
  const der = k.export({ format: 'der', type: 'spki' });
  return Buffer.from(der.subarray(der.length - 32));
}

/** The key id of an Ed25519 public key (PEM, base64 raw, or a KeyObject): first 16 hex of sha256 over the raw 32 bytes. */
export function keyIdOf(key: string | crypto.KeyObject): string {
  const k = typeof key === 'string' ? publicKeyFrom(key) : key.type === 'private' ? crypto.createPublicKey(key) : key;
  if (k.asymmetricKeyType !== 'ed25519') throw new Error('not an Ed25519 key');
  return crypto.createHash('sha256').update(rawPublicKey(k)).digest('hex').slice(0, 16);
}

/** base64 of the raw 32-byte public key (the form `org.publicKeys` takes). */
export function publicKeyBase64(key: crypto.KeyObject): string {
  return rawPublicKey(key.type === 'private' ? crypto.createPublicKey(key) : key).toString('base64');
}

/** The exact bytes a bundle signature covers. */
export function signedBytes(b: Omit<OrgBundle, 'signature'> | OrgBundle): Buffer {
  const { format, org, version, issuedAt, expiresAt, keyId, settings } = b;
  return Buffer.from(BUNDLE_CONTEXT + canonicalJson({ format, org, version, issuedAt, expiresAt, keyId, settings }));
}

/** The content hash of a bundle (sha256 hex of its signed bytes). */
export function bundleHash(b: Omit<OrgBundle, 'signature'> | OrgBundle): string {
  return crypto.createHash('sha256').update(signedBytes(b)).digest('hex');
}

/** Sign settings into a bundle (`tug org sign`, tests). The settings are validated first: a bundle that would be refused is never produced. */
export function signBundle(settings: unknown, privateKey: crypto.KeyObject | string, o: { org: string; version: number; expiresAt: Date; issuedAt?: Date }): OrgBundle {
  const key = typeof privateKey === 'string' ? crypto.createPrivateKey(privateKey) : privateKey;
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('the org signing key must be Ed25519 (tug org keygen)');
  const s = validateSettings(settings);
  if (!ORG_ID.test(o.org)) throw new Error(`org id must match ${ORG_ID}`);
  if (!Number.isSafeInteger(o.version) || o.version < 1) throw new Error('version must be a whole number ≥ 1');
  const issuedAt = o.issuedAt ?? new Date();
  if (!(o.expiresAt.getTime() > issuedAt.getTime())) throw new Error('expiresAt must be after issuedAt');
  const unsigned = { format: BUNDLE_FORMAT, org: o.org, version: o.version, issuedAt: issuedAt.toISOString(), expiresAt: o.expiresAt.toISOString(), keyId: keyIdOf(key), settings: s } as const;
  return { ...unsigned, signature: crypto.sign(null, signedBytes(unsigned), key).toString('base64') };
}

export const ORG_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/**
 * Verify a bundle against the pinned keys and the org id. Throws a BundleRefusal: `refused` (malformed, unsigned,
 * unpinned key, wrong org, invalid settings, issued in the future), `tamper` (a pinned key id but the signature does
 * not match the content). Expiry and version are judged by the caller (sync.ts / apply.ts), which knows the state.
 */
export function verifyBundle(doc: unknown, pinned: string[], org: string, now = new Date()): { bundle: OrgBundle; hash: string } {
  const d = doc as Partial<OrgBundle> | null;
  if (!d || typeof d !== 'object' || Array.isArray(d)) throw new BundleRefusal('refused', 'not a bundle (expected a JSON object)');
  const keys = Object.keys(d);
  const extra = keys.filter((k) => !['format', 'org', 'version', 'issuedAt', 'expiresAt', 'keyId', 'settings', 'signature'].includes(k));
  const version = typeof d.version === 'number' ? d.version : undefined;
  if (d.signature === undefined || d.signature === null || d.signature === '') throw new BundleRefusal('refused', 'the bundle is unsigned', version);
  if (typeof d.signature !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(d.signature)) throw new BundleRefusal('refused', 'the bundle signature is not base64', version);
  if (d.format !== BUNDLE_FORMAT) throw new BundleRefusal('refused', `unknown bundle format ${JSON.stringify(d.format)} (expected ${BUNDLE_FORMAT})`, version);
  if (extra.length) throw new BundleRefusal('refused', `unknown top-level field(s) ${extra.slice(0, 8).map((k) => JSON.stringify(k.slice(0, 64))).join(', ')}`, version);
  if (typeof d.org !== 'string' || typeof d.keyId !== 'string' || typeof d.issuedAt !== 'string' || typeof d.expiresAt !== 'string' || version === undefined) throw new BundleRefusal('refused', 'the bundle lacks org, version, issuedAt, expiresAt or keyId', version);
  if (!Number.isSafeInteger(version) || version < 1) throw new BundleRefusal('refused', 'the bundle version must be a whole number ≥ 1', version);
  if (!ISO.test(d.issuedAt) || !ISO.test(d.expiresAt) || !Number.isFinite(Date.parse(d.issuedAt)) || !Number.isFinite(Date.parse(d.expiresAt))) throw new BundleRefusal('refused', 'issuedAt / expiresAt must be ISO UTC times', version);
  const hash = bundleHash(d as OrgBundle);
  const byId = new Map<string, string>();
  for (const k of pinned) {
    try {
      byId.set(keyIdOf(k), k);
    } catch {
      /* an unusable pinned key is reported by validateOrgPolicy */
    }
  }
  const key = byId.get(d.keyId);
  if (!key) throw new BundleRefusal('refused', `the bundle is signed by key ${JSON.stringify(d.keyId.slice(0, 16))}, which is not pinned in the managed policy`, version, hash);
  let ok = false;
  try {
    ok = crypto.verify(null, signedBytes(d as OrgBundle), publicKeyFrom(key), Buffer.from(d.signature, 'base64'));
  } catch {
    ok = false;
  }
  if (!ok) throw new BundleRefusal('tamper', `the bundle signature does not match its content for pinned key ${d.keyId}: altered after signing, or forged`, version, hash);
  // signed, so these are what the org's key holder wrote
  if (d.org !== org) throw new BundleRefusal('refused', `the bundle is for org "${d.org}", this member belongs to "${org}"`, version, hash);
  if (Date.parse(d.issuedAt) > now.getTime() + MAX_FUTURE_SKEW_MS) throw new BundleRefusal('refused', `the bundle is issued in the future (${d.issuedAt})`, version, hash);
  if (!(Date.parse(d.expiresAt) > Date.parse(d.issuedAt))) throw new BundleRefusal('refused', 'the bundle expires before it is issued', version, hash);
  let settings: OrgSettings;
  try {
    settings = validateSettings(d.settings);
  } catch (e) {
    throw new BundleRefusal('refused', `invalid settings: ${(e as Error).message}`, version, hash);
  }
  return { bundle: { ...(d as OrgBundle), settings }, hash };
}

export function isExpired(b: Pick<OrgBundle, 'expiresAt'>, now = new Date()): boolean {
  return Date.parse(b.expiresAt) <= now.getTime();
}

// ------------------------------------------------------------ settings schema

const MAX_LIST = 500;
const MAX_STR = 500;

type Check = (v: unknown, at: string) => void;
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const oneOf =
  (vals: readonly unknown[]): Check =>
  (v, at) => {
    if (!vals.includes(v)) throw new Error(`${at} must be one of ${vals.map((x) => JSON.stringify(x)).join(', ')}`);
  };
const bool: Check = (v, at) => {
  if (typeof v !== 'boolean') throw new Error(`${at} must be true or false`);
};
const strList: Check = (v, at) => {
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x.trim() || x.length > MAX_STR)) throw new Error(`${at} must be a list of non-empty strings (each at most ${MAX_STR} characters)`);
  if (v.length > MAX_LIST) throw new Error(`${at} has more than ${MAX_LIST} entries`);
};
const section =
  (shape: Record<string, Check>): Check =>
  (v, at) => {
    if (!isObj(v)) throw new Error(`${at} must be an object`);
    for (const [k, x] of Object.entries(v)) {
      // own keys only: "constructor" / "__proto__" are unknown settings, not Object.prototype members
      const c = Object.hasOwn(shape, k) ? shape[k] : undefined;
      const hint = Object.hasOwn(LOOSENING_HINT, `${at}.${k}`) ? LOOSENING_HINT[`${at}.${k}`] : undefined;
      if (!c) throw new Error(`unknown setting ${at}.${k.slice(0, 64)}${hint ? ` (${hint})` : ''}`);
      c(x, `${at}.${k}`);
    }
  };

/** Keys people may expect, and why a bundle refuses them. */
const LOOSENING_HINT: Record<string, string> = {
  'settings.permissions.allow': 'a bundle never adds allow rules; permissions.allowOnly limits the allow rules members may keep',
  'settings.permissions.additionalDirectories': 'a bundle cannot open directories outside the workspace',
  'settings.sandbox.allowWrite': 'a bundle cannot add writable directories',
  'settings.sandbox.allowRead': 'a bundle cannot make credential stores readable',
  'settings.sandbox.unixSockets': 'host daemon sockets stay closed',
  'settings.org': 'the org endpoint and pinned keys are managed-file settings; a bundle cannot change them',
  'settings.remote': 'a bundle cannot change where policy comes from',
};

const SETTINGS_SHAPE: Record<string, Check> = {
  permissionMode: oneOf(PERMISSION_MODES_ORDERED),
  disableAutoMode: bool,
  disableYoloMode: bool,
  review: oneOf(['off', 'auto', 'always']),
  approver: section({ enabled: bool }),
  permissions: section({ deny: strList, ask: strList, protectedPaths: strList, allowOnly: strList }),
  sandbox: section({
    required: bool,
    runner: oneOf(ORG_RUNNERS),
    network: oneOf(['none', 'proxy', 'auto', 'host']),
    allowDomains: strList,
    allowDomainsPreset: strList,
    denyRead: strList,
    readOnlyPaths: strList,
    filesystem: oneOf(['read-only', 'workspace-write']),
  }),
  shell: section({ requireSandbox: bool, mode: oneOf(['allowlist', 'shell']), allowlist: strList, dockerNetwork: oneOf(['none', 'bridge']) }),
};

/** Throws on anything but a well-formed settings object. Returns a deep copy. */
export function validateSettings(s: unknown): OrgSettings {
  section(SETTINGS_SHAPE)(s, 'settings');
  return JSON.parse(JSON.stringify(s)) as OrgSettings;
}
