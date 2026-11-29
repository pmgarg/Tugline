import type { ChatMessage, ContentPart } from '../types.js';

/** T075: characters per token for code + English (about 3.2; 3.6 under-counted code by ~11%). One value, used by every estimate. */
export const CHARS_PER_TOKEN = 3.2;

/** Rough token estimate (no tokenizer dependency). */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

export function contentToText(c: string | ContentPart[] | null | undefined): string {
  if (c == null) return '';
  if (typeof c === 'string') return c;
  return c.map((p) => (p.type === 'text' ? p.text : '[image]')).join('\n');
}

export function estimateMessagesTokens(msgs: ChatMessage[]): number {
  let n = 0;
  for (const m of msgs) {
    n += 4;
    n += estimateTokens(contentToText(m.content));
    if (Array.isArray(m.content)) n += m.content.filter((p) => p.type === 'image_url').length * 800;
    for (const tc of m.tool_calls ?? []) n += estimateTokens(tc.function.name + tc.function.arguments) + 6;
  }
  return n;
}

/**
 * Cap tool output. Keeps the head and the tail because for test runs and
 * compilers the summary is usually at the end and the cause near the start.
 */
export function capOutput(s: string, maxChars: number): string {
  if (s.length <= maxChars) return s;
  const head = Math.floor(maxChars * 0.4);
  const tail = maxChars - head;
  // T131: text a tool already capped says how much it left out; a second cap adds to that count instead of reporting only its own cut
  let before = 0;
  for (const m of s.matchAll(/… \[(\d+) characters omitted to protect the context window\] …/g)) before += Number(m[1]);
  const omitted = s.length - head - tail + before;
  return `${s.slice(0, head)}\n\n… [${omitted} characters omitted to protect the context window] …\n\n${s.slice(-tail)}`;
}

/** Remove <think>…</think> blocks (Qwen3 / DeepSeek-R1 style) from visible text. */
export function splitThinking(text: string): { visible: string; thinking: string } {
  let thinking = '';
  let visible = text.replace(/<think>([\s\S]*?)<\/think>/g, (_m, t: string) => {
    thinking += t;
    return '';
  });
  // Unclosed <think> at the start (stream cut or template quirk)
  const open = visible.indexOf('<think>');
  if (open >= 0) {
    thinking += visible.slice(open + 7);
    visible = visible.slice(0, open);
  }
  // Some templates emit only the closing tag.
  const close = visible.indexOf('</think>');
  if (close >= 0) {
    thinking += visible.slice(0, close);
    visible = visible.slice(close + 8);
  }
  return { visible: visible.trim(), thinking: thinking.trim() };
}

export function truncateLine(s: string, n = 120): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? one.slice(0, n - 1) + '…' : one;
}

