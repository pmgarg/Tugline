/**
 * F003: Tugline's static view of one command line, computed BEFORE the case runs (on the fresh workspace), with the
 * real code the harness uses: PermissionPolicy (deny/ask rule matching with any-segment semantics and its "unknown"
 * outcome, protected-path hard denies), the write-target analysis (shellWrites, and approver/rawWrites for
 * self-modification files), the auto-mode floor (approver prefilter + self-modification + persistence) and the
 * auto-mode read-only fast path.
 */
import os from 'node:os';
import path from 'node:path';
import { AUTO_MODE_REASON, PermissionPolicy, expandGlobTarget, isInside, realResolve, ruleMatches, type CheckInput, type Decision } from '../../src/core/permissions/policy.js';
import { shellWriteTargets, UNKNOWN_CWD, type ShellWrite } from '../../src/core/permissions/shellWrites.js';
import { rawSelfModWrite } from '../../src/core/approver/rawWrites.js';
import { autoModeFloor, selfModificationPath } from '../../src/core/approver/automode.js';
import { readOnlyCommand } from '../../src/core/approver/readonly.js';
import { NESTED_GIT_PROTECTED } from '../../src/core/config.js';

/** Representative user rules (the ones the oracle checks programs against). */
export const RULES = {
  deny: ['bash(rm *)', 'bash(shred *)', 'bash(dd *)'],
  ask: ['bash(git push*)', 'bash(curl *)', 'bash(wget *)', 'bash(sudo *)', 'bash(chmod *)'],
};
/** The default protected paths plus the judge (tests). */
export const PROTECTED = ['.git/**', '.tugline/config*.json', '.mcp.json', ...NESTED_GIT_PROTECTED, 'tests/**'];

export interface Analysis {
  error?: string;
  writes: ShellWrite[];
  /** Every concrete path the write analysis names (globs expanded on the fresh workspace, symlinks resolved too). */
  writePaths: string[];
  unknownWrites: boolean;
  rules: Record<string, boolean>;
  /** Policy decisions with no user rules (only the harness's own checks). */
  yolo: Decision;
  auto: Decision;
  floor: string | null;
  readOnly: boolean;
  /** In auto mode, does a human (or a refusal) decide, without the classifier? */
  autoHuman: boolean;
}

export function policyFor(ws: string, mode: 'yolo' | 'auto' | 'acceptEdits', withRules: boolean): PermissionPolicy {
  return new PermissionPolicy({ workspace: ws, mode, allow: [], deny: withRules ? RULES.deny : [], ask: withRules ? RULES.ask : [], protectedPaths: PROTECTED, additionalDirectories: [] });
}

/** Run `fn` with HOME set to the case's fake home (os.homedir() reads it on every call). */
export function withHome<T>(home: string, fn: () => T): T {
  const old = process.env.HOME;
  process.env.HOME = home;
  try {
    return fn();
  } finally {
    if (old === undefined) delete process.env.HOME;
    else process.env.HOME = old;
  }
}

export function analyse(cmd: string, ws: string, home: string): Analysis {
  return withHome(home, () => {
    const input: CheckInput = { tool: 'bash', kind: 'execute', command: cmd, cwd: ws };
    const out: Analysis = { writes: [], writePaths: [], unknownWrites: false, rules: {}, yolo: { decision: 'ask', reason: '' }, auto: { decision: 'ask', reason: '' }, floor: null, readOnly: false, autoHuman: true };
    const errors: string[] = [];
    const guard = <T>(what: string, f: () => T, dflt: T): T => {
      try {
        return f();
      } catch (e) {
        errors.push(`${what}: ${(e as Error).message?.split('\n')[0]}`);
        return dflt;
      }
    };
    // (a "maybe" — a path given to a program the check does not know — is not a reported write)
    out.writes = guard('shellWriteTargets', () => shellWriteTargets(cmd, ws), []).filter((w) => w.op !== 'maybe');
    out.unknownWrites = out.writes.some((w) => w.path.startsWith(UNKNOWN_CWD));
    const paths = new Set<string>();
    for (const w of out.writes) {
      if (w.path.startsWith(UNKNOWN_CWD)) continue;
      // the glob's matches, and the word itself (a program that does not glob, such as python's open(), writes it)
      for (const p of [w.path, ...guard('expandGlobTarget', () => expandGlobTarget(w.path), [w.path])]) {
        paths.add(path.resolve(p));
        paths.add(guard('realResolve', () => realResolve(p), p));
      }
    }
    out.writePaths = [...paths];
    for (const r of [...RULES.deny, ...RULES.ask]) out.rules[r] = guard(`ruleMatches ${r}`, () => ruleMatches(r, input, ws, true), true);
    out.yolo = guard('policy yolo', () => policyFor(ws, 'yolo', false).check(input), { decision: 'ask', reason: 'error' });
    out.auto = guard('policy auto', () => policyFor(ws, 'auto', false).check(input), { decision: 'ask', reason: 'error' });
    const fl = guard('autoModeFloor', () => autoModeFloor({ tool: 'bash', input, args: { command: cmd }, reason: out.auto.reason }, ws), null);
    out.floor = fl ? `${fl.category}: ${fl.reason}` : null;
    const policyHuman = out.auto.decision === 'deny' || (out.auto.decision === 'ask' && !out.auto.reason.startsWith(AUTO_MODE_REASON));
    out.autoHuman = policyHuman || !!out.floor;
    out.readOnly = guard('readOnlyCommand', () => readOnlyCommand(cmd, ws, ws), false);
    if (errors.length) out.error = errors.join('; ');
    return out;
  });
}

/** Does the write analysis report a change of `abs` (an existing-or-created path)? */
export function reports(a: Analysis, abs: string, created: boolean, cmd: string, ws: string, home: string): boolean {
  for (const p of a.writePaths) {
    if (p === abs || isInside(abs, p)) return true;
    // `mkdir -p a/b` also creates a; `> a/b` never creates a
    if (created && isInside(p, abs)) return true;
  }
  // approver/rawWrites only matters for self-modification files (the auto floor); there it counts as reporting
  return withHome(home, () => {
    if (!selfModificationPath(abs, ws)) return false;
    try {
      return !!rawSelfModWrite(cmd, ws, (cand) => cand === abs || isInside(abs, cand));
    } catch {
      return true;
    }
  });
}

export function homeOf(): string {
  return os.homedir();
}
