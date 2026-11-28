/**
 * JSONC in the user's hand-edited JSON files: one shared helper (src/core/util/jsonc.ts) for the core readers and the
 * VS Code extension. Before, the readers stripped only whole-line `//` comments, so a trailing comment, a block comment or
 * a trailing comma made the whole file unreadable (config.ts threw, the hooks/statusLine readers silently ignored it).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseJsonc, stripJsonc } from '../src/core/util/jsonc.js';
import { loadConfig, readUserConfigFile } from '../src/core/config.js';
import { tmpWorkspace } from './helpers.js';

const SAMPLE = `{
  // whole-line comment
  "a": 1, // trailing comment
  /* block
     comment */
  "url": "https://example.com/x", // not a comment inside the string above
  "s": "has // and /* */ and ,} inside",
  "list": [1, 2, /* inline */ 3,],
  "nested": { "k": "v", },
}
`;

test('jsonc: trailing comments, block comments and trailing commas are removed, strings are left alone', () => {
  const j = parseJsonc(SAMPLE);
  assert.deepEqual(j, { a: 1, url: 'https://example.com/x', s: 'has // and /* */ and ,} inside', list: [1, 2, 3], nested: { k: 'v' } });
  assert.equal(stripJsonc(SAMPLE).comments, true);
  assert.equal(stripJsonc('{"a":"//x"}').comments, false, 'a // inside a string is not a comment');
  assert.deepEqual(parseJsonc('{"a": "\\" // still a string"}'), { a: '" // still a string' }, 'escaped quotes do not end the string');
  assert.throws(() => parseJsonc('{"a": '), /JSON/);
  assert.deepEqual(parseJsonc('{"a":1} /* unterminated'), { a: 1 }, 'an unterminated block comment runs to the end');
});

test('jsonc: loadConfig reads a user config, a project config and .mcp.json with trailing comments, block comments and trailing commas', () => {
  const ws = tmpWorkspace({
    '.tugline/config.json': '{\n  "agent": { "maxTurns": 7, /* limit */ },\n}\n',
    '.mcp.json': '{ "mcpServers": { "s": { "command": "node", "args": ["x.js",], // trailing\n } } }\n',
  });
  const home = path.join(ws, 'home');
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'config.json'), '{\n  "profile": "work", // my profile\n  "profiles": { "work": { "baseUrl": "http://127.0.0.1:1/v1", "model": "m", }, },\n}\n');
  const prev = process.env.TUG_HOME;
  process.env.TUG_HOME = home;
  try {
    assert.equal(readUserConfigFile(home).profile, 'work');
    const cfg = loadConfig({ workspace: ws, env: { ...process.env, TUG_HOME: home }, trusted: true });
    assert.equal(cfg.profile, 'work');
    assert.equal((cfg.agent as any).maxTurns, 7);
    assert.ok(JSON.stringify(cfg.mcpServers ?? cfg).includes('x.js'), 'the .mcp.json server was read');
  } finally {
    if (prev === undefined) delete process.env.TUG_HOME;
    else process.env.TUG_HOME = prev;
  }
});

test('jsonc: a file that is not JSON even without its comments still fails loudly in loadConfig', () => {
  const ws = tmpWorkspace({ '.tugline/config.json': '{ "agent": { // oops\n' });
  assert.throws(() => loadConfig({ workspace: ws, noUserConfig: true, trusted: true }), /invalid JSON/);
});
