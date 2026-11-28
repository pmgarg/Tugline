/**
 * `--max-tool-calls` (T059): counts the tool calls that were allowed to run. A call the permission policy, a hook or the user
 * denied is announced by `tool_start` and then answered with `refusal`: it must not use up the budget, or an agent that is
 * told "no" a few times is stopped for calls that never ran.
 */
import type { AgentEvent } from '../types.js';

/** An event handler that calls `onLimit` once `max` allowed calls have finished. */
export function toolCallLimiter(max: number, onLimit: () => void): (e: AgentEvent) => void {
  let n = 0;
  return (e) => {
    if (e.type === 'tool_start') n++;
    else if (e.type === 'refusal' && e.tool !== 'spawn' && n > 0) n--;
    else if (e.type === 'tool_end' && n >= max) onLimit();
  };
}
