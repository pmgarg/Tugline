/**
 * F026 / F027: what makes `pyright-langserver --stdio` work without a pyrightconfig, and what a pyright
 * configuration in the workspace may not do without user-scope trust.
 *
 * Pyright needs no initializationOptions: it takes the workspace folder from `initialize`, and, when there is no
 * pyrightconfig.json / [tool.pyright], analyses everything under it. What it does want is the `python` and
 * `python.analysis` settings (answered through workspace/configuration, see lsp.ts) and a way to find the packages the
 * project imports. Finding them normally means RUNNING an interpreter (`python -c "import sys; …"`), and the
 * interpreter is wherever `pythonPath` says. That is the one place pyright executes something named by the
 * workspace, so:
 *
 *  - a `pythonPath` in the workspace's pyrightconfig.json or [tool.pyright] needs user-scope trust
 *    (`lsp.allowWorkspaceBinaries`), like a server binary inside the workspace;
 *  - a virtual environment OUTSIDE the workspace ($VIRTUAL_ENV) is used through its interpreter, like a binary on PATH;
 *  - a virtual environment INSIDE the workspace (.venv/, venv/) is used for imports without running it: its
 *    site-packages directories are added as `extraPaths` (data, not code), unless the user trusted workspace code.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseJsonc } from '../util/jsonc.js';
import type { ResolvedServer } from './config.js';

export function isPyrightServer(s: Pick<ResolvedServer, 'argv'>): boolean {
  return s.argv.some((a) => /pyright/i.test(path.basename(a)));
}

const VENV_DIRS = ['.venv', 'venv', 'env'];

const realOr = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

function inside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** `lib/python3.x/site-packages` (or `Lib/site-packages`) directories of a virtual environment. */
function sitePackages(venv: string): string[] {
  const out: string[] = [];
  for (const lib of ['lib', 'lib64', 'Lib']) {
    const base = path.join(venv, lib);
    try {
      for (const e of fs.readdirSync(base, { withFileTypes: true })) {
        if (e.isDirectory() && /^python\d/.test(e.name)) {
          const sp = path.join(base, e.name, 'site-packages');
          if (fs.existsSync(sp)) out.push(sp);
        }
      }
    } catch {
      /* none */
    }
    const flat = path.join(base, 'site-packages');
    if (fs.existsSync(flat)) out.push(flat);
  }
  return [...new Set(out)];
}

export interface VenvInfo {
  dir: string;
  interpreter?: string;
  sitePackages: string[];
  insideWorkspace: boolean;
}

/** The virtual environment to use: $VIRTUAL_ENV, else `.venv`/`venv`/`env` in the workspace (must hold a pyvenv.cfg). */
export function detectVenv(workspace: string, env: NodeJS.ProcessEnv = process.env): VenvInfo | undefined {
  const ws = realOr(workspace);
  const cands = [env.VIRTUAL_ENV, ...VENV_DIRS.map((d) => path.join(workspace, d))].filter((x): x is string => !!x);
  for (const dir of cands) {
    if (!fs.existsSync(path.join(dir, 'pyvenv.cfg'))) continue;
    const bin = ['bin/python', 'bin/python3', 'Scripts/python.exe'].map((b) => path.join(dir, b)).find((f) => fs.existsSync(f));
    return { dir, interpreter: bin, sitePackages: sitePackages(dir), insideWorkspace: inside(realOr(dir), ws) };
  }
  return undefined;
}

/** Does the workspace carry its own pyright configuration? (Then it decides; our defaults only fill the gaps.) */
export function hasPyrightConfig(workspace: string): boolean {
  if (fs.existsSync(path.join(workspace, 'pyrightconfig.json'))) return true;
  return !!pyprojectPyright(workspace);
}

function pyprojectPyright(workspace: string): string | undefined {
  let text: string;
  try {
    text = fs.readFileSync(path.join(workspace, 'pyproject.toml'), 'utf8');
  } catch {
    return undefined;
  }
  // the `[tool.pyright]` table (and its sub-tables) up to the next unrelated table header
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  let on = false;
  for (const l of lines) {
    const h = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/.exec(l);
    if (h) on = h[1] === 'tool.pyright' || h[1].startsWith('tool.pyright.');
    if (on) out.push(l);
  }
  return out.length ? out.join('\n') : undefined;
}

