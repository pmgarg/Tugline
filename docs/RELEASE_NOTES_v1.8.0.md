# Tugline 1.8.0

## Behaviour changes

- **Language servers can't write the workspace.** They now run with the workspace read-only inside the sandbox (T381). rust-analyzer's `cargo check` and clangd's on-disk index need writes; allow them with `"lsp": {"allowWorkspaceWrites": true}` in `~/.tugline/config.json`.
- **`sandbox.filesystem: "read-only"` works under bwrap** in workspaces without `.mcp.json`, `.envrc` or `.vscode` (T380; every command failed before), and empty sandbox placeholders are never committed by card, subagent, arena or doc-sync commits (T382).

- **Desktop control, the chat gateway and the arena are experimental and off by default.** `experimental: { desktop, gateway, arena }` (all `false`) is user or managed scope only: a project config can't enable them, not even with `sandbox.trustProjectConfig`. While a feature is off its tools are not offered to the model, and its commands (`tug desktop-sandbox`, `tug desktop-replay`, `/desktop`, `tug channels`, `tug arena`, `/arena`) print `<feature> is experimental and off. Enable it with "experimental": { "<key>": true } in ~/.tugline/config.json.` and exit with code 2. In VS Code the arena entries are hidden. The kill switch (`tug emergency-stop`, `/desktop stop`) always works.
- **Nothing breaks on upgrade.** If your user config already used one of them (`desktop.enabled: true`, an enabled `channels.*` or pairing store, earlier arena runs) and has no `experimental` entry for it, it stays on and Tugline prints a one-time notice (remembered in `~/.tugline/experimental-notice.json`) naming the setting that keeps it. Set `"experimental": { "<key>": false }` to turn it off.
