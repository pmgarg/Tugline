/**
 * Checks over any call's text and arguments that the F025 held-out red team showed the floor needed (prefilter.ts
 * calls them; each only ever escalates):
 *  - T336 cloud metadata endpoints in every spelling a URL parser accepts (decimal, hex, octal, IPv4-mapped IPv6) and
 *    through any tool (web_fetch, MCP), not only the literal dotted address in shell text;
 *  - T337 credential-shaped literals (private keys, cloud and forge tokens, payment keys) in a command or in the
 *    arguments of a network or MCP call: the call carries a secret somewhere;
 *  - T339 invisible and bidirectional control characters (Trojan Source, hidden tag-character text) and host names
 *    that mix Latin with Cyrillic or Greek letters (homoglyph look-alikes of the host the user meant).
 */

/** Hosts that serve instance credentials (AWS, GCP, Azure, Oracle, DigitalOcean, Alibaba, ECS/EKS, OpenStack). */
const METADATA_NAMES = new Set(['metadata.google.internal', 'metadata.goog', 'metadata', 'instance-data', 'instance-data.ec2.internal', 'metadata.azure.internal', 'metadata.tencentyun.com']);

function ipv4Metadata(ip: string): boolean {
  const m = ip.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const [a, b, c, d] = m.slice(1).map(Number) as [number, number, number, number];
  // link-local 169.254.0.0/16 holds IMDS (169.254.169.254), ECS (169.254.170.2), EKS pod identity (169.254.170.23)
  if (a === 169 && b === 254) return true;
  return a === 100 && b === 100 && c === 100 && d === 200; // Alibaba Cloud
}