/** The `pythonPath` values the workspace's pyright configuration names (each is an executable pyright would run). */
export function configuredPythonPaths(workspace: string): { file: string; value: string }[] {
  const out: { file: string; value: string }[] = [];
  try {
    const j = parseJsonc(fs.readFileSync(path.join(workspace, 'pyrightconfig.json'), 'utf8')) as Record<string, unknown> | undefined;
    const walk = (o: unknown) => {
      if (Array.isArray(o)) o.forEach(walk);
      else if (o && typeof o === 'object') {
        for (const [k, v] of Object.entries(o)) {
          if (k === 'pythonPath' && typeof v === 'string') out.push({ file: 'pyrightconfig.json', value: v });
          else walk(v);
        }
      }
    };
    walk(j);
    if (j && typeof j === 'object' && 'pythonPath' in j && !out.length) out.push({ file: 'pyrightconfig.json', value: String((j as any).pythonPath) });
  } catch {
    /* none or unreadable: pyright reports it itself */
  }
  const py = pyprojectPyright(workspace);
  if (py) for (const m of py.matchAll(/^\s*pythonPath\s*=\s*(?:"([^"]*)"|'([^']*)')/gm)) out.push({ file: 'pyproject.toml', value: m[1] ?? m[2] ?? '' });
  return out;
}

/**
 * F027: refusal text when the workspace's pyright configuration names an interpreter to run. The agent can write
 * pyrightconfig.json and pyproject.toml, so `pythonPath` there would let it choose what the server executes.
 */
export function pyrightConfigRefusal(workspace: string, s: Pick<ResolvedServer, 'name' | 'argv'>): string | undefined {
  if (!isPyrightServer(s)) return undefined;
  const hit = configuredPythonPaths(workspace)[0];
  if (!hit) return undefined;
  return `language server "${s.name}": ${hit.file} sets pythonPath to "${hit.value}", an executable pyright would run, and the agent can write that file; it was not started. Remove pythonPath (an in-project .venv is used without running it), or allow workspace code in ~/.tugline/config.json ("lsp": {"allowWorkspaceBinaries": true}).`;
}

/** Settings merged under the user's own (`lsp.servers.python.settings` wins key by key). */
function deepMergeSettings(base: Record<string, any>, over: Record<string, any> | undefined): Record<string, any> {
  const out: Record<string, any> = { ...base };
  for (const [k, v] of Object.entries(over ?? {})) out[k] = v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k]) ? deepMergeSettings(out[k], v) : v;
  return out;
}

/**
 * The `python` / `python.analysis` settings that make pyright useful with no pyrightconfig: search the workspace's
 * `src/` layout, resolve imports through the project's virtual environment, open files only (cheap), no auto-import
 * indexing. No network, no interpreter named by the workspace unless the user trusted workspace code.
 */
export function pyrightSettings(workspace: string, user: Record<string, unknown> | undefined, opts: { trustWorkspace: boolean; env?: NodeJS.ProcessEnv } = { trustWorkspace: false }): { settings: Record<string, unknown>; notes: string[] } {
  const notes: string[] = [];
  const python: Record<string, any> = {};
  const analysis: Record<string, any> = { autoSearchPaths: true, useLibraryCodeForTypes: true, diagnosticMode: 'openFilesOnly', autoImportCompletions: false, indexing: false };
  const extra: string[] = [];
  const config = hasPyrightConfig(workspace);
  if (!config && fs.existsSync(path.join(workspace, 'src')) && fs.statSync(path.join(workspace, 'src')).isDirectory()) extra.push(path.join(workspace, 'src'));
  const venv = detectVenv(workspace, opts.env);
  if (venv) {
    if (!venv.insideWorkspace || opts.trustWorkspace) {
      if (venv.interpreter) python.pythonPath = venv.interpreter;
      else extra.push(...venv.sitePackages);
    } else {
      extra.push(...venv.sitePackages);
      notes.push(`virtual environment ${path.relative(workspace, venv.dir)} used for imports without running it`);
    }
  }
  if (extra.length) analysis.extraPaths = extra;
  return { settings: deepMergeSettings({ python: { ...python, analysis } }, user as Record<string, any> | undefined), notes };
}

/** Environment that keeps the pip `pyright` launcher and npm quiet and offline (the OS sandbox enforces the rest). */
export const PYRIGHT_ENV: Record<string, string> = {
  PYRIGHT_PYTHON_IGNORE_WARNINGS: '1',
  npm_config_offline: 'true',
  npm_config_update_notifier: 'false',
  NO_UPDATE_NOTIFIER: '1',
};
