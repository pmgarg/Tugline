/**
 * v1.8 "contain, then release" (confirming review T560/T569/T351): what the STRICT sandbox (strictSandboxFor) adds on
 * top of the normal bwrap sandbox, for a project command that runs on a remembered approval.
 *
 * Read scope ("credential files unreadable", made concrete): outside the workspace only the system directories and
 * the toolchains and package caches a build needs are visible. Everything else that can hold another project or a
 * user secret is covered by an empty private tmpfs: the home directory (and /home, /root), /var/tmp and the other
 * non-system parts of /var (/var/www …), /mnt, /media, /srv and every unknown top-level directory (/data, /work …),
 * and $TMPDIR. Inside those, these are bound back read-only:
 *   - the usual toolchain and cache directories of the home directory (STRICT_HOME_TOOLCHAIN);
 *   - the toolchain roots the environment names (NVM_DIR, CARGO_HOME, GOPATH, VIRTUAL_ENV, JAVA_HOME …);
 *   - every PATH directory, with its install prefix when it is a `bin` directory (~/sdk/go/bin → ~/sdk/go);
 *   - Node's own install prefix (the network bridge runs on it).
 * A bind is never the home directory, a hidden root or an ancestor of one. The credential stores (sandbox.denyRead
 * and its defaults) and STRICT_DENY_READ (credential files that live inside toolchain directories) are hidden again
 * after these binds, and the workspace is bound after them as always. The private tmpfs is writable (a tool may
 * create ~/.npm there), and is discarded when the command ends.
 *
 * Credentials in the environment: a remembered run must not be able to publish, so registry credentials are removed
 * from its environment whatever their name (scrubStrictEnv), on top of the shell's own scrub.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { realPathOf, within } from './settings.js';
import { SECRET_ENV_NAME, keepNpmConfig } from '../tools/shell.js';
import { secretLiteralKind } from '../util/text.js';

/** Top-level directories that hold the system and installed software (kept readable). */
const SYSTEM_TOP = new Set(['bin', 'sbin', 'lib', 'lib32', 'lib64', 'libx32', 'usr', 'etc', 'opt', 'nix', 'gnu', 'snap', 'app', 'boot', 'sys', 'dev', 'proc', 'run', 'tmp']);
/** /var children that hold system state (package databases, caches); the rest of /var is hidden. */
const VAR_KEEP = new Set(['lib', 'cache', 'db', 'opt', 'empty', 'local', 'lock', 'run', 'snap']);

/** Toolchain and package-cache directories under the home directory (relative). */
export const STRICT_HOME_TOOLCHAIN = [
  // JavaScript
  '.nvm', '.fnm', '.volta', '.npm', '.node-gyp', '.yarn', '.pnpm-store', '.bun', '.deno', '.local/share/pnpm', '.local/share/fnm', '.cache/node', '.cache/node-gyp', '.cache/yarn', '.cache/pnpm', '.cache/deno', '.cache/typescript', '.cache/ms-playwright', '.cache/Cypress', '.cache/puppeteer', '.cache/electron', '.cache/electron-builder', '.cache/prisma', '.cache/esbuild',
  // version managers
  '.asdf', '.local/share/mise', '.local/share/rtx', '.sdkman', '.pyenv', '.rbenv', '.rvm', '.jenv', '.goenv', '.linuxbrew',
  // Python
  '.local/bin', '.local/lib', '.local/share/uv', '.local/share/virtualenvs', '.local/share/pipx', '.local/pipx', '.cache/pip', '.cache/pypoetry', '.cache/uv', '.cache/pdm', '.cache/hatch', '.cache/pre-commit', '.cache/black', '.cache/ruff', '.cache/mypy', '.virtualenvs', '.conda', 'miniconda3', 'anaconda3', 'miniforge3', 'mambaforge', '.pixi',
  // Rust, Go, C/C++
  '.cargo', '.rustup', 'go', '.cache/go-build', '.cache/golangci-lint', '.ccache', '.cache/ccache', '.cache/sccache', '.cache/bazel', '.cache/bazelisk', '.conan', '.conan2', '.vcpkg',
  // JVM, .NET, others
  '.m2', '.gradle', '.ivy2', '.sbt', '.cache/coursier', '.coursier', '.dotnet', '.nuget/packages', '.mix', '.hex', '.opam', '.ghcup', '.stack', '.cabal', '.elan', '.julia', '.swiftpm', '.gem', '.local/share/gem', '.platformio', '.cache/fontconfig', '.cache/matplotlib',
];

