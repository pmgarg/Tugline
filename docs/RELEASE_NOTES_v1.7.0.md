# Tugline 1.7.0: the hardening release (CLI and VS Code extension)

A stable release with no new headline feature. The Tugline Academy course, which walks through every line of Tugline, found 315 problems: 96 security, 185 bugs and 34 clean-ups. An independent review of the fixes found 19 more. All 334 are in `review/LEDGER.txt`, and `npm run review -- --final` fails unless each one has been fixed with a regression test (or given a written reason) and then confirmed by a second reviewer who did not write the fix. 326 are fixed, 1 was a duplicate, 4 are deliberate designs and 3 are deferred.

## Permission rules mean what they say
- **Deny and ask rules can't be stepped around.** In 1.6.1, `bash(rm *)` did not deny `cd src && rm -rf build`, and in yolo `cd . && git commit` passed an ask rule. Rules now match wherever the shell actually runs the program: every part of a compound command, wrappers (`env`, `timeout`, `xargs`, `find -exec`, `fd -x`, `parallel`, `flock`, `sudo` …), and code inside `sh -c`, `$()`, backticks, `eval`, functions, `trap` and `coproc`. They no longer match plain arguments, so `bash(rm *)` leaves `git rm --cached`, `npm rm` and `ls rm` alone.
- **What can't be known before running asks.** A program or subcommand built at run time (`$CMD`, `git $(echo push)`), text piped into a shell (`… | sh`, `base64 -d | sh`), aliases, command-valued git settings (`git -c core.pager=…`, `GIT_PAGER=…`), inline interpreter code that starts processes, and `xargs` with non-literal input count as matching every deny and ask rule, and their file targets count as unknown. They ask in every mode.
- **Prefix rules end at a word.** `bash(ls*)` matches `ls -la`, not `lsof`; `bash(npm run lint*)` no longer allows `npm run lint-and-publish`.
- **"Always" only appears where an always-rule could work,** and suggested rules are narrow: `python -m pytest -q` suggests `bash(python -m pytest*)`, never `bash(python*)`; wrappers, installers, editors and `find`/`sed`/`ssh` get the exact command.
- **Secrets stay asked for.** A wildcard rule like `read_file(**)` no longer lifts the `.env` prompt. Uploads and reads of secrets ask even under a broad allow rule like `bash(curl*)`, including through symlinks, hard links, globs and braces (`.e*`, `{.env,}`), `@file;type=` forms and other letter case. `.env.example`, `.env.sample` and `.env.template` are not secrets.
- **Writes are found where they really go:** `~/…`, `$HOME`, `1>&file`, `>|`, `2>file`, `git --output`, `sed w`, `unzip -d`, `tar -C`, `pushd`/`popd`, `CDPATH`. Protected files can't be removed or rewritten through `find -delete`, `find -exec`, `fd -X` or `xargs`.

## The auto-mode reviewer can't be talked into "allow"
- A reply whose only decision sits in a reasoning block (`<think>`, `[THINK]`, `<seed:think>`, gpt-oss analysis channels …) is never read as allow. Explicit final-answer blocks win, and replies whose verdicts disagree ask.
- An allow whose category names any risk asks. Only allow verdicts are cached, keyed on the request, the working directory and the policy reason.
- Attached files, image text, IDE selections and peer messages are walled off as untrusted data and can't forge or close their walls.

## Hooks, MCP and plugins
- **Claude Code hooks work as copied:** Claude Code tool names and field names (`Bash`, `Edit|Write`, `tool_input.file_path`) are understood, and apply_patch paths come from the real patch parser.
- **A guard hook that crashes, times out or exits oddly blocks the call** and is recorded. Subagents and container sessions keep every guard hook, or refuse to start.
- **MCP tools are pinned per server across restarts.** The pin covers the name, description, input and output schemas and annotations, in any order. A changed tool, a tool that disappears and comes back, or a brand-new tool on an approved server is disabled until `tug mcp approve <server>`. Descriptions, schema examples and hidden characters are scanned.
- **Plugin and marketplace names can't escape** the plugins folder. A marketplace named `..` used to delete every plugin.

