/**
 * v1.8 T432: an agent's write scope (`permissions.writeOnly`) enforced by the OS sandbox, not only by the policy.
 *
 * A subagent narrowed by `roots` to part of the workspace (writeOnly `<root>/**`), an agent definition or workflow
 * item that does the same, the doc-sync agent (docs.sync.writeOnly) and an agent with `permissions.writeOnly` in its
 * config may only write the scope's paths. The permission policy refuses a file-tool write or a shell command's
 * DETECTED target elsewhere; a script the static analysis cannot see into (`node w.js`, `sh x.sh`, `python3 t.py`)
 * is left to the OS sandbox, which therefore keeps the workspace read-only except the directories the scope allows.
 *
 * Where the scope comes from (`writeScopeOf`): the config carries it under a module-private symbol (`withWriteScope`,
 * never from a config file: JSON has no symbols, and spreading a config keeps it), as a live view of the agent's
 * policy (spawnChild) or a fixed list (doc-sync); and `permissions.writeOnly` in the config itself (the same source
 * docs/register.ts gives the root agent's policy). Both present: their intersection, like the policy's narrowing.
 *
 * Deriving writable paths from a glob (`scopeTargets`, string-level, then `resolveWriteScope` on the filesystem):
 *   - braces are expanded first (`{docs,site}/**` → `docs/**`, `site/**`);
 *   - a glob with a wildcard: its longest literal DIRECTORY prefix (`docs/**` → docs/, `src/a/*.ts` → src/a/,
 *     `src/**\/test/*.ts` → src/): the whole directory is writable to commands (broader than the glob; the policy still
 *     refuses what the glob does not match for file tools and detected targets);
 *   - a wildcard only in a single top-level segment (`*.md`, `CHANGELOG*`): the existing top-level regular FILES it
 *     matches, each writable on its own (a new top-level file cannot be created by a command; the file tools can);
 *   - a literal path (`README.md`): that file when it exists as a regular file (a directory or a missing path: nothing,
 *     the policy only allows that exact path);
 *   - a pattern that matches nothing inside the workspace grants nothing: absolute (`/x/**`), `..`, `.` or empty
 *     segments (`a/../b/**`, `docs//*`), a trailing slash (`docs/`);
 *   - NOT narrowable: a leading recursive or directory wildcard (`**\/*.md`, `**`, `*\/docs/**`, `{a,b}*\/x`) and a
 *     negation (`!src/**`, which matches everything else). One such glob makes the scope not narrowable: the
 *     workspace stays writable to commands (the policy alone enforces the scope, as before) and the agent is told so.
 * Every derived path must exist when the command starts and resolve (real path) inside the workspace; symlinked
 * files are skipped (a bind follows the link). A writeOnly of [] is narrowable to nothing: the workspace is read-only.
 */
import fs from 'node:fs';
import path from 'node:path';
import picomatch from 'picomatch';
import { within } from './settings.js';
import { globWithin } from '../permissions/authority.js';

const KEY = Symbol('tugline.writeScope');
const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';

/** What the config carries: the globs (or a live view of the agent's policy) and the workspace they are relative to. */
interface ScopeSource {
  globs: readonly string[] | (() => readonly string[] | undefined);
  root?: string;
}

/** A copy of `cfg` whose commands are confined to `globs` (relative to `root`, the agent's workspace). */
export function withWriteScope<T extends object>(cfg: T, globs: readonly string[] | (() => readonly string[] | undefined), root?: string): T {
  return { ...cfg, [KEY]: { globs: typeof globs === 'function' ? globs : [...globs], root } satisfies ScopeSource } as T;
}

function configWriteOnly(cfg: object): string[] | undefined {
  const w = (cfg as { permissions?: { writeOnly?: unknown } }).permissions?.writeOnly;
  return Array.isArray(w) && w.every((x) => typeof x === 'string') ? (w as string[]) : undefined;
}

/** The write scope a config's commands are confined to (undefined: no scope, the workspace is writable). */
export function writeScopeOf(cfg: object | undefined): { globs: string[]; root?: string } | undefined {
  if (!cfg) return undefined;
  const src = (cfg as Record<symbol, unknown>)[KEY] as ScopeSource | undefined;
  const own = src ? (typeof src.globs === 'function' ? src.globs() : src.globs) : undefined;
  const conf = configWriteOnly(cfg);
  if (own && conf) return { globs: own.filter((g) => globWithin(g, conf)), root: src?.root };
  if (own) return { globs: [...own], root: src?.root };
  if (conf) return { globs: [...conf] };
  return undefined;
}

