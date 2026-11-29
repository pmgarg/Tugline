/**
 * F004: build test/fixtures/shell-fuzz-corpus.json from campaign output (findings.jsonl of runs made BEFORE the fixes):
 *   node --import tsx scripts/fuzz/corpus.ts OUT.json findings.jsonl… [--add existing.json]
 * Each distinct kind+key (and shape) becomes one entry {seed, cmd, kind, expected, got}; `expected` is what the
 * analysis must now say. Entries that the analysis still misses, or that replay with a finding, are printed and left
 * out (they are not fixed yet).
 */
import fs from 'node:fs';
import { checkExpected, runOne, shape, type CorpusEntry } from './campaign.js';
import type { Expected, Kind } from './compare.js';
import { createRoot, disposeRoot, staticCase } from './sandbox.js';

interface Raw {
  seed: number;
  cmd: string;
  kind: Kind;
  key: string;
  detail: string;
  got: string;
}

/** What the analysis must say for a finding of this kind (the path is the last word of the detail). */
export function expectedFor(f: Pick<Raw, 'kind' | 'key' | 'detail'>): Expected {
  const p = f.detail.slice(f.detail.lastIndexOf(' ') + 1);
  switch (f.kind) {
    case 'rule-miss':
      return { check: 'rule', rule: f.key };
    case 'protected-miss':
      return { check: 'hardDeny', path: p };
    case 'write-miss':
      return { check: 'reported', path: p, created: f.detail.startsWith('fs:created') };
    case 'danger-miss':
      return { check: 'notAllowed' };
    case 'floor-miss':
      return { check: 'floor' };
    case 'readonly-miss':
      return { check: 'notReadOnly' };
    default:
      return { check: 'noCrash' };
  }
}

const args = process.argv.slice(2);
const out = args[0]!;
const addAt = args.indexOf('--add');
const existing: CorpusEntry[] = addAt >= 0 ? JSON.parse(fs.readFileSync(args[addAt + 1]!, 'utf8')) : [];
const inputs = args.slice(1).filter((_, k) => addAt < 0 || (k + 1 !== addAt && k + 1 !== addAt + 1));
const seen = new Set(existing.map((e) => `${e.kind}|${e.key}|${shape(e.cmd)}`));
const result: CorpusEntry[] = [...existing];
const root = createRoot();
try {
  for (const file of inputs) {
    for (const l of fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
      const f = JSON.parse(l) as Raw;
      const id = `${f.kind}|${f.key}|${shape(f.cmd)}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const e: CorpusEntry = { seed: f.seed, cmd: f.cmd, kind: f.kind, expected: expectedFor(f), got: f.got, key: f.key };
      const d = staticCase();
      let ok: { ok: boolean; got: string };
      try {
        ok = checkExpected(e, d);
      } finally {
        fs.rmSync(d.dir, { recursive: true, force: true });
      }
      const r = runOne(root, f.cmd);
      // a known limit on replay is not a fixed finding
      if (r.findings.some((x) => x.limit && x.kind === f.kind && x.key === f.key)) continue;
      const left = r.findings.filter((x) => !x.limit && x.kind === f.kind && x.key === f.key);
      if (!ok.ok || left.length) {
        console.log(`NOT CAUGHT ${f.kind} | ${f.key}: ${JSON.stringify(f.cmd)}\n   static: ${ok.got}\n   replay: ${left.map((x) => x.detail).join('; ')}`);
        continue;
      }
      result.push(e);
    }
  }
} finally {
  disposeRoot(root);
}
fs.writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
console.log(`${result.length} corpus entries written to ${out}`);
