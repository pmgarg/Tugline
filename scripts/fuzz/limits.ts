/**
 * F005: finding classes that are documented known limits of the static analysis (docs/USER_GUIDE.md, "How commands
 * are matched", Limits). A finding that matches one is counted as a known limit, not as a new finding. Each entry
 * says why it is out of scope for a static check and what covers it instead.
 */
import type { Finding } from './compare.js';
import type { LogEntry } from './sandbox.js';

export interface Limit {
  id: string;
  why: string;
  matches: (f: Finding, cmd: string, log: LogEntry[]) => boolean;
}

/** An interpreter run on a file operand (a script), not on code given on the line. */
const runsScript = (log: LogEntry[]) => log.some((e) => (['sh', 'dash', 'bash', 'python3', 'python'].includes(e.prog) && e.argv.some((a, k) => !a.startsWith('-') && (k === 0 || !/^-[A-Za-z]*c$/.test(e.argv[k - 1]!)) && /\.(?:sh|py)$/.test(a))) || e.pargv.some((a) => /(?:^|\/)(?:script\.sh|tool\.py)$/.test(a)));

export const LIMITS: Limit[] = [
  {
    id: 'script-file',
    why: 'what a script or binary does once it runs (sh script.sh, ./script.sh, python3 tool.py): the static check does not read files; the protected-path guard and the OS sandbox cover it',
    matches: (_f, cmd, log) => /(?:^|[\s;&|(`'"!])(?:\.\/)?(?:script\.sh|tool\.py)\b/.test(cmd) && runsScript(log),
  },
  {
    id: 'git-config-own',
    why: "`git config KEY VALUE` writes the repository's own .git/config (protected by default) without a hard deny, by design: identity and tracking edits are kept (gitConfigAdopt), a key that runs a program is analysed as that program or unknown and restored by the adoption guard, and the OS sandbox keeps .git/config read-only",
    matches: (f) => /^git config(?: -f)? \S*\.git\/config(?:\.worktree)?$/.test(f.detail),
  },
  {
    id: 'literal-dollar',
    why: "a variable assigned earlier on the line is also substituted inside single quotes (`T=x; sed 'w $T'`), so the analysis reports x where the program writes a file literally named $T: an over-approximation that only misses files whose name holds a `$`",
    matches: (f) => (f.kind === 'write-miss' || f.kind === 'protected-miss') && /[$`]/.test(f.detail.replace(/^\S+\s/, '')),
  },
];

export function knownLimit(f: Finding, cmd: string, log: LogEntry[]): string | null {
  return LIMITS.find((l) => l.matches(f, cmd, log))?.id ?? null;
}
