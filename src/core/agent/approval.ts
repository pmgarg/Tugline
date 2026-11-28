/**
 * Asking a person for approval (T270/T287). Every approval the harness asks for (tool calls, the harness's own
 * "Verify the work" check, workflow commands, external team members, task-board merges and checks) goes through
 * `askSafely`, so all of them fail closed the same way:
 *   - a handler that throws, rejects or returns no valid answer is a denial (the exception never escapes the run);
 *   - the wait ends, as a denial, when the run's abort signal fires (an abort never hangs on an open prompt).
 */
import type { PermissionAnswer, PermissionRequest } from '../types.js';

export async function askSafely<A extends unknown[]>(
  ask: (request: PermissionRequest, ...rest: A) => Promise<PermissionAnswer> | PermissionAnswer,
  request: PermissionRequest,
  o: { signal?: AbortSignal; warn?: (message: string) => void; rest?: A } = {},
): Promise<PermissionAnswer> {
  const sig = o.signal;
  if (sig?.aborted) return { decision: 'deny', feedback: 'cancelled: the run was aborted' };
  let onAbort: (() => void) | undefined;
  const cancelled = new Promise<PermissionAnswer>((resolve) => {
    onAbort = () => resolve({ decision: 'deny', feedback: 'cancelled: the run was aborted before this was answered' });
    sig?.addEventListener('abort', onAbort, { once: true });
  });
  const asked = (async () => ask(request, ...((o.rest ?? []) as A)))();
  asked.catch(() => undefined); // an answer that arrives after the abort, or a late failure, must not become an unhandled rejection
  try {
    const a = await Promise.race([asked, cancelled]);
    return a && (a.decision === 'allow' || a.decision === 'deny') ? a : { decision: 'deny', feedback: 'the permission handler returned no valid answer; treated as a denial' };
  } catch (e) {
    o.warn?.(`permission handler failed (${(e as Error).message}); the action was denied`);
    return { decision: 'deny', feedback: `the permission handler failed (${(e as Error).message}); treated as a denial` };
  } finally {
    if (onAbort) sig?.removeEventListener('abort', onAbort);
  }
}