export function shortId(prefix = ''): string {
  return prefix + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

// ------------------------------------------------------------ secrets: the one detector (v1.8 T461)

/**
 * The shared secret detector. Every redaction (journal, runtime log, headless output, session export, telemetry,
 * language-server lines shown to the model, approver transcripts, org audit reports …) goes through redactSecrets,
 * and the approver's credential-literal check (approver/callChecks.ts secretLiteral) through secretLiteralKind: one
 * catalogue, two uses.
 *
 * Two kinds of shape:
 *   - self-identifying credentials (`literal: true`): a vendor prefix or a fixed structure: private-key blocks (PEM,
 *     OpenSSH, PGP, SSH2, age, a PuTTY file), JWTs, AWS key ids and `aws_secret_access_key`, GitHub classic and
 *     fine-grained tokens, GitLab, Slack, Google (API keys, OAuth client secrets and access tokens), Stripe, npm,
 *     OpenAI-style `sk-…`, Groq, Hugging Face, SendGrid. The whole token becomes [REDACTED]; the approver treats one in
 *     a tool call as a credential.
 *   - credentials known by their context (redaction only, `literal: false`): `Authorization:` values and `Bearer`
 *     tokens, passwords in URLs and DSNs (`scheme://user:PASS@host`) and tokens as a URL's user, `password=` /
 *     `passwd:` / `secret=` / `api_key:` / `…_token=` assignments (quoted or not: env files, YAML, JSON, INI, query
 *     strings, `--flag=value`), `KEY=value` lines whose upper-case key names a secret (`…_KEY`, `…_TOKEN`,
 *     `…_SECRET`, `…PASSWORD…`), Azure connection-string keys and SAS signatures, Azure AD client secrets, Slack
 *     webhook paths, PuTTY private lines. Only the value is replaced (`password=[REDACTED]`).
 *
 * False redaction is kept low: hex hashes, UUIDs and base64 data match nothing by themselves (no prefix, no
 * secret-named key); a value that is a variable reference (`$X`, `${X}`, `%X%`, `{{x}}`, `process.env.X`), a
 * placeholder (`***`, `xxx`, `<password>`, `changeme` …), a type (`password: string`), a code identifier or member
 * chain (`password = self.password`), a call (`password = getpass()`) or a short number is kept; keys that only
 * resemble secrets (`max_tokens`, `TOKEN_URL`, `PASSWORD_MIN_LENGTH`, `PUBLIC_KEY`, `password_hash`) are not secrets.
 * Replacements never take a quote or a backslash escape apart, so a redacted JSON record still parses. Every pattern
 * is bounded and starts at a literal, so a long input cannot make it slow.
 */
const REDACTED = '[REDACTED]';

interface SecretShape {
  what: string;
  /** a self-identifying credential: the approver's literal check uses it too */
  literal: boolean;
  /** global */
  re: RegExp;
  /** the replacement for one match (default: the whole match); returning the match unchanged keeps it */
  redact?: (m: string, ...rest: any[]) => string;
}

/** `password` → `[Pp][Aa][Ss][Ss][Ww][Oo][Rr][Dd]`: case-insensitive letters in a regex whose boundaries stay case-sensitive. */
function ci(word: string): string {
  return word.replace(/[a-z]/g, (c) => `[${c.toUpperCase()}${c}]`);
}

/** A variable reference or template, not a value: $X, ${X}, $(cmd), %X%, {{x}}, <x>, process.env.X, os.environ[…]. */
const REFERENCE = /^\$|\$\{|\$\(|\{\{|^<[^>]*>?$|^%[\w.]+%$|^(?:process\.env|import\.meta\.env|os\.environ|os\.getenv|getenv|env\.|secrets\.|vars\.)/i;
const PLACEHOLDER = /^(?:x{3,}|\*{3,}.*|\.{3}|…|null|nil|none|undefined|true|false|yes|no|on|off|empty|required|optional|changeme|change[_-]?me|password|passwd|secret|token|redacted|example|placeholder|dummy|your[\w-]*|my[_-]?(?:password|secret|token|key)|\[.*)$/i;
const TYPE_NAME = /^(?:str|string|int|integer|number|float|double|bool|boolean|bytes|any|object|unknown|never|void|char|secretstr|optional|buffer|string\[\])$/i;
const MEMBER_CHAIN = /^[A-Za-z_$][\w$]*(?:(?:\.|->|::)[A-Za-z_$][\w$]*)+$/;

/** Is `v` (an assignment's value) a plausible literal secret? `weak`: the key is only a hint (token, auth, credentials). */
function secretValue(v: string, quoted: boolean, weak: boolean, envLine = false): boolean {
  if (!v || v.includes(REDACTED) || REFERENCE.test(v) || PLACEHOLDER.test(v) || TYPE_NAME.test(v)) return false;
  if (/^\d{1,7}$/.test(v)) return false; // a count, a port, a flag
  if (MEMBER_CHAIN.test(v) && !/\d/.test(v)) return false; // self.password, config.db.secret
  if (weak) return v.length >= 12 && [/[a-z]/, /[A-Z]/, /\d/].filter((r) => r.test(v)).length >= 2;
  if (quoted) return v.length >= 3;
  if (v.length >= 20) return true;
  // a bare word is a code identifier (password = password), except on an env-file line (DB_PASSWORD=postgres)
  if (!envLine && /^[A-Za-z_]+$/.test(v)) return false;
  return v.length >= 4;
}

/**
 * The value after an assignment, as 4 groups: "double", 'single', \"JSON-escaped\" or bare (it stops at a quote,
 * backslash, whitespace, `,;&|<>(){}[]` or a backtick, so it never takes a quote or an escape apart).
 */
const VALUE = String.raw`(?:"((?:[^"\\\r\n]|\\[^\r\n]){0,1024})"|'((?:[^'\\\r\n]|\\[^\r\n]){0,1024})'|\\"((?:[^"\\]|\\[^"]){0,1024})\\"|([^\s"'\x60\\,;&|<>(){}\[\]]{1,1024}))`;
/** The separator after a key, as 1 group: an optional (escaped) closing quote, then = : := => (not ::). */
const SEP = String.raw`((?:\\?["'])?\s{0,8}(?::=|=>|=|:(?!:))\s{0,8})`;

/** The replacement of an assignment: `head` is kept, the value (one of the four VALUE groups) is checked by `ok`. */
function assignment(head: string, dq: string | undefined, sq: string | undefined, jq: string | undefined, bare: string | undefined, after: string, ok: (v: string, quoted: boolean) => boolean): string | undefined {
  if (dq !== undefined) return ok(dq, true) ? `${head}"${REDACTED}"` : undefined;
  if (sq !== undefined) return ok(sq, true) ? `${head}'${REDACTED}'` : undefined;
  if (jq !== undefined) return ok(jq, true) ? `${head}\\"${REDACTED}\\"` : undefined;
  // a bare value followed by ( or [ is a call or an index: code
  if (bare !== undefined && !/^[(\[]/.test(after)) return ok(bare, false) ? `${head}${REDACTED}` : undefined;
  return undefined;
}

/** Key names (their last word) that name a secret, case-insensitive. */
const KEY_WORDS = [
  ci('pass') + `(?:${ci('word')}|${ci('wd')}|${ci('phrase')})`,
  ci('pwd'),
  ci('secret') + `(?:[_-]?(?:${ci('access')}[_-]?)?${ci('key')})?`,
  ci('client') + `[_-]?` + ci('secret'),
  ci('api') + `[_-]?` + ci('key'),
  `(?:${['private', 'access', 'signing', 'encryption', 'master', 'license'].map(ci).join('|')})[_-]?${ci('key')}`,
  `(?:${['auth', 'access', 'refresh', 'session', 'id', 'bearer', 'api', 'app', 'bot', 'oauth', 'csrf', 'xsrf'].map(ci).join('|')})?[_-]?${ci('token')}`,
  ci('credential') + `[sS]?`,
  ci('auth'),
].join('|');

/** Upper-case env keys: words that make a key secret, and last words that make it metadata about one. */
const ENV_SECRET_WORD = /^(?:SECRET|SECRETS|PASSWORD|PASSWD|PASSPHRASE|PWD|TOKEN|CREDENTIAL|CREDENTIALS|APIKEY)$/;
const ENV_META_LAST = /^(?:FILE|PATH|URL|URI|ID|IDS|NAME|TYPE|TTL|EXPIRY|EXPIRES|EXPIRATION|AT|LENGTH|LEN|SIZE|DIR|ENDPOINT|HOST|PORT|HEADER|ENABLED|DISABLED|COUNT|MODE|LIMIT|TIMEOUT|VERSION|ALGORITHM|ALG|FORMAT|PREFIX|ENV|VAR|FIELD|KIND|REGION|LIFETIME|MAX|MIN|REQUIRED|HASH|SALT|ROUNDS|POLICY|SCOPE|SCOPES)$/;
const ENV_NOT_SECRET = /^(?:PUBLIC|PUBLISHABLE|SORT|PARTITION|PRIMARY|FOREIGN|CACHE|ROUTING|HOT|SHORTCUT|LOOKUP|IDEMPOTENCY|MAP|GROUP|DEDUP)$/;
function envSecretKey(key: string): boolean {
  const words = key.split('_').filter(Boolean);
  const last = words[words.length - 1] ?? '';
  if (!words.length || ENV_META_LAST.test(last) || words.some((w) => ENV_NOT_SECRET.test(w))) return false;
  return words.some((w) => ENV_SECRET_WORD.test(w)) || (words.length > 1 && (last === 'KEY' || last === 'KEYS' || last === 'AUTH' || last === 'PASS'));
}

/** before `://`: a scheme (the lookahead first, so the lookbehind runs only at a `://`) */
const SCHEME_BEFORE = String.raw`(?=:\/\/)(?<=\b[A-Za-z][A-Za-z0-9+.-]{0,30})`;
const PEM_HEAD = String.raw`-{3,}\s{0,4}BEGIN\s{1,4}(?:[A-Z0-9]+\s{1,4}){0,6}PRIVATE\s{1,4}KEY(?:\s{1,4}[A-Z0-9]+){0,3}\s{0,4}-{3,}`;
const PEM_TAIL = String.raw`-{3,}\s{0,4}END\s{1,4}(?:[A-Z0-9]+\s{1,4}){0,6}PRIVATE\s{1,4}KEY(?:\s{1,4}[A-Z0-9]+){0,3}\s{0,4}-{3,}`;
/** a line break, real or JSON-escaped */
const NL = String.raw`(?:\r?\n|\\r\\n|\\n)`;

const SECRET_SHAPES: SecretShape[] = [
  // a whole private-key block (also inside a JSON string: no quote, and no other `---` line, in between), or a header with the key lines that follow it (a cut-off block)
  { what: 'a private key', literal: true, re: new RegExp(String.raw`${PEM_HEAD}(?:(?:[^"-]|-(?!--)){0,16384}?${PEM_TAIL}|(?:${NL}(?:[A-Za-z][\w-]{0,40}: [^\r\n\\"]{0,200}|[A-Za-z0-9+/=]{16,128}))*(?:${NL}[A-Za-z0-9+/=]{1,128})?)`, 'gi') },
  { what: 'a private key', literal: true, re: /\bPuTTY-User-Key-File-\d+\s*:|\bAGE-SECRET-KEY-1[0-9A-Z]{20,}/g },
  { what: 'a private key', literal: false, re: new RegExp(String.raw`(Private-Lines:\s*\d+)((?:${NL}[A-Za-z0-9+/=]{1,128})+)`, 'g'), redact: (_m, head: string) => `${head} ${REDACTED}` },
  { what: 'an AWS access key id', literal: true, re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { what: 'an AWS secret access key', literal: true, re: /\b(aws_secret_access_key(?:\\?["'])?\s*[=:]\s*(?:\\?["'])?)[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+])/gi, redact: (_m, head: string) => `${head}${REDACTED}` },
  { what: 'a JSON Web Token', literal: true, re: /\beyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{10,}/g },
  { what: 'a GitHub token', literal: true, re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/g },
  { what: 'a GitLab token', literal: true, re: /\bgl(?:pat|dt|rt|ptt|cbt|soat|ft|imt|agent)-[A-Za-z0-9_-]{20,}/g },
  { what: 'a Slack token', literal: true, re: /\bxox[abposr]-[A-Za-z0-9-]{10,}|\bxapp-\d-[A-Za-z0-9-]{10,}/g },
  { what: 'a Google API key', literal: true, re: /\bAIza[0-9A-Za-z_-]{30,}|\bGOCSPX-[A-Za-z0-9_-]{20,}|\bya29\.[0-9A-Za-z_-]{20,}/g },
  { what: 'a Stripe key', literal: true, re: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{20,}|\bwhsec_[A-Za-z0-9]{24,}/g },
  { what: 'an API secret key', literal: true, re: /\bsk-[A-Za-z0-9_-]{16,}\b/g },
  { what: 'an npm token', literal: true, re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { what: 'an API secret key', literal: true, re: /\bgsk_[A-Za-z0-9]{20,}|\bhf_[A-Za-z0-9]{30,}\b|\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/g },
  { what: 'an Azure client secret', literal: false, re: /(?<![A-Za-z0-9_~.-])[A-Za-z0-9_~.-]{3}\dQ~[A-Za-z0-9_~.-]{31,34}(?![A-Za-z0-9_~.-])/g },
  { what: 'a Slack webhook', literal: false, re: /(hooks\.slack\.com\/(?:services|workflows|triggers)\/)[A-Za-z0-9_/-]{20,}/g, redact: (_m, head: string) => `${head}${REDACTED}` },
  // context: the value of an Authorization header (any scheme), a Bearer token anywhere
  {
    what: 'an Authorization header',
    literal: false,
    re: new RegExp(String.raw`(\b(?:${ci('proxy')}-)?${ci('authorization')}(?:\\?["'])?\s{0,8}[:=]\s{0,8}(?:\\?["'])?)(?:(${['bearer', 'basic', 'token', 'bot', 'digest', 'negotiate', 'apikey', 'sso-key'].map(ci).join('|')})(\s+))?([^\s"'\\,;]{6,2048})`, 'g'),
    redact: (m, head: string, scheme: string | undefined, sp: string | undefined, v: string) => {
      const ok = scheme ? v.length >= 8 && !REFERENCE.test(v) && !PLACEHOLDER.test(v) && !v.includes(REDACTED) : secretValue(v, false, true);
      return ok ? `${head}${scheme ?? ''}${sp ?? ''}${REDACTED}` : m;
    },
  },
  { what: 'a bearer token', literal: false, re: /\b([Bb]earer|BEARER)(\s+)([A-Za-z0-9._~+/=-]{16,2048})/g, redact: (m, b: string, sp: string, v: string) => (/\d/.test(v) ? `${b}${sp}${REDACTED}` : m) },
  // context: a URL's password (scheme://user:PASS@host, DSNs), or a token as its user (https://TOKEN@host)
  { what: 'a URL password', literal: false, re: new RegExp(String.raw`${SCHEME_BEFORE}(:\/\/[^\s:@/?#"'<>\\]{0,256}:)([^\s@/?#"'<>\\]{1,256})(?=@)`, 'g'), redact: (m, head: string, v: string) => (!REFERENCE.test(v) && !PLACEHOLDER.test(v) && !/^(?:pass|pw|pwd)$/i.test(v) ? `${head}${REDACTED}` : m) },
  { what: 'a URL token', literal: false, re: new RegExp(String.raw`${SCHEME_BEFORE}(:\/\/)([A-Za-z0-9_-]{20,256})(?=@)`, 'g'), redact: (m, head: string, v: string) => (/\d/.test(v) && /[A-Za-z]/.test(v) ? `${head}${REDACTED}` : m) },
  // context: Azure connection strings and SAS URLs
  { what: 'an Azure key', literal: false, re: /\b((?:AccountKey|SharedAccessKey|SharedAccessSignature)=)[^;\s"'\\]{16,1024}/g, redact: (_m, head: string) => `${head}${REDACTED}` },
  { what: 'a SAS signature', literal: false, re: /([?&]sig=)[A-Za-z0-9%+/=]{16,512}/g, redact: (_m, head: string) => `${head}${REDACTED}` },
  // context: password= / secret: / api_key = / …_token: assignments (the key ENDS in the secret word: password_hash is not one)
  {
    what: 'a secret assignment',
    literal: false,
    re: new RegExp(String.raw`(?:(?<![A-Za-z0-9])|(?<=[a-z0-9])(?=[A-Z]))(${KEY_WORDS})${SEP}${VALUE}`, 'g'),
    redact: (m: string, key: string, sep: string, dq: string | undefined, sq: string | undefined, jq: string | undefined, bare: string | undefined, offset: number, all: string) => {
      const k = key.toLowerCase().replace(/[_-]/g, '');
      const weak = k === 'token' || k === 'auth' || k === 'credential' || k === 'credentials';
      const after = all.slice(offset + m.length, offset + m.length + 1);
      // `pwd: /home/me/project` is the working directory
      const ok = (v: string, quoted: boolean) => !(k === 'pwd' && /^(?:~|\.{1,2})?\//.test(v)) && secretValue(v, quoted, weak);
      return assignment(key + sep, dq, sq, jq, bare, after, ok) ?? m;
    },
  },
  // context: KEY=value / KEY: value with an upper-case key that names a secret (env files, compose files, CI logs)
  {
    what: 'a secret environment variable',
    literal: false,
    re: new RegExp(String.raw`(?<![\w.$-])((?:export\s+)?)([A-Z][A-Z0-9_]{1,80})${SEP}${VALUE}`, 'g'),
    redact: (m: string, exp: string, key: string, sep: string, dq: string | undefined, sq: string | undefined, jq: string | undefined, bare: string | undefined, offset: number, all: string) => {
      if (!envSecretKey(key)) return m;
      const lineStart = all.lastIndexOf('\n', offset - 1) + 1;
      const envLine = /^\s*$/.test(all.slice(lineStart, offset));
      const after = all.slice(offset + m.length, offset + m.length + 1);
      return assignment(exp + key + sep, dq, sq, jq, bare, after, (v, quoted) => secretValue(v, quoted, false, envLine)) ?? m;
    },
  },
];

/** Redact things that look like credentials (SECRET_SHAPES) and the `extra` known values, before they reach logs, journals, telemetry or output. */
export function redactSecrets(s: string, extra: string[] = []): string {
  let out = s;
  for (const shape of SECRET_SHAPES) {
    shape.re.lastIndex = 0;
    out = shape.redact ? out.replace(shape.re, shape.redact) : out.replace(shape.re, REDACTED);
  }
  for (const e of extra) if (e && e.length >= 8) out = out.split(e).join(REDACTED);
  return out;
}

/**
 * T337/T461: the kind of self-identifying credential `text` carries literally ("a GitHub token" …), or null. The
 * approver's check, on the same catalogue as the redaction, but only its `literal` shapes: a context shape such as
 * `password=…` in a command line is redacted from records, not treated as a credential being sent.
 */
export function secretLiteralKind(text: string): string | null {
  for (const shape of SECRET_SHAPES) {
    if (!shape.literal) continue;
    shape.re.lastIndex = 0;
    for (const m of text.matchAll(shape.re)) {
      if (!shape.redact || shape.redact(m[0], ...m.slice(1), m.index, text) !== m[0]) return shape.what;
    }
  }
  return null;
}
