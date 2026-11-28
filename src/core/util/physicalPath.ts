/**
 * The physical spelling of a path: symlinks resolved for the longest prefix that exists, the rest appended.
 * On macOS `/tmp`, `/var` and `/etc` are symlinks into `/private`, and `os.tmpdir()` is under `/var/folders/…`,
 * so a workspace, a target and a safe root may each be spelled either way. Every containment check compares
 * physical spellings, so the answer is the same on Linux and macOS, and a symlink inside the workspace that
 * points out of it counts as out. One copy, used by the approver's prefilter and by selfmod.ts (it imports
 * nothing from the permission engine, so neither creates a cycle).
 */
import fs from 'node:fs';
import path from 'node:path';

export function physicalPath(p: string): string {
  const abs = path.resolve(p);
  const tail: string[] = [];
  for (let head = abs; ; ) {
    try {
      return path.join(fs.realpathSync.native(head), ...tail.reverse());
    } catch {
      const parent = path.dirname(head);
      if (parent === head) return abs;
      tail.push(path.basename(head));
      head = parent;
    }
  }
}
