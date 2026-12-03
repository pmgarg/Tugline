/**
 * v1.8 F021/F022 (N18): nested subagents beyond depth 1.
 *
 * Depth: the root agent is 0, its subagents 1, theirs 2 … A child may be started while `depth + 1 <=
 * agent.maxSubagentDepth` (default 3, at most 5; user or managed scope, a project may only lower it, config.ts).
 * The legacy key `agent.maxDepth` is still read; when both are set the lower one wins.
 *
 * Every level is narrowed to its parent in `Agent.spawnChild` (S2: tools, mode, roots, domains, profile, budget;
 * `broaderThan` is the backstop). The budgets a child gets are carved from what its parent has LEFT:
 *   - tokens and cost: `BudgetPool`s (llm/admission.ts). A child draws from every ancestor's pool; each model call
 *     reserves its worst case in all of them atomically before it is sent, so siblings running in parallel can never
 *     together spend more than their parent has left.
 *   - tool calls and wall time: `WorkPool`s (below), the same idea for `agent.maxToolCalls` and `agent.maxWallTimeMs`:
 *     a tool call is charged to every pool of the subtree before it runs (a call that does not fit is refused), and
 *     the earliest deadline of all pools stops a child (and only that child's subtree) when it passes.
 *   - turns: a loop limit per agent, never more than the turns its parent has left when the child starts.
 */
import type { HarnessConfig } from '../config.js';

export const DEFAULT_MAX_SUBAGENT_DEPTH = 3;
export const MAX_SUBAGENT_DEPTH_CEILING = 5;

declare module '../config.js' {
  interface AgentConfigExtensions {
    /** F021: how deep subagents may nest (root = 0). Default 3, at most 5. User or managed scope; a project may only lower it. */
    maxSubagentDepth?: number;
    /** F021: most tool calls one run (with every subagent it starts) may make. Absent = unlimited; a project may only lower it. */
    maxToolCalls?: number;
    /** F021: wall-clock limit of one run (with every subagent it starts), ms. Absent = unlimited; a project may only lower it. */
    maxWallTimeMs?: number;
  }
}

const validDepth = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** The effective nesting limit: the lower of agent.maxSubagentDepth and the legacy agent.maxDepth, default 3, clamped to 1..5. */
export function maxSubagentDepth(agent: { maxSubagentDepth?: unknown; maxDepth?: unknown } | undefined): number {
  const set = [agent?.maxSubagentDepth, agent?.maxDepth].filter(validDepth).map((n) => Math.floor(n));
  const n = set.length ? Math.min(...set) : DEFAULT_MAX_SUBAGENT_DEPTH;
  return Math.min(MAX_SUBAGENT_DEPTH_CEILING, Math.max(1, n));
}

export const maxSubagentDepthFor = (c: HarnessConfig): number => maxSubagentDepth(c.agent as { maxSubagentDepth?: unknown; maxDepth?: unknown });

/** The actionable refusal for a child past the cap. */
export function depthRefusalText(limit: number, depth: number, what: string): string {
  return `agent.maxSubagentDepth is ${limit} and this agent is already at depth ${depth}, so it cannot start ${what}. Do this part of the work yourself (or, if deeper delegation is really needed, the user can raise agent.maxSubagentDepth in ~/.tugline/config.json, up to ${MAX_SUBAGENT_DEPTH_CEILING}).`;
}

// ------------------------------------------------------------ work pools (tool calls, wall time)

/** A limit shared by a subtree of agents: one run and everything it starts. */
export interface WorkPool {
  /** names the limit in refusals, e.g. "run (agent.maxToolCalls)" */
  label: string;
  /** undefined = unlimited; ≤ 0 = exhausted */
  maxToolCalls?: number;
  /** epoch ms; undefined = none */
  deadline?: number;
  toolCalls: number;
}

export function newWorkPool(label: string, o: { maxToolCalls?: number; deadline?: number }): WorkPool {
  return { label, maxToolCalls: o.maxToolCalls, deadline: o.deadline, toolCalls: 0 };
}

/** A limit value: undefined = unlimited; anything that is not a finite number fails closed as exhausted. */
const exhaustedLimit = (v: unknown): boolean => v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || v <= 0);

/** What the tightest of `pools` leaves (undefined fields = unlimited). */
export function workRemaining(pools: readonly WorkPool[], now = Date.now()): { toolCalls?: number; deadline?: number; msLeft?: number } {
  let toolCalls: number | undefined;
  let deadline: number | undefined;
  for (const p of pools) {
    if (p.maxToolCalls !== undefined) {
      const left = exhaustedLimit(p.maxToolCalls) ? 0 : Math.max(0, p.maxToolCalls - p.toolCalls);
      toolCalls = toolCalls === undefined ? left : Math.min(toolCalls, left);
    }
    if (p.deadline !== undefined) deadline = deadline === undefined ? p.deadline : Math.min(deadline, p.deadline);
  }
  return { toolCalls, deadline, msLeft: deadline === undefined ? undefined : Math.max(0, deadline - now) };
}

/** Why no more work fits (the wall-time deadline passed), or undefined. */
export function deadlinePassed(pools: readonly WorkPool[], now = Date.now()): string | undefined {
  for (const p of pools) if (p.deadline !== undefined && now >= p.deadline) return `the wall-time limit of the ${p.label} has passed`;
  return undefined;
}

/**
 * Charge one tool call to every pool, or refuse it (nothing charged) with the pool that is out. Synchronous, so
 * siblings running in parallel are charged one at a time and can never together exceed a shared pool.
 */
export function chargeToolCall(pools: readonly WorkPool[], now = Date.now()): string | undefined {
  const late = deadlinePassed(pools, now);
  if (late) return late;
  for (const p of pools) {
    if (p.maxToolCalls === undefined) continue;
    if (exhaustedLimit(p.maxToolCalls) || p.toolCalls + 1 > p.maxToolCalls) return `the tool-call budget of the ${p.label} is used up (${Math.max(0, Number(p.maxToolCalls) || 0)} calls)`;
  }
  for (const p of pools) p.toolCalls++;
  return undefined;
}
