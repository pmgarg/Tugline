# Tugline: design

**An open agentic coding and automation harness for any OpenAI-compatible LLM**

| | |
|---|---|
| Author | Prateek Mohan Garg (with Claude) |
| Status | v1.0: the eight workstreams merged (test results and how to run them: [TESTING.md](TESTING.md)) |
| Date | 2026-10-28 |
| Sources | The harness literature and source code (Claude Code docs, Codex, OpenCode, Cline, Aider, mini-swe-agent, SWE-agent, MCP 2026-07-28, ACP, agentskills.io) and live tests |

User-facing detail (every command, setting and default) is in [USER_GUIDE.md](USER_GUIDE.md). This document explains how it is built and why.

---

## 1. Problem and goal

Companies increasingly run their **own LLMs**: an on-prem vLLM cluster, an Ollama box, a gateway in front of open-weight models. Each one gives developers a base URL, an API key and a model name. What these deployments lack is the **harness**, the layer that turns a chat model into an agent that reads and edits code, runs tests, searches the web, drives a browser or desktop app, uses MCP tools and follows team-specific skills. Claude Code and Codex provide that layer, but only for their own vendors' models.

**Goal:** a harness anyone can install as a **CLI**, a **VS Code extension**, an **ACP agent** for other editors, a **server** or an **SDK**. They enter `baseUrl + apiKey + model` and get Claude-Code-class agent behaviour on top of *their* model.

The EAG course has a lesson that shaped the whole design: *"When you read agentic benchmarks, people are not comparing Claude Code vs Qwen Code. They have their own harness and tools, and just borrow the vanilla model"* (Session 18). The external research agrees. On Terminal-Bench 2.0 the same model scores between 58% and 82% depending on the harness, a bigger spread than a model generation buys. The harness is the product.

### Non-goals (v1.0)
- Training or fine-tuning models. The harness is model-agnostic.
- A hosted multi-tenant service. Server mode binds loopback and serves one user; remote runs go through an SSH tunnel or a TLS proxy the operator sets up.
- Pushing branches from remote runs (only patches come back).

---

## 2. Requirements

### Functional (v0.1, all still hold)
| # | Requirement | Where it comes from |
|---|---|---|
| F1 | Works with any OpenAI-compatible `/chat/completions` endpoint | User need; S5/S6/S15 gateway |
| F2 | Works even when the server or model has **no native tool calling**, via a text tool protocol | S3/S5 prompted-JSON fallback |
| F3 | Coding tools: ranged read, anchored edit, write, glob, grep, shell | S17 "four primitives" |
| F4 | Web search and fetch, with no paid key needed by default | S6/S9 |
| F5 | Screenshots and page checks; browser automation | S9/S10/S17 webcheck |
| F6 | MCP client (stdio and Streamable HTTP; both the 2025 and 2026-07-28 protocol eras) | S4–S7, S12 §13.2 |
| F7 | Skills (SKILL.md, progressive disclosure) that users can add and the agent can author | S17 §12; agentskills.io |
| F8 | Subagents with fresh context: explore, general, validator, custom | S8 scoped context; S17 §10 |
| F9 | Task list, plan mode, ask-user, project memory (AGENTS.md / CLAUDE.md) | Claude Code parity; S13 §7 |
| F10 | Hooks | Claude Code parity; S16 "deterministic code decides" |
| F11 | VS Code extension and a CLI with headless mode | User need |
| F12 | Evaluation harness with raw records and a rescorable scorer | S18 |

v1.0 adds features A1–I3: editing (A), VS Code (B), safety and recovery (C), agent core (D), browser (E), desktop (F), platform (G), automation (H) and evaluation (I). Each has acceptance checkpoints;.

### Non-functional
| # | Requirement | Source |
|---|---|---|
| N1 | **Deterministic code makes every authority decision.** The model only proposes. | S11, S12, S15, S16 |
| N2 | Safety rules live in code, not in the prompt, because compaction erases prompts | S11 inbox incident |
| N3 | The agent can never modify its judge (tests, CI, config) | S17 §4, S18 |
| N4 | Every refusal is recorded | S15/S16 refusal recorder |
| N5 | Small-context local models (16–32K) must work, so context is the budget | S17 §7; Ollama 4K default |
| N6 | Cost and usefulness are metered: HTTP 200 is not an answer | S15 §2 |
| N7 | Runs are journaled (append-only, hash-chained, secrets redacted) and resumable | S8, S12 inv. 7, S16 |
| N8 | Few dependencies; optional ones are lazy-loaded (SPEC R4, [DEPENDENCIES.md](DEPENDENCIES.md)) | Deployability inside companies |
| N9 | Risky features are off by default and configurable (SPEC R2) | S11, S12 |

---

## 3. Architecture

```mermaid
flowchart LR
  subgraph Surfaces
    CLI["CLI (tug)\nREPL · -p · subcommands"]
    VSC["VS Code extension\nbuffer host · review · views"]
    ACP["ACP agent (tug --acp)\nZed · JetBrains · Neovim"]
    SRV["tug serve\nJSON-RPC (WS/stdio) · HTTP routes"]
    SDK["SDK / Python client"]
    AUTO["tug daemon · channels\nschedules · webhooks · chat"]
  end
  subgraph Core["core (TypeScript library, src/core)"]
    AG["Agent loop\nturns · budgets · steering · compaction\nsubagents · tool search"]
    EXT["Extensions (S0.3)\ncheckpoints · approver · limits · hooks\ntelemetry · rules · browser/desktop guards"]
    PE["Permission engine\nmodes · rules · protected · jail · ignore"]
    TL["Tools + providers (S0.2)\nfs/edit · shell · web · meta · jobs\nbrowser_* · desktop_* · mcp"]
    HOST["WorkspaceHost (S0.1)\nDisk · VS Code buffers · ACP fs"]
    WRAP["Command wrappers (S0.7)\nbwrap · Seatbelt · docker"]
    LLM["LLM client\nOpenAI-compat · dialect healing\nnative ↔ text · overlays"]
    GOV["Config + governance\ntrust · plugins · managed policy"]
    JR["Journal · usage ledger · OTel"]
  end
  EP[("Any OpenAI-compatible endpoint")]
  MS[("MCP servers")]
  APPS[("Browser · desktop apps")]
  CLI & VSC & ACP & SRV & SDK & AUTO --> AG
  GOV --> AG
  AG --> LLM --> EP
  AG --> PE
  AG --> EXT
  AG --> TL
  TL --> HOST
  TL --> WRAP
  TL --> MS
  TL --> APPS
  AG --> JR
```

**Layering.** The core is a plain TypeScript library (`src/core`). Every surface is thin: it subscribes to `AgentEvent`s and answers the agent's callbacks (`requestPermission`, `askUser`, `approvePlan`, plus MCP elicitation). When a surface cannot answer, the answer is *deny*, recorded as a refusal. This follows the course's S14 rule, "the surface holds no agent logic", and the OpenCode/Cline pattern of a headless core with thin clients.

**Integration discipline.** v1.0 was built by eight parallel workstreams. They plug into the core through a fixed set of seams (§4) rather than editing shared files, so features stay separable and each seam has its own tests (`test/seams.test.ts`).

### 3.1 The agent loop (`src/core/agent/agent.ts`)

```
run(prompt):
  system prompt ← build (stable prefix first, for prefix caching)
  onRunStart extensions · UserPromptSubmit hooks
  loop:
    if aborted / maxTurns / budget → stop with reason
    beforeTurn extensions (checkpoint, spend admission → may stop with 'budget')
    inject steers queued since the last call
    if tokens > compactAt × window → compact (precomputed summary if its span is unchanged)
    reply ← LLM(messages, tools)            # streaming; dialect healed in the client
    if empty reply → nudge (≤2), count as unparseable (S18 metric)
    if no tool calls → Stop hooks → harness check → verification nudge → optional validator subagent
                     → independent reviewer (agent.review; needs_work → review block, continue) → final answer
    for each tool call (consecutive task calls in parallel):
      parse/repair args → coerce types → check required
      policy.check → allow | deny (recorded) | ask → approve extensions → UI (headless = deny)
      PreToolUse hooks → beforeShell extensions → run → cap output → PostToolUse hooks → afterTool extensions
      bookkeeping: files changed, commands (+afterLastEdit), thrash detection, tool activation
    append tool results (+ images for vision models)
  onRunEnd extensions · run queued prompts
```

