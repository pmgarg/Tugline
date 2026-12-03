/**
 * Canonical types shared by every part of the harness.
 *
 * The transcript is always stored in OpenAI chat-completions shape (the de-facto
 * standard that vLLM, Ollama, LM Studio, llama.cpp, TGI, LiteLLM, OpenRouter and
 * most company gateways speak). Provider "dialects" (e.g. models with no native
 * tool calling) are rendered from this canonical form at the edge, inside the
 * LLM client — never stored.
 */

export type Role = 'system' | 'user' | 'assistant' | 'tool';

export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: Role;
  content: string | ContentPart[] | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
  /** Assistant reasoning, sent back only for models whose template expects it (interleaved thinking: GLM, Kimi, MiniMax). */
  reasoning_content?: string;
  /** Harness-only metadata; stripped before sending. */
  _meta?: { compactedSummary?: boolean; cleared?: boolean; synthetic?: boolean; ts?: number };
}

export type JSONSchema = Record<string, unknown>;

export interface ToolSpec {
  name: string;
  description: string;
  parameters: JSONSchema;
}

export interface Usage {
  promptTokens: number;
  completionTokens: number;
  /** true when the server did not report usage and we estimated it */
  estimated?: boolean;
  cachedTokens?: number;
}

export type ToolMode = 'native' | 'text' | 'auto';

/** Extra profile keys added by workstreams (editFormat, reasoning, capabilities …), SPEC S0.4. */
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface ModelProfileExtensions {}

/** A model endpoint profile: everything needed to reach one LLM. */
export interface ModelProfile extends ModelProfileExtensions {
  /** Display name for the profile, e.g. "company-llm" */
  name: string;
  /** OpenAI-compatible base URL, e.g. http://localhost:11434/v1 */
  baseUrl: string;
  apiKey?: string;
  model: string;
  /** Context window in tokens (used for compaction). */
  contextWindow: number;
  /** Max tokens to generate per call. */
  maxOutputTokens: number;
  /** native = OpenAI tools API, text = tool calls in text (XML/JSON), auto = detect */
  toolMode: ToolMode;
  /** Model accepts image inputs. */
  vision: boolean;
  temperature?: number;
  /** USD per 1M tokens, for metering. */
  pricing?: { inputPerM: number; outputPerM: number; /** USD per 1M prompt tokens served from the cache (default: the input price) */ cachedInputPerM?: number };
  /** Send the model's earlier reasoning back in the tool loop (interleaved-thinking models); default from the model overlay. */
  passReasoningBack?: boolean;
  /** Extra headers (e.g. company gateway auth). */
  headers?: Record<string, string>;
  /** Extra body params merged into each request (e.g. {"top_k":20}). */
  extraBody?: Record<string, unknown>;
  /** Request timeout ms (the whole call). */
  timeoutMs?: number;
  /** T111: a stream that sends no bytes for this long (after its first bytes) is cut and retried; default 90000, 0 = off. */
  streamIdleMs?: number;
}

/**
 * N43: `auto` = the classifier mode (prefilter floor, fast paths, two-stage classifier, denial tracking);
 * `yolo` = the old classifier-less `auto` (commands run without asking, except dangerous ones).
 */
export type PermissionMode = 'ask' | 'acceptEdits' | 'plan' | 'auto' | 'yolo';

export type ToolKind = 'read' | 'edit' | 'execute' | 'network' | 'meta' | 'mcp';

export interface PermissionRequest {
  id: string;
  tool: string;
  kind: ToolKind;
  /** Human readable one-liner: "Run: npm test" */
  title: string;
  /** Extra detail such as a diff or the full command */
  detail?: string;
  /** For edits: a diff preview */
  diff?: { path: string; before: string; after: string };
  /** Suggested rule if the user chooses "always allow" */
  suggestedRule?: string;
  /** T137: no allow rule can lift this ask (ask rules, dangerous commands, floors): a UI must not offer "Always". */
  noAlways?: boolean;
  reason?: string;
  /**
   * v1.8 ask-once (auto mode): "Always allow" REMEMBERS this exact command for this project and working directory until
   * one of the project's build files changes (no permission rule is added). Offer "Always allow" when this or
   * `suggestedRule` is set (and `noAlways` is not); `note` says what remembering means, for the button's tooltip.
   */
  remember?: { note: string };
  /** v1.8 ask-once: the command runs project-defined code; what it will run, as information (it does not decide). */
  projectCode?: ProjectCodePrompt;
}

/** v1.8 ask-once: what a command that runs project-defined code will run (the scripts/recipes found; shown, never decisive). */
export interface ProjectCodePrompt {
  /** The part of the line that runs project code (`npm test`) and why it counts. */
  shown: string;
  why: string;
  /** An approval of this command was remembered, but a build file changed since: that is why it asks again. */
  changed?: boolean;
  /** Scripts / recipes found by the analysis (hits of the rest of the floor first; `floor` set on those). */
  runs: { where: string; body: string; floor?: string }[];
  /** How many more were found than shown. */
  more: number;
  /** Why the analysis cannot tell everything the command runs, when it cannot. */
  unknown?: string;
  /** Why "Always allow" is not offered (remembering is off, or the build files cannot all be fingerprinted). */
  notRemembered?: string;
}

