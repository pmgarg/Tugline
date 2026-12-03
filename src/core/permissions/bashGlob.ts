/**
 * Final review (T472): bash pathname expansion of one path segment, as bash matches it (not picomatch's dialect):
 * `*`, `?`, bracket expressions with `!` or `^` negation, ranges, POSIX classes (`[[:alpha:]]`) and a leading `]`,
 * backslash escapes, a leading `.` only matched by a literal `.` (unless dotglob), and case-insensitive matching under
 * `shopt -s nocaseglob`. extglob patterns (`@(a|b)`, `!(x)` …) are not modelled here: the lexer cannot even split
 * such a line the way bash does once extglob is on, so the normalizer makes the whole line unknown (normalize.ts).
 */

export interface GlobOptions {
  nocase?: boolean;
  dotglob?: boolean;
}

const CLASSES: Record<string, string> = {
  alpha: 'A-Za-z',
  digit: '0-9',
  alnum: 'A-Za-z0-9',
  upper: 'A-Z',
  lower: 'a-z',
  space: ' \\t\\n\\r\\f\\v',
  blank: ' \\t',
  punct: '!-\\/:-@\\[-`{-~',
  xdigit: '0-9A-Fa-f',
  word: 'A-Za-z0-9_',
  cntrl: '\\x00-\\x1f\\x7f',
  print: '\\x20-\\x7e',
  graph: '\\x21-\\x7e',
};

const reEsc = (c: string) => c.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');

/** Does `seg` hold an unescaped glob character bash expands (`*`, `?`, or a `[` that has a closing `]`)? */
export function hasGlob(seg: string): boolean {
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i]!;
    if (c === '\\') i++;
    else if (c === '*' || c === '?') return true;
    else if (c === '[' && bracketEnd(seg, i) > 0) return true;
  }
  return false;
}

/** The index of the `]` closing the bracket expression at `i`, or -1 (then the `[` is a literal). */
function bracketEnd(s: string, i: number): number {
  let j = i + 1;
  if (s[j] === '!' || s[j] === '^') j++;
  if (s[j] === ']') j++;
  for (; j < s.length; j++) {
    if (s[j] === '[' && s[j + 1] === ':') {
      const e = s.indexOf(':]', j + 2);
      if (e > 0) {
        j = e + 1;
        continue;
      }
    }
    if (s[j] === '\\') {
      j++;
      continue;
    }
    if (s[j] === ']') return j;
  }
  return -1;
}

/** A matcher for one segment (a file name), or null when the pattern uses a form this module does not model. */
export function segmentMatcher(seg: string, o: GlobOptions = {}): ((name: string) => boolean) | null {
  let re = '';
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i]!;
    if (c === '\\') {
      if (i + 1 < seg.length) re += reEsc(seg[++i]!);
      continue;
    }
    if (c === '*') {
      re += '[^/]*';
      continue;
    }
    if (c === '?') {
      re += '[^/]';
      continue;
    }
    if (c === '[') {
      const e = bracketEnd(seg, i);
      if (e < 0) {
        re += '\\[';
        continue;
      }
      let j = i + 1;
      let neg = false;
      if (seg[j] === '!' || seg[j] === '^') {
        neg = true;
        j++;
      }
      let body = '';
      let first = true;
      for (; j < e; j++, first = false) {
        const d = seg[j]!;
        if (d === '[' && seg[j + 1] === ':') {
          const end = seg.indexOf(':]', j + 2);
          const name = seg.slice(j + 2, end);
          const cls = CLASSES[name];
          if (cls === undefined) return null;
          body += cls;
          j = end + 1;
          continue;
        }
        if (d === '[' && (seg[j + 1] === '=' || seg[j + 1] === '.')) return null; // equivalence classes, collating symbols
        if (d === '\\' && j + 1 < e) {
          body += reEsc(seg[++j]!);
          continue;
        }
        if (d === '-' && !first && j + 1 < e && seg[j + 1] !== ']') {
          body += '-';
          continue;
        }
        body += reEsc(d);
      }
      re += neg ? `[^/${body}]` : `[${body}]`;
      i = e;
      continue;
    }
    re += reEsc(c);
  }
  let rx: RegExp;
  try {
    rx = new RegExp(`^${re}$`, o.nocase ? 'iu' : 'u');
  } catch {
    return null;
  }
  // a leading `.` of a name is only matched by a literal `.` at the start of the pattern (bash; dotglob lifts it)
  const literalDot = seg.startsWith('.') || seg.startsWith('\\.');
  return (name: string) => (o.dotglob || !name.startsWith('.') || literalDot) && name !== '.' && name !== '..' && rx.test(name);
}
