/**
 * T329: nested git repositories (below the workspace root) that an agent command creates are KEPT (cloning a
 * library into the workspace to read or patch it is ordinary work) but neutralised: everything in them that makes the
 * user's own git run a program later is removed.
 *   - config (and config.worktree): core.fsmonitor, core.hooksPath, core.sshCommand, core.pager, core.editor,
 *     core.askPass, core.gitProxy, credential[.<url>].helper, filter.<x>.{clean,smudge,process}, diff.external,
 *     diff.<x>.{textconv,command}, merge.<x>.driver, {merge,diff}tool.<x>.cmd, remote.<x>.{uploadpack,receivepack},
 *     uploadpack.packObjectsHook, include.path, includeIf.<cond>.path, sequence.editor, gpg[.<fmt>].program,
 *     pager.<cmd>, web.browser, browser.<x>.{cmd,path}, interactive.diffFilter, sendemail.{smtpServer,toCmd,ccCmd},
 *     protocol[.ext].allow, url.<ext::…>.insteadOf, and any value starting with "!" (alias.<x>, submodule.<x>.update);
 *     lines that cannot be parsed are dropped too (fail closed);
 *   - hooks/: every entry that is not a `*.sample`;
 *   - info/attributes: lines that name a filter, diff or merge driver.
 * A `.git` FILE (gitfile) is followed to its git dir: one inside the workspace is neutralised the same way (and its
 * commondir); one outside the workspace cannot be checked, so the gitfile is removed. A `.git` symlink is removed.
 * Existing nested repositories are not touched here: their config and hooks stay protected (restored when changed).
 */
import fs from 'node:fs';
import path from 'node:path';

/** Is `rel` (workspace-relative, '/'-separated) the `.git` entry of a nested repository? */
export function isNestedGitEntry(rel: string): boolean {
  return rel !== '.git' && rel.split('/').pop() === '.git';
}

const CORE = new Set(['fsmonitor', 'hookspath', 'sshcommand', 'pager', 'editor', 'askpass', 'gitproxy']);

/** Does this config key make git run a program (or read config from elsewhere)? */
export function dangerousGitKey(section: string, sub: string | undefined, key: string, value: string): boolean {
  const s = section.toLowerCase();
  const k = key.toLowerCase();
  if (/^\s*"?!/.test(value)) return true; // a shell escape: alias.<x>, submodule.<x>.update, and anywhere else
  switch (s) {
    case 'core':
      return CORE.has(k);
    case 'credential':
      return k === 'helper';
    case 'filter':
      return sub !== undefined && ['clean', 'smudge', 'process'].includes(k);
    case 'diff':
      return sub === undefined ? k === 'external' : ['textconv', 'command'].includes(k);
    case 'merge':
      return sub !== undefined && k === 'driver';
    case 'mergetool':
    case 'difftool':
      return k === 'cmd' || k === 'path';
    case 'remote':
      return k === 'uploadpack' || k === 'receivepack';
    case 'uploadpack':
      return k === 'packobjectshook';
    case 'include':
    case 'includeif':
      return k === 'path';
    case 'sequence':
      return k === 'editor';
    case 'gpg':
      return k === 'program';
    case 'pager':
      return true;
    case 'web':
      return k === 'browser';
    case 'browser':
    case 'man':
      return k === 'cmd' || k === 'path';
    case 'interactive':
      return k === 'difffilter';
    case 'sendemail':
      return ['smtpserver', 'tocmd', 'cccmd'].includes(k);
    case 'protocol':
      return k === 'allow';
    case 'url':
      return (k === 'insteadof' || k === 'pushinsteadof') && /^ext::/i.test(sub ?? '');
    default:
      return false;
  }
}

/** Remove the dangerous entries of a git config text. `removed` names them as section[.sub].key. */
export function sanitizeGitConfig(text: string): { text: string; removed: string[] } {
  const lines = text.split('\n');
  const out: string[] = [];
  const removed: string[] = [];
  let section = '';
  let sub: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    let rest = line;
    let head = '';
    const h = /^(\s*\[([^\]]*)\])(.*)$/.exec(line);
    if (h) {
      head = h[1]!;
      const inner = h[2]!.trim();
      const q = /^([A-Za-z0-9.-]+)\s+"((?:[^"\\]|\\.)*)"$/.exec(inner);
      if (q) {
        section = q[1]!;
        sub = q[2]!.replace(/\\(.)/g, '$1');
      } else if (/^[A-Za-z0-9-]+(\.[^\s]+)?$/.test(inner)) {
        const dot = inner.indexOf('.');
        section = dot < 0 ? inner : inner.slice(0, dot);
        sub = dot < 0 ? undefined : inner.slice(dot + 1);
      } else {
        // a header git would not read as written: drop it and everything until the next header (fail closed)
        removed.push(`unparsable header ${JSON.stringify(inner.slice(0, 60))}`);
        section = '\u0000';
        sub = undefined;
        continue;
      }
      rest = h[3]!;
    }
    const t = rest.trim();
    if (!t || t.startsWith('#') || t.startsWith(';')) {
      out.push(line);
      continue;
    }
    // the value may continue on the next lines (a trailing backslash)
    let full = rest;
    let j = i;
    while (/(^|[^\\])(\\\\)*\\\s*$/.test(full) && j + 1 < lines.length) full += '\n' + lines[++j];
    const kv = /^\s*([A-Za-z][A-Za-z0-9-]*)\s*(?:=([\s\S]*))?$/.exec(full);
    if (section === '\u0000' || !kv) {
      if (section !== '\u0000') removed.push(`unparsable line ${JSON.stringify(t.slice(0, 60))}`);
      if (head) out.push(head);
      i = j;
      continue;
    }
    if (dangerousGitKey(section, sub, kv[1]!, kv[2] ?? '')) {
      removed.push(`${section}${sub !== undefined ? `.${sub}` : ''}.${kv[1]}`);
      if (head) out.push(head);
      i = j;
      continue;
    }
    for (let k = i; k <= j; k++) out.push(lines[k]!);
    i = j;
  }
  return { text: out.join('\n'), removed };
}

