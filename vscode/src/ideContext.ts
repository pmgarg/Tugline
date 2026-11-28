/** The IDE context block (Qwen open-files manager). No `vscode` import, so tests can load it. */
import path from 'node:path';
import { attachmentBlock } from '../../src/core/util/attachments.js';

/** The IDE context block: open editors, the active file, cursor and selection. Opt-in. */
export function ideContextBlock(o: { workspace: string; active?: { path: string; line: number; col: number; selection?: { startLine: number; endLine: number; text: string } }; open: string[] }): string {
  const rel = (p: string) => (path.relative(o.workspace, p).startsWith('..') ? p : path.relative(o.workspace, p));
  const lines = [`open editors: ${o.open.map(rel).join(', ') || '(none)'}`];
  if (o.active) lines.push(`active: ${rel(o.active.path)} line ${o.active.line} col ${o.active.col}`);
  if (o.active?.selection) lines.push(`selection (lines ${o.active.selection.startLine}-${o.active.selection.endLine}):\n${o.active.selection.text.slice(0, 2000)}`);
  // built by attachmentBlock: random id (so the classifier transcript strips it) and tag-like text in the editor's
  // paths and selection escaped (an untrusted file's selection cannot close the block or pose as the user's words)
  return attachmentBlock('attached_context', { source: 'ide', kind: 'editor' }, lines.join('\n'));
}
