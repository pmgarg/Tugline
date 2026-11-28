/**
 * Paths a webview asks the extension to open (T264): resolved to their real location and accepted only inside a
 * workspace folder. No `vscode` import (unit-tested).
 */
import fs from 'node:fs';
import path from 'node:path';

function real(p: string): string | undefined {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return undefined;
  }
}

/** The real path of `requested` (absolute, or relative to the first root) when it exists and lies inside one of `roots`; otherwise undefined. Symlinks that escape a root are refused. */
export function resolveInsideWorkspace(requested: unknown, roots: string[]): string | undefined {
  if (typeof requested !== 'string' || !requested || requested.includes('\0') || !roots.length) return undefined;
  const target = real(path.isAbsolute(requested) ? requested : path.join(roots[0], requested));
  if (!target) return undefined;
  for (const r of roots) {
    const root = real(r);
    if (!root) continue;
    const rel = path.relative(root, target);
    if (rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel))) return target;
  }
  return undefined;
}
