/**
 * T441: the files that common programs write because they are NAMED on the command line: an output option
 * (`sort -o F`, `iconv -o F`, `openssl … -out F`, `gcc -o F`, `pandoc -o F`), a positional output (`uniq IN OUT`,
 * `python -m json.tool IN OUT`, `lz4 IN OUT`, `scp SRC DEST`, `convert IN OUT`), an output prefix (`split`, `csplit`),
 * an in-place rewrite (`gzip F` writes F.gz and removes F, `prettier --write F`, `black F`, `gawk -i inplace`), a print
 * redirection in an awk program (`print > "F"`), an archive (`tar cf F`, `zip F …`, `7z a F`), or the files a patch
 * names (`patch`, `git apply`, read from the patch file).
 *
 * One table, one option parser (POSIX getopt with each program's value-taking options, so `-oF`, `-uo F`, `--output=F`
 * and `--output F` all count). A writer returns paths as written (shellWrites resolves them against the directory the
 * command runs in, expands `~`, and turns computed ones into "only known at run time"), or `unknown` when the targets
 * cannot be known without running it (a patch read from a pipe, an awk redirection to an expression).
 */
import fs from 'node:fs';
import path from 'node:path';

export interface NamedWrite {
  path: string;
  op: 'write' | 'remove' | 'tree' | 'some';
  by: string;
  /** T441 round 3 (verify-fn3): a directory operand: the files under it the tool changes (see ShellWrite.under). */
  under?: { exts?: string[]; skip: string[] };
}

export interface WriterResult {
  writes: NamedWrite[];
  /** Why some targets are only known at run time. */
  unknown?: string;
  /** Final review (T473): `unknown` is a program the tool starts (split --filter, pandoc --filter, sqlite3 .shell), not only a target. */
  program?: true;
}

interface Parsed {
  /** options in order: [name, value]; a long option keeps its `--`, a short one its `-` */
  opts: [string, string | undefined][];
  pos: string[];
}

/**
 * POSIX/GNU option parsing of `raw` (the words as written): `shortValues` are the short options that take a value
 * (attached or the next word), `longValues` the long ones (`--x=V` or `--x V`). `singleDash`: programs whose long
 * options start with one dash (`-out`, `-cmd`): every word starting with `-` is one option, a value if listed.
 */
export function getopt(raw: string[], shortValues = '', longValues: string[] = [], singleDash = false): Parsed {
  const opts: [string, string | undefined][] = [];
  const pos: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const a = raw[i]!;
    if (a === '--') {
      pos.push(...raw.slice(i + 1));
      break;
    }
    if (a === '-' || !a.startsWith('-')) {
      pos.push(a);
      continue;
    }
    if (a.startsWith('--') || singleDash) {
      const eq = a.indexOf('=');
      const name = eq > 0 ? a.slice(0, eq) : a;
      if (eq > 0) opts.push([name, a.slice(eq + 1)]);
      else if (longValues.includes(name) && i + 1 < raw.length) opts.push([name, raw[++i]]);
      else opts.push([name, undefined]);
      continue;
    }
    const body = a.slice(1);
    for (let k = 0; k < body.length; k++) {
      const c = body[k]!;
      if (shortValues.includes(c)) {
        const v = k + 1 < body.length ? body.slice(k + 1) : raw[++i];
        opts.push([`-${c}`, v]);
        break;
      }
      opts.push([`-${c}`, undefined]);
    }
  }
  return { opts, pos };
}

const has = (p: Parsed, ...names: string[]) => p.opts.some(([n]) => names.includes(n));
const vals = (p: Parsed, ...names: string[]) => p.opts.filter(([n, v]) => names.includes(n) && v !== undefined).map(([, v]) => v!);

/** Output formats that `--output`/`-o` name instead of a file (`--output json`): not paths. */
const FORMAT_WORD = /^(?:json|jsonl|ndjson|yaml|yml|text|txt|table|tsv|csv|wide|name|plain|raw|markdown|md|html|xml|pretty|short|full|none|compact|github|sarif|junit|tap|dot|go-template.*|jsonpath.*|custom-columns.*)$/i;

/** Compressors: suffix, short options with a value, whether the input is kept by default, the `-o` option. */
const COMPRESSORS: Record<string, { suffix: string; values: string; keep?: boolean; output?: string; decompress?: boolean; second?: boolean }> = {
  gzip: { suffix: '.gz', values: 'S' },
  pigz: { suffix: '.gz', values: 'SbpI' },
  gunzip: { suffix: '.gz', values: 'S', decompress: true },
  unpigz: { suffix: '.gz', values: 'SbpI', decompress: true },
  bzip2: { suffix: '.bz2', values: '' },
  bunzip2: { suffix: '.bz2', values: '', decompress: true },
  xz: { suffix: '.xz', values: 'SCFMT' },
  unxz: { suffix: '.xz', values: 'SCFMT', decompress: true },
  lzma: { suffix: '.lzma', values: 'SCFMT' },
  unlzma: { suffix: '.lzma', values: 'SCFMT', decompress: true },
  lzip: { suffix: '.lz', values: 'bmoS', output: '-o' },
  zstd: { suffix: '.zst', values: 'oDTLMB', keep: true, output: '-o' },
  unzstd: { suffix: '.zst', values: 'oDTLMB', keep: true, output: '-o', decompress: true },
  zstdmt: { suffix: '.zst', values: 'oDTLMB', keep: true, output: '-o' },
  lz4: { suffix: '.lz4', values: 'B', keep: true, second: true },
  unlz4: { suffix: '.lz4', values: 'B', keep: true, second: true, decompress: true },
  brotli: { suffix: '.br', values: 'oSqwD', keep: true, output: '-o' },
  compress: { suffix: '.Z', values: 'b' },
  uncompress: { suffix: '.Z', values: 'b', decompress: true },
};

/** Formatters and fixers that rewrite their file operands in place (with the option that turns that on, if any). */
/** T441 round 3 (verify-fn3): directories formatters never descend into (VCS stores), and the usual tool-specific ones. */
const VCS_DIRS = ['.git', '.hg', '.svn', '.jj', '.sl'];
const PRETTIER_EXTS = ['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts', 'json', 'json5', 'jsonc', 'css', 'scss', 'less', 'md', 'mdx', 'markdown', 'yaml', 'yml', 'html', 'htm', 'vue', 'graphql', 'gql', 'hbs', 'handlebars'];
/**
 * In-place rewriters. `exts` / `skip` (T441 round 3): on a directory operand they change only files with these
 * extensions, and never under these directory names (VCS stores always; node_modules, virtualenvs … where the tool
 * skips them by default), so `black .` in a git repository does not touch .git.
 */