// ------------------------------------------------------------ string level

const MAGIC = /[*?[\]{}()!+@|\\]/;
const MAX_EXPANSIONS = 64;

/** Expand `{a,b}` alternatives (nested too). Ranges (`{1..3}`) and a brace without a comma stay as they are. */
export function expandBraces(glob: string, limit = MAX_EXPANSIONS): string[] {
  let out = [glob];
  for (let guard = 0; guard < 16; guard++) {
    let changed = false;
    const next: string[] = [];
    for (const g of out) {
      const alt = firstAlternation(g);
      if (!alt) {
        next.push(g);
        continue;
      }
      changed = true;
      for (const opt of alt.options) next.push(g.slice(0, alt.start) + opt + g.slice(alt.end + 1));
    }
    out = next;
    if (out.length > limit) return [glob]; // too many to list: analysed as one pattern (the braces are wildcards)
    if (!changed) break;
  }
  return [...new Set(out)];
}

/** The first `{…}` with a top-level comma: its span and options. */
function firstAlternation(g: string): { start: number; end: number; options: string[] } | undefined {
  for (let i = 0; i < g.length; i++) {
    if (g[i] === '\\') {
      i++;
      continue;
    }
    if (g[i] !== '{') continue;
    let depth = 0;
    const cuts: number[] = [];
    for (let j = i; j < g.length; j++) {
      const c = g[j];
      if (c === '\\') {
        j++;
        continue;
      }
      if (c === '{') depth++;
      else if (c === '}') {
        depth--;
        if (depth === 0) {
          if (!cuts.length) break; // `{a}` or a range: not an alternation
          const parts: string[] = [];
          let from = i + 1;
          for (const k of cuts) {
            parts.push(g.slice(from, k));
            from = k + 1;
          }
          parts.push(g.slice(from, j));
          return { start: i, end: j, options: parts };
        }
      } else if (c === ',' && depth === 1) cuts.push(j);
    }
  }
  return undefined;
}

/** One glob's writable target, relative to the workspace (posix separators). */
export type ScopeTarget =
  | { kind: 'dir'; rel: string; glob: string }
  | { kind: 'file'; rel: string; glob: string }
  /** the existing top-level files matching a one-segment pattern */
  | { kind: 'top-files'; pattern: string; glob: string };

export interface ScopeTargets {
  targets: ScopeTarget[];
  /** globs that grant nothing inside the workspace (and why) */
  empty: { glob: string; why: string }[];
  /** globs that cannot be narrowed to directories (and why): the workspace must stay writable */
  unnarrowable: { glob: string; why: string }[];
}

/** String-level derivation of what each glob makes writable (see the module comment). */
export function scopeTargets(globs: readonly string[]): ScopeTargets {
  const out: ScopeTargets = { targets: [], empty: [], unnarrowable: [] };
  for (const glob of globs) {
    const g0 = glob.trim();
    if (g0.startsWith('!')) {
      out.unnarrowable.push({ glob, why: 'a negated glob matches every other path' });
      continue;
    }
    for (const g of expandBraces(g0)) {
      const p = g.startsWith('./') ? g.slice(2) : g;
      if (!p) {
        out.empty.push({ glob, why: 'empty' });
        continue;
      }
      if (p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p)) {
        out.empty.push({ glob, why: 'absolute: writeOnly globs match paths relative to the workspace' });
        continue;
      }
      const segs = p.split('/');
      if (segs.some((s) => s === '' || s === '.' || s === '..')) {
        out.empty.push({ glob, why: 'an empty, "." or ".." segment never matches a path inside the workspace' });
        continue;
      }
      const i = segs.findIndex((s) => MAGIC.test(s));
      if (i === -1) out.targets.push({ kind: 'file', rel: segs.join('/'), glob });
      else if (i > 0) out.targets.push({ kind: 'dir', rel: segs.slice(0, i).join('/'), glob });
      else if (segs.length === 1 && !segs[0]!.includes('**')) out.targets.push({ kind: 'top-files', pattern: segs[0]!, glob });
      else out.unnarrowable.push({ glob, why: 'it starts with a wildcard directory (it can match anywhere in the workspace)' });
    }
  }
  return out;
}

