/**
 * T327: what a sed command line does besides printing: GNU sed's `e` command and the `e` flag of `s///` run a shell
 * command, and `w FILE` / `W FILE` / the `w FILE` flag of `s///` write a file. A small parser of sed scripts
 * (addresses, `{ }`, `s`, `y`, text commands, labels), failing closed: a script it cannot read, an unknown command or
 * a script read from a file (`-f`) counts as running code.
 */

export interface SedEffects {
  /** Why the line can run a program, or null. */
  exec: string | null;
  /** Files written by `w`/`W` (as written in the script). */
  writes: string[];
  /** Final review: the shell commands of `e COMMAND` (as written), checked as command lines too. */
  commands?: string[];
}

const SIMPLE = new Set(['=', 'd', 'D', 'g', 'G', 'h', 'H', 'n', 'N', 'p', 'P', 'x', 'z', 'F']);

/** Read up to an unescaped `delim` starting at `i`; returns the index of the delimiter, or -1. */
function until(s: string, i: number, delim: string): number {
  for (let j = i; j < s.length; j++) {
    if (s[j] === '\\') j++;
    else if (s[j] === delim) return j;
  }
  return -1;
}

const restOfLine = (s: string, i: number): [string, number] => {
  const nl = s.indexOf('\n', i);
  const end = nl < 0 ? s.length : nl;
  return [s.slice(i, end).trim(), end];
};

/** Effects of one sed script. */
export function sedScriptEffects(script: string): SedEffects {
  const writes: string[] = [];
  const s = script;
  let i = 0;
  const fail = (why: string): SedEffects => ({ exec: why, writes });
  const addr = (): boolean => {
    const c = s[i];
    if (c === undefined) return true;
    if (/\d/.test(c)) {
      while (/[\d~]/.test(s[i] ?? '')) i++;
    } else if (c === '$') i++;
    else if (c === '/' || c === '\\') {
      const d = c === '\\' ? s[i + 1] : '/';
      if (d === undefined) return false;
      const e = until(s, i + (c === '\\' ? 2 : 1), d);
      if (e < 0) return false;
      i = e + 1;
      while (/[IM]/.test(s[i] ?? '')) i++;
    }
    return true;
  };
  for (let guard = 0; guard < 10_000 && i < s.length; guard++) {
    while (i < s.length && /[\s;}]/.test(s[i]!)) i++;
    if (i >= s.length) break;
    if (!addr()) return fail('a sed address it cannot read');
    while (s[i] === ' ' || s[i] === '\t') i++;
    if (s[i] === ',') {
      i++;
      while (s[i] === ' ') i++;
      if (s[i] === '+' || s[i] === '~') i++;
      if (!addr()) return fail('a sed address it cannot read');
    }
    while (s[i] === ' ' || s[i] === '!' || s[i] === '\t') i++;
    const c = s[i++];
    if (c === undefined) break;
    if (c === '{' || c === '}' || c === ';') continue;
    if (c === '#') {
      i = restOfLine(s, i)[1];
      continue;
    }
    if (SIMPLE.has(c)) continue;
    if (c === 'e') {
      // (final review: `e COMMAND` runs COMMAND, which is checked as a command line; a bare `e` runs the pattern space)
      const [cmd] = restOfLine(s, i);
      return { exec: 'the sed `e` command runs a shell command', writes, ...(cmd ? { commands: [cmd] } : {}) };
    }
    if (c === 'w' || c === 'W') {
      const [f, end] = restOfLine(s, i);
      writes.push(f);
      i = end;
      continue;
    }
    if (c === 'r' || c === 'R' || c === 'a' || c === 'i' || c === 'c') {
      // text or a file name to the end of the line, continued over backslash-newlines
      let end = restOfLine(s, i)[1];
      while (end < s.length && s[end - 1] === '\\') end = restOfLine(s, end + 1)[1];
      i = end;
      continue;
    }
    if (c === ':' || c === 'b' || c === 't' || c === 'T') {
      while (i < s.length && s[i] !== ';' && s[i] !== '\n' && !(c !== ':' && s[i] === '}')) i++;
      continue;
    }
    if (c === 'q' || c === 'Q' || c === 'l' || c === 'L') {
      while (/[\s\d]/.test(s[i] ?? '') && s[i] !== '\n') i++;
      continue;
    }
    if (c === 'v') {
      while (i < s.length && s[i] !== ';' && s[i] !== '\n') i++;
      continue;
    }
    if (c === 's' || c === 'y') {
      const d = s[i];
      if (d === undefined || d === '\n' || d === '\\') return fail('a sed s/y command it cannot read');
      const a = until(s, i + 1, d);
      const b = a < 0 ? -1 : until(s, a + 1, d);
      if (b < 0) return fail('a sed s/y command it cannot read');
      i = b + 1;
      if (c === 'y') continue;
      while (i < s.length && /[gpiImMe0-9w]/.test(s[i]!)) {
        const f = s[i++]!;
        if (f === 'e') return fail('the sed `e` flag of s/// runs the result as a shell command');
        if (f === 'w') {
          const [file, end] = restOfLine(s, i);
          writes.push(file);
          i = end;
          break;
        }
      }
      continue;
    }
    return fail(`a sed command it does not know (${JSON.stringify(c)})`);
  }
  return { exec: null, writes };
}

/** Effects of a sed command line (argv after the program, canonical spelling from normalize.ts). */
export function sedEffects(args: string[]): SedEffects {
  // GNU `--sandbox` refuses e, r and w
  if (args.includes('--sandbox')) return { exec: null, writes: [] };
  const scripts: string[] = [];
  let explicit = false;
  let positional: string | undefined;
  for (let k = 0; k < args.length; k++) {
    const a = args[k]!;
    if (a === '--') {
      positional ??= args[k + 1];
      break;
    }
    if (a === '-e' || a === '--expression') {
      explicit = true;
      scripts.push(args[++k] ?? '');
    } else if (a.startsWith('--expression=')) {
      explicit = true;
      scripts.push(a.slice('--expression='.length));
    } else if (a === '-f' || a === '--file' || a.startsWith('--file=')) return { exec: 'the sed script is read from a file', writes: [] };
    else if (a === '-l' || a === '--line-length') k++;
    else if (a.startsWith('-')) continue;
    else positional ??= a;
  }
  if (!explicit && positional !== undefined) scripts.push(positional);
  const writes: string[] = [];
  for (const sc of scripts) {
    const e = sedScriptEffects(sc);
    writes.push(...e.writes);
    if (e.exec) return { exec: e.exec, writes, ...(e.commands ? { commands: e.commands } : {}) };
  }
  return { exec: null, writes };
}
