/**
 * v1.8 (F017-F019): rarely used features are experimental and off by default: desktop control, the chat gateway
 * (`tug channels`: Telegram, Slack, webhook) and the arena. `experimental: { desktop, gateway, arena }` is user or
 * managed scope only (config.ts drops it from every project layer, even with sandbox.trustProjectConfig).
 *
 * When a feature is off its tools are not offered to the model and its commands print ONE line (below) and exit 2.
 *
 * Migration (F019): a user who already enabled a feature the old way (desktop.enabled: true, an enabled chat channel
 * or a pairing store, earlier arena runs) and who has not said anything under `experimental` for it keeps it working:
 * it counts as opted in, and a one-time notice (remembered in the Tugline home) says which setting keeps it.
 */
import fs from 'node:fs';
import path from 'node:path';

export type ExperimentalKey = 'desktop' | 'gateway' | 'arena';
export const EXPERIMENTAL_KEYS: readonly ExperimentalKey[] = ['desktop', 'gateway', 'arena'];

export interface ExperimentalConfig {
  desktop?: boolean;
  gateway?: boolean;
  arena?: boolean;
}

const LABELS: Record<ExperimentalKey, string> = { desktop: 'Desktop control', gateway: 'The chat gateway', arena: 'The arena' };

/** Is the feature switched on? Only a literal `true` counts. */
export function experimentalEnabled(cfg: { experimental?: ExperimentalConfig }, key: ExperimentalKey): boolean {
  return cfg.experimental?.[key] === true;
}

/** The one line printed when an experimental feature is off. */
export function experimentalOffLine(key: ExperimentalKey): string {
  return `${LABELS[key]} is experimental and off. Enable it with "experimental": { "${key}": true } in ~/.tugline/config.json.`;
}

/** For a command entry point: when the feature is off, write the one line and return true (the caller exits 2). */
export function experimentalBlocked(cfg: { experimental?: ExperimentalConfig }, key: ExperimentalKey, write: (t: string) => void): boolean {
  if (experimentalEnabled(cfg, key)) return false;
  write(experimentalOffLine(key));
  return true;
}

function nonEmptyDir(dir: string): boolean {
  try {
    return fs.readdirSync(dir).length > 0;
  } catch {
    return false;
  }
}

/**
 * Which features did this user already use the old way? `userLayer` is the user's config file alone; nothing a
 * project file says counts. Features the user decided on explicitly (`experimental.<key>` set either way) are left alone.
 */
export function legacyOptIns(userLayer: any, homeDir: string): ExperimentalKey[] {
  const out: ExperimentalKey[] = [];
  const decided = (k: ExperimentalKey) => typeof userLayer?.experimental?.[k] === 'boolean';
  if (!decided('desktop') && userLayer?.desktop?.enabled === true) out.push('desktop');
  if (!decided('gateway')) {
    const ch = userLayer?.channels;
    const anyChannel = !!ch && typeof ch === 'object' && ['telegram', 'slack', 'webhook'].some((n) => ch[n]?.enabled === true);
    if (anyChannel || fs.existsSync(path.join(homeDir, 'channels', 'pairing.json'))) out.push('gateway');
  }
  if (!decided('arena') && nonEmptyDir(path.join(homeDir, 'arena', 'runs'))) out.push('arena');
  return out;
}

function noticeFile(homeDir: string): string {
  return path.join(homeDir, 'experimental-notice.json');
}

/**
 * The one-time migration notice: lines for features that were opted in by migration and not announced yet. Calling it
 * records them, so each feature is announced once per Tugline home.
 */
export function takeExperimentalNotices(cfg: { homeDir: string; experimentalMigrated?: ExperimentalKey[] }): string[] {
  const keys = cfg.experimentalMigrated ?? [];
  if (!keys.length) return [];
  let seen: Record<string, boolean> = {};
  try {
    seen = JSON.parse(fs.readFileSync(noticeFile(cfg.homeDir), 'utf8')) ?? {};
  } catch {
    /* none yet */
  }
  const fresh = keys.filter((k) => seen[k] !== true);
  if (!fresh.length) return [];
  try {
    fs.mkdirSync(cfg.homeDir, { recursive: true });
    for (const k of fresh) seen[k] = true;
    fs.writeFileSync(noticeFile(cfg.homeDir), JSON.stringify(seen, null, 2), { mode: 0o600 });
  } catch {
    /* read-only home: the notice may repeat, the feature keeps working */
  }
  return fresh.map((k) => `${LABELS[k]} is now experimental. It keeps working because you already used it; to keep it, set "experimental": { "${k}": true } in ~/.tugline/config.json.`);
}