// ------------------------------------------------------------ filesystem level

export interface ResolvedWriteScope {
  /** false: a glob cannot be narrowed; the workspace stays writable and only the policy enforces the scope */
  narrowable: boolean;
  /** writable directories inside the workspace (real paths) */
  dirs: string[];
  /** writable regular files inside the workspace (real paths), outside every directory above */
  files: string[];
  /** why globs grant nothing or could not be narrowed, for notices */
  notes: string[];
}

/** Cap on the top-level files one one-segment pattern may grant individually (more: not narrowable). */
export const MAX_TOP_FILES = 256;

function real(p: string): string | undefined {
  try {
    return fs.realpathSync(p);
  } catch {
    return undefined;
  }
}

/**
 * The paths a scope makes writable inside `workspace` (both as the command sees them: `workspace` is the sandbox's
 * workspace). `root` is the directory the globs are relative to (the agent's workspace; default `workspace`).
 * Results are deduplicated, and a path inside another result is dropped.
 */
export function resolveWriteScope(workspace: string, globs: readonly string[], root: string = workspace): ResolvedWriteScope {
  const ws = real(workspace) ?? path.resolve(workspace);
  const base = real(root) ?? path.resolve(root);
  const t = scopeTargets(globs);
  const notes = [...t.empty.map((e) => `${e.glob}: grants nothing (${e.why})`), ...t.unnarrowable.map((u) => `${u.glob}: not narrowable (${u.why})`)];
  if (t.unnarrowable.length) return { narrowable: false, dirs: [], files: [], notes };
  const dirs = new Set<string>();
  const files = new Set<string>();
  const inWs = (r: string) => within(r, ws);
  for (const x of t.targets) {
    if (x.kind === 'top-files') {
      const match = picomatch(x.pattern, { dot: true, nocase: CASE_INSENSITIVE_FS });
      let names: string[] = [];
      try {
        names = fs.readdirSync(base).filter((n) => match(n));
      } catch {
        names = [];
      }
      const regular = names.filter((n) => {
        try {
          return fs.lstatSync(path.join(base, n)).isFile();
        } catch {
          return false;
        }
      });
      if (regular.length > MAX_TOP_FILES) return { narrowable: false, dirs: [], files: [], notes: [...notes, `${x.glob}: not narrowable (it matches more than ${MAX_TOP_FILES} top-level files)`] };
      for (const n of regular) {
        const r = real(path.join(base, n));
        if (r && inWs(r)) files.add(r);
      }
      continue;
    }
    const abs = path.join(base, ...x.rel.split('/'));
    let st: fs.Stats;
    try {
      st = fs.lstatSync(abs);
    } catch {
      notes.push(`${x.glob}: ${x.rel} does not exist, so commands cannot write it (the file tools can create it)`);
      continue;
    }
    const r = real(abs);
    if (!r || !inWs(r)) {
      notes.push(`${x.glob}: ${x.rel} resolves outside the workspace: not writable to commands`);
      continue;
    }
    if (x.kind === 'dir') {
      if (fs.statSync(r).isDirectory()) dirs.add(r);
      else notes.push(`${x.glob}: ${x.rel} is not a directory: grants nothing`);
    } else if (st.isFile()) files.add(r);
    else if (st.isSymbolicLink()) notes.push(`${x.glob}: ${x.rel} is a symbolic link: not writable to commands`);
    else notes.push(`${x.glob}: ${x.rel} is a directory; the glob matches only the path itself (use ${x.rel}/** for its contents)`);
  }
  const d = [...dirs].sort((a, b) => a.length - b.length).filter((p, i, all) => !all.slice(0, i).some((q) => within(p, q)));
  const f = [...files].filter((p) => !d.some((q) => within(p, q))).sort();
  return { narrowable: true, dirs: d, files: f, notes };
}

/** The scope a config's commands get in `workspace`, resolved; undefined when the config has no scope. */
export function writeScopeFor(cfg: object, workspace: string): ResolvedWriteScope | undefined {
  const s = writeScopeOf(cfg);
  if (!s) return undefined;
  return resolveWriteScope(workspace, s.globs, s.root ?? workspace);
}
