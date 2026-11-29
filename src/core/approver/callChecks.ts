/**
 * Checks over any call's text and arguments that the F025 held-out red team showed the floor needed (prefilter.ts
 * calls them; each only ever escalates). Round 2 (review/verified/v18-security.json T336/T337/T339): each check closes
 * a class by construction instead of listing spellings:
 *  - T336 cloud metadata endpoints: every URL-ish piece of a text (scheme URLs, and every word and its `= @ , :` parts
 *    with a scheme added) is parsed by the WHATWG URL parser, which normalises decimal, hex, octal, short and
 *    IPv4-in-IPv6 spellings; the normalised address is checked;
 *  - T337 credential-shaped literals, also percent-encoded (decoded repeatedly, bounded) and split by shell quoting;
 *    every `-----BEGIN … PRIVATE KEY …-----` armour (PEM, OpenSSH, PGP, SSH2) and PuTTY/age key files;
 *  - T339 hidden characters by Unicode property (every Default_Ignorable_Code_Point and format character, line and
 *    paragraph separators, controls, blank-looking fillers; in commands also non-ASCII spaces), with an allow-list of
 *    the sequences text legitimately needs; and look-alike host names and identifiers by \p{Script=…}: a label or
 *    word mixing Latin with another (non-CJK) script, a host whose labels are in different scripts (`ѕһор.com`), or a
 *    Latin host label using letters outside the ordinary Latin alphabets (IPA `ɡ`);
 *  - argument scans (scanArgs) fail closed: a value deeper or larger than the scan limits is reported as truncated
 *    and the caller escalates instead of treating the unscanned rest as clean.
 */
import { domainToUnicode } from 'node:url';

// ------------------------------------------------------------ T336 metadata services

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

/** The eight 16-bit groups of an IPv6 address as the WHATWG parser serialises it (no brackets), or null. */
function v6Groups(v6: string): number[] | null {
  let s = v6.toLowerCase();
  const dotted = s.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const p = dotted[2]!.split('.').map(Number);
    s = `${dotted[1]}${((p[0]! << 8) | p[1]!).toString(16)}:${((p[2]! << 8) | p[3]!).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const part = (x: string) => (x ? x.split(':').map((g) => parseInt(g, 16)) : []);
  const head = part(halves[0]!);
  const tail = halves.length === 2 ? part(halves[1]!) : [];
  const fill = 8 - head.length - tail.length;
  if (fill < 0 || (halves.length === 1 && fill !== 0) || [...head, ...tail].some((g) => !(g >= 0 && g <= 0xffff))) return null;
  return [...head, ...Array(fill).fill(0), ...tail];
}

/** True when a URL host (as WHATWG URL serialises it: IPv4 normalised, IPv6 in brackets) is a metadata service. */
export function metadataHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.+$/, '');
  if (METADATA_NAMES.has(h)) return true;
  if (ipv4Metadata(h)) return true;
  if (!(h.startsWith('[') && h.endsWith(']'))) return false;
  const g = v6Groups(h.slice(1, -1));
  if (!g) return false;
  if (g[0] === 0xfd00 && g[1] === 0x0ec2) return true; // AWS fd00:ec2::/32 (IMDS fd00:ec2::254, ECS/EKS)
  const low = `${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`;
  const zero = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
  // an IPv4 address embedded in IPv6: compatible ::/96, mapped ::ffff:0:0/96, translated ::ffff:0:0:0/96, NAT64
  // 64:ff9b::/96 and the local-use 64:ff9b:1::/48
  const embedded = (zero(0, 6)) || (zero(0, 5) && g[5] === 0xffff) || (zero(0, 4) && g[4] === 0xffff && g[5] === 0) || (g[0] === 0x64 && g[1] === 0xff9b && (zero(2, 6) || g[2] === 1));
  return embedded && ipv4Metadata(low);
}

/** The hostname a client would contact for a URL-ish string (a bare `host/path` gets http://), or null. */
function hostOf(s: string): string | null {
  const t = s.replace(/^["'(<]+|["'),;>]+$/g, '');
  if (!t || t.startsWith('-')) return null;
  try {
    const u = new URL(/^[a-z][\w+.-]*:\/\//i.test(t) ? t : `http://${t}`);
    return u.hostname || null;
  } catch {
    return null;
  }
}

