/**
 * v1.8 F017/F018: experimental features and the editor. The `tugline.experimental.<key>` context keys drive the
 * `when` clauses in package.json (the arena entries are hidden while `tugline.experimental.arena` is false); the
 * commands themselves also refuse with the one-line message, so a keybinding or the command API cannot reach them.
 * Pure (no `vscode` import) so node tests cover it.
 */
import { EXPERIMENTAL_KEYS, experimentalEnabled, experimentalOffLine, takeExperimentalNotices, type ExperimentalConfig, type ExperimentalKey } from '../../src/core/experimental.js';

export const CONTEXT_PREFIX = 'tugline.experimental.';

/** Context key name and value per experimental feature. */
export function experimentalContextKeys(cfg: { experimental?: ExperimentalConfig }): Record<string, boolean> {
  return Object.fromEntries(EXPERIMENTAL_KEYS.map((k) => [`${CONTEXT_PREFIX}${k}`, experimentalEnabled(cfg, k)]));
}

/** Set every context key through `setContext(key, value)`. */
export function syncExperimentalContext(cfg: { experimental?: ExperimentalConfig }, setContext: (key: string, value: boolean) => void): void {
  for (const [k, v] of Object.entries(experimentalContextKeys(cfg))) setContext(k, v);
}

/** Entry-point guard: undefined when the feature is on, else the one line to show the user. */
export function experimentalRefusal(cfg: { experimental?: ExperimentalConfig }, key: ExperimentalKey): string | undefined {
  return experimentalEnabled(cfg, key) ? undefined : experimentalOffLine(key);
}

/** The one-time migration notices (each shown once per Tugline home). */
export function migrationNotices(cfg: { homeDir: string; experimentalMigrated?: ExperimentalKey[] }): string[] {
  return takeExperimentalNotices(cfg);
}