/** Credential files inside the toolchain directories above (hidden again; ~/.cargo/credentials* and ~/.gem/credentials are default denyRead). */
export const STRICT_DENY_READ = ['~/.gradle/gradle.properties', '~/.m2/settings.xml', '~/.m2/settings-security.xml', '~/.ivy2/.credentials', '~/.sbt/credentials', '~/.sbt/.credentials', '~/.nuget/NuGet', '~/.local/share/pnpm/rc', '~/.conda/.condarc', '~/.pyenv/.pypirc'];

/** Environment variables naming a toolchain root (one path, or a PATH-style list). */
const TOOLCHAIN_ENV = ['NVM_DIR', 'NVM_BIN', 'VOLTA_HOME', 'FNM_DIR', 'FNM_MULTISHELL_PATH', 'PNPM_HOME', 'BUN_INSTALL', 'DENO_DIR', 'DENO_INSTALL', 'CARGO_HOME', 'RUSTUP_HOME', 'GOPATH', 'GOROOT', 'GOMODCACHE', 'GOCACHE', 'PYENV_ROOT', 'VIRTUAL_ENV', 'CONDA_PREFIX', 'JAVA_HOME', 'SDKMAN_DIR', 'GRADLE_USER_HOME', 'MAVEN_HOME', 'M2_HOME', 'ANDROID_HOME', 'ANDROID_SDK_ROOT', 'FLUTTER_ROOT', 'ASDF_DIR', 'ASDF_DATA_DIR', 'MISE_DATA_DIR', 'RBENV_ROOT', 'GEM_HOME', 'GEM_PATH', 'NODE_PATH', 'PIPX_HOME', 'POETRY_HOME', 'PLAYWRIGHT_BROWSERS_PATH', 'HOMEBREW_PREFIX', 'DOTNET_ROOT'];

function lst(p: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(p);
  } catch {
    return undefined;
  }
}

export interface StrictScopeInput {
  /** the command's environment (PATH and the toolchain variables) */
  env: NodeJS.ProcessEnv;
  home?: string;
  tmpdir?: string;
  /** tests: the root to enumerate (default "/") */
  root?: string;
  /** extra paths that must stay visible (the bridge's node, the guard's bwrap) */
  keep?: string[];
}

/** The directories the strict sandbox covers with an empty private tmpfs (real paths, outermost only). */
export function strictHiddenRoots(o: StrictScopeInput): string[] {
  const root = o.root ?? '/';
  const out: string[] = [];
  let top: string[] = [];
  try {
    top = fs.readdirSync(root);
  } catch {
    /* none */
  }
  for (const name of top) {
    const p = path.join(root, name);
    const st = lst(p);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) continue; // a link points into a directory handled here
    if (name === 'var') {
      let kids: string[] = [];
      try {
        kids = fs.readdirSync(p);
      } catch {
        /* none */
      }
      for (const k of kids) {
        const kp = path.join(p, k);
        const ks = lst(kp);
        if (ks && !ks.isSymbolicLink() && ks.isDirectory() && !VAR_KEEP.has(k)) out.push(kp);
      }
      continue;
    }
    if (!SYSTEM_TOP.has(name)) out.push(p);
  }
  for (const extra of [o.home ?? os.homedir(), o.tmpdir ?? os.tmpdir()]) {
    if (!extra) continue;
    const r = realPathOf(extra);
    if (within(r, realPathOf(path.join(root, 'tmp')))) continue; // /tmp is a private tmpfs already
    if (r !== path.parse(r).root && !out.some((h) => within(r, h)) && fs.existsSync(r)) out.push(r);
  }
  // never a root that holds the system itself (a $TMPDIR or home of "/usr" or "/"); what the command needs inside a
  // hidden root (the node binary, toolchains) is bound back by strictToolchainBinds
  const system = ['/usr', '/etc', '/bin', '/lib'].map(realPathOf);
  return out.filter((h) => !system.some((s) => within(s, h)));
}

