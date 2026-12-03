import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { heartbeatLease, keepAlive, leaseFile, newLeaseToken, tryAcquireWorkspaceLease, releaseWorkspaceLease } from '../src/core/workspace/lease.js';

const holder = (token = newLeaseToken()) => ({ kind: 'cli' as const, id: 'a', token });

test('T096: an empty or corrupt lease file is taken over, not recursed on', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tug-lease-'));
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'tug-lease-ws-'));
  const file = leaseFile(home, ws);
  for (const body of ['', '{not json', '{"pid":"x"}', '[]']) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(file, old, old);
    const r = tryAcquireWorkspaceLease(home, ws, holder());
    assert.equal(r.ok, true, `body ${JSON.stringify(body)}`);
    // no stale files left behind (T097)
    assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.stale-')), []);
    fs.rmSync(file);
  }
  // a fresh empty file (creator mid-write) is reported as held, still without recursion
  fs.writeFileSync(file, '');
  const r = tryAcquireWorkspaceLease(home, ws, holder());
  assert.equal(r.ok, false);
});

test('T097: keepAlive reports a lost lease', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tug-lease-'));
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'tug-lease-ws-'));
  const a = holder();
  const r1 = tryAcquireWorkspaceLease(home, ws, a);
  assert.ok(r1.ok);
  let lost = 0;
  const stop = keepAlive(home, ws, a.token, 10, () => lost++);
  // another writer takes over after the lease went stale
  const file = leaseFile(home, ws);
  const cur = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...cur, token: 'lt_other' }));
  await new Promise((r) => setTimeout(r, 80));
  stop();
  assert.equal(lost, 1);
  assert.equal(heartbeatLease(home, ws, a.token), false);
  assert.equal(releaseWorkspaceLease(home, ws, 'lt_other'), true);
});
