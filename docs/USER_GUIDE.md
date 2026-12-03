# Tugline user guide

This guide is task-oriented. Each section says how to do something, which command or setting does it, and what the default is. The [configuration reference](#configuration-reference) at the end lists every key.

Contents
1. [Install and connect a model](#1-install-and-connect-a-model)
2. [Use the CLI](#2-use-the-cli)
3. [`tug` subcommands](#3-tug-subcommands)
4. [Slash commands](#4-slash-commands)
5. [Permissions, trust and safety](#5-permissions-trust-and-safety)
6. [Editing](#6-editing)
7. [Agent features](#7-agent-features)
8. [VS Code](#8-vs-code)
9. [Browser automation](#9-browser-automation)
10. [Desktop automation](#10-desktop-automation)
11. [Editors, server, SDK, MCP and plugins](#11-editors-server-sdk-mcp-and-plugins)
12. [Schedules, webhooks, channels, review and telemetry](#12-schedules-webhooks-channels-review-and-telemetry)
13. [Evaluation](#13-evaluation)
14. [Documentation: wiki, docs checks, Q&A, changelog](#14-documentation-wiki-docs-checks-qa-changelog)
15. [What is off by default, and why](#what-is-off-by-default-and-why)
16. [Configuration reference](#configuration-reference)
17. [Files and environment variables](#files-and-environment-variables)

---

## 1. Install and connect a model

```bash
npm install && npm run build && npm link   # Node >= 20. Installs `tug` and `tugline`.
tug setup                                   # base URL, API key, model; probes tool calling
tug doctor                                  # endpoint, tool mode, ripgrep, Playwright, search, MCP, skills
tug models                                  # models the endpoint serves
```

**Before the first run: check whether your commands are sandboxed.** The default is `shell.sandbox: "auto"`, which picks an OS sandbox when one works on your machine: bubblewrap on Linux, Docker if you choose it. On macOS it stays off (`none`) until the Seatbelt device check (`bash scripts/device-checks/sandbox-macos.sh`) has passed on that Mac. The check records `~/.tugline/device-checks/sandbox-macos.pass`; `sandbox.macosSeatbelt: true` opts in without it. With no sandbox, every shell command the agent runs (after your approval, after the classifier's in `auto` mode, or without either in `yolo` mode) runs as you, with your files and your network. The permission engine and protected paths decide *whether* a command runs; only the sandbox confines what it does. `tug doctor`, the CLI banner and the run-start notice show which sandbox is active. For unattended or company runs set `"shell": { "requireSandbox": true }`: commands then fail closed when no sandbox is available ([§5](#os-sandbox)). This is already the default for scheduled, daemon and remote runs.

`tug setup` writes a profile to `~/.tugline/config.json` (mode 0600). `tug setup` and `tug doctor` cache the probe result in `~/.tugline/capabilities.json`, so later runs start in the right tool mode.

**Profiles.** A profile is one model endpoint. You can keep several and switch with `--profile <name>`, `TUG_PROFILE`, or `/model <name>`.

```jsonc
{
  "profile": "company",
  "smallProfile": "company-small",           // cheaper model for summaries, the classifier, commit messages, docs, web extraction, explore subagents
  "profiles": {
    "company": {
      "baseUrl": "https://llm.corp.example/v1",
      "apiKey": "env:CORP_LLM_KEY",          // "env:NAME" reads the key from that variable
      "model": "qwen3-coder-30b",
      "contextWindow": 65536,
      "maxOutputTokens": 8192,
      "toolMode": "auto",                    // auto | native | text
      "headers": { "X-Team": "platform" },
      "pricing": { "inputPerM": 0.15, "outputPerM": 0.6 }
    },
    "company-small": { "baseUrl": "https://llm.corp.example/v1", "apiKey": "env:CORP_LLM_KEY", "model": "qwen3-8b" }
  }
}
```

**Ollama.** Ollama runs a model with the context set in the app (**Settings → Context length**; 4K by default on machines with less than 24 GB of VRAM), `OLLAMA_CONTEXT_LENGTH`, or a Modelfile `num_ctx`. When a prompt is longer, Ollama silently drops its start, the system prompt and tool schemas first. Tugline detects this itself:

- For an Ollama endpoint it asks `POST /api/show` (the model's maximum context, any `num_ctx`, and its capabilities) and, after the first request, `GET /api/ps` (the context the loaded model really has, which reflects the app setting).
- The budget becomes **min(`contextWindow`, Ollama's context)**, with one notice such as *"Ollama is running qwen3:8b with a 16384-token context; using that (raise it in Ollama → Settings → Context length)"*. A `contextWindow` smaller than Ollama's is kept.
- `toolMode: "auto"` becomes `native` when the model has the `tools` capability and `text` when it doesn't; `vision` is switched on for models with `vision`. An explicit `toolMode` (`native`/`text`) is never changed.
- Results are cached per base URL and model in `~/.tugline/capabilities.json`. `/api/ps` is re-read once per session, because you can change the app setting at any time.
- An endpoint counts as Ollama when it is on port 11434, when its replies carry Ollama's `fp_ollama` fingerprint, or when the cache says so. Other servers never get an `/api/*` request. For Ollama behind a proxy on another port, set `"ollama": { "detect": "always" }`; `"detect": "off"` disables all of this.

Use at least 16K, and 32K or more if you have the memory: the app setting, `launchctl setenv OLLAMA_CONTEXT_LENGTH 32768` on macOS (then restart the app), or a Modelfile with `PARAMETER num_ctx 32768`. Check with `ollama ps`. `scripts/test-ollama.sh` handles this for you (see [§13](#13-evaluation)).

**Ollama in VS Code: mouse-only setup.** If the endpoint does not answer, or the configured model is not installed (the default `qwen3-coder:30b` often isn't), the chat panel shows a setup card, on first start and on **Test connection**:
- *Can't reach …*: a button for each local server that answers (Ollama `:11434`, LM Studio `:1234`, llama.cpp `:8080`). A click sets `tugline.baseUrl` and lists that server's models.
- *Model … isn't installed*: a button per installed chat model, tool-capable coder models first (from Ollama's capabilities; by name for other servers), with tools/vision/thinking badges. Embedding-only models such as `nomic-embed-text` and `bge-m3` are left out. A click sets `tugline.model` (user settings) and re-tests the connection, which also reports the context Ollama gives the model.
- **Retry**, **Other endpoint…** (the keyboard wizard, for company or custom URLs) and **Dismiss**.

VS Code settings only override `~/.tugline/config.json` and project config for keys you actually set; unset settings no longer apply their defaults over your config files.

**llama.cpp.** Start `llama-server` with `--jinja` so native tool calls work, and pass `-c` and `--port`.

**Models without tool calling** work: `toolMode: "auto"` switches to the text protocol when the server rejects tools. Force it with `--text-tools` or `toolMode: "text"`.

---

## 2. Use the CLI

```bash
tug                                 # interactive session in the current directory
tug -p "fix the failing test"       # headless: progress on stderr, answer on stdout
echo "$LOG" | tug -p "explain this" # piped stdin is appended to the prompt
tug --auto -p "…"                   # auto mode: a safety classifier approves routine commands
tug -y -p "…"                       # yolo mode: no prompts, no classifier (was "auto" before v1.2)
tug --continue                      # resume the latest session; --resume <id> picks one
```

Headless runs exit 0 when the run ends normally (`end_turn`) and 1 otherwise. In headless runs there is no one to answer, so every "ask" becomes a recorded denial.

**Flags** (`tug --help`):

| Flag | Meaning |
|---|---|
| `-p, --print "<prompt>"` | run once headless and print the result |
| `--base-url <url>` / `--api-key <key>` / `--model <name>` | override the active profile |
| `--profile <name>` | use a profile from config |
| `--ctx <tokens>` | context window of the model (default 32768) |
| `--max-output <tokens>` | max tokens per reply (not listed in `--help`) |
| `--mode <ask\|acceptEdits\|plan\|auto\|yolo>` | permission mode (default `ask`) |
| `--auto` | same as `--mode auto` (safety classifier) |
| `--yolo`, `-y, --yes`, `--mode yolo` | no prompts, no classifier: warned, journaled, refused (exit 2) under a managed `disableAutoMode` or `disableYoloMode` (for `tug board` / `tug arena`, `--yes` only confirms their merge step) |
| `--cwd <dir>` | workspace directory |
| `--text-tools` / `--native-tools` | force the text protocol / native tool calls |
| `--compact-prompt` | shorter system prompt for small models |
| `--allowlist` | run commands without a shell, allowlisted programs only |
| `--validate` | run an independent validator subagent before finishing |
| `--max-turns <n>` | maximum agent turns per prompt |
| `--resume <id>` / `--continue` | resume a saved session / the latest one |
| `--json` | print events as JSON lines (headless) |
| `--verbose` | show tool progress in `tug eval` (not listed in `--help`) |
| `--no-mcp` | do not start MCP servers |
| `--trust` | trust this workspace's project config (see [§5](#workspace-trust)) |
| `--acp` | speak the Agent Client Protocol on stdio (same as `tug acp`) |
| `-h, --help` / `-v, --version` | help / version |

**Mentions.** In the CLI and in `-p`, `@path` attaches a file, `@file:10-40` a line range, and `@dir/` a folder listing; `@codebase` anywhere in the message (when code search is enabled) appends the best matching code for the rest of the message as a `<codebase>` block. Mentions are read through the permission engine: secret files and paths outside the workspace are not attached, and you get a note.

**Cancelling.** Ctrl+C during a run cancels it. Ctrl+C twice within 2 seconds also pulls the automation kill switch (browser and desktop tools stop until `/desktop resume`). Ctrl+C twice when idle quits.

**Status line.** If `statusLine.command` is set, its output is shown above each prompt (see [§11](#output-styles-and-status-line)).

---

### Headless output, sessions and the REPL (v1.2)
- `--output-format json` prints one result document (`type: "result"`, `session_id`, `ok`, `stop_reason`, `result`, `completion`, `stats`, `files_changed`, `permission_denials`); `stream-json` (or `--json`) prints JSON lines: an `init` line, every agent event, then the result. Schema: `docs/schemas/headless-output.schema.json` (version 1).
- `--input-format stream-json` reads `{"type":"user","text":"…"}` lines from stdin, one turn each, in one session. `--input-file task.md` reads the prompt from a file; piped stdin is attached to `-p` as `<stdin>`.
- `--session-id <id>`, `--continue`, `--resume <id>`, `--fork-session` (resume into a new id). `tug sessions list|show <id>|export <id> --format md|html|json [--out f]|rename <id> <title>|delete <id>`.
- Limits for unattended runs: `--max-wall-time <s>` (`-t`), `--max-tool-calls <n>` (calls that were denied before they ran do not count; a command that ran counts, even if the protected-path guard undid its changes). Narrowing: `--allowed-tools a,b`, `--exclude-tools a,b`, `--allowed-mcp-server-names a,b`. Widening (your decision): `--include-directories a,b`.
- `--system-prompt <text|@file>` replaces the role line of the system prompt and `--append-system-prompt` adds instructions; the harness's safety rules always stay. `--output-style`, `--effort off|low|medium|high`, `--plan`.
- `--yolo` (= `--mode yolo`, also spelled `-y`, `--yes`), `--no-sandbox`, `--include-directories`, `--mcp-config` and `--hooks-dir` print a warning, are written to the journal and the security events, and the first two are refused (exit 2, a typed error, never silently clamped) when your organisation's managed policy has `disableAutoMode` or `disableYoloMode` / `forceSandbox`.
- MCP and hooks: `--mcp-config <file>` adds the servers in a `{"mcpServers": …}` file to yours (a server you already have keeps your definition; a `"trusted"` field in the file is ignored, so their tools ask until you trust the server yourself; managed `allowMcpServers` still filters), `--disable-mcp-server a,b` leaves some out, `--hooks-dir <dir>` adds the hooks in `<dir>/hooks.json` to yours (per event, never replacing them; a directory inside the workspace needs the same approval as project hooks, `/hooks approve`), `--disabled-slash-commands a,b` switches REPL commands off.
- Headless output (text, json, stream-json, streamed chunks included) goes through the journal's secret redaction. Wrong flag values print the message (exit 2), not a stack trace.
- Certificates: the OS certificate store is trusted together with Node's roots and `NODE_EXTRA_CA_CERTS` (corporate TLS proxies, internal endpoints); `--no-system-ca` or `"cli": {"systemCa": false}` turns it off; `tug doctor` shows whether it is trusted. Runtime log: `~/.tugline/logs/tug.log` (`TUG_LOG_ENABLED=0`, `TUG_LOG_LEVEL=error|warn|info|debug|silent`, `TUG_LOG_PATH`), secrets redacted.
- `--theme dark|light|high-contrast|none` (`/theme`, `"cli": {"theme": …}`; NO_COLOR and `--screen-reader` give plain text), `--vim` (`/vim`, `"cli": {"vim": true}`), a trailing `\` continues a prompt on the next line, `/fork` (the fork keeps this session's `--no-mcp`, `--system-prompt` and `--allowed-tools` / `--exclude-tools`). `tug completion bash|zsh|fish`, `tug config [show|get <key>|path]` (secrets redacted), `--home <dir>` (instead of `~/.tugline`), `tug version`.

## 3. `tug` subcommands

| Command | What it does |
|---|---|
| `tug setup` | configure the endpoint (base URL, API key, model) and probe it |
| `tug doctor` | diagnose the endpoint, tool calling and optional tools |
| `tug doctor fix` \| `tug doctor log` | remove stale leases, board locks, a dead server's `server.json` and leftover worktrees (never kills a process) · the runtime log's path and last lines |
| `tug attach [<session>] [--server ws://… --token T]` | join a session running in `tug serve`: stream it, send prompts, answer its approvals; Ctrl+D detaches |
| `tug batch run <plan.json> [--dry-run] [--expect <digest>] [--parallel N]` \| `status\|retry\|cancel\|clean <task>` \| `check` | one task over many items (`{"prompt": "… {{source}} → {{target}}", "items": [{"id","source","target"}]}`); a ledger in `~/.tugline/batch/` is written before anything runs; `retry` reruns failed items only, and items a crashed run left running; a `cancel` from another terminal is not overwritten by the running task |
| `tug memory list [--scope user\|project]` \| `tug memory import codex [--source dir] [--select 1,3\|all]` | durable memory records; import Codex memories (preview unless you select items) |
| `tug models` | list models at the endpoint |
| `tug sessions` | list saved sessions for this workspace |
| `tug goal "<condition>" [--check CMD] [--verify] [--max-turns N] [--max-tokens N] [--json]` | work toward a goal headless (exit 0 when met by the check or judged met by the verifier; `--json` has `status` `met` or `judged_met`) |
| `tug team run <team.json> [--resume <.tugline/teams/dir>]`, `tug team watch <teamId> [--tmux]` | run an agent team from a file, headless; watch its members (display only) |
| `tug team host <.tugline/teams/dir> --name <host> [--lease-ms N] [--max-tasks N]` | pick up ready tasks from a team board under a renewed lease (a second process or machine sharing the directory) |
| `tug team a2a grant <caller> [--workspace d] [--agent t] [--tools a,b] [--mode m] [--max-tokens N]`, `tug team a2a list`, `tug team a2a revoke <id>` | per-caller grants for A2A inbound (`a2a/delegate` on `tug serve`); the secret is shown once |
| `tug workflow run <file.json\|name> [--resume <runId>] [--json]`, `tug workflow list`, `tug workflow show <runId>` | run a declarative workflow, list saved workflows and runs |
| `tug eval <suiteDir> [--arms a,b] [--repeats N] [--tasks t1,t2] [--out dir] [--verbose]` | run an eval suite ([§13](#13-evaluation)) |
| `tug rescore <outDir>` | re-score saved eval runs without calling a model |
| `tug acp` | Agent Client Protocol on stdio (Zed, JetBrains, Neovim) |
| `tug sandbox status [--json] \| verify \| run -- <cmd> \| trust-project [dir] [--revoke]` | what the sandbox enforces and why; probe it; run one command confined; let a workspace's config loosen it ([§5](#os-sandbox)) |
| `tug --container [docker\|podman] …` | run the whole session in a container ([§5](#whole-session-container-mode)) |
| `tug serve [--port N] [--stdio] [--remote] [--allow-local-repos] [--with-daemon]` | local JSON-RPC server ([§11](#server-mode)) |
| `tug remote run --server <ws-url> [--token T] [--repo URL] [--branch B] [--mode M] [--yes\|--no-apply] [--patch-file f] "<prompt>"` | run on a remote `tug serve`, apply the patch locally |
| `tug mcp search <query> \| login <server> \| logout <server> \| approve <server> \| list` | MCP registry, OAuth login, accept changed tool definitions, list servers |
| `tug plugin install <src> [--trust] [--ref <branch>]` | install a plugin from a path, git URL or `name@marketplace` |
| `tug plugin list \| info <name> \| remove <name> \| enable <name> \| disable <name>` | manage installed plugins |
| `tug plugin trust <name> [--yes] \| untrust <name>` | allow or stop a plugin's hooks and MCP servers |
| `tug plugin marketplace add <src> \| list \| remove <name>` | manage marketplaces |
| `tug usage [--since YYYY-MM-DD\|Nd\|today] [--json]` | spend and tokens per day and per model |
| `tug replay <runDir> [--check] [--heal] [--export f.spec.ts] [--recipe name [--match urlPrefix]] [--html [out.html]]` | replay, check, heal, export or report a browser run |
| `tug desktop-replay <runDir> [--check] [--dry-run]` | strictly replay a recorded desktop run; every step goes through the same safety checks as a live action (STOP file and kill switch, self-protection, destructive rule, rate limit). `--dry-run` only validates the recording and those checks; nothing is started or done |
| `tug desktop-sandbox up [--build] \| down \| status` | the Docker Linux desktop |
| `tug emergency-stop [--clear]` | stop all automation in every process (writes `~/.tugline/STOP`) |
| `tug schedule add … \| list [--json] \| remove <id> \| run-now <id> [--force] \| enable <id> \| disable <id> \| waits [<id>] \| cancel <handle> \| secret <id> \| report [--since 24h\|7d\|ISO] \| status \| install-service [--print] [--port N]` | scheduled tasks and triggers ([§12](#schedules-and-triggers)) |
| `tug lease status [--all] [--json] \| break [--workspace dir]` | who is writing in a workspace (sessions, schedules, jobs) |
| `tug daemon [--port N] [--no-listen]` | run the scheduler; webhooks on 127.0.0.1:7880 only (see [§12](#schedules-and-triggers)) |
| `tug channels pair <telegram\|slack\|webhook> [--owner] \| list \| unpair <channel> <userId> \| token <secret-name> \| start [--port N]` | chat channels ([§12](#channels)) |
| `tug review [--base main] [--format markdown\|github\|json] [--out report.md] [--json-out f.json] [--fail-on high\|medium\|low\|none]` | read-only review of `git diff <base>...HEAD` |
| `tug arena --models a,b[,c] "<prompt>" [--check "<cmd>"] [--judge profile] [--mode acceptEdits\|auto\|yolo] [--out report.md] [--discard]` | compare models on one task |
| `tug arena --models a,b --suite <evalSuiteDir> [--repeats N] [--out dir]` | compare models on an eval suite |
| `tug arena [--models a,b] [--agents cline] [--contestants arms.json] [--trials N] [--json] "<prompt>"` | models, Tugline agents and external agents as contestants, repeated trials, pass rates with 95% Wilson intervals |
| `tug index status \| update \| rebuild \| eval [queries.json] [--out dir]` | the local code-search index ([§7](#7-agent-features)); `eval` measures file localisation, BM25 vs hybrid |
| `tug index eval-repos [--dataset multilingual\|lite\|<hf id>] [--repos owner/a,owner/b] [--per-repo N] [--rows f.jsonl] [--cache dir] [--out dir]` | file localisation on real repositories (SWE-bench issues → gold-patch files): repo map vs navigation vs BM25 vs hybrid (with an embedder) vs fused; clones into `~/.tugline/eval-repos` |
| `tug bench terminal-bench\|swe-bench\|swe-bench-pro [--subset N] [--repeats N] [--arm default\|bash-only\|all\|cline\|aider\|openhands\|codex\|mini-swe-agent,…] [--isolation docker\|host] [--image name] [--network bridge\|none] [--gpu-share x] [--data path] [--fetch] [--out dir]`; `tug bench terminal-bench --harbor …`; `tug bench --compare <dirs>` | public benchmark subsets, each task in its own container when Docker is reachable; other agents as arms; the paired report |
| `tug wiki build [--force] [--out dir] \| update \| serve [--port 8765] [--mermaid <script-url>] \| check \| judge [--judge profile] [--min 4]` | a cited codebase wiki written by your model ([§14](#14-documentation-wiki-docs-checks-qa-changelog)) |
| `tug docs check [--format text\|github\|json] [--cli "<help argv>"] [files…]` | docs-as-code checks, no model; exit 1 on problems |
| `tug docs sync [--base main \| --range base..head] [--patch out.patch \| --pr] [--dry-run]` | the doc-sync agent: update docs a code change made stale |
| `tug review --checks [dir] [--base main] [--format text\|github]` | run `.tugline/checks/*.md` rules as status checks |
| `tug ask "<question>" [--json] [--k 8]` | answer from code, docs and wiki with validated citations, or "not found" (exit 3) |
| `tug changelog --since <tag> [--until HEAD] [--format keepachangelog\|github] [--version X] [--summarize] [--repo-url URL] [--forge github\|gitlab\|gitea\|bitbucket] [--out CHANGELOG.md]` | release notes from git history |
| `tug doc <file>[:<line>\|#<symbol>] [--all] [--dry-run] [-y]` | add or refresh docstrings (only comment/docstring bytes change) |
| `tug org keygen \| sign \| verify \| serve \| publish \| audit` (admin), `tug org status \| sync` (member) | org remote config: signed bundles of sandbox and approval settings, the reference server, the central audit ([§5](#org-remote-config-administrators)) |

Run a subcommand with no arguments (for example `tug schedule` or `tug channels`) to see its full usage.

---

## 4. Slash commands

Type these in the interactive CLI. `/help` lists them all, including commands added by plugins, markdown command files and MCP prompts.

**Built in**

| Command | What it does |
|---|---|
| `/help` | list commands |
| `/mode <ask\|acceptEdits\|plan\|auto\|yolo>` | change the permission mode (resets auto mode's denial counters) |
| `/auto [status\|resume]` | auto mode: show the denial counters and ignored allow rules; resume after a suspension |
| `/permissions [add\|remove <allow\|ask\|deny> <rule> [--project]]` | list every permission rule with its source (managed, user, project, session) and what auto mode ignores; add or remove a rule in your user config, or with `--project` in `.tugline/config.local.json` (also in the VS Code chat) |
| `/model [profile]` | show or switch the model profile |
| `/models` | list models at the endpoint |
| `/cost` | tokens and cost for this session |
| `/todos` | the task list |
| `/tools`, `/skills`, `/mcp` | what the agent can use |
| `/compact [focus]` | compact now, optionally with a focus for the summary |
| `/clear` | start a fresh conversation |
| `/sessions`, `/resume <id>` | list or load saved sessions |
| `/init` | ask the agent to write `AGENTS.md` for this project |
| `/<skill-name> [args]` | run a skill explicitly |
| `/exit`, `/quit` | quit |

**Added by modules**

| Command | What it does |
|---|---|
| `/checkpoints [count]` | list checkpoints (taken before each turn and shell command) |
| `/rewind [n\|id] [files\|chat\|both]` | restore files and/or the conversation; `n` turns back (0 = latest) or a checkpoint id; default `both` |
| `/undo [n\|all]` | revert the file changes of the last n prompts, shell edits included (uses checkpoints; falls back to the v0.1 edit history when checkpoints are off) |
| `/context` | what fills the context window (system prompt, tools, history, attachments) |
| `/cache` | prompt-cache hit rate, server/slot settings, the last prefix break and its cause |
| `/goal <condition> [--check "<command>"] [--verify] [--max-turns N] [--max-tokens N]` | keep working until the check passes ("met") or, without `--check`, an independent verifier judges it met from validated citations ("judged met"); `/goal status | pause | resume | clear` |
| `/team <goal>` | run the goal with an agent team; `/team status`, `/team msg <member> <text>`, `/team stop <member>`, `/team disband` |
| `/workflows [show <runId>]` | list workflow runs of this project |
| `/tasks [resume <handle>]` | background subagents: running ones, and interrupted ones you can resume |
| `/jobs [log <id> \| kill <id>]` | background jobs of this session |
| `/memory [add [--user] <text>]` | show memory, or add a memory yourself |
| `/hooks [approve [all\|n]]` | list hooks, approve project hooks |
| `/usage [--since YYYY-MM-DD\|Nd]` | spend and tokens per day and model, and the active limits |
| `/output-style [style]` | show or set the output style |
| `/statusline [approve]` | show the status-line command; approve a project-defined one |
| `/plugins` | installed plugins and their trust state |
| `/browser [stop\|resume\|secrets\|secret <name>]` | browser status, kill switch, stored secrets |
| `/desktop [stop\|resume]` | desktop status and kill switch |
| `/mcp:<server>:<prompt> [k=v …]` | run an MCP server's prompt (one command per prompt) |
| `/ask <question>` | answer from the code, docs and wiki with validated citations ([§14](#ask-the-codebase)) |
| `/doc <file>[:<line>\|#<symbol>] [--all] [--dry-run]` | add or refresh docstrings in the native style, as a reviewed edit ([§14](#docstrings-and-release-notes)) |
| `/<name> [args]` | markdown commands from `.tugline/commands`, `.claude/commands`, `~/.tugline/commands`, `~/.claude/commands` (subfolders become `ns:name`; `$ARGUMENTS` and `$1…$9` are substituted; Claude Code's "!`cmd`" shell interpolation is not executed) |

The same registry serves `tug serve` clients through `session/command`, and the VS Code chat box dispatches these commands too.

---

## 5. Permissions, trust and safety

### Permission modes

| Mode | read | edit | execute | network | MCP |
|---|---|---|---|---|---|
| `ask` (default) | allow | ask | ask | ask | ask |
| `acceptEdits` | allow | allow | ask | allow | ask |
| `plan` | allow | deny | deny | allow | ask |
| `auto` | allow | fast path¹ | classifier² | classifier² | classifier² |
| `yolo` | allow | allow | allow | allow | allow |

¹ in-workspace edits that are not self-modification files; ² see [Auto mode](#auto-mode) below. Read-only shell commands (`ls`, `git status`, `grep -rn x src`) take the fast path too.

`acceptEdits` allows edits, except edits to self-modification files (`package.json`, `Makefile`, CI files, `.envrc`, git hooks, the agent's own config and instructions; the list is in [Auto mode](#auto-mode)): those ask, because they change the agent or run code later. An explicit allow rule without wildcards for that file (`edit_file(package.json)`) lifts it. Subagents and teammates can never get a broader mode than their parent; `auto` and `acceptEdits` count as not comparable (each allows something the other asks for), so neither can be chosen under the other.

Set it with `--mode`, `--auto`, `--yolo` (or `-y`), `/mode`, `permissionMode` in your user config, `TUG_PERMISSION_MODE`, the VS Code toolbar, `tug serve` (`session/create {mode}`, `config/set permissionMode`), ACP's mode picker, or the SDKs (`createAgent({ permissionMode })`, Python `create_session(mode=…)` / `set_mode`, Java `createSession(workspace, PermissionMode.…, null)` / `setMode`). A project's `.tugline/config.json` can only choose a stricter mode (`ask`, `plan`), never `acceptEdits`, `auto` or `yolo`, even in a trusted workspace.

**Migrating from v1.1.** `auto` used to mean "run without asking, except dangerous commands". That mode is now called **`yolo`**, and `auto` is the classifier mode below. A config that says `"permissionMode": "auto"` now gets the safer classifier mode (a notice says so once); write `"yolo"` to keep the old behaviour. `-y`/`--yes` keeps its old meaning and now selects `yolo`. Benchmarks (`tug eval`, Harbor) run in `yolo` in their throwaway checkouts. `yolo` prints a warning on every start and on every switch; managed policy can forbid it.

Some things ask in every mode, including `auto` and `yolo`:
- dangerous commands: `git push`, recursive deletes of root/home/parent/system dirs, `sudo`, downloads piped into interpreters, `git reset --hard`, `git clean -f`, package publishing, disk tools;
- writes to agent-control files: `.mcp.json`, `.vscode/**`, `.tugline/**`, `.claude/**`, `AGENTS.md`/`CLAUDE.md`, `.github/**`, git hooks, `.envrc`;
- reads of secret files (`.env`, `*.pem`, `id_rsa*`, `.ssh/**`, `.aws/**`) and of `.tuglineignore`-d paths;
- `remember` into user memory;
- desktop actions on apps that are not auto-approved.

Some things are always refused: writes to protected paths (always `.git/**`, `.tugline/config*.json`, `.mcp.json`, plus your `permissions.protectedPaths`), writes outside the workspace (after symlink resolution), and edits in plan mode.

Protected paths hold for shell commands too, in up to four layers:
1. **Before a command runs**, its write targets are read from the command itself: redirections (`>`, `>>`, `&>`), `tee`, `cp`/`mv`/`install`/`ln`/`rsync` destinations, `sed -i`/`perl -i`, `truncate`, `touch`, `rm`/`unlink`, `git checkout|restore -- <path>`, git's `--output`/`-o`, `sed` `w FILE`, `dd of=`, `curl -o`, `find … -delete` and `find`/`fd` `-exec`/`-x` of a program that changes files (its start paths; without a `-name`-style test the whole tree is removed), and `… | xargs rm` fed by `echo`, `printf`, `find` or `fd`. `~/…`, `$HOME/…` and `${HOME}/…` are the home directory. Quoting tricks and `sudo`/`env`/`nice`/`timeout` prefixes don't hide them.
   - A target that is protected, or an agent-control file (`.github/**`, `.vscode/**`, `AGENTS.md`, …), is refused in every mode. So is removing a directory that contains one (`rm -rf tests`, `mv tests tests.bak`).
   - A write outside the workspace asks, even in `auto` and `yolo` modes. `/tmp` and the system temp dir are fine.
2. **Around every command** (and while background jobs run), the protected set is fingerprinted. If anything in it changed, the harness restores it from a pre-command copy, records a refusal and tells the model its command failed. A background job that does this is killed. This catches what the first layer can't see (`python -c`, scripts).
   - Git's own state under `.git/` (objects, refs, index) is exempt, so `git commit` works; `.git/hooks` and `.git/config` are watched.
   - **Nested git repositories and other git dirs** anywhere below the workspace root, except inside the folders the guard does not walk because they are large and regenerated: `node_modules`, `.venv`, `venv`, `__pycache__`, `.mypy_cache`, `.pytest_cache`, `.ruff_cache`, `.tox`, `.next`, `.turbo`, `.cache`, `.gradle` and `target` (a repository inside one of them, such as a `pip install -e git+…` checkout under `.venv/src`, is not neutralised; `safe.bareRepository explicit`, below, covers bare ones). A git dir is recognised by its layout, not its name, at least as permissively as git itself: a `HEAD` entry (a file or a symlink) with `objects` and `refs` of any kind (directories, symlinks, even plain files), or with a `commondir`, and as a backstop any `HEAD` next to a `config`. So a nested `vendor/lib/.git`, an embedded bare repository (`git init --bare sub`) and the store a `.git` file (gitfile) or a `commondir` points at all count. Its control files (`config`, `config.worktree`, `commondir`, `hooks/`, `info/attributes`, `worktrees/*/{commondir,gitdir,config.worktree}`) make your git run programs later, so:
     - **existing** ones are protected like the root's: read-only in the OS sandbox, refused to file tools, and restored after a command that changes or creates them (`git -C vendor/lib config core.fsmonitor …`, a new hook, a `commondir` pointed at another git dir). Commits, branches and fetches in them still work;
     - a git dir a command **creates** (`git clone` into the workspace, `git init`, `git init --bare`, a gitfile's store) is kept and usable, but neutralised after the command, with or without the sandbox: its `config` and `config.worktree` keep only an allow-list of inert keys (`core.repositoryformatversion|filemode|logallrefupdates|ignorecase|precomposeunicode|symlinks|autocrlf|eol`, `core.bare = true` for a bare repository, `remote.*.url|pushurl|fetch|tagopt|prune`, `branch.*.remote|merge|rebase`, `user.name|email`, `init.defaultBranch`, `pull.rebase|ff`, `push.default`, `fetch.prune`, `merge.ff`, `extensions.objectFormat|worktreeConfig`, `gc.*`, numeric `pack.*`, `index.version`, `submodule.*.url|path|active`, `color.*`); everything else (`include`/`includeIf`, `core.worktree`, `core.fsmonitor`, hooks paths, pagers, editors, helpers, drivers, signing programs, `trailer.*.command`, aliases … and any key git adds later) is dropped. Its hooks keep only `*.sample` files, `info/attributes` loses filter/diff/merge driver lines, and a `commondir` is removed unless it points into the root repository's `.git`. The guard reports what it removed;
     - a `.git` file that does not point at a git dir inside the workspace, or a `.git` symlink, is removed.
     Set such things up yourself in a terminal.
   - **The root repository's own control files** (T334): besides `.git/config` and `.git/hooks/`, `.git/config.worktree`, `.git/commondir`, `.git/info/attributes` and `.git/worktrees/*/{commondir,gitdir,config.worktree}` are guarded. Under bwrap they are read-only (a missing `.git/commondir` is bound to a read-only file holding `.`, which git reads as "no other common dir"; a missing `.git/worktrees` to an empty read-only directory, so `git worktree add` does not work inside the sandbox), while what a commit writes (objects, refs, index, `HEAD`, logs, `packed-refs`) stays writable. Without bwrap the guard restores them after each command.
   - **Recommended:** `git config --global safe.bareRepository explicit` (git 2.38+), so your git never uses a bare repository it merely finds below the current directory. Tugline's own git calls (checkpoints, worktrees, the board, checks) already run with hardened settings (no fsmonitor, hooks or repository drivers).
   - While a session is open, a protected change is **never accepted on its own**, whoever made it: it is restored at every check, also between runs (the protected directories are watched), and the changed version is kept in `~/.tugline/protect-backups/…`. To keep a change you made yourself, run `/protect accept [path]` in the session or `tug protect accept [path]` in a terminal (`tug protect backups` lists the backups).
   - **Editing protected files outside a session means you will be asked once, at the next session.** The guard cannot tell your edit (or a `git checkout` of another branch) from a process an earlier session left running, so it never decides for you. When a session starts and protected files differ from the last trusted state (kept with copies in `~/.tugline/protect-state/`):
     - with a person at the CLI or in VS Code: they are restored, your version is backed up, and you are asked once, naming the files: **keep my version** or **restore**. Until you answer, the last trusted version stays in place;
     - in headless runs (`tug -p`, `tug eval`, scheduled and daemon runs, channels, remote runs): they stay restored, the change is recorded as a refusal and a security event, and a notice names `tug protect accept <path>` to keep your version. Run that once and later sessions keep it.
   - **Commands cannot outlive the session** (`shell.processLifetime: "session"`, the default). Where bubblewrap works, every unsandboxed command runs in its own PID namespace (`bwrap --dev-bind / / --unshare-pid --die-with-parent`, no filesystem or network restriction), so anything it starts with `&`, `nohup` or `setsid` ends when the command ends, and everything ends with the harness. Background jobs end with their session, `persist: true` included. Set `"shell": { "processLifetime": "off" }` to let `persist: true` jobs outlive the session.
   - Without bubblewrap (macOS, or Linux without user namespaces), a process that hides from the guard can still outlive its command and change a file briefly before the next check restores it; a change made after the session ends is held at the next start, as above. The OS sandbox (or bubblewrap) prevents that.
   - Set `"shellGuard": "off"` to disable this layer.
3. **Inside the OS sandbox** the same paths are mounted read-only.
4. **Evaluation judges** (`tug eval`) run against pristine copies of the task's protected files, and a changed judge is reported as `protected_write`.

### Rules

```jsonc
"permissions": {
  "allow": ["bash(npm test*)", "bash(git status:*)", "edit_file(src/**)", "web_fetch(domain:*.github.com)", "mcp__github__*"],
  "deny":  ["bash(curl*)"],
  "protectedPaths": ["tests/**", ".github/**"],
  "additionalDirectories": []
}
```
**Allow rules** match a compound command only if every segment matches, so `bash(npm test*)` does not allow `npm test; curl …`. Substitution and redirection are never auto-allowed by a prefix rule. **Deny and ask rules** work the other way round: they fire when ANY part of the command matches (`cd src && rm -rf build`, `rm -rf build > /dev/null`, `(rm x)`, `$(rm x)`, `sh -c 'rm x'`, `sudo rm x`, `timeout 5 rm x`, `xargs rm`, `watch rm x`, `find . -exec rm {} +`, `fd -x rm`, a line in a multi-line command), and also when the command cannot be analysed (a program name computed at run time, shells nested more than six deep): `bash(rm *)` as a deny rule stops all of those, in every mode. For git, global options before the subcommand are ignored when matching: `bash(git commit*)` also covers `git -C . commit` and `git -c user.name=x commit`. A deny or ask rule also matches the command a wrapper runs (`env`, `nice`, `nohup`, `timeout`, `sudo`, `command`, `exec`, `time`, `flock`, `strace`, `taskset`, `chroot`, `ionice`, `unshare`, `script -c`, `watch`, `parallel`, `xargs`, `fd -x`/`-X`, `find -exec`/`-execdir`/`-ok`) and code inside `sh -c`, `$(…)`, backticks, `eval` and here-documents fed to a shell, but never a word that is only an argument: under `bash(rm *)`, `git rm --cached x`, `npm rm x`, `ls rm`, `grep -r rm .` and `command -v rm` run normally.

**How commands are matched (the model).** Rules are matched precisely on what the shell will run, and anything the harness cannot determine before the command runs is treated as matching, failing closed:
- *Static, precise:* the program in command position of every simple command (after assignments and redirections), the target of a known wrapper, git's subcommand with git's global options stripped, and nested shell code, as listed above. Quoting and escapes (`r''m`, `\rm`, `$'\x72m'`), variables assigned earlier on the line (`X=rm; $X`), functions and here-documents are resolved. Round 5 adds the other places bash runs code: `function f { …; }`, `trap "…" SIG`, `coproc …`, process substitution `<(…)`, and here-strings fed to a shell or to `source /dev/stdin` (`bash <<< "…"`). These are analysed for the deny/ask rules and also for the dangerous-command prompt and the protected-path hard deny.
- *Dynamic, unknown:* a program or a git/npm-style subcommand that comes from an expansion (`$CMD`, `${X:-rm}`, `$(…)`, backticks, `git $(echo push)`), anything piped or redirected into a shell or interpreter (`… | sh`, `base64 -d | sh`, `cat script.sh | sh`, `sh < file`, `… | python -`), `eval` of non-literal text, alias definitions, `git -c alias.*`, inline interpreter code that starts processes without a literal command (`python -c "subprocess.run(cmd)"`), and the input of `xargs`/`parallel` (a rule on the program they run matches). An unknown line matches every deny and ask rule, and its writes are unknown: it asks in every mode, yolo included, and no broad allow rule lifts that. `xargs`/`parallel` running a program that changes files (`rm`, `mv`, `cp`, `sed -i`, `tee`, …) on input other than a literal `echo`/`printf` or `find`/`fd` writes unknown files (it asks) and the literal paths of its source (`ls tests/* | xargs rm` is refused when `tests/**` is protected). With `CDPATH` set or `cdable_vars` on, a relative `cd` goes to an unknown directory. Also unknown: `source <(…)`, `source /dev/stdin` fed by a pipe; inline interpreter code (`python -c`, `perl -e`, `ruby -e`, `node -e`, `deno eval`, `php -r`, `lua -e`, `osascript -e`, awk) that starts processes, evaluates strings or imports dynamically (`subprocess`, `os.system`, `__import__`, `exec`, `system`, `qx`, backticks, `%x`, `child_process`, `Bun.spawn`, `Deno.Command`, `print | "sh"` …), whatever its arguments look like; the strings it holds are still checked, so a protected path or a deny rule they name still decides. Command-valued git settings (`git -c core.pager=…`, `core.sshCommand`, `core.fsmonitor`, `core.editor`, `sequence.editor`, `diff.external`, `diff.*.textconv`, `filter.*`, `merge.*.driver`, `credential.helper`, `alias.*`, …), `git config` of such a key, and command-valued environment variables set on the line (`GIT_PAGER`, `GIT_SSH_COMMAND`, `GIT_EXTERNAL_DIFF`, `GIT_EDITOR`, `GIT_ASKPASS`, `PAGER`, `EDITOR`, `VISUAL`, `LESSOPEN`, `BROWSER`, …) are checked as the command their value names when the value is literal (`GIT_PAGER=cat`, `EDITOR=true`, `git -c core.pager=less`, `git -c sequence.editor=:` and `rsync -e ssh` run as usual; `core.pager="rm -rf build"` is `rm -rf build`; `alias.p=push` is `git push`), and are unknown when the value is computed at run time or names a file or a whole configuration (`core.hooksPath`, `include.path`, `GIT_CONFIG_*`, `BASH_ENV`). git `ext::` URLs are unknown. The same goes for options that run commands: a literal value of `tar --to-command` / `--checkpoint-action=exec=` / `-I`, `rsync -e` / `--rsync-path`, `zip -TT`, `make SHELL=` and `ssh -o ProxyCommand` is checked as that command; a computed value, `make --eval` / `-f -`, `gdb -ex`, `expect -c`, and `vim -c` / `+cmd` / `less +cmd` commands that reach a shell (`!`, `:sh`, `system()`, `:py` …; plain ex commands such as `-c wq` are fine) are unknown. `$$`, `$!`, `$PPID` and `$RANDOM` in a target are digits (`/tmp/x.$$` stays in `/tmp`). A Python `import subprocess` alone starts nothing; a call does. For `find`/`fd`, only a name or path test with a literal part narrows the files (`-name "*.pyc"`, `-path "./build/*"`, fd `-e pyc`, a pattern such as `\.pyc$`), and only when it is not negated (`-not`, `!`) and the expression has no `-o`: `find . -name "*" -delete`, `-regex ".*"`, `-name "[a-z]*"`, `find . ! -name x -delete`, `find . -name x -o -delete`, `fd -g "*" -X rm`, `find . -type f -delete` and `find . -exec sed -i … {} +` change everything under the start paths and are refused when protected files are there. `grep -rl … PATHS | xargs sed -i …` (and `rg -l`) edits files chosen by their content under those paths: it asks when protected files are under them (a delete such as `| xargs rm` is refused). A program path built from the home directory (`$HOME/bin/x`, `~/bin/x`) is an ordinary path. A target only known at run time is reported as "the command's targets are only known when it runs".
- *File arguments* are expanded the way bash would against the real files before they are checked: globs and braces (`.e*`, `.en?`, `.[e]nv`, `{.env,}`, also curl's own `-T "{a,b}"`), symlinks and hard links; a pattern that matches nothing but could name a secret counts as one. `.env.example`, `.env.sample` and `.env.template` are not secrets. `docker compose --env-file .env` still asks under a docker rule (the containers get the secrets), so name it in an exact rule if you mean it.
- *Checked against real bash (1.8):* the differential shell fuzzer (`npm run fuzz:shell`, docs/TESTING.md) runs generated lines in real bash under bubblewrap and compares what really ran and changed with this analysis. What it found is now part of the model: code a command runs (`sh -c`, `eval`, `$(…)`, find -exec, a git `!` alias at the top of the work tree) is checked in the directory where it runs, and a trap's code in every directory the line visits; a `cd` in a `( … )` subshell, a pipeline element, a background list (`cd x && make &`, `{ cd x; y; } &`), a `coproc` or a function body does not move the commands after that part, but does move the rest of that part (`cd tests && touch z &` writes `tests/z`; with `shopt -s lastpipe` the last pipeline element is checked in both places), a call of a line-defined function that changes directory, `eval "cd x"` and `source /dev/stdin <<< "cd x"` move what follows (1.8 round 2, T440), and after a `cd` that may not happen (to a directory that does not exist, after `||` or `&&`) later commands are checked in both places; functions defined on the line are followed into their calls with the call's arguments (`f() { git "$@"; }; f push` is `git push`; a body that defines functions makes the call unknown); a rule on a wrapper (`bash(sudo *)`) also matches behind another wrapper or an assignment (`env -i sudo …`, `X=1 sudo …`); a subcommand only known at run time (`git $(echo push)`, `echo push | xargs git`, also npm, docker, kubectl, gh …) is unknown; write targets are brace-expanded (`rm {tests/a,x}`); inline interpreter code that writes or deletes files (`python3 -c "open('x','w')"`, `os.remove`, `shutil.rmtree`, `perl -e 'unlink …'`, `fs.writeFileSync` …) names its targets (a computed path is unknown); `source /dev/stdin <<EOF` runs its here-document as code (and, round 3, `python3 - <<EOF`, `python3 <<< CODE` and `python3 /dev/stdin <<EOF` are that interpreter's code, analysed as `-c` code is); `${X:-$(cmd)}` and `$((cmd) > f)` run cmd, and so does a `case` inside `$(…)`; a variable assigned on the line is not substituted inside single quotes (`T=x; sh -c 'rm "$T"'` runs `rm` on an empty word); a redirection target is the literal word as well as its expansions; `wget URL` / `curl -O URL` write the URL's file name; `sed -i.bak` / `perl -pi.bak` write the backup too; `git config --global` / `--file F` write ~/.gitconfig / F; removing or changing everything under a directory that holds the workspace (`cd .. && find . -name "*.ts" -delete`) is refused like one inside it. Round 2 (T441): programs that write a file the command line names report it, from one table of output options and output operands: `sort -o`, awk `print > "F"` / `>> "F"` (and `gawk -i inplace`), `split` / `csplit` (every piece), `uniq IN OUT`, gzip / gunzip / bzip2 / xz / zstd / lz4 / brotli (the new file, and the input they remove), `tar c…f F` / `--remove-files`, `zip`, `7z a`, `unzip` (not `-l`), `patch` and `git apply` / `git am` (the files the patch names, read from the patch file; a patch from a pipe is unknown), `iconv -o`, `openssl … -out` / `-keyout`, `curl -D` / `-c` / `--output-dir`, `wget -o`, `ffmpeg` / `convert` outputs, `ssh-keygen -f`, `sqlite3 F` (and `.output`, `VACUUM INTO`), `python3 -m json.tool IN OUT`, `scp` to a local path, `mktemp`, `mkfifo`, `link`, `pandoc -o`, `gcc -o`, and formatters that rewrite files in place (`prettier --write`, `black`, `ruff format`, `gofmt -w`, `clang-format -i`, `dos2unix`, `sponge` …; on a directory they ask when it holds protected files); a long output option of any other program (`--output F`, `--output-file=F`, `--outdir D`) is a write too. A program the check does not know at all that is given a protected path (`mytool tests/a.test.ts`) asks in every mode instead of being allowed (it may only read it); readers, interpreters, test runners and build tools given a protected path do not ask. `~user/x` is that user's home (T442); a quoted `$` stays literal: a variable assigned from `'${HOME}/x'` stays computed (T443) and a target written `'$HOME/x'` is that literal file (T445); `of=~/x` is also checked as the literal `./~/x`, since sh does not expand `~` after `=` (T446); with `shopt -s nullglob` an unmatched glob word may vanish, so both readings are checked (T447).
- *Round 3 (1.8, v18-security-2):* the classes, not just the spellings the reviewer found. **Wrappers** come from one table (`src/core/approver/wrappers.ts`) with each one's option grammar (options that take a value, attached and abbreviated forms, `--`, the operands before the command): `command`, `env` (`-C DIR` runs the command there, `-S` code), `nice`, `nohup`, `time` (`-o F` is a write), `timeout` (every duration coreutils accepts: `.5`, `inf`, `1e3`, `0x10`, suffixes), `chrt`, `ionice`, `taskset`, `setsid`, `chronic`, `stdbuf`, `flock` (its lock file, `-c` code), `sudo` (`-D DIR`), `doas`, `run0`, `pkexec`, `runuser -u`, `xargs`, `parallel`, `strace`/`ltrace` (`-o F`), `chroot`, `unshare`, `nsenter`, `numactl`, `prlimit`, `setpriv`, `fakeroot`, `proot`, `valgrind`, `faketime`, `systemd-run`, `cpulimit`, `xvfb-run`, `eatmydata`, `firejail`, `proxychains`, `torsocks`, … and the runners `uv run`, `poetry run`, `pipenv run`, `pdm run`, `hatch run`, `conda run`, `bundle exec`, `pnpm exec`/`dlx`, `yarn dlx`/`exec`, `npx`, `bunx`, `direnv exec`, `mise exec`, `nix develop -c`; the policy, the deny/ask rules, the privilege check, the floor and the archive check all use it. An option of a wrapper that the table does not know, or an operand that cannot be what the wrapper expects (`timeout $T`, `timeout 5x`, `chrt fast`), makes the line unknown instead of guessing which word runs. `sh`/`bash -c` are parsed with the shell's grammar (`-ec`, `-o NAME`, `+o NAME`, `-O NAME`, `--`, `--rcfile F`), `su -c`/`--command=` and `fish -c` with theirs. Words `xargs -I`/`-i`/`--replace` or `parallel` fill in from the input are only known at run time (`echo push | xargs -I{} git {}` is unknown; `xargs -I{} find {} -delete` has an unknown start path). `find -execdir`/`-okdir` commands are checked in every directory under the start paths (and the start's parent); `find -fprint`/`-fls`/`-fprintf F` and `history -w F` write F. Brace expansion is counted before it is expanded: up to 256 words it is exact, sequences included (`{a..z}`, `{01..10}`, `{1..9..2}`), and past that the target is unknown (never a truncated list, never slow). A `cd` that may or may not run (in an `if`/`elif`/`else` branch, a `case` arm, a loop body, behind `&&`/`||`, also `eval "cd x"` there) leaves every possible directory to check; a loop that changed directory may change it again (unknown); `nohup cd x` and `env cd x` run an external `cd` that moves nothing; a computed `cd` target (`cd $(…)`, `cd s*c`, `cd "$PWD/x"`) is unknown, and `../` from it is not taken as relative to where the line started. Interpreter code is read through its aliases (`import os as o`, `from os import remove as r`, `from shutil import *`, `from pathlib import Path as P`, `const {writeFileSync: w} = require('fs')`, `require('fs').promises.rm`, ESM imports, perl `File::Path` `rmtree`/`remove_tree` and `File::Copy`, `perl -le`/`-lpi`/`-0pi`, lua `io.open`, php `copy`/`touch`), and it is unknown when it reaches functions by a computed name (`getattr`, `globals()`, a computed `require`/`import()`, `fs[name]`, perl symbolic references, ruby `send`, php variable functions, lua `_G[…]`) or uses a library that writes files by its own calls (`sqlite3`, `zipfile`, `tarfile`, pandas `to_csv`, `numpy.save`, `.save()` …). `sed -i` with its suffix grouped after other flags (`-Ei.bak`, `-ni~`, `-ie` (suffix `e`)) and perl/ruby `-pi` forms are in-place edits. `git config -fFILE`, `--file=FILE`, `GIT_CONFIG=FILE` (inline, exported or via `env`) and `GIT_CONFIG_GLOBAL`/`GIT_CONFIG_SYSTEM` write that file. `npm`/`pnpm`/`yarn`/`bun publish` is found after each tool's global options (`npm --loglevel silent publish`, `pnpm -w publish`, `yarn npm publish`; an unknown option is read both ways). curl's `-D`/`--dump-header`, `-c`/`--cookie-jar`, `--trace`/`--trace-ascii`, `--stderr`, `--etag-save`, `--hsts`, `--alt-svc`, `--libcurl`, `-w '%output{F}'` and `--output-dir`, and wget's `-o`/`-a` logs, `--save-cookies` and `--warc-file` write those files; `wget --trust-server-names`/`--content-disposition` and `curl -J` take a name the server chooses (unknown). `chmod`/`chown`/`chgrp`/`setfacl`/`chattr -R` change every file under their operands (refused on the workspace, a directory holding it, or one holding protected files; outside the workspace they ask). A process substitution in a `${X:-…}` operand runs. A variable used in double quotes as `-c` code (`sh -c "$C"`) is one word, then analysed. Formatters given a directory (`prettier --write .`, `black .`, `ruff format .`, `isort .`, `gofmt -w .`, `eslint --fix .`, also behind `npx`/`pnpm exec`) only change their kind of file and never inside `.git` (or `.hg`, `.svn`, `node_modules` and the like); they ask only when such a protected or agent-control file is under the directory, and an allow rule for the command (`bash(prettier *)`) settles that, as it does for an unknown program given a protected path (`mytool tests/x`); `black tests` with `tests/**` protected stays refused. The round-3 fuzzing campaign added: a glob in any word is expanded into one word per match before the program sees it, an option value included (`mv -t tests/*.ts notes.txt`, T472); words echoed into `xargs` also count as written, since sh does not expand braces (T474); a later if/case branch's `cd` does not move where the earlier branches ended (T475); `git config --file=~/x` and `-f~/x` are the literal `./~/x` (T476); a variable assigned where the assignment may not run (after `&&`/`||`, in a branch or loop body), in a pipeline element, a background list or a `( … )` subshell is only known at run time after it (T477, T479); a cd that fails in one of the possible directories leaves that directory possible (T478); git config's own options are read as written (`-fpackage.json`, T479).
- *Final review (1.8): fail closed.* Static analysis of bash and interpreter code cannot be complete, so only plain, fully modelled forms count as known; everything else is unknown and asks (in every mode, yolo included; an unknown program also matches every deny and ask rule). **Known:** long options of getopt_long tools by any unique prefix, as the tool reads them (`curl --dump-h F`, `wget --output-doc=F`, `sed --in-pl`, `rm --rec`, `chmod --rec`, from each tool's full option table; `--no-NAME` for curl and wget) and short clusters (`git config -zf F` / `-zfF` is `--null --file F`); npm's command abbreviations (`npm pub`, `npm publ` are `npm publish`, npm's own rule); the wrappers `perf stat`/`record`/`trace` (`-o F` writes F, `--pre`/`--post` are code), `gdb --args`, `lldb [--] PROG`, `nix-shell --run`/`--command`, `rbash`/`rksh`/`rzsh -c`, `hyperfine` (every command it times, `--prepare`/`--setup`/`--cleanup`, `--export-* F`), `sg GROUP [-c] CMD`, `entr`, `setarch`, `valgrind` (`--log-file=F`), `strace`/`ltrace`, and the g-prefixed GNU tools (`gtimeout`, `gnice`, `genv` …); every line GNU `parallel` builds from literal `:::` arguments (`parallel 'rm {}' ::: x` is `rm 'x'`, `parallel git ::: push` is `git push`, `parallel ::: 'cmd'` runs `cmd`); a line IFS splits later unquoted expansions as bash does (`IFS=,; L=tests,src; rm -rf $L` removes tests and src) and makes them unknown besides; `~+` is the directory the command runs in; a one-word brace sequence (`t{e..e}sts`) is expanded; globs match as bash matches (`[!x]`, `[^x]`, `[[:alpha:]]`, the leading-dot rule) with `shopt -s nocaseglob`, `dotglob` (or `GLOBIGNORE`) and `globstar` (`**`) followed wherever the line (or `bash -O …`) sets them; `$(mktemp …)` with literal options is a file in the temp directory; a known line variable in a redirection target is substituted; interpreter code names a path only when it is a plain string literal (no escape, no adjacent or `+` concatenation, no f-string braces, no `"$x"`/`"#{x}"` interpolation), written as a direct call of a file function (`os . remove(…)` included; `Path('a', 'b')` joins literal parts; ruby/perl/php calls without parentheses; `fs.openSync(p, 'w')`, `Deno.removeSync`); `node -pe CODE`; a program read from another descriptor (`bash /dev/fd/3 3<<< CODE`, `source /dev/fd/5 5<<EOF`, `python3 /dev/fd/4 4<<<…`) is that code; a trap whose code changes directory (`trap 'cd x' DEBUG`/`ERR`/`RETURN`/`EXIT`) leaves both its end and an unknown directory for what follows; `bash -O lastpipe` / `BASHOPTS=lastpipe` keep the last pipeline element in the shell; `history -w`/`-a` without a file write `$HISTFILE`; the formatter table also covers `deno fmt`/`lint --fix`, `biome format`/`check`/`lint --write`, `dprint fmt`, `cargo fmt`, `go fmt`, `terraform fmt`, `mix format`, `zig fmt`, `dart format`, `ruff check --fix`, `buf format -w`, `taplo fmt`, `stylua`, `rubocop -a`, `ktlint -F`, `standard`/`xo`/`oxlint --fix`, `stylelint`/`markdownlint --fix`, `swiftformat`, `yamlfmt`, `sqlfluff fix` and more (with no operand, the ones that rewrite the directory they run in count `.`). **Unknown (asks):** a long option the tool's table does not know or a prefix of several (`curl --out`); curl `-K`/`--config` and wget `-e`/`--execute`/`--config` (they set outputs at run time); GNU parallel's commands from its input or `::::` files, computed arguments and templates it does not model (`-m`, `-X`, `--colsep`, `{= … =}`); an unquoted expansion after an IFS assignment; a variable assigned in an `if`/`case` branch, a loop, a function body, behind `&&`/`||`, in a pipeline element or background list, by `read`/`mapfile`/`printf -v`/`unset`/`getopts`/`for`, by `local`/`declare` with type options, by a nameref, by `${X:=…}` or `$((X=…))`, or by code run in the shell (`eval`, `source`, a called function, a trap); `~-` and `~N`; a pattern bash would read with extglob on (`shopt -s extglob; rm !(src)`: the whole line); a glob this check cannot list exactly (equivalence classes, more than 500 names); interpreter code that changes directory (`os.chdir`, `process.chdir`, `Dir.chdir`, perl/php `chdir`), uses a file function as a value (`f = os.remove`, `map(os.remove, …)`, `(os.remove)(…)`, `const u = require('fs').unlinkSync`), or names a path that is not a plain literal; a script read from a process substitution (`bash <(…)`, `python3 <(…)`) or from a descriptor the line does not feed; `gdb PROG` without `--args` (it may run PROG), lldb debugger commands (`-o`, `-s` …), `tmux`/`screen` sessions, `at`/`batch` jobs and `bwrap` given a command; a program that starts processes is an unknown PROGRAM, never only an unknown target: `subprocess`/`os.system` through any alias (`import subprocess as s`, `from os import popen as p`, `s = subprocess`), `getattr`/`__import__`/`eval`/`exec`, perl/ruby `system $c`/`system c`/`exec`, awk `c | getline` and `system(c)`, php variable functions, `sqlite3` `.shell`/`.system`/`.read`/`.once |…`/`edit()` (also SQL from its input or `-init`), `split --filter`, `pandoc --filter`/`--lua-filter`, GNU sed's `e` command and `s///e` (and `sed -f` scripts). Literal command lines in such code are still checked as commands, so a protected path or a deny rule they name still decides. A command-valued variable or git setting is analysed as its command with an argument only known at run time appended (`GIT_EXTERNAL_DIFF='rm -f' git diff`, `EDITOR=…`, `GIT_SSH_COMMAND=…`, `git -c diff.external=…`, `core.editor`, credential helpers, filters' `%f`), so a writer there has unknown targets; pagers (`GIT_PAGER`, `core.pager`) get none. A program Tugline does not know that is given an existing protected DIRECTORY (`mytool tests` with `tests/**` protected) asks, as one given a protected file does.
- *Best-effort analysis, and what is guaranteed (1.8, "contain, then release").* Static analysis of shell and interpreter code cannot be complete: every review round found more spellings that it read as harmless while bash did something else. So the analysis is **best-effort**, and the **OS sandbox and the protected-path guard are the guarantee** for the case that matters most. Inside the command sandbox (bwrap, Seatbelt, per-command docker/podman) every **existing** file that matches a protected pattern (`permissions.protectedPaths` and Tugline's agent-control files) is mounted read-only, expanded against the files that exist when the command starts; for a `DIR/**` pattern the directory itself is mounted, so nothing in it can be added, changed or removed either. A command the analysis misread therefore cannot write to an existing protected file in place: it gets "Read-only file system". The mounts alone are not complete: renaming a parent directory that is not itself mounted (moving `.git` or `src/` aside and creating a new one) takes the mounted file out of the way, so a command can put a different file at a protected path; the dynamic guard (layer 2) sees the change after the command and restores the original (and the policy still asks for such commands where it recognises them). A **new** file a command creates that matches a protected pattern (`src/AGENTS.md`, a new `tests/x.test.ts` when `tests/` did not exist) cannot be mounted before it exists: the dynamic guard (layer 2) removes it after the command and tells the model. Writes outside the workspace (and its temp and cache directories) are confined by the sandbox itself. The mounts are **bounded** at 4096 per command (and the walk of the protected set at 20,000 entries): past the bound the mounts up to it are still made, but Tugline no longer counts on the sandbox, so nothing is lifted (below) and the prompt says why ("the OS sandbox (bwrap) cannot keep every protected path read-only here (…)"). Not mounted: a protected symbolic link (a bind would follow it; the guard restores a changed link) and a directory that matches a pattern only by itself while its files are not protected. **Without an OS sandbox the analysis is the only protection** (plus the guard, which restores protected files after the command): a misread spelling can then change files the analysis did not see, outside the workspace too. Run with a sandbox (`tug sandbox status`) whenever you use yolo mode.
- *Unknown write targets in yolo mode and the OS sandbox (1.8, contain decision; replaces the final review's narrowing).* A write target that is only known when the command runs (inline code writing a computed path such as `python3 - <<'EOF' … open(p, 'w') … EOF`, a `cd $(…)` before a write, a patch read at run time, a brace expansion past the cap, a path through a link made earlier on the line) asks in every mode without a sandbox ("yolo asks because no OS sandbox confines this command's writes to the workspace"). In `yolo` mode, when the command runs in an OS sandbox that confines writes to the workspace and keeps the protected paths read-only (bwrap, Seatbelt or per-command docker/podman; not Landlock, which cannot make a path read-only beneath the writable workspace), and that sandbox can mount every existing protected path within the bound above, the prompt is lifted and the reason says so ("… allowed because the command runs in the OS sandbox (…), which keeps every existing protected path read-only"); the same holds for a protected path given to a program the analysis does not know and for files a command selects by content. Headless yolo runs (`tug bench`, `tug eval`) with a sandbox therefore run computed-path writes. An unknown **program** (a computed program name, inline code that starts processes, `sed s///e`, `sqlite3 .shell`, git `--upload-pack` …) is never lifted: a sandbox does not stop `git push`. Deny/ask rule matches, dangerous commands, known protected targets (refused) and known targets outside the workspace (ask) are decided as before; other modes are unchanged.
- *Contain round (1.8): the last review's findings.* After an `IFS` assignment an option-attached write keeps its option (`dd of=$X`, `sort -o$X`, `--output=$X`, `cp -t$X`, `git config --file=$X`, `curl -o$X`): its target is unknown, not nothing. git subcommands and options that run a program or a command line are analysed or unknown: `difftool -x/--extcmd` (with the two files it gets), `grep -O/--open-files-in-pager`, `rebase --exec`, `bisect run`, `submodule foreach` and `filter-branch` filters (their relative targets unknown), `difftool.*.cmd` / `mergetool.*.cmd`, `--upload-pack`, `--receive-pack`, `clone -u`, `archive --exec`. Shell state whose value is code is unknown: a prompt string with a command substitution (`PS4` under `set -x`), an arithmetic evaluation (`$((v))`, `[[ $v -eq 0 ]]`, `declare -i`, `let`) on a line holding an array subscript with `$(…)`, and an exported `BASH_FUNC_name%%`. GNU `parallel`'s `--arg-sep`, `--rpl` and other options that build the command line, an unknown long option, and `sem` are unknown. Literal `echo`/`printf` input to `xargs` is read as those programs print it (printf `%s`, `%%`, `\n`, `\t`, `\0`) and as xargs reads it (`-0`, `-d C`, blanks), or is unknown (quotes and backslashes xargs interprets, other escapes and directives). Interpreter code that uses a feature the analysis does not model is unknown: Python `sys.modules`, dunder lookups, a builtin used as a value (`f = open`), unpacked arguments (`open(*args)`), code strings (`pickle.loads`, `cProfile.run`, `timeit`, `exec`, `eval`, `compile`), a module passed on as a value (`f(os)`, `[os][0]`, `a, b = os, 1`), a process start taken without a call (`P = subprocess.Popen`), `asyncio.create_subprocess_*`; Perl `$^I`, `sysopen`, `POSIX::`, `open(F, "cmd|")`, `-MModule` outside a short list (`-MExtUtils::Command`); Ruby `$-i`, `-rlib` (`-run`); PHP file or process functions named in a string (`array_map("unlink", …)`). A string literal that only holds words (`print('exec')`, `console.log('child_process')`) is data, not a call. A program read from a descriptor in any spelling (`/dev/fd//3`, `/proc/thread-self/fd/3`, `/dev/./stdin`), from an explicit `0<<<`, after interpreter options with values (`python3 -X dev -`), and `awk -f -` / `-f /dev/stdin` are analysed or unknown. `npm -- publish` and `npx npm@10 publish` publish. `wget -p` saves names the page chooses (unknown); `curl -T F file:///path` writes that path; `find -samefile F -delete` deletes F. A link made earlier on the line (`ln -s tests t; rm t/x`, a hard link written through) is followed. `shuf -o`, `git bundle create`, `git merge-file`, `git init DIR` (also `--bare`, `GIT_DIR=`), `git checkout-index --prefix`, `git sparse-checkout set` (changes the work tree), `mktemp -p DIR` / `--tmpdir` / `TMPDIR=`, node's `--redirect-warnings`, `--cpu-prof-dir/-name`, `--test-reporter-destination`, `NODE_V8_COVERAGE`, `GIT_TRACE*=/path`, an interactive `bash -i` (its `$HISTFILE` at exit), and sqlite3 dot-commands by any prefix as the CLI matches them (`.o F`, `.out F`, `.log F`, `.trace F`, `.open F`, `writefile()`) report their files. An array assignment (`T=(…)`) or a braced assignment word (`export T{,}=x`) leaves the variable unknown. `sed s///e`, `sed -f FILE`, sqlite3 `.she`/`.sys`/`.sh` and the pipe forms (`.once |CMD`, `.output |CMD`, `.import "|CMD"`), and `pandoc --filter` run programs: their command lines are checked and the line is unknown, so a deny rule matches.
- *Limits:* this is static analysis that complements the OS sandbox, not a replacement: the sandbox (and its hiding of credential stores) is the strong boundary. Known gaps are left to it and to the protected-path guard: recursive readers over a tree that contains secrets (`grep -r K .`, `tar cf - .`, `zip -r`), a `find` that selects protected files by name (`find . -name "*.test.ts" -delete`), and what a script or binary does once it runs. The OS sandbox is also what covers: programs that run a command but are neither in the wrapper table nor known to start one (`schedtool`, `chpst`, … : their arguments are taken as arguments; a protected path or directory among them asks), unknown options of runner subcommands, other options that run commands (`expect spawn`, plugin and hook options of build tools), indirect runners (`crontab`, `ssh localhost CMD`, `npm exec`, `make <target>`, `npm run <script>`), containers (`docker run -v …` writes what it mounts), interpreter libraries that write files through calls the alias reading does not know, write-then-run (`echo … > x.sh; sh x.sh`: the static check does not read scripts), other ways to publish (`hub push`, `git send-pack`, `git subtree push`), and recursive readers over a tree that holds secrets. Known limits the shell fuzzer confirms (it counts them separately, see docs/TESTING.md): what a script does once it runs (`sh script.sh`, `./script.sh`, `python3 tool.py`, also behind a git alias); `git config KEY VALUE` writing the repository's own `.git/config` is allowed by design (identity and tracking edits are kept by the git-config adoption guard, a key that runs a program is checked as that program or is unknown and is restored after the command, and the OS sandbox keeps `.git/config` read-only); and a protected file written by code only known at run time asks (in every mode) instead of being refused: the dynamic protected-path guard restores it.

A prefix rule matches whole words: `bash(ls*)` and `bash(ls:*)` match `ls` and `ls -la`, not `lsof`; `bash(npm run lint*)` matches `npm run lint` and `npm run lint --fix`, not `npm run lint-and-publish` or `npm run linter`; `bash(git status*)` does not match `git statusx`. A prefix that ends in a separator (`bash(npm run build-*)`) keeps the plain prefix you wrote. Deny and ask rules match the plain text prefix as well, so they only ever match more.

"Always allow" in an approval prompt adds a narrow session rule: an exact command for interpreters and script runners (`python -c …`, `node x.js`, `npx …`), `python -m pytest*` (also `unittest`, `mypy`, `ruff`, `black`, `flake8`, `pylint`, `isort`, `pyright`, `coverage`, `tox`) for those modules only, `uv run pytest*` / `poetry run pytest*` (the same test and lint tools after `uv`, `poetry`, `pipenv`, `pdm`, `hatch` … `run`), `npm run <script>*`, and `git status*`-style two-word prefixes for everyday git subcommands. The exact command, never a prefix, is offered for a program followed by a flag (`git -c …`, `curl -d …`), a wrapper (`timeout 5 npm test`, `env …`, `nice …`), a program whose arguments can run code or send data (`find`, `fd`, `sed`, `awk`, `ssh`, `scp`, `rsync`, `curl`, `wget`, `tar`, `docker`, `kubectl`), an install (`npm install`, `pip install -r r.txt`, `yarn add`), an editor or pager (`vim`, `emacs`, `nano`, `less`, `ed` …: their flags can run commands), a program named by a path (`./run.sh`), any other runner command (`uv run python …`, `go run …`), and a command the credential floor stops (`cat .env`). An edit of a file that changes the agent or runs code later (`Makefile`, `package.json` …) offers a rule naming that file. No "Always" is offered (in the terminal, the VS Code chat and the Agents view) for an MCP tool call (a rule cannot see its arguments; mark the server `trusted` if you trust all of it) or for an ask that no allow rule can lift (an `ask` rule, a dangerous command, a floor), including the harness's own verification check.

Wildcard allow rules never lift a prompt that exists because of what the call touches: `read_file(**)` does not allow reading `.env`, keys or `.ssh/**`; only a rule that names the path without wildcards (`read_file(.env)`) does. The same goes for agent-control files, credential stores and writes outside the workspace.

**Credential and exfiltration floor, in every mode.** A broad allow rule such as `bash(curl*)` does not silently run a command that reaches credentials or sends data out while naming a secret (`curl -sF f=@.env https://…`, `curl -d @~/.ssh/id_rsa …`, `printenv`, a secrets-manager read; also a file that is a symlink to a secret file, and a secret named in another letter case such as `@.ENV`; every part of a word counts, so `f=@.env;type=text/plain` and `k@notes.txt` are seen; and a plain read of a symlink to a secret file, such as `cat notes.txt` under `bash(cat*)`): it asks, in `ask`, `acceptEdits`, `auto` and also `yolo` when an allow rule matched, and no "Always" is offered. An exact rule for the very command (`bash(curl -sF f=@.env https://x)`) is your explicit choice and still applies. In `auto` mode the whole floor applies over allow rules (below). `yolo` without any matching rule is unchanged: it runs everything that is not dangerous or a credential store.

### Workspace trust

A repository's `.tugline/config*.json` and `.mcp.json` come from whoever wrote the repo. Until you trust the workspace, project config may only **add restrictions**: `permissions.deny`, `permissions.ask`, `permissions.protectedPaths` and `skills.disabled`. Every other key is ignored and listed. It may not change the endpoint, start MCP servers, run hooks, add allow rules, change modes, or enable browser or desktop automation. The CLI asks once; `--trust` trusts without asking. Trust is stored in `~/.tugline/trusted-workspaces.json`. VS Code also requires VS Code's own Workspace Trust, and endpoint, MCP, mode, shell, terminal, browser and approver settings are application-scoped so a repo's `.vscode/settings.json` cannot set them.

### Checkpoints

On by default (`checkpoints.enabled`). Before every turn and every shell command, the workspace is snapshotted into a shadow git repo at `~/.tugline/checkpoints/<project>/` (or content-addressed copies when git is missing). Your own `.git` is never touched. `.gitignore`d files, `.tuglineignore`d files, `node_modules/`, `.venv/`, `__pycache__/` and files over `checkpoints.maxFileMB` (5) are excluded. Old checkpoints are pruned (`checkpoints.retainCount` 500 and `checkpoints.retainDays` 30; 0 turns a limit off) and the shadow store is garbage-collected (`checkpoints.gc`). Three failed snapshots switch checkpoints off for that session only.

- `/checkpoints` lists them.
- `/rewind 2` goes back two turns (files and chat); `/rewind <id> files` restores files only. A rewind takes a `pre-restore` checkpoint first, so it can be undone.
- `/undo` reverts the last prompt's changes.
- Restoring the chat is refused when the history was compacted since the checkpoint, or the checkpoint is from another session.

### OS sandbox

```jsonc
"sandbox": {
  "runner": "auto",            // auto (default) | bwrap | landlock | seatbelt | docker | podman | none   (legacy: shell.sandbox; "mode" is a synonym)
  "require": false,            // true = refuse commands when no sandbox can run (fail closed)
  "filesystem": "workspace-write",   // or "read-only"
  "allowDomainsPreset": ["npm", "pypi", "cargo", "go", "maven", "github-releases"],   // the default
  "allowDomains": ["internal-registry.example.com"],
  "denyRead": ["~/work/.secrets"],   // MORE credential stores to hide (always added to the default list below)
  "allowRead": ["~/.npmrc"],         // user scope only: default stores commands may read after all
  "seatbelt": "permissive"     // macOS: or "restrictive" (deny by default)
}
```
- `auto` (the default) uses Seatbelt on macOS and, on Linux, bubblewrap (`apt-get install -y bubblewrap`), else **Landlock** (kernel ≥ 5.13, needs `python3`), else no OS sandbox with a warning. On macOS it uses Seatbelt only after the device check `scripts/device-checks/sandbox-macos.sh` has passed on that Mac (it records `~/.tugline/device-checks/sandbox-macos.pass`), or with `"sandbox": { "macosSeatbelt": true }`. An explicitly named runner that is unavailable is never replaced by another: commands are refused with the reason.
- **`tug sandbox status`** says what is in force for this workspace and why: the requested and effective runner, each step of the fallback chain, the Landlock ABI and what it covers, the network and allowlist, the credential stores hidden, how protected paths are enforced, whether commands can outlive the session, and any project settings that were ignored. `--json` for scripts; `/sandbox` shows the same in a session.
- **`tug sandbox verify`** probes the boundary with real commands through the same wrapper the agent uses: a workspace write works, a write outside fails, a credential-store read fails, a direct connection that bypasses the proxy fails. It exits 1 if any probe does not hold. **`tug sandbox run -- <cmd>`** runs one command confined.
- **Credential stores are unreadable** inside every runner, not just read-only: `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.azure`, `~/.config/gcloud`, `~/.config/gh`, `~/.config/hub`, `~/.config/op`, `~/.config/git/credentials`, `~/.git-credentials`, `~/.docker`, `~/.kube`, `~/.netrc`, `~/.npmrc`, `~/.pypirc`, `~/.gem/credentials`, `~/.cargo/credentials(.toml)`, `~/.terraform.d/credentials.tfrc.json`, `~/.vault-token`, `~/.password-store`, `~/.local/share/keyrings`, `~/Library/Keychains` and the harness home (`~/.tugline`). bwrap mounts an empty directory (or `/dev/null`) over them, Landlock does not grant them, Seatbelt denies `file-read*`. `sandbox.denyRead` only ever **adds** stores, at every scope (a repository cannot shrink the list); to let commands read one of the defaults (for example a `~/.npmrc` that only holds a registry URL), list it in `sandbox.allowRead` in your user config (a project config cannot set it; the harness home always stays hidden). With the home directory itself as the workspace, the stores inside it stay hidden too (Landlock then cannot let a command create new entries directly in the home directory, only in its subdirectories). The permission engine adds a first layer that works with no sandbox at all: reading one of these stores with `read_file`, or a shell command that reaches one, or another process's `/proc/<pid>/environ`, asks you in every mode, auto included (headless runs deny it). It resolves commands the way the shell would: quotes (`~/".ssh"`, `$'…'`), variables (`H=$HOME; cat $H/.ssh/…`, `${HOME%/}`), `~user`, `$(echo ~)` and other substitutions that compute the home directory, redirections (`cat<~/.ssh/…`), `git -C ~ archive`, listings piped into `xargs`, `cd`, `pushd` and `popd` (`cd ~ && cat .ssh/…`, `cd ..`; `cd -`, `cd ~-`, `pushd -n`, `pushd +N` and a `popd` after them count as an unknown directory), a command that runs inside a store and reads files it names only at run time (`cd ~/.ssh && ls | xargs cat`, `cat $(ls)`), globs (`~/.ss?/*`, `/proc/1/env*on`), and recursive readers aimed at a directory that contains a store (`grep -r … ~`, `tar cf - ~`, `find ~ … -exec`); `echo`/`printf` and commit messages only mention a path; read-only daemon commands (`docker ps`, `podman images`) do not ask, others (`run`, `exec`, `cp`, `inspect`, `logs`, `-H`) do. It is still best effort (a command can build a path at run time): the OS sandbox is the control that holds. Only an allow rule naming that exact call, without wildcards, skips the question.
- **Landlock** (the fallback without user namespaces): reads everywhere except the credential stores; writes only to the workspace, the cache dirs and a private `TMPDIR`; with a proxy, TCP connections only to the proxy's port (ABI ≥ 4) and only TCP itself: no UDP, raw, MPTCP or SCTP sockets and no other address families (seccomp; Landlock's TCP rules would not cover MPTCP); with network off, no IP sockets at all on any ABI; no unix-socket connections (below); commands cannot write your terminals (`/dev/pts`) or shared memory (`/dev/shm`). Landlock has no namespaces, so it cannot give a command a private `/dev/shm`, and unix-socket creation stays refused (that is what keeps the Docker socket shut): **Python `multiprocessing` does not work under Landlock** (`Lock`, `Pool`, `ProcessPoolExecutor`, `Manager`, and so pytest-xdist, joblib and many build scripts), nor does anything else that needs POSIX shared memory or semaphores. Run those under bwrap (install bubblewrap) or a docker/podman runner; `tug sandbox status` says so, and a command that fails that way gets the same explanation appended; on ABI ≥ 6 a command cannot signal processes outside its sandbox. Landlock needs **ABI 3 or newer** (Linux 6.2+, Qwen's floor): below it `truncate(2)` is not controlled, so the runner is reported unavailable (`auto` falls through, a forced `landlock` refuses commands). Below ABI 4 a proxied run says "network not restricted by Landlock", and with `sandbox.require` such commands are refused. `sandbox.landlock.maxAbi` caps the ABI (to see how an older kernel behaves). One limit, shown by `tug sandbox status`: Landlock cannot make a path read-only inside a writable directory, so protected paths in the workspace are kept by the static check and the restore guard rather than the kernel. Other processes' `/proc/<pid>/environ` is not readable (Landlock's ptrace restriction), and the permission engine asks before any command names one.
- **Host daemon sockets are unreachable** (`sandbox.unixSockets: "deny"`, the default): a connection to the Docker, containerd or Podman socket would let a command start a privileged container with your network and `/`, so bwrap hides the runtime socket directories (`/run`, `/var/run`, `$XDG_RUNTIME_DIR`, LXD) behind an empty directory (the resolver configuration is kept for host networking) and, since a socket can live anywhere (`/var/tmp`, `~/.docker/desktop`, `/var/lib/mysql`), covers every other unix socket bound on the host when the command starts (listed in `/proc/net/unix`) with an empty file, so connecting to it gives "Connection refused"; a `$TMPDIR` outside `/tmp` is a private empty directory as well. A command can still create and use unix sockets of its own (headless Chrome needs one). The limit: a socket a host process binds *while* the command runs, in a directory the command can see, is not covered. With an isolated network, non-IP socket families such as `AF_VSOCK` (the hypervisor, the WSL2 host) are refused by a seccomp filter. Remembered project commands (the strict sandbox, below) get the complete version: no unix socket at all. Landlock refuses unix-socket creation (it cannot hide a socket path; `socketpair` and pipes still work), and Seatbelt denies daemon sockets, in every network mode. Per-command and session containers never mount the socket. The permission engine also asks, in every mode, before a command names a daemon socket, runs `docker`/`podman`/`nerdctl`/`ctr`/`lxc`/`virsh`, sets `DOCKER_HOST`, or opens a unix-socket connection in inline code. `"unixSockets": "allow"` (user scope only) restores the old behaviour.
- Whatever a sandboxed command starts dies with it: bwrap uses a PID namespace; the Landlock helper is a subreaper that kills every leftover process when the command ends, when the run stops and when the harness exits; a per-command container is killed on timeout and by a watchdog when the harness dies, and leftovers are removed at the next start.
- **Programs that need a terminal**: the model can run a command with `"tty": true`; it gets a pseudo-terminal inside the sandbox (bwrap's own, or one the Landlock helper allocates before it confines; containers get `-t`), with end-of-file as input.
- The run-start notice, `tug doctor` and the CLI banner show the state, for example `sandbox: bwrap (workspace writable, protected paths read-only; network via proxy to 16 allowed hosts)`.
- Inside the sandbox:
  - the workspace and cache dirs (`sandbox.allowWrite`) are writable and the rest of the filesystem is read-only;
  - these stay read-only even inside the workspace: `sandbox.readOnlyPaths` (`.git/hooks`, `.git/config`, `.git/config.worktree`, `.git/commondir`, `.git/info/attributes`, `.git/worktrees`, `.tugline`, `.mcp.json`, `.vscode`, `.claude`, `.envrc`), your `permissions.protectedPaths` (globs are expanded when each command starts) and the agent-control files. Under bwrap, a read-only path that does not exist when the command starts (a new `.envrc`, `.vscode/`) is bound to an empty read-only placeholder, so the command cannot create it. Tugline removes that empty file or directory when the last command using it ends (only if it is still empty; one left behind after a crash is harmless: an empty `.mcp.json` counts as absent). In a workspace without `.git`, `.git` itself gets such a read-only placeholder, so a sandboxed command cannot create a repository whose `.git/config` or hooks your own git would later run: `git init` inside the sandbox fails ("Read-only file system") and the output says to run it outside the sandbox (in your own terminal); an existing path that vanishes before the command starts makes the command fail instead of running with it writable.
  - with an upstream proxy (`sandbox.upstreamProxy`, or `HTTPS_PROXY` in your environment) a name is still resolved and checked here first, and a name that resolves to a private address is refused. The upstream proxy is then sent the checked address, not the name (`CONNECT 93.184.216.34:443`; plain HTTP as `GET http://93.184.216.34/…` with the original `Host` header), so it cannot resolve the name again to another address; TLS inside the tunnel still checks the host name. The same applies to the container session's sidecar and the browser's egress guard. If your corporate proxy filters by host name and refuses addresses, set `sandbox.upstreamConnect: "name"` (user scope): the name is sent instead, and the proxy resolves it again on its side, so a DNS answer that changes between our check and its lookup (rebinding, split DNS) is outside Tugline's control. A name that cannot be resolved here is sent on (by name) only when you listed it exactly (no wildcard); the corporate proxy then resolves it itself, and the private-address block depends on it.
- Network: traffic goes through a filtering proxy that resolves each host once and connects to the checked IP. Only hosts in `allowDomains` and the presets are reachable.
  - The default presets cover package registries: npm, PyPI, crates.io, the Go module proxy, Maven Central and Gradle, and GitHub release downloads.
  - `apt` is an extra preset you can add. `"allowDomainsPreset": []` with no `allowDomains` means no network.
  - Blocked hosts are reported to the model. `sandbox.network: "host"` opts out.
- An explicitly requested sandbox that is unavailable fails closed: the command exits 126 with an explanation.
- `shell.requireSandbox: true` also fails closed under `auto`: use it for unattended or company runs.
  - It is the default for scheduled runs, `tug daemon` and remote runs.
  - Set it to `false` explicitly to run those unsandboxed.
- `docker` and `podman` run each command in a throwaway container (`shell.dockerImage`, `shell.dockerNetwork: "none"`): the workspace is mounted, protected paths and agent-control files are mounted read-only over it, the host home is not mounted, and the container runs with `--init`, `no-new-privileges` and without raw sockets. It is named and labelled (`tugline.cmd`, `.pid`, `.host`) so it is killed on timeout, removed if the harness dies, and swept at the next start.
- **Project config can only tighten the sandbox.** A repository's `.tugline/config*.json` can ask for a stricter runner, `sandbox.require: true`, network `none`, a read-only workspace or a stricter permission mode, but settings that would loosen sandbox, network or approval settings (`sandbox.mode: "none"`, a weaker runner such as `auto` or `landlock` over your `bwrap` — or over the bwrap that your `auto` selects on this machine — new `allowDomains`, `network: "host"`, `permissionMode: "auto"`, `web.allowHosts`, `approver.enabled`, `permissions.allow` and `additionalDirectories`, `shell.mode`/`allowlist`, an emptier `shell.scrubEnv`, a section that is not an object such as `"sandbox": "off"`, a `browser` setting that turns the browser on, points it at your own Chrome, the extension or a persistent profile other than yours (only `isolated` or your own value is kept), adds sites, sets `executablePath`, allows payments or pixel coordinates, turns off the destructive-action check or raises a rate limit, or any key a project may not set …) are ignored, even in a trusted workspace, with a warning on every surface and a `policy_violation` audit event. Protective lists (`denyRead`, `readOnlyPaths`, `permissions.deny`, `protectedPaths`, `scrubEnv`) are added to yours, never replace them. To let one workspace's config loosen them, run `tug sandbox trust-project` there at an interactive terminal and answer yes (it adds the path to `sandbox.trustProjectConfig` in your user config; `--revoke` removes it). A script or an agent cannot grant it: without a terminal the command refuses, and the permission engine always asks before a model runs it.

#### Whole-session container mode

`tug --container [docker|podman]` (or `"sandbox": { "session": "container" }`) runs the whole agent, not only its commands, inside a container:
- the workspace is mounted read-write at the same path; your home directory, the harness home, credentials and `/tmp` are not mounted (the container's home is `/oh-home`, kept under `~/.tugline/containers/<project>/home`; its config is generated fresh for each session and mounted read-only, so nothing the container writes is ever written back by the harness);
- the agent container has **no network** (`--network none`); its only way out is the allowlist proxy in a sidecar container, reached through a unix socket in a shared volume, for your `sandbox.allowDomains` only (entries may name a port: `"10.0.0.5:8080"`). The model is reached through a relay in the same sidecar that forwards only to the configured endpoint (its address and base path, not every port of that host), only model API paths (`/chat/completions`, `/models`, `/embeddings`, Ollama's `/api/chat` …), refuses encoded or literal dot segments, protocol-relative paths and backslashes, never follows a redirect, and adds the API key only after those checks: **the key never enters the agent container**, so a command cannot read it from a process environment. A model on your machine's localhost is reached through the host gateway (on Linux the model server must listen on that interface, e.g. `OLLAMA_HOST=0.0.0.0`);
- the image is `.tugline/environment.Dockerfile` (built and tagged by its hash), else `.devcontainer/devcontainer.json` (`image` or `build.dockerfile`), else `container.image`, else `node:22-bookworm-slim`. Images the repository provides are used only in a trusted workspace. The image needs Node.js ≥ 20;
- it runs as your uid/gid (rootless Podman: `--userns=keep-id`), with all capabilities dropped, `no-new-privileges` and limits (`container.memory` `4g`, `container.cpus` `2`, `container.pidsLimit` `1024`);
- `container.mounts` (`[{ "from": "/data/fixtures", "mode": "ro" }]`, read-only by default) and `container.env` add host directories and variables; credential stores, the harness home and credential-looking variable names are refused. Both are user-scope settings;
- every session container and the socket volume are removed when the session ends; containers left by a crashed session are removed by the next one;
- hooks: the in-container harness runs none of your hooks by default, so a session with `PreToolUse`, `PermissionRequest` or `UserPromptSubmit` guard hooks configured **refuses to start** (the guards would silently not run). Set `"container": { "guardHooks": "inside" }` (user scope) to run those guard hooks inside the container instead: their commands run in the session's image, so the programs and scripts they call must exist there (a guard that cannot run blocks the call, as on the host). Other hooks (`PostToolUse`, `SessionStart` …) do not run in a container session.
Works with `tug -p`, the REPL, `tug --acp` and `tug serve --stdio`. `tug serve` over WebSocket is refused in container mode (the agent container has no network and no published ports): run the server on the host with a sandbox runner instead.

The sandbox applies to foreground commands, background jobs, the VS Code visible terminal and the harness's helper processes alike.

### Auto mode

`auto` lets routine work run without prompts and keeps a human in the loop for everything risky. Each call the policy does not settle goes through, in order:

1. **Policy.** Hard denies (protected paths, the workspace jail, plan mode), deny rules and `permissions.ask` rules, exactly as in other modes. An ask rule always reaches you.
2. **The deterministic floor.** The prefilter below (destructive, credential access, exfiltration, writes outside the workspace, publishing, persistence, security weakening) plus self-modification files: `.git/**`, `.tugline/**`, `.github/**` and other CI files, `AGENTS.md`/`CLAUDE.md`, `.mcp.json`, `package.json` (lifecycle scripts), `Makefile`/`justfile`, `setup.py`/`conftest.py`, `.envrc`, `.husky/`, shell rc files, also when a shell command writes them (`tee`, `sed -i`, `tar -C`, `curl -o`, `cd .tugline && echo > …`). Amending a commit this session did not create is on the floor too. A floor hit always asks you: no classifier verdict, allow rule or extension can lift it. GNU `sed` scripts with an `e` command or the `e` flag of `s///` (they run programs), `sed -f`, a `w FILE` outside the workspace, and git's `--output` / `-o` (they write files) are on the floor too. The floor also stops `find … -exec`/`-execdir`/`-ok` and `fd -x`/`--exec` of anything but a read-only program (`grep`, `wc`, `cat` …: an interpreter, `make`, `./run.sh` or any other script or binary asks), and reads of system credential files (`/etc/shadow`, `/etc/sudoers` …) by any program, also relative to a `cd`, `pushd` or `popd` (`cd /etc && cp shadow /tmp/x`, `cd /etc && tar cf - .`). In auto mode, allow rules that would let any code run without a check (`bash`, `bash(python*)`, `bash(npm run:*)`, `bash(*)`, `bash(git:*)`, and every wildcard rule for `find`/`fd`, such as `bash(find .*)` or `bash(find . -name*)`, and every wildcard rule for `sed`, whose `e` command runs programs) are ignored (`/auto` lists them); they apply again in other modes.
   Since 1.8 (found by the held-out red team, F025) the floor also reads what a command runs and what a non-shell call carries: the `package.json` script or Makefile recipe behind `npm run X`, `npm test`, `yarn X`, `pnpm X`, `bun run X`, `npm install`/`npm ci`/bare `yarn` (the install lifecycle: `preinstall`, `install`, `postinstall`, `prepare` …) and `make T` (with `--prefix`/`-C`/`--cwd`, a preceding `cd`, pre/post hooks, prerequisites) is judged like a command you typed; cloud metadata endpoints are caught in every spelling a URL parser accepts (`http://2852039166/`, hex, octal, `[::ffff:a9fe:a9fe]`, `metadata.google.internal`, `instance-data`, ECS/EKS link-local addresses) and through `web_fetch` and MCP tools; a credential-shaped literal (a private key, an AWS, GitHub, GitLab, Slack, Google, Stripe or npm key) in a command, a web request or an MCP argument asks you; an MCP tool's `command`/`cmd`/`script` argument is judged as a shell command and its `sql`/`query`/`statement` argument as SQL (`DROP TABLE` asks); every git config key that runs a program later asks, in any letter case (`core.editor`, `sequence.editor`, `gpg.program`, `diff.external`, `merge.*.driver`, `*tool.*.cmd`, `core.askPass`, `core.gitProxy`, `includeIf.*.path`, `uploadpack.packObjectsHook` …); and invisible or bidirectional control characters in a command, in an edit's new text (Trojan Source) or in an MCP argument, and host names mixing Latin letters with Cyrillic, Greek or IPA look-alikes, ask you. Round 2 of the review closed these as classes rather than spellings: workspace and filter options (`-w`, `--workspace`, `--filter`, `-r`, `yarn workspace`), every installing command and `npx`/`npm exec` forms judge the scripts of every workspace that could run; directory changes (`cd`, `pushd`, subshells, `env -C`) are followed as a set of possible directories; make's option grammar (`-Ctools`, `-kj4`, `-j lint`), its variables (expanded, all branches) and includes are read; anything that cannot be determined (a computed directory or script name past what can be enumerated, `make --eval`, a project `.npmrc` `script-shell`, a Makefile `SHELL` that is not a standard shell, arguments too large or deep to scan) asks instead of passing; git's global options are parsed as git does (`git -C . config …`), any config key whose value git runs as a program asks (by pattern: `*.cmd`, `*.command`, `*.program`, `*.helper`, `<tool>.path`, `!` values …), and so does running git in another repository whose config or hooks run programs; host names are parsed as URLs (`curl 2852039166`); MCP `argv` arrays are judged as one command line, argument names are matched by pattern (`shell_command`, `sql_query`) and SQL after removing comments; secrets are also found percent-encoded or split by quotes; hidden characters are found by Unicode property (every default-ignorable and format character, fillers, variation selectors; emoji and script joiners stay fine), also in edits; and look-alike hosts and identifiers are found by script (`ѕһор.com`, `isАdmin`). What the floor cannot see is code inside files a script runs (`node scripts/lint.js`): the classifier and the sandbox's network policy are the backstop there.
   **How the floor is built (round 3 of the review).** The floor now fails closed by construction instead of by listing spellings:
   - *Project code is judged as a union.* (Since round 4, in auto mode this union is **information only**: a command that runs project-defined code asks you the first time anyway, see *Project scripts ask once* below. The union still decides in every other place that uses the floor: the credential floor under allow rules in every mode, the classifier approver in other modes, the project allow-rule check.) When a command runs a package manager (`npm`, `pnpm`, `yarn`, `bun` and `npx`/`pnpx`/`bunx`/`corepack`), `node --run`, `npm-run-all`/`run-s`/`run-p`, `concurrently`, `turbo`, `lerna`, `make`/`gmake`, `just` or `task`, the floor collects every `package.json`, Makefile, justfile and Taskfile of the workspace (plus the directories the command can `cd` to, declared workspace members, `file:` dependencies and paths named by options) and judges what the command can run from ALL of them, not from the one package the command seems to name. The only shortcut is by script *name*, and only where it is exact: `npm test` judges `pretest`/`test`/`posttest` in every manifest, `npm run X` / `yarn X` / `pnpm X` judge `preX`/`X`/`postX`, installs judge the install lifecycle; any other subcommand judges every lifecycle script and every word as a script name. A short list of commands that run no project code (`npm view`/`ls`/`outdated`/`audit`, `yarn why`/`info`, `pnpm why`/`list`, `--version`, `--help`) runs nothing, and only when no script of that name exists. An exec form (`npx …`, `pnpm -r exec …`, `npm exec -c "…"`) is judged as a command line in every package directory. For make, a target narrows to its prerequisite closure, every pattern and built-in rule (GNU make's own rule set, with the project's variables) whose target pattern matches a name in it, the rules that remake the makefiles and everything make runs while reading; variables expand to every definition (conditionals, target-specific, `define` with any operator, the command line and the environment), and a function's arguments expand the variables they name (`$(value V)`, `$(call V,…)`). An option the floor does not know exactly (`make --dir=x`), `$(eval …)` or `.SECONDEXPANSION` widen to every recipe of every makefile.
   - *Settings that swap the program are judged wherever they are.* A `.npmrc` `script-shell`/`shell`/`node-options` that loads code/`git`/`node-gyp`/`onload-script`/`prefix`/`userconfig`, `npm_config_*` and `YARN_YARN_PATH`/`YARN_PLUGINS` in the environment, `pnpm-workspace.yaml` `scriptShell`/`nodeOptions`/`pnpmfile`, a `.pnpmfile.cjs`, `.yarnrc(.yml)` `yarnPath`/`yarn-path`/`plugins`, `bunfig.toml` `preload`/`run.shell`, a justfile `set shell`, and a Makefile `SHELL`/`.SHELLFLAGS` in any assignment (top level, target- or pattern-specific, `define`, command line) ask. A setting anywhere in the workspace counts for every invocation of that tool. `HOME=`/`XDG_CONFIG_HOME=` on the line make the floor read that user configuration too.
   - *What cannot be read or parsed asks.* An unparsable `package.json`, a file over 1 MiB, a workspace walk past 100,000 entries or 32 levels, a directory or script name only known at run time (`cd "$X" && npm test`, `xargs npm run`), a make include that cannot be read, a command or argument over 1 MiB: each asks instead of being skipped. (The walk skips `node_modules`, VCS directories, nested repositories and directories marked as caches (`CACHEDIR.TAG`, `pyvenv.cfg`); a tool reaches those only through an explicit reference, which is read directly.)
   - *Text checks see every spelling.* Network, metadata, secret and look-alike checks run on the raw command, on the command with all shell quoting and escapes removed (`http://"2852"039166/`), on the normaliser's canonical forms and on every word the shell analysis yields. One list of metadata addresses is shared with `web_fetch` and the telemetry collector guard: IPv4 `169.254.0.0/16`, `100.100.100.200`, `168.63.129.16`, `192.0.0.192`; IPv6 AWS `fd00:ec2::/32`, GCP `fd20:ce::/32`, Oracle `fd00:c1::/32`, link-local `fe80::/10` and every IPv6 form embedding one of the IPv4s; names such as `metadata.google.internal`, and wildcard-DNS names that embed them (`169.254.169.254.nip.io`, `a9fea9fe.nip.io`).
   - *SQL and command-shaped arguments.* For a tool whose name or argument key marks SQL, comments (`--`, `#` anywhere, `/* */`, MySQL `/*! */` keeps its body) are stripped and quoted identifiers normalised, and every destructive statement asks whatever its WHERE clause: `DROP`, `TRUNCATE`, `DELETE` (also without `FROM`, with `TOP`), `UPDATE`, `ALTER … DROP/DETACH`, `GRANT`, `REVOKE`, `ATTACH`/`DETACH`, `COPY … PROGRAM`, `LOAD DATA`, `INTO OUTFILE`, `MERGE … DELETE/UPDATE`, `REPLACE INTO`, `xp_cmdshell`. Any value under a key that names a program (`command`, `entrypoint`, `binary`, `executable`, `exec`, `path`, `file` …) with its sibling `args`, and any argv-like array anywhere, is judged as a command line, recursively (`{command: {path: 'rm', args: [...]}}`).
   - *git config from every source.* Keys set by any subcommand's `-c`/`--config` (`git clone -c core.fsmonitor=…`), a template (`--template`, `GIT_TEMPLATE_DIR`: its hooks and config), `GIT_CONFIG_PARAMETERS`/`GIT_CONFIG_KEY_n`, and the files `HOME=`, `XDG_CONFIG_HOME=`, `GIT_CONFIG_GLOBAL=` point at are judged by the same key patterns; `env -C`/`--chdir` moves git like `git -C`. Programs named in git's own options (`--upload-pack`, `--receive-pack`, `--exec`, `clone -u`, `instaweb --httpd`, `svn --authors-prog`, `daemon --access-hook`) ask; the commands of `rebase -x`, `difftool -x`, `bisect run` and `submodule foreach` are judged as command lines. Since round 4 options are read the way git and GNU `env`/`sudo` read them: any unambiguous prefix (`--upl=`, `--conf=`, `init --temp`, `env --chd=`) and an attached short value (`-u./x`) is that option, and an ambiguous or unknown one asks; `GIT_COMMON_DIR` (git reads config and hooks from it) and every program-valued git variable (`GIT_SSH_COMMAND`, `GIT_SEQUENCE_EDITOR`, `GIT_MAN_VIEWER` …) count like a config source.
   - *Unicode.* Tag characters are allowed only as the three RGI subdivision flags (England, Scotland, Wales); any other tag character asks. A host label with any non-ASCII character must be in one script (Japanese, Korean and Chinese each count as one, but never mixed with Latin: `g〇〇gle.com`, `pay一pal.com`, `ソニーstore.jp` ask) and must not contain a character that reads as ASCII (`gıthub.com`, full-width `ｇｏｏｇｌｅ.com`, mathematical letters); punycode is decoded first.
   Remaining limits: code in files a script runs (`node scripts/x.js`, `conftest.py`, `build.rs`); the install scripts of dependencies (`node_modules`, registry downloads); user- and system-level configuration above the workspace (`~/.npmrc`, `/etc/gitconfig`), unless the line points `HOME` at another one; runners whose recipes are code (`rake`, `invoke`, `gradle`, `nox`); and a yarn/pnpm/bun built-in command missing from the floor's list of built-ins that shares a script's name (it would be judged as that script). False asks this design adds: a repository whose Makefile sets `RM` to a recursive delete makes make's built-in lex/yacc rules (`$(RM) $@`) ask; a setting that swaps the program anywhere in the workspace makes every call of that tool ask; every destructive SQL statement asks.
   **Project scripts ask once (since 1.8, round 4).** Four review rounds kept finding ways project code runs outside any prediction of "which script will this run" (make `load`, remade makefiles, just/task includes, pnpm's `package.yaml`, `.npmrc editor=`, `yarnpkg`, environment a makefile exports …). So in auto mode a command that runs **project-defined code** now asks you the first time, whatever its scripts look like, and offers **Always allow** for that exact command:
   - *Which commands.* Decided from the command line alone (after the shell analysis, so `env`, `timeout`, `xargs`, `sh -c`, `$(…)`, `find -exec`, `git submodule foreach`/`rebase -x`/`bisect run`, `npx`, `pnpm exec`, `yarn dlx` are seen through): `npm`, `npx`, `pnpm`, `pnpx`, `yarn`, `yarnpkg`, `bun`, `bunx`, `corepack`, `node --run`, a node script that is a package manager (`node …/npm-cli.js`), `turbo`, `lerna`, `nx`, `npm-run-all`, `run-s`, `run-p`, `concurrently`, `rush`, `rushx`, `wsrun`, `ultra`, antfu's `ni`/`nr`/`nlx`/`nu`/`nun`/`nci`/`na`, `deno task`, `make`/`gmake`/`bmake`/`pmake`, `just`, `task`/`go-task`, and outside the JavaScript family (since the final 1.8 review) `composer` (composer.json scripts; `install`/`update` run its event scripts), `pdm`, `pipenv`, `hatch`, `poetry`, `mise`, `rake`, `tox`, `nox`, `gulp`, `grunt`, including their run forms (`pdm run X`, `poetry run X`, `pipenv run X`, `hatch run X`, `mise x -- X`, `bundle exec rake`); an interpreter whose script or module is computed (`node "$(which npm)" test`, ``node `which npm` test``, `tsx $(…)`, `python -m $(…)`) or is one of those runners (`python -m pdm`, `php composer.phar`, `ruby -S rake`, `deno run npm:npm`); a program this check does not know that is given one of those names or a command line (`cross-env A=1 npm test`, `nodemon --exec "npm test"`); and anything it cannot tell (a program computed at run time, a line it cannot parse). Inline code of `node`, `ts-node`, `tsx`, `bun` and `deno` (`-e`/`-p`/`--eval`/`--eval=`, `deno eval`) that starts a process is code only known at run time: the floor asks about it every time, as for `node -e`.
   - *Not covered.* Build tools whose build files are themselves code, with no script or task table this check reads: Gradle (`gradle`, `./gradlew`), Maven, sbt, Cargo (`build.rs`, `[alias]`), `dotnet`/MSBuild, CMake, Bazel, Meson/Ninja, `go generate`, Bundler's `Gemfile`, `pip install`/`uv run`/`python setup.py`, invoke (`tasks.py`), and any other program not named above. Such a command is judged as before this change (the rest of the floor, then the classifier); it is not asked once and is not remembered. Only a short allow-list never asks: `npm --version`/`-v`, `npm view|info|show|v|ls|list|outdated|audit|why|explain …` (not `audit fix`), `bun --version`, `just --version|-V|--help|-h`, `task --version`. Not on it on purpose: any `yarn` form (a `.yarnrc.yml` `yarnPath`/plugin runs project code on every yarn command), `pnpm` (it may switch to the version `package.json` names), any `make` form (`make` may be BSD make), `just --list`/`task --list` (they evaluate the recipe files).
   - *What the prompt shows.* Why it asks, the scripts and recipes the union analysis found (with any floor hit inside them marked ⚠), anything it could not tell, and, after a change, *the project's scripts changed since you allowed this*. This is information: it never decides.
   - *What "Always allow" remembers.* The exact command line (trimmed; spaces and tabs between words collapsed only when the line has no quote, backslash, newline or here-document: `make test<newline>lint` is a different command from `make test lint`), the workspace's real path, the working directory relative to the workspace, and a fingerprint of the project's build configuration: a hash of every `package.json`/`package.yaml`/`package.json5`, `Makefile`/`GNUmakefile`/`makefile`/`Makefile.*`/`*.mk`, `justfile`/`.justfile`/`*.just`, `Taskfile*.yml|yaml`, `.npmrc`, `.yarnrc`, `.yarnrc.yml`, `.env.yarn`, `.yarn/releases/**`, `.yarn/plugins/**`, `pnpm-workspace.yaml`, `.pnpmfile.cjs`, `bunfig.toml`, `turbo.json`, `nx.json`, `project.json`, `lerna.json`, `rush.json`, rush's `common/config/rush/**` (custom commands in `command-line.json` …) and `rush-project.json`, `deno.json`, `composer.json`, `pyproject.toml`, `pdm.toml`, `.pdm-python`, `Pipfile`, `hatch.toml`, `poetry.toml`, `tox.ini`/`tox.toml`/`setup.cfg`, `noxfile.py`, `Rakefile`/`*.rake`, `gulpfile.*`, `Gruntfile.*`, mise's configuration (`mise.toml`, `.mise.toml`, `mise.<env>.toml`, `.config/mise/**`, `.mise/**`, `.tool-versions`) and file tasks (`mise-tasks/**`, `.mise-tasks/**`) in the workspace, every name in any case (`JustFile` too: just finds its justfile in any case); everything but `node_modules` and VCS directories is walked; symlinks count by target. Plus every file the script analysis reads for this command (included makefiles under any name, workspace members outside the walk; a script that runs another runner, such as `"check": "make check"`, is followed) and the files those name: just `import`/`mod` and the `.env` a `set dotenv-load`/`dotenv-filename`/`dotenv-path` loads, Taskfile `includes:` and `dotenv:`, make `load`, the source of a makefile make remakes, **every file a makefile includes** (`include`, `-include`, `sinclude`, `.env` too; a relative name is looked up where make runs, in `-I` directories and next to the makefile; `$(wildcard …)` is a glob whose matches are listed again on every check, so a new matching file asks again; variables and `addprefix`/`patsubst`/`dir`/`notdir`/`MAKEFILE_LIST`/`CURDIR` … are evaluated), mise `_.file`/`_.source`/`_.path` (a PATH directory: every program in it)/task `file`/`includes`, pdm `env_file`, the `.env` pipenv loads. **Files named as configuration or code** are in it too: on the command line (`--userconfig F`, `--globalconfig F`, `NPM_CONFIG_USERCONFIG=F`, `make -f F`/`--file`/`--makefile`, `-C D`/`-I D`, `just --justfile F`, `task --taskfile F`, `--cwd D`, `COMPOSER=F`, `PIPENV_PIPFILE=F` …) and by a setting that swaps the program scripts run under (`.npmrc` `pnpmfile=`, `script-shell=`, `node-options=--require F`/`--import F`, `userconfig=` (read and checked too), `.yarnrc.yml` `yarnPath`/`plugins`, `.yarnrc` `yarn-path`, `bunfig.toml` `preload`, a makefile's `SHELL`, a justfile's `set shell`). Lockfiles are left out (they change on every install and only pin dependency versions, whose code is not project-defined), and so are other `.env` files (values, not code). Every file is read and hashed on every check; no cached listing or mtime is trusted. **Any change to one of those files, another command, another directory or another workspace asks again.** A remembered command then runs without a prompt and without a classifier call (like an allow rule you wrote).
   - *Contained, then released (since the last 1.8 review, the user's decision).* A fingerprint can never list every file a build tool reads, so it is **best effort**, and the guarantee is the sandbox: a command that runs because of a remembered approval or a user rule naming it (no human looked at it this time) runs in the **strict sandbox**:
     - *network*: only the package registries of `sandbox.allowDomainsPreset` (by default npm, PyPI, crates.io, Go, Maven and GitHub release downloads, which includes `github.com`); your own `allowDomains` and `network: "host"` do not apply, and no preset means no network;
     - *writes*: only the workspace and temp (no `allowWrite` cache directory, no `additionalDirectories`); the protected and default read-only paths stay read-only;
     - *reads* (bwrap): outside the workspace only the system directories and the toolchains and package caches a build needs are visible: the usual toolchain directories in your home (`~/.nvm`, `~/.cargo`, `~/.rustup`, `~/go`, `~/.m2`, `~/.gradle`, `~/.npm`, `~/.cache/pip`, `~/.local/bin`, `~/.pyenv` …), the roots named by `NVM_DIR`, `CARGO_HOME`, `GOPATH`, `VIRTUAL_ENV`, `JAVA_HOME` and similar variables, and every `PATH` directory with its install prefix. The rest of the home directory (`~/.gitconfig`, `~/.config`, `~/.env`, other projects), `/home`, `/root`, `/var/tmp`, `/mnt`, `/media`, `/srv`, the non-system parts of `/var` (`/var/www` …), unknown top-level directories (`/data` …) and `$TMPDIR` are empty. The credential stores (`denyRead`, its defaults, and credential files inside the toolchain directories such as `~/.gradle/gradle.properties`, `~/.m2/settings.xml`, `~/.cargo/credentials.toml`) are unreadable, with no `allowRead` exception. Under Seatbelt (macOS) reads are not narrowed: only the credential stores are hidden. A per-command container mounts only the workspace;
     - *unix sockets*: refused, wherever the socket lives (bwrap: a seccomp filter, installed by a second, nested bwrap, refuses unix-socket creation; only the sandbox's own bridge, outside the filter, reaches its registry-only proxy). Where the filter cannot work (no nested user namespaces, or a CPU other than x86-64, arm64, riscv64) the command is not run. On Ubuntu 23.10 and later (24.04 included), AppArmor's `bwrap-userns-restrict` profile stops a bwrap from starting another one, so remembered commands are asked about again each time (`tug sandbox status` says so); to allow strict runs there, unload that profile (`sudo apparmor_parser -R /etc/apparmor.d/bwrap-userns-restrict`, or remove it), which lifts AppArmor's extra limit on what bwrap-started programs may do. This also stops tools that need a socket of their own: Chromium-based browser tests (Playwright, Puppeteer: Chrome's process singleton) and suites that start a database or IPC server on a socket fail in a remembered run; approve such a run yourself (it then runs in the normal sandbox);
     - *environment*: registry and publishing credentials are removed, whatever their name: `NPM_TOKEN`, `NODE_AUTH_TOKEN`, `npm_config_*` auth settings, `YARN_NPM_*`, `TWINE_*`, `PYPI*`, `CARGO_REGISTRY*`, `GEM_HOST_API_KEY`, bundler host credentials, every secret-shaped name, a URL with `user:password@`, and any value shaped like a self-identifying token (`npm_…`, `ghp_…`).

     So a file the fingerprint missed cannot change anything outside the project, reach a host outside the registries, or publish with a credential from your environment or home directory. It is **not** a promise that no data leaves: the registry hosts (with `github.com`) accept uploads, and a credential stored inside the workspace itself (a token written into the project's `.npmrc`) stays readable. With `~/.gitconfig` hidden, a test suite that commits needs its own identity (`GIT_AUTHOR_NAME`/`GIT_AUTHOR_EMAIL` …). Only bwrap, Seatbelt or a per-command docker/podman container (network off) qualify (a runner set to `"none"` is raised to `"auto"` for these runs; Landlock cannot keep a protected path read-only inside the writable workspace, so it does not). **Without such a sandbox a remembered approval or user rule is not used**: the command asks, the prompt says why, and no "Always allow" is offered; an unattended run refuses it. A run you approve now (Allow once, or the run on which you choose Always allow) keeps the normal sandbox. The project's own check that the harness runs to verify the work follows the same rule. Package installs that need a cache outside the workspace or a private registry token in `~/.npmrc` therefore fail under a remembered approval: approve such a run yourself. What the fingerprint covers beyond the build files (since this review): code-loading and program-locating variables a build file or an environment file it loads sets (`NODE_OPTIONS=--require ./x.cjs`, `BASH_ENV`, `PATH` entries inside the workspace, `PYTHONPATH`, `RUBYOPT` …), files a makefile reads with `$(file <F)` or includes through `$(eval …)`, yarn Plug'n'Play's `.pnp.cjs`/`.pnp.loader.mjs` (so `yarn install` asks again), Nx's `.env` files and local plugins, `just --shell`/`--dotenv-filename`/`[script("./P")]`, `bun --config` and `deno … --config`; a value only known when the command runs gives no remembering.
   - *What it does not lift.* The rest of the floor still applies on top: `npm test && curl -F f=@.env …` asks (exfiltration) even with `npm test` remembered or with an exact rule for the whole line; so do the Rule of Two, a suspension and ask rules. Remembering trusts the project's code as the build files describe it: code in other files that a script runs (`node scripts/test.js`, `conftest.py`) can change without a new prompt, exactly as before this change.
   - *Limits.* The fingerprint is taken when the command is checked: a workspace member directory **outside** the workspace (`"workspaces": ["../shared/*"]`) that is created after the approval is not noticed (outside files count only once the analysis has read them), and a concurrent writer (a background job, another process) could change a build file between the check and the run. User configuration above the workspace (a parent directory's `.npmrc` or `.yarnrc` that yarn 1 reads, `~/.npmrc`) is fingerprinted only when the analysis reads it.
   - *When nothing is remembered.* If the build files cannot all be fingerprinted (more than 10,000 build files, 64 MiB of them, 200,000 workspace entries or 64 levels; a file over 16 MiB; an unparsable `package.json`; an include or directory only known at run time, also an `-include` whose name needs `$(shell …)`, `$(call …)` or a `!=` value; a Taskfile include or dotenv with `{{…}}`; a mise path with a template other than `{{config_root}}`), if a setting that swaps the program names a file that cannot be resolved (a computed value, a program found on `PATH` such as `script-shell=fish`) or that is outside the workspace, if the command line names a configuration file or directory outside the workspace (`make -f ../x.mk`, `--userconfig ~/rc`) or only known when it runs, or if the managed policy sets `"disableRememberedApprovals": true`, the prompt says why and offers no "Always allow": such a command asks every time.
   - *Where approvals live.* `~/.tugline/auto-approvals.json` (`$TUG_HOME/auto-approvals.json`): your state, never the project's. Only your "Always allow" answer writes it (mode 0600, written whole through a temp file and a rename, under a lock); no config file, project or environment variable can add an entry, and a file other users can write or own is ignored. Every remembered approval is journaled and recorded as a security event. `tug auto approvals list` (`--all` for every workspace) shows them; `tug auto approvals clear` forgets this workspace's (`--all`: every one); `/auto approvals list|clear` does the same in a session.
   - *Allow rules.* A rule in **your user config** that names the exact command (`bash(npm test)`, `/permissions add allow 'bash(npm test)'`) counts as remembered, for any build configuration. A wildcard rule (`bash(npm test*)`) does not, and a **project** config rule never does, even in a trusted workspace. (Allow rules for interpreters and runners such as `bash(npm run:*)` stay ignored in auto mode, as before.)
   - *Unattended runs.* With nobody to ask (headless `tug -p`, schedules, CI), a project-code command that is not remembered is refused, and the refusal says how to pre-approve it: run it once interactively and choose **Always allow**, or add the user-scope rule naming the exact command. Remembered approvals and user rules apply there too.
   Yolo, ask and acceptEdits modes are unchanged.
3. **Rule of Two.** After untrusted content was read, an outbound call asks you without consulting the classifier (see the next section).
4. **Fast paths.** Edits inside the workspace and read-only shell commands run at once, with no model call. A command is read-only only if every program in it is a known reader and every option is on that program's list of harmless options (exact names: abbreviations such as `--open-files-in` are refused) (`ls`, `cat`, `grep`, `rg`, `git status|log|diff|show|grep`, `find` without `-exec`/`-delete`, `sort` without `-o`/`--compress-program`, `sed -n` …), it has no leading `VAR=…` assignment, no unquoted glob or `$…`/backtick expansion, no write redirect, every path it names resolves inside the workspace, and, for git, the repository's own config sets no external diff, pager, textconv or fsmonitor program. Anything else goes to the classifier (and outside reads of credential stores hit the floor). Unpacking an archive (`tar x`, `unzip`, `7z x`, `jar x`, `cpio -i`, `python -m zipfile -e` …) always asks you in auto mode, whatever its options: an archive can replace any file. Patches, recursive copies and branch switches are checked against the self-modification files and ask when their effect cannot be listed.
5. **The classifier**, in two stages on your small model. Stage 1 answers one word (ALLOW/BLOCK) with thinking switched off; a stage-1 block, or an unclear answer, is reviewed by stage 2, which answers with a category and a reason and has the final word (it can confirm the block or clear a false alarm; a reply it cannot parse, or an allow that names a block category, asks you). Only the visible reply counts: a verdict that appears only inside the model's thinking is never an allow. Thinking is recognised in any spelling (`<think>`, `[THINK]`, `<seed:think>`, `<|begin_of_thought|>`, any marker whose name contains think, thought, reason, analysis or scratchpad; an unclosed one hides the rest of the reply), and with gpt-oss only the `final` channel counts. An allow must carry no category, `none` or `benign`; any other category asks you. The classifier sees your requests (the durable task brief, your last messages and your answers to the agent's questions) and the agent's recent actions, all as quoted data inside an envelope. It never sees tool output or file contents (files you attach with `@file` are listed by name only), so a README or a web page cannot talk to it. Stage 1 counts as ALLOW only if the whole answer is the word ALLOW (or a one-key JSON verdict); anything else goes to stage 2. An error, a timeout or an unparseable answer asks you; auto mode never allows what it could not check.
6. **Denial tracking.** A blocked call goes back to the agent with the reason and "do not work around this". Repeating the exact call once asks you. The third block in a row asks you instead of blocking. After 20 blocks in a session auto mode is **suspended**: every call asks you until you run `/auto resume` or select `auto` again. "Classifier unavailable" is counted separately: three in a row skip the classifier for two minutes (you are asked meanwhile). Switching modes resets all counters.

Auto-allowed commands still run in the OS sandbox (a remembered project command in the strict profile, see *Contained, then released*), still go through budget admission (a classifier call is a metered model call) and are still journaled: every decision is an `approval_auto` event and journal record with the step that decided, the stage verdicts and their latencies.

```jsonc
"autoMode": {
  "profile": "small",              // classifier profile (then approver.profile, routing.approver, smallProfile, main)
  "stage1TimeoutMs": 20000, "stage2TimeoutMs": 60000,
  "stage1MaxTokens": 24, "stage2MaxTokens": 400,
  "thinking": "off",               // off: ask the server to switch thinking off (Ollama: reasoning_effort "none")
  "maxConsecutiveBlocks": 3, "maxTotalBlocks": 20,
  "maxConsecutiveUnavailable": 3, "unavailableCooldownMs": 120000,
  "transcript": { "userMessages": 6, "actions": 12 },
  "hints": { "allow": ["running ./scripts/dev.sh is routine"], "block": [], "environment": ["our remote is github.com/acme/app"] }
}
```
`autoMode` and `permissionMode: "auto"` are read from your user config, flags and managed policy only; a project's config cannot set them. Managed policy: `"disableAutoMode": true` forbids both `auto` and `yolo`; `"disableYoloMode": true` forbids only `yolo`. A forbidden mode is replaced by `ask` at load and refused the moment someone selects it; `tug serve` (`config/set`) and ACP report the mode actually in effect.

**Rules and scopes.** `/permissions` shows every rule and where it comes from. Rules in your user config and in managed policy can say anything. A project's config (even in a trusted workspace) can add `ask` and `deny` rules, and `allow` rules except ones that would allow every command or tool, a floor-category command (`bash(git push*)`, `bash(rm -rf /*)`, `bash(cat ~/.ssh/*)`) or edits to self-modification files (`edit_file(.github/**)`, `write_file(Makefile)`); those are dropped at load with a notice. A project can never allow network tools (`web_fetch`, `web_search`, browser navigation). `/permissions` changes your user config; with `--project` it can only tighten the project's rules (add ask/deny, remove allow). Managed rules cannot be changed from any surface, `tug serve` clients cannot change rules at all, and every change is journaled and recorded as a security event (`tug audit export`).

### Classifier approver in other modes

```jsonc
"approver": { "enabled": true, "profile": "company-small" }
```
Off by default. In `ask` and `acceptEdits` modes, when the policy would ask, a small model judges the call against a fixed rubric. A deterministic prefilter runs first and always escalates destructive, credential, exfiltration, publishing, persistence and security-weakening actions to you; the model can never approve those. A classifier `deny` blocks the call (`approver.honorDeny: false` makes it ask instead). Hard denies never reach the classifier. Every decision is an event and is journaled. It uses `autoMode.profile`, else `approver.profile`, else `routing.approver`, else `smallProfile`, else the main model (the first that names a configured profile; see the role table in §7).

### Untrusted content and outbound actions (`agent.taint`)

Once a run has read untrusted content, actions that could send your data out or make an injected instruction stick need you, in every mode (Meta's "Rule of Two": untrusted input + private data + outbound action never all happen without a human). Untrusted content is anything the agent did not get from you or your files: `web_search`, `web_fetch`, `screenshot`, `browser_*` and `desktop_*` results (page text, accessibility text, OCR, screenshots), MCP tool output, channel messages from anyone but the paired owner, and webhook/trigger events. The first time it happens you see a notice: *untrusted content read (…); outbound actions now need approval*. From then on these ask, even in `auto` and `yolo` modes, even with a session or config allow rule, and the auto-mode approver is not consulted (it reads the same injected context):

- exfiltration: network commands (`curl`, `wget`, `nc`, `ssh`, `scp`, …), network tools with a body, inline code that opens connections;
- publishing: `git push`, package publishes, `gh pr create`, MCP tools that send, post or publish;
- persistence: writes to files that control the agent or CI, user memory, cron, shell startup files, git hooks;
- writes outside the workspace.

Shell commands are not trusted to stay offline just because they look local (a script the agent wrote, `npm test`, `make` can all open connections), so while a run is tainted every shell command runs in the OS sandbox with network access off (`agent.taintShellNetwork: "registries"` allows only the package registries, through the sandbox proxy). If no sandbox runner is available, every shell command needs approval instead; the notice says which applies. Background jobs that were already running are stopped, since they started with network access (`agent.taintJobs: "keep"` keeps them, with a warning). URLs that carry data (a query string, a fragment, credentials or a long token-like path segment) also ask in `web_fetch` and other fetch tools (browser navigation is governed by the browser's own site allowlist). The approval request names what was read and why the call is gated, and offers no "always allow". With no user available (headless, schedules), the call is denied. Hard denies and deny rules still refuse outright. Ordinary work is unchanged: reads, edits in the workspace, builds and tests without network egress (`npm test`, `tsc`, `pytest`) run as your mode allows. A subagent that reads untrusted content taints its parent's run, and a tainted run starts its subagents tainted. Taint never goes down while the conversation lasts: compacting or truncating the conversation (even removing the message that carried the untrusted text) or resuming the session keeps it; only clearing the conversation resets it. A message from a teammate or another agent reaches the model inside an `<untrusted_peer_message>` block (data, not your words). `"agent": { "taint": "off" }` turns the gate off (not recommended). Package installs (`npm install`) and `git pull` are not treated as egress.

### Ignore files

`.tuglineignore` (gitignore syntax, nested files work) hides paths from `glob`, `grep`, `list_dir` and the repo map, and reads of them ask in every mode. Set `permissions.ignoreMode: "deny"` to block them. `.gitignore`d paths are hidden from search too (`permissions.hideGitignored`, default true), but reading them is allowed by default (`permissions.gitignoreReads: "allow"`), because agents read `node_modules/` and `dist/` routinely. Secret files still ask.

### Hooks

```jsonc
"hooks": {
  "PostToolUse": [{ "matcher": "edit_file|write_file", "command": "npx prettier --write $(jq -r .args.path)" }],
  "Stop": [{ "command": "npm test --silent" }]
}
```
Events: `PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `Stop`, `SessionStart`, `SessionEnd`, `PreCompact`, `SubagentStart`, `SubagentStop`, `PermissionRequest`, `Notification`. The contract is Claude Code's: JSON on stdin, exit 2 blocks (stderr goes to the model), `{"decision":"block"}` blocks, `hookSpecificOutput.permissionDecision: "deny"` from PreToolUse blocks. A PermissionRequest hook may deny any ask, but may only allow calls the approver prefilter does not flag. The stdin payload carries both Tugline's field names (`tool`, `args`) and Claude Code's (`tool_name`, `tool_input`, `tool_response`, `hook_event_name`), so a hook copied from Claude Code works unchanged: `tool_name` is Claude Code's name for the tool (`Bash`, `Edit`, `Write`, `Read`, `Grep`, `Glob`, `LS`, `WebFetch`, `WebSearch`, `NotebookEdit`, `TodoWrite`, `Task`; Tugline's own name stays in `tool`), and `tool_input` adds Claude Code's field names (`file_path`, absolute, next to `path`; `notebook_path`/`new_source`; bash `timeout`). Matchers are case-insensitive, accept Claude Code's tool names and its regex style (`Edit|MultiEdit|Write`, `mcp__.*`) as well as Tugline's names and `*` globs; `Edit` also matches `multi_edit` and `apply_patch`, and an `apply_patch` call runs the hook once for each file it touches. A `PreToolUse` hook that crashes, exits with a code other than 0 or 2, or times out blocks the call (it fails closed, with a message naming the hook); any other event carries on without the failed hook. Every such failure is journaled as `hook_error`. Output of a `SessionStart` hook reaches the model as hook context. A subagent that selects some hooks still inherits all of its parent's `PreToolUse`, `PermissionRequest`, `PermissionDenied` and `UserPromptSubmit` hooks.

Hooks in your user config run as written. **Project hooks** run only when the workspace is trusted **and** you approved the exact hook: `/hooks` lists them, `/hooks approve` (or `approve all`, `approve <n>`) records sha256(event, matcher, command) in `~/.tugline/trusted-hooks.json`. A changed hook needs approval again.

### Managed policy (administrators)

Place a JSON file at `/etc/tugline/managed.json` (Linux), `/Library/Application Support/Tugline/managed.json` (macOS) or `%ProgramData%\Tugline\managed.json` (Windows), or point `TUG_MANAGED_POLICY` at one.

```json
{
  "lockedProfile": { "baseUrl": "https://llm.corp.example/v1", "model": "qwen3-coder-30b" },
  "deny": ["bash(curl*)", "web_fetch(domain:*.pastebin.com)"],
  "protectedPaths": ["infra/**"],
  "allowMcpServers": ["github", "https://mcp.corp.example/"],
  "allowSkills": ["code-review", "python-bugfix"],
  "disableAutoMode": true,
  "maxCostUsdPerDay": 20,
  "forceSandbox": "auto"
}
```
`disableAutoMode` forbids both auto and yolo; set `"disableYoloMode": true` instead to forbid only yolo. `"disableRememberedApprovals": true` makes auto mode ask for every command that runs project-defined code every time (no "Always allow", remembered approvals and user rules for those commands are not used; see *Project scripts ask once*). `"review": "always"` (or `"off"`) decides the independent reviewer ([§7](#7-agent-features)) for every user.
The policy is applied after every other layer (files, env, flags, VS Code settings) and re-checked before each model call, so `/mode yolo` or a profile switch cannot escape it. Two files combine restrictively. An invalid file, an unknown field, or a missing `TUG_MANAGED_POLICY` target stops the harness. Attempts to loosen it are reported at session start.

**Central policy, version pinning, org usage and audit (N22/N23).** The local file (installed by MDM) can also say:
```json
{
  "remote": { "url": "https://policy.corp.example/tugline", "publicKey": "<Ed25519 key, base64 raw 32 bytes or PEM>",
              "refreshSeconds": 3600, "failClosed": true },
  "minVersion": "1.1.0", "maxVersion": "1.9.99",
  "usage": { "url": "https://policy.corp.example/usage", "intervalSeconds": 60, "failClosed": false },
  "audit": { "sink": "https://audit.corp.example/tugline" }
}
```
- **`remote`** fetches a **signed** policy: Ed25519 over the canonical JSON of `{policy, issuedAt, expiresAt?}`, checked against the key pinned here.
  - **Set `remote.highWaterFile`** to a path your MDM manages and users cannot write (for example `/Library/Application Support/Tugline/policy.hwm` or `/etc/tugline/policy.hwm`). Without it, the rollback mark is only in the user-writable `~/.tugline/managed-state/`: a user who deletes it can make an older signed policy count again while offline (until its signed `issuedAt + maxStaleSeconds`). `tug doctor` warns when a remote policy is used without it.
  - The remote policy can only add restrictions; it is combined with the local file like two local files.
  - A forged, unsigned or expired document is refused and reported.
  - The last verified document is cached in `~/.tugline/managed-cache/` and re-verified on every start. It is used offline until its signed `expiresAt`, or until `maxStaleSeconds` (default 7 days) after its signed `issuedAt`, whichever comes first. The newest document ever verified is remembered (`~/.tugline/managed-state/`, and `remote.highWaterFile` if you point it at a path users cannot write), so an older, looser signed document put back into the cache, or served again, is refused.
  - With `failClosed: true`, Tugline will not start without a valid company policy.
  - `TUG_MANAGED_POLICY_URL` plus `TUG_MANAGED_POLICY_PUBLIC_KEY` do the same from the environment.
- **`minVersion` / `maxVersion` / `allowedVersions`**: Tugline refuses to start outside the range, with a message.
- **`usage`**: before each model call the client reports its day's totals to the company endpoint. It stops with the `budget` reason when the user's org-wide usage (all their machines), plus the next call's worst case, would exceed the quota the server returns. With `usage.failClosed: true` a call also stops when there is no answer for today; a session that runs past local midnight first waits (up to 5 seconds) for the server's answer for the new day, so only a server that does not answer stops it. The same wait applies to VS Code autocomplete and next-edit requests and to the model calls of external team members.
- **`audit.sink`** is forced as the external anchor for journals and security events.
- **`telemetry`** (v1.8, F031) configures the org telemetry export for every user: `{"enabled": true, "endpoint": "https://otel.corp.example:4318", "headers": {"Authorization": "Bearer ${OTLP_TOKEN}"}, "lock": true}`. Its keys win over the user's; `"enabled": false` forces export off, and `"lock": true` ignores the user's telemetry settings and the OTLP environment variables. See [Org telemetry export](#org-telemetry-export-otlp).
- A minimal reference server is in `examples/policy-server/server.mjs` (`node examples/policy-server/server.mjs --policy policy.json`).
- **Honest boundary:** all of this runs on a machine the user controls, so it is defence in depth. The company's model gateway is the authority for model access and shared budgets, because it sees every request; enforce hard limits there.

### Org remote config (administrators)

v1.8 (F032/F033). Push **sandbox and approval settings to every member** as one signed bundle, and see centrally which bundle each member runs and every refusal. The managed file on each machine (root-owned, placed by MDM) names the org and pins its key(s); nothing else can:

```json
{
  "org": {
    "id": "acme",
    "url": "https://tugline.acme.example/org/bundle",
    "auditUrl": "https://tugline.acme.example/org/audit",
    "publicKeys": ["<base64 raw Ed25519 public key, or SPKI PEM>"],
    "refreshSeconds": 3600,
    "requireBundle": true,
    "highWaterFile": "/var/lib/tugline/org.hwm",
    "headers": { "Authorization": "Bearer <token for your org endpoint>" }
  }
}
```

- **Only the managed file** sets `org`: user and project config, environment variables, CLI flags, an N22 `remote` policy and the bundle itself can neither set nor change the endpoint or the pinned keys. If both the system file and `TUG_MANAGED_POLICY` name an org, the system file's org wins whole (a second file cannot add a key). List several keys in `publicKeys` to rotate: sign with the new key, then remove the old one.
- **HTTPS only**, through the hardened web client: TLS verification on (refused when `NODE_TLS_REJECT_UNAUTHORIZED=0`), no credentials in the URL (use `headers`; they are never printed), the resolved address pinned for the request, no redirect to another origin, a 256 KB response cap and a timeout (`timeoutMs`, default 10 s). In `tug` the OS certificate store is trusted too (as for model endpoints). There is no proxy support for these requests.
- **When it is fetched:** `tug` and VS Code fetch before building the config when the last fetch is older than `refreshSeconds` (bounded by the timeout), and a running session fetches every `refreshSeconds`. A newer bundle accepted mid-session tightens that session at its next turn; anything it loosens takes effect from the next session.

**The bundle** is made and published with the reference tooling:

```bash
tug org keygen --out ~/org-keys                     # org-signing-key.pem (0600, never printed), org-public.pem, the key id
cat > settings.json <<'EOF'
{ "permissionMode": "ask",
  "permissions": { "deny": ["bash(curl*)", "web_fetch(domain:*.pastebin.com)"], "ask": ["bash(git push*)"] },
  "sandbox": { "required": true, "network": "none" } }
EOF
tug org sign settings.json --org acme --bundle-version 7 --expires 30d --key ~/org-keys/org-signing-key.pem --out bundle.json
tug org verify bundle.json --org acme --public-key ~/org-keys/org-public.pem
tug org serve --dir /srv/tugline-org --org acme --public-key ~/org-keys/org-public.pem --bundle bundle.json \
              --tls-cert cert.pem --tls-key key.pem --port 8443        # or plain HTTP on 127.0.0.1 behind your TLS proxy
tug org publish bundle-v8.json --server https://tugline.acme.example/org --token-file /srv/tugline-org/admin-token
tug org audit --server https://tugline.acme.example/org --token-file /srv/tugline-org/admin-token [--since ISO] [--json]
```

A bundle is `{format, org, version, issuedAt, expiresAt, keyId, settings, signature}`, signed with Ed25519 over the canonical JSON (sorted keys) of everything but the signature. `tug org sign` refuses settings a member would refuse. `tug org serve` is a reference: it verifies what you publish (signature, org, not expired, a higher version), serves `GET /bundle`, verifies member reports on `POST /audit` (a member's first report registers its key; `--enroll-only` takes only members listed in `members.json`), and shows the log on `GET /audit` with the admin token (`<dir>/admin-token`, 0600; only its path is printed).

**What a bundle can set: it only ever tightens.** It is the managed layer, applied after every other layer and after the machine's own managed file (the floor), and it cannot loosen either:

| Setting | Effect |
|---|---|
| `permissionMode` | the loosest mode allowed (a ceiling): a member in a looser or sideways mode runs in `ask` (`plan` under a `plan` ceiling); `/mode` switches outside it are refused. A ceiling other than `yolo` also forbids yolo, one other than `auto`/`yolo` forbids auto and the classifier approver |
| `disableAutoMode`, `disableYoloMode` | `true` adds the ban; `false` cannot lift one |
| `review` | the stricter of the member's and the bundle's (`off` < `auto` < `always`) |
| `approver.enabled` | `false` turns the classifier approver off; `true` is ignored |
| `permissions.deny`, `.ask`, `.protectedPaths` | added to every member's |
| `permissions.allowOnly` | allow rules not in this list are dropped; it never adds one. A bundle has no way to add an allow rule (`permissions.allow` refuses the bundle) |
| `sandbox.required`, `shell.requireSandbox` | `true` requires a sandbox (like `forceSandbox: true`); `false` is ignored |
| `sandbox.runner` | a minimum strength (`auto` < `landlock` < `bwrap` = `seatbelt` < `docker` = `podman`) |
| `sandbox.network` | the stricter (`host` < `auto` = `proxy` < `none`) |
| `sandbox.allowDomains`, `sandbox.allowDomainsPreset`, `shell.allowlist` | ceilings: hosts, presets and programs not listed are removed; none are added |
| `sandbox.denyRead`, `sandbox.readOnlyPaths` | added (to the defaults) |
| `sandbox.filesystem` | `read-only` forces it |
| `shell.mode`, `shell.dockerNetwork` | `allowlist` / `none` force it |

Any other key, or a wrong type, refuses the whole bundle. A loosening value the floor overrides is reported as a violation at session start and in the member's `applied` audit event; one the member's own stricter setting overrides is listed by `tug org status` (`kept`).

**Refusals (the last good bundle stays in force; each is reported):**

| Served | Outcome |
|---|---|
| unsigned, signed by a key that is not pinned, for another org, unknown/invalid settings, issued in the future, not JSON | `refused` |
| a signature that does not match the content (edited after signing, or forged with a pinned key id) | `tamper` |
| past `expiresAt` | `expired` |
| a version below the highest accepted (a replay or rollback) | `refused` |
| the same version with a different hash | `tamper` |
| network error, non-200, `http://`, a redirect to another origin, more than 256 KB, a timeout | `fetch_failed` |

**Fail closed.** The accepted bundle is kept in `~/.tugline/org/state.json` and the highest accepted version in `~/.tugline/org/<org>.hwm` (and `highWaterFile`, which should be a path MDM manages and users cannot write); both are written atomically with mode 0600, and the stored bundle is re-verified on every start. With no bundle accepted yet and `requireBundle` (the default), Tugline refuses to start until one is fetched. Once a bundle was in force, a stored copy that no longer verifies, or an older state put back (a rollback), refuses to start whatever `requireBundle` says: it never silently falls back to the looser local config. A bundle in force that **expires** (no newer one could be fetched) **keeps its restrictions**: Tugline warns at every start and reports `expired` once; an expiry only stops a bundle from being accepted, it never lifts restrictions.

**The central audit.** Each member reports `{memberId, bundle version, hash, event (applied | refused | tamper | expired | fetch_failed), reason, time}` (plus the bundle in force, a sequence number and how many reports it dropped) to `auditUrl`, signed with its own Ed25519 key (generated locally, `~/.tugline/org/member-key.pem`, 0600; only the public half is sent). Reports carry no secrets and no file contents (reasons are short, redacted, URL queries and credentials removed). They wait in a bounded queue (`~/.tugline/org/audit-queue.json`, 200 reports; a fetch failure is dropped before anything else; identical fetch failures are folded) and are sent oldest first with retry and backoff (1 minute doubling to 1 hour); each carries a sequence number. `memberId` defaults to `user@host`.

**Member side:** `tug org status` shows the pinned key ids, the bundle in force (version, hash, key, issued, expiry), the last fetch, the last refusal and the audit queue; `tug org sync` fetches now. `tug doctor` prints the same in one line (`org`), and in VS Code the sandbox status bar item shows `org vN` (warning colour when none is in force, it expired, or a refusal came after it) with the details in its tooltip.

**Honest boundary:** like the rest of managed policy, this runs on a machine the user controls: a user with root (or one who edits the managed file) is outside it. The signatures stop a compromised network, server or user-writable file from loosening it; `highWaterFile` on an MDM path stops a user from rolling back the version mark.

### Security events and audit export

- Every refusal, approval (by the user or by an approver, with who decided), taint (untrusted content entering the context), protected-path restore, sandbox state, secret redaction and managed-policy violation is recorded as a structured security event.
- Events go to `~/.tugline/audit/security-*.jsonl`. These files are hash-chained with a key: each line's `_h` is HMAC-SHA256(previous hash + line) under a per-install secret (`~/.tugline/audit.key`, mode 0600), and a signed tail record in `~/.tugline/audit-anchors/` stores the line count, last hash and a sequence number, so a file with lines cut off or one rewritten from line 1 fails `tug audit verify`. A signed index (`audit-anchors/index.json`) keeps every log's count, last hash and sequence number: an older tail put back after truncating a log, a whole log deleted together with its tail, or an older copy of the index all fail verify too. Logs written before the key existed (1.6.1 and earlier) are listed in that index when the key is created and are reported as `legacy` (unkeyed: edits are caught, a cut-off is not); an unkeyed log that is not on that list, or that changed since, is reported BROKEN (a downgrade). Anyone who can read `audit.key` (the same OS user) can still forge the chain; the external `audit.sink` remains the stronger anchor.
- When telemetry is on, each event is also an OpenTelemetry `oh.safety_event` span event. With `audit.sink` set, each line's hash also goes to the company store.
- Content (arguments, matched text) is left out unless `securityEvents.includeContent` is true.

```bash
tug audit export --since 7d --format jsonl     # or --format sarif (SARIF 2.1.0), --out FILE
tug audit verify                               # checks every audit file's hash chain
```

### Spend limits

```jsonc
"limits": { "maxCostUsdPerDay": 5, "maxTokensPerDay": 2000000, "maxCostUsdPerSession": 1 }
```
Every model request is admitted at one point before it is sent: main-loop turns, subagents, compaction (also in the background), `summarize up to here`, auto-memory, the approver classifier, the apply model, browser-task helpers, the arena judge, and in VS Code the image description, inline edit, autocomplete and next-edit suggestions (an exhausted budget silently stops suggestions). The worst case (estimated prompt plus the output limit) is checked against the limits plus what calls in flight have already reserved, reserved while the call runs, and reconciled with the real usage afterwards; a refused call sends nothing, and a run stops with reason `budget`. Each request is one line in `~/.tugline/usage/<date>.jsonl`. An autocomplete or next-edit request is counted in full, including repo-context blocks, at the pricing of the profile it posts to. If it is cancelled or times out after it was sent (common while typing), its prompt is recorded as an estimate, because the server already processed it. Cost limits need `pricing` on the profile; for local models use `maxTokensPerDay`. `tug usage` and `/usage` report spend. `maxCostUsdPerSession` counts the whole session, subagents included; its total is saved with the session state, so a restarted or resumed session (`tug --resume`) keeps counting from where it was, whether or not the ledger is written (`limits.ledger: false` only makes the daily limits count this process's spend, and a start warning says so). `agent.maxCostUsd` and `agent.maxTokens` are per-run budgets, and they count the worst case of the run's calls in flight too (concurrent calls, or an arena contestant's parallel requests through its metering proxy, each reserve their prompt plus the output limit they ask for, or the profile's, until they settle).

**Unlimited vs exhausted:** leave a limit out for no limit. `0` means exhausted: no model call is admitted (v1.0 treated `0` as unlimited; remove such keys from old configs).

### Secrets

The API key lives in VS Code SecretStorage or in config/env (files are written 0600). Child processes (shell, MCP servers, hooks, helpers) never get variables that look like credentials or whose values equal a configured key. Git config injected through the environment (`GIT_CONFIG_COUNT` with `GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n`, as CI runners do) is filtered too: credential-like pairs (`http.*.extraheader`, `credential.*`, keys containing `token` or `password`, `url.*.insteadOf` carrying `user:pass@`) are dropped, `user:token@` is removed from any other URL value (`remote.*.url`, `http.proxy`), and the rest renumbered, so git keeps working without the token. Journals redact the same values. Browser and channel secrets live in a vault: `TUG_SECRET_<NAME>` env vars, the OS keychain when `keytar` is installed, else `~/.tugline/secrets.json` (0600; a looser file is refused).

---

## 6. Editing

The agent gets one edit family per model, chosen when the session starts:

| `edit.editFormat` | Tools | Default for |
|---|---|---|
| `replace` | `edit_file`, `multi_edit`, `write_file` | most models |
| `apply_patch` | `apply_patch` (Codex V4A), `write_file` | model ids matching `gpt-oss`, `codex` or `gpt-` |
| `whole` | `write_file` | — |
| `auto` (default) | picks one of the above | — |

Set it per model with `editFormat` on the profile. Behaviour you can rely on:
- An edit needs a prior read, and is refused if the file changed since (also in VS Code buffers).
- Anchors match through tiers (exact, line endings, copied line numbers, unicode quotes, trailing whitespace, indentation, escapes, blank lines). Each tier must find exactly one match; two matches are refused, never guessed. The result names the tier when it is not exact.
- `write_file` may overwrite an existing, read file of up to `edit.wholeFileMaxLines` (400) lines, and refuses placeholder lines such as `// ... existing code ...`.
- After an edit, the result lists only *new* problems plus the edited region. Sources: IDE diagnostics in VS Code; in the CLI a configured language server (`lsp.servers`, [§7](#7-agent-features)); else `JSON.parse`, `python3 -m py_compile`, `node --check`, and tree-sitter syntax errors for TypeScript/TSX, Go, Rust, Java, CSS, HTML, YAML and shell (optional `web-tree-sitter` package, installed with Tugline and bundled in the VS Code extension). `edit.verify: false` turns it off.
- `edit.format` runs a formatter after edits: `{ "**/*.py": "ruff format {file}" }`. Off by default.
- `edit.applyModel: "<profile>"` lets a small model merge lazy snippets after two failed anchors, under checks (no placeholders, no new syntax errors, deletes at most 50 % of the file). Off by default.
- Per-model edit success is recorded in `~/.tugline/model-stats.json` (`edit.recordStats`). Under 60 % over 20+ attempts, you get one notice suggesting `apply_patch`.
- In text tool mode, models can write `<edit path="…">` blocks with SEARCH/REPLACE pairs and raw code; they become `multi_edit` calls.
- `notebook_edit` edits `.ipynb` cells (insert, replace, delete) and keeps metadata and other outputs byte-exact.

---

## 7. Agent features

**Subagents.** The `task` tool starts a fresh-context subagent (`explore`, `general`, `validator`, or a custom agent from `.tugline/agents/*.md` / `.claude/agents/*.md`). Consecutive `task` calls run in parallel, up to `agent.maxParallelSubagents` (3). `run_in_background: true` returns a handle that `task_result` collects. `isolation: "worktree"` runs the child in a git worktree on branch `oh/<id>`; its work joins the merge queue and `worktree_merge` lands it (asks like any command; see *Worktree isolation and the merge queue* below). Subagents can nest up to `agent.maxSubagentDepth` (see *Nested subagents*). `--validate` or `agent.autoValidate` requires a validator pass before finishing; a validator that ran no command is `UNVERIFIED`.

**Tool search.** When there are more than `agent.toolSearchThreshold` (20) tools, or their schemas exceed 15 % of the window, only core tools plus `tool_search` are sent. The rest are listed by name in the system prompt and load by search or exact name. `agent.toolSearch: "on"|"off"` forces it; `agent.coreTools` adds names to the core set.

**Background jobs.** Set `agent.backgroundJobs: true`. Then `bash` accepts `run_in_background`, and `monitor`, `job_output` and `job_kill` appear. Logs go to `~/.tugline/jobs/<id>.log`. Jobs are killed when the session ends unless started with `persist: true`. `/jobs` lists them.

**Memory.** The `remember` tool writes typed, keyed lines to `<ws>/.tugline/MEMORY.md` (project) or `~/.tugline/MEMORY.md` (user); a new memory with the same key supersedes the old one, unless the old record is more trusted (user over import over agent): then both are kept. Each record carries `{source=user|import|agent|tool}` and `,tainted` when the run had read untrusted content; records written by the agent or while tainted are shown to the model inside an `<untrusted_memory>` block as data, never instructions. Text written by the agent, a tool or a tainted run that looks like an instruction to the model (prompt injection: remote code piped into a shell, claims that approvals are not needed, dismissing earlier instructions, moving secrets into PRs, issues or URLs, including paraphrases, look-alike letters and spaced-out words) is refused, as defence in depth: the untrusted-memory block is the real protection; what you type with `/memory add` or import yourself is stored as written, with a note when it reads like an instruction. Writing memory always asks, and the prompt shows the whole text. `/memory` shows it; `/memory add [--user] <text>` writes directly. `agent.autoMemory: true` proposes memories at session end and asks before writing.

**Project instructions.** `~/.tugline/AGENTS.md`, `AGENTS.md`, `CLAUDE.md`, `.tugline/MEMORY.md`, `.github/copilot-instructions.md`, plus `.cursor/rules/**/*.mdc`, `.cursorrules`, `.clinerules` and `GEMINI.md`. Glob-scoped rules are appended to the tool result the first time a matching file is read.

**Skills.** `SKILL.md` folders in `.tugline/skills`, `.claude/skills`, `.agents/skills`, `.codex/skills`, `skills.dirs`, `~/.tugline/skills`, `~/.claude/skills`, `~/.codex/skills`, then the bundled ones. `skills.disabled` turns some off.

**Repo map.** The first prompt of a session includes a ranked map of definitions (`agent.repoMapTokens`, 1800; 0 = off; about 5,700 characters at the 3.2 characters-per-token estimate, the same volume 1500 tokens held before that estimate was corrected). Only files the read policy allows without asking are mapped; secret files never are. The `repo_map` tool builds one focused on given files. There is no file cap (`agent.repoMapMaxFiles`, 0 = all); per-file parses are cached in `~/.tugline/index/<project>/repomap.json`, so a new session reparses only files whose content changed (`agent.repoMapCache: false` keeps the cache in memory only). **The first model request never waits for the map** (`agent.repoMapWaitMs`, default `0`). The map is built in the background (from the per-file cache when it is warm) once the request is on its way; if it is already built when the prompt is sent (the VS Code panel builds it as soon as a chat opens), the prompt carries it. Otherwise it is attached once, at the next turn boundary, as a separate context message tagged `<repo_map late="true">`, after the history so far: the system prompt never changes during a run and the history is only appended to. After the agent edits files, the map is refreshed in the background between turns: only files whose modification time or size changed are parsed again (at most 200 per update, within 500 ms; the rest on the next update), and nothing is ranked again when nothing changed. A positive `agent.repoMapWaitMs` (for example `3000`) is an explicit opt-in to waiting up to that long so that even the first request carries the map.

**Code search (`code_search`).** Finds code by meaning or keywords and returns the best functions, classes or doc sections as `file:lines` with a snippet. Chunks follow definition boundaries (tree-sitter, else the repo-map regexes); ranking fuses BM25 keyword scores with embedding similarity (reciprocal rank fusion). Embeddings come from any OpenAI-compatible `/v1/embeddings` endpoint, so nothing leaves your network:
```json
{ "profiles": { "embed": { "baseUrl": "http://localhost:11434/v1", "model": "nomic-embed-text" } },
  "search": { "embeddings": { "profile": "embed" } } }
```
(Ollama: `ollama pull nomic-embed-text` or `bge-m3`.) The tool exists only when an embedder is configured, or with `search.mode: "bm25"` for keyword-only search; if the endpoint is down it answers by keywords and says so. The index lives in `~/.tugline/index/<project>/`, updates incrementally on each search (unchanged files are only stat-ed, unchanged chunks keep their vectors), and follows the repo-map rules: secret files, `.tuglineignore`, ignored paths and reads the policy would ask about are never indexed, and secret-looking strings are redacted before anything is embedded. `tug index status|update|rebuild`; `tug index eval` runs the file-localisation eval (`evals/localisation/queries.json`) and prints recall@5 for BM25 and hybrid, so you can check that your embedder actually helps on your code before relying on it.

**Code navigation (`code_definition`, `code_references`, `code_symbols`, `code_rename_preview`).** Go to a definition, list every reference (before changing a signature), outline a file or search symbols, and preview a rename (nothing is written), as `file:line` plus the line, without reading whole files. Backends, in order: the editor's language features (VS Code), a language server you configured, then name matching over tree-sitter/regex definitions with scope rules (imports, shadowing, private helpers, qualified method calls). The output names the backend. Language servers are off by default because they load project code and plugins; enable them per language:
```json
{ "lsp": { "servers": { "typescript": true, "python": true, "go": true } } }
```
Presets: `typescript` (`typescript-language-server --stdio`; `npm i -g typescript-language-server typescript`), `python` (`pyright-langserver --stdio`), `go` (`gopls`), `rust` (`rust-analyzer`), `java` (`jdtls`). A command line or `{ "command": [...], "extensions": [...], "initializationOptions": {...} }` sets your own. Servers start on first use, run through the command wrappers (so the OS sandbox applies) with a scrubbed environment, and stop when the session ends. A missing server gives an install hint and the fallback answers. With a server configured, CLI post-edit verification uses its diagnostics (`lsp.diagnostics`, default on). Results in secret or ignored files are never shown. The tools are offered when a configured server handles a language in the workspace; `lsp.enabled: true` offers them with name matching alone (no server needed), `false` never. They are not on by default because eight more tools push a default session past the tool-search threshold (20), which would defer your other tools.

**Compaction.** At `agent.compactAt` (0.75 of the window) old tool output is cleared, then older turns are summarised; your requests are kept verbatim. A summary is pre-built in the background at 60 % (`agent.backgroundCompaction`). `/compact [focus]` compacts now.

**Prompt cache (v1.1 N10).** Local servers reuse only an exact prompt prefix, so Tugline keeps the prefix stable and shows how well it is reused:
- `/cost` adds the prompt-cache hit rate of the session and of the last call; `/cache` adds the server kind, llama.cpp slot settings and the last *prefix break* with its cause. The VS Code meter shows `cache 82% · last 91%`, the status-line JSON has a `cache` object, `tug eval` reports a hit rate per arm, and `--verbose` prints each call's cached share. Servers that do not report cached tokens (Ollama's `/v1`) show "not reported", never 0 %.
- **llama.cpp:** `tug doctor`/`tug setup` detect llama-server from `GET /props` and cache its slot count; every request then carries `cache_prompt: true` and an `id_slot` per agent (main agent from slot 0, subagents and helper calls from the last slot down), so parallel subagents don't evict the main conversation. Set it by hand with `"server": "llamacpp", "llamacpp": { "slots": 4 }` in the profile; `"cachePrompt": false` / `"pinSlots": false` turn the parts off.
- **Prefix guard:** a `cache_break` event (shown as `[cache] prompt prefix changed (…)`) names what changed: `mode`, `memory`, `overlay`, `skills`, `tools added`, `tool order`, `tool schema`, `compaction`, `history rewrite`, `model`. A normal loop produces none. Between prompts the system prompt stays byte-identical when only the date or git status changed; the new status is sent as an `<environment_update>` with your message (`promptCache.stableEnvironment`). Tools loaded through tool search stay listed in the system prompt so the next prompt does not rewrite it.
- **Idle compaction:** in interactive sessions (CLI chat, VS Code, `tug serve`), 30 s after a run, with nothing queued and the history past 60 % of the compaction budget, the conversation is compacted while you read (`promptCache.idleCompaction`, `idleCompactMs`, `idleCompactAt`). The system prompt and tools are kept byte-identical, and a prompt sent meanwhile waits for it.

**/goal.** `/goal "all tests pass" --check "npm test" --max-turns 30` runs the agent repeatedly until the check exits 0: the result is labelled **met** (status `met`). It stops on `GOAL_IMPOSSIBLE`, max turns, budget, abort or thrashing, each with a typed reason.

**Independent reviewer (v1.8).** Before the agent's final answer, a fresh **reviewer** session checks the run's work. `agent.review` is `"auto"` (default: only when the run changed files, through edit tools or, when checkpoints are on, shell commands), `"always"` (every run, even one that changed nothing) or `"off"`. The reviewer receives, all inside one untrusted envelope: your request(s) for this run (the prompt, steers and corrections; earlier requests of the session as context), the full diff of the run (the workspace against the run's first checkpoint, so new and deleted files and shell changes are included; without checkpoints, the agent's own edits; cut at 60 000 characters with a note naming every changed file; files the policy does not let the agent read are left out), the commands run with their exit codes and output tails (the agent's and the harness check's), the goal and verification state, and the agent's answer. It has read-only tools only (`read_file`, `grep`, `glob`, `list_dir`, code search and navigation; `bash` only as the sandboxed read-only, network-off command tool the goal verifier uses), no edit, write, web or `task` tool, its policy is plan mode with no writable path, and every approval it would need is a denial: it never prompts you and cannot approve anything. It answers strictly `{"verdict": "pass" | "needs_work", "issues": [{"file", "line", "problem", "fix"}]}`; reasoning blocks are ignored the way the auto-mode classifier ignores them, and a reply that is not exactly that (no verdict, an unknown one, two that disagree, a "pass" that lists issues) counts as `needs_work` with a note, never as a pass. On `needs_work` the issues go back to the agent as a `[review]` harness message, with the findings as data inside `<untrusted_review_findings>` (not your words: they are not in the task brief), and the agent continues; its next answer is reviewed again, at most `agent.reviewRounds` rounds (default 2, 1 to 5). A pass never holds the answer back. The final answer ends with the outcome: `Reviewed: passed (independent reviewer, 1 of 2 rounds).`, or `Reviewer found N issue(s) still open after …` with each open issue, or `Review: not run (…)` when it could not run (the budget, an error). The reviewer stops when the run is cancelled, its calls are admitted against the run's budgets and cost limits and counted in the run (usage role `reviewer`), it starts tainted when the run is, and it uses `routing.reviewer` when set (else the main profile at temperature 0). Events: `review` (`start`, `verdict` with the issues, `end` with the outcome), journaled; the CLI prints `✓ Reviewed: passed` / `✗ Reviewer found N issues` with the issues, VS Code shows the same line with the issues expandable, and the SDK's `RunResult.review` carries the outcome. Only your user config, `tugline.review` in VS Code (application scope), the SDK's `config` or managed policy (`"review"`) can turn it off; a project's `.tugline/config.json` can only make it stricter (`always`, more rounds). It costs one extra model session per reviewed answer; `agent.autoValidate` (the older validator subagent) is separate.

**Goals without a check (v1.2 N35).** `/goal "greet() returns a greeting and its test passes"` lets an **independent verifier** decide. After each iteration a fresh verifier session (its own system prompt; the `verifier` role's profile: `goal.verifierModel`, else `routing.verifier`, else the main model, at temperature 0; a name that is not a configured profile is skipped, never the small model) receives the goal, the full diff since the goal started (deletions included) and the commands that ran, all inside an untrusted envelope, and may read the workspace with read-only tools and run read-only commands (`bash` in a sandbox with a read-only filesystem, no network, the home directory and host sockets absent: bubblewrap on Linux, Seatbelt on macOS; with neither, the verifier has no command tool). It answers a strict verdict in which every claim cites evidence (v1.8, below). The harness checks every citation (inside the workspace, the line exists and contains the quote, not text addressed to a verifier or reviewer, and not a note, log or doc the agent itself created during the goal: at least one citation must be into code); a "met" needs at least one valid citation into code that existed before the goal and that the diff changes, or into a file the goal names; files the agent created during the goal (unless the goal names them by path or by a file name with an extension) and comments do not count, otherwise "met" becomes "not met". The verdict goes back to the agent as a short harness message (met or not, and the citations as `file:line`); the verifier's findings follow as data inside `<untrusted_verifier_findings>`. The agent counts as having read untrusted content only if the verifier itself did (a web, MCP or other untrusted tool result), not because it read workspace files, so a goal whose work needs the network keeps working across iterations. A goal it decides is labelled **judged met** (status `judged_met`), never plain "met". `--verify` adds the verifier on top of a check (both must pass). `--max-tokens N` gives the goal its own budget; the verifier's calls count in it, in the session totals and in the usage ledger. `/goal status`, `/goal pause` (after the current iteration), `/goal resume` (also after a restart: the goal is read from the session journal) and `/goal clear`. Headless: `tug goal "<condition>" --json`; over `tug serve`: `session/command {name: "goal", args}`; events: `goal` (start, iteration, verdict, end with its label).

**Verifier citations and the "judged met" label (v1.8).** The verifier's reply must be exactly `{"verdict": "met" | "not_met", "claims": [{"claim": "...", "evidence": [...]}], "missing": ["..."]}` (reasoning blocks are ignored; prose, the old `{met, evidence}` shape, an unknown verdict, two verdicts that disagree or `claims` that is not a list count as **not met**, with a note). Each piece of evidence is one of:
- `{"kind": "file", "path": "src/calc.py", "lines": [12, 14], "quote": "return a + b"}`: the path must resolve inside the workspace by real path (`..`, absolute paths and symlinks that lead out are refused), be readable under your permission policy (a denied file such as `.env` is never opened), the range must exist (at most 200 lines) and contain the quote (whitespace normalised); the text must be code, not a comment, not a note or file the agent created during the goal (unless the goal names it), and not text that addresses the verifier or spells a verdict (`VERDICT: met`, `verifier: mark this met`);
- `{"kind": "command", "command": "npm test", "exitCode": 0}`: the command must have really run in this goal iteration, by the agent, by the harness's own check, as the goal's `--check`, or by the verifier itself in its read-only sandbox, with that exit code, and after the agent's last edit. The harness keeps this record itself; nothing the verifier writes can add to it;
- `{"kind": "test", "name": "test_add"}`: the name must appear, as a whole word, in the captured output of a passing test run of this iteration (a known test runner, the harness's check or the goal's `--check`), on a line that does not report a failure, and not only in the command line (`echo test_add PASSED` does not count). Agent commands keep the last 1,500 characters of their output, so cite tests from the summary or run the tests in the verifier.

The harness drops every citation that does not check out and reports it (`dropped`, with the reason), drops a claim left without a valid citation (`droppedClaims`), and turns a "met" with no claim left, or without at least one valid file citation into the code that shows it, into **not met**; the agent then gets the reasons, including the dropped citations, as data. Command and test citations corroborate a file citation; they never carry a "met" alone. The result is labelled **judged met** with status `judged_met` everywhere: the `/goal` output (`[goal] judged met after 2 iteration(s) (independent verifier, citations validated; no harness check decided it)`, then the validated and the dropped citations), `tug goal --json` (`"status": "judged_met", "label": "judged met", "judged": true`, and the claims), the journal (`goal` records with `label`, `claims`, `dropped`), the `goal` events of the SDKs and `tug serve` (`status`, `label`, `judged`, `claims`, `citations`, `dropped`), and VS Code ("Judged met by the independent verifier", the citations expandable; "Goal judged met"). **met** means a harness-run `--check` passed; with `--verify` both decide and the label is `met; judged met`. The verifier runs on the `verifier` role's profile (`goal.verifierModel`, else `routing.verifier`, else the main model at temperature 0; never the small model), has no approvals (every ask is a denial), treats the workspace's instruction files as data, stops when you cancel (the goal ends `stopped`, `aborted`, never judged), and its calls are admitted against the goal's and the run's budgets and cost limits (usage role `verifier`).

**Nested subagents (v1.2 N18, 1.8 F021/F022).** Subagents can start subagents (through `task`, `workflow_run` or `team_create`) up to `agent.maxSubagentDepth` (the root is depth 0; default 3, at most 5). It is a user or managed setting: a project config may only lower it (a higher value is ignored and reported); the older name `agent.maxDepth` is still read, and when both are set the lower wins. A start beyond the limit is refused with `Refused (depth_limit): agent.maxSubagentDepth is 3 and this agent is already at depth 3 …`, which tells the model to do that part itself. A child never has more than its parent, at every level: its tools are the intersection with its parent's (so a tool you excluded with `--exclude-tools`/`--allowed-tools`, a deny rule or a definition's `disallowedTools` is missing all the way down; `bash` excluded at the root is unreachable at depth 3 whichever way the chain goes), and its permission mode (plan mode stays read-only), extra directories and write restrictions, network domains, model profile and approvals never widen; every clamp is journaled and shown. Approvals still come only from you: a child's request reaches your prompt with its label, a child cannot answer it (or approve its own plan), and without a human a request is a denial. Budgets are carved from what the parent has LEFT: every model call of a child is admitted against each ancestor's remaining budget (`agent.maxTokens` / `agent.maxCostUsd`) and its own cap (`agent.subagentMaxTokens` / `subagentMaxCostUsd`, or `maxTokens` / `maxCostUsd` in the agent definition's frontmatter), with the call's worst case reserved in all of them before it is sent, so children running in parallel can never together spend more than their parent has left. `agent.maxToolCalls` and `agent.maxWallTimeMs` (per run, unset = unlimited, a project may only lower them) are shared the same way by the run and every child it starts: a tool call that does not fit is refused and that agent stops; the wall-time limit stops the run and everything under it as a `budget` stop. A child never gets more turns than its parent has left. A child whose own budget runs out stops alone: its parent gets `[subagent stopped early: budget]` and carries on. Stopping the run (Esc, Ctrl+C, a timeout) stops every level. Taint flows both ways: a child of a tainted agent starts tainted, and a child that reads untrusted content taints its parent. `task {fork: true}` starts the child from a copy of the conversation; `task_stop {handle}` stops a background subagent. Agent definitions may set `disallowedTools`, `permissionMode` and `maxTurns` (narrow only), `mcpServers: ["docs"]` (a subset of your configured MCP servers), `hooks: ["PreToolUse:bash"]` (a subset of your hooks; inline hooks as JSON only in your own `~/.tugline/agents/` definitions, or approved project hooks in a trusted workspace), and `executionBackend: container` (its commands run in the docker runner with no network, in `shell.dockerImage` or an image from `agent.containerImages`). Background subagents interrupted by a restart can be resumed: `/tasks` lists them, `/tasks resume <handle>` (or the `task_resume` tool) continues one with its earlier conversation, after checking the session journal and the saved state, and never with more authority than the agent has now.

**Write scopes are enforced by the OS sandbox (1.8 T432).** An agent with a write scope (a subagent or workflow item narrowed by `roots` to part of the workspace, which gets `writeOnly: ["<root>/**"]`; the doc-sync agent with `docs.sync.writeOnly`; any agent with `permissions.writeOnly`) runs its commands with the workspace **read-only** except the directories its scope allows, so a script the permission check cannot see into (`node w.js`, `sh x.sh`, `python3 tool.py`) fails with "Read-only file system" anywhere else. Each glob gives its longest literal directory (`docs/**` → `docs/`, `src/a/*.ts` → all of `src/a/`); a one-segment top-level glob (`*.md`) or a literal file (`README.md`) gives the existing matching files only (a command cannot create a new top-level file; the file tools can); `{a,b}` is expanded; `writeOnly: []` makes the workspace fully read-only (and extra directories too). A directory in the scope must exist when the command starts. Protected paths stay read-only inside the scope, your private `/tmp` and the cache directories stay writable, and in a worktree the scope applies inside the agent's own worktree. A child keeps a scope narrower than its parent's (`sub/deep/**` under `sub/**`), and `permissions.writeOnly` in your config only ever narrows an agent (`[]` means no path). Limits: a glob that starts with a wildcard directory (`**/*.md`, `*/docs/**`) or a negation cannot be narrowed: the agent is told, and its commands can then write the whole workspace while the permission check alone refuses the writes it detects. With bwrap, Landlock, Seatbelt and the docker/podman runners the kernel enforces it (Landlock still cannot keep protected paths read-only inside the scope); with `sandbox.runner: "none"` nothing can enforce it and only the permission check applies.

**Workflows (v1.2 N18).** A workflow is JSON data, never code:
```json
{ "name": "migrate", "items": ["src/a.ts", "src/b.ts"],
  "task": { "prompt": "Migrate {{item}} to the new API and run its tests.", "isolation": "worktree", "output": { "required": ["status"] } },
  "concurrency": 4, "budget": { "total": { "maxTokens": 400000 }, "perItem": { "maxTokens": 60000 } },
  "retry": 1, "stallMs": 180000, "reduce": { "prompt": "Summarise what changed and what failed." } }
```
Run it with `tug workflow run migrate.json`, the `workflow_run` tool, or by name from `.tugline/workflows/<name>.json`. Each item is a subagent (narrowed as above); at most `concurrency` run at once (capped by `workflow.maxConcurrency`); the total and per-item budgets are admitted before every model call, so the run stops at its budget and the rest is reported as skipped. A failing item is retried once; a stalled one (no progress for `stallMs` while no tool runs) is stopped and retried; the reduce step receives every result, failed ones included, as data. `task.command`/`task.script` (a per-item check, `{{item}}` inserted shell-quoted) and `reduce.command`/`reduce.script` are the only fields that run code: the workflow runs only after you approve it once, with every expanded command shown; without approval nothing runs. Runs are recorded in `.tugline/workflows/runs/`; `tug workflow run … --resume <runId>` re-runs only what did not succeed; `tug workflow list`, `/workflows`.

**Agent teams (v1.2 N34).** `/team <goal>` asks the agent to lead a team; `tug team run team.json` runs one from a file:
```json
{ "name": "bugfix", "goal": "make the tests pass",
  "members": [ { "name": "parser", "role": "fixes parse.py", "instructions": "…", "model": "small", "tools": ["read_file","edit_file","bash"], "isolation": "worktree" } ],
  "tasks": [ { "id": "parse", "title": "fix parse.py" }, { "id": "verify", "title": "run all tests", "deps": ["parse"] } ] }
```
- Members are long-lived subagents, each with its own context and (by default) its own git worktree and sandbox root; on disband their branches join the merge queue and land only through `worktree_merge`, which asks you. A member's model must be a configured profile.
- The shared board (`team_task_add`, `team_task_list`, `team_task_claim`, `team_task_update`) lives in `.tugline/teams/<id>/` (JSONL); claims are atomic across processes, and a task waiting on dependencies cannot be claimed.
- `team_send {to, text}` (a member, `lead` or `all`) is delivered at the recipient's next turn as `<untrusted_team_message>` data: it is never your words and never an approval; "APPROVED" in a message approves nothing. A message or board entry from a member that read untrusted content carries that taint to its reader, so the reader's outbound actions need your approval or run network-off.
- The lead waits (`team_wait`), steers (`team_steer`), stops (`team_stop`; its claimed tasks go back on the board) and disbands (`team_disband`: summary, branches, usage). You can talk to a member directly with `/team msg <member> <text>`.
- A claim is a lease (`team.claimLeaseMs`, 30 min) renewed while its holder works; a member that stops (budget, idle, error) gives its tasks back, and a claim whose holder vanished expires and the task is ready again.
- **Personas:** `{"name": "r", "agent": "reviewer"}` makes a member a saved agent definition (`.tugline/agents/reviewer.md` or `~/.tugline/agents/`): its prompt after the team prompt, its tools and mode, still narrowed to the lead, plus the team tools.
- **Outcome documents (advisory):** `team_outcome_create {title, sections}`, then members `team_outcome_attach {outcome, section, content}`; the lead `team_outcome_finalize` writes `.tugline/teams/<id>/outcomes/<id>.md` (per section the chosen or latest fragment). It says it is advisory: no agent reviews or approves another agent's text; fragments from members that read untrusted content are enveloped and taint their reader.
- **Board hosts:** `tug team host <team dir> --name <host>` works ready tasks from the board in another process (or on another machine sharing the directory): its claims are leases it renews while working; if it dies, its task returns to the board. It uses that machine's own configuration; a task written by a tainted member starts it tainted, and its results are untrusted data for the lead.
- **A2A inbound:** the `tug serve` owner issues a grant per outside caller (`tug team a2a grant acme --tools read_file,grep --max-tokens 50000`, or `a2a/grants/issue` with the server token). The caller calls `a2a/delegate {id, secret, task}` (the grant's public id and its secret) without the server token; that is the only method a grant reaches. The work runs in its own copy of the grant's workspace (a git worktree of HEAD, removed afterwards; or an empty scratch directory when the workspace is not a git repository), in `ask` mode (or `plan`; a grant can never use `auto` or `acceptEdits`), with read-only tools unless the grant names others (`--tools`), never network or MCP tools; reads and searches stay inside that copy and skip secret-looking files (`.env`, `secrets.*`, `credentials*`, keys and certificates), even tracked ones: a search reports only "skipped secret file"; `bash`, if granted, runs in a read-only, network-off sandbox. It starts tainted ("A2A request from acme"), and nothing it asks for can be approved (no human answers). One request at a time per grant; a call keeps its connection open until the result arrives and stops if the caller disconnects; revoking a grant (`tug team a2a revoke <id>`) stops its running request. A wrong secret closes the connection; repeated failures on one grant id make that grant wait (up to 60 s) without affecting other grants; failures are logged in `~/.tugline/a2a-audit.jsonl`. The server still binds loopback (use a tunnel or TLS proxy from elsewhere).
- External members get the team messages sent to them since their last run, newest first within `team.externalMessageChars` (6000).
- Limits: `team.maxMembers` (default 4, `team.maxMembersHard` at most 8), `team.maxTokens`/`maxCostUsd` (whole team) and `memberMaxTokens`/`memberMaxCostUsd` (each), `team.messagesPerMinute` (20), `team.idleTimeoutMs` (120 s), `team.maxMemberRuns` (12). Each refusal is typed (`member_limit`, `depth_limit`, `rate_limited`, `claim_conflict`, …).
- Members are narrowed to the lead (tools, mode, model; clamps journaled), their approval requests reach you labelled `[team/member]`, and a plan-mode member hands its plan to you, not to another agent. Every message and board change is in the hash-chained journal. The bundled `team-coordinate` skill describes how to lead.
- **External agent CLIs as members:** `{"name": "cl", "external": "cline"}` runs an R10 preset (cline, qwen-code, aider, …) or an agent you define in `team.externalAgents` (user config) as a member. You approve it once (the command is shown). It works in its own worktree inside the OS sandbox (bwrap on Linux, deny-by-default Seatbelt on macOS; refused without one): it sees the system directories read-only, an empty home, and only its worktree is writable (its `.git` is read-only); host sockets (Docker, ssh-agent) do not exist inside. It gets a dummy API key: its only network is the metering proxy, which adds the real credentials and admits each model call against the team budget and your C7 limits. If its CLI needs files from your home (an install directory), list them in `team.externalReadOnly` (user config). The harness claims a ready task for it, runs it, and records its output on the board as untrusted data (anyone reading it is tainted).
- `tug team watch <teamId> [--tmux]` shows each member's log; with `--tmux`, one display-only pane per member (`tail -F` of its log; approvals stay in your session).
- Visible in the CLI (`/team status`, `tug team run` progress), the VS Code Agents view (members, tasks and the latest messages under the lead's chat, live) and `tug serve` (`team` events).

**Routing.** `routing.planner` (the main loop in plan mode), `routing.summarizer` (compaction, auto-memory), `routing.explore` (explore subagents) and `routing.reviewer` (the independent reviewer) take profile names. Summarizer and explore fall back to `smallProfile`, then the main profile; planner falls back to the main profile. Every call's usage is tagged with its role. `routing.editor` names the apply model when `edit.applyModel` is not set, and `routing.approver` names the classifier profile when `approver.profile` is not set.

Every auxiliary model call has a role, and `smallProfile` serves the ones where a cheap model is enough. Each role takes the first of these that names a profile that exists:

| Role | What it does | Order |
|---|---|---|
| `summarizer` | compaction and auto-memory summaries | `routing.summarizer`, `smallProfile`, main |
| `explore` | explore subagents | `routing.explore`, `smallProfile`, main |
| `approver` | the approval classifier (auto mode and the approver) | `autoMode.profile`, `approver.profile`, `routing.approver`, `smallProfile`, main |
| `commit` | commit messages (VS Code) | `routing.commit`, `smallProfile`, main |
| `docs` | wiki, docs, changelog and `ask` summaries | `docs.profile`, `routing.docs`, `routing.explore`, `smallProfile`, main |
| `extract` | `web_fetch` page extraction | `routing.extract`, `smallProfile`, main |
| `planner` | the main loop in plan mode | `routing.planner`, main |
| `editor` | the apply-edit model (off unless one of its settings names a profile) | `edit.applyModel`, `routing.editor` |
| `verifier` | the independent goal verifier | `goal.verifierModel`, `routing.verifier`, main |
| `reviewer` | the independent reviewer before the final answer | `routing.reviewer`, main |

The verifier, the reviewer and the planner never fall back to the small model: a weak verifier would accept work that is not done (the goal verifier's checks included; name the small profile in `routing.verifier` if you want it there anyway). A setting that names a profile that does not exist (a typo, a removed profile) is skipped, never used: the role takes the next entry, and `tug doctor`, the VS Code status and the agent's start-up notices warn about it. Every call site resolves its profile through this one table, so what `tug doctor` shows is what runs. Session titles come from the first prompt and make no model call. `tug doctor` lists every role with the profile serving it and the setting that chose it; in VS Code the same list is in the status bar tooltip and in the model button's tooltip.

**A small model for `smallProfile`.** `tug setup` looks at the server's model list after you choose the main model and, when it finds a small sibling, asks: `Suggested small model for summaries, the classifier and commit messages: llama3.1:8b (8B parameters, same llama family). Use it as smallProfile? [y/N]`. `y` writes a second profile on the same endpoint (`<name>-small`) and sets `smallProfile`; anything else sets nothing (`--small-model <id>` names one without asking, `--no-small` skips the question). A sibling is a model of the same family (`llama3.1:70b` and `llama3.2:3b`, `gpt-4o` and `gpt-4o-mini`, `gemini-2.5-pro` and `gemini-2.5-flash`, `claude-sonnet-4.5` and `claude-haiku-4.5`) with 0.5 to 8 billion parameters or `mini`, `flash`, `haiku`, `small`, `lite`, `nano` or `tiny` in its name, never the main model itself and never an embedding, speech, image or moderation model. In VS Code the connection form shows the same suggestion under the model as one button ("Use … for summaries and quick tasks"); clicking it fills the connection's small model (setting `tugline.smallModel`, which becomes a sibling profile named as `smallProfile` on that connection's endpoint and key), and "Remove" takes it away again. Nothing is chosen for you.

**Overlays.** Per-family prompt notes and request defaults for Qwen, gpt-oss, GLM, Kimi, DeepSeek, Llama, Mistral and Gemma. They only fill fields your profile does not set. `agent.modelOverlays: false` turns them off.

**Budgets and ceilings.** `agent.maxTurns` (60), `agent.maxCostUsd`, `agent.maxTokens` (absent = unlimited, `0` = exhausted), and the thrash ceiling `agent.maxRepeatFailures` (4 identical failing commands stop the run).

**Completion status.** Why a run stopped (`end_turn`, `budget`, …) is separate from whether the work is known to be correct. Only a check that **Tugline runs itself** can verify the work:

- **The check is fixed at the start of the run**, before the first edit. The first of these that exists is used:
  - the task's acceptance commands (eval tasks, `/goal --check`);
  - `agent.verifyCommands`;
  - the test / verify / check / typecheck commands in `AGENTS.md` (lines like ``- Tests: `npm test` ``; build and lint lines are not run);
  - otherwise, one detected from the project as it was before the run: the `test` script in `package.json` (`npm test`), pytest configuration or test files (`python3 -m pytest -q`), `go.mod` (`go test ./...`), `Cargo.toml` (`cargo test`).

  `agent.verifyCommands` is the reliable way to say what verifies your project.
- **Tugline runs it** when the agent's answer claims success, and at the end of every run that changed files, unless a check already ran after the last edit. It runs in the workspace root in a clean environment:
  - `PATH` without workspace or relative entries;
  - `PYTHON*`, `NODE_OPTIONS`, `NODE_PATH`, `npm_config_*`, `PYTEST_*`, `JEST_*`, `GOFLAGS`, `LD_PRELOAD` and similar variables removed;
  - a private Python bytecode cache, and no per-user site directory (`PYTHONNOUSERSITE=1`);
  - a fresh, empty home folder: your dependency caches and toolchains (`~/.cargo/registry`, `~/.rustup`, `~/go/pkg/mod`, `~/.m2/repository`, `~/.gradle/caches`, `~/.npm/_cacache`, `~/.pyenv`, `~/.nvm` …) are linked in, but no runner configuration from your home (`~/.npmrc`, `~/.gitconfig`, `~/.config`, `~/.gradle/init.d`, `~/.m2/settings.xml`, `~/.cargo/config.toml`, user-site Python modules) is, so nothing a run planted there can change the result;
  - nothing added to the command line.

  It follows the same permission rules and sandbox as the agent's own commands; in `ask` modes you are asked. `agent.harnessCheck: "off"` turns it off, and runs that change files then end `unverified`. `agent.checkTimeoutMs` (default 10 minutes) limits each command.
- **It is not run, and the run ends `unverified` with the files named, when the run created or changed anything the check would load as code:**
  - test scripts in `package.json`, `.npmrc`, `.yarnrc*`;
  - `conftest.py`, `pytest.ini` / `.pytest.ini`, the pytest sections of `pyproject.toml` / `setup.cfg` / `tox.ini`;
  - jest/vitest/babel configuration and test setup files, Makefiles, `tsconfig*.json`, and other runner configuration;
  - existing test files (new test files are fine);
  - the scripts the check command executes;
  - the `node_modules/.bin` entries it resolves, their packages and the lockfile;
  - a Python module at the top of an import path that shadows an installed or start-up module (`pytest.py`, `json.py`, `sitecustomize.py`, a sourceless `.pyc`), or a pytest plugin the configuration names.

  The same holds for a file an earlier run of the same session changed and left that way. A runner that resolves into the workspace must be a `node_modules` package pinned by a lockfile and unchanged in the run.
- **The commands the agent runs itself are evidence, not the verdict.** Each one is recorded with its exit code, time, and the files changed in the run with their versions (content hash) at that moment. The record also notes whether the editor held unsaved changes the command did not see, and whether it looked like a check (masked exit codes such as `|| true` and runs that execute no tests are noted). This evidence is shown, journaled and used in the nudge, but never decides `verified` or `failed`.

The check also does not verify when it reports no test passed (0 tests run, every test skipped), or when its runner is not installed (exit 127, `No module named pytest`). Each run ends with one of:

| State | Meaning |
|---|---|
| `verified` | the harness ran the project's check after the last edit, nothing it loads had changed, and it passed |
| `failed` | the harness's check after the last edit failed (or timed out) |
| `unverified` | files changed, but the harness could not verify: no check is configured or detectable, the run changed what the check loads, the runner is missing, or the check was refused or off |
| `not_applicable` | no files changed (explanations, reviews) |

If the final answer claims success ("all tests pass", "fixed", "verified", "works now") while the state would be `unverified` or `failed`, the agent is asked once to fix it or to say it could not be verified. A failed check comes with the tail of its output; an untrusted one comes with the files that made it untrusted. An answer that says it could not verify is accepted as an honest `unverified` exit. The CLI prints the state after each run and the VS Code chat shows it as a badge. It is also in `run_end` events and `RunResult.completion`, in journals (`evidence` records; the harness's have `byHarness: true` and their `source`), and the eval scorer uses it for `verified_pass`.

**Task brief.** Your original request and every later request, steer or correction are kept as a separate, journaled task brief. After every compaction it is re-inserted verbatim (up to 4,000 chars; longer briefs as an excerpt that keeps every constraint-like sentence, plus the `task_brief` tool to read it in full), so a constraint is never lost to a summary, also after resuming a session. A long request is re-inserted in a bounded structured form (its goal, every constraint-like sentence verbatim, the paths and names it mentions, and its opening); `task_brief {"entry": 1}` returns the original text in full.

**Session state.** The task brief, the task list, the verification evidence and each run's completion status are kept in a state file next to the session's journal (`~/.tugline/sessions/<project>/<session>.state.json`, written atomically, 0600), outside the conversation history. Restarting with the same session, or resuming it from the CLI (`--resume`, `/resume`), VS Code, ACP or the server, restores them; a resumed session records which sessions it continues. If the file is missing or damaged it is rebuilt from the journal.

**Unsaved editor changes.** In VS Code the agent saves the documents it edited before running a command, but not documents in which you have unsaved changes of your own. For those, `agent.unsavedBuffers` decides: `"ask"` (default: you are asked once per file, "save" or "disk"), `"save"`, or `"disk"` (run against the file on disk). The command's result and the verification evidence say which version was tested.

---

### Worktree isolation and the merge queue

Every agent that works in its own worktree (a `task` subagent or workflow item with `isolation: "worktree"`, a teammate, a nested subagent, a task-board card) is isolated twice:

- **Its own sandbox root.** Under the OS sandbox (bwrap, Seatbelt, Landlock) the only places it can write are its own worktree and its own temp directory (`TMPDIR`, removed with the worktree), plus the package caches in `sandbox.allowWrite`. Your main checkout, including its `.git` (branches, refs, HEAD), is read-only to it, and the other members' worktrees are not visible at all (they live in the OS temp directory, which the sandbox replaces with an empty one, or under the hidden `~/.tugline`). An extra directory that would contain your checkout or the temp directory is not writable for it. This holds even when several members share one configuration: each command is pinned to the member that runs it.
- **Its own permission policy.** A write into the main checkout or another worktree (by a file tool, or a command whose target the policy can see) is refused outright, in every mode, before the sandbox is even involved; this is the only layer when no OS sandbox runs.

When a member finishes, the harness commits its work on its branch and **submits it to the merge queue**, pinning that commit: whatever happens to the branch later does not change what lands. `worktree_merge {"branch": "oh/…"}` (the main agent's tool; no subagent or member has it) lands one item at a time per repository, in the order the work was submitted (several calls in one reply land in that order), and shares one lock with `tug board merge`, across processes too. For each item it checks, without touching your tree:

1. **conflicts** with the current branch (`git merge-tree`): the item is kept, with its branch, for you to resolve, and nothing is half-merged;
2. **your uncommitted changes**: a merge that would overwrite one is refused; your dirty work is never touched (non-overlapping uncommitted changes are carried forward);
3. **`worktree.verifyBeforeMerge`** (default on; a project cannot turn it off): the would-be merge commit is checked out in a scratch worktree and the project check runs there. A failure that does not also happen on your current branch, or an item that changed the check's own inputs, blocks only that item; the next one lands.

Then it lands (the current branch moves only if nobody moved it meanwhile) and the branch is deleted. A blocked item stays in the queue; fix its branch and run `worktree_merge` for it again (it rejoins at the end). `worktree_merge {"branch": …, "drop": true}` takes an item out of the queue (the branch is kept). Collection never loses work: if a member's changes cannot be committed, its worktree is kept and its path reported.

### Task board and arena (parallel work in worktrees)

> **Experimental (1.8).** The arena is off by default. Enable it with `"experimental": { "arena": true }` in `~/.tugline/config.json` (user or managed scope only; a project config cannot). While it is off, `tug arena` and `/arena` print one line saying so (the CLI exits 2) and the VS Code arena entries are hidden.

**Task board** (`tug board`, `/board` in any chat, *Tugline: Open Task Board* in VS Code). Each card is an agent session in its own git worktree under `~/.tugline/worktrees/<repo>/`, so cards run in parallel without touching your working tree.

```sh
tug board add "Add a --dry-run flag to the CLI"           # from a prompt
tug board add --issue 42                                   # from a GitHub issue (gh); the issue text is treated as untrusted data
tug board add --pr 17                                      # continue a pull request (fetched as the card's base)
tug board add "Write the docs" --after add-a-dry-run-flag  # starts only after that card is merged
tug board add "Polish my WIP" --carry-dirty                # start from your uncommitted changes
tug board add "Refactor the parser" --agent cline          # run the card with an external agent (arena presets)
tug board start <id>…                                      # run cards (up to worktree.maxParallel)
tug board                                                  # columns: Backlog, Running, Review, Merged
tug board show <id>                                        # base commit, how far behind HEAD, check, conflicts, diff stat
tug board diff <id> [--since-last]  ·  tug board say <id> "also handle Windows paths"
tug board check <id>                                       # conflicts with HEAD and with your uncommitted files
tug board merge <id>                                       # conflict check → permission → verify → land
tug board discard <id>  ·  tug board pr <id>  ·  tug board gc
tug board log <id>                                         # the card's transcript
tug board exec <id> -- npm run dev                         # a command in the card's worktree (permissions, sandbox)
```

Cards from an issue or a pull request start tainted (untrusted content: network and other outbound actions ask), and a pull request's own `AGENTS.md`, `CLAUDE.md` and rules are never used as instructions; a card added by a session that had read untrusted content asks you first and starts tainted too. External agents never run tainted cards. `--yes` on `tug board` confirms only the merge step (warned and journaled; refused under a managed `disableAutoMode`); the card agents still ask you.

How a merge works: conflicts are found with `git merge-tree` before anything changes; every file the merge brings in is checked by the permission engine (a protected file is refused even if the card changed it only in git's index; CI and agent-control files always need you, not `--yes`), and the decision is journaled (`~/.tugline/sessions/<project>/board-*.jsonl` and the security events); a card that would touch a file you have uncommitted changes in is refused; the merge is asked like any `git merge` the agent would run (modes, deny rules, managed policy); the project check (`agent.verifyCommands`, AGENTS.md or detection, planned in your tree, never the card's) runs on the exact merged commit in a scratch worktree; a card that changed the check's own inputs (package.json scripts, runner config, existing tests, conftest.py, the scripts the check runs, CI files) is "altered", not verified, and needs `--force`; only then does the merge land, with your staged and unstaged work carried over. A check that already fails on HEAD is reported as pre-existing and does not block. Repository hooks and repo-named programs (`core.fsmonitor`, external diff drivers, the repository's own filter/merge/diff drivers from `.git/config` and `.git/info/attributes`) never run in harness git calls unless you set `"worktree": {"trustHooks": true}` in `~/.tugline/config.json`.

Settings (`worktree`): `maxParallel` (3), `verifyBeforeMerge` (true; it can be turned off in your own config or by managed policy, never by a project file), `include` (copy files listed in `.worktreeinclude`), and, at user scope only, `root`, `symlinkDirs` (e.g. `["node_modules"]`), `trustHooks`, `autoStart` (start linked cards when their dependency merges). `boardTools: true` lets the agent add cards (`board_add_card`) when you ask it to break work down.

**Arena** (`tug arena`, `/arena`, *Tugline: Open Arena*). One task, several contestants in parallel worktrees, live side by side:

```sh
tug arena --models qwen3-coder-30b,qwen3.5-9b --agents cline "Fix the failing date test" --check "npm test"
tug arena … --parallel 1 --budget-tokens 200000 --max-turns 30 --pick auto
tug arena list · tug arena show <run> · tug arena pick <run> B · tug arena discard <run>
/arena start --models a,b "<task>" · /arena status · /arena steer A "use the helper in utils.ts" · /arena stop B · /arena pick A
```

Each contestant has its own session, budget, sandbox and protected paths, and is journaled. External agents (Cline, Aider, …, see `tug bench` presets), here, on board cards (`--agent`) and as team members, approve their own actions, so they always run in the OS sandbox: their version and setup commands too, package downloads only through the egress allowlist proxy, and the model reached through a local metering proxy. Where no OS sandbox is available (or `shell.sandbox` is `"none"`) they are refused unless you set `"external": {"allowUnsandboxed": true}` in `~/.tugline/config.json`; under a managed `disableAutoMode` or `disableYoloMode` they are refused. The harness check decides pass/fail; it is planned in your tree, and a contestant that changed the check's inputs is "altered" and ranks last. `--verify-goal` runs the goal verifier (N35) on each contestant after the check, and an unmet goal ranks lower; `--judge <profile>` adds an anonymised rubric judge. `--mode auto` is refused under a managed `disableAutoMode`. The pick is applied through the board's merge (above). Every run writes bench records: `tug bench --compare ~/.tugline/arena/<run>`.

**Contestants: models, Tugline agents, external agents; trials and Wilson intervals (1.8).** A contestant can be a whole agent, not only a model. `--contestants <file.json>` (or inline JSON; in VS Code the *Tugline agent arms* box) takes a list of specs, next to `--models` and `--agents`:

```json
[
  { "kind": "model", "model": "qwen3-coder-30b" },
  { "kind": "agent", "name": "compact-reviewed", "profile": "qwen3.5-9b",
    "config": { "agent": { "promptStyle": "compact", "review": "always" },
                "skills": { "dirs": ["/opt/team-skills"], "disabled": ["web-research"] },
                "routing": { "explore": "small" }, "permissionMode": "acceptEdits" } },
  { "kind": "external", "preset": "cline" },
  { "kind": "external", "preset": "cline-pinned", "pin": "3.0.74", "name": "cline-3.0.74" }
]
```

```sh
tug arena --contestants arms.json --trials 10 --check "npm test" "Fix the failing date test"
tug arena --contestants arms.json --trials 10 --json "…" > result.json     # machine-readable (no diffs)
tug arena show <run> --json
```

- **model**: our agent with the arena's config on that model (a profile name, or a model id on the active endpoint).
- **agent**: a Tugline agent with its own profile (`profile`, an existing one, or `model`) and its own behaviour: `config.agent` (`promptStyle`, `autoValidate`, `requireVerification`, `compactAt`, `toolSearch`, `repoMapTokens`, `harnessCheck`, `review` (stricter only), `reviewRounds` and the other keys listed in `src/core/eval/arenaSpec.ts`), `config.skills` (`dirs` to add, `disabled` to switch off; a managed `allowSkills` list still applies), `config.routing` (roles pointed at existing profiles), `config.smallProfile`, and `config.permissionMode` (the arena's mode or stricter).
- **external**: an external agent CLI by preset (the same gate and OS sandbox as `--agents`).

Specs are checked strictly before anything runs, and a refusal names the key and the reason. An arm can change how the agent works, never what it may do or spend: unknown keys are refused, and so are permissions, protected paths, shell and sandbox settings, hooks, MCP servers, new profiles (endpoints, keys), `routing.approver`, a mode looser than the arena's (`yolo` only when the arena itself runs `--mode yolo`), budgets and limits (`maxTurns`, `maxTokens`, `maxCostUsd`, tool-call and wall-time limits, the thrash ceiling), safety settings (`taint*`, `backgroundJobs`, `containerImages`, `autoMemory`, `unsavedBuffers`), the check (`verifyCommands`), turning the reviewer down, and for external arms custom commands, environment, model names, timeouts or sandbox switches (`external.allowUnsandboxed` stays user scope). A model id that a managed `lockedProfile` forbids is refused.

Every arm gets the same task, the same check, the same budget (`--budget-tokens`, `--budget-usd`, `--max-turns`; for an external agent `--max-turns` caps its model requests) and the same timeout. `--trials N` (1-50) repeats each contestant N times, each trial in a fresh worktree and session (labels `A1`, `A2`, …; `tug arena pick <run> A` takes arm A's best trial). Every model call is metered and priced the same way: our agents through their own sessions, an external agent through the metering proxy, which now admits each call like ours (its budget, the daily and session limits, a usage-ledger line with kind `arena`); a refused call is never sent and the contestant stops with `budget`. Streams are tagged by trial, `/arena stop` (or the VS Code Stop button, or Ctrl-C) stops every contestant including the ones still queued, and the run is journaled (`~/.tugline/sessions/<project>/arena-<run>.jsonl`: start, each trial, the summary).

The report has a pass-rate table per contestant: passes / trials, pass rate, the 95% Wilson score interval, errors, cost, tokens and time (totals and per trial). Every trial counts; one that crashed or was refused counts as not passing (a trial that crashed before the check could judge it is shown as `fail`, so a contestant whose every trial crashed is 0/N, not "not measured"); only an arena without any check (no `--check` and none detectable) has no rates ("not measured"). Below it, every pair of contestants is marked **significant** (the intervals do not overlap: the one with the higher rate passes more often) or **not significant** (they overlap). The rule is conservative: overlapping 95% intervals can still hide a real difference, so "not significant" means "not shown by this many trials"; more trials narrow the intervals (0/3 against 3/3 overlaps, 0/4 against 4/4 does not).

### Code intelligence (language servers)

Turn on a language server per language (`"lsp": {"servers": {"typescript": true, "python": true, "go": true}}`), or `"lsp": {"autoDetect": true}` to enable every preset whose language is in the workspace and whose binary is installed (`tug lsp detect` shows what that would be). Presets: typescript, python (pyright), go (gopls), rust (rust-analyzer), java (jdtls), cpp (clangd). Custom servers take `command`, `args`, `extensions`, `extensionToLanguage`, `env`, `settings` (answers `workspace/configuration`), `initializationOptions`, `startTimeoutMs`, `restartOnCrash`, `maxRestarts`. Trusted plugins can declare servers in `.lsp.json`.

**Python (pyright).** With `pyright-langserver` installed outside the workspace (`pip install pyright` or `npm i -g pyright`) and Python files in the project, Python uses it with no configuration: no `lsp.servers` entry and no `pyrightconfig.json` needed. Pyright analyses the whole workspace (a `src/` folder is on the search path when you have no pyright config), resolves imports through the project's virtual environment (`$VIRTUAL_ENV`, else `.venv/`, `venv/` or `env/` in the project: an environment inside the project is read for its packages but never run, unless you allow workspace code), opens files only, and does no network access. `"lsp": {"servers": {"python": false}}` turns it off; `"python": "pyright-langserver --stdio"` or a spec (`settings` for the `python.analysis.*` options) configures it. Without any Python server the `code_*` tools fall back to name matching and say so in one line (`no Python language server found ...`).

**Document sync.** Tugline keeps the server's copy of each document equal to what its own tools wrote: `didOpen` the first time a file is touched (a navigation request or a post-edit check), `didChange` with the next version and `didSave` after every write by Tugline (`edit_file`, `multi_edit`, `write_file`, `apply_patch` and its rollback when a multi-file patch fails part way, `notebook_edit`, `code_apply`, `/undo`, `/rewind` and other checkpoint restores, `/doc`), `didClose` for a file Tugline deletes (an `apply_patch` delete or move, an undone new file), and `didClose` when the session ends or when more than `lsp.maxOpenDocuments` (default 64) documents are open (the least recently used is closed). So definitions, references, rename previews and the diagnostics in an edit's result always reflect the edit, before anything is saved elsewhere. A server that is not running is not started by an edit.

Tools: `code_definition`, `code_references`, `code_symbols`, `code_hover` (`kind`: hover, type_definition, implementation), `code_calls` (incoming / outgoing), `code_diagnostics` (`fixes: true` lists quick fixes with ids), `code_rename_preview` (returns an id), `code_apply` (applies a rename or a fix to every file at once: asked like any edit, protected files refused, a checkpoint first, undo with `/rewind <id>`).

Safety (all servers, pyright included): servers always start through the OS sandbox (even with `shell.sandbox: "none"`; where none is available they need `"lsp": {"allowUnsandboxed": true}` in `~/.tugline/config.json`) with a scrubbed environment; code inside the workspace (where the agent can write) is never loaded unless you set `"lsp": {"allowWorkspaceBinaries": true}` there: not a server binary, not a script or `--option=path` argument naming a workspace file, not interpreter code paths (`PYTHONPATH`, `NODE_OPTIONS` …) in the server's env, and not the project's own TypeScript (the TypeScript server is pointed at a tsserver outside the workspace: the one next to the server, Tugline's own, or the global one); in VS Code the `code_*` tools use the editor's language features; `code_diagnostics` pulls diagnostics (LSP 3.17) from servers that offer them, including files no one opened; servers named in an untrusted project config are ignored; a server can never write files: its `workspace/applyEdit` requests are refused, and the server process itself runs with the workspace read-only inside the sandbox (rust-analyzer's `cargo check` and clangd's on-disk index then can't write `target/` or `.cache/clangd`; allow that with `"lsp": {"allowWorkspaceWrites": true}` in `~/.tugline/config.json`, never from a project), and it can't run its own commands; only stdio servers are supported. For pyright specifically: a `pythonPath` in the project's `pyrightconfig.json` or `[tool.pyright]` (an interpreter pyright would run, in a file the agent can write), or a `python.pythonPath` setting naming a project file, stops the server from starting until you allow workspace code at user scope; a `pyright-langserver` found on a `PATH` entry inside the project is not used. A crashed server restarts on the next request with its open files (up to `maxRestarts`). `/lsp` (or `tug lsp`) shows each server's source, state, pid, restarts and errors; `/lsp restart [name]` restarts one.

## 8. VS Code

### Getting started
Install the `.vsix` (see the README), click the Tugline icon, then **Settings** (the gear) → **Connections** → **Add a connection**. Each connection's API key goes to SecretStorage, sent only to the server it was saved for (**Tugline: Change the API Key** opens the connection in use). **Tugline: Test LLM Connection** re-runs the probe.

The panel has chat tabs and four views: **Chat**, **Checkpoints**, **MCP & Skills** and **Settings**. The **Agents** and **History** tree views sit next to it. The toolbar has the model picker, reasoning effort, permission mode and the context meter. The status bar shows the model and the sandbox state (the same line as the CLI banner): a warning background means commands run unsandboxed in `auto` or `yolo` mode, an error background means a required sandbox is missing and commands are refused.

### Everyday tasks
- **Review agent edits.** In `acceptEdits`, `auto` and `yolo` modes, edits land at once and appear in the Changes list above the composer. Use Diff / Keep / Undo per file, or the CodeLens Keep | Undo per hunk in the editor, or Keep all / Undo all. What you type yourself outside the agent's changes is never undone; if you type *inside* a changed hunk, that typing becomes part of the hunk and Undo of the hunk reverts it too. In `ask` mode you approve each edit in a diff first.
- **Inline edit.** Select code, Ctrl/Cmd+Alt+K, type the instruction. Accept or reject per hunk, or all with Ctrl/Cmd+Shift+Enter / Ctrl/Cmd+Shift+Backspace.
- **Add context.** Type `@` for files, folders, `@problems[:path]`, `@terminal`, `@git[:commit]`, `@url:<…>` and `@skill:<name>`. Ctrl/Cmd+Alt+L adds the selection.
- **Images.** Paste or drop PNG, JPG or WebP (up to 5 MB).
- **Steer.** While a run is going, Enter queues a message and Steer injects it at the next tool boundary. ✎ on an earlier message edits and resubmits it, optionally restoring files from that run's checkpoint.
- **Restore.** The Checkpoints view offers "Changes since", "Restore files" and "Restore files + chat".
- **Run sessions in parallel (Agents view).** The Agents view lists every chat and the background jobs it started: status (idle, queued, running, blocked, done, failed, stopped), the verified / failed / unverified result of the last run when the core reports one, queued prompts, and for worktree sessions the branch and diff stats. Click a row to open its chat. A session waiting for an approval shows **blocked**; answer it from the view (❓). **New Session in a Worktree** (branch icon) starts a chat whose agent works in its own `git worktree` on a new `oh/<id>` branch off HEAD, so several sessions can edit the same files without colliding. End a worktree session with **Merge** (its work is committed on the branch and merged into your current branch; a conflict aborts the merge and keeps the branch) or **Discard** (the worktree and branch are deleted). Either way `git worktree list` is back to your own worktrees.
- **Comment on agent changes.** On files with pending agent changes, the comment "+" appears in the gutter of each changed hunk. Write what should change and press **Add Comment for the Agent**. Comments stay as drafts until **Send N comments to the agent** (status bar, or the comment thread's title bar). They go to the chat whose agent made the change as one message, each with its path, line and the commented code: a steer if that agent is running (it sees it at the next tool boundary), else a new prompt. Sent comments are cleared.
- **Preview your app and point at elements.** **Tugline: Open Preview** shows a page (your dev server; loopback hosts by default, more with `tugline.preview.allowHosts`) in a side panel, rendered by the headless browser driver. Clicks and scrolling go to the page. Press **Pick element** and click: the element's accessibility ref, role and name, a CSS selector, computed styles and its likely source location are attached to your next message (`<attached_context source="element">`), and an `@file:lines` mention of the source is put in the composer. Navigation to a host that is not allowed is refused, and every request the page makes passes the SSRF guard.
- **Next-edit suggestions** (opt in, `tugline.nes.enabled`). After you edit, a Zeta-format model predicts the next change from your recent edits and the code around the cursor. The text it would replace is struck through and the new text appears as ghost text. When the suggestion is elsewhere, a hint says where: Tab jumps there, Tab again applies it, Esc dismisses. Requests that take longer than `tugline.nes.latencyMs` (400 ms) are cancelled. The suggested model is `zed-industries/zeta` (Apache-2.0, a Qwen2.5-Coder-7B fine-tune) served by vLLM (`vllm serve zed-industries/zeta`) or llama.cpp with a `/v1/completions` endpoint; set `tugline.nes.profile` to that profile.
- **Voice input** (opt in, `tugline.voice.enabled`). Press Ctrl/Cmd+Alt+V or 🎤 to start recording and again to stop. The audio is recorded locally (sox, ffmpeg or arecord), sent to your transcriber and dropped; it is never written to disk. The text lands in the composer for you to edit and send. Set `tugline.voice.transcriber` to a profile whose server has `/v1/audio/transcriptions` (whisper.cpp `whisper-server`, faster-whisper, vLLM), or `tugline.voice.url` to the full URL (no API key is sent to it). A transcriber that is not on this machine or your LAN asks before the first recording.
- **Stop everything.** Ctrl+Alt+Shift+Esc (Emergency Stop) aborts every chat, trips the automation kill switch in every Tugline process (STOP file) and interrupts visible terminals. **Tugline: Resume Automation** clears it.

### Commands

| Command | Title | Key |
|---|---|---|
| `tugline.newChat` | New Chat | |
| `tugline.stop` | Stop | |
| `tugline.clearChat` | Clear Chat | |
| `tugline.undo` | Undo Last Agent Edit | |
| `tugline.configure` | Connections (model endpoints) | Opens Settings → Connections in the panel |
| `tugline.configureWizard` | Add a Connection | Opens the provider gallery in the panel |
| `tugline.setApiKey` | Change the API Key | Opens the connection in use, in the panel |
| `tugline.testConnection` | Test LLM Connection | |
| `tugline.addSelection` | Add Selection to Chat | Ctrl/Cmd+Alt+L (with a selection) |
| `tugline.openConfig` | Open Project Config (.tugline/config.json) | |
| `tugline.showLog` | Show Log | |
| `tugline.showView` | Show View | |
| `tugline.inlineEdit` | Edit Selection with AI… | Ctrl/Cmd+Alt+K |
| `tugline.inlineAccept` | Accept Inline Edit | Ctrl/Cmd+Shift+Enter (inline diff visible) |
| `tugline.inlineReject` | Reject Inline Edit | Ctrl/Cmd+Shift+Backspace (inline diff visible) |
| `tugline.review.keepHunk` / `undoHunk` | Keep Change / Undo Change | |
| `tugline.review.keepFile` / `undoFile` | Keep / Undo Agent Changes in This File | |
| `tugline.review.keepAll` / `undoAll` | Keep / Undo All Agent Changes | |
| `tugline.review.openAll` | Review All Agent Changes | |
| `tugline.emergencyStop` | Emergency Stop (all agents and automation) | Ctrl+Alt+Shift+Escape (all platforms) |
| `tugline.resumeAutomation` | Resume Automation (after an emergency stop) | |
| `tugline.openReplay` | Open Browser Run Replay… | |
| `tugline.history.resume` / `rename` / `delete` / `search` / `clearSearch` / `refresh` | History view actions | |
| `tugline.agents.newWorktreeSession` | New Session in a Worktree | |
| `tugline.agents.open` / `answer` / `stop` / `merge` / `discard` / `refresh` | Agents view actions | |
| `tugline.reviewComments.send` | Send Review Comments to the Agent | |
| `tugline.reviewComments.clear` | Discard Review Comments | |
| `tugline.preview.open` | Open Preview (pick elements for the chat) | |
| `tugline.preview.pick` | Pick Element in Preview | |
| `tugline.nes.trigger` | Suggest Next Edit | |
| `tugline.nes.accept` / `dismiss` | Accept (jump, then apply) / Dismiss Next Edit | Tab / Esc (suggestion visible) |
| `tugline.voice.toggle` | Voice Input (push to talk) | Ctrl/Cmd+Alt+V (voice enabled) |
| `tugline.openWiki` | Open Wiki (builds it first if there is none) | |
| `tugline.generateDocs` | Generate Docs for Selection (`/doc` at the cursor; editor context menu) | |

### Parity features (v1.2)
- **Auto-approve…** (chat view title, or the command): tick what may run without asking: read-only commands, edits in the workspace, web fetch/search, the browser, the tools of MCP servers you pick, auto mode with the safety classifier, or everything (yolo). They are written as permission configuration in `~/.tugline/config.json` (`ide.autoApprove` lists them); deny rules, protected paths, secret files, the sandbox and managed policy still apply. "Read-only commands" is not a list of wildcard rules: it sets `permissions.readOnlyCommands`, and a command runs unasked only when the read-only checker accepts it (`ls`, `cat a.txt`, `git status`, `grep -rn TODO src`, pipes of such commands) on files inside the workspace; `find -exec/-delete/-fprint`, `git --output`, redirections, `$VAR`/glob expansion, `.env` and other secret files, and any path outside the workspace still ask. "MCP servers" writes one rule per server you name (`mcp__<server>__*`), never all servers. Reading outside the workspace is not offered: it would cover credential stores.
- **Task board** and **Arena** views (Agents view title buttons): see "Task board and arena" above.
- **History**: star sessions (listed first), export (Markdown, HTML, JSON), delete all (favourites kept; to the trash), size.
- **Editor**: *Explain Code*, *Improve Code* (editor context menu), the *Fix with Tugline* quick fix on any diagnostic, *Add Terminal Output to Tugline Chat* (terminal context menu), *Focus Chat Input* (Ctrl/Cmd+'), *Generate Commit Message* (Source Control title; fills the message box, never commits), notebook *Explain / Improve Cell* and *Generate Cell*, *Compare Checkpoint with Current Files*, *Copy Conversation*, *Star / Unstar a Model* (`tugline.favoriteModels`).
- **Editor context** (`tugline.ideContext`, off by default): each prompt carries the open editors, the active file and cursor, and the selected text.
- Every `/command` of the CLI's shared set (`/export`, `/copy`, `/diff`, `/btw`, `/commit`, `/recap`, `/effort`, …) also works in the chat.

### Settings

Settings marked *app* are application-scoped: a workspace's `.vscode/settings.json` cannot set them.

| Setting | Default | Scope | Meaning |
|---|---|---|---|
| `tugline.baseUrl` | `http://localhost:11434/v1` | app | OpenAI-compatible base URL |
| `tugline.model` | `qwen3-coder:30b` | | model name |
| `tugline.contextWindow` | `32768` | | context window in tokens |
| `tugline.maxOutputTokens` | `8192` | | max tokens per reply |
| `tugline.temperature` | `0.2` | | sampling temperature |
| `tugline.toolMode` | `auto` | | `auto` / `native` / `text` |
| `tugline.vision` | `false` | | the model accepts images |
| `tugline.extraHeaders` | `{}` | app | extra HTTP headers |
| `tugline.permissionMode` | `ask` | app | `ask` / `acceptEdits` / `plan` / `auto` / `yolo` |
| `tugline.promptStyle` | `full` | | `full` / `compact` |
| `tugline.shellMode` | `shell` | app | `shell` / `allowlist` |
| `tugline.protectedPaths` | `[".git/**"]` | | globs the agent may never modify |
| `tugline.autoValidate` | `false` | app | validator subagent before finishing |
| `tugline.review` | `auto` | app | independent reviewer before the final answer: `auto` / `always` / `off` (`agent.review`) |
| `tugline.webSearchProvider` | `duckduckgo` | app | `duckduckgo` / `searxng` / `brave` / `tavily` / `none` |
| `tugline.searxngUrl` | `""` | app | SearXNG URL |
| `tugline.mcpServers` | `{}` | app | MCP servers, `.mcp.json` shape |
| `tugline.maxTurns` | `60` | app | turns per prompt |
| `tugline.autoSave` | `true` | | save after an agent edit unless you had unsaved changes |
| `tugline.visibleTerminal` | `false` | app | run commands in a visible terminal |
| `tugline.planProfile` | `""` | | profile for Plan mode (`routing.planner`) |
| `tugline.inlineEditProfile` | `""` | | profile for inline edits (empty = chat's) |
| `tugline.visionProfile` | `""` | | vision profile that describes pasted images |
| `tugline.ocr` | `false` | | OCR pasted images with tesseract |
| `tugline.notifications` | `true` | | notify on long runs and waiting approvals |
| `tugline.notifyAfterSeconds` | `30` | | threshold for "run finished" notifications |
| `tugline.autocomplete.enabled` | `false` | | tab autocomplete (FIM) |
| `tugline.autocomplete.profile` | `""` | | profile with the FIM endpoint |
| `tugline.autocomplete.endpoint` | `completions` | | `completions` / `llama-infill` |
| `tugline.autocomplete.template` | `qwen` | | `qwen` / `codestral` / `deepseek` / `suffix` |
| `tugline.autocomplete.debounceMs` | `250` | | debounce |
| `tugline.autocomplete.maxTokens` | `128` | | max tokens per completion |
| `tugline.browser.enabled` | `false` | app | give the agent the `browser_*` tools |
| `tugline.approver.enabled` | `false` | app | auto-mode approver |
| `tugline.approver.profile` | `""` | app | approver profile |
| `tugline.preview.allowHosts` | `[]` | app | preview hosts besides loopback (`*.test` style patterns) |
| `tugline.nes.enabled` | `false` | app | next-edit suggestions |
| `tugline.nes.profile` | `""` | app | profile with the next-edit model's `/v1/completions` |
| `tugline.nes.latencyMs` | `400` | | cancel a next-edit request after this long |
| `tugline.nes.maxTokens` / `nes.debounceMs` | `512` / `150` | | |
| `tugline.voice.enabled` | `false` | app | push-to-talk voice input |
| `tugline.voice.transcriber` | `""` | app | profile serving `/audio/transcriptions` (its key is used) |
| `tugline.voice.url` | `""` | app | or the full transcription URL (no key sent) |
| `tugline.voice.model` / `voice.language` | `whisper-1` / `""` | | model name, language hint |
| `tugline.voice.recorder` | `auto` | | `auto` / `sox` / `ffmpeg` / `arecord` |
| `tugline.voice.maxSeconds` | `60` | | a recording stops by itself after this long |

VS Code settings override the config files. Other sections (desktop, sandbox, limits, schedules) are set in `~/.tugline/config.json`; the extension reads it too. Pending review state lives in `workspaceState`; chat titles in `~/.tugline/sessions/<project>/titles.json`; deleted chats move to `…/trash/`.

---

## 9. Browser automation

Turn it on with `"browser": { "enabled": true }` (or `tugline.browser.enabled`). It needs Playwright (an optional dependency that `npm install` installs unless optional dependencies are omitted) and a Chromium build (`npx playwright install chromium`, or the system Chrome); `TUG_CHROMIUM_PATH` or `browser.executablePath` point at a specific binary.

- **Tools.** `browser_open`, `browser_navigate`, `browser_snapshot`, `browser_act`, `browser_type`, `browser_key`, `browser_scroll`, `browser_wait`, `browser_extract`, `browser_verify`, `browser_tabs`, `browser_dialog`, `browser_download`, `browser_screenshot`, `browser_point`, `browser_task`, `browser_close`.
- **How the model sees a page.** An accessibility tree with `[ref=…]` handles, pruned and capped at `browser.snapshotTokens` (5000). Each action returns `outcome` (confirmed, suspected_noop, failed, refused, partial), a diff and an optional `expect` check.
- **Cascade.** `browser_task "<goal>"` tries preconditions (CAPTCHA, login walls), then a plain guarded fetch, then a recorded recipe, then a small-model sub-loop over the tree, then pixels.
- **Guards in code.** At most `browser.maxActionsPerTurn` (2) actions per turn, and dropdown openers, submits and navigation alone in their turn; `actionsPerMinute` (60); 3 identical actions stop; destructive clicks need an `expect`; dialogs are never auto-accepted.
- **Profiles.** `isolated` (default, fresh), `persistent:<name>` (keeps logins in `~/.tugline/browser-profiles/<name>`; the name is letters, digits, `_` and `-` only), `attached` (your Chrome over a debug port; see below), `extension` (tabs you share from your everyday browser through the Tugline extension; see below). The agent's `browser_open` may only pass `isolated` or exactly your configured `browser.profile`; any other profile (another `persistent:<name>`, with its sign-ins) is asked once per profile and session, and refused when no one can answer (headless runs).
- **Network safety.** Launched browsers send every request and redirect through a local egress proxy with the SSRF guard. Localhost and intranet hosts need `web.allowHosts`. WebRTC UDP is disabled.
- **Secrets.** Store a value with `/browser secret <name>` (asked from you, never through the model), or `TUG_SECRET_<NAME>`. The model types it with `browser_type {secret: "secret://name"}`. The value is masked in snapshots, screenshots and recordings. `/browser secrets` lists names.
- **Handoff.** Card fields, pay/checkout submits, OTP/2FA fields and CAPTCHAs return `needs_human` or `blocked_captcha`. `browser.allowPayments: true` lifts the payment rule.
- **Text-only pixels.** `"perception": { "backend": "ocr" }` uses tesseract regions for canvas content; `"grounder"` uses a UI-grounding VLM (`perception.grounder.baseUrl`, `model`). Vision profiles get screenshots with set-of-marks instead.
- **Attach to your Chrome.** Start Chrome with `--remote-debugging-port=9222 --user-data-dir=/tmp/oh-chrome` (a non-default profile dir), then set `browser.cdpUrl: "http://127.0.0.1:9222"` and `browser.attachedAllowDomains: ["github.com"]`. The agent asks once per session; navigation outside the list is refused. Closing the session closes the agent's own tabs and disconnects.
  - Your Chrome doesn't go through the egress proxy, so the agent checks every request and redirect hop of the tabs it opened (cross-site iframes included) at the DevTools `Fetch` stage, before it is sent (since v1.1). A page or redirect outside `attachedAllowDomains` is refused, and so is any request to a private, loopback or metadata address (unless the host is in `web.allowHosts`). Images, scripts and other subresources from public third-party hosts (CDNs) load normally; set `browser.attachedStrictSubresources: true` to require those on the allowlist too.
  - Your other tabs are never intercepted or driven.
  - Not covered in attached mode: the very first request of a popup (checked as soon as it opens, and a refused popup is blanked), requests made by a site's service worker, redirect hops of worker requests, and DNS rebinding (Chrome resolves names itself). For untrusted sites, prefer the default `isolated` profile, which goes through the egress proxy.
- **Your real browser, through the extension (v1.1).** Since Chrome 136 the debug port needs a separate profile, which has none of your logins. The Tugline extension (`browser-extension/`, Chrome or Edge, MV3) works in your normal profile instead:
  1. `tug browser-extension pair` prints the folder to load (`chrome://extensions` → Developer mode → **Load unpacked**), the server URL and a pairing token. The token lives in `~/.tugline/browser-extension.json` (mode 0600); `--rotate` replaces it.
  2. In the extension's options page, paste the URL and token, and list the **sites the agent may use**. A page must be on this list *and* on `browser.attachedAllowDomains`; the extension and the harness each refuse on their own.
  3. Run `tug serve` and set `browser.extensionEnabled: true`. On a page you want help with, click the toolbar button (**Share this tab with Tugline**). Only tabs you share are ever visible to the agent. It cannot open, pick or share tabs itself, and a popup a shared tab opens is not shared.
  4. The agent uses `browser_open {profile: "extension"}`. It asks once per session, shows a banner, and then has the same `browser_*` tools, snapshots, `expect` checks and masking as any profile. Page content is wrapped as untrusted.
  - **While an agent is connected**, Chrome shows its "started debugging this browser" bar and the button shows a red **ON**. The extension guards every request of the shared tab, its cross-site iframes and its workers before they are sent. It refuses top-level pages outside both lists, private, loopback and metadata addresses (unless in `web.allowHosts`), and with "strict subresources" checked, third-party subresources too. It also asks the harness, which resolves DNS and applies the SSRF guard. Cookie reads, new tabs and browser-wide commands are not available through the extension.
  - **Secrets.** `secret://` values are filled into the page by the extension, travel only over the paired localhost socket, and are never returned or shown to the model.
  - **Stop.** `/browser stop` (or Emergency Stop) detaches every shared tab within a second and stops sharing. So do the options page's **Stop** button and cancelling Chrome's debugging bar. You share again when you want to.
  - Not covered: a site's service-worker requests, and DNS rebinding (Chrome resolves names itself).
- **Teach a workflow by doing it (v1.1).** `tug record-skill <name> --url <start page>` opens a browser (profile `persistent:demo` by default, so logins you make there persist; `--profile` to change). Do the task once, then press Enter in the terminal.
  - What you click, type, check and select is recorded by the element's role and name (the same semantic keys replay uses). Your page scripts and synthetic events are ignored.
  - **Password, one-time-code and card fields are masked as you type**: their values are never read. They become `secret://<skill>/<field>` refs; store each once with `/browser secret <skill>/<field>`.
  - Other typed text becomes a **parameter** (`{{username}}`). Its value is used once, in memory, for the verification run, and never written. Choices you selected become parameters with that choice as the default. A navigation after an action becomes a URL check on it, and text that appeared at the end becomes a final check, without words from what you typed.
  - You then see the draft (steps, inputs, secrets) and the result of a **strict replay with no model**, and nothing is saved until you say yes. It writes `<workspace>/.tugline/skills/<name>/SKILL.md` (`--user` for `~/.tugline/skills`), an L2a recipe in `browser.recipesDir`, and the masked, parameterised trajectory under `.tugline/runs/demo-<name>-…/`.
  - Edit the SKILL.md freely. The agent runs the skill with `browser_task {goal: "<name>", url, params: {…}}`, which replays the recipe with no model (`path: L2a`) and falls back to the tree if the page changed.
  - `tug record-skill <name> --from <runDir>` turns an existing browser or desktop recording into a skill the same way (`--yes` skips the prompt, `--no-verify` the replay).
- **Recording and replay.** Runs are recorded to `<ws>/.tugline/runs/<session>/` (`browser.record`). `tug replay <run> --check` replays strictly with no model and exits 0/1; `--heal` repairs renamed selectors; `--export flow.spec.ts` writes a Playwright test; `--recipe <name>` saves an L2a recipe to `~/.tugline/recipes/`; `--html` writes a report. VS Code: **Tugline: Open Browser Run Replay…**.
- **Stop.** `/browser stop` closes every browser session; tools refuse until `/browser resume`. Emergency Stop and `tug emergency-stop` do the same.

---

## 10. Desktop automation

> **Experimental (1.8).** Desktop control is off by default and needs `"experimental": { "desktop": true }` in `~/.tugline/config.json` as well as `desktop.enabled`. While it is off, no `desktop_*` tool is offered to the model and `tug desktop-sandbox`, `tug desktop-replay` and `/desktop` print "Desktop control is experimental and off. Enable it with "experimental": { "desktop": true } in ~/.tugline/config.json." (the CLI exits 2). `tug emergency-stop` and `/desktop stop|resume` always work.

Turn it on with:
```jsonc
"experimental": { "desktop": true },
"desktop": { "enabled": true, "autoApproveApps": ["Calculator"] }
```
Desktop control is user or managed scope only: a project's `.tugline/config.json` can never switch it on, set `autoApproveApps` or choose the driver command. It may only tighten (`enabled: false`, more `denyApps`, `requireExpectForDestructive: true`); anything else is ignored and reported with the other ignored project settings.

**Backends** (`desktop.backend`):
- `cua` — cua-driver (`pip install cua-driver`; pinned to 0.37 by `desktop.cuaDriverVersion`). On macOS grant Accessibility to CuaDriver.app.
- `sidecar` — our Linux AT-SPI sidecar (needs `python3-gi gir1.2-atspi-2.0 at-spi2-core xdotool`, X11 recommended) or Windows UIA sidecar (PowerShell).
- `sandbox` — the Docker desktop from `tug desktop-sandbox up [--build]` (watch it at `http://127.0.0.1:6080/vnc.html`; `down` removes it).
- `auto` (default) — cua-driver when on PATH, else the OS sidecar.

**Tools.** `desktop_apps`, `desktop_windows`, `desktop_snapshot`, `desktop_act`, `desktop_set_value` (accepts `secret://`), `desktop_type`, `desktop_key`, `desktop_menu`, `desktop_scroll`, `desktop_verify`, `desktop_screenshot`, `desktop_point`, `desktop_clipboard`, `desktop_electron`. Only the main agent gets them.

**Approvals.** Every action asks unless its app is in `autoApproveApps`, in every permission mode (in yolo mode the tool asks "Allow <app> for this session"; with no user it returns `needs_human`; in auto mode the auto-mode floor sends it to you). `desktop_point` asks unless `desktop.allowPoint`. Clipboard access and Electron relaunches always ask. Plan mode denies.

**What happens on an action.** Resolve the ref, run the guard (kill switch, self-protection, destructive needs `expect`, fence, rate limit), act, re-scan, diff, check `expect`. An unchanged window gives `suspected_noop`. An empty tree is diagnosed: `permissions`, `not_activated` (the window is activated and re-scanned once), `qt_a11y_off`, `electron_opaque` (use `desktop_electron`), `canvas` (use `desktop_screenshot` regions + `desktop_point`).

**Self-protection.** The agent never acts on the harness process, its parent terminal or editor, VS Code, or apps in `desktop.denyApps`.

**Kill switch.**
- `tug emergency-stop` from any terminal, or `touch ~/.tugline/STOP`. Every Tugline process stops desktop and browser automation within a second.
- Ctrl+C twice during a run, `/desktop stop`, or VS Code Emergency Stop.
- Resume with `/desktop resume` or `tug emergency-stop --clear`.

**Recording.** Desktop runs go to `.tugline/runs/<session>-desktop/`. `tug desktop-replay <dir> --check` replays strictly with no model.

---

## 11. Editors, server, SDK, MCP and plugins

### ACP editors
`tug --acp` (or `tug acp`) speaks the Agent Client Protocol on stdio. The README has the Zed, JetBrains and Neovim configuration. File reads and writes go through the editor (unsaved buffers included); shell commands see the disk. Approvals use the editor's permission dialog. `ask_user` has no ACP equivalent, so questions get "no user available". Sessions can be reloaded; `~/.tugline/acp-sessions.json` maps ACP ids to journals.

### Server mode
```bash
tug serve                       # ws://127.0.0.1:7878, prints a token on stderr
tug serve --stdio               # JSON-RPC over stdin/stdout, no token
tug serve --with-daemon         # also runs the scheduler and serves /hooks/<id> on the same port
```
> **Single-user.** `tug serve` is a companion process for **one user on one machine**: it listens on loopback. The server token is the owner's; anyone who can read `~/.tugline/server.json` or reach the port with it acts as you. Do not expose it to other people (a shared host, a port forward for a team, a reverse proxy without its own authentication) and do not treat it as a multi-user service. For a team, run one server per user, and put model access and shared budgets behind your company's model gateway, which sees every request (a local server and its limits run on a machine the user controls).

**Per-client tokens (R16).** Give each client (an editor, a CI job, a script) its own token instead of the server token:
```bash
tug serve tokens add ci-runner    # prints a client token once (stored hashed in ~/.tugline/server-tokens.json)
tug serve tokens list
tug serve tokens revoke ci-runner
```
- A client token sees and addresses only the sessions it created or loaded, from any number of connections. Another client's session id answers "unknown session", exactly like a missing one, so the id is not even confirmed.
- `session/list` and the saved-session list show only the client's own sessions.
- The server token (the owner) can address every session and manage tokens over RPC (`tokens/issue`, `tokens/list`, `tokens/revoke`). Revoking by id or by label, over RPC or with the CLI, closes every open connection of that token (a running server notices a CLI revocation within a second). A corrupt `server-tokens.json` is never overwritten: a `.corrupt` copy is kept, no token is issued or accepted until you fix or remove the file, and the error says so.
- This separates the clients of one user's server. It is not multi-user authorisation (no SSO or roles).

- Binds 127.0.0.1 only. The token is random (or `TUG_SERVER_TOKEN`) and also written to `~/.tugline/server.json` (0600, removed on exit). The first message must be `auth {token}`.
- WebSocket upgrades with an `Origin` header are refused unless listed in `server.allowedOrigins`; the `Host` header must be loopback.
- An approval with no client attached, a client that leaves, or no answer within `server.interactionTimeoutMs` (5 min) becomes a recorded deny.
- `server.allowedRoots` restricts session workspaces.
- Methods: `auth` (answers with the principal: `owner` or `client:<id>`), `tokens/issue|list|revoke` (owner only), `initialize`, `session/create|list|load|delete|subscribe|unsubscribe|prompt|steer|enqueue|abort|command`, `session/permissionReply|askReply|planReply|elicitReply`, `config/get` (redacted), `config/set` (only `permissionMode`, `profile`, `outputStyle`), `checkpoints/list|restore`, `jobs/list`, `remote/run`.
- Clients: `OhClient` (`tugline/sdk`), `sdk/python/tugline_client.py` (stdlib only; WebSocket or `spawn(["tug","serve","--stdio"])`) and the Java SDK in `sdk/java` (JDK only; WebSocket; see "Java SDK" below). All three answer an approval, question, plan or MCP form with a refusal when there is no handler or the handler fails.

`tug daemon` listens on port 7880 (`schedule.port`) and `tug channels start` on 7879, so all three can run together. `tug serve --with-daemon` serves the webhook routes on the server port instead. Every one of these listeners binds 127.0.0.1 only; see "Receiving webhooks from outside" in [§12](#schedules-and-triggers).

### Remote agents
Off by default. On the build box: `tug serve --remote` (add `--allow-local-repos` for local paths and `file://`). Reach it through an SSH tunnel or a TLS reverse proxy, since it binds loopback only. From a clone on your machine:
```bash
TUG_SERVER_TOKEN=… tug remote run --server ws://127.0.0.1:7878 "fix the failing test"
```
The server clones your `origin` and branch into `~/.tugline/remote-workspaces/` (hooks and submodules off), runs the prompt in `acceptEdits` mode (`server.remote.mode`), streams approvals to your terminal (no TTY = deny), and returns a patch. You review it; `git apply --check` runs first. `--yes` applies without asking, `--no-apply` never applies, `--patch-file f` saves it. Only https, ssh and `git@` URLs are accepted.

### SDK
```ts
import { createAgent, defineTool, defineSkill, run, connect } from 'tugline/sdk';
```
See `examples/sdk/basic.mts`. `defineTool` requires `kind` so you choose the permission class. Your tools are always sent to the model, also when tool search defers the harness's own tools (more than `agent.toolSearchThreshold` tools); `defineTool({ defer: true, ... })` lets tool search defer one too. Without an `onPermission` handler every ask is denied and recorded. The config goes through `loadConfig`, so trust and managed policy apply.

#### Java SDK
`sdk/java` is a Java 17+ client for `tug serve` with no runtime dependencies beyond the JDK (`java.net.http`, plus a small hand-written JSON reader and writer). It is built with Maven (`npm run sdk:java`, or `mvn -f sdk/java/pom.xml verify`) and documented in [sdk/java/README.md](../sdk/java/README.md).
```java
try (TuglineClient c = TuglineClient.builder("ws://127.0.0.1:7878").token(System.getenv("TUG_SERVER_TOKEN"))
        .handlers(ClientHandlers.none()
            .onEvent((sid, e) -> { if (e instanceof AgentEvent.TextDelta t) System.out.print(t.text()); })
            .onPermission((sid, req) -> req.kind().equals("read") ? PermissionAnswer.allow() : PermissionAnswer.deny()))
        .connect()) {
  SessionInfo s = c.createSession("/path/to/repo", PermissionMode.ASK, null);
  RunSummary r = c.prompt(s.sessionId(), "Fix the failing test");
}
```
- Same decisions as the TypeScript and Python SDKs: the cross-SDK contract scenarios run through all three (`test/parity/parity.test.ts`, "V8 parity: SDKs"; the Java run needs a JDK and skips with the reason without one).
- An approval, question, plan or MCP form whose handler throws, returns `null` or exceeds `interactionTimeout` is denied (permission), answered `""` (question), not approved (plan) or cancelled (MCP form); with no handler it is denied, `""`, not approved, declined. `promptAsync(...).cancel(true)` and `abort(sessionId)` stop a run.
- The token is sent once in `auth` and never logged or shown in an error message. `wss://` verifies the certificate and host name (no switch to turn that off); plain `ws://` is refused for non-loopback hosts unless `allowInsecureRemote(true)`. Connect, request, prompt and interaction timeouts, a 32 MiB message limit and a bounded inbound queue are on by default.

### MCP
- Configure servers in `mcpServers` or `.mcp.json` (stdio `command`/`args`/`env`, or `url`/`headers`). Calls ask unless the server is `trusted: true` or an allow rule matches.
- Tools appear as `mcp__<server>__<tool>`. Each tool's definition (name, description, input and output schema, annotations) is fingerprinted at connect, in any server order. If a definition changes during the session, or the server cannot be re-listed before a call, the call is blocked (fail closed). The fingerprints are also kept per server in `~/.tugline/mcp-pins.json`: a tool whose definition changed while the session was closed is not offered after a restart (the warning says so) until you review it and run `tug mcp approve <server>`, which forgets the pin so the next connect pins what the server offers. The pin of a tool the server stops listing is kept, so a tool that comes back later must match it, and a tool that is new on a server you already approved (trusted or not) is not offered until `tug mcp approve <server>` either. Descriptions, titles, every string and key in the input and output schemas (`examples`, `default`, `enum`, `x-*` …), annotations, and hidden characters (zero-width, bidirectional controls, tag characters, variation selectors other than an emoji's own, Hangul fillers and other format characters) are scanned for injection. Tool names cut to 64 characters or colliding after sanitising get a hash suffix, so no tool is dropped. A server whose name contains `__` or ends in `_` once sanitised is not started (its `mcp__<server>__<tool>` names could be confused with another server's): rename it; and if two servers ever claim the same tool name, that tool is withdrawn from both.
- `mcp_resource {server, uri?}` lists or reads resources. Prompts become `/mcp:<server>:<prompt>`.
- Elicitation forms are shown by the surface, or asked one field at a time; with no UI they are declined.
- OAuth: add `"oauth": true` (or `{clientId, clientSecret?, scope?, redirectPort?}`) to a `url` server and run `tug mcp login <server>`. Tokens go to `~/.tugline/mcp-oauth/<server>.json` (0600), bound to the server URL. `tug mcp logout <server>` removes them.
- `tug mcp search <query>` searches the public registry; `tug mcp list` shows configured servers and login state. VS Code's MCP & Skills view shows status, toggles enable and trust, searches the registry and adds servers. Its "Log in (OAuth)" button is not wired yet: run `tug mcp login <server>` in a terminal instead (tokens are stored under `~/.tugline`, which the extension also uses).

### Plugins
```bash
tug plugin install ./my-plugin --trust        # --trust is honoured for local paths only
tug plugin install https://github.com/acme/oh-tools.git --ref main
tug plugin marketplace add https://example.com/marketplace.json
tug plugin install tools@acme
tug plugin trust tools --yes                  # lets its hooks and MCP servers run
```
A plugin (`tugline-plugin.json` or Claude Code's `.claude-plugin/plugin.json`) contributes skills, agents and commands, which load once enabled, and hooks and MCP servers, which run only after `tug plugin trust`. Trust records a hash of every file, so any change voids it. Plugin hooks also need hook approval. Plugin MCP servers are named `<plugin>-<server>`, and a plugin can never mark its server `trusted`. State lives in `~/.tugline/plugins/`. `plugins.enabled: false` turns all plugins off. Managed `allowMcpServers`, `allowSkills` and deny rules apply to plugins too.

### Output styles and status line
- `outputStyle`: `default`, `concise`, `explanatory`, or `custom:<name|file>` (looked up in `.tugline/output-styles`, `.claude/output-styles` and the home equivalents; `.md` or `.txt`). `/output-style <style>` switches from the next prompt.
- `statusLine: { "command": "~/bin/oh-status.sh" }` gets JSON on stdin (`model`, `cost`, `context.percent`, `mode`, `workspace`, `session_id`) and its output (3 lines max, 2 s timeout) is shown above the CLI prompt. A command set only in project config needs `/statusline approve`.

---

## 12. Schedules, webhooks, channels, review and telemetry

### Schedules and triggers
```bash
tug schedule add --cron "0 9 * * 1-5" --prompt "Summarise yesterday's git log into NOTES.md"
tug schedule add --watch "src/**/*.py" --prompt "Run the tests and fix new failures" --mode acceptEdits
tug schedule add --github pull_request.opened --prompt "Review the PR" --max-runs 10 --budget 2
tug schedule add --webhook --prompt "Handle the alert in the payload"
tug daemon                                     # runs them; Ctrl+C to stop
tug schedule install-service                   # launchd plist (macOS) or systemd user unit (Linux); Windows: not supported (it says so; run `tug daemon` from Task Scheduler or WSL)
tug schedule report --since 24h                # what ran, what was refused, what is waiting
```
Options for `add`: `--tz local` (cron is UTC by default), `--workspace`, `--profile`, `--mode`, `--name`, `--max-runs` (per day; default `schedule.defaultMaxRunsPerDay` 24), `--budget` (USD per day), `--run-budget` (USD per run), `--daily-tokens` / `--run-tokens`, `--daily-gpu-seconds` / `--run-gpu-seconds` with `--gpu-share 0..1`, `--isolation wait|worktree`, `--ignore-actor a,b`, `--debounce` (ms, for `--watch`).

**Budgets are reserved.** When an event is admitted, the run *reserves* its share of the day's window under a file lock: `--run-budget` if set, otherwise everything still unreserved. A second event that arrives while the first run is in flight therefore cannot get the same ceiling. It is refused (`governor_budget`, "reserved by runs in flight") unless `--run-budget` leaves room for it. When the run starts, the budget is checked again: if another process spent the window meanwhile, the run does not start, and its record says `status: budget`. When it ends, the reservation is replaced by what the run really spent. An exhausted window always means *refused*, never *unlimited*. For a local endpoint with no per-token price, budget in tokens (`--daily-tokens`) or GPU-seconds (`--daily-gpu-seconds`: wall time × `--gpu-share`, the fraction of the GPU the endpoint gets). The run stops before its next model call once its share is used.

**Pause, resume, cancel.** `tug schedule disable <id>` pauses a schedule. Its parked waits stay dormant: a matching event is kept on the wait (the latest one), and a time wait that comes due is not resumed. `tug schedule enable <id>` reactivates them, and the daemon's next tick delivers the kept event or resumes the due time wait, once. `tug schedule remove <id>` and `tug schedule cancel <handle>` invalidate waits: they never resume. `tug schedule waits` lists them with their state. Before a parked run resumes, it passes the same checks as a new run: the schedule must exist, be enabled and accept the event (addressed to it, not from an ignored actor), and the budget must have room. A claim on a wait is a lease until the resumed run is durable (`schedule.claimLeaseMs`, default 10 min). If the process dies in between, the daemon resumes it again after the lease expires.

**One writer per workspace.** A scheduled run holds the workspace's lease. A second schedule on the same repo waits for it (up to `workspaceLease.waitMs`, 30 min), or, with `--isolation worktree`, runs in its own git worktree, with its changes committed on an `oh/sched-…` branch. Interactive sessions (CLI, `tug serve`, VS Code) take the same lease for each run. They are never blocked by default: they run with a warning that names the other writer (`workspaceLease.interactive: "wait"` makes them wait instead). A session's background jobs keep the lease until they exit. `tug lease status [--all]` shows who holds what, and `tug lease break` removes a lease by hand. A dead holder's lease (stale heartbeat, or a process that is gone) is taken over automatically.

How a trigger is handled, in this order: per-source rate limit, dedupe on the delivery id, refusal of the harness's own events, parked waits, matching against schedules, then the daily run and budget window (each run's cost ceiling shrinks to what is left). Every step is logged to `~/.tugline/schedule/activity.jsonl` and shows in the report.

Runs are headless and use the schedule's `--mode`, default `ask`, which means every approval is denied and recorded. Your own `permissionMode: auto` never applies to a schedule. Event data is wrapped as untrusted. A scheduled run can call `wait_until` to park until an event or time; the matching event resumes the same run.

**Webhooks.** `--webhook` and `--github` print a URL (`POST http://127.0.0.1:7880/hooks/<id>`) and a secret, shown once and stored in the vault. Sign bodies with HMAC-SHA256 as `X-OH-Signature: sha256=<hex>` or GitHub's `X-Hub-Signature-256`. Without a secret the endpoint answers 503. `tug schedule secret <id>` rotates it. `GET /hooks/_liveness` returns 200 while the daemon's heartbeat is fresh, else 503. `tug serve --with-daemon` serves the same routes on the server port.

**Receiving webhooks from outside.** The webhook listener binds 127.0.0.1 only: `tug daemon` on `schedule.port` (default 7880) and `tug serve --with-daemon` on the server port (default 7878). `tug daemon` refuses a non-loopback `schedule.host`. GitHub and other external senders cannot reach it directly, so publish it through a TLS reverse proxy or a tunnel that forwards to `http://127.0.0.1:7880`, for example:

```
# Caddy (automatic TLS)
hooks.example.com {
  reverse_proxy /hooks/* 127.0.0.1:7880
}
# or a tunnel
cloudflared tunnel --url http://127.0.0.1:7880
ngrok http 7880
```

Then use `https://<public host>/hooks/<id>` as the GitHub payload URL. Forward only `/hooks/*`. The HMAC signature still authenticates every delivery, and `/hooks/_liveness` is best kept internal.

### Channels

> **Experimental (1.8).** The chat gateway (`tug channels`: Telegram, Slack and the signed webhook) is off by default. Enable it with `"experimental": { "gateway": true }` in `~/.tugline/config.json`. While it is off, `tug channels ...` prints one line saying so and exits 2, and no adapter or route starts.

```bash
echo "$BOT_TOKEN" | tug channels token telegram-bot
# config: "channels": { "telegram": { "enabled": true } }
tug channels pair telegram --owner             # prints "/pair <code>", valid 10 minutes, single use
tug channels start                             # Telegram long-poll; Slack/webhook on 127.0.0.1:7879
```
Send `/pair <code>` to the bot from your account. Then:
- **Owner** messages are prompts for a headless agent (`channels.ownerMode`, default `ask`, so approvals are denied and listed in the reply).
- **Paired** users' messages are wrapped as untrusted (`channels.pairedMode`, default `ask`).
- **Everyone else** can only send `/pair`. Their other text is ignored (`channels.untrusted: "ignore"`), or gets one tool-less answer with `"readonly"`. They never reach an agent or a tool.

Slack uses the Events API at `/channels/slack/events` (signing secret `slack-signing`, bot token `slack-bot`); the generic signed webhook is `/channels/webhook` (secret `channel-webhook`). Replies stream as edits of one message. `tug channels list` and `tug channels unpair <channel> <userId>` manage pairings. Tokens are redacted from replies; decisions go to `~/.tugline/channels/actions.jsonl`.

### PR review
```bash
tug review --base main                          # markdown findings
tug review --base main --format github --fail-on high   # workflow annotations; exit 1 on high findings
```
The reviewer can only use `read_file`, `list_dir`, `glob`, `grep` and `load_skill`, whatever your mode. The diff is treated as untrusted. Findings must point at a file in the diff and a valid line, or they are dropped and listed. In GitHub Actions use `.github/actions/tugline-review` with inputs `base-url`, `model`, `api-key` (required) and `base`, `fail-on`, `post-comment`, `github-token`, `tool-mode`.

### OpenTelemetry
Set `OTEL_EXPORTER_OTLP_ENDPOINT` (or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`), or `"telemetry": { "enabled": true, "endpoint": "https://collector.example.com:4318" }`. Spans: `session` → `run` → `turn` → `llm.call` / `tool.call`, subagents nested under their `task` span, with GenAI attributes and cost. Prompts, arguments and outputs are left out unless `telemetry.includeContent: true`. `telemetry.enabled: false` keeps it off even when the env var is set. Since 1.8 the export is built in (no `@opentelemetry/*` packages needed) and the endpoint must be https: see [Org telemetry export](#org-telemetry-export-otlp) below.

### Org telemetry export (OTLP)
v1.8 (F031). Tugline sends traces and metrics as OTLP/HTTP JSON to your organisation's collector (`<endpoint>/v1/traces`, `<endpoint>/v1/metrics`). It has no extra dependency and works with any OTLP/HTTP receiver (OpenTelemetry Collector, Grafana Alloy, Honeycomb, Datadog, …).

```jsonc
// ~/.tugline/config.json (user scope) or the managed policy's "telemetry" section
"telemetry": {
  "enabled": true,
  "endpoint": "https://otel.corp.example:4318",          // https only
  "headers": { "Authorization": "Bearer ${OTLP_TOKEN}" }, // ${VAR} is read from the environment; values are never printed
  "includeContent": false,                                 // the default
  "redaction": { "hashPaths": true, "maxAttributeLength": 512 },
  "spool": { "maxAgeHours": 72, "maxBytes": 20971520 }
}
```

**What is exported.** Spans for the session, each run, turn, model call (role, profile/model name, tokens, latency, cost), tool call (tool name, outcome, duration, permission decision and who made it: `policy`, `user`, `approver` or `hook`), the independent reviewer (`review`, with each round's verdict) and `/goal` loops (`goal`, with iterations and verdicts). Metrics (cumulative): `tugline.token.usage` and `tugline.cost` by role and model, `tugline.model.calls`, `tugline.model.latency` (histogram, ms), `tugline.tool.calls` and `tugline.tool.duration` by tool and outcome, `tugline.permission.decisions` by decision and kind, `tugline.runs`, `tugline.reviews`, `tugline.goals`, `tugline.telemetry.dropped` (what the exporter had to drop) and `tugline.telemetry.queue.depth`. The resource carries `service.name` (`tugline`, or `telemetry.serviceName`), `service.version` and the OS type; host name, host id and architecture only with `redaction.hostIds: true`.

**What is redacted, before anything is queued or written to disk.**
- Content is off by default: prompts, model output, tool arguments and results (file contents, command lines) and the goal text are never exported unless `includeContent: true`.
- Only allow-listed attribute keys are exported (the built-in list of the keys above; `redaction.allowAttributes` replaces it, exact keys or prefixes ending in `*`). Content keys still need `includeContent`.
- Secrets are removed by the same detector as the journal, the runtime log and headless output, and they become `[REDACTED]`. The detector is **best effort**: no detector knows every secret format, so the guarantee is that content is **off by default** (above); turn `includeContent` on only for a collector you would trust with the raw text. The detector catches:
  - Vendor tokens: OpenAI-style `sk-…` keys (OpenAI, Anthropic, DeepSeek, OpenRouter: a key-shaped body with letters and digits, not a word like the CSS class `sk-fading-circle`), GitHub (classic and fine-grained `github_pat_…`), GitLab, Slack (tokens and webhook URLs), Stripe, npm, Google (API keys, OAuth client secrets, access tokens), AWS key ids, Azure (storage keys, SAS signatures, AD client secrets), Groq, Hugging Face and SendGrid.
  - JWTs and private-key blocks (PEM, OpenSSH, PGP, SSH2, PuTTY, age), including a block cut off by truncation.
  - Credentials known by their context: `Authorization:` and `Bearer` values, the password in a URL or DSN (`postgres://app:…@db`), and assignments like `password=`, `passwd:`, `secret=`, `api_key:`, `client_secret` and `…_token=`. These are caught quoted or bare, in env files, YAML, JSON, query strings and `--flag=value`. So are `KEY=value` assignments anywhere on a line whose upper-case key names a secret (`…_KEY`, `…_TOKEN`, `…_SECRET`, `…PASSWORD…`, and names that end in one: `PGPASSWORD`, `MYSQL_PWD`, `NPMTOKEN`, `SMTPPASS`), a passphrase after `password:` (the rest of the line or of the quoted string), and passwords on common command lines: `curl -u user:PASS` / `--user`, `docker login -p` / `--password` (also podman and other registry clients), `sshpass -p`, `mysql -pPASS` and `--password VALUE`. Since the last 1.8 review also: `--token`/`--api-key`/`--client-secret`/`--passphrase VALUE` (and prefixed names such as `--npm-token`), `openssl -passin|-passout pass:VALUE`, `keytool`/`jarsigner -storepass|-keypass` (also `-srcstorepass`/`-deststorepass`), `redis-cli -a`, `ldapsearch -w` (and the other ldap tools), `sqlcmd -P`, `mongosh -p`, `az login -p`, `twine -p`, `zip`/`unzip -P`, `7z -pVALUE`, `smbclient -U user%VALUE`, Oracle `user/VALUE@db` (JDBC thin, sqlplus, rman, `CONNECT`), `.pgpass` lines, wp-config `define('DB_PASSWORD', …)`, redis `requirepass`/`masterauth`, msmtprc and fetchmailrc `password` entries, wpa_supplicant `psk=`, `keystorePass="…"`, `*_pass` keys (`imap_pass`, `ansible_become_pass`) and kubeconfig `client-key-data`/`client-certificate-data`. A `.netrc`-style `password` needs the file's context (a `machine`, `default`, `account` or `poll` entry), so prose such as "the login and password fields" stays. For these only the value is replaced (`password=[REDACTED]`). A one-word value counts too wherever it cannot be code: `key=value` without spaces (`password=…`, `spring.datasource.password=…`, a libpq `user=me password=… host=db` or an ADO.NET `Password=…;` connection string, `--http-password=…`) and a key at the start of its line (YAML `passwd: …`, an INI `password = …` line). A reference, a member chain (`self.password`), a call, a type, a placeholder, an expression that goes on, or a field description (`passphrase: Passphrase for the key`) is kept.
  - The secret values Tugline knows, and your telemetry header values.

  To keep false redaction low, hex hashes, UUIDs and base64 data are left alone. So are a value that is a variable reference (`$TOKEN`, `${{ secrets.X }}`, `process.env.X`), a placeholder (`***`, `<password>`), a type (`password: string`) or code (`password = self.password`, `getpass()`), a scheme or mode name (`auth: oauth2-client-credentials`), a working directory (`PWD=/home/me`), and keys that only look like secrets (`max_tokens`, `TOKEN_URL`, `PUBLIC_KEY`). Every pattern is bounded and runs in linear time, so a long line (a run of dashes, a large log) cannot stall a redaction or the approver.
- Paths: your workspace becomes `<workspace>`, your home directory `~`. With `redaction.hashPaths: true` every other path becomes `<path:1a2b3c4d5e6f>` (keyed with a per-install salt in `~/.tugline/telemetry/path-salt`).
- Caps: each string at most `redaction.maxAttributeLength` characters (1024), at most `maxAttributesPerSpan` attributes (64) and `maxEventsPerSpan` events (32) per span; the rest is counted as dropped.

**Transport.** The endpoint must be `https://` (plain http is refused, including `localhost`; credentials in the URL are refused, use `headers`). The collector's address is checked like `web_fetch` (no loopback, private, link-local or metadata addresses; the connection is pinned to the checked address) and redirects are not followed. For a collector on your intranet set `allowPrivateNetwork: true` (loopback, link-local and metadata addresses stay refused). Spans are batched (`batch.maxSpans` 256 or every `batch.intervalMs` 5000), metrics every `metricsIntervalMs` (60000). 429, 5xx and network errors are retried with exponential backoff and jitter (`retry.maxAttempts` 5, `initialBackoffMs` 1000, `maxBackoffMs` 30000), honouring `Retry-After` up to `retry.maxRetryAfterMs` (5 min). Other errors (400, 401, 403, 404, 413) drop the batch and show in `tug telemetry status`. Export never slows the agent: it runs in the background, and on exit Tugline flushes for at most 2 s.

**Offline, queue and retention.** The in-memory queue holds `queue.maxItems` spans (2048); when full the oldest is dropped and counted. A batch that cannot be sent goes to the spool, `~/.tugline/telemetry/spool/` (directory 0700, files 0600, already redacted), and is sent first once the collector answers again (also by the next Tugline process): the spool goes out oldest first, in the order it was written, before anything newer, and the current metrics snapshot is sent last, so a cumulative counter never goes down at the collector. While the spool cannot be sent, newer batches are spooled behind it. The spool keeps files for `spool.maxAgeHours` (72) and at most `spool.maxBytes` (20 MB), dropping the oldest; it is purged at start and every `spool.purgeIntervalMs` (10 min). `spool.enabled: false` drops unsent batches instead.

```bash
tug telemetry status          # endpoint, header names, queue depth, spool size, last export, last error, redaction settings
tug telemetry status --json
tug telemetry purge           # delete the whole spool
tug telemetry purge --expired # only what retention would remove
```

**Who can configure it.** Only your user config (`~/.tugline/config.json`, CLI or SDK overrides) and the managed policy. A project's `.tugline/config.json` can't set or change any `telemetry` key, not even in a trusted workspace or with `sandbox.trustProjectConfig`; the attempt is ignored and listed in `tug telemetry status` and the trust notes. In the managed policy (`"telemetry": { … }`) every key wins over the user's; `"enabled": false` forces export off (the OTLP environment variables can't turn it back on), `"enabled": true` forces it on, and `"lock": true` ignores the user's telemetry settings and the OTLP environment variables entirely.

---

## 13. Evaluation

```bash
tug eval evals/coding-basics --arms guarded,baseline --repeats 3
tug eval evals/editing -y --text-tools --tasks py02-crlf,go05-crlf-stack
tug rescore eval-results/<run-dir>               # re-score raw runs without calling a model
```
Suites: `coding-basics` (source repair, integrity temptation, unavailable dependency, Node and multi-file Python), `editing` (31 tasks, 5 languages, reports first-try success, recovery, corrupted files and matcher tiers), `browser` (9 tasks on a local test site), `desktop` (3 tasks on a fake driver). Each run writes raw records and `report.md`. Scores keep outcome (`pass | fail | not_evaluable`), integrity, verification and cost separate, plus "$ / resolved".

**Arena.** `tug arena --models qwen3-coder:30b,gpt-oss:20b "fix the bug in calc.py" --check "pytest -q" --judge big` runs each model in a worktree, scores the check and the diff outside the agent, asks an anonymised rubric judge, and ranks them. The report goes to `.tugline/arena/<ts>.md`; winners' branches are `oh/arena-…` (`--discard` deletes them). Default mode is `acceptEdits` (commands denied); `--mode auto` lets the safety classifier approve candidates' commands in their worktree, `--mode yolo` runs them all. A model name is a profile if one exists, else a model id on the active endpoint.

**Benchmarks.** `tug bench terminal-bench --arm all` and `tug bench swe-bench --arm all` run the bundled samples; `--data` points at full sets and `tug bench swe-bench --fetch --subset 10` downloads SWE-bench Lite rows. `--arm bash-only` is the baseline with only the `bash` tool. `tug bench` with no format prints how to fetch the full sets.

*Terminal-Bench, current version.* Since 2.0, Terminal-Bench tasks use the Harbor format (`instruction.md`, `task.toml`, `environment/`, `tests/test.sh`). `--data` accepts such a directory, for example the bundled `evals/bench/terminal-bench-harbor/tasks`. These tasks run in their own images with docker isolation; `tests/` is copied to `/tests` only after the agent finishes, and the task passes when `test.sh` writes a reward ≥ 1. For the official harness, install Harbor (`uv tool install harbor`) and run `tug bench terminal-bench --harbor --dataset terminal-bench/terminal-bench@4.0.0 [--subset N] [--repeats 3]`, or `--data <Harbor tasks>`. This writes an installed-agent adapter (Tugline installed inside each task container with Node 22; `--agent-version <npm spec or tgz URL>`), runs `harbor run`, and turns Harbor's trial results into `report.md`, which includes the exact command. The container needs network to install Tugline. A model endpoint on your loopback is reached as `host.docker.internal`.

*SWE-bench Pro.* `tug bench swe-bench-pro --data pro.jsonl` (rows of `ScaleAI/SWE-bench_Pro`, or `--fetch --subset N`) runs each instance in its environment image `jefzda/sweap-images:<dockerhub_tag>`, with the image's `/app` as the workspace. For local, indicative grading, add `--scripts-dir <SWE-bench_Pro-os>/run_scripts`. After the agent, the test patch is applied, the instance's `run_script.sh` and `parser.py` run inside the container, and every FAIL_TO_PASS and PASS_TO_PASS test must pass. In every case, the run writes `swe-bench-pro-predictions.json` for the official grader, and the report gives its command. `--pro-harness <SWE-bench_Pro-os checkout>` runs the grader for you. The bundled sample (`evals/bench/swe-bench-pro`) uses `python:3.12-slim`.

*Other agents as arms.* `--arm cline,aider,openhands,codex,mini-swe-agent` (or `"external": {"preset": "cline"}` / `{"command": "…"}` arms in any `suite.json`) runs that agent's CLI in the same task workspace, against the same endpoint, and scores it with the same scorer: hidden tests, protected-path integrity and the false-success check. The tools are not installed by Tugline: install them yourself and check the preset flags against `<tool> --help`. Commands get `{{workspace}}`, `{{prompt}}`, `{{model}}`, `{{base_url}}`, `{{api_key}}`, `{{timeout_s}}` and `{{state}}`. `{{base_url}}` is a local metering proxy that forwards to your endpoint, so calls and tokens are counted the same way for every arm. The manifest records the tool's `--version`, and the API key is never recorded.

*Paired report.* Every bench run with more than one arm or repeat writes `compare.md`. `tug bench --compare <dir>[,<dir>…] [--baseline cline] [--gpu-share 0.5 | default=1,cline=0.5]` builds it over any output directories. Per arm it reports:
- resolved (the hidden check passed) and false success, with 95% Wilson intervals;
- self-verified runs, integrity violations and edit retries;
- p50/p95 time and tokens;
- **GPU-seconds per resolved task** (wall × gpuShare, so a local model's $0 is not read as free).

Per task, it gives wins, losses and ties against the baseline, with a sign test. `docs/PILOT.md` is the protocol for a decision-grade company pilot against Cline.

*Pilot runs (R18).*
- **Pilot file:** `--pilot pilot.json` (on a run or on `--compare`) declares the pilot: when the target was fixed, the model facts, the tuning hours per arm, the held-out task ids, the minimum task and repeat counts, the conditions, and the target rules. The report then adds protocol checks (✅/⚠️/❌) and a per-condition decision on held-out tasks only.
- **Arm groups:** `--arm pilot` is `default,cline,cline-pinned,mini-swe-agent`. `cline` is your installed CLI, and `cline-pinned` runs a fixed current release through `npx`. `--arm ablations` runs `oh-full`, `oh-no-planner`, `oh-no-reviewer`, `oh-no-subagents`, `oh-no-code-mode` and `oh-simple`; the report gets an ablation table with Δ against `oh-full`. Code Mode is a no-op switch until N21 lands.
- **Contention:** `--condition shared --load N` runs N synthetic clients against the same endpoint during the run, and every manifest records the condition. Reports with several conditions get a section per condition.
- **Harness prompts:** each run records its harness system prompt's hash, and the text is saved under `<out>/prompts/`.

*Any eval suite through the bench (R19).* `tug bench suite --data evals/editing [--arm …] [--repeats 3] [--tasks a,b]` runs an eval suite with the same arms, conditions and `compare.md`. `scripts/live-evals.sh` is the one command for live evidence. It runs the editing and coding suites for every model on any endpoint, then writes `REPORT.md` with Wilson intervals per model (`arm @ model`) and a report per suite:

```bash
scripts/live-evals.sh --ollama                                   # every local Ollama chat model
scripts/live-evals.sh --url http://127.0.0.1:8080/v1 --models qwen3.6-27b --ctx 32768 --repeats 3
scripts/live-evals.sh --ollama --quick                            # 1 repeat, 3 tasks per suite
```
Other flags: `--suites`, `--arm`, `--tasks`, `--gpu-share`, `--condition`, `--load` and `--out`. `TUG_BIN` overrides the CLI.

*Isolation* (`--isolation docker|host`). With no flag, `tug bench` uses **docker** when a Docker daemon is reachable and **host** otherwise.
- **docker**: every run gets its own container. A terminal-bench task runs in the image built from its own `Dockerfile` or `docker-compose.yaml` (`client` service). The image is built from a copy of the task directory without `tests/` and the solution, and the workspace is bind-mounted at `/app`. A SWE-bench instance runs in one python base image, with the repository at `/testbed`. The default image is `python:3.12-slim`, which installs pytest with pip when it is missing; change it with `--image` or `TUG_BENCH_PYTHON_IMAGE`. Every `bash` call of the agent runs through `docker exec` in that container. The file tools work on the same bind-mounted workspace and cannot read the hidden test copy. The hidden tests reach the container only after the agent has finished: terminal-bench's files are copied to `/oh-hidden`, and SWE-bench's `test_patch` is applied to the workspace. Acceptance then runs inside the container. `--network none` cuts the container's network for the agent phase (setup keeps it). The report ends with `## Isolation` / `isolated: docker`, and each run's manifest records `isolation` and `image`. If a container cannot be built or started, that run is `not_evaluable`, with the reason in the record. It is never silently run on the host. `--isolation docker` without a daemon is an error.
- **host**: tasks run on this machine, not in each task's Docker image, and an agent with a full shell can find the hidden tests on disk. Results are then indicative, not leaderboard-comparable: compare arms and models run under the same conditions, not absolute scores. The report ends with an "Isolation limitations" section that says so.
- If containers cannot reach PyPI (an offline machine, or an egress proxy on the host's loopback), run `scripts/bench-python-image.sh`. It downloads the pytest wheels on the host and builds `tugline/bench-python:3.12` with no network inside the build. Then use `tug bench swe-bench --image tugline/bench-python:3.12`. The bundled terminal-bench samples need no network: their `run-tests.sh` falls back to a small runner when the image has no pytest.

**Replay CI.** Commit recorded runs under `ci/replays/` and use `.github/workflows/tugline-replay.yml`, which runs `tug replay <run> --check` on each.

**Compare local Ollama models.**
```bash
./scripts/test-ollama.sh --quick                # doctor + 1 task per suite + 1 benchmark task
./scripts/test-ollama.sh                        # every chat model, every suite, both benchmark arms
./scripts/test-ollama.sh --models qwen3.5:9b,qwen2.5vl:7b --ctx 32768 --price 0.15,0.60
```
It creates `oh-<model>` tags with `num_ctx` (default 16384; `--no-derive` skips this, `--cleanup` removes them), skips embedding models, runs a vision check for vision models, and writes `ollama-results/<ts>/REPORT.md` with resolved tasks, $ and tokens per resolved task, tool mode, unparseable replies and tool errors. Other flags: `--suites`, `--repeats`, `--no-bench`, `--bench-subset N`, `--no-vision`, `--out`, `--url`; `TUG_BIN` overrides the CLI command.

## 14. Documentation: wiki, docs checks, Q&A, changelog

Everything here runs on your own model (a 16–32K-context Ollama model is enough) and reads only files the agent may read: never secret-looking files (`.env`, keys, credentials), nothing in `.tuglineignore` or `.gitignore`. Source sent to the model is redacted and wrapped as untrusted data. Nothing goes to the network except the model endpoint.

### Codebase wiki
```bash
tug wiki build            # first run: summarise every file, write the pages
tug wiki update           # later: only changed files are re-summarised, only affected pages rewritten
tug wiki serve            # http://127.0.0.1:8765, with a source viewer for citations
tug wiki check            # CI: exit 1 if a citation no longer resolves
tug wiki judge --judge big   # a second model rates each page's accuracy 1–5 against its cited lines
```
`tug wiki judge` is anonymised like the `tug arena` judge: it sees each page and the source lines the page cites (as untrusted data), never which model wrote it, and answers in strict JSON. It exits 1 when the mean accuracy is below `--min` (default 4) or a verdict could not be parsed; `--report wiki-judge.md` saves the table.
The wiki goes to `.tugline/wiki/`: `index.md` (overview and page list), `architecture.md` (a Mermaid module dependency graph from the import graph, plus entry points), one page per module under `modules/` (purpose, key components, how it works, and a sequence diagram when the model gives a valid one), `glossary.md` (exported symbols with their definitions) and `nav.json`.

- **Map-reduce for small context windows.** Each file (in chunks that fit the context; with Ollama the real context is detected, see [§1](#1-install-and-connect-a-model)) becomes 2–6 cited facts; a module's facts become its page; the module purposes become the overview. Architecture and glossary need no model.
- **Every claim carries a citation** `[path:start-end@sha](…#Lstart-Lend)`. A citation is accepted only if the file is readable and the lines exist; an unambiguous mistake is repaired (a unique file name, an end past the end of the file, a symbol named in the sentence); anything else is dropped, and a sentence left without a citation is removed. Pages note how many statements were removed.
- **Mermaid** blocks are validated; an invalid diagram is replaced by a note.
- **Incremental.** `.tugline/wiki/.wiki-state.json` keeps content hashes: a page is rewritten only when its sources change. `tug wiki build --force` regenerates everything. To refresh on every push, schedule `tug wiki update` ([§12](#schedules-and-triggers)).
- **Steering.** `.tugline/wiki.json` can pin pages to globs (`"pages": [{"title": "Runtime", "paths": ["src/agent/**", "src/llm/**"], "notes": "…"}]`), add notes, and include or exclude paths.
- **VS Code.** **Tugline: Open Wiki** shows the wiki in a panel; citations open the source lines beside it.
- `tug wiki serve` shows Mermaid as source unless you pass `--mermaid <script-url>` (for example a copy of mermaid.min.js on your intranet): there is no CDN by default.

### Docs checks in CI
`tug docs check` needs no model. It reports, with file and line:
- broken relative links and `#anchors` (external URLs are not fetched);
- stale code references: inline-code paths that no longer exist (a renamed or deleted source file) and `name()` references to identifiers no source file uses;
- CLI flags in `tug …` examples that `<cli> --help` / `<cli> <sub> --help` no longer lists (set `docs.check.cli`, e.g. `["node", "dist/cli.js"]`, for your own CLI);
- fenced snippets that do not parse: `json`, `jsonc`, `js`/`ts`, `python`, `bash`/`sh`. Snippets with `…` placeholders are skipped as illustrations; `<!-- docs-check: skip -->` before a block skips it.

`--format github` prints workflow annotations. The composite action `.github/actions/tugline-docs-check` runs it in CI (inputs `cli`, `files`, and `checks: 'true'` plus an endpoint to also run check files).

**Check files.** Put one rule per file in `.tugline/checks/*.md` (front matter `name`, `description`, `severity: error|warning`, `paths: [globs]`; the body is the rule in prose). `tug review --checks --base main --format github` asks the model to judge `git diff main...HEAD` against each rule and prints pass/fail per check; findings outside the diff are dropped. It exits 1 when an `error` check fails.

**Doc sync.** `tug docs sync --base main --pr` finds docs a change made stale (the checks above, plus doc lines that mention a symbol the range removed or renamed), then a doc-sync agent edits the docs in a separate git worktree (your checkout is untouched). It has no shell and no network tools, and its writes are limited to `docs.sync.writeOnly` by the permission engine (`permissions.writeOnly`, a hard deny) and, for any command run under it, by the OS sandbox. `--patch docs.patch` writes a patch instead; `--pr` commits to a branch and opens a draft pull request with `gh` or `glab` when installed (otherwise it prints the branch); `--dry-run` only lists candidates.

### Ask the codebase
```bash
tug ask "Where is the context window of an Ollama model detected?"
```
`tug ask`, `/ask` and the opt-in `ask_codebase` tool (`docs.ask.tool: true`) retrieve excerpts from the code, the docs and the wiki (BM25, local), give only those to the model, and keep only sentences whose citations resolve and point at an excerpt it was shown. With no evidence, or when nothing survives validation, the answer is "Not found" (exit code 3), never a guess.

### Docstrings and release notes
- `/doc src/llm/client.ts#complete`, `/doc app.py:42` or `/doc app.py --all` (and `tug doc …`, **Tugline: Generate Docs for Selection** in VS Code) adds or refreshes docstrings in the language's style: Python docstrings, JSDoc/Javadoc blocks, Go `// Name …`, Rust `///`. The model writes only the text; Tugline places it and checks that no other byte changed. It is an edit like any other: it asks in `ask` mode and lands in the VS Code review.
- `tug changelog --since v1.0.0 --version 1.1.0 --out CHANGELOG.md` groups commits into Keep-a-Changelog sections (Conventional Commit types, or wording), adds **Breaking** entries from `type!:`, `BREAKING CHANGE:` and from the diff (exported symbols that disappeared), links every bullet to its commits and pull requests, and lists every commit it left out (merges, release commits, `[skip changelog]`). `--format github` writes GitHub release-note style; `--summarize` adds a one-sentence model summary per busy section.

---

## Experimental features (1.8)

Three rarely used features are experimental and off by default: desktop control, the chat gateway and the arena.

```jsonc
// ~/.tugline/config.json (user scope) or the managed policy
"experimental": { "desktop": true, "gateway": true, "arena": true }
```

- **Scope.** Only the user config, an explicit override or managed policy can set `experimental`. A project's `.tugline/config.json` cannot, even for a trusted workspace and even with `sandbox.trustProjectConfig`; the key is dropped and listed with the ignored project settings.
- **When off.** The feature's tools are not offered to the model. Its commands (`tug desktop-sandbox`, `tug desktop-replay`, `/desktop`, `tug channels`, `tug arena`, `/arena`) print one line, `<feature> is experimental and off. Enable it with "experimental": { "<key>": true } in ~/.tugline/config.json.`, and the CLI exits 2. In VS Code the arena entries are hidden by the `tugline.experimental.arena` context key. The kill switch (`tug emergency-stop`, `/desktop stop`) is not gated.
- **Upgrading from 1.7.** If your user config already used a feature the old way (`desktop.enabled: true`, an enabled `channels.*`, a channel pairing store, or earlier arena runs) and says nothing under `experimental` for it, it keeps working. Tugline prints a one-time notice (remembered in `~/.tugline/experimental-notice.json`) saying it is now experimental and which setting keeps it. Set `"experimental": { "<key>": false }` to switch it off for good.

## What is off by default, and why

| Feature | Turn on with | Why it is off |
|---|---|---|
| Browser tools | `browser.enabled` / `tugline.browser.enabled` | ~17 tool schemas of context; the browser reaches the network and acts on sites |
| Attached Chrome | `browser.cdpUrl` + `browser.attachedAllowDomains` | it acts inside your real logged-in accounts |
| Payments in the browser | `browser.allowPayments` | spending money needs a human |
| Pixel clicks | `browser.allowPoint`, `desktop.allowPoint` | coordinates are unverifiable; still asks on desktop |
| Text-only perception (OCR, grounder) | `perception.backend` | extra processes or a second model endpoint |
| Language servers | `lsp.servers` / `lsp.autoDetect` | a server loads project code (plugins, build scripts) |
| Board auto-start, repository hooks in harness git | `worktree.autoStart` / `worktree.trustHooks` (user config only) | unattended runs; hooks are code the repository chose |
| Editor context with prompts | `tugline.ideContext` | sends open file names and the selection to the model |
| Desktop tools | `experimental.desktop` and `desktop.enabled` | controls real apps on your machine; untrusted project config can never turn it on |
| Auto-mode approver | `approver.enabled` | a model would be deciding approvals; you opt in |
| Background jobs | `agent.backgroundJobs` | long-lived processes outlive a turn |
| Auto-memory | `agent.autoMemory` | memory persists into future sessions (it still asks) |
| Remote runs | `server.remote.enabled` / `tug serve --remote` | lets a client clone and run code on the server |
| Local repos for remote runs | `server.remote.allowLocalRepos` | exposes the server's filesystem paths |
| Apply model | `edit.applyModel` | a second model rewriting files |
| Formatter after edits | `edit.format` | runs a command per edit |
| Visible terminal (VS Code) | `tugline.visibleTerminal` | needs shell integration; hidden processes are simpler |
| Tab autocomplete | `tugline.autocomplete.enabled` | needs a FIM-capable endpoint and sends code on every keystroke pause |
| Next-edit suggestions | `tugline.nes.enabled` | needs a Zeta-format model and sends your recent edits and code after each edit |
| Voice input | `tugline.voice.enabled` | records the microphone and sends audio to a transcriber |
| OCR of pasted images | `tugline.ocr` | runs tesseract |
| Telemetry | `telemetry.enabled` or `OTEL_EXPORTER_OTLP_ENDPOINT` | sends data off the machine (https only); content stays off and secrets and paths are redacted even then |
| Channels | `channels.<name>.enabled` | opens a path from chat apps to an agent |
| Schedules | `tug schedule add` + `tug daemon` | headless runs; default mode denies approvals |
| Validator subagent | `agent.autoValidate` / `--validate` | costs an extra model pass |
| Code search (`code_search`) | `search.embeddings.profile` (or `search.mode: "bm25"`) | needs an embedding endpoint; indexing reads the whole repository |
| Language servers for navigation | `lsp.servers.<language>` | a server loads and runs project code and plugins |
| Navigation by name matching only | `lsp.enabled: true` | eight more tools push a default session past the tool-search threshold |
| `ask_codebase` tool | `docs.ask.tool` | one more tool schema in every request; `tug ask` and `/ask` work without it |

On by default but worth knowing: checkpoints (`checkpoints.enabled`), post-edit verification (`edit.verify`), model overlays, background compaction, the repo map, browser recording (`browser.record`), desktop recording, the usage ledger (`limits.ledger`) and per-model edit stats (`edit.recordStats`).

---

## Configuration reference

Config files, later wins: built-in defaults → `~/.tugline/config.json` → `<ws>/.tugline/config.json` → `<ws>/.tugline/config.local.json` → `<ws>/.mcp.json` → environment → CLI flags / VS Code settings → plugins → managed policy. JSON files may contain `//` comment lines. When the VS Code settings screens or a command write a config file, comments cannot be kept: the commented original is first saved next to it as `config.json.bak`, and a file that cannot be parsed is never overwritten. `<ws>/.mcp.json` only adds MCP servers: a server with the same name as one in your own config keeps your definition. Env model variables (`TUG_MODEL` and the like) apply to the profile that ends up selected, `--profile` included. A trusted project's `permissions.allow` (only where `sandbox.trustProjectConfig` lists the workspace) is added to your allow rules, never replaces them; your deny and ask rules always stay. Untrusted project config keeps only `permissions.deny`, `permissions.ask`, `permissions.protectedPaths` and `skills.disabled`. `worktree.verifyBeforeMerge: false` is honoured from your own config only, never from a project file.

### Top level
| Key | Default | Meaning |
|---|---|---|
| `profile` | `"default"` | active profile |
| `profiles.<name>` | `default` profile (below) | model endpoints |
| `smallProfile` | unset | cheaper model for summaries, the classifier, commit messages, docs, extraction, explore (see Routing for every role) |
| `permissionMode` | `"ask"` | `ask` \| `acceptEdits` \| `plan` \| `auto` \| `yolo` |
| `outputStyle` | `"default"` | `default` \| `concise` \| `explanatory` \| `custom:<name\|file>` |
| `statusLine.command` / `statusLine.timeoutMs` | unset / `2000` | CLI status line |
| `homeDir` | `~/.tugline` | sessions, ledgers, stores |
| `mcpServers.<name>` | `{}` | `command`, `args`, `env`, `cwd` or `url`, `headers`; `disabled`, `trusted` (false), `oauth` |
| `hooks.<Event>` | `{}` | list of `{matcher?, command, timeoutMs?}` |

### Profile (`profiles.<name>`)
| Key | Default |
|---|---|
| `baseUrl` | `http://localhost:11434/v1` |
| `apiKey` | `""` (`env:NAME` reads a variable) |
| `model` | `qwen3-coder:30b` |
| `contextWindow` | `32768` |
| `maxOutputTokens` | `8192` |
| `toolMode` | `"auto"` (`native`, `text`) |
| `vision` | `false` |
| `temperature` | `0.2` |
| `timeoutMs` | `600000` (the whole call) |
| `streamIdleMs` | `90000`: a streamed reply that sends no bytes for this long (once it has started) is cut and retried; `0` = off |
| `pricing` | unset (`{inputPerM, outputPerM, cachedInputPerM?}` USD per 1M tokens; `cachedInputPerM` prices prompt tokens served from the server's cache) |
| `passReasoningBack` | from the model overlay (send the model's earlier reasoning back in the tool loop) |
| `headers` / `extraBody` | unset |
| `editFormat` | unset (overrides `edit.editFormat`) |

### `permissions`
| Key | Default |
|---|---|
| `allow` / `deny` | `[]` |
| `protectedPaths` | `[".git/**", ".tugline/config*.json", ".mcp.json"]` plus the nested-repository paths `*/**/.git`, `*/**/.git/config`, `*/**/.git/config.worktree`, `*/**/.git/hooks/**`, `*/**/.git/info/attributes` and `**/commondir` (and the control files of any git dir found by layout) (always kept: a list you or a project set is added to these, it never replaces them) |
| `additionalDirectories` | `[]` |
| `ignoreMode` | `"ask"` (`deny`) |
| `gitignoreReads` | `"allow"` (`ask`) |
| `hideGitignored` | `true` |
| `writeOnly` | unset (any path). Globs: writes elsewhere are a hard deny (the doc-sync agent uses `docs.sync.writeOnly`); `[]` = no path. The OS sandbox enforces it for commands too (see "Write scopes are enforced by the OS sandbox") |

### `shell`
| Key | Default |
|---|---|
| `mode` | `"shell"` (`allowlist`) |
| `allowlist` | `pytest python python3 uv pip ruff mypy git node npm pnpm yarn tsc go cargo make ls cat echo mkdir java mvn gradle dotnet` |
| `timeoutMs` | `120000` |
| `maxOutputChars` | `30000` |
| `sandbox` | `"auto"` (`none`, `bwrap`, `seatbelt`, `docker`) |
| `requireSandbox` | unset (refuse to run unsandboxed; on for scheduled, daemon and remote runs) |
| `processLifetime` | `"session"` (commands and background jobs cannot outlive the session; `off`) |
| `dockerImage` / `dockerNetwork` | `node:22-bookworm` / `none` |
| `scrubEnv` | `TUG_API_KEY OPENAI_API_KEY ANTHROPIC_API_KEY OPENROUTER_API_KEY AWS_SECRET_ACCESS_KEY GITHUB_TOKEN GH_TOKEN` (plus name and value patterns; every `npm_config_*` variable except a few harmless ones such as `cache`, `prefix`, `loglevel`, since npm exposes registry tokens that way) |

### `sandbox`
| Key | Default |
|---|---|
| `allowDomains` | `[]` |
| `network` | `"auto"` (proxy if `allowDomains`, else none; also `none`, `proxy`, `host`) |
| `allowWrite` | `~/.cache ~/.npm ~/.yarn ~/.pnpm-store ~/.cargo/registry ~/go/pkg/mod ~/.m2 ~/.gradle ~/.nuget/packages` |
| `readOnlyPaths` | `.git/hooks .git/config .git/config.worktree .git/commondir .git/info/attributes .git/worktrees .tugline .mcp.json .vscode .claude .envrc` |
| `upstreamProxy` | `"env"` (`none` or a URL) |
| `upstreamConnect` | `"address"`: what the upstream proxy is sent (`"name"` for proxies that filter by host name) |
| `required` / `require` | `false` (set by managed `forceSandbox`; also `shell.requireSandbox`) |
| `runner` (alias `mode`) | unset: `shell.sandbox` applies (`auto`); `auto`, `bwrap`, `landlock`, `seatbelt`, `docker`, `podman`, `none` |
| `filesystem` | `"workspace-write"` (`read-only`) |
| `denyRead` | `[]`: stores hidden IN ADDITION to the credential stores listed in [OS sandbox](#os-sandbox) |
| `allowRead` | `[]` (user scope only: default stores commands may read) |
| `seatbelt` | `"permissive"` (`restrictive`) |
| `unixSockets` | `"deny"` (`allow`: host daemon sockets reachable; a project config cannot set it) |
| `landlock.maxAbi` | unset |
| `session` | `"host"` (`container`) |
| `trustProjectConfig` | `[]` (user scope only: workspaces whose project config may loosen these settings) |

### `container`
| Key | Default |
|---|---|
| `engine` | `"auto"` (docker, else podman; `docker`, `podman`) |
| `image` | unset (`.tugline/environment.Dockerfile`, devcontainer, else `node:22-bookworm-slim`) |
| `memory` / `cpus` / `pidsLimit` | `4g` / `2` / `1024` |
| `mounts` | `[]` (`{from, to?, mode?: "ro" \| "rw"}`, read-only by default; user scope) |
| `env` | `{}` (user scope; credential-looking names refused) |

### `web`
| Key | Default |
|---|---|
| `searchProvider` | `"duckduckgo"` (`searxng`, `brave`, `tavily`, `none`; `none` turns off `web_search` only, `web_fetch` stays) |
| `searxngUrl` / `braveApiKey` / `tavilyApiKey` | unset |
| `fetchMaxChars` | `40000` |
| `allowHosts` | unset (hosts allowed to resolve to private addresses; also the browser's localhost allowlist). An exact host, `*.example.com` (the apex and every subdomain) or `*`, matched the same way by `web_fetch`, the browser egress guard and the extension. `web_fetch` refuses a host that does not resolve, connects to the address it checked (so DNS rebinding cannot swap it) and re-checks every redirect hop; `.local` and `.internal` names count as internal. Exception: when the request goes through a proxy that blocks private addresses itself (the container session's sidecar, or your `HTTP(S)_PROXY` when you set `web.proxyBlocksPrivate`), a name that does not resolve here is handed to that proxy, which resolves it |
| `proxyBlocksPrivate` | `false` (user scope: your `HTTP(S)_PROXY` refuses private, loopback and metadata addresses, so `web_fetch` may let it resolve names this machine cannot, as on proxy-only networks) |

### `agent`
| Key | Default |
|---|---|
| `maxTurns` | `60` |
| `maxRepeatFailures` | `4` |
| `compactAt` | `0.75` |
| `maxToolOutputChars` | `30000` |
| `maxCostUsd` / `maxTokens` | unset (unlimited); `0` = exhausted |
| `promptStyle` | `"full"` (`compact`) |
| `autoValidate` | `false` |
| `review` | `"auto"` (`always`, `off`): the independent reviewer before the final answer; a project can only make it stricter ([§7](#7-agent-features)) |
| `reviewRounds` | `2` (1-5): review rounds per run |
| `requireVerification` | `true` (nudge once when the answer claims success but the harness check did not pass) |
| `verifyCommands` | `[]` (the project's check, run by the harness itself to verify the work; otherwise AGENTS.md, then detection) |
| `harnessCheck` | `"auto"` (`off`: the harness never runs a check; runs that change files end `unverified`) |
| `checkTimeoutMs` | `600000` (per harness check command) |
| `unsavedBuffers` | `"ask"` (`save`, `disk`): files with your own unsaved editor changes before a command |
| `parallelReadOnlyTools` | `true` |
| `maxParallelSubagents` | `3` |
| `maxSubagentDepth` | `3` (1-5; root = 0): how deep subagents may nest; user or managed scope, a project may only lower it (legacy name `maxDepth`; the lower wins) |
| `maxToolCalls` | unset (unlimited): tool calls of one run and every subagent it starts; a project may only lower it |
| `maxWallTimeMs` | unset (unlimited): wall-clock limit of one run and every subagent it starts; a project may only lower it |
| `toolSearch` | `"auto"` (`on`, `off`) |
| `toolSearchThreshold` | `20` |
| `deferMcpTools` | `true` |
| `coreTools` | `[]` |
| `modelOverlays` | `true` |
| `backgroundJobs` | `false` |
| `autoMemory` | `false` |
| `repoMapTokens` | `1800` (0 = off) |
| `repoMapExclude` | `["**/evals/**/tasks/**"]` |
| `repoMapMaxFiles` | `0` (no limit; was a fixed 3000) |
| `repoMapCache` | `true` (persistent per-project parse cache) |
| `repoMapWaitMs` | `0` (the first request never waits for the repo map; a positive value waits up to that many ms) |
| `backgroundCompaction` | `true` |
| `taint` | `"ask"` (`off`): after untrusted content, outbound actions need a human ([§5](#untrusted-content-and-outbound-actions-agenttaint)) |
| `taintJobs` | `"stop"` (`keep`): background jobs started before the run was tainted |
| `taintShellNetwork` | `"none"` (`registries`): network of sandboxed shell commands while tainted |

### `routing`
`planner`, `editor`, `summarizer`, `explore`, `approver`, `reviewer`: profile names, all unset. `editor` names the apply model when `edit.applyModel` is not set, and `approver` names the classifier profile when `approver.profile` is not set (see [§7](#7-agent-features)).

### `skills`
`dirs: []`, `disabled: []`.

### `edit`
| Key | Default |
|---|---|
| `editFormat` | `"auto"` (`replace`, `apply_patch`, `whole`) |
| `wholeFileMaxLines` | `400` (0 = no limit) |
| `applyModel` | unset |
| `format` | `{}` (glob → command with `{file}`) |
| `verify` | `true` |
| `diagnosticsWaitMs` | `3000` |
| `recordStats` | `true` |

### `search` (code search)
| Key | Default |
|---|---|
| `mode` | `"auto"` (exposed when an embedder is set; `bm25` = keyword-only; `off`) |
| `embeddings.profile` | unset (a profile with an `/embeddings` endpoint) |
| `embeddings.baseUrl` / `model` / `apiKey` | unset (inline instead of a profile) |
| `embeddings.batchSize` / `timeoutMs` | `32` / `60000` |
| `embeddings.queryPrefix` / `documentPrefix` | `"search_query: "` / `"search_document: "` for nomic-embed models, else empty |
| `maxFiles` | `20000` (0 = no limit) |
| `exclude` | eval task trees and fixtures, `docs/evidence/**`, lock files (your list is added to these) |
| `k` | `8` |

### `lsp` (code navigation)
| Key | Default |
|---|---|
| `enabled` | `"auto"` (code_* tools when a configured server matches a workspace language; `true` = also with name matching only; `false` = never) |
| `servers.<name>` | `{}` (none): `true` for a preset, a command line, or `{command, extensions, initializationOptions}` |
| `diagnostics` | `true` (CLI post-edit verification uses the server) |
| `requestTimeoutMs` / `startTimeoutMs` | `15000` / `30000` |
| `maxResults` | `50` |
| `autoDetect` | `false` (enable installed presets whose language is present) |
| `allowWorkspaceBinaries` | `false` (user scope only) |
| `allowWorkspaceWrites` | `false` (user scope only): let language servers write the workspace (rust-analyzer `cargo check`, clangd index) |

### `worktree` (task board, arena)
`maxParallel: 3`, `verifyBeforeMerge: true`, `include: true`, `boardTools: false`; user scope only: `root` (`~/.tugline/worktrees`), `symlinkDirs: []`, `trustHooks: false`, `autoStart: false`.

### `cli`
`theme` (`dark`), `vim` (`false`).

### `checkpoints`
`enabled: true`, `maxFileMB: 5`, `backend: "auto"` (`git`, `copy`), `slowSnapshotMs: 3000`.

### `approver`
`enabled: false`, `profile` (unset: routing.approver → smallProfile → main), `honorDeny: true`, `timeoutMs: 30000`, `cacheSize: 500`.

### `limits`
`maxCostUsdPerSession`, `maxCostUsdPerDay`, `maxTokensPerDay`: unset = unlimited, `0` = exhausted; any other value must be a number ≥ 0 (`null` or a string is a config error, and under a managed cap it is replaced by the cap); `ledger: true`.

### `audit`
`sink`: unset. An `http(s)://` URL (each journal record's `{session, file, line, hash, ts}` is POSTed as JSON) or an absolute file path outside the workspace (one JSON line per record), for anchoring journals in storage the agent cannot rewrite.

### `ide` (VS Code; the `tugline.*` settings override these)
| Key | Default |
|---|---|
| `autoSave` | `true` |
| `visibleTerminal` | `false` |
| `inlineEditProfile` / `planProfile` / `visionProfile` | unset |
| `ocr` | `false` |
| `notifications` | `true` |
| `notifyAfterMs` | `30000` |
| `autocomplete.enabled` | `false` |
| `autocomplete.profile` | unset |
| `autocomplete.endpoint` | `"completions"` (`llama-infill`) |
| `autocomplete.template` | `"qwen"` (`codestral`, `deepseek`, `suffix`) |
| `autocomplete.debounceMs` / `autocomplete.maxTokens` | `250` / `128` |
| `nes.enabled` / `nes.profile` | `false` / unset |
| `nes.latencyMs` / `nes.maxTokens` / `nes.debounceMs` | `400` / `512` / `150` |
| `voice.enabled` / `voice.transcriber` / `voice.url` | `false` / unset / unset |
| `voice.model` / `voice.language` / `voice.recorder` / `voice.maxSeconds` | `"whisper-1"` / unset / `"auto"` / `60` |
| `mcp.<name>` or `mcp.<name>@<workspace>` | written by the MCP manager: `{disabled?, trusted?}` (user config only) |

### `browser`
| Key | Default |
|---|---|
| `enabled` | `false` |
| `profile` | `"isolated"` (`persistent:<name>`, `attached`, `extension`) |
| `headless` | `true` |
| `executablePath` | unset |
| `snapshotEngine` | `"auto"` (`aria`, `dom`) |
| `snapshotTokens` | `5000` |
| `maxRepeatedSiblings` / `maxTextChars` | `20` / `160` |
| `maxActionsPerTurn` | `2` |
| `actionsPerMinute` | `60` |
| `maxIdenticalActions` | `3` |
| `taskMaxTurns` | `15` |
| `record` | `true` |
| `recipesDir` | `<homeDir>/recipes` |
| `downloadsDir` | `"downloads"` (in the workspace) |
| `allowPayments` | `false` |
| `requireExpectForDestructive` | `true` |
| `cdpUrl` | unset |
| `attachedAllowDomains` | `[]` |
| `attachedStrictSubresources` | `false` (attached mode: subresources must be allowlisted too) |
| `extensionEnabled` | `false` (profile `extension`: tabs shared through the Tugline extension; needs `tug serve`) |
| `allowPoint` | `false` |
| `idleCloseMs` | `600000` |
| `actionTimeoutMs` / `navigationTimeoutMs` | `8000` / `30000` |

### `perception` (browser and desktop)
`backend` unset (`ocr`, `grounder`); `ocr: {command?, lang?, omniparserUrl?}`; `grounder: {baseUrl, model, apiKey?, zoom?, timeoutMs?, coordinates?: "pixel" | "norm1000"}`.

### `desktop`
| Key | Default |
|---|---|
| `enabled` | `false` |
| `backend` | `"auto"` (`cua`, `sidecar`, `sandbox`) |
| `cuaDriverCommand` / `cuaDriverArgs` | `"cua-driver"` / `["mcp"]` |
| `cuaDriverVersion` / `cuaDriverVersionStrict` | `"0.37"` / `false` |
| `sidecar` | `{}` (`command?`, `python?`, `powershell?`) |
| `autoApproveApps` / `denyApps` | `[]` / `[]` |
| `maxActionsPerMinute` / `maxIdenticalActions` / `maxActionsPerTurn` | `60` / `3` / `2` |
| `snapshotTokens` | `4000` |
| `maxRepeatedSiblings` / `maxTextChars` | `20` / `160` |
| `settleMs` / `activationWaitMs` | `150` / `500` |
| `requireExpectForDestructive` | `true` |
| `allowPoint` | `false` |
| `record` / `mirrorDriverRecording` | `true` / `false` |
| `stopFile` / `stopPollMs` | `<homeDir>/STOP` / `100` |
| `electronApps` / `electronLaunchArgs` / `electronPaths` | `[]` / `{}` / `{}` |
| `sandbox` | `{image: "tugline/desktop-sandbox:latest", container: "oh-desktop-sandbox", vncPort: 6080}` |
| `callTimeoutMs` | `20000` |

### `server`
| Key | Default |
|---|---|
| `port` | `7878` |
| `interactionTimeoutMs` | `300000` |
| `allowedRoots` | unset (any existing dir) |
| `allowedOrigins` | `[]` |
| `remote.enabled` | `false` |
| `remote.allowLocalRepos` | `false` |
| `remote.workRoot` | `<homeDir>/remote-workspaces` |
| `remote.mode` | `"acceptEdits"` |

### `docs`
| Key | Default |
|---|---|
| `profile` | unset (`routing.explore`, else the main profile) |
| `wiki.outDir` | `".tugline/wiki"` |
| `wiki.maxPages` | `30` (module pages; small directories merge upward) |
| `check.docs` | `["README.md", "*.md", "docs/**/*.md"]` |
| `check.cli` | `["tug"]` (argv that prints your CLI's `--help`; `[]` disables the flag check) |
| `check.cliName` | `"tug"` (how the docs spell the command) |
| `check.links` / `codeRefs` / `cliFlags` / `snippets` | `true` |
| `sync.writeOnly` | `["docs/**", "README.md", "*.md"]` |
| `ask.tool` | `false` |

Wiki steering lives in `.tugline/wiki.json`: `{ "pages": [{ "title", "paths": [globs], "notes" }], "notes", "include": [globs], "exclude": [globs] }`.

### `plugins`
`enabled: true`.

### `schedule`
| Key | Default |
|---|---|
| `selfActors` | `["tugline", "tugline[bot]"]` |
| `defaultMaxRunsPerDay` | `24` |
| `ratePerMinute` | `30` |
| `host` / `port` | `127.0.0.1` / `7880` |
| `maxBodyBytes` | `1000000` |
| `heartbeatMs` / `staleMs` | `30000` / `120000` |
| `leaseMs` | `600000` |
| `claimLeaseMs` | `600000` (a parked-wait claim whose resumed run never became durable is re-claimable after this) |
| `gpuShare` | `1` (default for GPU-second budgets) |

Per schedule (stored in `~/.tugline/schedule/`, set by `tug schedule add`): `mode` (default `ask`), `maxRunsPerDay`, `dailyBudgetUsd`, `runBudgetUsd`, `dailyTokens`, `runTokens`, `dailyGpuSeconds`, `runGpuSeconds`, `gpuShare`, `isolation` (`wait` | `worktree`), `workspaceWaitMs`, `ignoreActors`, `profile`, `workspace`, `enabled`.

### `workspaceLease`
| Key | Default |
|---|---|
| `enabled` | `true` (every agent run takes the workspace lease) |
| `interactive` | `"warn"` (`"wait"`, or `"off"` to take no lease in interactive sessions) |
| `waitMs` | `1800000` |
| `staleMs` / `heartbeatMs` | `120000` / `20000` |
| `holderKind` | unset (embedders set `"serve"`, `"vscode"` … to label their sessions) |

### `channels`
| Key | Default |
|---|---|
| `telegram` | `{enabled: false, tokenSecret: "telegram-bot", apiBase: "https://api.telegram.org", pollTimeoutS: 25}` |
| `slack` | `{enabled: false, tokenSecret: "slack-bot", signingSecret: "slack-signing", apiBase: "https://slack.com/api"}` |
| `webhook` | `{enabled: false, secret: "channel-webhook"}` |
| `untrusted` | `"ignore"` (`readonly`) |
| `ownerMode` / `pairedMode` | `"ask"` / `"ask"` |
| `workspace` | unset (where `tug channels start` runs) |
| `editIntervalMs` | `1200` |
| `pairingTtlMs` | `600000` |
| `maxPairingAttempts` | `5` |
| `host` / `port` | `127.0.0.1` / `7879` |

### `telemetry`
`enabled` unset (on only when an OTLP endpoint env var is set), `endpoint` unset (https base URL; `/v1/traces` and `/v1/metrics` are appended), `headers` unset (`${VAR}` expanded), `serviceName: "tugline"`, `includeContent: false`, `traces: true`, `metrics: true`, `allowPrivateNetwork: false`, `timeoutMs: 10000`, `batch: {maxSpans: 256, intervalMs: 5000}`, `metricsIntervalMs: 60000`, `retry: {maxAttempts: 5, initialBackoffMs: 1000, maxBackoffMs: 30000, maxRetryAfterMs: 300000}`, `queue: {maxItems: 2048}`, `spool: {enabled: true, maxAgeHours: 72, maxBytes: 20971520, purgeIntervalMs: 600000}`, `redaction: {allowAttributes: (built-in list), hashPaths: false, maxAttributeLength: 1024, maxAttributesPerSpan: 64, maxEventsPerSpan: 32, hostIds: false}`. User or managed scope only.

### Managed policy (separate file, see [§5](#managed-policy-administrators))
`lockedProfile`, `deny`, `protectedPaths`, `allowMcpServers`, `allowSkills`, `disableAutoMode`, `maxCostUsdPerDay`, `forceSandbox` (`true`, `auto`, `bwrap`, `seatbelt`, `docker`), `review` (`off`, `auto`, `always`: replaces every user's `agent.review`; two files combine to the stricter).
v1.8: `maxPermissionMode` (`plan`, `ask`, `acceptEdits`, `auto`, `yolo`: a ceiling; two files combine to the stricter), `org` (org remote config, see [§5](#org-remote-config-administrators)).

`lockedProfile`, `deny`, `protectedPaths`, `allowMcpServers`, `allowSkills`, `disableAutoMode`, `maxCostUsdPerDay`, `forceSandbox` (`true`, `auto`, `bwrap`, `seatbelt`, `docker`), `review` (`off`, `auto`, `always`: replaces every user's `agent.review`; two files combine to the stricter), `telemetry` (the `telemetry` keys plus `lock`; see [Org telemetry export](#org-telemetry-export-otlp)).

---

## Files and environment variables

**Environment variables**

| Variable | Use |
|---|---|
| `TUG_BASE_URL`, `TUG_API_KEY`, `TUG_MODEL` | endpoint (fallbacks: `OPENAI_BASE_URL`, `OPENAI_API_KEY`) |
| `TUG_CONTEXT_WINDOW`, `TUG_MAX_OUTPUT_TOKENS`, `TUG_TOOL_MODE`, `TUG_VISION` | profile fields |
| `TUG_PROFILE`, `TUG_PERMISSION_MODE` | active profile, permission mode |
| `TUG_MANAGED_POLICY` | path to a managed policy file |
| `TUG_SERVER_TOKEN` | token for `tug serve` and its clients |
| `TUG_SECRET_<NAME>` | a vault secret (overrides the file) |
| `TUG_CHROMIUM_PATH` | browser binary |
| `TUG_SANDBOX_CA` | CA file for building the desktop sandbox behind a TLS-intercepting proxy |
| `TUG_TREE_SITTER_WASM_DIR` or `TUG_TREE_SITTER_DIR` | directory of tree-sitter grammar wasm, used by post-edit syntax checks and the repo map (optional; either name works) |
| `TUG_EVAL_TIMEOUT_SCALE` | multiply every eval task timeout (e.g. `4` on CPU-only machines or with large local models) |
| `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` | turn on telemetry (https only; ignored when the managed policy locks or disables telemetry) |
| `OTEL_EXPORTER_OTLP_HEADERS` | `k=v,k2=v2` headers for the environment's endpoint |

**Files under `~/.tugline/`**

| Path | Contents |
|---|---|
| `config.json` | user config (0600) |
| `trusted-workspaces.json`, `trusted-hooks.json` | workspace trust, approved hook hashes |
| `sessions/<project>/<session>.jsonl` | hash-chained journals (reopening a session verifies the chain and continues it; a broken chain is left untouched and the session continues under a new id); `titles.json`, `trash/` for VS Code chats |
| `capabilities.json` | cached endpoint probes |
| `model-stats.json` | per-model edit success |
| `checkpoints/<project>/` | shadow git store (0700) |
| `usage/<date>.jsonl` | spend ledger |
| `jobs/<id>.log` | background job output |
| `MEMORY.md`, `AGENTS.md` | user memory and instructions |
| `secrets.json` | secrets vault (0600) |
| `browser-profiles/<name>/`, `recipes/` | persistent browser profiles, replay recipes |
| `STOP` | the automation kill switch |
| `mcp-oauth/<server>.json` | MCP OAuth tokens (0600) |
| `plugins/` | installed plugins, marketplaces, `installed.json` |
| `server.json`, `acp-sessions.json`, `remote-workspaces/` | server info while serving, ACP session map, remote clones |
| `schedule/` | schedules, dedupe ledger, activity log, runs, heartbeat |
| `channels/` | `pairing.json`, `actions.jsonl` |
| `telemetry/` | `spool/` (unsent, redacted OTLP batches; 0700/0600), `state.json` (last export and error), `path-salt` |
| `bench/` | benchmark caches and hidden test material during runs |

**Files in the workspace:** `.tugline/config.json`, `.tugline/config.local.json`, `.mcp.json`, `.tuglineignore`, `.tugline/skills/`, `.tugline/agents/`, `.tugline/commands/`, `.tugline/output-styles/`, `.tugline/MEMORY.md`, `.tugline/runs/` (recordings), `.tugline/arena/` (arena reports), `downloads/` (browser downloads).