/** Toolchain directories inside the hidden roots to bind back read-only (real paths, outermost first, no duplicates). */
export function strictToolchainBinds(o: StrictScopeInput, hidden: string[]): string[] {
  const home = realPathOf(o.home ?? os.homedir());
  const cands: string[] = [];
  for (const rel of STRICT_HOME_TOOLCHAIN) cands.push(path.join(home, rel));
  for (const k of TOOLCHAIN_ENV) for (const v of (o.env[k] ?? '').split(path.delimiter)) if (v && path.isAbsolute(v)) cands.push(v);
  for (const d of (o.env.PATH ?? '').split(path.delimiter)) {
    if (!d || !path.isAbsolute(d)) continue;
    cands.push(d);
    for (const x of [d, realPathOf(d)]) if (/^s?bin$/.test(path.basename(x))) cands.push(path.dirname(x)); // the install prefix
  }
  for (const k of o.keep ?? []) cands.push(k);
  cands.push('/home/linuxbrew/.linuxbrew');
  const localDir = path.join(home, '.local');
  const ok = new Set<string>();
  for (const c of cands) {
    if (!fs.existsSync(c)) continue;
    const r = realPathOf(c);
    if (!hidden.some((h) => within(r, h))) continue; // visible anyway
    // never re-expose a whole hidden root, the home directory, ~/.local (keyrings, app data) or an ancestor of one
    if (hidden.some((h) => within(h, r)) || within(home, r) || r === localDir) continue;
    ok.add(r);
  }
  const sorted = [...ok].sort((a, b) => a.split(path.sep).length - b.split(path.sep).length || a.localeCompare(b));
  return sorted.filter((p, i) => !sorted.slice(0, i).some((q) => q !== p && within(p, q)));
}

/**
 * The bwrap arguments for the strict read scope: `args` go after the socket directories are hidden and before the
 * workspace binds; `remount` goes after every bind (the hidden roots become read-only then, so bwrap could still
 * create the mount points of the workspace and the protected paths inside them). $TMPDIR stays a writable private
 * tmpfs (temp files must work): it is never remounted, and is mounted again when it lies inside a hidden root.
 */
export function strictScopePlan(o: StrictScopeInput): { args: string[]; remount: string[] } {
  const hidden = strictHiddenRoots(o);
  const tmp = realPathOf(o.tmpdir ?? os.tmpdir());
  const args: string[] = [];
  for (const h of hidden) args.push('--tmpfs', h);
  for (const b of strictToolchainBinds(o, hidden)) args.push('--ro-bind', b, b);
  if (hidden.some((h) => h !== tmp && within(tmp, h))) args.push('--tmpfs', tmp);
  return { args, remount: hidden.filter((h) => h !== tmp) };
}

/** Registry and publishing credentials by name, beyond the shell's general secret-name pattern. */
const REGISTRY_ENV = /^(?:TWINE_|PYPI|POETRY_PYPI_|POETRY_HTTP_BASIC_|UV_PUBLISH_|HATCH_INDEX_|FLIT_|PDM_PUBLISH_|CARGO_REGISTR(?:Y|IES)_|GEM_HOST_|NUGET_|ORG_GRADLE_PROJECT_|GRADLE_PUBLISH_|JRELEASER_|SONATYPE_|OSSRH_|MAVEN_(?:USER|PASS)|YARN_NPM_|VSCE_|OVSX_|JSR_|DENO_DEPLOY|DOCKER_(?:USER|PASS|AUTH|CONFIG)|REGISTRY_(?:USER|PASS|AUTH))/i;

/**
 * v1.8 T351: the strict sandbox's environment: everything the shell's scrub removes (secret-shaped names, npm_config_*
 * beyond the harmless ones), plus registry and publishing variables by prefix (TWINE_USERNAME, NPM_CONFIG_…,
 * YARN_NPM_*, CARGO_REGISTRIES_<name>_TOKEN, ORG_GRADLE_PROJECT_signingKey …), bundler's per-host credentials
 * (BUNDLE_<HOST>=user:pass), any value with user:password@ in a URL and any value shaped like a self-identifying
 * token (npm_…, ghp_…, pypi-…), whatever its name. A copy; the input is not changed.
 */
export function scrubStrictEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (/^GIT_CONFIG_KEY_\d+$/.test(k)) {
      out[k] = v; // a config key NAME; its value variable is checked below
      continue;
    }
    if (SECRET_ENV_NAME.test(k) && !/^npm_config_/i.test(k)) continue;
    if (!keepNpmConfig(k, v)) continue; // npm_config_* / NPM_CONFIG_* (npm reads both) beyond the harmless ones
    if (REGISTRY_ENV.test(k)) continue;
    if (/^BUNDLE_.+__/.test(k)) continue; // BUNDLE_RUBYGEMS__PKG__GITHUB__COM=user:token
    if (/:\/\/[^/@\s]+:[^/@\s]*@/.test(v)) continue;
    if (v.length >= 16 && secretLiteralKind(v)) continue;
    out[k] = v;
  }
  return out;
}
