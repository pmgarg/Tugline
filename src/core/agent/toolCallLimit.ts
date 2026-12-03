/**
 * `--max-tool-calls` (T059): counts the tool calls that were allowed to run. A call the permission policy, a hook or the user
 * denied is announced by `tool_start` and then answered with a `refusal` that carries the call's id: it must not use up the
 * budget, or an agent that is told "no" a few times is stopped for calls that never ran.
 * Only a refusal that answers a pending call (same id, before its `tool_end`) un-counts it: refusals emitted after a command
 * ran (the protected-path guard restoring files it changed), outside any call, or by a subagent do not.
 */
import type { AgentEvent } from '../types.js';

/** An event handler that calls `onLimit` once `max` allowed calls have finished. */
export function toolCallLimiter(max: number, onLimit: () => void): (e: AgentEvent) => void {
  let n = 0;
  const pending = new Set<string>();
  return (e) => {
    if (e.type === 'tool_start') {
      n++;
      pending.add(e.id);
    } else if (e.type === 'refusal' && e.id !== undefined && pending.delete(e.id)) n--;
    else if (e.type === 'tool_end') {
      pending.delete(e.id);
      if (n >= max) onLimit();
    }
  };
}
