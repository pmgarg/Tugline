# Brief for an independent reviewer of ledger fixes

You did not write these fixes. Your job is to check them like a strict senior reviewer, so that nothing in
`review/LEDGER.txt` is marked fixed without really being fixed.

## Setup
- In your worktree: `git checkout -B verify-<your-areas> fix/academy-findings`; `ln -s /home/claude/tugline/node_modules node_modules`
  if missing. The unfixed code is Tugline 1.6.1 at commit `c92d225` (`git show c92d225:<path>` shows an old file).
- The fix records are `review/fixes/<area>.json` (apps items are in `apps-1.json` / `apps-2.json`).

## For every S and B item in your areas whose status is `fixed`
1. Read the ledger line, the fix record, the changed code (`git diff c92d225 -- <files>`), and the named test(s).
2. Decide:
   - `confirmed`: the problem described is really gone, including the obvious variants an attacker or user would try
     next; the test exercises it and would fail on 1.6.1; no new hole or broken behaviour was introduced.
   - `weak`: mostly fixed, but a variant still gets through, the test would pass on old code, or the test checks the
     wrong thing. Say exactly what is missing.
   - `wrong`: not fixed, or the change breaks something else. Say exactly why.
   For S items, actually try it: write a quick probe (a scratch test you do not commit, or `node --import tsx -e`) with
   two or three bypass variants. Where practical, prove the test fails on old code by running it against a copy of the
   old file(s) (`git show c92d225:path > /tmp/...`, or a scratch worktree of c92d225).
3. For items marked `notabug`, `design`, `duplicate` or `deferred` in your areas: check the note is true and the
   decision is safe. Record `confirmed` or `wrong` for them too.
4. Write `review/verified/<area>.json` (one per area you own), keys sorted:
   `{ "T094": { "verdict": "confirmed", "note": "probed cd x && rm -rf y, rm y > /dev/null, sh -c 'rm y': all denied" } }`
   Notes must say what you checked, in one or two lines.

## Rules
- Do not change source code or tests; you only judge. Commit only your `review/verified/*.json` files on your branch,
  with the commit trailers from review/FIXER_BRIEF.md. Do not push.
- Run tests with `node --import tsx --test --test-force-exit <files>`; never the whole `npm test` (2 shared cores).
- Finish with a report: counts per verdict, and for every `weak` or `wrong` item the exact problem, so a fixer can act.
