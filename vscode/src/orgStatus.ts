/**
 * v1.8 F032: the org config bundle in VS Code's status bar (the sandbox item: its text gains "org vN", its tooltip the
 * same line `tug doctor` prints). Warning style when the bundle in force has expired, when none is in force, or when
 * the last fetch was refused after it was accepted. Pure (no `vscode` import).
 */
import type { HarnessConfig } from '../../src/core/config.js';
import { describeOrg, orgNeedsAttention } from '../../src/core/org/apply.js';

export interface OrgBadge {
  /** appended to the sandbox item's text */
  suffix: string;
  tooltip: string;
  level: 'ok' | 'warn';
}

export function orgBadge(cfg: HarnessConfig): OrgBadge | undefined {
  const o = cfg.managed?.org;
  if (!o) return undefined;
  const a = o.applied;
  const level = orgNeedsAttention(o) ? 'warn' : 'ok';
  return {
    suffix: a ? ` · org v${a.version}${a.expired ? ' (expired)' : ''}` : ' · org: none',
    tooltip: `Org config: ${describeOrg(o)}${o.changed.length ? `\nApplied: ${o.changed.join('; ')}` : ''}`,
    level,
  };
}