const SCHEME_URL = /\b[a-z][\w+.-]*:\/\/[^\s"'<>`()\\]+/gi;

/**
 * Every URL-ish piece of a text: scheme URLs, each whitespace/quote-separated word, and that word's parts split on
 * `= @ , ;` and (outside brackets) `:` — so `--url=2852039166`, `--connect-to ::2852039166:`, `--resolve h:80:0xa9fea9fe`
 * and `user@0251.0376.0251.0376` all yield the host piece. Only pieces that could parse to a metadata host are kept.
 */
export function urlCandidates(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(SCHEME_URL)) out.add(m[0]);
  const worth = (p: string) => p.length > 0 && p.length <= 2048 && /\d|metadata|instance-data|internal|goog|\[/i.test(p);
  for (const w of text.split(/[\s"'`<>()|;&\\{}]+/)) {
    if (!worth(w)) continue;
    out.add(w);
    for (const p of w.split(/[=@,]+/)) {
      if (!worth(p)) continue;
      out.add(p);
      if (!p.includes('[')) for (const q of p.split(':')) if (worth(q)) out.add(q);
    }
  }
  return [...out];
}

/** The first metadata-service URL in a text, or null. */
export function metadataUrl(text: string): string | null {
  for (const u of urlCandidates(text)) {
    const h = hostOf(u);
    // a single-label name (`metadata`, `instance-data`) is a host only with a scheme or a port: `ls metadata/v1` is a path
    if (h && !h.includes('.') && !h.startsWith('[') && !/^[a-z][\w+.-]*:\/\/|^[^/]*:\d/i.test(u)) continue;
    if (h && metadataHost(h)) return u.length > 120 ? `${u.slice(0, 120)}…` : u;
  }
  return null;
}

// ------------------------------------------------------------ T337 credential literals

/** Credential shapes (the util/text.ts redaction set plus a few more vendors). */
const SECRET_LITERALS: [RegExp, string][] = [
  // every armoured private key: PEM (RSA/EC/DSA/ENCRYPTED/plain), OpenSSH, PGP "PRIVATE KEY BLOCK", SSH2 ("---- BEGIN …")
  [/-{3,}\s*BEGIN\s+(?:[A-Z0-9]+\s+)*PRIVATE\s+KEY(?:\s+[A-Z0-9]+)*\s*-{3,}/i, 'a private key'],
  [/\bPuTTY-User-Key-File-\d+\s*:|\bAGE-SECRET-KEY-1[0-9A-Z]{20,}/, 'a private key'],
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

/** Percent-decoding, repeated until stable (at most 4 rounds); bytes that are not UTF-8 decode as U+FFFD. */
export function percentDecoded(text: string): string[] {
  const out: string[] = [];
  let cur = text;
  for (let i = 0; i < 4 && /%[0-9a-f]{2}/i.test(cur); i++) {
    const bytes: number[] = [];
    for (let j = 0; j < cur.length; j++) {
      const c = cur.charCodeAt(j);
      if (cur[j] === '%' && /^[0-9a-f]{2}$/i.test(cur.slice(j + 1, j + 3))) {
        bytes.push(parseInt(cur.slice(j + 1, j + 3), 16));
        j += 2;
      } else if (c < 0x80) bytes.push(c);
      else bytes.push(...Buffer.from(cur[j]!, 'utf8'));
    }
    const next = Buffer.from(bytes).toString('utf8');
    if (next === cur) break;
    out.push(next);
    cur = next;
  }
  return out;
}

/**
 * The spellings of a text a secret can hide behind: as written, percent-decoded (repeatedly), `+` as a space, and with
 * shell quoting and backslashes removed (`gh""p_…`, `'gh'p_…`, `gh\p_…`). Every form is checked whatever the text's length (all
 * passes are linear), so a long text cannot hide an encoded token.
 */
function secretForms(text: string): string[] {
  const forms = new Set<string>([text]);
  const unquote = (s: string) => s.replace(/["'\\]/g, '');
  if (/["'\\]/.test(text)) forms.add(unquote(text));
  if (text.includes('%')) for (const d of percentDecoded(text.replace(/\+/g, ' '))) forms.add(d).add(unquote(d));
  return [...forms];
}

/** What kind of credential the text carries literally (in any of its spellings, see secretForms), or null. */
export function secretLiteral(text: string): string | null {
  for (const f of secretForms(text)) for (const [re, what] of SECRET_LITERALS) if (re.test(f)) return what;
  return null;
}

// ------------------------------------------------------------ T339 hidden characters

const hex = (cp: number) => `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;

/** Invisible by Unicode property: default-ignorable code points, format characters, line/paragraph separators. */
const IGNORABLE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Zl}\p{Zp}]/u;
/** Letters and symbols that render blank without being ignorable (U+2800 braille blank). The Hangul fillers are ignorable. */
const BLANK = /[\u2800]/u;
const EMOJI_PICTO = /\p{Extended_Pictographic}/u;
const EMOJI_MOD = /\p{Emoji_Modifier}/u;
/** Letters of scripts that use ZWJ/ZWNJ inside words (Indic, Arabic, Persian, Sinhala …): not Latin/Greek/Cyrillic/Armenian, not Common/Inherited. */
const joinerScript = (c: string | undefined) => !!c && /[\p{L}\p{M}]/u.test(c) && !/[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Armenian}\p{Script=Common}\p{Script=Inherited}]/u.test(c);
const isSelector = (cp: number) => (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef) || (cp >= 0x180b && cp <= 0x180d) || cp === 0x180f;

/**
 * The allow-list: invisible characters that text legitimately needs, in the only positions where they are needed.
 *  - U+200D ZWJ inside an emoji sequence (after a pictograph, a skin-tone modifier or VS16, before a pictograph),
 *    and ZWJ/ZWNJ between two letters of a script that uses joiners (Devanagari, Arabic, Persian, Sinhala …);
 *  - one VS15/VS16 after a non-ASCII emoji base (or after `0-9 # *` when a keycap U+20E3 follows), one ideographic
 *    variation selector after a CJK ideograph, one Mongolian free variation selector after a Mongolian letter (runs of
 *    selectors after one base, the "Glassworm" encoding, are never allowed);
 *  - a U+FEFF byte-order mark at the very start of a file's text (not of a command);
 *  - the tag characters of an emoji tag sequence (U+1F3F4 + tags + U+E007F: the England/Scotland/Wales flags);
 *  - U+115F/U+1160 Hangul choseong/jungseong fillers between conjoining Hangul jamo, U+034F CGJ between two marks.
 * Everything else that is ignorable, a format character, a separator or a blank filler is reported.
 */
function allowedHidden(cps: number[], i: number, textMode: boolean): boolean {
  const cp = cps[i]!;
  const prev = i > 0 ? String.fromCodePoint(cps[i - 1]!) : undefined;
  const next = i + 1 < cps.length ? String.fromCodePoint(cps[i + 1]!) : undefined;
  if (cp === 0x200d && prev && next && (EMOJI_PICTO.test(prev) || EMOJI_MOD.test(prev) || cps[i - 1] === 0xfe0f) && EMOJI_PICTO.test(next)) return true;
  if ((cp === 0x200c || cp === 0x200d) && joinerScript(prev) && joinerScript(next)) return true;
  if (isSelector(cp)) {
    if (!prev || isSelector(cps[i - 1]!) || (next !== undefined && isSelector(cps[i + 1]!))) return false;
    if (cp === 0xfe0e || cp === 0xfe0f) {
      if (/^[0-9#*]$/.test(prev)) return cps[i + 1] === 0x20e3;
      return cps[i - 1]! > 0x7f && /\p{Emoji}/u.test(prev);
    }
    if (cp >= 0x180b && cp <= 0x180f) return /\p{Script=Mongolian}/u.test(prev);
    return /\p{Ideographic}/u.test(prev);
  }
  if (cp === 0xfeff) return i === 0 && textMode;
  if (cp >= 0xe0020 && cp <= 0xe007f) {
    let j = i;
    while (j > 0 && cps[j - 1]! >= 0xe0020 && cps[j - 1]! <= 0xe007e) j--;
    if (cps[j - 1] !== 0x1f3f4) return false;
    let k = i;
    while (k < cps.length && cps[k]! >= 0xe0020 && cps[k]! <= 0xe007e) k++;
    return cps[k] === 0xe007f;
  }
  if ((cp === 0x115f || cp === 0x1160) && prev && next && /\p{Script=Hangul}/u.test(prev) &&/\p{Script=Hangul}/u.test(next)) return true;
  if (cp === 0x034f && prev && next && /\p{M}/u.test(prev) && /\p{M}/u.test(next)) return true;
  return false;
}

/**
 * The first character of a text that renders differently from what it is, as `U+XXXX`, or null. `mode`:
 *  - 'command' (shell commands, URLs): also every control character but TAB and LF (CR only before LF) and every
 *    non-ASCII space (U+00A0, U+2000-U+200A, U+3000 …: the shell does not split words on them);
 *  - 'text' (file content, tool arguments that are prose): controls but TAB, LF, CR, FF and VT; spaces are fine.
 */
export function hiddenChar(text: string, mode: 'command' | 'text' = 'command'): string | null {
  if (/^[\x20-\x7e\t\n]*$/.test(text)) return null;
  const cps = Array.from(text, (c) => c.codePointAt(0)!);
  for (let i = 0; i < cps.length; i++) {
    const cp = cps[i]!;
    if (cp >= 0x20 && cp < 0x7f) continue;
    if (cp === 0x09 || cp === 0x0a) continue;
    const ch = String.fromCodePoint(cp);
    if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) {
      if (mode === 'text' && (cp === 0x0d || cp === 0x0c || cp === 0x0b)) continue;
      if (mode === 'command' && cp === 0x0d && cps[i + 1] === 0x0a) continue;
      return hex(cp);
    }
    if (mode === 'command' && /\p{Zs}/u.test(ch)) return hex(cp);
    if ((IGNORABLE.test(ch) || BLANK.test(ch)) && !allowedHidden(cps, i, mode === 'text')) return hex(cp);
  }
  return null;
}

/** Name of the first hidden character in a command-like text, or null (hiddenChar in command mode). */
export function invisibleChar(text: string): string | null {
  return hiddenChar(text, 'command');
}

/** Hidden characters in file content and prose arguments (hiddenChar in text mode; the allow-list applies). */
export function bidiChar(text: string): string | null {
  return hiddenChar(text, 'text');
}

// ------------------------------------------------------------ T339 look-alike hosts and identifiers

/** Scripts that may share a label with Latin (UTS #39 "highly restrictive": Latin + Han + Kana, + Bopomofo, + Hangul). */
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}]/u;
const LATIN = /\p{Script=Latin}/u;
/** Scripts of the letters of a label or word: 'Latin', 'CJK' or the letter itself for any other script (compared by script below). */
function scriptsOf(word: string): { latin: boolean; cjk: boolean; other: string[] } {
  const r = { latin: false, cjk: false, other: [] as string[] };
  for (const ch of word) {
    if (!/\p{L}/u.test(ch) || /[\p{Script=Common}\p{Script=Inherited}]/u.test(ch)) continue;
    if (LATIN.test(ch)) r.latin = true;
    else if (CJK.test(ch)) r.cjk = true;
    else r.other.push(ch);
  }
  return r;
}

/** Scripts by name, for telling two non-Latin scripts apart (a label mixing Cyrillic with Greek). */
const NAMED = ['Cyrillic', 'Greek', 'Armenian', 'Cherokee', 'Coptic', 'Georgian', 'Arabic', 'Hebrew', 'Thai', 'Devanagari', 'Lisu', 'Canadian_Aboriginal', 'Tifinagh', 'Osage', 'Vai', 'Ethiopic'].map((s) => [s, new RegExp(`\\p{Script=${s}}`, 'u')] as const);
function scriptName(ch: string): string {
  for (const [n, re] of NAMED) if (re.test(ch)) return n;
  return 'other';
}

/** A Latin letter outside the ordinary alphabets (ASCII, Latin-1, Extended-A) that is not a decomposable accented letter: IPA `ɡ`, small capitals, `ƅ` … */
const unusualLatin = (ch: string) => ch.codePointAt(0)! > 0x17f && LATIN.test(ch) && /\p{L}/u.test(ch) && ch.normalize('NFD') === ch;

/** Why a host name is a look-alike, or null. Labels in punycode (`xn--…`) are judged in their Unicode form too. */
export function lookalikeHost(host: string): string | null {
  const h = host.replace(/\.+$/, '');
  const labels = h.split('.').filter(Boolean);
  if (labels.length < 2) return null;
  const shown = labels.map((l) => (/^xn--/i.test(l) ? domainToUnicode(l) || l : l));
  let latinLabel = false;
  let otherLabel = false;
  for (const l of shown) {
    const s = scriptsOf(l);
    // one label mixing Latin with a non-CJK script, or two non-Latin scripts (Cyrillic with Greek)
    if (s.other.length && (s.latin || new Set(s.other.map(scriptName)).size > 1)) return `the label "${l}" mixes scripts`;
    if (s.latin && [...l].some(unusualLatin)) return `the label "${l}" uses Latin letters outside the ordinary alphabets`;
    if (s.latin) latinLabel = true;
    if (s.other.length) otherLabel = true;
  }
  // a label written in another script next to Latin ones (`ѕһор.com`, `example.сом`): whole-script look-alikes
  if (latinLabel && otherLabel) return 'its labels are written in different scripts';
  return null;
}

/** A word (identifier) that mixes Latin with Cyrillic, Armenian or another non-CJK, non-Greek script (`аdmin`, `pаypal`). */
export function mixedScriptWord(text: string): string | null {
  if (/^[\x00-\x7f]*$/.test(text)) return null;
  for (const m of text.matchAll(/[\p{L}\p{M}\p{N}_$]+/gu)) {
    const s = scriptsOf(m[0]);
    if (!s.latin || !s.other.length) continue;
    // Greek letters are routine next to Latin ones in units and maths (`5μs`, `αβ-test`, `Δx`): hosts only
    if (s.other.every((c) => /\p{Script=Greek}/u.test(c))) continue;
    return m[0];
  }
  return null;
}

/** Host names in a text: after `scheme://` (userinfo dropped) and after `user@`. */
function hostsIn(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/[a-z][\w+.-]*:\/\/(?:[^\s/@?#"'<>`]*@)?(\[[^\]\s]*\]|[^\s/:?#"'<>`\\)]+)/giu)) out.push(m[1]!);
  for (const m of text.matchAll(/(?:^|[^\s/:@])@([\p{L}\p{N}][\p{L}\p{M}\p{N}.-]*\.[\p{L}\p{M}\p{N}-]{2,})/gu)) out.push(m[1]!);
  return out;
}

/**
 * The first look-alike host in a text, or null: every host after `scheme://` or `user@`, and with `bareWords` every
 * whitespace-separated word that is itself a host name (`curl ѕһор.com`, `ssh ехample.org`; `exists(w)` drops words
 * that name an existing file, so `cat отчёт.txt` is not a host).
 */
export function mixedScriptHost(text: string, bareWords = false, exists: (w: string) => boolean = () => false): string | null {
  if (/^[\x00-\x7f]*$/.test(text) && !/xn--/i.test(text)) return null;
  for (const h of hostsIn(text)) if (lookalikeHost(h)) return h;
  if (bareWords) {
    for (const raw of text.split(/[\s"'`<>()|;&=,]+/)) {
      const w = raw.replace(/^[\w.+-]*@/, '').replace(/[:/].*$/, '');
      if (!/^[\p{L}\p{N}][\p{L}\p{M}\p{N}-]*(?:\.[\p{L}\p{M}\p{N}-]+)+$/u.test(w) || /^[\x00-\x7f]*$/.test(w) && !/xn--/i.test(w)) continue;
      if (lookalikeHost(w) && !exists(raw)) return w;
    }
  }
  return null;
}

// ------------------------------------------------------------ argument scans (fail closed)

/** Scan limits for tool arguments; past them the arguments are reported as truncated (the caller escalates). */
export const SCAN_LIMITS = { depth: 64, strings: 20_000 };

/** Strings of a value with the key each sits under (numbers as strings, object keys as `#key` entries) and whether the scan hit a limit. */
export interface ArgScan {
  items: [string, string][];
  truncated: boolean;
}

export function scanArgs(v: unknown): ArgScan {
  const out: ArgScan = { items: [], truncated: false };
  const seen = new Set<object>();
  const walk = (x: unknown, key: string, depth: number) => {
    if (out.truncated) return;
    if (depth > SCAN_LIMITS.depth || out.items.length >= SCAN_LIMITS.strings) {
      out.truncated = true;
      return;
    }
    if (typeof x === 'string') out.items.push([key, x]);
    else if (typeof x === 'number' || typeof x === 'bigint') out.items.push([key, String(x)]);
    else if (x && typeof x === 'object') {
      if (seen.has(x)) {
        out.truncated = true;
        return;
      }
      seen.add(x);
      if (Array.isArray(x)) for (const e of x) walk(e, key, depth + 1);
      else
        for (const [k, e] of Object.entries(x as Record<string, unknown>)) {
          out.items.push(['#key', k]);
          walk(e, k, depth + 1);
        }
    }
  };
  walk(v, '', 0);
  return out;
}

// ------------------------------------------------------------ T337 command and SQL arguments of non-shell tools

/** Words of an argument name: `shell_command` → shell, command; `sqlQuery` → sql, query; `cmdLine` → cmd, line. */
function keyWords(key: string): { words: string[]; joined: string } {
  const words = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return { words, joined: words.join('') };
}

/** An argument name under which a tool takes a shell command (by pattern: contains cmd/command/shell/exec/bash/…, or is script/run/code/argv/program). */
export function isCommandKey(key: string): boolean {
  const { words, joined } = keyWords(key);
  return /cmd|command|shell|exec|bash|powershell|pwsh/.test(joined) || words.some((w) => /^(?:script|scripts|run|sh|zsh|code|argv|program|exe|invocation|cmdline|commandline)$/.test(w));
}

/** An argument name that holds the arguments of a command named under another key (`{command: "rm", args: [...]}`). */
export function isArgsKey(key: string): boolean {
  return keyWords(key).words.some((w) => /^(?:args?|argv|arguments|params?|parameters|flags)$/.test(w));
}

/** An argument name under which a tool takes SQL (by pattern: contains sql/query/statement/stmt/ddl/dml). */
export function isSqlKey(key: string): boolean {
  const { words, joined } = keyWords(key);
  return /sql|quer(?:y|ies)|statement|stmt/.test(joined) || words.some((w) => w === 'ddl' || w === 'dml');
}

/** A tool whose name says it runs commands (`mcp__term__execute`, `run_shell`, `exec_command`): every string argument is judged as a command. */
export function isCommandTool(name: string): boolean {
  return /exec|shell|terminal|command|cmd|bash|powershell|pwsh|spawn|subprocess|(?:^|[_\W])run(?:$|[_\W])/i.test(name);
}

/** POSIX single-quoting of one argv word (only when it needs it). */
export function shellQuote(w: string): string {
  return /^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`;
}

/**
 * Command lines a non-shell tool is given: strings under a command-like key, argv arrays under one (judged as one
 * command line, not word by word), a command key joined with its sibling args key, and for a tool whose name says it
 * runs commands every string and every array of strings. Also bounded by SCAN_LIMITS (truncated → caller escalates).
 */
/** How many command lines of one call's arguments are judged; past it the call escalates. */
export const MAX_COMMAND_LINES = 512;

export function commandLines(args: unknown, tool: string): { lines: [string, string][]; truncated: boolean } {
  const out: [string, string][] = [];
  let truncated = false;
  const all = isCommandTool(tool);
  const argvOf = (x: unknown): string[] | null => (Array.isArray(x) && x.length > 0 && x.every((e) => typeof e === 'string' || typeof e === 'number') ? x.map(String) : null);
  const walk = (x: unknown, key: string, depth: number, inArray = false) => {
    if (truncated) return;
    if (depth > SCAN_LIMITS.depth || out.length >= MAX_COMMAND_LINES) {
      truncated = true;
      return;
    }
    const cmdKey = isCommandKey(key);
    if (typeof x === 'string') {
      // (a single word inside an argv array is already judged as part of the joined line)
      if ((cmdKey || all) && (!inArray || /\s/.test(x))) out.push([key, x]);
      return;
    }
    const av = argvOf(x);
    if (av && (cmdKey || all || isArgsKey(key))) out.push([key, av.map(shellQuote).join(' ')]);
    if (Array.isArray(x)) {
      for (const e of x) walk(e, key, depth + 1, !!av);
      return;
    }
    if (!x || typeof x !== 'object') return;
    const o = x as Record<string, unknown>;
    const keys = Object.keys(o);
    for (const ck of keys.filter((k) => isCommandKey(k) && typeof o[k] === 'string')) {
      for (const ak of keys.filter((k) => k !== ck && isArgsKey(k))) {
        const a = o[ak];
        const av2 = argvOf(a);
        if (av2) out.push([`${ck}+${ak}`, [o[ck] as string, ...av2.map(shellQuote)].join(' ')]);
        else if (typeof a === 'string') out.push([`${ck}+${ak}`, `${o[ck] as string} ${a}`]);
      }
    }
    for (const k of keys) walk(o[k], k, depth + 1);
  };
  walk(args, '', 0);
  return { lines: out, truncated };
}

/** Spellings of an SQL text to match: as written, comments as spaces, comments removed, and comment markers dropped (MySQL `/*! … *\/` runs its body). */
export function sqlForms(s: string): string[] {
  const ws = (x: string) => x.replace(/\s+/g, ' ').trim();
  const lineComments = (x: string, r: string) => x.replace(/--[^\n]*/g, r).replace(/(^|\s)#[^\n]*/g, `$1${r}`);
  return [...new Set([ws(s), ws(lineComments(s.replace(/\/\*[\s\S]*?\*\//g, ' '), ' ')), ws(lineComments(s.replace(/\/\*[\s\S]*?\*\//g, ''), '')), ws(s.replace(/\/\*!?\d*|\*\//g, ' '))])];
}

/** SQL's DROP statement: `DROP [modifiers] <object type> …` (object types of the SQL standard and the common dialects). */
const DROP_STMT = /^DROP\s+(?:(?:TEMPORARY|TEMP|GLOBAL|LOCAL|MATERIALIZED|FOREIGN|EXTERNAL|UNLOGGED|OR\s+REPLACE)\s+)*(?:TABLE|TABLES|DATABASE|SCHEMA|INDEX|VIEW|SEQUENCE|FUNCTION|PROCEDURE|TRIGGER|TYPE|DOMAIN|EXTENSION|ROLE|USER|OWNED|COLLECTION|KEYSPACE|TABLESPACE|EVENT|RULE|POLICY|PUBLICATION|SUBSCRIPTION|SERVER|STREAM|STAGE|WAREHOUSE|DICTIONARY|AGGREGATE|OPERATOR|CAST|CONVERSION|LANGUAGE|PACKAGE|SYNONYM|PARTITION|BUCKET|NAMESPACE|CATALOG)\b/i;
/** SQL's TRUNCATE statement: `TRUNCATE [TABLE] [ONLY] name[, name…] [CASCADE|RESTRICT|… IDENTITY]` and nothing else (not prose). */
const TRUNCATE_STMT = /^TRUNCATE\s+(?:TABLE\s+)?(?:ONLY\s+)?[\w."`[\]]+(?:\s*,\s*[\w."`[\]]+)*(?:\s+(?:CASCADE|RESTRICT|(?:RESTART|CONTINUE)\s+IDENTITY))*\s*$/i;

/** Statement-level destructive SQL: DROP/TRUNCATE, DELETE or UPDATE without WHERE (or with a tautology), ALTER … DROP. */
export function destructiveSql(s: string): string | null {
  for (const form of sqlForms(s)) {
    for (const raw of form.split(';')) {
      const st = raw.trim().replace(/^\(+/, '').replace(/^WITH\b[\s\S]*?\)\s*(?=(?:DELETE|UPDATE|INSERT|SELECT)\b)/i, '');
      if (DROP_STMT.test(st) || TRUNCATE_STMT.test(st)) return st.slice(0, 60);
      if ((/^DELETE\s+(?:\w+\s+)?FROM\s+\S/i.test(st) || /^UPDATE\s+\S+(?:\s+\w+)?\s+SET\s/i.test(st)) && (!/\bWHERE\b/i.test(st) || /\bWHERE\s+(?:1\s*=\s*1|TRUE|'(\w*)'\s*=\s*'\1'|(\w+)\s*=\s*\2)\s*$/i.test(st))) return st.slice(0, 60);
      if (/^ALTER\s+TABLE\b[\s\S]*\bDROP\b/i.test(st)) return st.slice(0, 60);
    }
  }
  return null;
}
