/**
 * R16: per-client tokens for `tug serve`.
 *
 * v1.0 had one shared token, so any authenticated client could address any
 * session by id. Now every connection authenticates as a *principal*:
 *   - the server token (printed at start, or TUG_SERVER_TOKEN) is the `owner`:
 *     the person who started the server. It may address every session and
 *     manage client tokens (`tokens/issue`, `tokens/list`, `tokens/revoke`);
 *   - a client token (issued by the owner, `tug serve tokens add <label>`) is
 *     the principal `client:<id>`: it sees and addresses only the sessions it
 *     created or loaded, through any number of connections (reconnects keep
 *     access). Other sessions answer "unknown session", so ids are not even
 *     confirmed.
 *
 * Client tokens are stored hashed (sha256) in `<home>/server-tokens.json`
 * (mode 0600) and compared in constant time. Revoking one makes the next auth
 * fail; open connections of that client are closed by the server.
 *
 * Honest boundary: this separates clients of one single-user server. It is not
 * multi-user authorisation (no SSO/RBAC); model access and shared budgets that
 * must hold belong behind the company's model gateway.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const OWNER = 'owner';

export interface ClientTokenRecord {
  id: string;
  label: string;
  /** sha256 of the token, hex */
  hash: string;
  createdAt: string;
}

const sha = (t: string) => crypto.createHash('sha256').update(t).digest();

export class TokenStore {
  constructor(readonly file: string) {}

  static forHome(homeDir: string): TokenStore {
    return new TokenStore(path.join(homeDir, 'server-tokens.json'));
  }

  /**
   * The stored tokens. A missing file is an empty store. A file that exists but cannot be parsed is NOT an empty
   * store (the next issue would overwrite it and drop every client): a copy is kept as `<file>.corrupt` and this
   * throws until the file is fixed or removed.
   */
  list(): ClientTokenRecord[] {
    let raw: string;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw new Error(`client token file ${this.file} cannot be read: ${(e as Error).message}`);
    }
    try {
      const r = JSON.parse(raw);
      if (Array.isArray(r?.tokens)) return r.tokens;
    } catch {
      /* fall through to the corrupt path */
    }
    const keep = `${this.file}.corrupt`;
    try {
      if (!fs.existsSync(keep)) fs.writeFileSync(keep, raw, { mode: 0o600 });
    } catch {
      /* the copy is best effort */
    }
    throw new Error(`client token file ${this.file} is corrupt (a copy is kept as ${keep}): fix or remove it; no token will be issued until then`);
  }

  private save(tokens: ClientTokenRecord[]): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ tokens }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  /** A new client token: returned once, stored only as a hash. */
  issue(label: string): { id: string; token: string; label: string } {
    const existing = this.list(); // throws on a corrupt file: never overwrite it
    const id = crypto.randomBytes(4).toString('hex');
    const token = `ohc_${crypto.randomBytes(32).toString('base64url')}`;
    this.save([...existing, { id, label: label || id, hash: sha(token).toString('hex'), createdAt: new Date().toISOString() }]);
    return { id, token, label: label || id };
  }

  /** Remove the tokens whose id or label is `idOrLabel`; returns the ids removed (a label may match several). */
  revokeIds(idOrLabel: string): string[] {
    const all = this.list();
    const gone = all.filter((t) => t.id === idOrLabel || t.label === idOrLabel);
    if (!gone.length) return [];
    this.save(all.filter((t) => !gone.includes(t)));
    return gone.map((t) => t.id);
  }

  revoke(idOrLabel: string): boolean {
    return this.revokeIds(idOrLabel).length > 0;
  }

  /** The client id for a token, or undefined. Constant time per stored token. */
  verify(token: unknown): string | undefined {
    if (typeof token !== 'string' || !token) return undefined;
    const h = sha(token);
    let found: string | undefined;
    let all: ClientTokenRecord[];
    try {
      all = this.list();
    } catch {
      return undefined; // a corrupt store authenticates nobody
    }
    for (const t of all) {
      const stored = Buffer.from(t.hash, 'hex');
      if (stored.length === h.length && crypto.timingSafeEqual(stored, h)) found = t.id;
    }
    return found;
  }
}

/** The principal of a client token id. */
export const clientPrincipal = (id: string) => `client:${id}`;