## Network and sandbox
- **web_fetch refuses when DNS fails,** connects to the address it checked, and re-checks every redirect. Behind Tugline's own proxy (container sessions, or `web.proxyBlocksPrivate`), names that only the proxy can resolve are handed to it.
- **Upstream proxies receive `CONNECT <checked-ip>:<port>`,** so DNS rebinding can't swap the address. Set `sandbox.upstreamConnect: "name"` for a proxy that filters by name.
- **Read-only paths that don't exist yet can't be created inside bwrap.** Placeholders are removed afterwards.
- **Git can't be turned against you from inside the workspace.** New nested repositories are kept but neutralised: only clearly inert config keys survive, and non-sample hooks and driver attributes are removed. Git folders are recognised the way git does, including bare repos, symlinked layouts, `commondir` and gitfiles. The root `.git` control files are read-only in the sandbox and restored without it. One consequence: `git worktree add` doesn't work inside the sandbox.
- **Every git call Tugline makes ignores the repository's fsmonitor, filters, diff/merge drivers, pager and hooks.** This covers the repo map, the goal verifier, `/diff`, docs, evals, worktrees, the VS Code `@git` mention and the commit-message helper.
- **Browser:** profile names are confined to the profiles folder, every browser tool goes through the guard, and a project can't enable the browser or pick your signed-in profile. The model can't pick a persistent profile without asking you.

## Memory, audit and limits
- **Memory records carry their source.** Anything written by the agent, a tool or a tainted run reaches the model as untrusted data. Agent-written instructions that loosen safety are refused, and a lower-trust write never replaces a trusted record.
- **The audit log is an HMAC chain** with a signed index and tail. Cutting, rewriting, downgrading or deleting logs fails `tug audit verify`. Logs from before the key existed read as legacy.
- **The session cost limit survives a restart,** and `limits.ledger: false` warns instead of silently ignoring daily limits.
- **Checkpoints are pruned** (`checkpoints.retainCount`, `retainDays`, `gc`), git output is parsed in the C locale, and three failures disable checkpoints for one session, not the process.

## VS Code
- **One strict content security policy for every panel,** with nonces from `crypto`, and an HTML audit on every panel.
- **Opening a file from chat is confined to the workspace,** symlinks included.
- **Config files are written atomically with mode 0600.** Comments are kept as `config.json.bak` when a write can't preserve them, and a file that can't be parsed is never overwritten.
- **Connections keep the fields you didn't change,** and a draft's test result is reused only while its URL, key, headers and model are unchanged.

## Apps (eval, docs, schedules, gateway, server, desktop)
- **Eval runs** apply the external-agent gate and the OS sandbox, and diffs include new files.
- **The wiki server** never serves git-ignored or secret files, symlinks included.
- **Webhooks** are verified before their body is read.
- **Corrupt or wrong-shaped stores are never overwritten:** a copy is kept. This covers schedules, tokens and pairing.
- **Revoking a server token** closes its open connections at once.
- **Desktop control:**
  - Replay goes through the same guards as live actions; `--dry-run` validates without acting.
  - The destructive check understands raw X key names, Windows SendKeys notation and focused buttons.
  - A project can't enable desktop control.
- **Payment and one-time-code pages hand over to you** for price labels, buy and renew buttons in several languages, and OTP submit keys. Version numbers don't count as prices.

## Agent loop and models
- **Excluded tools stay excluded** for subagents, workflows and team members.
- **Failing shell commands count toward the stop after 8 errors in a row,** except a lone `grep`, `diff` or `test` with no match.
- **Streams:**
  - An idle stream is cut after `profile.streamIdleMs` (default 90 s).
  - A stream that ends without `finish_reason` is retried, unless it ended with `[DONE]`.
  - Network errors and 429/5xx have separate retry budgets, and `Retry-After` is honoured.
- **Taint never drops** through compaction or resume.
- **Peer messages are always marked untrusted.**
- **Approvals end on Stop**, and a crashing approval handler counts as "deny".
- **The repo map** now ranks entry points above one-use helpers, and its default budget is 1800 tokens. Token estimates use 3.2 characters per token.

## Behaviour changes to know about
- **Prompts in yolo:** more commands now ask there: unknown programs, computed write targets, run-time `xargs` input, and secrets under broad allow rules.
- **Log file:** the runtime log is now `logs/tug.log` (was `oh.log`).
- **CI:**
  - Benchmark re-runs always use Docker from the repo root.
  - macOS and Windows CI legs stay advisory unless `TUG_REQUIRE_ALL_OS=1` is set.
  - Release publishing now runs a preflight check of every registry first.

## Deferred
- MCP OAuth without Dynamic Client Registration and SSE. These are deprecated in the 2026-07-28 spec but still work.
- A native Windows service for schedules. `tug schedule install-service` says to use Task Scheduler or WSL.
- OpenTelemetry metrics. Traces are emitted as before.

## Known limits
Shell analysis complements the OS sandbox; it doesn't replace it. The user guide's "How commands are matched" section lists what static analysis can't see:
- programs that run commands through their own options (`tar --to-command`, `rsync -e` …);
- indirect runners (`at`, `ssh`, `npx`);
- write-then-run scripts;
- recursive readers over a tree holding secrets;
- nested repositories inside dependency folders (`node_modules`, `.venv`, `target` …).

For those, keep the sandbox on.
