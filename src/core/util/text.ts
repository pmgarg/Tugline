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
 * chain (`password = self.password`), a call (`password = getpass()`) or a short number is kept (T461 round 4: a bare
 * word is an identifier only in code context, see literalContext: `password=letmein`, `passwd: letmein` and the
 * connection-string forms are values); keys that only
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
// secret://… is Tugline's own secret reference (and op://… 1Password's): a name for a secret, never the secret itself
// a YAML tag that resolves the value elsewhere (`!Ref DbPassword`, `!Sub …`, `!secret db_pw`, `!vault |`) is one too
const REFERENCE = /^\$|\$\{|\$\(|\{\{|^<[^>]*>?$|^%[\w.]+%$|^(?:process\.env|import\.meta\.env|os\.environ|os\.getenv|getenv|env\.|secrets\.|vars\.)|^(?:secret|op):\/\/|^![A-Za-z][\w:]*$/i;
const PLACEHOLDER = /^(?:x{3,}|\*{3,}.*|\.{3}|…|null|nil|none|undefined|true|false|yes|no|on|off|empty|required|optional|changeme|change[_-]?me|password|passwd|passphrase|secret|token|redacted|example|placeholder|dummy|your[\w-]*|my[_-]?(?:password|secret|token|key)|\[.*)$/i;
const TYPE_NAME = /^(?:str|string|int|integer|number|float|double|bool|boolean|bytes|any|object|unknown|never|void|char|secretstr|optional|buffer|string\[\])$/i;
const MEMBER_CHAIN = /^[A-Za-z_$][\w$]*(?:(?:\.|->|::)[A-Za-z_$][\w$]*)+$/;

/**
 * Is `v` (an assignment's value) a plausible literal secret? `weak`: the key is only a hint (token, auth, credentials).
 * `literal`: the assignment is written where a bare word IS a value, not code (see literalContext): there a one-word
 * password (`password=letmein`) is a secret; elsewhere (`user.password = hashedPassword`) a bare word is an identifier.
 */
function secretValue(v: string, quoted: boolean, weak: boolean, literal = false): boolean {
  if (!v || v.includes(REDACTED) || REFERENCE.test(v) || PLACEHOLDER.test(v) || TYPE_NAME.test(v)) return false;
  if (/^\d{1,7}$/.test(v)) return false; // a count, a port, a flag
  if (MEMBER_CHAIN.test(v) && !/\d/.test(v)) return false; // self.password, config.db.secret
  if (weak) return v.length >= 12 && [/[a-z]/, /[A-Z]/, /\d/].filter((r) => r.test(v)).length >= 2;
  if (quoted) return v.length >= 3;
  if (v.length >= 20) return true;
  // a bare word is a code identifier (password = password), except where it can only be a value
  if (!literal && /^[A-Za-z_]+$/.test(v)) return false;
  return v.length >= 4;
}

/**
 * T461 round 4 (v18-security-4): where a bare word after a secret-named key is a VALUE (redacted) rather than code.
 *
 * Code context, kept: the value is a reference (`$VAR`, `${…}`, `process.env.X`, `secret://…`), a member chain
 * (`self.password`, `this.cfg.pw`), a call or an index (`getpass()`, `getpass.getpass()`, `tokens[i]`, `Optional[str]`),
 * a type (`password: str`), a placeholder (`changeme`, `<password>`, `***`), or it goes on as an expression on the same
 * line (`password: isProd ? a : b`, `x = pw + salt`: the next character after it is one of `( [ { } ) ? + * / % ! =`).
 *
 * Literal context, redacted: `key=value` written with no space around `=` (an env/properties/INI/query/CLI-option
 * assignment: `password=letmein`, `spring.datasource.password=letmein`, `wget --http-password=letmein`, the libpq
 * conninfo `user=me password=letmein host=db`, the ADO.NET/ODBC `Password=letmein;`), or a key at the start of its
 * line (YAML `passwd: letmein`, INI `password = letmein`, a properties line), unless the value is code as above.
 * Anywhere else (`user.password = hashedPassword`, `const password = input;`) a bare word stays an identifier.
 */
function literalContext(all: string, keyOffset: number, sep: string, value: string, valueEnd: number): boolean {
  const next = all.slice(valueEnd, valueEnd + 72);
  // an expression goes on (`? :`, an operator, a call or index, an object entry's comma), or a keyword starts a call
  // (`password = await prompt()`, `= new Secret(…)`)
  if (/^[ \t]{0,8}[(\[{})?+*/%!=,]/.test(next) || /^[ \t]{1,8}[A-Za-z_$][\w$.]{0,40}[ \t]{0,4}\(/.test(next)) return false;
  if (/^(?:\\?["'])?=$/.test(sep)) return true;
  // T598: an HTTP header given on a command line (`curl -H "X-API-Key: v"`, `--header 'PRIVATE-TOKEN: v'`): the header
  // value is never code
  if (/:/.test(sep) && HEADER_OPTION.test(all.slice(Math.max(0, keyOffset - 96), keyOffset))) return true;
  // T598: a `key = value` line inside an INI section (.pypirc, .s3cfg, ~/.aws/credentials, .gitconfig-like files): a
  // setting, not a statement, so an identifier-shaped value is the value
  if (/=/.test(sep) && lineHead(all, keyOffset) && inIniSection(all, keyOffset)) return true;
  // `a.b.secret: v` (a properties/YAML-ish path at the line start) is config; `user.password = v` is a member assignment
  const path = /:(?!=)/.test(sep) ? (/[\w.-]{1,128}$/.exec(all.slice(Math.max(0, keyOffset - 128), keyOffset))?.[0].length ?? 0) : 0;
  if (!lineHead(all, keyOffset - path)) return false;
  // a spaced `key = value` line is also a statement in Python/Ruby/shell-less code: there an identifier-shaped value
  // (snake_case or camelCase: `password = hashed_pw`, `secret = derivedKey`) is a variable; a one-word value is not
  return !(/=/.test(sep) && /\s/.test(sep) && /[a-z0-9]_[A-Za-z]|[a-z][A-Z]/.test(value));
}

/** T461 round 4: a multi-word value that names its own key word (`passphrase: Passphrase for the key`) describes the field: it is not the secret. */
function describesKey(key: string, phrase: string): boolean {
  const stem = key.toLowerCase().replace(/[_-]/g, '').replace(/(?:word|wd|phrase)$/, '');
  return new RegExp(String.raw`(?:^|[^a-z])(?:${stem}(?:word|wd|phrase)?|secret|key|credentials?)(?:[^a-z]|$)`, 'i').test(phrase);
}

/**
 * T461 round 3: a value that is only scheme or mode words (`auth: oauth2-client-credentials`, `credentials: aws-iam`,
 * `token: bearer-header`) names how to authenticate, not a credential. Split on - _ . / :, every part a known word
 * (a version number allowed: oauth2, sigv4, saml2).
 */
const SCHEME_WORDS = new Set(
  (
    'basic bearer digest negotiate ntlm kerberos gssapi spnego oauth oidc openid saml ldap ldaps sso mtls tls ssl x509 cert certificate ' +
    'jwt jws jwe hmac sigv aws iam gcp gke azure entra ad aad msi github gitlab google microsoft okta auth0 keycloak cognito vault ' +
    'client credentials credential grant code authorization authorize implicit password device refresh access id token tokens key keys api apikey ' +
    'user username service account workload managed identity federated assumed role web app application public private shared secret secrets ' +
    'header headers query cookie cookies session form body param params none anonymous anon default env environment file files keychain keyring ' +
    'helper store cache local remote static dynamic auto manual interactive browser cli pkce flow s2s m2m machine instance metadata profile chain ' +
    'required optional enabled disabled true false on off yes no plain login sasl scram sha md cram external http https'
  ).split(' '),
);
function schemeWords(v: string): boolean {
  return v
    .toLowerCase()
    .split(/[-_./:]/)
    .every((p) => p !== '' && (SCHEME_WORDS.has(p) || SCHEME_WORDS.has(p.replace(/\d{1,3}$/, ''))));
}

/**
 * T461 round 3: an `sk-` key body (OpenAI sk-…/sk-proj-…/sk-svcacct-…, Anthropic sk-ant-api03-…, DeepSeek hex, OpenRouter
 * sk-or-v1-…): a piece (between - and _) of 16+ characters with letters and at least two digits, or a body of 40+ with
 * letters and 3+ digits. Words and dashes (sk-fading-circle, sk-react-native-…) are not a key.
 */
function keyShaped(body: string): boolean {
  if (body.length < 16) return false;
  const digits = (s: string) => (s.match(/\d/g) ?? []).length;
  if (body.length >= 40 && digits(body) >= 3 && /[A-Za-z]/.test(body)) return true;
  return body.split(/[-_]/).some((p) => p.length >= 16 && /[A-Za-z]/.test(p) && digits(p) >= 2);
}

/**
 * T461 round 3: the command a match at `offset` belongs to: the text before it back to the last line break, `;`, `|`
 * or `&`, at most 400 characters (bounded, so a dense input stays linear).
 */
function commandBefore(all: string, offset: number): string {
  const s = all.slice(Math.max(0, offset - 400), offset);
  const esc = s.lastIndexOf('\\n');
  const cut = Math.max(s.lastIndexOf('\n') + 1, esc >= 0 ? esc + 2 : 0, s.lastIndexOf(';') + 1, s.lastIndexOf('|') + 1, s.lastIndexOf('&') + 1);
  return s.slice(cut);
}
const MYSQL_CMD = /(?:^|[\s/"'])(?:mysql|mariadb|mysqldump|mysqladmin|mysqlimport|mysqlcheck|mysqlshow|mysqlpump|mysqlsh|mariadb-dump|mariadb-admin)(?:\s|$)/;
/**
 * T461 round 4: a registry login command (docker/podman/… login): the program, then a `login` word after it. Two
 * single scans (the old `prog\s(?:[^\n]*\s)?login` backtracked over the whole window from every program word: dense
 * `docker -p ` took ~2 s/MB).
 */
const LOGIN_PROG = /(?:^|[\s/"'])(?:docker|podman|nerdctl|buildah|skopeo|oras|crane|helm|finch)\s/;
function loginCmd(cmd: string): boolean {
  const m = LOGIN_PROG.exec(cmd);
  return !!m && /\slogin(?:\s|$)/.test(cmd.slice(m.index + m[0].length - 1));
}
const SSHPASS_CMD = /(?:^|[\s/"'])sshpass(?:\s|$)/;
const CURL_CMD = /(?:^|[\s/"'])curl(?:\s|$)/;
/** a command-line password value: a literal (not a reference, a placeholder or an option), 3+ characters */
const cliSecret = (v: string) => !v.startsWith('-') && secretValue(v, true, false);

/**
 * The value after an assignment, as 4 groups: "double", 'single', \"JSON-escaped\" or bare (it stops at a quote,
 * backslash, whitespace, `,;&|<>(){}[]` or a backtick, so it never takes a quote or an escape apart).
 */
const VALUE = String.raw`(?:"((?:[^"\\\r\n]|\\[^\r\n]){0,1024})"|'((?:[^'\\\r\n]|\\[^\r\n]){0,1024})'|\\"((?:[^"\\]|\\[^"]){0,1024})\\"|([^\s"'\x60\\,;&|<>(){}\[\]]{1,1024}))`;
/**
 * T461 round 3: more words of an unquoted value, as 1 group: each after a space or a tab, up to 16, and only when they run
 * to the end of the line or to a closing quote (a passphrase; code has an operator, a bracket or a comma on the way).
 */
const MORE_WORDS = String.raw`((?:[ \t]{1,4}[^\s"'\x60\\,;&|<>(){}\[\]=?:#]{1,256}){1,16}(?=[ \t]{0,8}(?:[\r\n"']|\\[nr"]|$)))?`;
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
  // T461 last review: `default_pass`, `imap_pass`, `ansible_become_pass`, Tomcat `keystorePass` (the word alone, at a
  // `_`/`-`/camelCase boundary: bypass, compass are not keys), wpa_supplicant `psk`, kubeconfig `client-key-data` /
  // `client-certificate-data`
  ci('pass'),
  ci('psk'),
  `${ci('client')}[_-]?(?:${ci('key')}|${ci('certificate')})[_-]?${ci('data')}`,
].join('|');

/** T461 final review: a name (an XML element, a key="…" attribute) that ENDS in a secret word, at a word or camelCase boundary. */
const SECRET_KEY_END = new RegExp(String.raw`(?:^|[^A-Za-z0-9]|(?<=[a-z0-9])(?=[A-Z]))(${KEY_WORDS})$`);
/** the key of a `<entry key="db.password">` element */
const XML_KEY_ATTR = /(?<![\w-])(key|name)\s{0,4}=\s{0,4}["']([^"'<>]{1,128})["']/i;
/** a key whose word is only a hint (token, auth, credentials): its value must look generated */
function weakKey(key: string): boolean {
  const k = SECRET_KEY_END.exec(key)?.[1]?.toLowerCase().replace(/[_-]/g, '') ?? '';
  return k === 'token' || k === 'auth' || k === 'credential' || k === 'credentials';
}
/** SQL that sets a password with `PASSWORD 'v'`: CREATE/ALTER USER|ROLE|LOGIN|GROUP …, or WITH / ENCRYPTED just before */
const SQL_PASSWORD_BEFORE = /\b(?:create|alter)\s{1,8}(?:user|role|login|group)\b|\b(?:with|encrypted|unencrypted)\s{1,8}$/i;
/**
 * The .netrc-like context of a `password` word (T461 last review: it needs the file's context, not two words of prose).
 * The tokens before it, read back as `keyword value` pairs, must reach an entry's anchor: `machine h` / `default`
 * (.netrc), `poll h` / `skip h` / `defaults` (fetchmailrc), `account a` / `defaults` (msmtprc); every pair on the way
 * is a keyword of those files (`login u`, `user "u"`, `host h`, `protocol imap`, `port 587`, `auth on` …). Prose
 * ("Enter the machine name, then the login and password fields.") breaks the chain at its first ordinary word.
 */
const NETRC_PAIR_KEYS = new Set(['login', 'account', 'port', 'password', 'user', 'username', 'host', 'from', 'protocol', 'proto', 'service', 'auth', 'via', 'timeout', 'aka', 'interface', 'tls', 'tls_starttls', 'tls_trust_file', 'tls_certcheck', 'tls_fingerprint', 'domain', 'logfile', 'syslog', 'principal', 'sslproto', 'sslcertck', 'folder', 'is', 'here', 'there']);
function netrcBefore(all: string, offset: number): boolean {
  const before = all.slice(Math.max(0, offset - 400), offset);
  if (!/\s$/.test(before)) return false;
  const t = before.split(/\s+/).filter(Boolean).slice(-24);
  for (let i = t.length - 1; i >= 0; ) {
    const w = t[i]!.toLowerCase();
    if (w === 'default' || w === 'defaults') return true;
    if (i < 1) return false;
    const key = t[i - 1]!.toLowerCase();
    if (key === 'machine' || key === 'poll' || key === 'skip' || (key === 'account' && i - 2 < 0)) return true;
    if (key === 'account' && !NETRC_PAIR_KEYS.has(t[i - 2]!.toLowerCase())) return true;
    if (!NETRC_PAIR_KEYS.has(key)) return false;
    i -= 2;
  }
  return false;
}

/** Upper-case env keys: words that make a key secret, and last words that make it metadata about one. */
const ENV_SECRET_WORD = /^(?:SECRET|SECRETS|PASSWORD|PASSWD|PASSPHRASE|PWD|TOKEN|CREDENTIAL|CREDENTIALS|APIKEY)$/;
const ENV_META_LAST = /^(?:FILE|PATH|URL|URI|ID|IDS|NAME|TYPE|TTL|EXPIRY|EXPIRES|EXPIRATION|AT|LENGTH|LEN|SIZE|DIR|ENDPOINT|HOST|PORT|HEADER|ENABLED|DISABLED|COUNT|MODE|LIMIT|TIMEOUT|VERSION|ALGORITHM|ALG|FORMAT|PREFIX|ENV|VAR|FIELD|KIND|REGION|LIFETIME|MAX|MIN|REQUIRED|HASH|SALT|ROUNDS|POLICY|SCOPE|SCOPES)$/;
const ENV_NOT_SECRET = /^(?:PUBLIC|PUBLISHABLE|SORT|PARTITION|PRIMARY|FOREIGN|CACHE|ROUTING|HOT|SHORTCUT|LOOKUP|IDEMPOTENCY|MAP|GROUP|DEDUP)$/;
function envSecretKey(key: string): boolean {
  const words = key.split('_').filter(Boolean);
  const last = words[words.length - 1] ?? '';
  if (!words.length || ENV_META_LAST.test(last) || words.some((w) => ENV_NOT_SECRET.test(w))) return false;
  return words.some((w) => ENV_SECRET_WORD.test(w) || ENV_SECRET_SUFFIX.test(w)) || (words.length > 1 && (last === 'KEY' || last === 'KEYS' || last === 'AUTH' || last === 'PASS')) || ENV_LAST_SUFFIX.test(last);
}
/**
 * T461 round 3: a word that ENDS in a secret word names one too (PGPASSWORD, MYSQL_PWD's DBPWD, NPMTOKEN, JWTSECRET),
 * and a last word ending in PASS or KEY after a prefix that makes it a credential (PGPASS, SMTPPASS, APIKEY, SECRETKEY;
 * not BYPASS, COMPASS, HOTKEY, PUBKEY, MONKEY).
 */
const ENV_SECRET_SUFFIX = /^[A-Z0-9]{1,40}(?:PASSWORD|PASSWD|PASSPHRASE|TOKEN|SECRET|PWD)$/;
const ENV_LAST_SUFFIX = /^(?:(?![A-Z]*(?:BY|COM|SUR|TRES|OVER|UNDER|MULTI|ENCOM|ONE|TWO|FIRST|SECOND|SINGLE)PASS$)[A-Z0-9]{1,40}PASS|[A-Z0-9]{0,20}(?:API|SECRET|ACCESS|PRIVATE|MASTER|LICENSE|SIGNING|ENCRYPTION|AUTH|SESSION|CLIENT|SERVICE|ADMIN|DEPLOY)KEY)$/;

/** before `://`: a scheme (the lookahead first, so the lookbehind runs only at a `://`) */
const SCHEME_BEFORE = String.raw`(?=:\/\/)(?<=\b[A-Za-z][A-Za-z0-9+.-]{0,30})`;
// T461 round 3: the leading dash run starts only at the FIRST dash of a run ((?<!-)): `-{3,}` tried at every dash of a
// long run made every redaction quadratic (40 kB of dashes 4.6 s, 160 kB never finished); words are bounded
const PEM_HEAD = String.raw`(?<!-)-{3,}\s{0,4}BEGIN\s{1,4}(?:[A-Z0-9]{1,24}\s{1,4}){0,6}PRIVATE\s{1,4}KEY(?:\s{1,4}[A-Z0-9]{1,24}){0,3}\s{0,4}-{3,}`;
const PEM_TAIL = String.raw`-{3,}\s{0,4}END\s{1,4}(?:[A-Z0-9]{1,24}\s{1,4}){0,6}PRIVATE\s{1,4}KEY(?:\s{1,4}[A-Z0-9]{1,24}){0,3}\s{0,4}-{3,}`;
/** a line break, real or JSON-escaped */
const NL = String.raw`(?:\r?\n|\\r\\n|\\n)`;

const SECRET_SHAPES: SecretShape[] = [
  // a whole private-key block (also inside a JSON string: no quote, and no other `---` line, in between), or a header with the key lines that follow it (a cut-off block)
  { what: 'a private key', literal: true, re: new RegExp(String.raw`${PEM_HEAD}(?:(?:[^"-]|-(?!--)){0,16384}?${PEM_TAIL}|(?:${NL}(?:[A-Za-z][\w-]{0,40}: [^\r\n\\"]{0,200}|[A-Za-z0-9+/=]{16,128}))*(?:${NL}[A-Za-z0-9+/=]{1,128})?)`, 'gi') },
  { what: 'a private key', literal: true, re: /\bPuTTY-User-Key-File-\d{1,4}\s{0,8}:|(?<![\w-])AGE-SECRET-KEY-1[0-9A-Z]{20,}/g },
  { what: 'a private key', literal: false, re: new RegExp(String.raw`(Private-Lines:\s{0,8}\d{1,6})((?:${NL}[A-Za-z0-9+/=]{1,128})+)`, 'g'), redact: (_m, head: string) => `${head} ${REDACTED}` },
  { what: 'an AWS access key id', literal: true, re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { what: 'an AWS secret access key', literal: true, re: /\b(aws_secret_access_key(?:\\?["'])?\s{0,8}[=:]\s{0,8}(?:\\?["'])?)[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+])/gi, redact: (_m, head: string) => `${head}${REDACTED}` },
  { what: 'a JSON Web Token', literal: true, re: /(?<![\w-])eyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{10,}/g },
  { what: 'a GitHub token', literal: true, re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/g },
  { what: 'a GitLab token', literal: true, re: /(?<![\w-])gl(?:pat|dt|rt|ptt|cbt|soat|ft|imt|agent)-[A-Za-z0-9_-]{20,}/g },
  { what: 'a Slack token', literal: true, re: /(?<![\w-])xox[abposr]-[A-Za-z0-9-]{10,}|(?<![\w-])xapp-\d-[A-Za-z0-9-]{10,}/g },
  { what: 'a Google API key', literal: true, re: /(?<![\w-])AIza[0-9A-Za-z_-]{30,}|(?<![\w-])GOCSPX-[A-Za-z0-9_-]{20,}|(?<![\w.-])ya29\.[0-9A-Za-z_-]{20,}/g },
  { what: 'a Stripe key', literal: true, re: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{20,}|\bwhsec_[A-Za-z0-9]{24,}/g },
  // T461 round 3: `sk-` and a key-shaped body (a run of 16+ with letters and digits: OpenAI, Anthropic, DeepSeek, OpenRouter
  // keys), not any 16 letters and dashes (SpinKit CSS classes sk-fading-circle, npm package names)
  { what: 'an API secret key', literal: true, re: /(?<![\w-])sk-[A-Za-z0-9_-]{16,1024}/g, redact: (m) => (keyShaped(m.slice(3)) ? REDACTED : m) },
  { what: 'an npm token', literal: true, re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { what: 'an API secret key', literal: true, re: /\bgsk_[A-Za-z0-9]{20,}|\bhf_[A-Za-z0-9]{30,}\b|(?<![\w.-])SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/g },
  { what: 'an Azure client secret', literal: false, re: /(?<![A-Za-z0-9_~.-])[A-Za-z0-9_~.-]{3}\dQ~[A-Za-z0-9_~.-]{31,34}(?![A-Za-z0-9_~.-])/g },
  { what: 'a Slack webhook', literal: false, re: /(hooks\.slack\.com\/(?:services|workflows|triggers)\/)[A-Za-z0-9_/-]{20,}/g, redact: (_m, head: string) => `${head}${REDACTED}` },
  // context: the value of an Authorization header (any scheme), a Bearer token anywhere
  {
    what: 'an Authorization header',
    literal: false,
    re: new RegExp(String.raw`(\b(?:${ci('proxy')}-)?${ci('authorization')}(?:\\?["'])?\s{0,8}[:=]\s{0,8}(?:\\?["'])?)(?:(${['bearer', 'basic', 'token', 'bot', 'digest', 'negotiate', 'apikey', 'sso-key'].map(ci).join('|')})(\s{1,8}))?([^\s"'\\,;]{6,2048})`, 'g'),
    redact: (m, head: string, scheme: string | undefined, sp: string | undefined, v: string) => {
      const ok = scheme ? v.length >= 8 && !REFERENCE.test(v) && !PLACEHOLDER.test(v) && !v.includes(REDACTED) : secretValue(v, false, true) && !schemeWords(v);
      return ok ? `${head}${scheme ?? ''}${sp ?? ''}${REDACTED}` : m;
    },
  },
  { what: 'a bearer token', literal: false, re: /\b([Bb]earer|BEARER)(\s{1,8})([A-Za-z0-9._~+/=-]{16,2048})/g, redact: (m, b: string, sp: string, v: string) => (/\d/.test(v) ? `${b}${sp}${REDACTED}` : m) },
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
    re: new RegExp(String.raw`(?:(?<![A-Za-z0-9])|(?<=[a-z0-9])(?=[A-Z]))(${KEY_WORDS})${SEP}${VALUE}${MORE_WORDS}`, 'g'),
    redact: (m: string, key: string, sep: string, dq: string | undefined, sq: string | undefined, jq: string | undefined, bare: string | undefined, more: string | undefined, offset: number, all: string) => {
      const k = key.toLowerCase().replace(/[_-]/g, '');
      const weak = k === 'token' || k === 'auth' || k === 'credential' || k === 'credentials';
      const valueEnd = offset + m.length - (more?.length ?? 0);
      const after = all.slice(valueEnd, valueEnd + 1);
      // `pwd: /home/me/project` is the working directory; `auth: oauth2-client-credentials` names a scheme
      // `secret://site/pw` is a URL scheme followed by its path, not `secret:` assigned `//site/pw`
      const scheme = sep === ':' && all.startsWith('//', offset + key.length + sep.length);
      // T461 round 4: a bare word is a value where the assignment is not code (literalContext)
      const literal = bare !== undefined && literalContext(all, offset, sep, bare, valueEnd);
      // a value that only repeats its key (`apiKey: apiKey`, object shorthand written out) names it, like a placeholder
      const self = (v: string) => v.toLowerCase().replace(/[_-]/g, '') === k;
      const ok = (v: string, quoted: boolean) => !scheme && !self(v) && !(k === 'pwd' && /^(?:~|\.{1,2})?\//.test(v)) && secretValue(v, quoted, weak, literal) && !(weak && schemeWords(v));
      // T461 round 3: a password that is a passphrase (`password: correct horse battery staple`) is the rest of the
      // line (or of the quoted string): after `password:` or on a `password = …` line of its own, when its first word
      // is not code (a type, a reference, a placeholder, a member chain)
      if (more !== undefined && bare !== undefined && /^pass(?:word|wd|phrase)$/.test(k) && (/:(?!=)/.test(sep) || lineHead(all, offset))) {
        const first = bare;
        const phrase = first + more;
        // T461 round 4: a description of the field (`passphrase: Passphrase for the key`) is kept whole
        if (describesKey(k, phrase)) return m;
        if (!REFERENCE.test(first) && !PLACEHOLDER.test(first) && !TYPE_NAME.test(first) && !(MEMBER_CHAIN.test(first) && !/\d/.test(first)) && phrase.trim().length >= 8 && !phrase.includes(REDACTED)) return `${key}${sep}${REDACTED}`;
      }
      return (assignment(key + sep, dq, sq, jq, bare, after, ok) ?? m.slice(0, m.length - (more?.length ?? 0))) + (more ?? '');
    },
  },
  // context: KEY=value / KEY: value with an upper-case key that names a secret (env files, compose files, CI logs)
  {
    what: 'a secret environment variable',
    literal: false,
    re: new RegExp(String.raw`(?<![\w.$-])((?:export\s{1,8})?)([A-Z][A-Z0-9_]{1,80})${SEP}${VALUE}`, 'g'),
    redact: (m: string, exp: string, key: string, sep: string, dq: string | undefined, sq: string | undefined, jq: string | undefined, bare: string | undefined, offset: number, all: string) => {
      if (!envSecretKey(key)) return m;
      // T461 round 3: an assignment written KEY=value (no spaces) is a shell or env assignment wherever it stands
      // (`PGPASSWORD=… psql`, `env X=… cmd`, `docker run -e X=…`): its bare word is a value, not a code identifier.
      // The line test looks back a bounded distance (an unbounded lastIndexOf per match was quadratic on one long line).
      const envLine = sep === '=' || lineHead(all, offset);
      const after = all.slice(offset + m.length, offset + m.length + 1);
      // PWD / OLDPWD (and …PWD) holding a path is the working directory
      return assignment(exp + key + sep, dq, sq, jq, bare, after, (v, quoted) => !(/PWD$/.test(key) && /^(?:~|\.{1,2})?\//.test(v)) && secretValue(v, quoted, false, envLine)) ?? m;
    },
  },
  // T461 round 3: passwords on common command lines. curl -u/--user USER:PASS; docker/podman/… login -p/--password
  // PASS; sshpass -p PASS; mysql (and its tools) -pPASS (attached: `mysql -p db` prompts, db is not a password);
  // `--password VALUE` / `--passwd VALUE` of any other program (`--password=VALUE` is an assignment above)
  {
    what: 'a command-line password',
    literal: false,
    re: /(?<![\w-])(-u[ \t]{0,8}|--user(?:[ \t]{1,8}|=))((?:\\?["'])?)([^\s:"'\\]{1,256}):([^\s"'\\]{1,256})/g,
    redact: (m: string, flag: string, q: string, user: string, pw: string, offset: number, all: string) =>
      CURL_CMD.test(commandBefore(all, offset)) && cliSecret(pw) && !REFERENCE.test(user) ? `${flag}${q}${user}:${REDACTED}` : m,
  },
  // T461 final review: XML. An element whose name ENDS in a secret word (`<password>v</password>`: Maven settings.xml,
  // Spring/Ant/Tomcat configs; CDATA too), and a key/value attribute pair whose key does (`<add key="ClearTextPassword"
  // value="v"/>`: NuGet.config/web.config; `<property name="password" value="v"/>`; `<entry key="db.password">v</entry>`).
  // The element name is matched loosely and checked in the callback (one bounded scan per `<`, no backtracking over key words)
  {
    what: 'an XML secret element',
    literal: false,
    re: /<([A-Za-z_][\w.:-]{0,63})((?:\s[^<>]{0,512})?)>(?:<!\[CDATA\[([^\]]{1,1024})\]\]>|([^<]{1,1024}))<\/\1\s{0,8}>/g,
    redact: (m: string, tag: string, attrs: string, cdata: string | undefined, text: string | undefined) => {
      const pair = !SECRET_KEY_END.test(tag) && /^\s/.test(attrs) ? XML_KEY_ATTR.exec(attrs) : null;
      const key = SECRET_KEY_END.test(tag) ? tag : pair?.[2];
      if (!key) return m;
      const v = (cdata ?? text ?? '').trim();
      if (!secretValue(v, true, weakKey(key))) return m;
      return `<${tag}${attrs}>${cdata !== undefined ? `<![CDATA[${REDACTED}]]>` : REDACTED}</${tag}>`;
    },
  },
  {
    what: 'an XML secret attribute',
    literal: false,
    re: new RegExp(String.raw`(?<![\w-])((?:${ci('key')}|${ci('name')})\s{0,4}=\s{0,4})(["'])([^"'<>\r\n]{1,128})\2([^<>]{0,256}?(?<![\w-])${ci('value')}\s{0,4}=\s{0,4})(["'])([^"'<>\r\n]{1,1024})\5`, 'g'),
    redact: (m: string, kh: string, q1: string, key: string, mid: string, q2: string, v: string) =>
      SECRET_KEY_END.test(key) && secretValue(v, true, weakKey(key)) ? `${kh}${q1}${key}${q1}${mid}${q2}${REDACTED}${q2}` : m,
  },
  {
    what: 'an XML secret attribute',
    literal: false,
    re: new RegExp(String.raw`(?<![\w-])(${ci('value')}\s{0,4}=\s{0,4})(["'])([^"'<>\r\n]{1,1024})\2([^<>]{0,256}?(?<![\w-])(?:${ci('key')}|${ci('name')})\s{0,4}=\s{0,4})(["'])([^"'<>\r\n]{1,128})\5`, 'g'),
    redact: (m: string, vh: string, q1: string, v: string, mid: string, q2: string, key: string) =>
      SECRET_KEY_END.test(key) && secretValue(v, true, weakKey(key)) ? `${vh}${q1}${REDACTED}${q1}${mid}${q2}${key}${q2}` : m,
  },
  // T461 final review: `password VALUE` with a space, in two contexts only. A .netrc entry (`machine h login u password
  // v`, `default login u password v`, also over several lines), and SQL: `CREATE|ALTER USER|ROLE|LOGIN|GROUP … [WITH]
  // [ENCRYPTED] PASSWORD 'v'` (PostgreSQL, Redshift, Snowflake …; a string literal), the context looked up in a bounded
  // window before the word. Prose (`set the password in the config`) has neither context.
  {
    what: 'a .netrc or SQL password',
    literal: false,
    re: new RegExp(String.raw`(?<![\w-])(${ci('password')}[ \t]{1,8})('((?:[^'\\\r\n]|\\.|''){1,1024})'|"((?:[^"\\\r\n]|\\.){1,1024})"|([^\s"'\x60\\,;&|<>(){}\[\]]{1,1024}))`, 'g'),
    redact: (m: string, head: string, _v: string, sq: string | undefined, dq: string | undefined, bare: string | undefined, offset: number, all: string) => {
      const netrc = /^password/.test(head) && netrcBefore(all, offset);
      const sql = (sq !== undefined || dq !== undefined) && SQL_PASSWORD_BEFORE.test(commandBefore(all, offset));
      if (!netrc && !sql) return m;
      const v = sq ?? dq ?? bare ?? '';
      if (!secretValue(v, true, false)) return m;
      return `${head}${sq !== undefined ? `'${REDACTED}'` : dq !== undefined ? `"${REDACTED}"` : REDACTED}`;
    },
  },
  // T461 final review: SQL `IDENTIFIED BY 'v'` (MySQL/MariaDB `CREATE USER … IDENTIFIED [WITH plugin] BY 'v'`, GRANT …
  // IDENTIFIED BY, Oracle `IDENTIFIED BY v` with a bare word) and `SET PASSWORD FOR u = 'v'`
  {
    what: 'an SQL password',
    literal: false,
    re: new RegExp(String.raw`(?<![\w-])(${ci('identified')}(?:[ \t]{1,8}${ci('with')}[ \t]{1,8}[\w$]{1,64})?[ \t]{1,8}${ci('by')}[ \t]{1,8}(?:${ci('password')}[ \t]{1,8})?|${ci('password')}[ \t]{1,8}${ci('for')}[ \t]{1,8}[^=;\r\n]{1,256}?=[ \t]{0,8})('((?:[^'\\\r\n]|\\.|''){1,1024})'|"((?:[^"\\\r\n]|\\.){1,1024})"|([A-Za-z0-9_#$!@%^*+~.-]{1,1024}))`, 'g'),
    redact: (m: string, head: string, _v: string, sq: string | undefined, dq: string | undefined, bare: string | undefined, offset: number, all: string) => {
      const v = sq ?? dq ?? bare ?? '';
      if (!secretValue(v, true, false)) return m;
      // a bare word only in a statement that creates or changes a user (Oracle `CREATE USER u IDENTIFIED BY tiger`), not prose
      if (bare !== undefined && !(/^identified/i.test(head) && /\b(?:create|alter)\s{1,8}user\b|\bgrant\b/i.test(commandBefore(all, offset)))) return m;
      return `${head}${sq !== undefined ? `'${REDACTED}'` : dq !== undefined ? `"${REDACTED}"` : REDACTED}`;
    },
  },
  // T461 final review: HTTP cookies (`Cookie:` request headers, `Set-Cookie:` responses, curl -v `> Cookie:` lines,
  // `-H "Cookie: …"`, JSON header maps): every cookie value of a Cookie header, the cookie value of a Set-Cookie header
  // (its attributes stay); names, references and placeholders stay
  {
    what: 'an HTTP cookie',
    literal: false,
    re: /(?<![\w-])((?:[Ss]et-)?[Cc]ookie(?:\\?["'])?[ \t]{0,8}:[ \t]{0,8}(?:\\?["'])?)([^\r\n"\\]{1,4096})/g,
    redact: (m: string, head: string, value: string) => {
      const set = /^set-/i.test(head);
      let first = true;
      const out = value.replace(/([^;=\s]{1,256})=([^;]{0,2048})/g, (pair, name: string, v: string) => {
        if (set && !first) return pair;
        first = false;
        const t = v.trim();
        return t.length >= 6 && !REFERENCE.test(t) && !PLACEHOLDER.test(t) && !t.includes(REDACTED) ? `${name}=${REDACTED}` : pair;
      });
      return out === value ? m : `${head}${out}`;
    },
  },
  {
    what: 'a command-line password',
    literal: false,
    re: new RegExp(String.raw`(?<![\w-])(--pass(?:word|wd)?(?![\w-])[ \t]{1,8}|-p[ \t]{1,8}|-p(?=[^\s-]))(?!-)${VALUE}`, 'g'),
    redact: (m: string, flag: string, dq: string | undefined, sq: string | undefined, jq: string | undefined, bare: string | undefined, offset: number, all: string) => {
      const cmd = commandBefore(all, offset);
      const mysql = MYSQL_CMD.test(cmd);
      const ok = flag.startsWith('--') ? !mysql : flag === '-p' ? mysql || SSHPASS_CMD.test(cmd) : loginCmd(cmd) || SSHPASS_CMD.test(cmd);
      if (!ok) return m;
      const after = all.slice(offset + m.length, offset + m.length + 1);
      return assignment(flag, dq, sq, jq, bare, after, (v) => cliSecret(v)) ?? m;
    },
  },
  // ---- T461/T401 last review: more file formats and command lines
  // .pgpass: `host:port:database:user:password` (port a number or *, host with a letter, a dot or *; `\:` escapes)
  {
    what: 'a .pgpass password',
    literal: false,
    re: /^((?=[^\s:#]{0,256}[A-Za-z*.])[^\s:#]{1,256}:(?:\d{1,5}|\*):[^\s:]{1,256}:[^\s:]{1,256}:)((?:[^\s:\\]|\\.){1,1024})$/gm,
    redact: (m: string, head: string, v: string) => (secretValue(v, true, false, true) && v.length >= 4 ? `${head}${REDACTED}` : m),
  },
  // PHP `define('DB_PASSWORD', 'v')` (wp-config.php: also AUTH_KEY …), when the constant's name is a secret's
  {
    what: 'a PHP secret constant',
    literal: false,
    re: /(?<![\w$>.-])(define\s{0,8}\(\s{0,8}(["'])([A-Za-z][A-Za-z0-9_]{0,79})\2\s{0,8},\s{0,8})(["'])((?:[^"'\\\r\n]|\\.){1,1024})\4/g,
    redact: (m: string, head: string, _q: string, key: string, q: string, v: string) => (envSecretKey(key.toUpperCase()) && secretValue(v, true, false) ? `${head}${q}${REDACTED}${q}` : m),
  },
  // redis.conf `requirepass v` / `masterauth v` (a directive at the start of a line, or `CONFIG SET requirepass v`)
  {
    what: 'a Redis password',
    literal: false,
    re: new RegExp(String.raw`(?<![\w-])((?:${ci('requirepass')}|${ci('masterauth')})[ \t]{1,8})${VALUE}`, 'g'),
    redact: (m: string, head: string, dq: string | undefined, sq: string | undefined, jq: string | undefined, bare: string | undefined, offset: number, all: string) => {
      if (!lineHead(all, offset) && !/\bconfig[ \t]{1,8}set[ \t]{1,8}$/i.test(all.slice(Math.max(0, offset - 32), offset))) return m;
      return assignment(head, dq, sq, jq, bare, all.slice(offset + m.length, offset + m.length + 1), (v) => cliSecret(v)) ?? m;
    },
  },
  // a long option that names a secret, with its value as the next word: --token X, --api-key X, --client-secret X,
  // --passphrase X (gpg), --npm-token X, --requirepass X … (`--password X` is the shape above, with mysql's exception)
  {
    what: 'a command-line secret',
    literal: false,
    re: new RegExp(String.raw`(?<![\w-])(--(?:[A-Za-z0-9]{1,24}-){0,4}(?:password|passwd|passphrase|token|api-?key|api-token|access-token|auth-token|refresh-token|private-token|bearer-token|client-secret|secret-key|secret-access-key|access-key-secret|webhook-secret|requirepass|masterauth|storepass|keypass)(?![\w-])[ \t]{1,8})(?!-)${VALUE}`, 'g'),
    redact: (m: string, flag: string, dq: string | undefined, sq: string | undefined, jq: string | undefined, bare: string | undefined, offset: number, all: string) => {
      if (/^--pass(?:word|wd)[ \t]/.test(flag)) return m;
      return assignment(flag, dq, sq, jq, bare, all.slice(offset + m.length, offset + m.length + 1), (v) => cliSecret(v)) ?? m;
    },
  },
  // openssl `-passin pass:v` / `-passout pass:v` / `-pass pass:v` (env:, file:, fd:, stdin name where the password is)
  {
    what: 'a command-line password',
    literal: false,
    re: /(?<![\w-])(-pass(?:in|out)?[ \t]{1,8}(["']?)pass:)([^\s"']{1,1024})/g,
    redact: (m: string, head: string, _q: string, v: string) => (cliSecret(v) ? `${head}${REDACTED}` : m),
  },
  // keytool / jarsigner `-storepass v`, `-keypass v`, `-srcstorepass v`, `-deststorepass v` … (`-storepass:env X` names a variable)
  {
    what: 'a command-line password',
    literal: false,
    re: new RegExp(String.raw`(?<![\w-])(-(?:src|dest|new)?(?:store|key)pass[ \t]{1,8})(?!-)${VALUE}`, 'g'),
    redact: (m: string, flag: string, dq: string | undefined, sq: string | undefined, jq: string | undefined, bare: string | undefined, offset: number, all: string) =>
      assignment(flag, dq, sq, jq, bare, all.slice(offset + m.length, offset + m.length + 1), (v) => cliSecret(v)) ?? m,
  },
  // a short password option of a known program: redis-cli -a, ldapsearch (ldap*) -w, sqlcmd/bcp -P, zip/unzip -P,
  // mongosh (mongo*) -p, twine -p, `az login -p`, 7z -pV (attached)
  {
    what: 'a command-line password',
    literal: false,
    re: new RegExp(String.raw`(?<![\w-])(-[awPp](?:[ \t]{1,8}|(?=[^\s-])))(?!-)${VALUE}`, 'g'),
    redact: (m: string, flag: string, dq: string | undefined, sq: string | undefined, jq: string | undefined, bare: string | undefined, offset: number, all: string) => {
      const cmd = commandBefore(all, offset);
      const f = flag.trim();
      const attached = !/[ \t]$/.test(flag);
      const prog = (re: RegExp) => new RegExp(String.raw`(?:^|[\s/"'])(?:${re.source})(?:\s|$)`).test(cmd);
      const ok =
        (f === '-a' && !attached && prog(/redis-cli/)) ||
        (f === '-w' && !attached && prog(/ldap(?:search|modify|add|delete|passwd|whoami|compare|modrdn|exop|url)/)) ||
        (f === '-P' && !attached && prog(/sqlcmd|bcp|osql|zip|unzip|zipcloak|funzip/)) ||
        (f === '-p' && !attached && (prog(/mongosh|mongo|mongodump|mongorestore|mongoexport|mongoimport|mongostat|mongotop|mongofiles|twine/) || (prog(/az/) && /\slogin(?:\s|$)/.test(cmd)))) ||
        (f === '-p' && attached && prog(/7z|7za|7zz|7zr/));
      if (!ok) return m;
      return assignment(flag, dq, sq, jq, bare, all.slice(offset + m.length, offset + m.length + 1), (v) => cliSecret(v)) ?? m;
    },
  },
  // smbclient (smb*) / rpcclient `-U user%password` (also --user=, --username=)
  {
    what: 'a command-line password',
    literal: false,
    re: /(?<![\w-])((?:-U|--user(?:name)?)(?:[ \t]{1,8}|=)?(["']?)[^\s%"'\\]{1,256}%)([^\s"'\\]{1,256})/g,
    redact: (m: string, head: string, _q: string, v: string, offset: number, all: string) =>
      /(?:^|[\s/"'])(?:smb[a-z]{0,12}|rpcclient|winexe|wbinfo)(?:\s|$)/.test(commandBefore(all, offset)) && cliSecret(v) ? `${head}${REDACTED}` : m,
  },
  // Oracle `user/password@db`: JDBC thin/OCI URLs, and sqlplus / sqlldr / expdp / impdp / rman / sqlcl / dgmgrl
  // logins and SQL*Plus `CONNECT user/password` at the start of a line
  {
    what: 'an Oracle password',
    literal: false,
    re: /(?<![\w-])(jdbc:oracle:(?:thin|oci8?|kprb):|(?:sqlplus|sqlldr|expdp|impdp|rman|sqlcl|dgmgrl)(?:[ \t]{1,8}-[A-Za-z]{1,12}){0,4}[ \t]{1,8}(?:(?:target|catalog|auxiliary|userid)=?[ \t]{0,8})?["']?|conn(?:ect)?[ \t]{1,8})([A-Za-z0-9_$#.]{1,128}\/)([^\s@"'/]{1,256})(?=@|[\s"']|$)/gi,
    redact: (m: string, head: string, user: string, v: string, offset: number, all: string) => {
      if (/^conn/i.test(head) && !lineHead(all, offset)) return m;
      return secretValue(v, true, false) ? `${head}${user}${REDACTED}` : m;
    },
  },
];

/** Is `offset` at the start of its line (only spaces, tabs or a YAML list dash before it)? Looks back at most 256 characters. */
/** T598: the text before a header name: `-H "`, `-H '`, `--header "`, `--header=`, with any header-name prefix (`X-`). */
const HEADER_OPTION = /(?:^|\s)(?:-H|--header)(?:[ \t]+|=)\\?["']?[A-Za-z0-9-]{0,40}$/;

/** T598: is `offset` (at the start of its line) below an INI section header (`[pypi]`, `[default]`, `[profile x]`) within 4 KB? */
function inIniSection(all: string, offset: number): boolean {
  const before = all.slice(Math.max(0, offset - 4096), offset);
  return /(?:^|\n)[ \t]*\[[A-Za-z0-9_.: "'-]{1,64}\][ \t]*\r?\n/.test(before);
}

function lineHead(all: string, offset: number): boolean {
  const before = all.slice(Math.max(0, offset - 256), offset);
  const nl = Math.max(before.lastIndexOf('\n'), before.lastIndexOf('\\n') >= 0 ? before.lastIndexOf('\\n') + 1 : -1);
  return /^[ \t]*(?:-[ \t]{1,8})?["']?$/.test(before.slice(nl + 1));
}

/** Redact things that look like credentials (SECRET_SHAPES) and the `extra` known values, before they reach logs, journals, telemetry or output. */
/**
 * T598: exact secret values this process knows (the model API key, values scrubbed from command environments, channel
 * tokens), redacted wherever they appear whatever their shape. Registered by tools/shell.ts (registerSecretValues).
 */
const knownExact = new Set<string>();
export function registerKnownSecret(v: string | undefined): void {
  if (v && v.length >= 8) knownExact.add(v);
}

export function redactSecrets(s: string, extra: string[] = []): string {
  let out = s;
  for (const e of knownExact) if (out.includes(e)) out = out.split(e).join(REDACTED);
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

/** The detector's patterns, for the adversarial-input timing test (T461 round 3). Copies: the catalogue cannot be changed through them. */
export function secretShapePatterns(): { what: string; re: RegExp }[] {
  return SECRET_SHAPES.map((s) => ({ what: s.what, re: new RegExp(s.re.source, s.re.flags) }));
}
