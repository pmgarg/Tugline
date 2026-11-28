/** Small regressions for the memory area: vault listing/message, idle-compaction settings parsing. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SecretVault } from '../src/core/secrets/vault.js';
import { promptCacheSettings, DEFAULT_PROMPT_CACHE } from '../src/core/cache/settings.js';

test('T098: vault list() strips the whole TUG_SECRET_ prefix', () => {
  const v = new SecretVault(fs.mkdtempSync(path.join(os.tmpdir(), 'tug-vault-')), { TUG_SECRET_GH_TOKEN: 'x' } as any);
  assert.deepEqual(v.list(), ['gh_token']);
});

test('T128: the unknown-secret message names no nonexistent command', async () => {
  const v = new SecretVault(fs.mkdtempSync(path.join(os.tmpdir(), 'tug-vault-')), {} as any);
  await assert.rejects(v.resolve('secret://nope'), (e: Error) => /TUG_SECRET_NOPE/.test(e.message) && !/tug secrets set/.test(e.message));
});

test('T101: non-numeric idleCompactMs/idleCompactAt fall back to the default; explicit 0 stays 0', () => {
  const s = promptCacheSettings({ promptCache: { idleCompactMs: 'soon' as any, idleCompactAt: 'high' as any } } as any);
  assert.equal(s.idleCompactMs, DEFAULT_PROMPT_CACHE.idleCompactMs);
  assert.equal(s.idleCompactAt, DEFAULT_PROMPT_CACHE.idleCompactAt);
  const z = promptCacheSettings({ promptCache: { idleCompactMs: 0, idleCompactAt: 0 } } as any);
  assert.equal(z.idleCompactMs, 0);
  assert.equal(z.idleCompactAt, 0);
  assert.equal(promptCacheSettings({ promptCache: { idleCompactMs: '5000' as any } } as any).idleCompactMs, 5000);
});