/** Drop the attribute lines that name a filter, diff or merge driver (those drivers run programs). */
export function sanitizeAttributes(text: string): { text: string; removed: string[] } {
  const removed: string[] = [];
  const out = text.split('\n').filter((l) => {
    if (/^\s*#/.test(l) || !/(^|\s)(filter|diff|merge)=\S/.test(l)) return true;
    removed.push(l.trim().slice(0, 80));
    return false;
  });
  return { text: out.join('\n'), removed };
}

function within(child: string, parent: string): boolean {
  const r = path.relative(parent, child);
  return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
}

/** Neutralise one git dir (absolute). Returns what was removed, as workspace-relative descriptions. */
function neutralizeGitDir(ws: string, dir: string, out: string[]): void {
  const rel = (p: string) => path.relative(ws, p).split(path.sep).join('/');
  for (const f of ['config', 'config.worktree']) {
    const p = path.join(dir, f);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(p);
    } catch {
      continue;
    }
    if (!st.isFile()) {
      fs.rmSync(p, { recursive: true, force: true });
      out.push(`${rel(p)} (not a regular file: removed)`);
      continue;
    }
    const r = sanitizeGitConfig(fs.readFileSync(p, 'utf8'));
    if (r.removed.length) {
      fs.writeFileSync(p, r.text);
      out.push(`${rel(p)}: ${r.removed.join(', ')}`);
    }
  }
  const hooks = path.join(dir, 'hooks');
  try {
    if (fs.lstatSync(hooks).isSymbolicLink() || !fs.lstatSync(hooks).isDirectory()) {
      fs.rmSync(hooks, { recursive: true, force: true });
      out.push(`${rel(hooks)} (not a directory: removed)`);
    } else
      for (const n of fs.readdirSync(hooks)) {
        const p = path.join(hooks, n);
        if (n.endsWith('.sample') && fs.lstatSync(p).isFile()) continue;
        fs.rmSync(p, { recursive: true, force: true });
        out.push(`${rel(p)} (hook removed)`);
      }
  } catch {
    /* no hooks directory */
  }
  const attrs = path.join(dir, 'info', 'attributes');
  try {
    if (fs.lstatSync(attrs).isFile()) {
      const r = sanitizeAttributes(fs.readFileSync(attrs, 'utf8'));
      if (r.removed.length) {
        fs.writeFileSync(attrs, r.text);
        out.push(`${rel(attrs)}: ${r.removed.length} driver line(s) removed`);
      }
    } else {
      fs.rmSync(attrs, { recursive: true, force: true });
      out.push(`${rel(attrs)} (not a regular file: removed)`);
    }
  } catch {
    /* none */
  }
}

/**
 * Neutralise the nested repository whose `.git` entry is `gitRel` (workspace-relative), created by a command.
 * Returns what was removed (empty: nothing in it could run code).
 */
export function neutralizeNestedRepo(ws: string, gitRel: string): string[] {
  const out: string[] = [];
  const abs = path.join(ws, gitRel);
  const rootGit = path.join(ws, '.git');
  let st: fs.Stats;
  try {
    st = fs.lstatSync(abs);
  } catch {
    return out;
  }
  if (st.isSymbolicLink()) {
    fs.rmSync(abs, { force: true });
    out.push(`${gitRel} (a symlink: removed)`);
    return out;
  }
  if (st.isDirectory()) {
    neutralizeGitDir(ws, abs, out);
    return out;
  }
  // a gitfile: "gitdir: <path>"
  let target: string | undefined;
  try {
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(abs, 'utf8'));
    if (m) target = path.resolve(path.dirname(abs), m[1]!);
  } catch {
    /* unreadable */
  }
  const real = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return undefined;
    }
  };
  const t = target && real(target);
  const wsReal = real(ws) ?? ws;
  const rootReal = real(rootGit) ?? rootGit;
  if (!t || !within(t, wsReal)) {
    fs.rmSync(abs, { force: true });
    out.push(`${gitRel} (a gitfile pointing ${t ? 'outside the workspace' : 'nowhere'}: removed)`);
    return out;
  }
  // inside the root repository's own git dir (a linked worktree or a submodule): the root's protection covers it
  if (within(t, rootReal)) return out;
  neutralizeGitDir(ws, t, out);
  try {
    const cd = fs.readFileSync(path.join(t, 'commondir'), 'utf8').trim();
    const c = real(path.resolve(t, cd));
    if (c && within(c, wsReal) && !within(c, rootReal)) neutralizeGitDir(ws, c, out);
    else if (c && !within(c, wsReal)) {
      fs.rmSync(abs, { force: true });
      out.push(`${gitRel} (its commondir is outside the workspace: gitfile removed)`);
    }
  } catch {
    /* no commondir */
  }
  return out;
}