export type PermissionAnswer =
  | { decision: 'allow'; always?: boolean }
  | { decision: 'deny'; feedback?: string };

export interface TodoItem {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export type StopReason =
  | 'end_turn'
  | 'max_turns'
  | 'aborted'
  | 'thrashing'
  /** a prerequisite the task needs (a secret, a deployment value) is missing; the agent stopped and said what */
  | 'blocked'
  | 'budget'
  | 'error'
  | 'llm_unavailable';

/** Everything the agent emits. UIs (CLI, VS Code, eval runner) subscribe to these. */
export type AgentEvent =
  | { type: 'run_start'; runId: string; prompt: string; model: string }
  | { type: 'turn_start'; turn: number }
  | { type: 'text_delta'; text: string }
  | { type: 'reasoning_delta'; text: string }
  | { type: 'assistant_message'; text: string; toolCalls: { id: string; name: string; args: unknown }[] }
  | { type: 'tool_start'; id: string; name: string; args: unknown; title: string }
  | { type: 'tool_end'; id: string; name: string; ok: boolean; output: string; durationMs: number; meta?: Record<string, unknown> }
  | { type: 'permission'; request: PermissionRequest; answer: PermissionAnswer; auto: boolean }
  | { type: 'refusal'; tool: string; reason: string; args: unknown; /** T059: the tool call this refusal answers, when it was refused before it ran */ id?: string }
  | { type: 'todos'; todos: TodoItem[] }
  | { type: 'usage'; usage: Usage; costUsd: number; latencyMs: number; model: string; /** D10: main | planner | explore | summarizer | approver | editor | <subagent type> */ role?: string }
  | { type: 'compaction'; beforeTokens: number; afterTokens: number; strategy: string }
  | { type: 'notice'; level: 'info' | 'warn' | 'error'; message: string }
  | { type: 'subagent'; phase: 'start' | 'end'; agentType: string; description: string; result?: string }
  | { type: 'run_end'; stopReason: StopReason; finalText: string; stats: RunStats; /** v1.1 R2: verified | failed | unverified | not_applicable */ completion?: CompletionStatus }
  // ---- v1.0 (SPEC S0.5). UIs must ignore event types they do not know.
  | { type: 'checkpoint'; id: string; label: string; turn?: number; messageIndex?: number; files?: number }
  | { type: 'steer'; text: string; queued: boolean }
  | { type: 'job'; jobId: string; phase: 'start' | 'output' | 'end'; command?: string; exitCode?: number | null; text?: string }
  | { type: 'automation'; surface: 'browser' | 'desktop'; tool: string; path?: string; outcome?: string; errorCode?: string; detail?: string }
  | { type: 'diff_pending'; path: string; added: number; removed: number; hunks?: number }
  | { type: 'approval_auto'; tool: string; decision: 'allow' | 'ask' | 'deny'; by: string; category?: string; reason?: string; /** N43: which pipeline step decided, and how long each classifier stage took */ stage?: string; latencyMs?: number; stages?: { stage: 1 | 2; verdict: string; ms: number }[] }
  // ---- v1.1 N10 (WS10): the cacheable prompt prefix changed since the previous call, so the server re-reads it.
  | { type: 'cache_break'; turn: number; scope: ('model' | 'system' | 'tools' | 'history')[]; causes: string[]; detail: string; /** estimated prompt tokens after the break point (re-processed) */ invalidatedTokens: number }
  // ---- v1.2 WS17: workflows (N18), agent teams (N34), goals with an independent verifier (N35)
  | { type: 'workflow'; runId: string; name: string; phase: 'start' | 'item' | 'reduce' | 'end'; index?: number; status?: string; attempt?: number; detail?: string; counts?: { done: number; failed: number; total: number } }
  | { type: 'team'; teamId: string; name: string; phase: 'created' | 'member' | 'task' | 'message' | 'disbanded'; member?: { name: string; role?: string; status: string; model?: string; worktree?: string; color?: string }; task?: { id: string; title: string; status: string; owner?: string; deps?: string[] }; message?: { from: string; to: string; text: string; tainted?: boolean }; summary?: string }
  | GoalEvent
  // ---- v1.8 F007-F011: the independent reviewer that checks a run's work before the final answer
  | ReviewEvent;

/** v1.8 F008: one problem the reviewer found (strings sanitised by the harness; written by the reviewer model, so data). */
export interface ReviewIssue {
  /** workspace-relative path, when the reviewer named one */
  file?: string;
  /** 1-based line, when the reviewer named one */
  line?: number;
  problem: string;
  fix?: string;
}

/** v1.8 F009: how the review of a run ended. */
export interface ReviewOutcome {
  /** passed | issues_open (round limit, budget, or the run stopped) | not_run (could not start; never a pass) | aborted */
  status: 'passed' | 'issues_open' | 'not_run' | 'aborted';
  /** review rounds that ran */
  rounds: number;
  maxRounds: number;
  /** issues still open (the last verdict's) */
  issues: ReviewIssue[];
  /** issues raised by earlier rounds that the agent then addressed (a pass after a needs_work) */
  addressed?: number;
  /** why the review did not run or stopped; the parser's note on a malformed reply */
  reason?: string;
}

/**
 * v1.8 F011: review events. `start` (a round begins), `verdict` (the parsed reply of one round: pass or needs_work with
 * its issues; `note` says why a reply counted as needs_work when it could not be parsed), `end` (the outcome of the run's
 * review, once per reviewed run).
 */
/**
 * v1.2 N35 / v1.8 F029: a `/goal` loop's progress. `status` on `end`: "met" (a harness-run check passed), "judged_met"
 * (the independent verifier judged it, citations validated; never reported as plain "met"), "impossible", "max_turns",
 * "thrashing", "stopped", "paused"; on `verdict`: "judged_met" | "not met".
 */
export interface GoalEvent {
  type: 'goal';
  phase: 'start' | 'iteration' | 'verdict' | 'end';
  condition: string;
  iteration?: number;
  status?: string;
  /** "met" (harness-run check) | "judged met" (independent verifier) | "met; judged met" (both, --verify) | "not met" | "impossible" */
  label?: string;
  reasons?: string[];
  /** F029: the independent verifier judged the goal met (validated citations) */
  judged?: boolean;
  /** F029: claims that kept at least one valid citation */
  claims?: number;
  /** F029: the validated citations, one line each (`file:a-b`, `` `cmd` exit 0 ``, `test name`) */
  citations?: string[];
  /** F029: citations the harness dropped, with the reason */
  dropped?: { citation: string; why: string }[];
}

export type ReviewEvent =
  | { type: 'review'; phase: 'start'; round: number; maxRounds: number; files?: number; diffSource?: string }
  | { type: 'review'; phase: 'verdict'; round: number; maxRounds: number; verdict: 'pass' | 'needs_work'; issues: ReviewIssue[]; note?: string }
  | { type: 'review'; phase: 'end'; round: number; maxRounds: number; outcome: ReviewOutcome };

export interface RunStats {
  turns: number;
  llmCalls: number;
  successfulLlmCalls: number;
  unparseableReplies: number;
  toolCalls: number;
  toolErrors: number;
  refusals: number;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  durationMs: number;
  /** Time from the start of the run to its first model request (setup: prompt, repo map, checkpoint). */
  setupMs?: number;
  /** Time to the first piece of the run's first model reply (mostly the server processing the prompt). */
  firstTokenMs?: number;
  /** Time spent waiting for the model, over all of the run's main calls. */
  modelMs?: number;
  /** Prompt tokens the server reported as served from its prompt cache (when it reports them). */
  cachedTokens?: number;
  filesChanged: string[];
  commandsRun: { command: string; exitCode: number | null; afterLastEdit: boolean }[];
  /** v1.1 R2: what each command checked (trusted or not, file versions, editor/disk divergence) */
  evidence?: VerificationEvidence[];
}

// ---- v1.1 R2: completion is separate from the stop reason (why the loop ended).
export type CompletionState = 'verified' | 'failed' | 'unverified' | 'not_applicable';

export interface EvidenceFile {
  /** workspace-relative path */
  path: string;
  /** sha256 (16 hex) of the disk content when the check ran; "missing" if deleted */
  version: string;
  /** the editor held unsaved changes in this file that the command did not see (R8) */
  diskOnly?: boolean;
}

export interface VerificationEvidence {
  command: string;
  exitCode: number | null;
  ts: string;
  /** a trusted check: acceptance command, configured verify command, or a known test/build/lint runner */
  trusted: boolean;
  why: string;
  /** no edit happened after it (in this run) */
  afterLastEdit: boolean;
  /** files changed in this run and their versions when the command ran */
  files: EvidenceFile[];
  /** R8: documents with unsaved editor changes that the command did not see (it ran against the disk version) */
  unsavedInEditor?: string[];
  /** R8: the explicit decision for documents the user had unsaved: saved first, or ran against the disk version */
  unsavedDecision?: 'saved' | 'disk';
  /** batch 4: the harness ran this check itself (fixed at run start, clean environment); only these decide verified/failed */
  byHarness?: boolean;
  /** batch 4: harness checks run together share an id; the latest group decides */
  checkId?: string;
  /** batch 4: where the harness check came from: acceptance, verifyCommands, AGENTS.md or detected */
  source?: string;
  /** batch 4: the last part of a harness check's output */
  outputTail?: string;
}

export interface CompletionStatus {
  state: CompletionState;
  /** one line for UIs and journals */
  summary: string;
  /** the trusted check that decided verified/failed */
  check?: { command: string; exitCode: number | null; ts: string };
  /** the final answer said it could not be verified (the explicit unverified exit) */
  declaredUnverifiable?: boolean;
  claimedSuccess?: boolean;
}
