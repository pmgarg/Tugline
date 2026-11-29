/**
 * v1.8 F023/F024 (N48): per-worktree isolation for agents that work in their own git worktree (a subagent or
 * workflow item with `isolation: "worktree"`, a teammate, a nested subagent, a task-board card).
 *
 * An isolated agent's config carries a `WorktreeIsolation` under a module-private symbol (never from a config file:
 * JSON has no symbols, and spreading a config keeps it), and its permission policy carries the same description:
 *   - the OS sandbox (sandbox/index.ts) uses `root` as the ONLY writable workspace, whatever workspace another agent
 *     sharing a config object last ran a command in, adds the member's own temp directory (TMPDIR), and re-binds the
 *     main checkout (and the board's worktree directory) read-only after every writable bind. Sibling worktrees live
 *     in the OS temp directory (`oh-wt-*`), which bwrap replaces with an empty tmpfs, or under the hidden harness home:
 *     a member can neither see nor write them.
 *   - the permission policy hard-denies a write (file tool or a shell command's detected target) into the main
 *     checkout or another worktree, before the sandbox is even reached (the only layer when no sandbox runs).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface WorktreeIsolation {
  /** the member's workspace inside its worktree: its only writable checkout */
  root: string;
  /** the member's own temp directory (TMPDIR), removed with the worktree */
  tmp: string;
  /** the main checkout (repository top level) */
  repoRoot: string;
  /** read-only over every writable bind: the main checkout, the board's worktree directory … */
  readOnly: string[];
  /** directory name prefixes (absolute) that hold other agents' worktrees */
  foreignPrefixes: string[];
  /** for messages: "worktree oh/abc" */
  label: string;
}

const KEY = Symbol('tugline.worktreeIsolation');

function real(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

const inside = (child: string, parent: string): boolean => {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/** The temp-dir prefix every harness worktree (and its temp directory) is created under. */
export function tmpWorktreePrefix(): string {
  return path.join(real(os.tmpdir()), 'oh-wt-');
}

/** A copy of `cfg` whose commands are pinned to `iso` (the original is not changed). */
export function withIsolation<T extends object>(cfg: T, iso: WorktreeIsolation): T {
  return { ...cfg, [KEY]: iso } as T;
}

export function isolationOf(cfg: object | undefined): WorktreeIsolation | undefined {
  return cfg ? ((cfg as Record<symbol, unknown>)[KEY] as WorktreeIsolation | undefined) : undefined;
}

/**
 * Build the isolation for a worktree: `worktreeRoot` is the worktree's top level, `workspace` the member's workspace
 * inside it. Creates the member's temp directory next to the worktree (`<root>.tmp`, so it is under a foreign prefix
 * for every other member). `extraReadOnly`: further roots holding other members' worktrees (the board's directory).
 */
export function makeIsolation(o: { worktreeRoot: string; workspace: string; repoRoot: string; branch: string; extraReadOnly?: string[]; parent?: WorktreeIsolation }): WorktreeIsolation {
  const tmp = `${real(o.worktreeRoot)}.tmp`;
  fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
  const repoRoot = real(o.repoRoot);
  const readOnly = [...new Set([...(o.parent?.readOnly ?? []), repoRoot, ...(o.extraReadOnly ?? []).map(real)])];
  const foreignPrefixes = [...new Set([...(o.parent?.foreignPrefixes ?? []), tmpWorktreePrefix(), ...(o.extraReadOnly ?? []).map((d) => real(d) + path.sep)])];
  return { root: real(o.workspace), tmp: real(tmp), repoRoot, readOnly, foreignPrefixes, label: `worktree ${o.branch}` };
}

/** Remove the member's temp directory (the worktree itself is removed by the worktree code). */
export function releaseIsolation(iso: WorktreeIsolation | undefined): void {
  if (!iso) return;
  try {
    if (iso.tmp.startsWith(tmpWorktreePrefix()) || /\.tmp$/.test(iso.tmp)) fs.rmSync(iso.tmp, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

/** Why a write to `abs` leaves the member's own worktree for the main checkout or another worktree, or undefined. */
export function foreignWrite(iso: WorktreeIsolation, abs: string): string | undefined {
  const r = real(abs);
  // a path that does not exist yet: judge its nearest existing ancestor (a new file in a sibling's worktree)
  let probe = r;
  while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
  const target = fs.existsSync(probe) ? path.join(real(probe), path.relative(probe, r)) : r;
  if (inside(target, iso.root) || inside(target, iso.tmp)) return undefined;
  if (iso.readOnly.some((d) => inside(target, d))) return `refusing to write ${abs}: this agent works in its own ${iso.label}; the main checkout${iso.readOnly.length > 1 ? ' and the other worktrees' : ''} are read-only to it (its work reaches the main checkout only through the merge queue)`;
  if (iso.foreignPrefixes.some((p) => target.startsWith(p))) return `refusing to write ${abs}: it is in another agent's worktree; this agent may only write its own ${iso.label}`;
  return undefined;
}
