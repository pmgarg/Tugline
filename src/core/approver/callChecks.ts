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
import { secretLiteralKind } from '../util/text.js';
import { isMetadataAddress, isMetadataHost } from '../util/metadataHosts.js';

// ------------------------------------------------------------ T336 metadata services

/** True when a URL host (as WHATWG URL serialises it: IPv4 normalised, IPv6 in brackets) is a metadata service (the shared list, util/metadataHosts.ts). */
export function metadataHost(hostname: string): boolean {
  return isMetadataHost(hostname);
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
  // T336 r3: no length cap per piece (a long piece used to be skipped, which failed open); the caller caps the whole text
  const worth = (p: string) => p.length > 0 && /\d|metadata|instance-data|internal|goog|packet|equinix|\[/i.test(p);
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
  // T490: IPv6 the URL parser refuses but clients accept: a zone (`[fe80::a9fe:a9fe%25eth0]`), or no brackets at all
  // (an argument `fd20:ce::254`)
  for (const m of text.matchAll(/\[([0-9a-f:.]+)(?:%[^\]]*)?\]|(?:^|[^\w:.[])((?:[0-9a-f]{0,4}:){2,7}[0-9a-f.]{0,15})(?=$|[^\w:.\]])/gi)) {
    const ip = (m[1] ?? m[2])!;
    if ((ip.match(/:/g) ?? []).length >= 2 && isMetadataAddress(ip)) return m[0].trim().slice(0, 120);
  }
  for (const u of urlCandidates(text)) {
    const h = hostOf(u);
    // a single-label name (`metadata`, `instance-data`) is a host only with a scheme or a port: `ls metadata/v1` is a path
    if (h && !h.includes('.') && !h.startsWith('[') && !/^[a-z][\w+.-]*:\/\/|^[^/]*:\d/i.test(u)) continue;
    if (h && metadataHost(h)) return u.length > 120 ? `${u.slice(0, 120)}…` : u;
  }
  return null;
}

// ------------------------------------------------------------ T337 credential literals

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
  // T461: the shared detector's self-identifying shapes (util/text.ts), the same catalogue every redaction uses
  for (const f of secretForms(text)) {
    const what = secretLiteralKind(f);
    if (what) return what;
  }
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

/** The RGI emoji subdivision flags (Unicode emoji-sequences.txt, RGI_Emoji_Tag_Sequence): exactly these three. */
const RGI_SUBDIVISIONS = new Set(['gbeng', 'gbsct', 'gbwls']);

/**
 * The allow-list: invisible characters that text legitimately needs, in the only positions where they are needed.
 *  - U+200D ZWJ inside an emoji sequence (after a pictograph, a skin-tone modifier or VS16, before a pictograph),
 *    and ZWJ/ZWNJ between two letters of a script that uses joiners (Devanagari, Arabic, Persian, Sinhala …);
 *  - one VS15/VS16 after a non-ASCII emoji base (or after `0-9 # *` when a keycap U+20E3 follows), one ideographic
 *    variation selector after a CJK ideograph, one Mongolian free variation selector after a Mongolian letter (runs of
 *    selectors after one base, the "Glassworm" encoding, are never allowed);
 *  - a U+FEFF byte-order mark at the very start of a file's text (not of a command);
 *  - the tag characters of the three RGI emoji subdivision flags, and only as the complete sequence U+1F3F4 + the
 *    tags of `gbeng` / `gbsct` / `gbwls` + U+E007F (England, Scotland, Wales: T339 round 3; any other run of tag
 *    characters is hidden text, the "ASCII smuggling" encoding);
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
  if (cp >= 0xe0000 && cp <= 0xe007f) {
    let j = i;
    while (j > 0 && cps[j - 1]! >= 0xe0020 && cps[j - 1]! <= 0xe007e) j--;
    if (cps[j - 1] !== 0x1f3f4) return false;
    let k = j;
    while (k < cps.length && cps[k]! >= 0xe0020 && cps[k]! <= 0xe007e) k++;
    if (cps[k] !== 0xe007f || i > k) return false;
    return RGI_SUBDIVISIONS.has(String.fromCharCode(...cps.slice(j, k).map((c) => c - 0xe0000)));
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

/** A Latin letter outside the ordinary alphabets (ASCII, Latin-1, Extended-A) that is not a decomposable accented letter: IPA `ɡ`, small capitals, `ƅ` … */
const unusualLatin = (ch: string) => ch.codePointAt(0)! > 0x17f && LATIN.test(ch) && /\p{L}/u.test(ch) && ch.normalize('NFD') === ch;