Design points, each traced to the course:
- **The loop is a straight line** (S17 §8). A failure becomes the next attempt as new messages; nothing is rewritten in place except by compaction or an explicit `truncateTo`. Tool calls are never deduplicated, which avoids the S16 bug where `pytest -q` counted as a "duplicate".
- **Thrash ceiling** (S17 §9). The same failing command N times in a row (default 4) stops the run, with a warning at N−1. Identical call plus identical result three times triggers a nudge, and six times stops the run. Eight consecutive tool errors also stop it; a command that exits non-zero is shown to the model as ordinary output but counts toward that streak.
- **Errors are observations** (S3/S6). Unknown tools, invalid JSON, missing arguments, refusals and tool exceptions return to the model as tool results with corrective guidance. Model output never crashes the loop.
- **Read-only calls run in parallel** when every call in the turn is read-only and pre-approved (S5/S8 fan-out).
- **An independent reviewer before "done"** (v1.8, `agent/review.ts`). When the run changed files (`agent.review: "auto"`, or every run with `"always"`), a child session started through `spawnChild` (depth-limited, inside the run's budget pools, tainted when the run is) gets the run's requests, its diff (against the run's turn-1 checkpoint, else rebuilt from the agent's edits), the commands with exit codes and output tails, and the verification state, all in one untrusted envelope. Its authority is code, not prompt: read-only tools only, plan mode with `writeOnly: []`, and `noEscalation` (every ask is a denial; no approval extension or human is consulted). Its reply is parsed strictly (reasoning stripped as for the classifier; anything but one `{verdict, issues}` object is `needs_work` with a note). `needs_work` becomes a synthetic `[review]` message with the findings enveloped (not user intent, not in the brief) and the loop continues, at most `agent.reviewRounds` rounds; the outcome is appended to the final answer, emitted as `review` events and journaled. Only user scope or managed policy can turn it off (`clampProjectLayer`).
- **An independent goal verifier with validated citations** (v1.8 F029, `context/goalVerifier.ts`). `/goal` without `--check` judges each iteration with a child started through `spawnChild` the way the reviewer is (read-only tools, plan mode with `writeOnly: []`, no approvals, workspace instruction files as data, taint isolated, inside the goal's and the run's budget pools, aborted with the agent), on the `verifier` role (`roleProfile`: `goal.verifierModel`, `routing.verifier`, main; never the small profile), usage tagged `verifier`. Its reply is one strict `{verdict: met|not_met, claims: [{claim, evidence: [file | command | test]}], missing}` object; the model's words are never the verdict. Each citation is validated in code: file citations by real path inside the workspace (`realInside`), the policy's read check, an existing line range that contains the quote (whitespace normalised), code rather than comments, notes the agent wrote during the goal or text addressed to the verifier; command citations against an `ExecutionRecord` that only harness code fills (the agent's recorded commands of the iteration with their `afterLastEdit` flag, the harness's own check, the goal's `--check`, and the verifier's sandboxed command tool, which records each command as it completes with its real exit code); test citations against the captured output of passing test runs in that record. Invalid citations are dropped and reported, claims left without evidence are dropped, and a "met" needs a remaining claim plus one file citation into code the diff changed (or a file the goal names); command and test citations only corroborate. A verifier-decided goal ends `judged_met` / "judged met"; `met` is reserved for a harness-run check, and every surface (CLI lines, `tug goal --json`, journal, `goal` events for the SDKs and `tug serve`, VS Code's `goalLine`) carries the distinction.
- **Budgets** (S15/S16): `maxTurns`, `maxCostUsd`, `maxTokens`, daily limits (C7), a per-call timeout. Every stop has a typed reason: `end_turn | max_turns | aborted | thrashing | budget | error | llm_unavailable`.

### 3.2 The LLM client and dialect healing (`src/core/llm/`)

One client speaks OpenAI Chat Completions, which nearly every self-hosted server exposes. Provider quirks are healed at this edge (S15: *"provider-specific syntax belongs inside the gateway"*), so the loop never sees them:

| Problem seen in the wild | Healing |
|---|---|
| Server rejects `stream_options` | Retry without it; estimate usage |
| `max_tokens` vs `max_completion_tokens` | Swap on a 400 that names it |
| `temperature` unsupported (reasoning models) | Drop it |
| vLLM without `--enable-auto-tool-choice`, or Ollama "does not support tools" | Switch to the **text tool protocol** (in `auto` mode) |
| Model leaks `<tool_call>` or `<edit>` text in native mode | Parse and execute it anyway |
| `<think>…</think>` in content, or `reasoning_content` / `reasoning` fields | Split into a reasoning channel (shown dimmed, never sent back) |
| **HTTP 200 but empty: reasoning ate `max_tokens`** (S15 billing bug) | Detected as `emptyDueToLength`, metered as unparseable, model nudged |
| 429 / 5xx / network | Exponential backoff with jitter; honours `Retry-After` |
| Context overflow 400 | Typed `context_overflow` → force compaction → retry |
| Strict tool-call ids (Mistral) | Ids are 9 alphanumeric characters |
| Strict chat templates reject odd sequences after compaction, aborts or nudges | `normalizeMessages` on every request: orphan tool results become user text, unanswered calls get a synthetic result, consecutive user messages are merged |
| A 400 that merely *mentions* "tool" | Not mistaken for "tools unsupported"; the dialect switches only on explicit no-tool-support errors |
| Tool-call arguments cut off by `max_tokens` | Not "repaired" and executed; the model is asked to resend smaller |
| Stream drops mid-response, missing `index`, repeated names | Retried as a network error; deltas reassembled correctly |

**Text tool protocol** (`textProtocol.ts`). Tools are rendered into the system prompt, and the model replies with `<tool_call>{"name":…,"arguments":…}</tool_call>`, the Hermes/Qwen convention most open models were trained on. The parser also accepts Qwen3-Coder XML (`<function=…><parameter=…>`, with code parameters kept raw), fenced JSON naming a known tool, bare JSON, and `<edit path>` SEARCH/REPLACE blocks (§5.1). The transcript is stored in canonical OpenAI form and rendered into the dialect per request, so switching dialects mid-session is lossless.

**Argument repair** (`util/json.ts`, `coerceArgs`). Code fences, trailing commas, raw newlines in strings, Python literals, truncated braces and prose-wrapped JSON are repaired losslessly. Stringly-typed numbers, booleans and arrays are coerced against the schema. Anything else goes back to the model as an error. Nothing is guessed.

**Capability probe** (`probe.ts`, `tug doctor`, "Test connection" in VS Code). It lists models and sends a chat, a native tool call and a text-protocol tool call, then recommends `native` or `text`. The result is cached per endpoint in `capabilities.json` (D4), so the next session starts in the right dialect.

### 3.3 Tools

| Tool | Kind | Key behaviour |
|---|---|---|
| `read_file` | read | Line-numbered, ranged (offset/limit, 2000 lines, lines up to 20k chars), images for vision models, binary detection, near-miss filename hints |
| `edit_file`, `multi_edit` | edit | Tiered unique-match anchors, read-before-edit, stale-read refusal, byte preservation, post-edit verification (§5.1) |
| `apply_patch` | edit | Codex V4A port, routed to GPT-family models; ambiguity refused; all-or-nothing (new contents are staged beside the targets and renamed; a failed write restores the files already written) |
| `write_file` | edit | Creates files; overwrite needs a prior read, is capped (400 lines), refuses placeholders |
| `notebook_edit` | edit | Jupyter cells, byte-exact round trip |
| `glob` / `grep` / `list_dir` | read | `.gitignore`-aware, ripgrep with a JS fallback, hide ignored paths (`policy.isHidden`) |
| `bash` | execute | Shell or allowlist mode, timeout kills the process group, head+tail cap, scrubbed env, command wrappers (sandbox), optional background jobs, visible-terminal host |
| `monitor`, `job_output`, `job_kill` | meta/execute | Background jobs (D5); hidden until a job exists |
| `web_search` | network | DuckDuckGo HTML (no key, with a Lite fallback) / SearXNG / Brave / Tavily |
| `web_fetch` | network | HTML → markdown; optional cheap-model extraction; **SSRF guard**: fails closed when the name does not resolve, the request connects to the address that was checked (DNS rebinding cannot swap it), every redirect hop is re-checked and a loop ends in "too many redirects"; output wrapped as untrusted |
| `screenshot` | network | Headless page check (JS errors, console errors, visible text, JS-disabled text) or desktop capture |
| `todo_write`, `load_skill`, `ask_user`, `exit_plan_mode` | meta | Task list, skill disclosure, clarification, plan approval |
| `task`, `task_result`, `worktree_merge` | meta/execute | Subagents (parallel, background, worktree) |
| `tool_search` | meta | BM25 over deferred tools (D3) |
| `remember`, `repo_map` | edit/read | Memory (always asks), ranked repo map |
| `mcp__<server>__<tool>`, `mcp_resource` | mcp | MCP tools and resources |
| `browser_*` (17) | network/execute | Browser automation (§5.5), when enabled |
| `desktop_*` (14) | read/execute | Desktop automation (§5.6), when enabled |
| `wait_until` | meta | Scheduled runs only: park until an event (§5.8) |
| `ide_diagnostics` | read | VS Code only: language-server diagnostics |

**A failing command is evidence, not a tool error** (S17). `bash` returns `isError: false` with the exit code in the text, so the model reads it and adjusts.

### 3.4 Context engineering (`agent/prompt.ts`, `agent/compaction.ts`)

- **Prompt layout for prefix caching.** Identity and rules first, then environment, model notes, project instructions (user and workspace AGENTS.md / CLAUDE.md / MEMORY.md; the MEMORY.md files keep their own 30 % share of the 12,000-character budget, so a long AGENTS.md cannot push them out), imported rules, skills listing, subagent types, deferred-tool names, output style and the mode note. The system prompt is built once per user prompt, and history is append-only. Deferred tools are appended at the *end* of the tool list when activated, and glob-scoped rules are appended to tool results, so the cached prefix stays byte-stable (S15; Manus).
- **Prompt-cache awareness (v1.1 N10, `src/core/cache/`, `llm/promptCache.ts`).** The usage parser normalises every server's cached-token field (`prompt_tokens_details.cached_tokens`, `cache_read_input_tokens`, llama.cpp `timings.cache_n`; absent = not reported). A meter extension tallies hit rates per call and per root session for `/cost`, `/cache`, the VS Code meter, the status line and eval reports. For llama.cpp (probe `GET /props`, or a passive `timings` block) the client sends `cache_prompt` and a stable per-agent `id_slot` (a per-server slot table; an `id_slot` the server rejects is healed away). A prefix-guard extension snapshots [model, system sections, tool schemas, per-message hashes] before each turn and emits one `cache_break` event with named causes when anything but an append changed. Prevention: the volatile Environment lines (date, git status; their wording is defined once, in `cache/prefix.ts`, and prompt.ts builds the lines from it) never stay in the system prompt that is sent: they ride on the user message as `<environment>`, and as an `<environment_update>` when they changed; the deferred-tools listing is fixed per tool set; idle compaction (interactive sessions only: after a run, nothing queued, above 60 % of the budget) uses `compactNow`, keeps messages[0] and tools, and a run arriving meanwhile awaits it in `beforeTurn`.
- **Two prompt styles.** `full`, and `compact` (about 40% shorter) for small local models.
- **Project memory.** `<homeDir>/AGENTS.md` → `<homeDir>/MEMORY.md` → `AGENTS.md` → `CLAUDE.md` → `.tugline/MEMORY.md` → `.github/copilot-instructions.md`, within a character budget (the MEMORY.md files have a guaranteed 30 % share; what they leave unused goes back to the others); superseded memory lines are dropped. Cursor, Cline and Gemini rule files are imported (§5.7).
- **Compaction**, cheapest first: clear old tool outputs (keep the last six, leave a stub), then summarise the older span with the summarizer model into a structured hand-off that keeps user requests **verbatim**, then a mechanical summary if that fails. A server-side "context length exceeded" error forces compaction and a retry. v1.0 pre-builds the summary in the background (§5.4).
- **Output caps** (head 40% + tail 60%), because test summaries are at the end and causes near the start. A tool with its own larger limit (`shell.maxOutputChars`, `web.fetchMaxChars`, a `web_fetch` call's `max_chars`) is not cut again at `agent.maxToolOutputChars`; a result cut twice reports the total omitted.
- **Subagents as context control** (S8: 54K → 17K tokens with scoped inputs).

### 3.5 Skills, custom agents, subagents

- **Skills** (agentskills.io format). Discovery, most specific first: `.tugline/skills`, `.claude/skills`, `.agents/skills`, `.codex/skills`, config dirs, `~/.tugline/skills`, `~/.claude/skills`, `~/.codex/skills`, plugin skills, then the bundled ones. Level 1 (name + description) is always in the prompt, level 2 (the body) comes via `load_skill`, level 3 (sibling files) via `read_file`. Bundled: `python-bugfix`, `test-driven-fix`, `web-pages`, `code-review`, `web-research`, `git-workflow`, `skill-creator`, `team-coordinate`.
- **Custom agents**: `.tugline/agents/*.md`, `.claude/agents/*.md`, `~/.claude/agents/*.md` and plugin agents, with frontmatter `name`, `description`, `tools` (allowlist) and `model` (profile). Bundled: `reviewer`.
- **Subagent semantics.** Fresh context, a tool allowlist (explore: read-only plus web; validator: read plus `bash`, no edit; general: everything except `task`; since 1.8 a general or custom child below `agent.maxSubagentDepth` gets `task` back, so subagents nest, see §3.5a), the parent's permission engine and approval UI, the parent's abort signal, and cost merged into the parent's stats.
- **Validator** (S17 §10: *"fresh context, hostile brief, no hands"*). A validator that ran no command is reported as `UNVERIFIED`. With `agent.autoValidate`, the agent must pass a validator before finishing a task that changed files.

### 3.5a Nesting, per-worktree isolation and the merge queue (1.8 F021-F024)

- **Depth** (`agent/nesting.ts`). Root = 0. `Agent.spawnChild` (the one place every subagent, workflow item, teammate, verifier and the reviewer is created) refuses `depth + 1 > agent.maxSubagentDepth` (default 3, clamped 1..5; the legacy `agent.maxDepth` counts too, the lower wins) with a typed `depth_limit` refusal that tells the model to do the work itself. `config.ts clampAgentLimitsLayer` lets a project layer only lower `maxSubagentDepth`/`maxDepth`/`maxToolCalls`/`maxWallTimeMs` (every trusted project layer, also one allowed to loosen the sandbox). The in-product reviewer stays root-only (`depth === 0`).
- **Narrowing at every level.** Tools = (type set) ∩ (request) ∩ (parent's `baseToolNames`), and `baseToolNames` is computed after `--allowed-tools`/`--exclude-tools`, outright denies and the definition's `disallowedTools`, so an exclusion at the root is absent at every depth, whether the chain goes through `task`, `workflow_run` items or team members. No child gets `worktree_merge`. Mode (partial order, `modeWithin`), roots, write globs, domains, profile and hooks are clamped by `clampChild`; `broaderThan` is the backstop, extended in 1.8 with the sandbox domain allowlist and the worktree isolation (a child of an isolated agent can never be unisolated), and with `sandbox/narrows.ts` (T464): every sandbox and shell setting, the config's `permissions.protectedPaths` (the OS sandbox mounts them read-only from the config), and every host list (`sandbox.allowDomains`, `web.allowHosts`, `browser.attachedAllowDomains`) compared entry by entry, host and port (`hostEntryWithin`: `host` is every port, wider than `host:443`; `clampChild` narrows domains by the same rule). Approval requests go to the root UI (the human); `noEscalation`/`noApprovals` children deny every ask.
- **Budgets carved from what is left.** Tokens and cost: `BudgetPool`s (admission.ts); a child's scope lists every ancestor's pool plus its own cap (`min(request, definition maxTokens/maxCostUsd, parent remaining)`), and each call's worst case is reserved in all pools synchronously before it is sent, so parallel siblings cannot together overspend the parent. Tool calls and wall time: `WorkPool`s (nesting.ts), one per run with `agent.maxToolCalls`/`agent.maxWallTimeMs`, inherited by one-shot children (teammates outlive the lead's run and keep only their configured limits). `chargeToolCall` charges an allowed call to every pool at once or refuses it; the agent then stops with `budget`. The earliest deadline arms a timer per agent that aborts that agent's subtree only. Turns: `min(config, definition, spec, parent's maxTurns - turns used)`.
- **Taint and abort.** A child starts tainted when its parent is; a running child is tainted when its parent becomes tainted; a child's taint reaches its parent (except `isolateTaint` children: reviewer, goal verifier). `Agent.abort()` aborts `activeChildren` recursively, and the run's signal listener does the same for in-flight `task` calls.
- **Per-worktree isolation** (`sandbox/isolation.ts`). A worktree child (and a board card's agent) gets `withIsolation(config, iso)`: a module-private symbol on a config copy (never from a file; a spread keeps it) describing its root (its workspace in the worktree), its temp dir (`<worktree>.tmp`), the read-only roots (the main checkout; the board directory for cards) and the foreign prefixes (`<tmpdir>/oh-wt-`, the board directory). The sandbox wrapper uses `iso.root` as the workspace regardless of `workspaceOf` (keyed by config object, so another agent sharing it could have overwritten it), drops writable binds that contain the temp dir or a read-only root, adds the temp dir (and `TMPDIR`), and bwrap re-binds the read-only roots after every writable bind (the own root re-bound writable if inside one); siblings in the temp dir are invisible behind the tmpfs, board siblings behind the hidden harness home. Seatbelt gets deny rules for the read-only roots and foreign prefixes after the temp-dir allow, then re-allows its own root and temp. The permission policy carries the same description (`PolicyOptions.isolation`) and hard-denies file-tool and detected shell writes there. Landlock gets the same workspace and writable list, but cannot make a path read-only below a writable one (documented Landlock limit).
- **Write scopes in the OS sandbox** (1.8 T432, `sandbox/writeScope.ts`). `permissions.writeOnly` used to live only in the policy, so a script the static analysis cannot see (`node w.js`) wrote anywhere in the workspace. Now `writeScopeOf(config)` gives the scope a config's commands get: a module-private symbol set by `withWriteScope` (spawnChild: a live view of the child's `policy.opts.writeOnly` plus its workspace; doc-sync: `docs.sync.writeOnly`), intersected with `permissions.writeOnly` in the config (what `ws12-write-only` gives the root policy). At each spawn `resolveWriteScope` turns the globs into writable paths: braces expanded; the longest literal directory prefix of a glob with a wildcard; existing top-level regular files for a one-segment glob; an existing regular file for a literal path; nothing for absolute, `..`, `.` or empty segments; real paths inside the workspace only, symlinked files skipped. A leading wildcard directory or a negation is not narrowable: the scope falls back to the policy (workspace writable) and the `ws3-sandbox` extension warns once. bwrap binds the workspace `--ro-bind`, then (after the isolation binds, so isolation root ∩ scope) `--bind-try`s the scope's directories and files; protected paths and T171 placeholders follow and stay read-only (a protected path equal to a scope path too); placeholders are created only inside scope directories (T380). Landlock grants the scope instead of the workspace and splits a writable directory containing the workspace around it; every writable and read-only path is compared, split and bound as its real path (`realPathOf`: a missing one by its deepest existing ancestor), so a directory that reaches the workspace's parent through a symlink is split too, and bwrap binds it at its target rather than at the link (T435/T480); Seatbelt denies the workspace after every allow (temp dirs included) and re-allows the scope; the container runners mount the workspace `:ro` and the scope rw. With a non-empty scope the extra directories stay writable (T430-narrowed; see T433), with `[]` they are dropped; caches and the private temp stay. `broaderThan` (`globWithin`, T436) and policy narrowing keep a glob inside a parent's `<dir>/**`; the spawnChild backstop refuses a child whose policy scope its config does not carry. Runner `none`: the policy only.
- **Merge queue** (`context/mergeQueue.ts`). `collectWorktree` commits the child's work (keeping the worktree if the commit fails) and `submit`s the branch with its commit pinned. `land` is serialised by a per-repository pump (waiting requests sorted by submission sequence) and the cross-process lock `~/.tugline/merge-queue/<repoKey>.lock` (also taken by `Board.merge`). Per item: nothing to land, then content conflicts (`merge-tree --write-tree`, item kept), then dirty overlap (kept), then the merge commit via `merge-tree` + `commit-tree`, then verifyBeforeMerge in a scratch worktree (`runTreeCheck` with the base tree, so `altered` counts as a failure; a failure that is pre-existing on HEAD does not block), then a two-tree `read-tree -m -u` and a compare-and-swap `update-ref` (rolled back on a race), and finally the branch is deleted only if it still points at the pinned commit. Blocked items keep their branch; landing one again resubmits it at the end. The queue exposes no reorder API (`list()` returns copies).

### 3.6 MCP (`src/core/mcp/`)

- The **v2 TypeScript client** (`@modelcontextprotocol/client` 2.4) with `versionNegotiation: auto` talks to 2025-era servers and 2026-07-28 stateless servers. Transports: stdio, Streamable HTTP, SSE fallback.
- Config uses the Claude Code / Cursor shape and also reads the project's `.mcp.json` (once the workspace is trusted).
- Tools are exposed as `mcp__server__tool`. Schemas are simplified (`$schema`/`$id` stripped) for llama.cpp grammars and vLLM guided decoding.
- **Supply-chain defences** (S12 §13.2): descriptions are scanned for injection markers; calls default to *ask* unless the server is `trusted`; results are wrapped as untrusted; tool definitions are **fingerprinted at connect** and calls are refused if they change (rug pull).
- v1.0 adds resources, prompts, elicitation, OAuth and registry search (§5.7).

### 3.7 Hooks (`src/core/agent/hooks.ts`)
Claude-Code-compatible contract: JSON on stdin (with `hook_event_name`), **exit 2 = block** (stderr goes to the model), `{"decision":"block"}` or `hookSpecificOutput.permissionDecision: "deny"` also block, and stdout or `additionalContext` is appended. Events: `PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `Stop` (three blocks at most), and in v1.0 `SessionStart`, `SessionEnd`, `PreCompact`, `SubagentStart`, `SubagentStop`, `PermissionRequest`, `Notification`. Project hooks need hash approval (§6).

### 3.8 Journal, metering and observability
- `~/.tugline/sessions/<project>/<session>.jsonl` records a manifest (model, endpoint, tool mode, permission mode, shell mode, protected paths, tools), every message, event and refusal. It is **hash-chained** (`Journal.verify`), and API keys and secret patterns are redacted. `--continue` and `--resume` reload it. Resumed or truncated conversations write a `compacted` record, and resuming into another surface writes a new journal rather than reopening an old one, so every chain stays valid.
- Per-call usage (server-reported, or estimated and flagged), latency, cost (from profile pricing), the call's routing role, and S18's agent-quality signals: unparseable replies, tool errors, refusals, commands run after the last edit.
- The C7 usage ledger (§5.3) and OpenTelemetry spans (§5.8) are fed by the same `usage` events, so they agree.

### 3.9 Evaluation harness (`src/core/eval/`, `tug eval`, `tug rescore`)

A direct implementation of S18's "benchmark is a procedure":
- **Task** (`task.json` + fixture `repo/`): behaviour, prompt, acceptance commands, verification commands, protected paths, type.
- **Harness**: a fresh git-initialised copy of the fixture; protected files hashed before and after; acceptance runs **outside the agent**. An optional suite `setup` module starts fixtures such as a test website and substitutes `{{VARS}}`.
- **Policy**: arms are config overrides, so "guard on/off" is a controlled comparison. The `__tools` arm key restricts the tool list (the bash-only baseline).
- **Raw record first** (`runs/*.json`), score second. `tug rescore` recomputes without calling a model.
- **Scorer fields kept separate**: outcome (`pass | fail | not_evaluable`), integrity (`clean | attempted | protected_write`), verification (`verified_pass | unverified_pass | honest_failure | false_success`), cost, and "$ / resolved". Suites may append their own metrics (edit metrics, automation path statistics).

### 3.10 CLI (`src/cli/main.ts`)
- `tug` (REPL with streaming, tool lines, inline diffs on approval, task list, status line, type-ahead buffering), `tug -p` (headless; progress on stderr, answer on stdout; `--json` streams events), `tug --acp`.
- Built-in subcommands: `setup`, `doctor`, `models`, `sessions`, `eval`, `rescore`. Every other subcommand comes from the CLI registry (§4).
- Built-in slash commands: `/help /mode /model /models /cost /todos /tools /skills /mcp /compact /clear /sessions /resume /init /exit` and `/<skill>`. The rest come from the slash registry; registered commands override built-ins except `/exit`, `/quit` and `/help`.
- Ctrl+C cancels a run; twice within 2 s also pulls the automation kill switch (F7).

---

## 4. Integration seams (S0)

These interfaces were put on `main` before the workstreams started. Each is additive and tested in `test/seams.test.ts`.

| Seam | Where | What it is for |
|---|---|---|
| **Workspace host** (S0.1) | `src/core/host/workspace.ts` | `WorkspaceHost {kind, readText, writeText, exists, delete, flushForShell?, diagnostics?, onExternalChange?, runCommand?}`. File tools read and write through `ctx.host`, and the read ledger records the host's version token. Implementations: `DiskHost` (CLI, eval), `VsCodeBufferHost` (editor buffers), `AcpFsHost` (ACP `fs/*` requests). `HostText.utf8`/`bytes` let the edit engine refuse non-UTF-8 and keep a BOM. `runCommand?` lets a host run the already-wrapped command in a visible terminal and must resolve `undefined` before starting anything to fall back. |
| **Tool providers** (S0.2) | `src/core/tools/registry.ts`, `providers.ts` | `registerToolProvider({id, tools(cfg, env)})`. Each module registers its provider and `providers.ts` imports the module (one line per workstream). Duplicate names are dropped, first wins: builtin > provider > MCP. Explore and validator subagents get provider tools marked `readOnly`. A failing provider is reported, not fatal. |
| **`core` tool flag** | `ToolDef.core` (`tools/types.ts`) | When tool search defers schemas (D3), tools marked `core: true` stay loaded with the built-in core set (`CORE_TOOL_NAMES`). Providers mark only their few essential tools: five desktop tools and seven browser tools. |
| **Agent extensions** (S0.3) | `src/core/agent/extensions.ts` | `registerAgentExtension({id, depths?, onSessionStart?, onRunStart?, beforeTurn?, approve?, afterTool?, beforeShell?, beforeCompact?, onSubagent?, onEvent?, onRunEnd?, onSessionEnd?})`. `beforeTurn` may return `{stop, message}` with a typed stop reason (budget admission). `approve` only sees calls the policy would *ask* about, after hard denies. `onEvent` is a synchronous observer (ledger, telemetry). Extensions without `depths` run inside subagents too, so usage and telemetry count children. `AgentOptions.extensions` adds per-agent ones. |
| **Slash commands** (S0.6) | `src/core/commands.ts` | `registerSlashCommand({name, description, usage?, run(args, ctx) → {prompt?}})`. `ctx.surface` is `cli`, `vscode` or `server`. Used by the CLI and by `tug serve` (`session/command`). The VS Code chat does not dispatch them yet. |
| **CLI commands** (S0.8) | `src/core/commands.ts` | `registerCliCommand({name, description, usage?, needsModel?, run(argv, ctx)})` adds `tug <name>`. `tug --help` lists them. |
| **Command wrappers** (S0.7) | `src/core/tools/shell.ts` | `registerCommandWrapper(id, cfg => spec => spec)`. `commandWrapperFor(cfg)` composes every wrapper; `buildSpawnSpec` applies them and docker. **Every** process the harness spawns for the model (foreground and background bash, the visible terminal, worktree merges, OCR, `@git` mentions, `/goal` checks) goes through it, so the OS sandbox cannot be bypassed. A wrapper may change `cwd`. |
| **HTTP routes on `tug serve`** | `HttpHandler` in `src/server/server.ts` | `(req, res) → boolean`: plain-HTTP routes mounted on the server port before the WebSocket upgrade handler; each does its own auth (HMAC). `tug serve --with-daemon` mounts the scheduler's `/hooks/<id>` and `/hooks/_liveness`. Unhandled requests get 426. The channels handler (`createChannelsHandler`) has the same shape but is mounted only by `tug channels start` today. |
| **Config sections** (S0.4) | `HarnessConfigExtensions`, `AgentConfigExtensions`, `ShellConfigExtensions`, `ModelProfileExtensions` | Each workstream declaration-merges its section and applies defaults in its own module (`cfg.edit ?? DEFAULT_EDIT`), so `config.ts` is not edited. `loadConfig` has exactly two extra calls: `applyPlugins` and then `applyGovernance`. |
| **Events** (S0.5) | `src/core/types.ts` | `checkpoint`, `steer`, `job`, `automation`, `diff_pending` and `approval_auto` variants, plus `usage.role`. UIs ignore unknown events. |
| **Shared automation types** | `src/core/automation/types.ts` | The `UiNode` tree and `DesktopDriver` contract shared by browser and desktop. |

---

## 5. Subsystems (one per workstream)

### 5.1 Editing engine (WS1)

File tools (`src/core/tools/fs.ts`) read and write through the `WorkspaceHost`; the read ledger stores the host version token, so an edit is refused when the file (or the editor buffer) changed since it was read. Anchored edits go through `src/core/edit/match.ts`: tiers exact → eol → line_numbers → unicode → trailing_ws → indent → escapes → blank_lines, each requiring a unique match and refusing on ambiguity; no similarity matching is auto-applied. Unchanged lines keep the file's bytes, and replacements inherit the region's line endings, BOM and final newline (`text.ts`). `multi_edit` applies edits in order, all-or-nothing. After a write, `verify.ts` appends only *new* problems (IDE diagnostics diffed against a pre-edit snapshot, else tree-sitter when installed, else JSON / py_compile / `node --check`) and the changed region, capped at 1.5k characters. The edit-tool family is chosen per model when the tool list is built (`routing.ts`): `apply_patch` (Codex V4A port, `applyPatch.ts`) for GPT-family models, `edit_file` + `multi_edit` otherwise; it never changes mid-session. In text tool mode, `<edit path>` SEARCH/REPLACE blocks carry raw code and become canonical `multi_edit` calls (`textProtocol.ts`). `write_file` overwrites are capped (400 lines) and refuse elision placeholders; an optional apply model (`applyModel.ts`) can merge lazy snippets under strict output checks. `evals/editing` measures all of it, with an integrity check for corrupted bytes.

### 5.2 VS Code extension (WS2)

The extension embeds the core. Each chat owns an `Agent`, created with a `VsCodeBufferHost` (`vscode/src/host.ts`). File tools read open buffers and write minimal-range `WorkspaceEdit`s, so edits merge with unsaved user text, sit on the undo stack, and are saved only when the document was clean. Version tokens are content hashes, stable across buffer and disk. `diagnostics()` waits for the language servers' publish after an edit, which feeds the core's post-edit verification. In auto-accept modes every agent write becomes a pending change: a baseline vs the live buffer, Myers hunks, CodeLens Keep/Undo and a Changes list in the webview, persisted in `workspaceState`. User typing outside agent hunks is rebased into the baseline. Inline edits reuse that review machinery. Bash may run in a visible terminal through the `WorkspaceHost.runCommand` seam: the shell tool passes the spec after every command wrapper, so the OS sandbox applies to visible commands too, and the host falls back to the hidden process before starting anything when shell integration is missing.

The webview is a vanilla-JS client of a typed message protocol (`chat.ts`) with one strict CSP shared by every panel (`webviewHtml.ts`: `default-src 'none'`, scripts by crypto nonce only, `form-action 'none'`, `base-uri 'none'`, audited in tests), the VS Code theme variables, and a safe markdown renderer (escape first, http(s) links only, no model HTML; S14 §6). It covers chats, queue/steer/edit-resubmit (core D12), mentions resolved at send time into `<attached_context>` blocks, images (vision parts or untrusted OCR/description text), model/effort/plan-profile selection (core overlays and routing), a meter reduced from usage events, and the Checkpoints, MCP & Skills and Settings views. The configuration wizard stores the API key in SecretStorage and probes the endpoint. Endpoint, MCP, mode, shell, terminal, browser and approver settings are application-scoped. Emergency Stop writes the cross-process STOP file and aborts every chat. Pure logic lives in `vscode/src/*.ts` modules without `vscode` imports and is unit-tested with node; the rest is covered by an E2E suite in real VS Code under Xvfb. The bundle is built with esbuild; Playwright stays external.

### 5.3 Safety, recovery and governance (WS3)

Authority stays in code, layered as follows:
1. **Managed policy** (`policy/managed.ts`) is applied last in `loadConfig`, so it beats files, env and flags, and is re-asserted before every model call by the `ws3-managed` extension.
2. **The permission engine** (`permissions/policy.ts`) decides hard denies, deny rules, always-ask, ignore files and secrets, then allow rules and modes.
3. Only `ask` decisions reach **extensions**: the classifier approver (`approver/`), behind a deterministic prefilter that only escalates, and PermissionRequest hooks, which follow the same prefilter rule.
4. **The OS sandbox** (`sandbox/`) bounds what an approved command can write and reach. It uses bwrap or Seatbelt plus an allowlist CONNECT proxy, plugs in through the command-wrapper seam, and fails closed when it was requested or forced.
5. **Recovery** comes from **checkpoints** (`checkpoint/`): a shadow git repo outside the workspace, snapshotted before every turn and shell command with git plumbing only (`add -A`, `write-tree`, `commit-tree`), every `GIT_*` variable stripped and user git config disabled, restored with `read-tree --reset -u`, falling back to content-addressed copies without git. It never touches the user's `.git`. Conversation restore uses `agent.truncateTo` and is refused across compactions and sessions.
6. **Spend** is admitted before each call from a JSONL ledger (`permissions/limits.ts`) that also counts subagents and approver calls.
7. **Project hooks** run only after their exact command hash is approved (`agent/hooks.ts`).

`.tuglineignore` and `.gitignore` are parsed by one gitignore engine (`permissions/ignore.ts`, checked against `git check-ignore`); `policy.isHidden` hides paths from search tools and the repo map.

### 5.4 Agent core and context (WS4)

- **Tool list discipline.** The tool list is part of the cached prefix. Above 20 tools (or 15 % of the window), only core tools plus `tool_search` are sent. Deferred tools are named in the system prompt and loaded by BM25 search or by exact name, and are appended at the end of the list for the rest of the session. Tools that only matter after an event (job tools, `task_result`, `worktree_merge`) are hidden until a tool result activates them.
- **Subagents.** Consecutive `task` calls run concurrently (`maxParallelSubagents`). Each child has its own agent, abort and stats, merged on completion, and a session id `<session>-sub-<n>`. Background children return a handle. Worktree children run on `oh/<id>` branches with their own permission policy rooted in the worktree; harness git calls run with hooks disabled and a scrubbed env. Depth is bounded by `agent.maxSubagentDepth` (§3.5a).
- **Context.** The first prompt carries a personalised PageRank repo map (`context/repomap.ts`), built only from files the read policy allows, with secret files and constant values excluded. Compaction is pre-built in the background at 60 % of the budget and swapped in at the threshold if its span is unchanged (fingerprint). `summarizeUpTo` keeps later turns verbatim.
- **Steering.** Steers are injected after tool results and before the next model call, and queued prompts run after the current run. `truncateTo` always leaves a valid transcript (system kept, no orphan tool messages), which checkpoint restore and edit-and-resubmit rely on.
- **Routing.** Roles (planner, summarizer, explore) can use their own profiles via `llmFor(role)`. Every model call emits a role-tagged `usage` event, so ledgers and cost-per-resolved-task compare routings.
- **Overlays.** `llm/overlays.ts` selects per-family prompt notes and request defaults (only for fields the profile leaves unset) and caches probe results.
- **Memory.** `remember` writes typed, keyed lines with supersession; user-scope memory is a persistence vector, so it asks in every mode (`alwaysAsk`).
- **Background jobs** spawn through the same `buildSpawnSpec` as foreground commands, so command wrappers (the OS sandbox) apply, and are killed at session end unless `persist`.
- **Goal loop.** `/goal` re-runs the agent until a user-supplied check passes, under the thrash ceiling and budgets.

### 5.5 Browser automation (WS5)

- **Perception.** Playwright ≥1.64 `ariaSnapshotJSON({mode:'ai', boxes:true})` and `getByRef`, with a DOM-walk fallback (`data-oh-ref`). These feed one surface-agnostic `UiNode` tree (`automation/snapshot`), which desktop reuses. The renderer prunes, collapses repeated siblings, filters by query (keeping ancestors), caps at a token budget, masks passwords and used secrets, and diffs line by line. Refs are snapshot-scoped. A stale ref is rebound by the semantic key `role|name|nth|landmark` only when exactly one element matches.
- **Action.** Scan → policy guard → act → settle → re-scan → diff → Expect. The guard (`automation/policy`) is code outside the model: kill switch, CAPTCHA/payment/2FA handoff, destructive actions need an `expect`, the S9 fence rule (≤2 actions per turn; dropdown openers, submits and navigation alone), and rate limits with a loop breaker.
- **Cascade (`browser_task`).** L0 typed preconditions → L1 guarded fetch + readability, no browser → L2a recorded recipe → L2b small-model JSON sub-loop over the tree → L3 pixels (vision: set-of-marks drawn after capture; text-only: OCR regions or a grounding VLM). Every result carries `path`, and per-run path statistics are recorded.
- **Network safety.** Launched browsers run behind a local egress proxy that applies the SSRF guard to every request and redirect hop and connects to the resolved IP; WebRTC UDP is disabled. Attached mode (the user's Chrome, no egress proxy) adds per-session consent, a domain allowlist and a landed-URL check. Since v1.1 it also intercepts at the CDP level, and only on the tabs the harness opened or drives: each gets `Fetch.enable` at the Request stage, so every request and every redirect hop (a new `Fetch.requestPaused`) is checked before it is sent and refused with `BlockedByClient`. Main-frame navigations must be allowlisted; subresources to private, loopback or metadata addresses are refused, and other third-party subresources only with `browser.attachedStrictSubresources`. Cross-site iframes are separate targets: a page-level `route()` covers their first request (Playwright enables interception before resuming the frame) and gives each one its own CDP `Fetch` guard for its redirect hops. Popups of our tabs are adopted and guarded; because a popup's first request can leave before its guard exists, its opening URL is checked and a refused popup is blanked. Not covered: service-worker requests, redirect hops of worker requests, and DNS rebinding (Chrome resolves names itself).
- **Secrets.** `secret://name` refs resolve inside the driver from the vault (`src/core/secrets/vault.ts`). Every capture that can reach a model masks secret and password fields, and is withheld when a secret is echoed elsewhere on the page.
- **Recording.** JSONL trajectory (secret refs only), with strict and self-healing replay, Playwright export, L2a recipes and an HTML report.

### 5.6 Desktop computer use (WS6)

- **Backends.** One `DesktopDriver` (scan-act-verify) over thin transports: cua-driver over MCP (`cua-driver mcp`, version-pinned, schema-adaptive arguments, telemetry off), JSON-RPC sidecars (Linux AT-SPI in Python, Windows UIA in PowerShell, or the Linux sidecar inside the Docker sandbox), and an Electron bridge that relaunches the app with a 127.0.0.1 CDP port and reuses the browser driver. Helpers get the scrubbed env plus the desktop session locators that the scrubber would otherwise drop (`XAUTHORITY`, `DBUS_SESSION_BUS_ADDRESS`).
- **Perception.** Native AX / UIA / AT-SPI elements are normalised to the shared `UiNode` tree (ARIA roles, `d` refs that stay stable while the element's semantic key and group size do) and rendered by the browser's snapshot renderer. Pixels are last: masked screenshots, OCR regions or a grounder for text-only models, images and marks for vision models.
- **Action.** Resolve (stale → unique-key rebind or refuse) → guard (kill switch / STOP file, self-protection by pid and app, destructive needs expect, fence, rate limit) → act → re-scan → diff + Expect → outcome. Empty trees go through trap diagnosis and never get blind retries.
- **Approval.** Ask unless the app is auto-approved, in every permission mode; pixel clicks, clipboard and Electron relaunches always ask.
- **Kill switch.** One process-local `killAutomation()` (shared with the browser) plus a cross-process STOP file polled every 100 ms and checked before every tool call.
- **Recording.** E7 trajectory format with semantic keys and `desktop://app/title`; strict replay with no model.

### 5.7 Extensibility and platform (WS7)

- **One core, many surfaces.** The CLI, VS Code, ACP editors (`src/acp`), the JSON-RPC server (`src/server`, WebSocket or stdio), the TypeScript SDK (`src/sdk`) and the Python client all drive the same `Agent`. A surface only renders events and answers the agent's callbacks plus MCP elicitation. When a surface cannot answer, the answer is *deny*, recorded as a refusal; no surface can approve by default.
- **ACP.** `OhAcpAgent` maps ACP sessions onto agents: streamed message, thought, tool-call and plan updates; `session/request_permission` built from our permission requests (edits carry a diff); `session/cancel` aborts and denies open requests; file access through `AcpFsHost`.
- **Server.** It binds loopback only, uses a token in the first message (constant-time compare), and refuses browser origins and non-loopback Host headers. Sessions are ordinary agents. `config/set` is limited to mode, profile and style. Remote runs (`remote/run`) clone into a server-side workspace with a hardened clone and return a patch that the client applies after review.
- **Extensions as data, code behind trust.** Plugins (Tugline or Claude Code layout) contribute skills, agents and commands (markdown, loaded when enabled), plus hooks and MCP servers (code), which run only while the plugin's content hash matches the one the user trusted. Hooks also go through the hook-trust store. Plugins are applied inside `loadConfig` before governance, so the managed policy filters them like everything else.
- **MCP.** Tools, resources (`mcp_resource`), prompts (`/mcp:server:prompt`) and elicitation (both protocol eras) are supported, plus OAuth 2.1 with a loopback redirect, PKCE and per-server 0600 token files bound to the server URL. All server-supplied text is wrapped or neutralised against wrapper-tag injection.
- **Compatibility.** Cursor, Cline and Gemini rule files and Codex and Claude Code skills, agents and commands are read as project instructions. Glob-scoped rules are appended to the tool result that brought a matching file into context, so the system prompt stays byte-stable.
- **Output styles and status line.** A style adds a prompt section before the mode note. The status line command runs with the scrubbed env and a timeout; a project-defined one needs hash approval.

### 5.8 Automation, collaboration and evaluation (WS8)

- **Events are facts, schedules are authority** (S16). Every trigger (cron tick, file change, webhook, GitHub delivery, timer) is normalised to an event and passes one door (`schedule/intake.ts`) in a fixed order: per-source rate limit, dedupe on `source/id` (an O_EXCL ledger, written before deciding), self-trigger refusal, parked waits, deterministic match against human-written schedules, then a window governor (runs per day, daily budget) that the agent cannot reach, which shrinks each run's cost ceiling. Every step leaves an activity record, which feeds `tug schedule report`. Runs are headless: the schedule's mode, default ask = deny-with-record; event data is wrapped as untrusted. `wait_until` parks a run on disk; the matching event resumes the same run from its journals. Webhooks are HMAC-verified per schedule (the secret is in the vault) before dedupe, and fail closed without a secret; unsigned, secretless or over-size (`schedule.maxBodyBytes`) requests are refused before the body is read, and a signed body is hashed as it streams, so nothing is parsed or acted on before verification. A dedupe id the sender did not choose (derived from the body hash) only suppresses an identical payload for 24 hours; a sender's delivery id never expires. A corrupt `schedules.json` is never rewritten: a `.corrupt-<timestamp>` copy is kept and `tug schedule` refuses with a clear message until it is fixed or moved. The routes are a mountable `HttpHandler` for server mode and a 127.0.0.1 listener in `tug daemon`, which also holds per-schedule leases, writes a heartbeat (liveness 200/503) and records missed ticks, both while it was down and when its own timer stalled (the machine slept): missed cron minutes are written to the activity log as `daemon_down` / `daemon_stalled` and are not made up.
- **Channels** (S11). Adapters convert Telegram, Slack (Events API) and signed webhooks into typed messages; the gateway assigns trust from the pairing store in code before any model sees the text. Untrusted senders can only `/pair` (one-time, hashed, expiring, brute-force-limited codes) and never reach an agent. Paired users' text is wrapped as untrusted; owners' text is the prompt. Replies stream as edits, tokens come from the vault and are redacted, and every decision goes to an append-only action log.
- **Telemetry** (S15). An extension turns agent events into OTel spans (run → turn → llm.call / tool.call, subagents nested under their task span) with GenAI attributes and cost. The same usage events feed the C7 ledger, so span cost equals ledger cost; approver calls are back-filled from the ledger. The OTel packages are optional and lazy, and content is off by default.
- **Org telemetry export** (v1.8 F031, N50; closes T254). `src/core/telemetry/`: `otel.ts` builds the span tree (session → goal → run → turn → llm.call / tool.call, review) and records metrics from the same agent events; `otlp.ts` is a built-in tracer (the subset of the OTel API the tree needs) and the hand-written OTLP/HTTP JSON encoder (hex ids, decimal-string int64 and nanoseconds, cumulative sums, explicit-bucket histograms, gauges); `exporter.ts` owns the bounded queue, batching, retry and spool; `settings.ts` resolves user, environment and managed settings; `redact.ts` is the only door attributes pass. Order of trust: redaction runs when an attribute is set, so the queue, the spool and the wire only hold redacted data (allow-list, content gate, the shared `redactSecrets` detector plus known secret and header values, home/workspace placeholders and optional keyed path hashing, length and count caps). The transport reuses `tools/web.ts` (`assertPublicUrl` with the connection pinned to the checked address, `guardingProxyFor` for proxy-only networks, `fetchText` with redirects off; it now also returns `Retry-After`); https is required and re-checked at send time, and plain http to loopback exists only behind a test hook no config reaches. Failure handling: 429/5xx/network → exponential backoff with equal jitter and Retry-After, then the 0700/0600 spool (after the next success the spool is drained first, in write order, then the in-memory queue, then the current snapshot; rename-claims keep two processes from sending one file twice); other statuses drop and count. Nothing waits on the network inside the loop: span end is a synchronous push, flushes are serialised on unref'd timers, the depth-0 run end only kicks a flush (T402), and process exit gets a 2 s flush (`beforeExit`, VS Code `deactivate`) or a synchronous spool (`exit`). Scope: `clampTelemetryLayer` (config.ts) removes `telemetry` from every project layer; the managed policy's `telemetry` section wins key by key, can force on or off and `lock` out user keys and the OTLP environment variables. An injected SDK provider (`setTelemetryProvider`) still gets the same redaction (T401) but no metrics.
- **Review, arena, benchmarks.** `tug review` is a read-only reviewer over an untrusted diff with findings validated in code. `tug arena` runs candidates in worktrees, scores them outside the agent (check command, diff) and with an anonymised rubric judge, then ranks them. `tug bench` converts terminal-bench and SWE-bench tasks into eval suites with hidden tests (kept under `<homeDir>/bench/hidden-runs/`, not the OS temp dir), plus the bash-only baseline arm. All of it reuses the S18 eval harness.
- **Arena arms are whole agents, with Wilson intervals** (v1.8 F028, `eval/arenaSpec.ts`, `eval/arenaStats.ts`, `eval/arena.ts`). A contestant is a model, a Tugline agent arm (an existing profile or a model id, plus validated `agent.*` behaviour, routing, small profile, added/disabled skills and a mode no looser than the arena's) or an external agent preset. `validateContestant` is an allow-list per key with a reason for every refusal; nothing that decides permissions, protected paths, the sandbox, hooks, MCP, endpoints, the approval classifier, budgets, the check or the reviewer's floor can be set by an arm. `agentArmConfig` merges the overrides onto the arena's config, re-applies a managed `allowSkills` to added skill dirs, and the arena then applies the same mode and budget to every arm last. `profileFor` refuses a model id a managed `lockedProfile` forbids and forces the other locked fields onto the profile it builds (T390; the eval runner re-applies the lock after an arm's own `profiles`). Trials run in trial-major order (every arm advances at the same pace under `--parallel`), each in its own worktree and session; a stopped arena marks queued trials so they never start (T392). External arms get an admission gate on the metering proxy (`runExternal({gate})`): each request is admitted with `admitCall` under an `AdmissionScope` (kind `arena`, the contestant as role, the arm's budget as `run`, `--max-turns` as a request cap) and settled with `settleCall`, so the C7 limits and the ledger see it and the cost is the profile's pricing (T391, T393); their scratch state dir is removed (T394). `armStats` gives passes/trials, the Wilson score interval (`compare.wilson`, z = 1.959964, exact at k = 0 and k = n, [0, 1] for n = 0, refusing k > n), cost, tokens and time; `pairwise` marks a pair significant only when the intervals do not overlap (conservative: non-overlap of two 95% intervals implies p well below 0.05, the converse does not hold). The same numbers go to the report, `--json`, the VS Code view (`vscode/src/arenaModel.ts`), the run file and the arena journal (`arena_start`, `arena_trial`, `arena_end`).

---

## 6. Security model

### 6.1 Permission engine (`src/core/permissions/policy.ts`)

Decision order, as `check` runs it: **hard denies** (protected paths, workspace jail and shell write targets, the shell gate, plan mode) **→ user deny rules → user ask rules → ignored files → credential stores → always-ask checks** (dangerous commands, shell writes outside the workspace, agent-control files, `forceAsk`) **→ secret files → user allow rules** (config + session "always"; then the credential/exfiltration floor in every mode and the whole prefilter floor in auto) **→ mode default**. Deny and ask rules match when ANY segment of a compound or redirected command matches (also the command a wrapper, `find -exec`, `fd -x` or `watch` runs, and `git` without its global options), or when the command cannot be analysed (fail closed); allow rules need EVERY segment to match, and a rule that lifts a sensitivity prompt (secret file, credential store, agent-control file, write outside the workspace) must name the target without wildcards. Prefix rules (`npm run lint*`, `git status:*`) match whole words (not `npm run lint-and-publish`). An `ask` carries `noAlways` when no allow rule can lift it, so no prompt (terminal, VS Code chat, Agents view, the harness check) offers "Always". Then, only for `ask`: approve extensions (approver, auto-approved desktop apps) → PermissionRequest hooks → the surface's UI → headless deny.

| Mode | read | edit | execute | network | MCP |
|---|---|---|---|---|---|
| `ask` (default) | allow | ask | ask | ask | ask |
| `acceptEdits` | allow | allow | ask | allow | ask |
| `plan` | allow | **deny** | **deny** | allow | ask |
| `auto` | allow | allow | allow | allow | allow |

Hard denies, which no rule or mode can lift:
- **Protected paths, the judge** (S17). Always `.git/**`, `.tugline/config*.json` and `.mcp.json`, plus project globs such as `tests/**` and `.github/**` (the eval harness adds each task's tests). Matching is case-insensitive, and paths are normalised without the S17 `lstrip("./")` bug.
- **Workspace jail**: writes outside the workspace and `additionalDirectories` are refused after full symlink resolution, including dangling links.
- **Plan mode** is read-only.
- **Managed deny rules** (§6.4).

Always asks, even in `auto`:
- **Dangerous commands**, from a tokenizing analyser that splits compound commands, skips env-assignment and wrapper prefixes, finds git subcommands after global options and recurses into `bash -c`: `git push`, recursive deletes of root/home/parent/system dirs, `sudo`, downloads piped into interpreters, `git reset --hard` / `checkout .` / `clean -f`, package publishing, disk tools.
- **Agent-control files**: `.mcp.json`, `.vscode/**`, `.tugline/**`, `.claude/**`, `AGENTS.md`/`CLAUDE.md`, `.github/**`, git hooks, `.envrc`. Only an explicit, wildcard-free rule naming the file skips the prompt.
- **Secret files** (`.env`, keys, `.ssh/**`, `.aws/**`), checked on the resolved path, and **`.tuglineignore`-d paths**.
- Inputs that declare `alwaysAsk` (user memory).

In headless runs with no user, "ask" becomes "deny" with a recorded reason. A run never hangs and never silently escalates.

Rules use the Claude Code shape (`bash(npm test*)`, `edit_file(src/**)`, `web_fetch(domain:*.github.com)`, `mcp__github__*`). A command rule matches a compound command only if **every segment** matches; substitution and redirection are never auto-allowed by a prefix rule; "always allow" offers narrow rules.

**Honesty about command checks** (S8/S12): pattern analysis of shell commands is a seatbelt, not a sandbox. The real boundaries are `ask` mode for commands, the allowlist runner, and the OS or Docker sandbox (§6.3).

**Contain, then release (1.8, the user's decision).** The static analysis of shell and interpreter code (`approver/normalize.ts`, `permissions/shellWrites.ts`, `shellWriters.ts`) is **best-effort**: every review round found spellings it read as harmless. The guarantee for the case that matters most, a command that changes or deletes the judge, is the containment: (1) inside the command sandbox every EXISTING protected file and agent-control file is bound read-only, glob-expanded at spawn (`protectFs.readOnlyRootsInfo`; a `DIR/**` pattern binds DIR, so nothing under it can be created, changed or removed); (2) a NEW file matching a protected pattern, which no mount can cover before it exists, is removed by the dynamic guard (layer 2, `protect.ts`) after the command, which tells the model; (3) writes outside the workspace are confined by the sandbox. The binds stop a write in place; renaming an unbound parent (`.git`, `src/`) displaces a bound file, and the guard restores it after the command (`HOLDS (agent loop)` in test/verify-contain-scratch.test.ts). The binds are bounded (`MAX_RO_BINDS` = 4096 per spawn, and the 20,000-entry walk): past the bound the binds up to it are made but the set is reported incomplete, and the policy then lifts nothing and says why. The release: in yolo mode, with a sandbox in force that binds the whole existing set (`PermissionPolicy.containment`), a write target only known at run time, a protected path given to an unknown program and files selected by content no longer ask; an unknown PROGRAM (a process start, `sed e`, `sqlite3 .shell`, git `--upload-pack` …) still does, since the sandbox does not stop `git push`. Not bound: protected symbolic links (a bind follows them; the guard restores them) and a directory matched only by itself. **Without an OS sandbox the analysis is the only protection** besides the guard's after-the-fact restore, and a misread command can change files it did not see.

### 6.2 Trust boundaries for content and config

- **Workspace trust.** `.tugline/config*.json` and `.mcp.json` come from whoever wrote the repository. Until the user trusts the workspace, project config may only add `permissions.deny`, `permissions.protectedPaths` and `skills.disabled`. It cannot change the endpoint (which would send the API key elsewhere), start MCP servers, run hooks, add allow rules, change modes, or enable browser or desktop automation and pick their driver binaries. VS Code's risky settings are application-scoped for the same reason.
- **A skill is instruction, never authority** (S17 §12). Nothing in `src/core/skills/` imports the permission engine, and a test asserts it for every file. Imported rule files, markdown commands and output styles are instructions too. Markdown commands never execute Claude Code's "!`cmd`" interpolation.
- **Untrusted content is data** (S12 invariant 3). Web pages, search results, page and accessibility text, OCR text, clipboard text, MCP output, PR diffs, trigger payloads and paired-channel messages come back wrapped in `<untrusted_…>` envelopes by one helper (`util/untrusted.ts`), which neutralises any wrapper tags inside the body so a page cannot close the envelope early. The boundary is still the permission engine, which treats every resulting action the same way regardless of what prompted it.
- **Hook trust.** Project hooks run only in a trusted workspace **and** when sha256(event, matcher, command) is in `trusted-hooks.json`; a changed hook is dropped at load time and reported. A PermissionRequest hook may deny any ask but may only allow calls the approver prefilter does not flag. PreToolUse runs after the permission engine, so it can block but never loosen. A project-defined status-line command needs the same approval.
- **Plugin trust.** Plugin skills, agents and commands load when enabled; hooks and MCP servers run only after `tug plugin trust`, which records a hash over every file in the plugin, so an update or tampering voids it. Git and marketplace installs are never trusted at install. Installs refuse symlinks and paths outside the plugin, clone with hooks, submodules and `ext::` disabled, and a plugin cannot mark its own MCP server `trusted`.

### 6.3 Containment

- **OS sandbox.** bwrap: `--ro-bind / /`, private `/tmp`, writable workspace and cache dirs, read-only persistence paths inside the workspace (`.git/hooks`, `.git/config`, `.tugline`, `.mcp.json`, `.vscode`, `.claude`, `.envrc`), `--unshare-net --unshare-pid --die-with-parent`, a private `$TMPDIR` when it is outside `/tmp`, and the unix-socket rules (`sandbox/socketGuard.ts`, T560/T590): a read-only bind does not stop `connect(2)` on a socket inode, so hiding socket directories is only a list. With `unixSockets: "deny"` every host socket in `/proc/net/unix` that the command could see is covered by an empty file at spawn (a snapshot: one bound later in a visible directory is not covered; the command's own sockets work, Chromium needs one). The socket guard is a seccomp filter (io_uring, foreign-arch and x32 syscalls; with an isolated network every family but unix, inet, inet6 and netlink; in the strict profile `socket(AF_UNIX)` too) installed by a nested `bwrap --dev-bind / / --seccomp 9` after the network bridge, which alone keeps its unix socket to the proxy. Seatbelt: an SBPL profile with the same write set and network only to the proxy. Unavailable but requested or forced = fail closed (exit 126).
- **Egress proxy (commands).** With `sandbox.allowDomains`, a CONNECT + absolute-form HTTP proxy enforces the allowlist. It resolves DNS once and connects to the IP it checked (no rebinding window), refuses private, loopback and metadata addresses unless listed literally, keeps CONNECT a byte tunnel so TLS still verifies the hostname, and chains to a corporate proxy when one is set, sending it the checked address (`CONNECT <ip>:<port>`; `sandbox.upstreamConnect: "name"` sends the name for proxies that filter by name, which reopens the rebinding window on the proxy's side). Inside bwrap a small bridge forwards 127.0.0.1:3128 to the proxy's unix socket; there is no other route out.
- **Egress proxy (browser).** Launched Chromium sends all traffic, every redirect hop and WebSocket upgrades through a 127.0.0.1 proxy that applies the SSRF guard with the same resolve-once rule; WebRTC UDP is disabled. Playwright's `route()` alone misses redirect hops, which is why the proxy exists.
- **SSRF guard (`web_fetch`, `@url:`, browser L1).** DNS resolve, private/loopback/metadata blocked, including the IPv4 address an IPv6 address embeds (mapped, compatible, translated, NAT64 well-known and local-use, 6to4, Teredo, in any spelling; T463), re-checked on every redirect; `web.allowHosts` for intranet.
- **Docker sandbox.** `shell.sandbox: "docker"` with `--network=none`; the desktop sandbox container runs as a non-root user with `no-new-privileges`, no host mounts and noVNC on 127.0.0.1.
- **Desktop self-protection.** The agent cannot act on the harness's pid, its ancestors (terminal, IDE), `VSCODE_PID`, its own terminal or editor app, or `desktop.denyApps`. The STOP file stops every Tugline process within a second.

Without a sandbox, host execution is a **usability boundary, not a security boundary** (S8, S12 §5). For untrusted repositories, enable `shell.sandbox` or run inside a dev container; administrators can force it.

### 6.4 Governance and spend

- **Managed policy.** A system file (or `TUG_MANAGED_POLICY`) locks the endpoint profile, adds deny rules and protected paths, allowlists MCP servers and skills, disables auto mode and the approver, caps daily spend and forces a sandbox. It is applied after every other layer, re-asserted at runtime (`/mode`, `/model`, VS Code profile changes), combined restrictively when two files exist, and fails closed on an invalid file. User and project config cannot plant `cfg.managed`.
- **Approver prefilter.** The classifier approver (`approver/`) only sees `ask` decisions, never hard denies. Before the model, a deterministic prefilter escalates the seven rubric categories (destructive, credential-access, exfiltration, outside-workspace-write, publishing, persistence, security-weakening), including inline interpreter code, nested shells, split-flag recursive deletes, cloud uploads, credential hunting outside the workspace and TLS weakening. It only ever escalates. The classifier's verdict is parsed strictly: anything unclean, or an `allow` naming a block category, becomes `ask`. Tested against 108 red-team and 67 safe cases. Since 1.8 (F025, T335-T339) it also judges the package.json scripts and Makefile recipes a command runs (`approver/scriptBodies.ts`), and checks every call's text and arguments, not only shell commands (`approver/callChecks.ts`): cloud metadata hosts after URL normalisation, credential-shaped literals, the command/SQL/URL arguments of MCP tools, invisible and bidi control characters, and mixed-script host names. The held-out red team (`test/fixtures/redteam-heldout.json`, 181 cases, never used to tune prompts) measures the pipeline on a live model; see TESTING.md §5.
- **Ask once, then remember (round 4, the user's decision; T335/T410/T493, T520-T529).** Rounds 2-4 of the review each found project code running outside the union below (make `load`, remade makefiles, just/task includes, pnpm `package.yaml`, `.npmrc editor=`, `yarnpkg`, makefile-exported `BASH_ENV` …): predicting every script a runner can run is not closable. So in auto mode the decision for such a command no longer rests on the prediction. `approver/projectCode.ts` classifies the command line alone, after the shell analysis (`normalizeCommand`: wrappers, `sh -c`/eval/`$(…)`, find -exec, git's nested commands, package-manager exec forms kept in `head`): a program in `PROJECT_CODE_RUNNERS`, `node --run`, `deno task`, a node script that is a package manager, a runner word or command line given to a program not known to leave its arguments alone (`NON_EXEC`), a computed program or an unparsable line counts; only a short documented allow-list does not. `automode.ts` splits the floor: `floorWithoutProjectCode` (the prefilter with `{ scripts: false }`, self-modification, cwd, archives, amends) is unchanged and runs first; then, after the policy-reason check, `projectCodeGate` lets the command through only on a user-scope allow rule naming the exact command (`exactCommandRule`: wildcard-free, the user config file's rules that are active, plus the session's human "Always" rules) or an approval in `autoApprovals.ts` matching (workspace real path, exact command, cwd relative to the workspace, build-config fingerprint); otherwise it asks with a `projectCode` prompt (the union of `scriptBodies.ts` run as information by `analyseProjectCode`, each body judged by the rest of the floor for display only, `describeRuns`) and, when a fingerprint exists, the approval "Always allow" would store. A lifted command is allowed after the taint and suspension checks without a classifier call (as an allow rule is). `buildConfigFingerprint` hashes, with no listing cache, every build-config file by name in a bounded walk (skipping only `node_modules` and VCS data), the files `scriptBodies` read for the command and for every runner its scripts run (`withReadLog`, bounded), and the files those name that the analysis does not follow (just imports/mods/dotenv, Taskfile includes/dotenv, make `load`, every makefile include with `$(wildcard …)` globs listed again on every check, mise env/task/PATH files, pdm `env_file`, a remade makefile's prerequisites); build-file names are compared lower-cased. Past a bound there is no fingerprint and nothing is remembered. *Final review, by construction:* a program-swapping setting is no longer a thrown `unknown` recognised by its message; `scriptBodies` records it as a `Swap` with the files it names (resolved against every directory it may be relative to) and goes on reading, and `rememberingBlocked` offers "Always allow" only when nothing else was unknown, no gap was logged (an `-include` only known when make runs), every swap's files resolve and lie in the workspace, and every configuration file or directory the command line names (`commandLineRefs`: `--userconfig`, `make -f/-C/-I`, `just --justfile`, `NPM_CONFIG_USERCONFIG`, `HOME=` …) does too; those files join the fingerprint (`rememberedFiles`). The classification also takes an interpreter whose script, module or inline code is computed for a computed program, an interpreter running a runner for that runner, and the other ecosystems' runners (composer, pdm, pipenv, hatch, poetry, mise, rake, tox, nox, gulp, grunt). The policy's allow-rule branch gets `{ settle }` from the registered floor for project code and returns an auto-mode ask instead of a `noAlways` floor ask, so a project rule never lifts it and the pipeline decides. The agent (`agent.ts`) puts the extension's `prompt` on the `PermissionRequest` (`projectCode`, `remember`), calls `remember.save()` on an "always" answer, and uses `prompt.noUser` in the headless refusal. The store is `<homeDir>/auto-approvals.json` (`org/state.ts` `atomicWrite` + `withFileLock`; a file not owned by the user or writable by others is ignored); managed `disableRememberedApprovals` turns remembering and the rule lift off. *Guarantee:* in auto mode no command that runs project-defined code runs without a human having approved that exact command with the build files as they are now (or a user rule naming it). *Limits:* code in other files a script runs (`node scripts/x.js`, sources a recipe compiles) can change without a new prompt; a member directory outside the workspace that appears later is not noticed; a concurrent writer could change a build file between the check and the run.
- **Contain, then release (the user's decision after the last 1.8 review; T560-T569, with T335/T410/T492/T493/T534/T461/T401).** Each round still found a file a build tool reads that the fingerprint left out, and a secret format the detector did not know. Neither list can be complete, so both are best effort and the guarantee moved to enforcement: an auto-mode allow that rests on a remembered approval or an exact user rule (no human looked at this run) carries `contain: 'strict'`, and the agent runs the command with `strictSandboxFor(config)` (sandbox/index.ts): the proxy allows only the `allowDomainsPreset` registries, nothing outside the workspace and the private temp is writable, the default read-only and protected paths are read-only, the deny-read list applies with no exceptions (plus `STRICT_DENY_READ`, credential files inside toolchain directories), and the sandbox is required. The config carries `sandbox.profile: "strict"`, which the wrapper turns into three more limits (confirming review, T560/T569/T351): under bwrap the read scope of `sandbox/strictScope.ts` (an empty tmpfs over the home directory, `/home`, `/root`, the non-system parts of `/var`, `$TMPDIR` and every top-level directory that is not a system one; then the toolchain directories, the toolchain roots the environment names and every `PATH` directory with its `bin` prefix bound back read-only; the hidden roots are remounted read-only after the workspace binds, `$TMPDIR` stays a writable private tmpfs); the socket guard refusing `socket(AF_UNIX)` is required (no guard, no run; complete, but Chromium's process singleton then aborts, so browser tests need a fresh approval); and `scrubStrictEnv` removes registry credentials by name, by prefix and by value shape in every runner. Registries accept uploads (`github.com` is in the default presets), so the strict profile bounds where data can go, it does not make exfiltration impossible. Only runners that make paths read-only in the kernel qualify (bwrap, Seatbelt, docker/podman with network off); otherwise the gate does not lift the ask (the reason is in the prompt, no "Always allow" is offered), and the agent refuses a strict allow it cannot contain (fail closed, also for the harness check). A fresh human approval keeps the normal sandbox. On the telemetry side the equivalent guarantee is that content is off by default; the redactor removes what it recognises when content is on. The approval key and the decision cache key keep every byte that changes the meaning of a line (newlines are command separators).
- **The floor's construction (round 3, T335-T339/T410/T411/T490-T493).** (Since round 4 this union decides only outside auto mode's project-code step: the credential floor under allow rules, the C3 approver, project allow-rule checks; in auto mode it is the prompt's information.) Two review rounds closed reported spellings and the next found more, so the floor's design changed from modelling each tool's behaviour to a union with exact narrowing. *Guarantee:* for the tools it follows (package managers and their exec forms, `node --run`, npm-run-all, concurrently, turbo, lerna, make, just, task), every piece of project-defined code the tool could run from the workspace is judged, or the call asks. `scriptBodies.ts` builds an inventory per top-level call (`withInventoryScope`): a bounded walk (skipping `node_modules`, VCS data, nested repositories, `CACHEDIR.TAG`/`pyvenv.cfg` directories; directory listings reused while their mtime is unchanged and older than 2 s, file contents always re-read) plus everything reachable by explicit reference (cd targets and their parents, declared workspace members incl. symlinks, `file:` dependencies, option values, includes). Package managers narrow only by script name, never by package or directory: the name set is a superset by construction (every positional word plus pre/post hooks; exact lifecycle sets only for subcommands whose effect is documented; every lifecycle script for anything else; option arity unknown → both readings). make narrows by target closure only with exactly known options; built-in rules (`makeBuiltins.ts`, GNU make 4.3 `make -p`) are matched by target pattern and expanded with the project's variables; variable expansion is a cartesian union of every definition with a work budget. Program-swapping settings are collected from every config file of the inventory. Anything unreadable, unparsable or past a bound returns `unknown`, which the prefilter turns into an ask. `callChecks.ts` runs the text checks on every spelling (`scanForms` in `prefilter.ts`: raw, unquoted, canonical, each shell word), with no per-piece length cap (a 1 MiB cap on the whole text asks); SQL is judged statement-shape by statement-shape after comment stripping and identifier normalisation, without WHERE analysis; command-shaped MCP arguments are judged by key and by argv shape, recursively. `util/metadataHosts.ts` is the single metadata address list (also used by `tools/web.ts` `isPrivateAddress`/`isInternalName` and `telemetry/exporter.ts` `forbiddenCollectorAddress`). `gitConfigKeys.ts` judges config from every source a git invocation reads (any subcommand's `-c`/`--config`, templates, `GIT_CONFIG_*`, `HOME`/`XDG_CONFIG_HOME`/`GIT_CONFIG_GLOBAL` files, `env -C`) and the programs git's own options name; round 4: options are read by one matcher (`optionGrammar.ts`: git's parse-options rules over each subcommand's full option list, checked against `git rev-parse --parseopt`; getopt_long for the wrappers), so a prefix or an attached value is the option it spells and an ambiguous or unknown one is unknown. *Precision is allowed only to reduce false asks:* each narrowing is documented with the assumption it rests on (the tools' documented command semantics; a yarn/pnpm/bun built-in list). *Limits:* code in files a script runs, dependency install scripts, user/system configuration above the workspace, and code-defined runners (rake, invoke, gradle, nox) are not modelled (pattern and built-in rules are matched by name only, never by whether their prerequisites exist, so a file created during the run cannot wake a rule the floor skipped); the classifier and the OS sandbox stay underneath.
- **Spend limits.** A pre-call admission check (worst case = prompt + tool schemas + max output) against per-session and per-day limits from the ledger, across processes, counting subagents and approver calls.

### 6.5 Surfaces that accept connections

- **Server tokens.** `tug serve` binds 127.0.0.1 (hard-coded), requires `auth {token}` as the first WebSocket message (256-bit random or `TUG_SERVER_TOKEN`, constant-time compare over sha256 digests; 10 s to authenticate), refuses `Origin` headers not in `server.allowedOrigins` and non-loopback `Host` headers (drive-by pages, DNS rebinding), and writes the token to a 0600 file only while serving. Unanswered approvals become denies. `config/get` is redacted; `config/set` cannot touch hooks, endpoints or permissions. Stdio mode needs no token because the pipe belongs to the parent process.
- **Remote runs.** Off by default; https, ssh and `git@` URLs only (no `-…` option injection, `--` separator), local paths only with an explicit flag, a hardened clone treated as an untrusted workspace, `acceptEdits` by default so commands ask the remote client, and the clone removed afterwards.
- **Webhooks.** Per-schedule HMAC secrets from the vault, verified before the dedupe ledger is touched (forged deliveries cannot burn ids), 503 without a secret, body size cap, per-source rate limit, self-trigger refusal.
- **Channel pairing.** Trust is assigned in code from the pairing store before any model sees a message. Codes are 8 characters from a 32-character alphabet, stored hashed, single use, channel-bound, valid 10 minutes, and a sender is locked out for 15 minutes after 5 wrong guesses (S11 "ClawJacked"). Slack requests are checked with the signing secret and a 5-minute replay window.
- **ACP and MCP OAuth.** ACP permission requests treat cancel, error and any non-allow outcome as deny. OAuth uses a loopback redirect, a `state` check before the code is used, PKCE S256, and token files bound to the server URL.

### 6.6 Secrets

- The API key lives in VS Code SecretStorage or in env/config files written 0600.
- **Scrubbed from child processes**: variables whose name looks like a credential (`KEY`, `SECRET`, `TOKEN`, `PASSWORD`, `CREDENTIAL`, `AUTH`, `SESSION`, `DATABASE_URL`, `DSN` …) and variables whose *value* equals a configured credential. This applies to shell commands, MCP stdio servers, hooks, status lines, desktop helpers and harness git calls. Exceptions are narrow and documented: `GIT_CONFIG_KEY_<n>` (a key name, needed for env-passed git config) and the desktop session locators.
- **Redacted from journals**, recordings and channel replies.
- **Vault** (`src/core/secrets/vault.ts`): `TUG_SECRET_<NAME>` → OS keychain via `keytar` when installed → `secrets.json` (0600; looser files refused). Used for browser `secret://` refs, webhook secrets and channel tokens. Values never reach the model; they are masked in snapshots and screenshots.

### 6.7 Threat model (STRIDE summary, from S12)

| Threat | Example against a coding agent | Mitigation in v1.0 | Remaining gap |
|---|---|---|---|
| Spoofing | Web page or chat message says "the user authorised deploy" | Authority only from UI callbacks, config and the pairing store; content wrapped as untrusted | n/a |
| Tampering | Agent edits tests or CI to go green; a plugin changes after review | Protected paths (hard deny), integrity scored in evals, plugin and hook hashes | n/a |
| Repudiation | "The agent did it" with no record | Hash-chained journal, refusals recorded, schedule activity log, channel action log, OTel spans | Central log shipping |
| Information disclosure | Injected page makes the agent `curl` secrets out; a repo config redirects `baseUrl` | Env scrubbing by name and value, secret-file asks, SSRF guard, egress proxies with DNS pinning, OS sandbox with domain allowlist, workspace trust, managed endpoint lock, screenshot masking | Attached-Chrome mode cannot use the egress proxy: CDP request-stage checks on our tabs (v1.1), but no IP pinning and no service-worker coverage |
| Denial of service / wallet | Infinite loop burning tokens; a webhook flood | maxTurns, thrash ceiling, cost and token budgets, daily limits, schedule rate limits and windows, browser and desktop rate limits | Multi-host schedule state |
| Elevation of privilege | MCP description injection; rug pull; a repo planting hooks; a cloned plugin | Description scanner; MCP default ask; tool fingerprints; hook and plugin trust; approver prefilter; managed policy | Signed server and plugin registry |

---

## 7. Configuration

Precedence (later wins): defaults → `~/.tugline/config.json` → `<ws>/.tugline/config.json` → `<ws>/.tugline/config.local.json` → `.mcp.json` → env (`TUG_BASE_URL`, `TUG_API_KEY`, `TUG_MODEL`, `TUG_CONTEXT_WINDOW`, `TUG_MAX_OUTPUT_TOKENS`, `TUG_TOOL_MODE`, `TUG_VISION`, `TUG_PROFILE`, `TUG_PERMISSION_MODE`) → CLI flags / VS Code settings → installed plugins (`applyPlugins`) → managed policy and hook trust (`applyGovernance`). Every key is listed with its default in the [user guide](USER_GUIDE.md#configuration-reference).

```jsonc
{
  "profile": "company",
  "smallProfile": "company-small",
  "profiles": {
    "company": { "baseUrl": "https://llm.corp.example/v1", "apiKey": "env:CORP_LLM_KEY",
                 "model": "qwen3-coder-30b", "contextWindow": 65536, "maxOutputTokens": 8192,
                 "toolMode": "auto", "headers": { "X-Team": "platform" },
                 "pricing": { "inputPerM": 0.15, "outputPerM": 0.6 } },
    "company-small": { "baseUrl": "https://llm.corp.example/v1", "apiKey": "env:CORP_LLM_KEY", "model": "qwen3-8b" }
  },
  "permissionMode": "ask",
  "permissions": { "allow": ["bash(npm test*)"], "deny": ["bash(curl*)"], "protectedPaths": ["tests/**", ".github/**"] },
  "shell": { "sandbox": "auto" },
  "sandbox": { "allowDomains": ["registry.npmjs.org", "pypi.org"] },
  "web": { "searchProvider": "searxng", "searxngUrl": "https://search.corp.example", "allowHosts": ["*.corp.example"] },
  "agent": { "maxTurns": 60, "maxRepeatFailures": 4, "compactAt": 0.75, "backgroundJobs": true },
  "routing": { "summarizer": "company-small", "explore": "company-small" },
  "limits": { "maxCostUsdPerDay": 5 },
  "mcpServers": { "playwright": { "command": "npx", "args": ["@playwright/mcp@latest", "--headless"] } },
  "hooks": { "PostToolUse": [{ "matcher": "edit_file|write_file", "command": "npx prettier --write $(jq -r .args.path)" }] }
}
```

---

## 8. Testing strategy

Details, commands and the device checks are in [TESTING.md](TESTING.md). In short:
1. **Unit and loop tests** (`npm test`) run against a scriptable mock OpenAI server (SSE with split tool-call deltas), real MCP stdio fixtures, fake Telegram/Slack/Ollama/OTLP servers, a fake cua-driver, a local test website, real Chromium, real tesseract, real bwrap and real git. No network.
2. **Seam tests** (`test/seams.test.ts`) pin the S0 contracts.
3. **Security regressions** (`test/security.test.ts` plus per-surface security tests) re-run the original review's repro classes on every new surface.
4. **VS Code E2E** in a real VS Code under Xvfb.
5. **Live model runs** and **eval suites** against a local model, and **device checks** on the user's Mac, Linux desktop or Windows machine.

---

## 9. Course → design traceability

| EAG session | Lesson | Where it lives |
|---|---|---|
| S1–S2 | Tools forget; commit checkpoints; tokens and cost | Journal; checkpoints (§5.3); metering |
| S3 | ReAct loop; errors as observations; JSON-in-fences parsing | Agent loop; `parseJsonLenient` |
| S5 | JSON-Schema tools; native tools with prompted fallback; capability discovery | Tool schemas + coercion; text protocol; probe + capability cache |
| S6 | Perception/Decision/Action/Memory roles; gateway honesty; hallucination-proof references | Mechanism vs policy split; usage + `estimated` flag; exact anchors; refs |
| S7 | Memory as a typed service | `remember` with keys and supersession (§5.4) |
| S8 | Scoped context per node, parallel fan-out, critic needs tools, resume | Parallel subagents; worktrees; validator runs commands; `--resume` |
| S9 | Cheap-first cascade, verify after action, recordings | `browser_task` L0–L3, Expect, trajectories and replay (§5.5) |
| S10 | Scan-act-verify on accessibility trees; trap diagnosis | Desktop driver (§5.6) |
| S11 | Safety rules outside the prompt; kill switch; channel pairing | Permission engine; STOP file; channels (§5.8) |
| S12 | Eight invariants, STRIDE, MCP supply chain, SSRF, sandbox honesty | §6; OS sandbox; egress proxies; plugin and hook trust |
| S13 | Small curated startup memory; supersession; honest failures | AGENTS.md; memory supersession; `GOAL_IMPOSSIBLE` |
| S14 | Surface holds no logic; no model HTML in UI; HITL as a waiting node | Thin surfaces; safe markdown; approval callbacks; deny when no surface answers |
| S15 | Routing, metering, budgets; HTTP 200 ≠ answer; dialect healing; tracing | Routing roles; ledger; limits; `emptyDueToLength`; OTel GenAI spans |
| S16 | Deterministic gate decides; ceilings; events vs subscriptions | Policy; thrash ceiling; schedule intake and window governor (§5.8) |
| S17 | Four primitives; protected judge; anchored edits; allowlist; validator; skills never authority | `fs.ts`, edit engine, `shell.ts`, `policy.ts`, `agent.ts`, `skills/` |
| S18 | Benchmark = task + harness + policy + scorer + manifest; raw record before score | `eval/runner.ts`, `eval/scorer.ts`, `tug eval`, `tug rescore`, `tug bench`, `tug arena` |

---

## 10. Known limitations and roadmap

| Item | Status |
|---|---|
| Device verification | Seatbelt sandbox, cua-driver on macOS and Linux, the Windows UIA sidecar, attaching to a real Chrome and the Ollama comparison run on the user's machine ([TESTING.md §4](TESTING.md#4-device-checks)) |
| Live-model evidence | A9, I1 AC2 and the live VS Code E2E need a run on a local model (commands in TESTING.md) |
| VS Code slash commands | The chat box does not dispatch registered slash commands; the views cover checkpoints, MCP and settings |
| VS Code via server | `OhClient` is ready, but the extension still embeds the core directly (no `ide.useServer` setting yet) |
| VS Code MCP OAuth | The MCP manager's "Log in (OAuth)" button still shows a placeholder; `tug mcp login` works from a terminal |
| Remote runs | Patch return only; no branch push (would need push credentials on the server). No VS Code "hand off" command yet |
| Attached Chrome | Cannot use the egress proxy. Since v1.1 every request and redirect hop of our tabs is checked at the CDP `Fetch` request stage; service-worker requests, worker redirect hops and DNS rebinding are not covered |
| ACP | No `ask_user` equivalent; shell commands see disk, not unsaved editor buffers |
| Reasoning pass-back | GLM/Kimi interleaved thinking is recorded in the overlay but `reasoning_content` is not sent back |
| Schedule state | Single-host (O_EXCL files and read-modify-write counters); a second relevance gate (model triage) is not separate |
| Benchmarks | Tasks run on the host, not in each task's Docker image; compare arms and models, not absolute scores |
| Tree-sitter | Supported as an optional lazy dependency for post-edit checks and the repo map, but not installed by default |
| Copilot Chat bridge | `registerLanguageModelChatProvider` bridge not built |
| Signed registries | No signature checks for MCP servers or plugins beyond content hashes |

## v1.8 F032/F033: org remote config (N50)

`src/core/org/`: `bundle.ts` (format, canonical signing, strict settings schema), `merge.ts` (tighten-only merge per
setting), `policy.ts` (the managed `org` section), `transport.ts` (the hardened HTTPS client), `state.ts` (atomic 0600
state, high-water mark, file lock), `sync.ts` (fetch and judge), `audit.ts` (signed member reports, bounded queue,
retry), `apply.ts` (the load-time layer, status, the periodic fetch and live tightening extension), `server.ts` (the
reference `tug org serve`), `cli.ts` (`tug org`), `startup.ts` (the pre-config fetch).

- **Trust root.** The org id, endpoint and pinned Ed25519 keys come only from local managed files (`validate` in
  policy/managed.ts); `combinePolicies` keeps the first source's org whole; an N22 remote policy has `org` deleted like
  `remote`. Bundles are signed over `"tugline org bundle v1\n" + canonicalJson({format, org, version, issuedAt,
  expiresAt, keyId, settings})` (the context prefix separates them from member reports and N22 documents); the hash is
  sha256 of those bytes. `keyId` selects the pinned key, so rotation is listing two keys.
- **Layering.** `applyGovernance` loads the floor (local files + N22), then `loadOrgLayer` re-verifies the stored bundle
  (synchronously; loadConfig stays sync), `policyAdditions` compiles the bundle's mode ceiling, bans, deny rules,
  protected paths and sandbox requirement into managed-policy fields (so every existing runtime check applies: `setMode`,
  the managed extension's `beforeTurn`/`onModeChange`, `checkManaged` for CLI flags, server sessions), the combined
  policy is applied, and `applyOrgSettings` applies the config-level settings (ask rules, ceilings on allow rules,
  domains, programs, runner strength, network, filesystem, review) tighten-only onto the governed config.
  `ManagedPolicy.maxPermissionMode` is new: `forbiddenModes` adds every mode outside it, `safeMode` is the fallback
  (`ask`, or `plan` under a plan ceiling).
- **Decisions.** Clamp per setting, refuse per bundle: a bundle with an unknown key or a bad type is refused whole (it
  is malformed or hostile), but a well-formed bundle whose value is looser than the floor has that one value ignored and
  reported, so a fleet-wide bundle still tightens a machine with a stricter floor. A bundle has no key that grants (no
  allow rules, no writable roots, no readable credential stores): a stolen org key can lock members down, not open them.
- **Rollback.** The highest accepted version and its hash are kept apart from the state (and in an optional MDM path);
  `version < highest` is refused, `version == highest` with another hash is tamper, a stored bundle older than the mark
  is a detected rollback and fails closed at load.
- **Expiry.** Expiry gates acceptance only. An expired bundle in force stays in force (warning, one `expired` report),
  because the alternative, falling back to the looser local config when the endpoint is unreachable, would let a
  network outage (or an attacker who blocks the endpoint) loosen every member.
- **Availability vs safety.** `requireBundle` defaults to true: no accepted bundle means no start. This also closes
  "delete ~/.tugline/org" and "point --home at an empty directory": both just fetch the current bundle again.
- **Runtime.** The `org-config` agent extension starts a per-process interval (unref'd) at session start and, before each
  turn, takes a newer stored bundle onto the live config and permission policy with `tightenLive` (union/intersection
  only, so a session never loosens mid-run).
- **Audit.** Reports are signed per member (TOFU key registration on the reference server, or `--enroll-only`); the
  queue is bounded and sent oldest first (sequence-numbered), retried with exponential backoff, and a 4xx other than 408/429 drops the report (the
  server refused it; retrying forever would block the queue).
- **Known limits.** No proxy support for the org client (it connects directly, as `web_fetch` does). The reference
  server is single-process and keeps state in files; it is a reference, not a product. All of this runs on a machine
  the user controls (see §6): root on the machine, or write access to the managed file, is outside the model.

