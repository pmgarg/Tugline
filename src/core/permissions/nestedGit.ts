/**
 * T329 / T334: git control structures inside the workspace other than the root repository's own `.git`.
 *
 * A git dir is recognised by its LAYOUT, not by its name: any directory holding a HEAD file and either objects/ +
 * refs/ or a commondir file (a nested `vendor/lib/.git`, an embedded bare repository `git init --bare sub`, the
 * store a gitfile points at). Its control files (config, config.worktree, commondir, hooks/, info/attributes,
 * worktrees/<n>/{commondir,gitdir,config.worktree}) make the user's own git run programs later, so:
 *   - EXISTING ones are guarded like the root's: read-only in the OS sandbox, refused to file tools, restored when a
 *     command changes them (protectFs.ts records them; policy.ts refuses writes via isGitControlPath);
 *   - NEW ones a command creates (a clone, `git init`, `git init --bare`) are kept and usable, but neutralised
 *     (neutralizeGitDir): their config and config.worktree keep only an ALLOW-LIST of inert keys (no include,
 *     core.worktree, fsmonitor, hooksPath, pagers, editors, helpers, drivers, aliases …: everything not listed is
 *     dropped, so a key git adds tomorrow is dropped too), hooks/ keeps only `*.sample`, info/attributes loses
 *     driver lines, and a commondir is removed unless it points into the root repository's `.git`.
 * A `.git` file (gitfile) or a commondir pointing outside the workspace cannot be checked: it is removed.
 */
import fs from 'node:fs';
import path from 'node:path';

/** Is `rel` (workspace-relative, '/'-separated) the `.git` entry of a nested repository? */
export function isNestedGitEntry(rel: string): boolean {
  return rel !== '.git' && rel.split('/').pop() === '.git';
}

/** The control files of a git dir, relative to it, that the guard records. */
export const GIT_CONTROL_FILES = ['config', 'config.worktree', 'commondir', 'hooks', 'info/attributes', 'worktrees'];

function isFile(p: string): boolean {
  try {
    return fs.lstatSync(p).isFile();
  } catch {
    return false;
  }
}
/**
 * Does this directory look like a git dir? At least as permissive as git's own is_git_directory (which follows
 * symlinks and accepts any accessible objects/ and refs/ entry, and a HEAD that is a file or a symlink): a HEAD entry
 * of any kind plus objects and refs of any kind, or a commondir. T329 round 5 backstop: a HEAD entry next to a
 * `config` counts too, whatever else is there, so a config git might read is never left unneutralised.
 * `names` saves a readdir.
 */
export function isGitDirLayout(abs: string, names?: string[]): boolean {
  const has = (n: string) => {
    if (names && !names.includes(n)) return false;
    try {
      fs.lstatSync(path.join(abs, n));
      return true;
    } catch {
      return false;
    }
  };
  if (!has('HEAD')) return false;
  if (has('commondir') || (has('objects') && has('refs'))) return true;
  // the HEAD-next-to-config backstop: only when HEAD could be valid for git (git's validate_headref accepts a
  // symlink, "ref: refs/…" or an object id), so an ordinary folder with a HEAD file and an INI `config` is left alone
  return has('config') && headLooksValid(path.join(abs, 'HEAD'));
}

function headLooksValid(head: string): boolean {
  try {
    if (fs.lstatSync(head).isSymbolicLink()) return true;
    const text = fs.readFileSync(head, 'utf8').slice(0, 512).trim();
    return /^ref:\s*refs\//.test(text) || /^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(text);
  } catch {
    return true; // unreadable: assume git could read it (fail closed)
  }
}

/** Is this absolute path a control file of some git dir (config, commondir, hooks/…, info/attributes …)? */
export function isGitControlPath(abs: string): boolean {
  const base = path.basename(abs);
  const dir = path.dirname(abs);
  if (['config', 'config.worktree', 'commondir'].includes(base) && isGitDirLayout(dir)) return true;
  if (base === 'attributes' && path.basename(dir) === 'info' && isGitDirLayout(path.dirname(dir))) return true;
  if (['commondir', 'gitdir', 'config.worktree'].includes(base) && path.basename(path.dirname(dir)) === 'worktrees' && isGitDirLayout(path.dirname(path.dirname(dir)))) return true;
  let d = dir;
  for (let i = 0; i < 8 && d !== path.dirname(d); i++, d = path.dirname(d)) if (path.basename(d) === 'hooks' && isGitDirLayout(path.dirname(d))) return true;
  return false;
}

// ------------------------------------------------------------ config allow-list

const BOOL = /^\s*"?(?:true|false|yes|no|on|off|1|0)?"?\s*$/i;
const NUM = /^\s*"?-?\d+[kmg]?"?\s*$/i;
const NAME = /^\s*"?[A-Za-z0-9._\/+-]{0,200}"?\s*$/;

