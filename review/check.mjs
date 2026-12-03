#!/usr/bin/env node
/**
 * The reviewer: makes sure no problem in review/LEDGER.txt is forgotten.
 *
 *   npm run review              is every item accounted for, with proof?
 *   npm run review -- --final   also require an independent "confirmed" verdict for every fixed S and B item
 *   npm run review -- --list    print the open items, grouped by area
 *
 * Records live in review/fixes/<area>.json, written by whoever fixes an item:
 *   { "T094": { "status": "fixed", "files": ["src/permissions/policy.ts"],
 *               "tests": ["test/security.test.ts::deny rule fires on any segment"], "note": "..." } }
 * status: fixed | duplicate (needs "of") | notabug | design | deferred (these four need a "note" of 20+ chars)
 * Verdicts live in review/verified/<area>.json, written by a reviewer that did not make the fix:
 *   { "T094": { "verdict": "confirmed" | "weak" | "wrong", "note": "..." } }
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const args = new Set(process.argv.slice(2));
// review/LEDGER.txt holds problems (T###); review/FEATURES.txt holds feature acceptance criteria (F###, severity F,
// which need a test like a bug fix)
const ledger = ['LEDGER.txt', 'FEATURES.txt']
  .filter((f) => fs.existsSync(path.join(ROOT, 'review', f)))
  .flatMap((f) => fs.readFileSync(path.join(ROOT, 'review', f), 'utf8').split('\n'))
  .filter((l) => /^[TF]\d{3} \|/.test(l))
  .map((l) => {
    const [id, sev, area, src, ...text] = l.split(' | ');
    return { id, sev, area, src, text: text.join(' | ') };
  });
const byId = new Map(ledger.map((i) => [i.id, i]));

const readDir = (dir) => {
  const out = {};
  const d = path.join(ROOT, 'review', dir);
  if (!fs.existsSync(d)) return out;
  for (const f of fs.readdirSync(d).filter((f) => f.endsWith('.json'))) {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(path.join(d, f), 'utf8'));
    } catch (e) {
      problems.push(`review/${dir}/${f} is not valid JSON: ${e.message}`);
      continue;
    }
    for (const [id, rec] of Object.entries(data)) (out[id] ||= []).push({ ...rec, _file: `${dir}/${f}` });
  }
  return out;
};

const problems = [];
const warnings = [];
const fixes = readDir('fixes');
const verdicts = readDir('verified');
const STATUSES = ['fixed', 'duplicate', 'notabug', 'design', 'deferred'];
const testCache = new Map();
const testExists = (ref) => {
  const [file, name] = ref.split('::');
  const p = path.join(ROOT, file.trim());
  if (!fs.existsSync(p)) return false;
  if (!testCache.has(p)) testCache.set(p, fs.readFileSync(p, 'utf8'));
  return !name || testCache.get(p).includes(name.trim());
};

for (const id of Object.keys(fixes)) if (!byId.has(id)) problems.push(`${id}: in ${fixes[id][0]._file} but not in the ledger`);
const tally = { fixed: 0, duplicate: 0, notabug: 0, design: 0, deferred: 0, open: 0 };
const open = [];
const deferred = [];
for (const item of ledger) {
  const recs = fixes[item.id];
  if (!recs) {
    tally.open++;
    open.push(item);
    continue;
  }
  if (recs.length > 1) problems.push(`${item.id}: recorded twice (${recs.map((r) => r._file).join(', ')})`);
  const r = recs[0];
  if (!STATUSES.includes(r.status)) {
    problems.push(`${item.id}: unknown status "${r.status}"`);
    continue;
  }
  tally[r.status]++;
  if (!new RegExp(`^fixes/${item.area}(-\\d+)?\\.json$`).test(r._file)) warnings.push(`${item.id}: recorded in ${r._file}, its area is ${item.area}`);
  if (r.status !== 'fixed') {
    if (!r.note || r.note.length < 20) problems.push(`${item.id}: status ${r.status} needs a "note" explaining why (20+ characters)`);
    if (r.status === 'duplicate' && !byId.has(r.of)) problems.push(`${item.id}: duplicate needs "of" naming another ledger item`);
    if (r.status === 'deferred') deferred.push(item);
    continue;
  }
  const files = r.files || [];
  if (!files.length) problems.push(`${item.id}: fixed but lists no changed "files"`);
  for (const f of files) if (!fs.existsSync(path.join(ROOT, f))) problems.push(`${item.id}: file ${f} does not exist`);
  const tests = r.tests || [];
  if (item.sev !== 'C' && !tests.length) problems.push(`${item.id}: ${{ S: 'security', F: 'feature' }[item.sev] ?? 'bug'} fix has no test`);
  for (const t of tests) if (!testExists(t)) problems.push(`${item.id}: test "${t}" not found (use file::part of the test name)`);
}

// independent verification
const unverified = [];
for (const item of ledger) {
  const r = fixes[item.id]?.[0];
  if (!r || r.status !== 'fixed' || item.sev === 'C') continue;
  const v = verdicts[item.id]?.[0];
  if (!v) unverified.push(item);
  else if (v.verdict !== 'confirmed') problems.push(`${item.id}: reviewer verdict "${v.verdict}": ${v.note || ''}`);
}
if (args.has('--final')) for (const i of unverified) problems.push(`${i.id}: fixed but not yet confirmed by an independent reviewer`);

const bySev = (sev) => ledger.filter((i) => i.sev === sev).length;
console.log(`Ledger: ${ledger.length} items (${bySev('S')} security, ${bySev('B')} bugs, ${bySev('C')} cleanup, ${bySev('F')} feature criteria)`);
console.log(`Accounted: ${Object.entries(tally).map(([k, v]) => `${k} ${v}`).join(', ')}`);
console.log(`Independently confirmed: ${Object.values(verdicts).filter((v) => v[0].verdict === 'confirmed').length}, waiting: ${unverified.length}`);
if (args.has('--list') || open.length <= 20) {
  const areas = {};
  for (const i of open) (areas[i.area] ||= []).push(i);
  for (const [a, items] of Object.entries(areas)) console.log(`\nOpen in ${a}:\n${items.map((i) => `  ${i.id} [${i.sev}] ${i.text}`).join('\n')}`);
}
if (deferred.length) console.log(`\nDeferred (reason recorded): ${deferred.map((i) => i.id).join(', ')}`);
if (warnings.length) console.log(`\nWarnings:\n  ${warnings.join('\n  ')}`);
if (open.length) problems.push(`${open.length} item(s) not accounted for${args.has('--list') ? '' : ' (npm run review -- --list)'}`);
if (problems.length) {
  console.log(`\nNOT DONE:\n  ${problems.join('\n  ')}`);
  process.exit(1);
}
console.log('\nEvery item is accounted for.');
