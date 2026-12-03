/**
 * v1.8 "ask once, then remember": the approvals a human gave with "Always allow" for a command that runs
 * project-defined code in auto mode (projectCode.ts, automode.ts).
 *
 * One approval is (the workspace's real path, the exact command line, the working directory relative to the workspace,
 * the fingerprint of the project's build configuration when the human approved). It applies only while all four match:
 * another command, another directory or any change to a build file asks again.
 *
 * Where: `<homeDir>/auto-approvals.json`, the USER's state (homeDir is TUG_HOME or ~/.tugline; a project config can
 * never name it, config.ts T383). No config key, project file or environment variable adds an approval: the only writer
 * is the human's "Always allow" answer (and `tug auto approvals clear` removes them). The file is written 0600 through a
 * temp file and rename (a reader never sees half of it), under a lock; one that is not a valid approvals file, or that
 * another user owns or can write, is ignored (nothing is remembered from it) and reported.
 */
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite, withFileLock } from '../org/state.js';
import { physicalPath } from '../util/physicalPath.js';

export const APPROVALS_FILE = 'auto-approvals.json';
/** At most this many approvals are kept (the oldest go first). */
export const MAX_APPROVALS = 2000;

export interface ApprovalKey {
  /** The workspace's real path. */
  workspace: string;
  /** The command line, exactly (see normaliseCommandLine). */
  command: string;
  /** The working directory relative to the workspace ('' = the workspace itself). */
  cwd: string;
}

export interface StoredApproval extends ApprovalKey {
  fingerprint: string;
  /** How many build files the fingerprint covers (shown in listings). */
  files: number;
  createdAt: string;
}

export function approvalsFile(homeDir: string): string {
  return path.join(homeDir, APPROVALS_FILE);
}

/**
 * The command line an approval is for: trimmed (the shell tool runs the trimmed line); spaces and tabs between words
 * are collapsed only on a line where they cannot change the meaning: no quote, no backslash, no newline or carriage return and no
 * here-document (T335 final review: a newline separates COMMANDS, so `make test<newline>lint` is not `make test lint`;
 * any other character, a no-break space or a form feed included, is part of a word for the shell). Any other line is
 * kept byte for byte.
 */
export function normaliseCommandLine(command: string): string {
  // trimmed as the shell tool trims it before it runs it (what runs is the trimmed line)
  const t = command.trim();
  if (/["'\\\n\r]|<</.test(t)) return t;
  return t.replace(/[ \t]+/g, ' ');
}

export function approvalKey(workspace: string, command: string, cwd?: string): ApprovalKey | null {
  const ws = physicalPath(workspace);
  const dir = physicalPath(path.resolve(workspace, cwd ?? '.'));
  const rel = path.relative(ws, dir);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return { workspace: ws, command: normaliseCommandLine(command), cwd: rel.split(path.sep).join('/') };
}

const same = (a: ApprovalKey, b: ApprovalKey) => a.workspace === b.workspace && a.command === b.command && a.cwd === b.cwd;

function valid(e: unknown): e is StoredApproval {
  const x = e as StoredApproval;
  return !!x && typeof x === 'object' && typeof x.workspace === 'string' && typeof x.command === 'string' && typeof x.cwd === 'string' && typeof x.fingerprint === 'string' && /^[0-9a-f]{64}$/.test(x.fingerprint) && typeof x.createdAt === 'string';
}

/** The stored approvals, or none with the reason when the file is not one this user alone controls. */
export function readApprovals(homeDir: string): { approvals: StoredApproval[]; problem?: string } {
  const file = approvalsFile(homeDir);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch {
    return { approvals: [] };
  }
  if (!st.isFile()) return { approvals: [], problem: `${file} is not a regular file; ignored` };
  if (process.platform !== 'win32') {
    if ((st.mode & 0o022) !== 0) return { approvals: [], problem: `${file} can be written by other users; ignored (remove it, or chmod 600 it)` };
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return { approvals: [], problem: `${file} belongs to another user; ignored` };
  }
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8')) as { v?: unknown; approvals?: unknown };
    if (!j || j.v !== 1 || !Array.isArray(j.approvals)) return { approvals: [], problem: `${file} is not an approvals file; ignored` };
    return { approvals: j.approvals.filter(valid) };
  } catch (e) {
    return { approvals: [], problem: `${file} cannot be read (${(e as Error).message}); ignored` };
  }
}

/** 'match': approved for this build configuration; 'changed': approved, but a build file changed since; else 'none'. */
export function lookupApproval(homeDir: string, key: ApprovalKey, fingerprint: string): 'match' | 'changed' | 'none' {
  const found = readApprovals(homeDir).approvals.filter((a) => same(a, key));
  if (found.some((a) => a.fingerprint === fingerprint)) return 'match';
  return found.length ? 'changed' : 'none';
}

function write(homeDir: string, approvals: StoredApproval[]): void {
  atomicWrite(approvalsFile(homeDir), JSON.stringify({ v: 1, approvals }, null, 1) + '\n');
}

/** Remember the human's "Always allow" (replaces an older approval of the same command, directory and workspace). */
export function rememberApproval(homeDir: string, key: ApprovalKey, fingerprint: string, files: number, now = new Date()): void {
  if (!/^[0-9a-f]{64}$/.test(fingerprint)) throw new Error('not a build-configuration fingerprint');
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  withFileLock(approvalsFile(homeDir), () => {
    const r = readApprovals(homeDir);
    // a file we must not trust is replaced, not merged into
    const kept = (r.problem ? [] : r.approvals).filter((a) => !same(a, key));
    kept.push({ ...key, fingerprint, files, createdAt: now.toISOString() });
    write(homeDir, kept.slice(-MAX_APPROVALS));
  });
}

/** Remove approvals (all, or one workspace's); returns how many were removed. */
export function clearApprovals(homeDir: string, workspace?: string): number {
  if (!fs.existsSync(approvalsFile(homeDir))) return 0;
  return withFileLock(approvalsFile(homeDir), () => {
    const r = readApprovals(homeDir);
    const ws = workspace === undefined ? undefined : physicalPath(workspace);
    const kept = ws === undefined || r.problem ? [] : r.approvals.filter((a) => a.workspace !== ws);
    const removed = r.approvals.length - kept.length;
    write(homeDir, kept);
    return removed;
  });
}