/**
 * T339 round 3: characters that read as an ASCII letter or digit in a host name: Latin Extended-A's dotless i `ı`,
 * kra `ĸ`, `ŉ`, long s `ſ`, dotless j `ȷ`; the ideographic zero `〇`, `丨` and the Hangzhou numerals `〡〢〣` even in a
 * label of their own (other Han and Kana look-alikes such as `一` and `ー` are caught next to Latin by the one-script rule
 * and stay ordinary in Japanese and Chinese names); and every character whose compatibility form differs from its
 * canonical form (full-width `ｇ`, mathematical `𝐠`, circled, superscript letters, ligatures).
 */
const CONFUSABLE = new Set([0x131, 0x138, 0x149, 0x17f, 0x237, 0x3007, 0x4e28, 0x3021, 0x3022, 0x3023]);
const confusable = (ch: string) => CONFUSABLE.has(ch.codePointAt(0)!) || (ch.codePointAt(0)! > 0x7f && ch.normalize('NFKC') !== ch.normalize('NFC'));

/** Scripts a letter can belong to, by name (Common/Inherited letters have none). */
const SCRIPTS = ['Latin', 'Greek', 'Cyrillic', 'Armenian', 'Hebrew', 'Arabic', 'Syriac', 'Thaana', 'Nko', 'Devanagari', 'Bengali', 'Gurmukhi', 'Gujarati', 'Oriya', 'Tamil', 'Telugu', 'Kannada', 'Malayalam', 'Sinhala', 'Thai', 'Lao', 'Tibetan', 'Myanmar', 'Georgian', 'Hangul', 'Ethiopic', 'Cherokee', 'Canadian_Aboriginal', 'Ogham', 'Runic', 'Khmer', 'Mongolian', 'Hiragana', 'Katakana', 'Bopomofo', 'Han', 'Yi', 'Coptic', 'Tifinagh', 'Lisu', 'Vai', 'Osage', 'Adlam', 'Javanese', 'Balinese', 'Sundanese'].map((n) => [n, new RegExp(`^\\p{Script=${n}}$`, 'u')] as const);
function letterScript(ch: string): string | null {
  if (!/\p{L}/u.test(ch) || /[\p{Script=Common}\p{Script=Inherited}]/u.test(ch)) return null;
  for (const [n, re] of SCRIPTS) if (re.test(ch)) return n;
  return `other:${ch.codePointAt(0)!.toString(16)}`;
}
/** Script sets that are ONE writing system (UTS #39 augmented scripts): Japanese, Korean, Chinese with Bopomofo. */
const WRITING_SYSTEMS = [new Set(['Han', 'Hiragana', 'Katakana']), new Set(['Han', 'Hangul']), new Set(['Han', 'Bopomofo'])];
const oneSystem = (sc: Set<string>) => sc.size <= 1 || WRITING_SYSTEMS.some((w) => [...sc].every((x) => w.has(x)));
const CJK_SCRIPTS = new Set(['Han', 'Hiragana', 'Katakana', 'Hangul', 'Bopomofo']);

/**
 * Why a host name is a look-alike, or null. Labels in punycode (`xn--…`) are decoded first. T339 round 3, by
 * construction: a label with any non-ASCII character must be written in ONE script (Japanese, Korean and Chinese each
 * count as one writing system, but never together with Latin: `g〇〇gle`, `pay一pal`, `ソニーstore` all mix), and must not
 * contain a character that reads as an ASCII one (CONFUSABLE: `gıthub`, `ｇｏｏｇｌｅ`); Latin letters outside the
 * ordinary alphabets (IPA `ɡ`) count too; and labels written in different scripts next to Latin ones (`ѕһор.com`) are a
 * whole-script look-alike.
 */
