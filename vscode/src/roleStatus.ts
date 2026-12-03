/**
 * F014: which profile serves each auxiliary model role (compaction, auto-mode classifier, commit messages, docs, web
 * extraction, goal verifier), for the status bar tooltip and the chat's model button. Pure (no `vscode` import); the
 * table itself is `ROLE_TABLE` in src/core/context/settings.ts, the same one `tug doctor` prints.
 */
import type { HarnessConfig } from '../../src/core/config.js';
import { roleReport, roleWarnings } from '../../src/core/context/settings.js';

export interface RoleLine {
  role: string;
  what: string;
  profile: string;
  model: string;
  source: string;
}

/** Roles other than the main loop, with the profile that serves each. */
export function roleLines(cfg: HarnessConfig): RoleLine[] {
  return roleReport(cfg).filter((r) => r.role !== 'main');
}

/** One line per role: `summarizer: small (llama3.2:3b) via smallProfile`; then a warning per setting that names no profile. */
export function roleSummary(cfg: HarnessConfig): string {
  return [
    ...roleLines(cfg).map((r) => `${r.role}: ${r.profile}${r.model && r.model !== r.profile ? ` (${r.model})` : ''} via ${r.source}`),
    ...roleWarnings(cfg).map((w) => `warning: ${w}`),
  ].join('\n');
}
