# Brief for an agent fixing ledger items

You are fixing problems in **Tugline** (a coding-agent CLI + VS Code extension, TypeScript) that the Tugline Academy
study found. Every problem is one line in `review/LEDGER.txt` (`ID | severity | area | source | problem`). Line numbers
there refer to Tugline 1.6.1 and may be a little off: find the code by name.

## Setup (in your worktree)
- If `node_modules` is missing: `ln -s /home/claude/tugline/node_modules node_modules`.
- `npm run typecheck` must pass. Run only the test files you touch or that cover your files
  (look at `scripts/run-tests.mjs` for how tests are run, e.g. `npm test -- <name>` or `node --test ... test/x.test.ts`).
  The machine has 2 cores and other agents share it: do NOT run the whole `npm test`.
- See your open items: `node review/check.mjs --list`, then the section "Open in <your area>".

## For every item in your area, security (S) first
1. Confirm the problem in the code. If it is not real, record `notabug` with the evidence (what the code actually does).
2. Fix it with the smallest change that is correct. Security fixes fail **closed** (when unsure, ask or deny; never allow).
   Keep existing behaviour that is not part of the problem. No unrelated refactors or renames.
3. Add a regression test for every S and B item (a test that would fail on the old code). Put tests in the existing test
   file for that module when there is one. C items (comments, docs, dead code) need no test.
4. Record it in `review/fixes/<your-area>.json` (create it; keep it valid JSON, keys sorted by ID):
   ```json
   { "T094": { "status": "fixed", "files": ["src/permissions/policy.ts"],
               "tests": ["test/security.test.ts::deny rule matches any segment"], "note": "one line on what changed" } }
   ```
   `tests` entries are `file::text that appears in the test name`. Other statuses: `duplicate` (+ `"of": "T068"`),
   `notabug`, `design` (deliberate behaviour; explain why it is safe), `deferred` (only for real feature-sized work;
   explain what it needs). These four need a `note` of at least 20 characters. Prefer fixing over deferring.
5. Docs: if behaviour changes, update `docs/USER_GUIDE.md` / `docs/DESIGN.md` where they describe it.

## Boundaries
- Stay in your area's files. If a fix truly needs a file another area owns (e.g. `src/core/agent.ts` belongs to `core`),
  make the smallest possible change there and say so in the item's note.
- Do not change version numbers, CHANGELOG, CI release settings, or push anything. Commit in your worktree branch
  (several commits are fine), each message ending with:
  ```
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_01VLKSWVWVg15zSAaADxi6tq
  ```
- Never put real credentials in tests or files.

## Done means
`node review/check.mjs --list` shows nothing open in your area and no problems for your IDs, `npm run typecheck` passes,
and the test files you ran pass. Finish with a short report: counts by status, items not fixed and why, files you
changed outside your area, the test commands you ran and their results, and your branch name.