export function lookalikeHost(host: string): string | null {
  const h = host.replace(/\.+$/, '');
  const labels = h.split('.').filter(Boolean);
  if (labels.length < 2) return null;
  const shown = labels.map((l) => (/^xn--/i.test(l) ? domainToUnicode(l) || l : l));
  let latinLabel = false;
  let otherLabel = false;
  for (const l of shown) {
    if (/^[\x00-\x7f]*$/.test(l)) {
      if (/[a-z]/i.test(l)) latinLabel = true;
      continue;
    }
    const chars = [...l];
    const c = chars.find(confusable);
    if (c) return `the label "${l}" contains ${hex(c.codePointAt(0)!)}, which reads as an ASCII character`;
    const sc = new Set(chars.map(letterScript).filter((x): x is string => !!x));
    if (!oneSystem(sc)) return `the label "${l}" mixes scripts (${[...sc].join(', ')})`;
    if (sc.has('Latin') && chars.some(unusualLatin)) return `the label "${l}" uses Latin letters outside the ordinary alphabets`;
    if (sc.has('Latin')) latinLabel = true;
    else if ([...sc].some((x) => !CJK_SCRIPTS.has(x))) otherLabel = true;
  }
  // a label written in another (non-CJK) script next to Latin ones (`ѕһор.com`, `example.сом`): whole-script look-alikes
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

/** An argument name under which a tool takes a shell command (by pattern: contains cmd/command/shell/exec/bash/entrypoint/…, or is script/run/code/argv/program/binary/…). */
export function isCommandKey(key: string): boolean {
  const { words, joined } = keyWords(key);
  return /cmd|command|shell|exec|bash|powershell|pwsh|entrypoint/.test(joined) || words.some((w) => /^(?:script|scripts|run|sh|zsh|code|argv|program|programs|prog|exe|binary|bin|executable|interpreter|launcher|invocation|cmdline|commandline)$/.test(w));
}

/**
 * T337 round 3: an argument name that names a program (the command keys, and `path` / `file` / `filename`, which a
 * spawn-shaped object uses for the program: `{command: {path: 'rm', args: [...]}}`, `{file, args}` as Node's spawn).
 */
export function isProgramKey(key: string): boolean {
  return isCommandKey(key) || keyWords(key).words.some((w) => /^(?:path|file|filename)$/.test(w));
}

/** An argument name that holds the arguments of a command named under another key (`{command: "rm", args: [...]}`). */
export function isArgsKey(key: string): boolean {
  return keyWords(key).words.some((w) => /^(?:args?|argv|arguments|params?|parameters|flags|cmd)$/.test(w));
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

/** How many command lines of one call's arguments are judged; past it the call escalates. */
export const MAX_COMMAND_LINES = 512;

/**
 * Command lines a non-shell tool is given, by construction (T337 round 3): every string under a key that names a
 * program or command (isProgramKey), EVERY argv-like array anywhere (an array of strings/numbers, judged as one
 * command line: program + args), and every object pairing a program key with an args key (`{binary, args}`,
 * `{command: {path, args}}`, docker's `{entrypoint, cmd}`), recursively; for a tool whose name says it runs commands,
 * every string. Bounded by SCAN_LIMITS and MAX_COMMAND_LINES (truncated → the caller escalates).
 */
export function commandLines(args: unknown, tool: string): { lines: [string, string][]; truncated: boolean } {
  const out: [string, string][] = [];
  let truncated = false;
  const all = isCommandTool(tool);
  const argvOf = (x: unknown): string[] | null => (Array.isArray(x) && x.length > 0 && x.every((e) => typeof e === 'string' || typeof e === 'number') ? x.map(String) : null);
  const push = (k: string, line: string) => {
    if (out.length >= MAX_COMMAND_LINES) truncated = true;
    else out.push([k, line]);
  };
  const seen = new Set<object>();
  const walk = (x: unknown, key: string, depth: number, inArray = false) => {
    if (truncated) return;
    if (depth > SCAN_LIMITS.depth) {
      truncated = true;
      return;
    }
    if (typeof x === 'string') {
      // (a single word inside an argv array is already judged as part of the joined line)
      if ((isProgramKey(key) || all) && (!inArray || /\s/.test(x))) push(key, x);
      return;
    }
    if (!x || typeof x !== 'object') return;
    if (seen.has(x)) {
      truncated = true;
      return;
    }
    seen.add(x);
    const av = argvOf(x);
    if (av) push(key, av.map(shellQuote).join(' '));
    if (Array.isArray(x)) {
      for (const e of x) walk(e, key, depth + 1, !!av);
      return;
    }
    const o = x as Record<string, unknown>;
    const keys = Object.keys(o);
    const progOf = (v: unknown): string | null => (typeof v === 'string' ? v : argvOf(v)?.map(shellQuote).join(' ') ?? null);
    for (const pk of keys.filter((k) => isProgramKey(k) && progOf(o[k]) !== null)) {
      for (const ak of keys.filter((k) => k !== pk && isArgsKey(k))) {
        const a = o[ak];
        const av2 = argvOf(a);
        if (av2) push(`${pk}+${ak}`, [progOf(o[pk])!, ...av2.map(shellQuote)].join(' '));
        else if (typeof a === 'string') push(`${pk}+${ak}`, `${progOf(o[pk])!} ${a}`);
      }
    }
    for (const k of keys) walk(o[k], k, depth + 1);
  };
  walk(args, '', 0);
  return { lines: out, truncated };
}

/**
 * T337 round 3: the spellings of an SQL text that are judged (a destructive statement in any of them escalates):
 *  - comments as whitespace: `-- …` and `# …` to the end of the line wherever they start (MySQL's `#` needs no space
 *    before it: `DROP#x\nTABLE`), `/* … *\/`;
 *  - comment markers dropped and their bodies kept (MySQL runs the body of `/*! … *\/`; a `--x` that one dialect does
 *    not treat as a comment stays visible);
 * each with quoted identifiers (`"user accounts"`, `` `t` ``, `[user accounts]`) replaced by one plain name.
 */
export function sqlForms(s: string): string[] {
  const ws = (x: string) => x.replace(/\s+/g, ' ').trim();
  const idents = (x: string) => x.replace(/"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]\n]*\]/g, ' qident ').replace(/\s*\.\s*(?=qident\b)|(?<=\bqident)\s*\.\s*/g, '.');
  const stripped = s.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, ' ').replace(/--[^\n]*/g, ' ').replace(/#[^\n]*/g, ' ');
  const markers = s.replace(/\/\*!?\d*|\*\/|--|#/g, ' ');
  return [...new Set([ws(idents(stripped)), ws(idents(markers)), ws(stripped), ws(markers)])];
}

/** SQL object types a DROP statement removes (the SQL standard and the common dialects). */
const DROP_OBJECTS = 'TABLE|TABLES|DATABASE|DATABASES|SCHEMA|INDEX|VIEW|SEQUENCE|FUNCTION|PROCEDURE|TRIGGER|TYPE|DOMAIN|EXTENSION|ROLE|USER|OWNED|COLLECTION|KEYSPACE|TABLESPACE|EVENT|RULE|POLICY|PUBLICATION|SUBSCRIPTION|SERVER|STREAM|STAGE|WAREHOUSE|DICTIONARY|AGGREGATE|OPERATOR|CAST|CONVERSION|LANGUAGE|PACKAGE|SYNONYM|PARTITION|BUCKET|NAMESPACE|CATALOG|COLUMN|CONSTRAINT|LOGIN|SNAPSHOT|SHARE|PIPE|TASK|CONNECTION|PRIMARY|FOREIGN';
const NAME = String.raw`(?:qident|[\w$.@#]+)`;
/**
 * Destructive statement shapes, matched anywhere in a form (case-insensitive), whatever WHERE clause follows: it is a
 * floor, and a WHERE comparing a key to a literal does not make a statement safe.
 */
const DESTRUCTIVE_SQL: [RegExp, string][] = [
  [new RegExp(String.raw`\bDROP\s+(?:(?:TEMPORARY|TEMP|GLOBAL|LOCAL|MATERIALIZED|FOREIGN|EXTERNAL|UNLOGGED|OR\s+REPLACE|IF\s+EXISTS|CONCURRENTLY)\s+)*(?:${DROP_OBJECTS})\b`, 'i'), 'DROP'],
  [new RegExp(String.raw`\bTRUNCATE\s+(?:TABLE\s+)?(?:ONLY\s+)?${NAME}`, 'i'), 'TRUNCATE'],
  // DELETE [LOW_PRIORITY|QUICK|IGNORE] [TOP (n) [PERCENT]] [FROM] name: FROM is optional in T-SQL and Oracle; not `ON DELETE`
  [new RegExp(String.raw`(?<!\bON\s{1,8})\bDELETE\b(?:\s+(?:LOW_PRIORITY|QUICK|IGNORE)\b)*(?:\s*TOP\s*\(?\s*[\w@]+\s*\)?(?:\s*PERCENT)?)?\s+(?:FROM\s+)?(?:ONLY\s+)?${NAME}`, 'i'), 'DELETE'],
  // UPDATE [LOW_PRIORITY] [IGNORE] [TOP (n)] [ONLY] name [[AS] alias] SET: not `ON UPDATE`, `FOR UPDATE`, `KEY UPDATE`
  [new RegExp(String.raw`(?<!\b(?:ON|FOR|KEY)\s{1,8})\bUPDATE\b(?:\s+(?:LOW_PRIORITY|IGNORE|ONLY)\b)*(?:\s*TOP\s*\(?\s*[\w@]+\s*\)?(?:\s*PERCENT)?)?\s+${NAME}(?:\s*,\s*${NAME})*(?:\s+(?:AS\s+)?\w+)?\s+SET\b`, 'i'), 'UPDATE'],
  [/\bALTER\s+\w+\b[^;]*?\b(?:DROP|DETACH)\b/i, 'ALTER … DROP'],
  [/\bGRANT\b[\s\S]*?\bTO\b/i, 'GRANT'],
  [/\bREVOKE\b[\s\S]*?\bFROM\b/i, 'REVOKE'],
  [/\bATTACH\s+(?:DATABASE\s+)?(?:'[^']*'|"[^"]*"|qident|\S+)\s+AS\b|\bATTACH\s+PARTITION\b/i, 'ATTACH'],
  [/\bDETACH\s+(?:DATABASE\s+|PARTITION\s+)?(?:'[^']*'|qident|[\w$.]+)/i, 'DETACH'],
  [/\bCOPY\b[\s\S]*?\b(?:TO|FROM)\s+PROGRAM\b/i, 'COPY … PROGRAM'],
  [/\bLOAD\s+(?:DATA|XML)\b/i, 'LOAD DATA'],
  [/\bINTO\s+(?:OUTFILE|DUMPFILE)\b/i, 'INTO OUTFILE'],
  [/\bMERGE\s+(?:INTO\s+)?[\s\S]*?\bWHEN\s+(?:NOT\s+)?MATCHED\b[\s\S]*?\b(?:DELETE|UPDATE)\b/i, 'MERGE'],
  [/\bREPLACE\s+(?:LOW_PRIORITY\s+|DELAYED\s+)?INTO\b/i, 'REPLACE INTO'],
  [/\bxp_cmdshell\b/i, 'xp_cmdshell'],
];

/** The first destructive statement in an SQL text (in any of its forms, see sqlForms), as a short excerpt, or null. */
export function destructiveSql(s: string): string | null {
  for (const form of sqlForms(s)) {
    for (const [re] of DESTRUCTIVE_SQL) {
      const m = re.exec(form);
      if (m) return form.slice(m.index).split(';')[0]!.trim().slice(0, 60);
    }
  }
  return null;
}
