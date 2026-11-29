#!/usr/bin/env bash
# Publish benchmark results as evidence, and re-run any published row (v1.1 N1 AC4).
#
#   scripts/bench-publish.sh <results-dir> [<results-dir> …]   copy each run's report, paired report, scores and
#                                                                exact command into docs/evidence/bench/<date>/<name>/
#                                                                and add a row to docs/evidence/bench/README.md
#   scripts/bench-publish.sh --rerun <published-dir>            run that row's recorded command again (TUG_BIN overrides `tug`)
#
# Every `tug bench` run writes command.txt (the exact invocation) next to report.md. Model, endpoint and
# tool versions are in runs/*.json → manifest; they are summarised into the row.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
DEST=${BENCH_EVIDENCE_DIR:-$ROOT/docs/evidence/bench}
if [ "${1:-}" = "--rerun" ]; then
  dir=${2:?usage: bench-publish.sh --rerun <published-dir>}
  [ -f "$dir/command.txt" ] || { echo "no command.txt in $dir" >&2; exit 1; }
  cmd=$(cat "$dir/command.txt")
  tug=${TUG_BIN:-tug}
  echo "re-running: $cmd"
  # T025: command.txt is data (it can come from a published or downloaded result directory): it is never evaluated by
  # a shell. It is parsed into an argument list (bare words of [A-Za-z0-9_@%+=:,./-] and single-quoted strings, the
  # only forms `tug bench` writes) and run as an argv. Anything else (; | & $ ` ( ) < > double quotes, newlines) is refused.
  parsed=$(CMD="$cmd" ROOT="$ROOT" node -e '
    const s = process.env.CMD.replace(/\n$/, "");
    const Q = String.fromCharCode(39);
    const out = [];
    let i = 0;
    const fail = (why) => { process.stderr.write("refusing to run command.txt: " + why + "\n"); process.exit(3); };
    while (i < s.length) {
      if (s[i] === " ") { i++; continue; }
      let word = "";
      while (i < s.length && s[i] !== " ") {
        if (s[i] === Q) {
          const end = s.indexOf(Q, i + 1);
          if (end < 0) fail("unterminated quote");
          const part = s.slice(i + 1, end);
          if (/[\n\r\0]/.test(part)) fail("a line break inside an argument");
          word += part;
          i = end + 1;
        } else if (s[i] === "\\" && s[i + 1] === Q) { word += Q; i += 2; }
        else if (/[\w@%+=:,.\/-]/.test(s[i])) word += s[i++];
        else fail("unsupported character " + JSON.stringify(s[i]));
      }
      out.push(word);
    }
    if (out[0] !== "tug" || out[1] !== "bench") fail("it must start with `tug bench`");
    // Only `tug bench`s own options are allowed: global flags (--mcp-config, --hooks-dir, --yolo, --base-url, --mode, --home,
    // --profile, --no-sandbox ...) change what code runs or how the agent is trusted, and options that name a program to
    // run (--harbor-bin, --agent-args, --pro-harness, --scripts-dir) are refused too: re-run those by hand.
    const BENCH = new Set(["arm", "baseline", "compare", "concurrent", "condition", "data", "dataset", "fetch", "harbor", "help-fetch", "image", "isolation", "load", "load-prompt-tokens", "network", "out", "pilot", "repeats", "subset", "task", "tasks", "gpu-share", "agent-version", "dockerhub-user"]);
    for (const a of out.slice(2)) {
      if (a.length > 1 && a[0] === "-" && !(a.startsWith("--") && BENCH.has(a.slice(2).split("=")[0]))) fail("option " + JSON.stringify(a.split("=")[0]) + " is not one of the options of `tug bench` that a re-run accepts");
    }
    // Values that decide what code runs: host isolation, task data and agent builds from outside the bench data of this repository,
    // and container images that are not known ones, are refused (re-run those by hand).
    const fs = require("fs"), path = require("path");
    const ROOT = process.env.ROOT;
    const rules = {
      isolation: [/^docker$/, "only `--isolation docker` is accepted on a re-run"],
      "agent-version": [/^(?:tugline@)?\d+\.\d+\.\d+$/, "--agent-version must be a plain version number like 1.6.1, not a path, URL or tag"],
      image: [/^(?:python:[\w.-]+|tugline\/bench-python:[\w.-]+|jefzda\/sweap-images:[\w.-]+)$/, "--image is not one of the known bench images"],
    };
    // --data is resolved against the repository (the script cd-s there), through realpath, and must stay inside evals/bench
    const dataOk = (v) => {
      if (v === undefined || path.isAbsolute(v)) return null;
      try {
        const base = fs.realpathSync(path.join(ROOT, "evals", "bench"));
        const real = fs.realpathSync(path.resolve(ROOT, v));
        return real === base || real.startsWith(base + path.sep) ? real : null;
      } catch (e) { return null; }
    };
    let sawIsolation = false;
    for (let k = 2; k < out.length; k++) {
      const m = /^--([\w-]+)(?:=([\s\S]*))?$/.exec(out[k]);
      if (!m) continue;
      const name = m[1];
      if (name !== "data" && !rules[name]) continue;
      const inline = m[2] !== undefined;
      const v = inline ? m[2] : out[k + 1];
      if (name === "data") {
        const real = dataOk(v);
        if (!real) fail("--data must be a path under evals/bench of this repository (no absolute, .. or symlinked-out paths)");
        if (inline) out[k] = "--data=" + real; else out[k + 1] = real;
      } else {
        if (v === undefined || !rules[name][0].test(v)) fail(rules[name][1]);
        if (name === "isolation") sawIsolation = true;
      }
    }
    if (!sawIsolation) out.push("--isolation", "docker");
    process.stdout.write(out.slice(1).join("\n") + "\n");
  ') || exit 1
  mapfile -t args <<< "$parsed"
  cd "$ROOT"
  unset TUG_BENCH_ISOLATION
  read -r -a tugcmd <<< "$tug"
  "${tugcmd[@]}" "${args[@]}"
  exit $?
fi
[ $# -ge 1 ] || { sed -n '2,12p' "$0"; exit 2; }
day=$(date +%F)
mkdir -p "$DEST/$day"
[ -f "$DEST/README.md" ] || printf '# Published benchmark results\n\n| date | run | format | arms | resolved | model | command |\n|---|---|---|---|---|---|---|\n' > "$DEST/README.md"
for src in "$@"; do
  [ -f "$src/report.md" ] || { echo "skip $src: no report.md" >&2; continue; }
  name=$(basename "$src")
  out="$DEST/$day/$name"
  mkdir -p "$out"
  for f in report.md compare.md scores.json command.txt swe-bench-pro-predictions.json; do [ -f "$src/$f" ] && cp "$src/$f" "$out/"; done
  summary=$(node -e '
    const fs = require("fs"), path = require("path");
    const d = process.argv[1];
    const runs = fs.existsSync(path.join(d, "runs")) ? fs.readdirSync(path.join(d, "runs")).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(d, "runs", f), "utf8"))) : [];
    const scores = fs.existsSync(path.join(d, "scores.json")) ? JSON.parse(fs.readFileSync(path.join(d, "scores.json"), "utf8")) : [];
    const arms = [...new Set(scores.map((s) => s.arm))].join(", ");
    const pass = scores.filter((s) => s.outcome === "pass").length;
    const m = runs[0]?.manifest ?? {};
    const ext = [...new Set(runs.map((r) => r.manifest.external ? `${r.manifest.external.name} ${r.manifest.external.version ?? ""}`.trim() : ""))].filter(Boolean).join("; ");
    fs.writeFileSync(path.join(process.argv[2], "manifest-summary.json"), JSON.stringify({ model: m.model, baseUrl: m.baseUrl, harnessVersion: m.harnessVersion, isolation: m.isolation, external: ext || undefined, runs: runs.length }, null, 2));
    process.stdout.write(`${arms || "-"}\t${pass}/${scores.length}\t${m.model ?? "-"}${ext ? ` (+ ${ext})` : ""}`);
  ' "$src" "$out")
  arms=$(printf '%s' "$summary" | cut -f1); resolved=$(printf '%s' "$summary" | cut -f2); model=$(printf '%s' "$summary" | cut -f3)
  fmt=$(sed -n 's/^tug bench \([a-z-]*\).*/\1/p' "$src/command.txt" 2>/dev/null || true)
  cmd=$(tr -d '\n' < "$src/command.txt" 2>/dev/null || echo '-')
  printf '| %s | [%s](%s/%s/) | %s | %s | %s | %s | `%s` |\n' "$day" "$name" "$day" "$name" "${fmt:--}" "$arms" "$resolved" "$model" "$cmd" >> "$DEST/README.md"
  echo "published $src → $out"
done