const JS_EXTS = ['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts'];
const IN_PLACE: Record<string, { when?: string[]; unless?: string[]; values?: string; longValues?: string[]; sub?: string[]; exts?: string[]; skip?: string[]; defaultDir?: boolean }> = {
  prettier: { when: ['--write', '-w'], longValues: ['--config', '--ignore-path', '--plugin', '--parser', '--log-level', '--cache-location', '--stdin-filepath'], exts: PRETTIER_EXTS, skip: ['node_modules'] },
  eslint: { when: ['--fix'], values: 'cf', longValues: ['--config', '--format', '--ext', '--rule', '--plugin', '--parser', '--resolve-plugins-relative-to', '--rulesdir', '--ignore-path', '--output-file', '--max-warnings', '--cache-location', '--env', '--global', '--parser-options'], exts: ['js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'mts', 'cts', 'vue'], skip: ['node_modules'] },
  black: { unless: ['--check', '--diff'], values: 'lSct', longValues: ['--line-length', '--target-version', '--config', '--include', '--exclude', '--extend-exclude', '--force-exclude', '--stdin-filename', '--workers', '--required-version', '--python-cell-magics'], exts: ['py', 'pyi', 'ipynb'], skip: ['node_modules', '.venv', 'venv', '.tox', '.nox', '.mypy_cache', '_build', 'buck-out', 'build', 'dist'] },
  ruff: { sub: ['format'], unless: ['--check', '--diff'], longValues: ['--config', '--line-length', '--target-version', '--exclude', '--extend-exclude', '--stdin-filename', '--select', '--ignore', '--extend-select', '--output-format'], exts: ['py', 'pyi', 'ipynb'], skip: ['node_modules', '.venv', 'venv', '.tox', '.nox', '.mypy_cache', '.ruff_cache', '_build', 'buck-out', 'build', 'dist', 'site-packages'] },
  gofmt: { when: ['-w'], exts: ['go'] },
  goimports: { when: ['-w'], values: '', exts: ['go'] },
  rustfmt: { unless: ['--check'], longValues: ['--edition', '--config-path', '--config', '--emit', '--color'], exts: ['rs'] },
  'clang-format': { when: ['-i'], longValues: ['--style', '--assume-filename', '--lines', '--offset', '--length', '--fallback-style'] },
  autopep8: { when: ['-i', '--in-place'], longValues: ['--select', '--ignore', '--max-line-length', '--aggressive', '--global-config', '--exclude'], exts: ['py', 'pyi'] },
  isort: { unless: ['--check-only', '--check', '-c', '--diff', '--stdout'], longValues: ['--settings-path', '--profile', '--line-length', '--skip', '--src'], exts: ['py', 'pyi', 'pyx', 'pxd'], skip: ['node_modules', '.venv', 'venv', '.tox', '.nox', '.mypy_cache', '_build', 'buck-out', 'build', 'dist'] },
  yapf: { when: ['-i', '--in-place'], longValues: ['--style', '--exclude', '--lines'], exts: ['py', 'pyi'] },
  shfmt: { when: ['-w', '--write'], values: 'ilf', longValues: ['--indent', '--language-dialect', '--filename'], exts: ['sh', 'bash', 'mksh', 'bats'] },
  // final review (T441): the other formatters and fixers that rewrite files in place; a key with a space is a
  // program and its subcommand (`deno fmt`); `defaultDir`: with no operand they rewrite the directory they run in
  'deno fmt': { unless: ['--check'], longValues: ['--config', '--ext', '--ignore', '--indent-width', '--line-width', '--prose-wrap', '--log-level'], values: 'c', exts: [...PRETTIER_EXTS, 'ipynb', 'svelte', 'astro', 'sql'], skip: ['node_modules'], defaultDir: true },
  'deno lint': { when: ['--fix'], longValues: ['--config', '--rules-tags', '--rules-include', '--rules-exclude', '--ignore', '--log-level'], values: 'c', exts: JS_EXTS, skip: ['node_modules'], defaultDir: true },
  'biome format': { when: ['--write', '--apply', '--fix'], longValues: ['--config-path', '--indent-style', '--indent-width', '--line-width', '--vcs-root', '--stdin-file-path', '--log-level', '--max-diagnostics'], exts: [...JS_EXTS, 'json', 'jsonc', 'css', 'graphql', 'gql', 'html', 'vue', 'svelte', 'astro'], skip: ['node_modules'], defaultDir: true },
  'biome check': { when: ['--write', '--apply', '--apply-unsafe', '--fix', '--unsafe'], longValues: ['--config-path', '--vcs-root', '--stdin-file-path', '--log-level', '--max-diagnostics', '--skip', '--only'], exts: [...JS_EXTS, 'json', 'jsonc', 'css', 'graphql', 'gql', 'html', 'vue', 'svelte', 'astro'], skip: ['node_modules'], defaultDir: true },
  'biome lint': { when: ['--write', '--apply', '--apply-unsafe', '--fix', '--unsafe'], longValues: ['--config-path', '--vcs-root', '--stdin-file-path', '--log-level', '--max-diagnostics', '--skip', '--only'], exts: [...JS_EXTS, 'json', 'jsonc', 'css', 'graphql', 'gql', 'html', 'vue', 'svelte', 'astro'], skip: ['node_modules'], defaultDir: true },
  'dprint fmt': { longValues: ['--config', '--excludes', '--includes', '--plugins', '--log-level'], values: 'c', skip: ['node_modules'], defaultDir: true },
  'cargo fmt': { unless: ['--check'], longValues: ['--manifest-path', '--package', '--message-format'], values: 'p', exts: ['rs'], skip: ['target'], defaultDir: true },
  'go fmt': { unless: ['-n'], exts: ['go'], skip: ['vendor'], defaultDir: true },
  'terraform fmt': { unless: ['-check', '--check', '-write=false'], exts: ['tf', 'tfvars', 'hcl'], defaultDir: true },
  'tofu fmt': { unless: ['-check', '--check', '-write=false'], exts: ['tf', 'tfvars', 'hcl'], defaultDir: true },
  'mix format': { unless: ['--check-formatted', '--dry-run'], exts: ['ex', 'exs', 'heex', 'eex'], skip: ['deps', '_build'], defaultDir: true },
  'zig fmt': { unless: ['--check', '--stdin'], exts: ['zig', 'zon'] },
  'dart format': { unless: ['--output=none', '-onone', '--set-exit-if-changed'], exts: ['dart'] },
  'ruff check': { when: ['--fix', '--unsafe-fixes'], longValues: ['--config', '--line-length', '--target-version', '--exclude', '--extend-exclude', '--stdin-filename', '--select', '--ignore', '--extend-select', '--output-format', '--output-file'], exts: ['py', 'pyi', 'ipynb'], skip: ['node_modules', '.venv', 'venv', '.tox', '.nox', '.mypy_cache', '.ruff_cache', '_build', 'buck-out', 'build', 'dist', 'site-packages'], defaultDir: true },
  'buf format': { when: ['-w', '--write'], exts: ['proto'], defaultDir: true },
  'taplo fmt': { unless: ['--check'], exts: ['toml'], defaultDir: true },
  'taplo format': { unless: ['--check'], exts: ['toml'], defaultDir: true },
  'php-cs-fixer fix': { unless: ['--dry-run'], exts: ['php'], skip: ['vendor'], defaultDir: true },
  stylua: { unless: ['--check', '-c'], longValues: ['--config-path', '--search-parent-directories', '--glob', '--column-width', '--indent-type', '--indent-width', '--line-endings', '--quote-style', '--call-parentheses', '--collapse-simple-statement', '--sort-requires', '--num-threads', '--verify'], values: 'fg', exts: ['lua', 'luau'] },
  rubocop: { when: ['-a', '-A', '--autocorrect', '--autocorrect-all', '--auto-correct', '--auto-correct-all', '-x', '--fix-layout'], values: 'cforsC', longValues: ['--config', '--format', '--out', '--only', '--except', '--require', '--cache-root'], exts: ['rb', 'rake', 'gemspec', 'ru'], skip: ['vendor', 'node_modules'], defaultDir: true },
  ktlint: { when: ['-F', '--format'], exts: ['kt', 'kts'], defaultDir: true },
  standard: { when: ['--fix'], exts: JS_EXTS, skip: ['node_modules'], defaultDir: true },
  xo: { when: ['--fix'], exts: JS_EXTS, skip: ['node_modules'], defaultDir: true },
  oxlint: { when: ['--fix', '--fix-suggestions', '--fix-dangerously'], exts: JS_EXTS, skip: ['node_modules'], defaultDir: true },
  stylelint: { when: ['--fix'], values: 'cfo', longValues: ['--config', '--formatter', '--output-file', '--ignore-path', '--custom-syntax'], exts: ['css', 'scss', 'sass', 'less'] },
  markdownlint: { when: ['--fix'], values: 'cpo', longValues: ['--config', '--ignore', '--ignore-path', '--output', '--rules'], exts: ['md', 'markdown'] },
  'markdownlint-cli2': { when: ['--fix'], exts: ['md', 'markdown'] },
  swiftformat: { unless: ['--lint', '--dryrun'], exts: ['swift'] },
  'swift-format': { when: ['-i', '--in-place'], exts: ['swift'] },
  yamlfmt: { unless: ['-lint', '-dry'], exts: ['yaml', 'yml'], defaultDir: true },
  sqlfluff: { sub: ['fix', 'format'], exts: ['sql'] },
  autoflake: { when: ['-i', '--in-place'], exts: ['py', 'pyi'] },
  pyupgrade: { exts: ['py', 'pyi'] },
  docformatter: { when: ['-i', '--in-place'], exts: ['py', 'pyi'] },
  'cmake-format': { when: ['-i', '--in-place'] },
  alejandra: { unless: ['--check', '-c'], exts: ['nix'], defaultDir: true },
  nixfmt: { unless: ['--check', '-c'], exts: ['nix'] },
  'elm-format': { unless: ['--validate', '--stdin'], exts: ['elm'] },
  ormolu: { when: ['-i', '--mode=inplace'], exts: ['hs'] },
  fourmolu: { when: ['-i', '--mode=inplace'], exts: ['hs'] },
  csharpier: { unless: ['--check'], exts: ['cs'], defaultDir: true },
  latexindent: { when: ['-w', '--overwrite', '-o', '--outputfile'], exts: ['tex'] },
  dos2unix: {},
  unix2dos: {},
  mogrify: {},
  sponge: { values: '' },
};

/** The k-th suffix split gives (`aa`, `ab` …; `00`, `01` … with -d; hex with -x). */
function suffixName(k: number, len: number, base: number): string {
  let out = '';
  for (let i = 0; i < len; i++) {
    const d = k % base;
    out = (base === 26 ? String.fromCharCode(97 + d) : d.toString(base)) + out;
    k = Math.floor(k / base);
  }
  return out;
}

/** How many pieces split makes of `input` (bytes or lines per piece; 1000 lines by default); 1 when unknown. */
function chunks(cwd: string, input: string | undefined, bytes: string | undefined, lines: string | undefined): number {
  if (!input || input === '-') return 1;
  try {
    const f = path.resolve(cwd, input);
    const st = fs.statSync(f);
    if (bytes !== undefined) {
      const m = /^(\d+)([KMGT]?)(B?)$/i.exec(bytes);
      const unit = m ? ({ '': 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 } as Record<string, number>)[m[2]!.toUpperCase()]! : 1;
      const per = m ? Number(m[1]) * (m[3] ? unit / 1024 * 1000 : unit) : 0;
      return per > 0 ? Math.max(1, Math.ceil(st.size / per)) : 1;
    }
    if (st.size > 1 << 20) return 200;
    const count = (fs.readFileSync(f, 'utf8').match(/\n/g) ?? []).length || 1;
    return Math.max(1, Math.ceil(count / (Number(lines ?? 1000) || 1000)));
  } catch {
    return 1;
  }
}

/** Where a patch's file names are: the patch file's text (unified, context and git diffs). */
function patchPaths(text: string): string[] {
  const out = new Set<string>();
  for (const l of text.split('\n')) {
    let m = /^(?:\+\+\+|---|\*\*\*) (\S+)/.exec(l);
    if (m && m[1] !== '/dev/null' && !/^\*\*\*\*/.test(l)) out.add(m[1]!);
    m = /^diff --git (\S+) (\S+)/.exec(l);
    if (m) (out.add(m[1]!), out.add(m[2]!));
    m = /^(?:rename|copy) (?:from|to) (.+)$/.exec(l);
    if (m) out.add(m[1]!.trim());
    m = /^Index: (\S+)/.exec(l);
    if (m) out.add(m[1]!);
  }
  return [...out].filter((p) => p && p !== '/dev/null').slice(0, 200);
}

const strip = (p: string, n: number) => p.split('/').filter(Boolean).slice(n).join('/');

/** The patch text a patch-applying command reads: a file named by an option or operand, or `< FILE`; null when piped. */
function readPatch(file: string | undefined, cwd: string): string | null {
  if (!file || file === '-') return null;
  try {
    const p = path.resolve(cwd, file);
    const st = fs.statSync(p);
    if (!st.isFile() || st.size > 8 << 20) return null;
    return fs.readFileSync(p, 'utf8');
  } catch {
    return null;
  }
}

/** Files an awk program writes with `print … > "F"` / `>> "F"`; `unknown` when a target is an expression. */
export function awkWrites(prog: string): { files: string[]; unknown?: string } {
  const files: string[] = [];
  let unknown: string | undefined;
  // (string literals first, so a `>` inside one is not a redirection)
  const strings: string[] = [];
  const text = prog.replace(/"((?:[^"\\]|\\.)*)"/g, (_m, s: string) => `\u0000${strings.push(s.replace(/\\(.)/g, '$1')) - 1}\u0000`).replace(/\/(?:[^/\\\n]|\\.)+\//g, '//');
  for (const m of text.matchAll(/\b(?:print|printf)\b[^;{}\n]*?(>>|>)\s*(\(?\s*\u0000(\d+)\u0000\s*\)?|[^\s;{}]+)/g)) {
    if (m[3] !== undefined) files.push(strings[Number(m[3])]!);
    else unknown = `awk prints to a file named by an expression (${m[2]})`;
  }
  return { files: files.filter((f) => !/^\/dev\/(?:stdout|stderr|null|fd\/\d+)$|^-$/.test(f)), ...(unknown ? { unknown } : {}) };
}

