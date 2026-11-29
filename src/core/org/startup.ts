/**
 * v1.8 F032: the fetch on startup, before the config is built (`tug`, VS Code). loadConfig is synchronous and only
 * reads the last good bundle; this brings it up to date first when it is due (no bundle yet, or the last fetch is
 * older than org.refreshSeconds), bounded by a timeout so an unreachable endpoint delays startup by at most that.
 * The periodic fetch after startup is the `org-config` agent extension (apply.ts).
 */
import { loadManagedPolicy } from '../policy/managed.js';
import { refreshMs } from './policy.js';
import { storedBundle } from './sync.js';
import { syncOnce } from './apply.js';
import type { SyncResult } from './sync.js';

export async function startupOrgSync(o: { homeDir: string; env?: NodeJS.ProcessEnv; systemPath?: string; force?: boolean; timeoutMs?: number; version?: string }): Promise<SyncResult | undefined> {
  let policy;
  try {
    policy = loadManagedPolicy(o.env ?? process.env, o.systemPath).policy;
  } catch {
    return undefined; // loadConfig reports an invalid managed file
  }
  const org = policy.org;
  if (!org) return undefined;
  const s = storedBundle(org, o.homeDir);
  const last = s.state?.lastFetch ? Date.parse(s.state.lastFetch.at) : 0;
  if (!o.force && s.bundle && Date.now() - last < refreshMs(org)) return undefined;
  const timeout = o.timeoutMs ?? Math.min(15_000, (org.timeoutMs ?? 10_000) + 2_000);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const r = await Promise.race([syncOnce(org, o.homeDir, policy, o.version), new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), timeout)))]);
  if (timer) clearTimeout(timer);
  return r;
}