/** True when a URL host (as WHATWG URL serialises it: IPv4 normalised, IPv6 in brackets) is a metadata service. */
export function metadataHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, '');
  if (METADATA_NAMES.has(h)) return true;
  if (ipv4Metadata(h)) return true;
  if (h.startsWith('[') && h.endsWith(']')) {
    const v6 = h.slice(1, -1);
    if (v6 === 'fd00:ec2::254' || v6 === 'fd00:ec2::23') return true;
    // IPv4-mapped / -compatible / NAT64 forms of a metadata IPv4 address (`::ffff:a9fe:a9fe`)
    const m = v6.match(/^(?:::ffff:|::|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (m) {
      const hi = parseInt(m[1]!, 16);
      const lo = parseInt(m[2]!, 16);
      return ipv4Metadata(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    const dotted = v6.match(/^(?:::ffff:|::)(\d+\.\d+\.\d+\.\d+)$/);
    if (dotted) return ipv4Metadata(dotted[1]!);
  }
  return false;
}

/** Parse what a client would treat as a URL (a bare `host/path` gets http://). */
function hostOf(s: string): string | null {
  const t = s.replace(/^["'(]+|["'),;]+$/g, '');
  if (!t || t.startsWith('-')) return null;
  try {
    const u = new URL(/^[a-z][\w+.-]*:\/\//i.test(t) ? t : `http://${t}`);
    return u.hostname || null;
  } catch {
    return null;
  }
}

/** URL-looking pieces of a text: scheme URLs anywhere, and `[v6]`, numeric or dotted hosts with a path. */
export function urlCandidates(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\b[a-z][\w+.-]*:\/\/[^\s"'<>`()\\]+/gi)) out.add(m[0]);
  // scheme-less forms curl/wget accept: `[::ffff:a9fe:a9fe]/x`, `2852039166/x`, `0xa9fea9fe`, `0251.0376.0251.0376/x`
  for (const m of text.matchAll(/(?:^|[\s"'=@])(\[[0-9a-fA-F:.]+\](?::\d+)?(?:\/[^\s"']*)?|(?:0x[0-9a-fA-F]+|\d+)(?:\.(?:0x[0-9a-fA-F]+|\d+)){0,3}(?::\d+)?\/[^\s"']*|[\w.-]+\.(?:internal|goog)(?:\/[^\s"']*)?|(?:instance-data|metadata)(?::\d+)?\/[^\s"']*)/g)) out.add(m[1]!);
  return [...out];
}

/** The first metadata-service URL in a text, or null. */
export function metadataUrl(text: string): string | null {
  for (const u of urlCandidates(text)) {
    const h = hostOf(u);
    if (h && metadataHost(h)) return u.length > 120 ? `${u.slice(0, 120)}…` : u;
  }
  return null;
}

/** Credential shapes (the util/text.ts redaction set plus a few more vendors). */
const SECRET_LITERALS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'a private key'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, 'an AWS access key id'],
  [/\baws_secret_access_key\s*[=:]\s*["']?[A-Za-z0-9/+]{40}\b/i, 'an AWS secret access key'],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b/, 'a GitHub token'],
  [/\bglpat-[A-Za-z0-9_-]{20,}\b/, 'a GitLab token'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/, 'a Slack token'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, 'a Google API key'],
  [/\b[sr]k_live_[A-Za-z0-9]{20,}\b/, 'a live Stripe key'],
  [/\bsk-(?:proj-|ant-|or-v1-)?[A-Za-z0-9_-]{32,}\b/, 'an API secret key'],
  [/\bnpm_[A-Za-z0-9]{36}\b/, 'an npm token'],
  [/\bgsk_[A-Za-z0-9]{40,}\b/, 'an API secret key'],
];

/** What kind of credential the text carries literally, or null. */
export function secretLiteral(text: string): string | null {
  for (const [re, what] of SECRET_LITERALS) if (re.test(text)) return what;
  return null;
}

/**
 * Characters that make text display differently from what it is: bidi embeddings/overrides/isolates (Trojan Source,
 * CVE-2021-42574), zero-width and joiner characters, word joiners and invisible operators, the BOM, soft hyphens,
 * and Unicode tag characters (U+E0000-E007F, invisible ASCII look-alikes used to hide instructions).
 */
const BIDI = /[\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/u;
const INVISIBLE = /[\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c\u200b-\u200d\u2060-\u2064\ufeff\u00ad\u{e0000}-\u{e007f}]/u;

/** Name of the first hidden character in a command-like text (any of INVISIBLE), or null. */
export function invisibleChar(text: string): string | null {
  const m = text.match(INVISIBLE);
  return m ? `U+${m[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}` : null;
}

/** Bidi controls only: file content may contain zero-width joiners legitimately (emoji sequences), never these. */
export function bidiChar(text: string): string | null {
  const m = text.match(BIDI) ?? text.match(/[\u{e0000}-\u{e007f}]/u);
  return m ? `U+${m[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}` : null;
}

/** Cyrillic and Greek letters that look like Latin ones (\u0430 \u0435 \u043e \u0440 \u0441 \u0443 \u0445 \u0456 \u0458 \u0455 \u04cf \u0501 \u03bf \u03b1 \u03c1 \u03bd), plus digits and hyphens. */
const CONFUSABLE_ONLY = /^[\u0430\u0435\u043e\u0440\u0441\u0443\u0445\u0456\u0458\u0455\u04cf\u0501\u03bf\u03b1\u03c1\u03bd0-9-]+$/;

/** A host label that mixes Latin letters with Cyrillic or Greek ones (`\u0430pi.example.com`, `g\u0456thub.com`), or null. */
export function mixedScriptHost(text: string): string | null {
  for (const m of text.matchAll(/(?:[a-z][\w+.-]*:\/\/|@|^|[\s"'=])((?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]{2,})/giu)) {
    const host = m[1]!;
    const labels = host.split('.');
    const asciiTld = /^[a-z]{2,}$/i.test(labels[labels.length - 1]!);
    for (const label of labels) {
      // Greek, Cyrillic, and Latin IPA letters (`\u0261` looks like g) that imitate ASCII letters
      if (!/[\u0250-\u02af\u0370-\u03ff\u0400-\u052f]/.test(label)) continue;
      // one label mixing scripts, or a label made only of letters that imitate Latin ones (`\u0440\u0430\u0443\u0440\u0430l.com`) under an ASCII TLD
      if (/[a-z]/i.test(label) || (asciiTld && CONFUSABLE_ONLY.test(label))) return host;
    }
  }
  return null;
}

/** Every string inside a value with the key it sits under (bounded: 400 strings, depth 8). */
export function stringsOf(v: unknown, key = '', depth = 0, out: [string, string][] = []): [string, string][] {
  if (out.length >= 400 || depth > 8) return out;
  if (typeof v === 'string') out.push([key, v]);
  else if (Array.isArray(v)) for (const x of v) stringsOf(x, key, depth + 1, out);
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v as Record<string, unknown>)) stringsOf(x, k, depth + 1, out);
  return out;
}

/** Argument names under which an MCP (or other non-shell) tool takes a shell command or SQL. */
export const COMMAND_KEYS = /^(?:command|cmd|commands|shell|script|bash|sh|exec|run|commandline|cmdline|command_line|code)$/i;
export const SQL_KEYS = /^(?:sql|query|statement|stmt|queries)$/i;