/**
 * The named writes of one simple command. `raw` is the program and its words as written (rawArgv), `cwd` the
 * directory it runs in (only read: to tell a directory operand from a file, and to read a patch).
 */
export function namedWrites(raw: string[], cwd: string, stdinFile?: string): WriterResult | undefined {
  const [prog, ...a] = raw;
  if (!prog) return undefined;
  const out: NamedWrite[] = [];
  const w = (p: string | undefined, by: string, op: NamedWrite['op'] = 'write') => {
    if (p !== undefined && p !== '' && p !== '-') out.push({ path: p, op, by });
  };
  const isDir = (p: string) => {
    try {
      return fs.statSync(path.resolve(cwd, p)).isDirectory();
    } catch {
      return false;
    }
  };
  let unknown: string | undefined;
  let program = false;
  switch (prog) {
    case 'sort': {
      const p = getopt(a, 'kotSTy', ['--key', '--output', '--field-separator', '--buffer-size', '--temporary-directory', '--parallel', '--batch-size', '--compress-program', '--files0-from', '--sort', '--random-source']);
      for (const v of vals(p, '-o', '--output')) w(v, 'sort -o');
      break;
    }
    case 'uniq': {
      const p = getopt(a, 'fsw', ['--skip-fields', '--skip-chars', '--check-chars']);
      w(p.pos[1], 'uniq OUTPUT');
      break;
    }
    case 'split': {
      const p = getopt(a, 'abClnt', ['--suffix-length', '--bytes', '--line-bytes', '--lines', '--number', '--additional-suffix', '--filter', '--separator']);
      if (has(p, '--filter')) {
        unknown = 'split --filter runs a command per chunk';
        program = true;
        break;
      }
      const len = Math.min(Number(vals(p, '-a', '--suffix-length')[0] ?? 2) || 2, 8);
      const base = has(p, '-x', '--hex-suffixes') ? 16 : has(p, '-d', '--numeric-suffixes') ? 10 : 26;
      // how many pieces: -n N, else from the input's size (bytes or lines per piece; 1000 lines by default)
      const input = p.pos[0];
      const n = Number(String(vals(p, '-n', '--number')[0] ?? '').replace(/^[lr]\//, '').split('/').at(-1)) || chunks(cwd, input, vals(p, '-b', '--bytes', '-C', '--line-bytes')[0], vals(p, '-l', '--lines')[0]);
      for (let k = 0; k < Math.min(n, 200); k++) w(`${p.pos[1] ?? 'x'}${suffixName(k, len, base)}${vals(p, '--additional-suffix')[0] ?? ''}`, 'split');
      break;
    }
    case 'csplit': {
      const p = getopt(a, 'bfn', ['--suffix-format', '--prefix', '--digits']);
      const digits = Number(vals(p, '-n', '--digits')[0] ?? 2) || 2;
      const fmt = vals(p, '-b', '--suffix-format')[0];
      // one piece per pattern and one more; `{N}` repeats a pattern N times, `{*}` as often as it matches
      const pats = p.pos.slice(1);
      const n = 1 + pats.reduce((t, x) => t + (/^\{\*\}$/.test(x) ? 99 : /^\{(\d+)\}$/.test(x) ? Number(x.slice(1, -1)) : 1), 0);
      for (let k = 0; k < Math.min(n, 200); k++) {
        const suffix = fmt ? fmt.replace(/%[-+ #0]*(\d*)[diouxX]/, (_m, d: string) => String(k).padStart(Number(d) || 1, '0')) : String(k).padStart(digits, '0');
        w(`${vals(p, '-f', '--prefix')[0] ?? 'xx'}${suffix}`, 'csplit');
      }
      break;
    }
    case 'awk':
    case 'gawk':
    case 'mawk':
    case 'nawk': {
      const p = getopt(a, 'fvFiElW', ['--file', '--assign', '--field-separator', '--include', '--exec', '--load', '--source']);
      const fromFile = has(p, '-f', '--file', '-E', '--exec');
      const program = fromFile ? vals(p, '--source')[0] : (vals(p, '--source')[0] ?? p.pos[0]);
      if (program !== undefined) {
        const r = awkWrites(program);
        for (const f of r.files) w(f, `${prog} print >`);
        if (r.unknown) unknown = r.unknown;
      }
      // gawk -i inplace: every file operand is rewritten
      if (vals(p, '-i', '--include').some((v) => /^inplace(?:\.awk)?$/.test(v))) for (const f of (fromFile ? p.pos : p.pos.slice(1)).filter((x) => !/^[A-Za-z_]\w*=/.test(x))) w(f, `${prog} -i inplace`);
      break;
    }
    case 'tar':
    case 'gtar':
    case 'bsdtar': {
      // the old style (`tar cfC x.tar dir`): the letters of the first word, their values in the words after it
      let words = a;
      if (a[0] && /^[A-Za-z]+$/.test(a[0]) && /[crtuxA]/.test(a[0])) {
        const letters = a[0];
        const rest = a.slice(1);
        const conv: string[] = [];
        let k = 0;
        for (const ch of letters) {
          conv.push(`-${ch}`);
          if ('fCbHIKLNTVX'.includes(ch) && k < rest.length) conv.push(rest[k++]!);
        }
        words = [...conv, ...rest.slice(k)];
      }
      const p = getopt(words, 'fCbHIKLNTVXg', ['--file', '--directory', '--blocking-factor', '--info-script', '--new-volume-script', '--tape-length', '--starting-file', '--newer', '--after-date', '--files-from', '--exclude-from', '--volno-file', '--label', '--use-compress-program', '--transform', '--xform', '--exclude', '--owner', '--group', '--mode', '--mtime', '--listed-incremental', '--index-file', '--format']);
      if (has(p, '-c', '--create', '-r', '--append', '-u', '--update', '-A', '--catenate', '--concatenate', '--delete')) for (const f of vals(p, '-f', '--file')) w(f, `${prog} -f`);
      if (has(p, '--remove-files')) for (const f of p.pos) w(f, `${prog} --remove-files`, 'remove');
      if (has(p, '--index-file')) for (const f of vals(p, '--index-file')) w(f, `${prog} --index-file`);
      break;
    }
    case 'zip': {
      const p = getopt(a, 'bnOtx', ['--temp-path', '--suffixes', '--output-file', '--from-date', '--before-date', '--exclude', '--include']);
      const archive = vals(p, '-O', '--output-file')[0] ?? p.pos[0];
      if (archive !== undefined) {
        w(archive, 'zip');
        if (!/\.[A-Za-z0-9]+$/.test(path.basename(archive))) w(`${archive}.zip`, 'zip');
      }
      if (has(p, '-m', '--move')) for (const f of p.pos.slice(1)) w(f, 'zip -m', 'remove');
      break;
    }
    case '7z':
    case '7za':
    case '7zr': {
      const cmd = a[0];
      const pos = a.slice(1).filter((x) => !x.startsWith('-'));
      if (cmd && /^(?:a|u|d|rn)$/.test(cmd)) w(pos[0], `${prog} ${cmd}`);
      break;
    }
    case 'unzip': {
      const p = getopt(a, 'dxP', []);
      if (has(p, '-l', '-t', '-p', '-v', '-Z', '-z', '-c')) break;
      w(vals(p, '-d')[0] ?? '.', 'unzip');
      break;
    }
    case 'cpio': {
      const p = getopt(a, 'FOIHEMRCDe', ['--file', '--format', '--pattern-file', '--message', '--owner', '--block-size', '--directory', '--io-size']);
      if (has(p, '-o', '--create')) for (const f of vals(p, '-F', '-O', '--file')) w(f, 'cpio -o');
      if (has(p, '-i', '--extract')) w(vals(p, '-D', '--directory')[0] ?? '.', 'cpio -i');
      if (has(p, '-p', '--pass-through')) w(p.pos[0], 'cpio -p');
      break;
    }
    case 'patch': {
      const p = getopt(a, 'iopdrBDFVYzg', ['--input', '--output', '--strip', '--directory', '--reject-file', '--prefix', '--ifdef', '--fuzz', '--version-control', '--basename-prefix', '--suffix', '--get', '--quoting-style', '--reject-format']);
      if (has(p, '--dry-run', '-C', '--check')) break;
      const base = vals(p, '-d', '--directory')[0] ?? '.';
      const at = (f: string) => path.join(base, f);
      for (const f of vals(p, '-r', '--reject-file')) w(at(f), 'patch -r');
      const o = vals(p, '-o', '--output')[0];
      if (o !== undefined) {
        w(at(o), 'patch -o');
        break;
      }
      if (p.pos[0] !== undefined) {
        w(at(p.pos[0]), 'patch');
        break;
      }
      const text = readPatch(vals(p, '-i', '--input')[0] ?? p.pos[1] ?? stdinFile, cwd);
      if (text === null) {
        unknown = 'patch applies a patch it reads at run time';
        break;
      }
      const n = vals(p, '-p', '--strip')[0];
      for (const f of patchPaths(text)) {
        // without -p, GNU patch takes the base name; with -pN it strips N components
        if (n !== undefined) w(at(strip(f, Number(n) || 0) || f), 'patch');
        else (w(at(path.basename(f)), 'patch'), w(at(strip(f, 1) || f), 'patch'));
      }
      break;
    }
    case 'iconv': {
      const p = getopt(a, 'oft', ['--output', '--from-code', '--to-code']);
      for (const v of vals(p, '-o', '--output')) w(v, 'iconv -o');
      break;
    }
    case 'openssl': {
      const p = getopt(a, '', ['-out', '-keyout', '-certout', '-pubout_file', '-sigfile', '-signature', '-outdir', '-in', '-key', '-passin', '-passout', '-config', '-subj', '-days', '-newkey', '-inkey', '-CA', '-CAkey', '-extfile', '-extensions', '-name', '-pass', '-certfile', '-inform', '-outform', '-keyform', '-md', '-sign', '-verify', '-prverify', '-macopt', '-mac', '-cipher', '-iter', '-K', '-iv', '-S', '-set_serial', '-CAserial', '-addext', '-reqexts', '-sigopt', '-pkeyopt', '-algorithm', '-text_file'], true);
      for (const v of vals(p, '-out', '-keyout', '-certout', '-outdir')) w(v, `openssl ${a[0] ?? ''} -out`.trim());
      break;
    }
    case 'sdiff': {
      const p = getopt(a, 'oIw', ['--output', '--ignore-matching-lines', '--width', '--diff-program', '--tabsize']);
      for (const v of vals(p, '-o', '--output')) w(v, 'sdiff -o');
      break;
    }
    case 'pandoc': {
      const p = getopt(a, 'oftrwMVHBAcT', ['--output', '--from', '--to', '--read', '--write', '--metadata', '--variable', '--include-in-header', '--include-before-body', '--include-after-body', '--css', '--template', '--title-prefix', '--resource-path', '--data-dir', '--lua-filter', '--filter', '--extract-media', '--pdf-engine', '--defaults', '--bibliography', '--csl', '--reference-doc', '--log']);
      for (const v of vals(p, '-o', '--output', '--extract-media', '--log')) w(v, 'pandoc -o');
      if (has(p, '--filter', '-F', '--lua-filter')) {
        unknown = 'pandoc --filter runs a program';
        program = true;
      }
      break;
    }
    case 'gcc':
    case 'g++':
    case 'cc':
    case 'c++':
    case 'clang':
    case 'clang++':
    case 'ld':
    case 'as':
    case 'nasm': {
      // (attached: `-ofile`; NO_SPLIT programs keep their words)
      const outs = a.flatMap((x, k) => (x === '-o' ? [a[k + 1]] : /^-o./.test(x) ? [x.slice(2)] : [])).filter((x): x is string => x !== undefined);
      for (const v of outs) w(v, `${prog} -o`);
      if (!outs.length && /^(?:gcc|g\+\+|cc|c\+\+|clang|clang\+\+)$/.test(prog) && !a.some((x) => x === '-E' || x === '-M' || x === '-MM' || x === '--version' || x === '-v' || x === '-fsyntax-only' || x === '--help')) {
        const srcs = a.filter((x) => /\.(?:c|cc|cpp|cxx|C|m|mm|s|S)$/.test(x));
        if (a.includes('-c') || a.includes('-S')) for (const s of srcs) w(path.basename(s).replace(/\.[^.]+$/, a.includes('-S') ? '.s' : '.o'), `${prog} -c`);
        else if (srcs.length) w('a.out', prog);
      }
      break;
    }
    case 'rustc': {
      const p = getopt(a, 'oLlC', ['--out-dir', '-o', '--emit', '--crate-type', '--crate-name', '--edition', '--target', '--cfg', '--extern', '--sysroot', '--cap-lints', '--explain', '--codegen']);
      for (const v of vals(p, '-o')) w(v, 'rustc -o');
      for (const v of vals(p, '--out-dir')) w(v, 'rustc --out-dir');
      break;
    }
    case 'javac': {
      const k = a.indexOf('-d');
      if (k >= 0) w(a[k + 1], 'javac -d');
      break;
    }
    case 'go': {
      if (a[0] === 'build' || a[0] === 'test') {
        const k = a.indexOf('-o');
        if (k >= 0) w(a[k + 1], `go ${a[0]} -o`);
      }
      break;
    }
    case 'ffmpeg': {
      // every option takes a value except these flags; an input follows -i; the other operands are outputs
      const FLAGS = new Set(['-y', '-n', '-hide_banner', '-nostdin', '-stats', '-nostats', '-an', '-vn', '-sn', '-dn', '-shortest', '-re', '-copyts', '-start_at_zero', '-benchmark', '-benchmark_all', '-report', '-version', '-h', '-help', '-ignore_unknown', '-noautorotate', '-xerror', '-accurate_seek', '-noaccurate_seek', '-dump', '-hex', '-stdin', '-apad', '-copytb', '-vstats', '-debug_ts', '-sameq', '-qscale', '-L', '-formats', '-codecs', '-encoders', '-decoders', '-filters', '-pix_fmts', '-layouts', '-sample_fmts', '-protocols', '-muxers', '-demuxers', '-devices', '-bsfs', '-hwaccels']);
      for (let k = 0; k < a.length; k++) {
        const x = a[k]!;
        if (x === '-i') {
          k++;
          continue;
        }
        if (x === '-passlogfile' || x === '-vstats_file' || x === '-progress' || x === '-sdp_file') {
          w(a[k + 1], `ffmpeg ${x}`);
          k++;
          continue;
        }
        if (x.startsWith('-') && x !== '-') {
          if (!FLAGS.has(x)) k++;
          continue;
        }
        if (!/^(?:pipe:|[a-z]+:\/\/|-$)/.test(x)) w(x, 'ffmpeg output');
      }
      break;
    }
    case 'convert':
    case 'magick': {
      const words = prog === 'magick' && /^(?:mogrify|convert|compare|composite|montage|import|identify)$/.test(a[0] ?? '') ? a.slice(1) : a;
      if (prog === 'magick' && a[0] === 'mogrify') {
        for (const x of words.filter((x) => !x.startsWith('-'))) w(x, 'magick mogrify');
        break;
      }
      if (prog === 'magick' && a[0] === 'identify') break;
      const last = words.at(-1);
      if (last !== undefined && !last.startsWith('-') && words.length >= 2 && !/^(?:info|null|show|x|win):/.test(last)) w(last.replace(/^[A-Za-z0-9]+:(?=[^/])/, ''), `${prog} output`);
      for (let k = 0; k < words.length - 1; k++) if (words[k] === '-write' || words[k] === '+write') w(words[k + 1], `${prog} -write`);
      break;
    }
    case 'git': {
      // T441: `git apply` / `git am` write the files their patches name (-p1, relative to the top of the work tree)
      let i = 0;
      while (i < a.length && a[i]!.startsWith('-')) i += ['-C', '-c', '--git-dir', '--work-tree', '--namespace'].includes(a[i]!) ? 2 : 1;
      const sub = a[i];
      if (sub !== 'apply' && sub !== 'am') break;
      const p = getopt(a.slice(i + 1), 'pC', ['--directory', '--exclude', '--include', '--whitespace', '--build-fake-ancestor', '--patch-format', '-p']);
      if (sub === 'apply' && (has(p, '--check', '--stat', '--numstat', '--summary') || (has(p, '--cached') && !has(p, '--index')))) break;
      if (sub === 'am' && has(p, '--abort', '--skip', '--quit', '--show-current-patch')) break;
      const top = gitTop(cwd);
      const dir = vals(p, '--directory')[0];
      const n = Number(vals(p, '-p')[0] ?? 1);
      const files = p.pos.length ? p.pos : [stdinFile];
      for (const f of files) {
        const text = readPatch(f, cwd);
        if (text === null) {
          unknown = `git ${sub} applies a patch it reads at run time`;
          continue;
        }
        for (const x of patchPaths(text)) {
          const rel = strip(x, Number.isFinite(n) ? n : 1) || x;
          w(path.join(top, dir ?? '', rel), `git ${sub}`);
        }
      }
      break;
    }
    case 'scp': {
      const p = getopt(a, 'cDFiJloPSX', []);
      const dest = p.pos.length >= 2 ? p.pos.at(-1)! : undefined;
      if (dest && !/^(?:[^/:@]+@)?[^/:]+:/.test(dest) && !/^scp:\/\//.test(dest)) w(dest, 'scp');
      break;
    }
    case 'ssh-keygen': {
      const p = getopt(a, 'abCDEfFgIJjKmMnNOPrRsStVwYzZ', []);
      const file = vals(p, '-f')[0];
      if (has(p, '-l', '-y', '-B', '-F', '-r', '-Q', '-D', '-e', '-i', '-L', '-T', '-G')) break;
      if (has(p, '-R', '-H')) {
        const f = file ?? '~/.ssh/known_hosts';
        (w(f, 'ssh-keygen'), w(`${f}.old`, 'ssh-keygen'));
        break;
      }
      if (has(p, '-s')) {
        for (const k of p.pos) w(`${k.replace(/\.pub$/, '')}-cert.pub`, 'ssh-keygen -s');
        break;
      }
      if (has(p, '-A')) {
        w('/etc/ssh/ssh_host_ed25519_key', 'ssh-keygen -A');
        break;
      }
      if (has(p, '-k')) {
        w(file, 'ssh-keygen -k');
        break;
      }
      const f = file ?? `~/.ssh/id_${vals(p, '-t')[0] ?? 'ed25519'}`;
      w(f, 'ssh-keygen');
      if (!has(p, '-p', '-c')) w(`${f}.pub`, 'ssh-keygen');
      break;
    }
    case 'sqlite3': {
      const p = getopt(a, '', ['-cmd', '-separator', '-nullvalue', '-newline', '-init', '-mmap', '-vfs', '-pagecache', '-lookaside', '-heap', '-maxsize', '-escape', '-A'], true);
      const db = p.pos[0];
      if (db !== undefined && db !== ':memory:' && !has(p, '-readonly', '--readonly', '-safe', '--safe')) w(db, 'sqlite3');
      // final review (T473): SQL read from the input or an -init file may hold dot-commands that run programs; a
      // redirected file is read here
      const sqls = [...p.pos.slice(1), ...vals(p, '-cmd')];
      if (has(p, '-init')) {
        unknown = 'sqlite3 -init reads dot-commands (a shell included) from a file';
        program = true;
      }
      if (!p.pos.slice(1).length) {
        const text = stdinFile && stdinFile !== '-' ? readPatch(stdinFile, cwd) : null;
        if (text !== null) sqls.push(text);
        else if (!has(p, '-version', '--version', '-help', '--help')) {
          unknown = 'sqlite3 reads SQL and dot-commands (a shell included) from its input';
          program = true;
        }
      }
      for (const sql of sqls) {
        for (const m of sql.matchAll(/(?:^|\n|;)\s*\.(?:output|once|save|backup(?:\s+\S+)?)\s+(?:'([^']*)'|"([^"]*)"|(\S+))/g)) {
          const f = m[1] ?? m[2] ?? m[3];
          if (f && !/^-[a-z]/.test(f)) w(f, 'sqlite3 dot-command');
        }
        for (const m of sql.matchAll(/\b(?:VACUUM\s+(?:\w+\s+)?INTO|ATTACH(?:\s+DATABASE)?)\s+'([^']*)'/gi)) w(m[1], 'sqlite3 SQL');
        if (/(?:^|\n|;)\s*\.(?:shell|system|sh|read|import\s+['"]?\||excel|edit)\b|(?:^|\n|;)\s*\.(?:output|once)\s+(?:-[ex]\b|['"]?\|)|\bedit\s*\(/i.test(sql)) {
          unknown = 'sqlite3 runs a shell command (.shell / .system)';
          program = true;
        }
      }
      break;
    }
    case 'mktemp': {
      const p = getopt(a, 'p', ['--tmpdir', '--suffix']);
      if (has(p, '-u', '--dry-run', '-t')) break;
      const t = p.pos[0];
      if (t === undefined) break;
      const dir = vals(p, '-p', '--tmpdir')[0];
      const at = dir !== undefined ? path.join(dir, t) : t;
      // the X's become random characters: the new entry is somewhere in the template's directory
      w(at, 'mktemp');
      w(path.dirname(at), 'mktemp (a new name in this directory)');
      break;
    }
    case 'mkfifo':
    case 'mknod': {
      const p = getopt(a, 'mZ', ['--mode', '--context']);
      for (const f of prog === 'mknod' ? p.pos.slice(0, 1) : p.pos) w(f, prog);
      break;
    }
    case 'link':
      w(a.filter((x) => !x.startsWith('-'))[1], 'link');
      break;
    case 'rename':
    case 'prename':
    case 'perl-rename': {
      const p = getopt(a, 'e', ['--expr']);
      const expr = vals(p, '-e', '--expr')[0];
      const files = expr !== undefined ? p.pos : p.pos.slice(1);
      for (const f of files) w(f, prog, 'remove');
      if (/\//.test(expr ?? p.pos[0] ?? '')) unknown = `${prog} moves files to names it computes`;
      else for (const f of files) w(f, prog);
      break;
    }
    case 'chattr': {
      const pos = a.filter((x, k) => !/^[-+=][a-zA-Z]+$/.test(x) && a[k - 1] !== '-v' && a[k - 1] !== '-p' && x !== '-v' && x !== '-p' && x !== '-R' && x !== '-V' && x !== '-f');
      // T354 round 3: -R changes every file under each operand
      for (const f of pos) w(f, 'chattr', a.some((x) => /^-[A-Za-z]*R/.test(x)) ? 'tree' : 'write');
      break;
    }
    case 'setfacl': {
      const p = getopt(a, 'mxMX', ['--modify', '--remove', '--modify-file', '--remove-file', '--set', '--set-file']);
      for (const f of p.pos) w(f, 'setfacl', a.some((x) => x === '-R' || x === '--recursive' || /^-[a-zA-Z]*R/.test(x)) ? 'tree' : 'write');
      break;
    }
    case 'ed':
    case 'red':
    case 'ex':
    case 'vim':
    case 'vi':
    case 'nvim':
    case 'nano': {
      const p = getopt(a, prog === 'ed' || prog === 'red' ? 'p' : 'cSuUiTwWorst', ['--cmd']);
      for (const f of p.pos.filter((x) => !x.startsWith('+'))) w(f, prog);
      break;
    }
    case 'python':
    case 'python3':
    case 'pypy3': {
      const k = a.indexOf('-m');
      const mod = k >= 0 ? a[k + 1] : undefined;
      if (!mod) break;
      const rest = a.slice(k + 2);
      if (mod === 'json.tool') w(getopt(rest, '', ['--indent']).pos[1], 'python -m json.tool OUTFILE');
      else if (mod === 'zipfile' || mod === 'tarfile') {
        const c = rest.findIndex((x) => x === '-c' || x === '--create');
        const e = rest.findIndex((x) => x === '-e' || x === '--extract');
        if (c >= 0) w(rest[c + 1], `python -m ${mod} -c`);
        if (e >= 0) w(rest[e + 2] ?? '.', `python -m ${mod} -e`);
      } else if (mod === 'gzip') {
        const d = rest.includes('-d') || rest.includes('--decompress');
        for (const f of rest.filter((x) => !x.startsWith('-'))) d ? w(f.replace(/\.gz$/, ''), 'python -m gzip -d') : w(`${f}.gz`, 'python -m gzip');
      } else if (mod === 'venv' || mod === 'virtualenv') for (const f of rest.filter((x) => !x.startsWith('-'))) w(f, `python -m ${mod}`);
      break;
    }
    case 'curl': {
      // (-o / -O are in shellWrites; these options write files too)
      const p = getopt(a, 'AbcCdDeEFHKmoPQrTuUwxXyYz', ['--dump-header', '--cookie-jar', '--trace', '--trace-ascii', '--stderr', '--libcurl', '--etag-save', '--hsts', '--alt-svc', '--output', '--output-dir', '--data', '--header', '--user-agent', '--user', '--request', '--url', '--form', '--config', '--cookie', '--referer', '--upload-file', '--proxy', '--max-time', '--connect-timeout', '--retry', '--json', '--data-binary', '--data-raw', '--data-urlencode', '--write-out', '--cacert', '--cert', '--key', '--resolve', '--range', '--continue-at', '--limit-rate']);
      for (const v of vals(p, '-D', '--dump-header', '-c', '--cookie-jar', '--trace', '--trace-ascii', '--stderr', '--libcurl', '--etag-save', '--hsts', '--alt-svc')) w(v, 'curl');
      break;
    }
    case 'wget': {
      const p = getopt(a, 'aAbBdDeiIlnoOPQrRtTUwxX', ['--output-file', '--append-output', '--save-cookies', '--warc-file', '--output-document', '--directory-prefix']);
      for (const v of vals(p, '-o', '--output-file', '-a', '--append-output', '--save-cookies')) w(v, 'wget');
      for (const v of vals(p, '--warc-file')) w(`${v}.warc.gz`, 'wget --warc-file');
      break;
    }
    case 'aria2c': {
      const p = getopt(a, 'doi', ['--dir', '--out', '--input-file', '--log']);
      const d = vals(p, '-d', '--dir')[0];
      const o = vals(p, '-o', '--out')[0];
      if (o !== undefined) w(d !== undefined ? path.join(d, o) : o, 'aria2c -o');
      else w(d ?? '.', 'aria2c', 'some');
      for (const v of vals(p, '-l', '--log')) w(v, 'aria2c --log');
      break;
    }
  }
  const c = COMPRESSORS[prog];
  if (c) {
    const p = getopt(a, c.values, ['--suffix', '--threads', '--memlimit', '--format', '--check', '--output', '--quality', '--window']);
    if (!has(p, '-c', '--stdout', '--to-stdout', '-t', '--test', '-l', '--list', '-h', '--help', '-V', '--version', '-L', '--license')) {
      const decompress = c.decompress || has(p, '-d', '--decompress', '--uncompress');
      const keep = has(p, '-k', '--keep') || (c.keep && !has(p, '--rm', '-j'));
      const suffix = vals(p, '-S', '--suffix')[0] ?? c.suffix;
      const o = c.output ? vals(p, c.output, '--output')[0] : undefined;
      const files = c.second && p.pos.length === 2 ? [p.pos[0]!] : p.pos;
      if (c.second && p.pos.length === 2) w(p.pos[1], prog);
      for (const f of files) {
        if (has(p, '-r', '--recursive') && isDir(f)) {
          w(f, `${prog} -r`, 'tree');
          continue;
        }
        if (!(c.second && p.pos.length === 2)) {
          if (o !== undefined) w(o, `${prog} -o`);
          else if (decompress) w(f.endsWith(suffix) ? f.slice(0, -suffix.length) : /\.tgz$/.test(f) ? f.replace(/\.tgz$/, '.tar') : `${f}.out`, prog);
          else w(f + suffix, prog);
        }
        if (!keep) w(f, prog, 'remove');
      }
    }
  }
  // (final review: a program and its subcommand first, `deno fmt`, then the program)
  const subKey = a.find((x) => !x.startsWith('-'));
  const keyed = subKey !== undefined && IN_PLACE[`${prog} ${subKey}`] ? `${prog} ${subKey}` : undefined;
  const ip = keyed ? IN_PLACE[keyed] : IN_PLACE[prog];
  if (ip) {
    const words = keyed ? a.filter((x, k) => k !== a.indexOf(subKey!)) : ip.sub ? (ip.sub.includes(a[0] ?? '') ? a.slice(1) : null) : a;
    if (words) {
      const p = getopt(words, ip.values ?? '', ip.longValues ?? []);
      const on = (ip.when ? has(p, ...ip.when) : true) && !(ip.unless && has(p, ...ip.unless));
      // (with no operand some rewrite the directory they run in; go's `./...` patterns are directories)
      if (on && ip.defaultDir && !p.pos.length) p.pos.push('.');
      p.pos = p.pos.map((x) => (/(?:^|\/)\.\.\.$/.test(x) ? x.replace(/\/?\.\.\.$/, '') || '.' : x));
      if (on) {
        if (prog === 'dos2unix' || prog === 'unix2dos') {
          const nk = words.findIndex((x) => x === '-n' || x === '--newfile');
          if (nk >= 0) w(words[nk + 2], prog);
          else for (const f of p.pos) w(f, prog);
        } else if (prog === 'sponge') w(p.pos[0], 'sponge');
        else
          for (const f of p.pos) {
            w(f, `${keyed ?? prog} (in place)`, isDir(f) ? 'some' : 'write');
            if (isDir(f) && out.length) out[out.length - 1]!.under = { ...(ip.exts ? { exts: ip.exts } : {}), skip: [...VCS_DIRS, ...(ip.skip ?? [])] };
          }
      }
    }
  }
  // eslint/ruff/… also write a report file
  if (prog === 'eslint') for (const v of getopt(a, 'cfo', ['--output-file']).opts.filter(([n]) => n === '-o' || n === '--output-file').map(([, v]) => v)) w(v, 'eslint -o');
  return out.length || unknown ? { writes: out, ...(unknown ? { unknown } : {}), ...(program ? { program: true as const } : {}) } : undefined;
}

/** Programs whose named writes come from this table (shellWrites asks it for them). */
export const NAMED_WRITERS: ReadonlySet<string> = new Set([...Object.keys(IN_PLACE).map((k) => k.split(' ')[0]!), 'sort', 'uniq', 'split', 'csplit', 'awk', 'gawk', 'mawk', 'nawk', 'tar', 'gtar', 'bsdtar', 'zip', '7z', '7za', '7zr', 'unzip', 'cpio', 'patch', 'iconv', 'openssl', 'sdiff', 'pandoc', 'gcc', 'g++', 'cc', 'c++', 'clang', 'clang++', 'ld', 'as', 'nasm', 'rustc', 'javac', 'go', 'ffmpeg', 'convert', 'magick', 'git', 'scp', 'ssh-keygen', 'sqlite3', 'mktemp', 'mkfifo', 'mknod', 'link', 'rename', 'prename', 'perl-rename', 'chattr', 'setfacl', 'ed', 'red', 'ex', 'vim', 'vi', 'nvim', 'nano', 'python', 'python3', 'pypy3', 'curl', 'wget', 'aria2c', 'eslint', ...Object.keys(COMPRESSORS), ...Object.keys(IN_PLACE)]);

/** The top of the work tree `cwd` is in (git apply's paths are relative to it), else `cwd`. */
function gitTop(cwd: string): string {
  for (let d = path.resolve(cwd); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) return d;
    if (path.dirname(d) === d) return path.resolve(cwd);
  }
}

/**
 * The generic rule for a program no table knows: a long output option (`--output F`, `--output-file F`, `--outfile`,
 * `--out-file`, `--output-dir`, `--outdir`, `--out-dir`, `--output-directory`, also `=F`, and `-out F` / `-output F`)
 * names a file it writes. Values that are formats (`--output json`) are not paths.
 */
export function genericOutputs(raw: string[]): NamedWrite[] {
  const out: NamedWrite[] = [];
  const LONG = /^(?:--?(?:output|output-file|outfile|out-file|output-dir|outdir|out-dir|output-directory|output-path|out|outFile|outDir|declarationDir))$/;
  for (let k = 1; k < raw.length; k++) {
    const x = raw[k]!;
    if (x === '--') break;
    const eq = /^(--?[A-Za-z][\w-]*)=(.*)$/.exec(x);
    const name = eq ? eq[1]! : x;
    if (!LONG.test(name)) continue;
    const v = eq ? eq[2]! : raw[k + 1];
    if (!eq) k++;
    if (v === undefined || v === '' || v === '-' || v.startsWith('-') || FORMAT_WORD.test(v)) continue;
    out.push({ path: v, op: /dir|directory/i.test(name) ? 'some' : 'write', by: `${raw[0]} ${name}` });
  }
  return out;
}
