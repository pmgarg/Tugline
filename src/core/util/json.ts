/**
 * Lenient JSON parsing for tool-call arguments.
 *
 * Open-weight models (and some OpenAI-compatible servers) frequently emit
 * almost-JSON: code fences, trailing commas, single quotes, raw newlines inside
 * strings, Python literals, or a truncated closing brace. A harness that rejects
 * these wastes a whole turn; one that silently guesses corrupts the call. We
 * repair only well-understood defects, and every repair is string-aware: edits
 * happen outside string values, or are a pure re-encoding of a raw control
 * character inside one, so the decoded text of a string value is never changed.
 * Anything else (including output cut off inside a string) is reported back to
 * the model as an error it can fix.
 */

export function stripCodeFences(s: string): string {
  const t = s.trim();
  const m = t.match(/^```(?:json|JSON|javascript|js)?\s*\n?([\s\S]*?)\n?```$/);
  return m ? m[1].trim() : t;
}

/**
 * One string-aware pass: drops trailing commas, maps Python literals, escapes
 * raw control characters inside strings, and closes missing brackets, all only
 * outside string contents. Truncation inside a string is not repaired.
 */
function repairOutsideStrings(s: string): { text: string; truncatedInString: boolean } {
  let out = '';
  let inStr = false;
  let esc = false;
  const stack: string[] = [];
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) { out += ch; esc = false; continue; }
      if (ch === '\\') { out += ch; esc = true; continue; }
      if (ch === '"') { inStr = false; out += ch; continue; }
      if (ch === '\n') { out += '\\n'; continue; }
      if (ch === '\r') { out += '\\r'; continue; }
      if (ch === '\t') { out += '\\t'; continue; }
      out += ch;
      continue;
    }
    if (ch === '"') { inStr = true; out += ch; continue; }
    if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if ((ch === '}' || ch === ']') && stack.length) stack.pop();
    if (ch === ',' && /^,\s*[}\]]/.test(s.slice(i, i + 200))) continue; // trailing comma
    if (/[A-Za-z_]/.test(ch) && !/[A-Za-z0-9_]/.test(s[i - 1] ?? '')) {
      const w = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(i))![0];
      out += w === 'True' ? 'true' : w === 'False' ? 'false' : w === 'None' ? 'null' : w;
      i += w.length - 1;
      continue;
    }
    out += ch;
  }
  if (inStr) return { text: out, truncatedInString: true };
  while (stack.length) out += stack.pop();
  return { text: out, truncatedInString: false };
}

/** Convert a document that uses only single-quoted strings; null when it is not clearly one. */
function singleToDouble(s: string): string | null {
  let out = '';
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch !== "'") {
      if (ch === '"') return null;
      out += ch;
      i++;
      continue;
    }
    let j = i + 1;
    let body = '';
    for (; j < s.length; j++) {
      const c = s[j];
      if (c === '\\' && j + 1 < s.length) { body += c + s[j + 1]; j++; continue; }
      if (c === "'" && /^\s*([,}\]:]|$)/.test(s.slice(j + 1, j + 50))) break;
      body += c === '"' ? '\\"' : c === '\n' ? '\\n' : c === '\r' ? '\\r' : c === '\t' ? '\\t' : c;
    }
    if (j >= s.length) return null;
    out += '"' + body.replace(/\\'/g, "'") + '"';
    i = j + 1;
  }
  return out;
}

export interface LenientResult<T = unknown> {
  ok: boolean;
  value?: T;
  error?: string;
  repaired?: boolean;
}

export function parseJsonLenient<T = unknown>(input: string | null | undefined): LenientResult<T> {
  if (input == null) return { ok: true, value: {} as T };
  const raw = String(input).trim();
  if (raw === '') return { ok: true, value: {} as T };
  try {
    return { ok: true, value: JSON.parse(raw) as T };
  } catch {
    /* fall through to repairs */
  }
  const unfenced = stripCodeFences(raw);
  const rep = repairOutsideStrings(unfenced);
  if (rep.truncatedInString) {
    return { ok: false, error: `arguments end inside a string value (cut off); not guessing the missing text. Resend the full call: ${raw.slice(0, 200)}` };
  }
  try {
    return { ok: true, value: JSON.parse(rep.text) as T, repaired: true };
  } catch {
    /* keep going */
  }
  // Last resort: single-quoted JSON (only if there are no double quotes at all).
  if (!unfenced.includes('"') && unfenced.includes("'")) {
    const conv = singleToDouble(unfenced);
    if (conv !== null) {
      try {
        return { ok: true, value: JSON.parse(conv) as T, repaired: true };
      } catch {
        /* ignore */
      }
    }
  }
  // Extract the first {...} object if the model wrapped JSON in prose.
  const first = raw.indexOf('{');
  const last = raw.lastIndexOf('}');
  if (first >= 0 && last > first && (first > 0 || last < raw.length - 1)) {
    const inner = parseJsonLenient<T>(raw.slice(first, last + 1));
    if (inner.ok) return { ...inner, repaired: true };
  }
  return { ok: false, error: `could not parse arguments as JSON: ${raw.slice(0, 200)}` };
}

export function safeStringify(v: unknown, max = 100_000): string {
  let s: string;
  try {
    s = typeof v === 'string' ? v : (JSON.stringify(v) ?? String(v));
  } catch {
    s = String(v);
  }
  return s.length > max ? s.slice(0, max) + '…' : s;
}
