/**
 * The permission engine for a config, built the way an agent session builds it (v1.2 WS24 review F7): the board and
 * arena merge and the tree check decide with the same options as the agent (allow/deny/ask rules, protected paths,
 * additional directories, the user-scope read-only setting, the credential stores and auto mode's classifyAllShell),
 * not a reduced copy.
 */
import os from 'node:os';
import path from 'node:path';
import { readUserConfigFile, type HarnessConfig } from '../config.js';
import { denyReadPaths } from '../sandbox/settings.js';
import { PermissionPolicy } from './policy.js';
import { writeConfinement } from '../sandbox/index.js';

/** Round 3: the config's write confinement, computed once (sandboxStatus probes the runners). */
export function confinementOf(cfg: HarnessConfig): () => string | null {
  let v: string | null | undefined;
  return () => (v === undefined ? (v = writeConfinement(cfg)) : v);
}

export function policyForConfig(cfg: HarnessConfig, workspace: string, o: { readOnlyRoots?: string[]; mode?: HarnessConfig['permissionMode'] } = {}): PermissionPolicy {
  return new PermissionPolicy({
    workspace,
    mode: o.mode ?? cfg.permissionMode,
    allow: cfg.permissions.allow,
    deny: cfg.permissions.deny,
    // ask rules always need a human; leaving them out made the board, arena and tree check more permissive than the agent
    ask: cfg.permissions.ask,
    // T318: as the agent does (agent.ts), so a check here is never more permissive than the session's own
    autoClassifyAllShell: (cfg as { autoMode?: { classifyAllShell?: boolean } }).autoMode?.classifyAllShell === true,
    protectedPaths: cfg.permissions.protectedPaths,
    additionalDirectories: cfg.permissions.additionalDirectories ?? [],
    readOnlyRoots: o.readOnlyRoots ?? [path.join(os.tmpdir())],
    readOnlyCommands: readUserConfigFile(cfg.homeDir).permissions?.readOnlyCommands === true,
    // N36: the same credential list the sandbox hides (sandbox.denyRead), plus the harness home
    credentialPaths: denyReadPaths({ homeDir: cfg.homeDir, sandbox: cfg.sandbox as { denyRead?: unknown; allowRead?: unknown } | undefined }),
    credentialAllowRead: (cfg.sandbox as { allowRead?: string[] } | undefined)?.allowRead,
    // round 3: the yolo sandbox rule, as the agent has it
    writeConfinement: confinementOf(cfg),
  });
}