/** The inert keys a neutralised config keeps; everything else is dropped (fail closed). */
function allowedKey(section: string, sub: string | undefined, key: string, value: string, o: { bareOk: boolean }): boolean {
  const s = section.toLowerCase();
  const k = key.toLowerCase();
  const v = value.trim();
  if (/^"?!/.test(v)) return false;
  switch (s) {
    case 'core':
      if (sub !== undefined) return false;
      if (['repositoryformatversion', 'filemode', 'logallrefupdates', 'ignorecase', 'precomposeunicode', 'symlinks'].includes(k)) return BOOL.test(v) || NUM.test(v);
      if (k === 'autocrlf') return /^"?(true|false|input)"?$/i.test(v);
      if (k === 'eol') return /^"?(lf|crlf|native)"?$/i.test(v);
      if (k === 'bare') return o.bareOk && /^"?true"?$/i.test(v);
      return false;
    case 'remote':
      if (sub === undefined) return false;
      if (k === 'url' || k === 'pushurl') return !/^"?(?:-|ext::)/i.test(v);
      return ['fetch', 'tagopt', 'prune'].includes(k) && !/^"?-(?!-tags|-no-tags)/.test(v);
    case 'branch':
      return sub !== undefined && ['remote', 'merge', 'rebase'].includes(k) && NAME.test(v);
    case 'user':
      return sub === undefined && (k === 'name' || k === 'email');
    case 'init':
      return sub === undefined && k === 'defaultbranch' && NAME.test(v);
    case 'pull':
      return sub === undefined && (k === 'rebase' || k === 'ff') && NAME.test(v);
    case 'push':
      return sub === undefined && k === 'default' && NAME.test(v);
    case 'fetch':
      return sub === undefined && k === 'prune' && BOOL.test(v);
    case 'merge':
      return sub === undefined && k === 'ff' && NAME.test(v);
    case 'extensions':
      return sub === undefined && (k === 'objectformat' || k === 'worktreeconfig') && NAME.test(v);
    case 'gc':
      return NAME.test(v);
    case 'pack':
      return NUM.test(v) || BOOL.test(v);
    case 'index':
      return sub === undefined && k === 'version' && NUM.test(v);
    case 'submodule':
      return sub !== undefined && (k === 'url' ? !/^"?(?:-|ext::)/i.test(v) : ['path', 'active'].includes(k) && NAME.test(v));
    case 'color':
      return !/^"?!/.test(v);
    default:
      return false;
  }
}

/**
 * Keep only the allow-listed entries of a git config text. `removed` names what was dropped (section[.sub].key, or
 * an unparsable line). `bareOk`: core.bare = true may stay (a genuinely bare repository; never core.bare = false).
 */
export function sanitizeGitConfig(text: string, o: { bareOk?: boolean } = {}): { text: string; removed: string[] } {
  const lines = text.split('\n');
  const out: string[] = [];
  const removed: string[] = [];
  let section = '';
  let sub: string | undefined;
  let skipSection = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    let rest = line;
    let head = '';
    const h = /^(\s*\[([^\]]*)\])(.*)$/.exec(line);
    if (h) {
      head = h[1]!;
      const inner = h[2]!.trim();
      const q = /^([A-Za-z0-9.-]+)\s+"((?:[^"\\]|\\.)*)"$/.exec(inner);
      skipSection = false;
      if (q) {
        section = q[1]!;
        sub = q[2]!.replace(/\\(.)/g, '$1');
      } else if (/^[A-Za-z0-9-]+(\.[^\s]+)?$/.test(inner)) {
        const dot = inner.indexOf('.');
        section = dot < 0 ? inner : inner.slice(0, dot);
        sub = dot < 0 ? undefined : inner.slice(dot + 1);
      } else {
        removed.push(`unparsable header ${JSON.stringify(inner.slice(0, 60))}`);
        skipSection = true;
        head = '';
      }
      rest = h[3]!;
    }
    const t = rest.trim();
    if (!t || t.startsWith('#') || t.startsWith(';')) {
      if (!skipSection || !head) out.push(skipSection ? '' : line);
      continue;
    }
    let full = rest;
    let j = i;
    while (/(^|[^\\])(\\\\)*\\\s*$/.test(full) && j + 1 < lines.length) full += '\n' + lines[++j];
    const kv = /^\s*([A-Za-z][A-Za-z0-9-]*)\s*(?:=([\s\S]*))?$/.exec(full);
    if (head) out.push(head);
    if (skipSection || !kv) {
      if (!skipSection) removed.push(`unparsable line ${JSON.stringify(t.slice(0, 60))}`);
    } else if (!allowedKey(section, sub, kv[1]!, kv[2] ?? 'true', { bareOk: !!o.bareOk })) {
      // core.bare = false (what every clone writes) is dropped silently: without core.worktree it means nothing
      if (!(section.toLowerCase() === 'core' && sub === undefined && kv[1]!.toLowerCase() === 'bare' && /^\s*"?(false|no|off|0)"?\s*$/i.test(kv[2] ?? '')))
        removed.push(`${section}${sub !== undefined ? `.${sub}` : ''}.${kv[1]}`);
    } else {
      out.push(head ? `\t${full.trim()}` : full);
    }
    i = j;
  }
  // a section left with no entries is dropped too (only comments and blank lines may follow its header)
  const kept: string[] = [];
  for (let i = 0; i < out.length; i++) {
    if (/^\s*\[[^\]]*\]\s*$/.test(out[i]!)) {
      let k = i + 1;
      while (k < out.length && (/^\s*$/.test(out[k]!) || /^\s*[#;]/.test(out[k]!))) k++;
      if (k >= out.length || /^\s*\[/.test(out[k]!)) continue;
    }
    kept.push(out[i]!);
  }
  return { text: kept.join('\n'), removed };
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

// ------------------------------------------------------------ neutralising a git dir

function within(child: string, parent: string): boolean {
  const r = path.relative(parent, child);
  return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
}
function real(p: string): string | undefined {
  try {
    return fs.realpathSync(p);
  } catch {
    return undefined;
  }
}

/** The git dir a gitfile (`gitdir: <path>`) or a commondir file names, resolved; undefined when unreadable. */
export function pointerTarget(file: string): string | undefined {
  try {
    const text = fs.readFileSync(file, 'utf8');
    const v = path.basename(file) === 'commondir' ? text.trim() : /^gitdir:\s*(.+?)\s*$/m.exec(text)?.[1];
    return v ? path.resolve(path.dirname(file), v) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Neutralise one NEW git dir (absolute) in the workspace `ws`. Appends what was removed (workspace-relative) to `out`.
 * `bareOk`: a git dir that is not named `.git` may keep core.bare = true.
 */
export function neutralizeGitDir(ws: string, dir: string, out: string[]): void {
  const rel = (p: string) => path.relative(ws, p).split(path.sep).join('/');
  const bareOk = path.basename(dir) !== '.git';
  const rootGit = real(path.join(ws, '.git')) ?? path.join(ws, '.git');
  const configs = ['config', 'config.worktree'];
  for (const wt of (() => {
    try {
      return fs.readdirSync(path.join(dir, 'worktrees'));
    } catch {
      return [];
    }
  })())
    configs.push(`worktrees/${wt}/config.worktree`);
  for (const f of configs) {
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
    const r = sanitizeGitConfig(fs.readFileSync(p, 'utf8'), { bareOk: bareOk && f === 'config' });
    if (r.removed.length) {
      fs.writeFileSync(p, r.text);
      out.push(`${rel(p)}: ${r.removed.join(', ')}`);
    }
  }
  // commondir (its own and its worktrees'): only into the root repository's .git
  const commondirs = [path.join(dir, 'commondir'), ...configs.filter((c) => c.startsWith('worktrees/')).map((c) => path.join(dir, path.dirname(c), 'commondir'))];
  for (const cd of commondirs) {
    if (!fs.existsSync(cd) && !isLink(cd)) continue;
    const t = isLink(cd) ? undefined : pointerTarget(cd);
    const tr = t && real(t);
    if (!tr || !within(tr, rootGit)) {
      fs.rmSync(cd, { recursive: true, force: true });
      out.push(`${rel(cd)} (commondir ${tr ? 'pointing outside the root repository' : 'unreadable'}: removed)`);
    }
  }
  const hooks = path.join(dir, 'hooks');
  try {
    if (isLink(hooks) || !fs.lstatSync(hooks).isDirectory()) {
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

function isLink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * A NEW `.git` entry that is a file or a symlink (`gitRel`, workspace-relative): a symlink is removed, a gitfile is
 * removed unless it points at a git dir inside the workspace (which the guard records and neutralises or protects as
 * a git dir of its own). Returns what was removed.
 */
export function checkNewGitPointer(ws: string, gitRel: string): string[] {
  const abs = path.join(ws, gitRel);
  if (isLink(abs)) {
    fs.rmSync(abs, { force: true });
    return [`${gitRel} (a symlink: removed)`];
  }
  if (!isFile(abs)) return [];
  const t = pointerTarget(abs);
  const tr = t && real(t);
  const wsReal = real(ws) ?? ws;
  if (!tr || !within(tr, wsReal) || !isGitDirLayout(tr)) {
    fs.rmSync(abs, { force: true });
    return [`${gitRel} (a gitfile pointing ${!tr ? 'nowhere' : !within(tr, wsReal) ? 'outside the workspace' : 'at something that is not a git dir'}: removed)`];
  }
  return [];
}
