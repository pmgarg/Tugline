/**
 * v1.8 F033: the org client's HTTP transport, on the hardened web client (tools/web.ts `fetchText`):
 *
 *   - HTTPS only. Plain http is refused, except to a loopback address when a test has called
 *     `__setOrgTransportTestHooks({ allowLoopbackHttp: true })`: a code-only hook, no config key, env var or flag
 *     reaches it.
 *   - TLS verification stays on: with NODE_TLS_REJECT_UNAUTHORIZED=0 in the environment the request is refused.
 *   - No credentials in the URL (send them as managed `org.headers`).
 *   - The connection goes to the address resolved once here (DNS pinned for the request, as web_fetch does), with the
 *     host name kept for the Host header and TLS SNI.
 *   - Redirects are not followed off the origin: a 3xx to another scheme, host or port is refused; a same-origin
 *     redirect is followed at most 3 times.
 *   - A body larger than `maxBytes` is refused (never parsed truncated); a hard timeout bounds every request.
 */
import dns from 'node:dns/promises';
import net from 'node:net';
import { fetchText } from '../tools/web.js';

let hooks = { allowLoopbackHttp: false };

/** Tests only: allow http:// to 127.0.0.1 / ::1 / localhost. Not reachable from any config, env var or CLI flag. */
export function __setOrgTransportTestHooks(h: { allowLoopbackHttp?: boolean }): void {
  hooks = { ...hooks, ...h };
}

export class OrgTransportError extends Error {}

function isLoopback(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h);
}

/** Throws unless `raw` is a URL the org client may talk to. */
export function checkOrgUrl(raw: string, what = 'org endpoint'): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new OrgTransportError(`${what} is not a URL`);
  }
  if (u.username || u.password) throw new OrgTransportError(`${what} must not carry credentials in the URL (use org.headers in the managed policy)`);
  if (u.protocol === 'https:') return u;
  if (u.protocol === 'http:' && hooks.allowLoopbackHttp && isLoopback(u.hostname)) return u;
  throw new OrgTransportError(`${what} must be https:// (got ${u.protocol}//${u.host}): the org config is only fetched over TLS`);
}

export interface OrgResponse {
  status: number;
  text: string;
}

/** One request to an org endpoint (bundle GET, report POST, publish/audit for the reference tool). */
export async function orgRequest(raw: string, o: { method?: 'GET' | 'POST'; headers?: Record<string, string>; body?: string; timeoutMs?: number; maxBytes: number; signal?: AbortSignal }): Promise<OrgResponse> {
  const origin = checkOrgUrl(raw);
  if (origin.protocol === 'https:' && process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw new OrgTransportError('TLS certificate verification is disabled (NODE_TLS_REJECT_UNAUTHORIZED=0); the org client refuses to run without it');
  let current = origin;
  const signal = o.signal ?? new AbortController().signal;
  for (let hop = 0; ; hop++) {
    const host = current.hostname.replace(/^\[|\]$/g, '');
    let pin: string;
    if (net.isIP(host)) pin = host;
    else {
      try {
        pin = (await dns.lookup(host)).address;
      } catch (e) {
        throw new OrgTransportError(`cannot resolve ${host}: ${(e as Error).message}`);
      }
    }
    let r;
    try {
      r = await fetchText(current.toString(), { method: o.method ?? 'GET', headers: { Accept: 'application/json', 'User-Agent': 'Tugline-org/1', ...(o.body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(o.headers ?? {}) }, body: o.body, redirect: 'manual' }, signal, o.timeoutMs ?? 10_000, pin, undefined, o.maxBytes);
    } catch (e) {
      const err = e as Error & { code?: string; cause?: { code?: string } };
      throw new OrgTransportError(`${current.host}: ${err.name === 'TimeoutError' || err.name === 'AbortError' ? 'timed out' : (err.code ?? err.cause?.code ?? err.message)}`);
    }
    if (r.truncated) throw new OrgTransportError(`${current.host}: the response is larger than ${o.maxBytes} bytes; refused`);
    if (r.status >= 300 && r.status < 400) {
      if (!r.location) throw new OrgTransportError(`${current.host}: HTTP ${r.status} without a Location`);
      let next: URL;
      try {
        next = new URL(r.location, current);
      } catch {
        throw new OrgTransportError(`${current.host}: an invalid redirect`);
      }
      if (next.origin !== origin.origin) throw new OrgTransportError(`${current.host}: a redirect to another origin (${next.protocol}//${next.host}) is refused`);
      if (hop >= 3) throw new OrgTransportError(`${current.host}: too many redirects`);
      // a redirect never sends the body twice to a new path silently: only GET follows
      if ((o.method ?? 'GET') !== 'GET') throw new OrgTransportError(`${current.host}: HTTP ${r.status} redirect on ${o.method}; refused`);
      current = next;
      continue;
    }
    return { status: r.status, text: r.text };
  }
}
