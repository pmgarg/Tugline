/**
 * JSONC for the files users edit by hand (config.json, .mcp.json, hooks, settings): `//` comments (whole-line or trailing),
 * `/* *\/` blocks and trailing commas. One implementation for the core readers and the VS Code extension. Everything is
 * string-aware: a `//` inside "https://x" or a `,}` inside a string value is never touched.
 */

/** Copy a string literal starting at `i` (the opening quote) whole; returns the text and the index of its closing quote. */
function stringAt(s: string, i: number): { text: string; end: number } {
  let j = i + 1;
  while (j < s.length && s[j] !== '"') j += s[j] === '\\' ? 2 : 1;
  const end = Math.min(j, s.length - 1);
  return { text: s.slice(i, end + 1), end };
}

const CLOSER = /\s*[}\]]/y;
function closesNext(s: string, from: number): boolean {
  CLOSER.lastIndex = from;
  return CLOSER.test(s);
}

/**
 * Strip line and block comments (whole-line or trailing) and trailing commas from JSONC text, leaving strings alone.
 * `comments` says whether any comment was found (a write then keeps a backup of the commented original).
 */
export function stripJsonc(raw: string): { text: string; comments: boolean } {
  let out = '';
  let comments = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '"') {
      const s = stringAt(raw, i);
      out += s.text;
      i = s.end;
    } else if (c === '/' && raw[i + 1] === '/') {
      comments = true;
      while (i < raw.length && raw[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && raw[i + 1] === '*') {
      comments = true;
      const end = raw.indexOf('*/', i + 2);
      i = end < 0 ? raw.length : end + 1;
      out += ' ';
    } else out += c;
  }
  // trailing commas before a closing brace or bracket (strings are copied whole, as above)
  let text = '';
  for (let i = 0; i < out.length; i++) {
    const c = out[i];
    if (c === '"') {
      const s = stringAt(out, i);
      text += s.text;
      i = s.end;
    } else if (c === ',' && closesNext(out, i + 1)) continue;
    else text += c;
  }
  return { text, comments };
}

/** Parse JSONC (devcontainer.json, the user config, .mcp.json). Throws like JSON.parse when the rest is not JSON. */
/**
 * T460: a `"__proto__"` key in a config file is an own property after JSON.parse, but copying it with plain assignment
 * (`out[k] = v`, as every config merge does) sets the merged object's PROTOTYPE instead, so settings a scope clamp
 * removed (telemetry, channels …) came back through the prototype chain. It is never a real setting: dropped here, for
 * every JSONC file Tugline reads.
 */
const UNSAFE_KEYS = new Set(['__proto__']);
export function parseJsonc(text: string): any {
  return JSON.parse(stripJsonc(text).text, (k, v) => (UNSAFE_KEYS.has(k) ? undefined : v));
}
