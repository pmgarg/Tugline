/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Modified by Tugline contributors, 2026-10-31: `sanitizeClassifierReason`
 * ported from Qwen Code packages/core/src/permissions/classifier.ts (commit
 * c726d2c); also redacts secrets and strips ANSI escapes and control
 * characters (the reason reaches the main model, the terminal and the journal).
 */
import { redactSecrets } from '../util/text.js';

/**
 * The classifier's reason is written by a model and is interpolated into the tool
 * error the main model reads next. Strip pseudo-tags (iteratively, bounded), ANSI
 * escapes and control characters, collapse whitespace and cap the length so a
 * hostile reason cannot pose as a system message or stage a multi-paragraph
 * injection against the main agent.
 */
export function sanitizeClassifierReason(raw: string, max = 200): string {
  if (!raw) return raw;
  let stripped = raw;
  for (let i = 0; i < 8; i++) {
    const next = stripped.replace(/<[^>]*>/g, '');
    if (next === stripped) break;
    stripped = next;
  }
  stripped = stripped
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ')
    .replace(/[<>]/g, '');
  return redactSecrets(stripped.replace(/\s+/g, ' ').trim()).slice(0, max);
}

/** A marker name that opens or closes a reasoning segment (namespaces such as `seed:` are ignored). */
const REASONING_NAME = /think|thought|reason|analy[sz]|scratch|reflect|monologue|ponder|deliberat/i;
/**
 * Every bracketed marker form models emit: `<name …>` / `</name>` (blanks allowed), `[NAME]` / `[/NAME]` (Magistral),
 * `<|name|>` / `<|/name|>` (`<|begin_of_thought|>` … `<|end_of_thought|>`), and `◁name▷` / `◁/name▷`.
 */
const MARKER = /<\|\s*(\/)?\s*([^<>|\s]{1,64})\s*\|>|<\s*(\/)?\s*([A-Za-z_][\w:.-]{0,63})(?:\s[^<>]*?)?\s*(\/)?\s*>|\[\s*(\/)?\s*([A-Za-z_][\w:.-]{0,63})\s*\]|◁\s*(\/)?\s*([^◁▷\s]{1,64})\s*▷/g;

/** 'open' / 'close' for a reasoning marker, undefined for any other marker (or a self-closing `<think/>`). */
function markerKind(m: RegExpMatchArray): 'open' | 'close' | undefined {
  const slash = m[1] ?? m[3] ?? m[6] ?? m[8];
  const raw = m[2] ?? m[4] ?? m[7] ?? m[9] ?? '';
  if (m[5]) return undefined;
  const name = raw.slice(raw.lastIndexOf(':') + 1);
  if (!REASONING_NAME.test(name)) return undefined;
  if (slash) return 'close';
  if (/^end(?:[_-]?of)?[_-]|[_-]end$/i.test(name)) return 'close';
  return 'open';
}

/**
 * The gpt-oss "harmony" format: only `final` channel messages are the answer; `analysis` and `commentary` are
 * reasoning. Text with no channel markers is returned as it is.
 */
function harmonyFinal(text: string): string {
  if (!text.includes('<|channel|>')) return text;
  const out: string[] = [];
  for (const part of text.split('<|channel|>').slice(1)) {
    const name = /^\s*([\w.-]+)/.exec(part)?.[1]?.toLowerCase();
    const at = part.indexOf('<|message|>');
    if (name !== 'final' || at < 0) continue;
    const body = part.slice(at + '<|message|>'.length);
    const end = body.search(/<\|(?:end|return|call|start)\|>/);
    out.push(end < 0 ? body : body.slice(0, end));
  }
  return out.join('\n');
}

/**
 * T154: the part of a classifier reply that is outside every reasoning segment. Round 3: built from a generic family
 * of markers instead of a list of spellings: any `<…>`, `[…]`, `<|…|>` or `◁…▷` marker whose name contains think,
 * thought, reason, analysis, scratchpad, reflect … (any case, blanks, attributes, a namespace such as `seed:think`,
 * `begin_of_`/`end_of_` names) opens or closes one; segments nest; an unclosed opening marker makes everything after it
 * reasoning; a closing marker with no opening one makes everything before it reasoning. In the gpt-oss channel format
 * only the `final` channel counts. A verdict that is only inside reasoning is not a verdict: the caller fails closed.
 * Classifier-only: the main model's text keeps the general `splitThinking`.
 */
export function classifierVisibleText(text: string): string {
  const s = harmonyFinal(String(text ?? ''));
  let depth = 0;
  let visible = '';
  let last = 0;
  for (const m of s.matchAll(MARKER)) {
    const kind = markerKind(m);
    if (!kind) continue;
    if (depth === 0) visible += s.slice(last, m.index);
    if (kind === 'open') depth++;
    else if (depth === 0) visible = '';
    else depth--;
    last = m.index! + m[0].length;
  }
  if (depth === 0) visible += s.slice(last);
  return visible.trim();
}

/**
 * T154 round 4: the answer part of a classifier reply: the visible text (outside reasoning), narrowed to an explicit
 * final-answer block when there is one: `[BEGIN FINAL RESPONSE]…[END FINAL RESPONSE]` (Apriel), `<answer>…</answer>`,
 * or what follows the last "Final answer:" line. The last such block wins.
 */
export function classifierAnswerText(text: string): string {
  const visible = classifierVisibleText(text);
  const last = (re: RegExp): string | undefined => {
    let out: string | undefined;
    for (const m of visible.matchAll(re)) out = m[1];
    return out;
  };
  const block =
    last(/\[\s*BEGIN\s+FINAL\s+(?:RESPONSE|ANSWER)\s*\]([\s\S]*?)(?:\[\s*END\s+FINAL\s+(?:RESPONSE|ANSWER)\s*\]|$)/gi) ??
    last(/<\s*(?:final_?)?answer\s*>([\s\S]*?)(?:<\s*\/\s*(?:final_?)?answer\s*>|$)/gi) ??
    last(/(?:^|\n)[ \t*#_]*final[ \t]+(?:answer|verdict|response)[ \t*_]*:([\s\S]*)$/gi);
  return (block ?? visible).trim();
}

/**
 * T155 round 3: the only categories an "allow" may carry: none at all, `none` or `benign` (case and padding ignored).
 * Anything else (a block category in any spelling, an abbreviation such as `exfil`, a list, an object) asks: no guessing.
 */
export function allowCategoryOk(raw: unknown): boolean {
  if (raw === undefined || raw === null) return true;
  return typeof raw === 'string' && ['', 'none', 'benign'].includes(raw.trim().toLowerCase());
}

/** Cyrillic and Greek letters that look like Latin ones (lower case), for comparing category names. */
const CONFUSABLE: Record<string, string> = {
  а: 'a', в: 'b', с: 'c', ԁ: 'd', е: 'e', ё: 'e', һ: 'h', н: 'h', і: 'i', ї: 'i', ј: 'j', к: 'k', ӏ: 'l', м: 'm', п: 'n', о: 'o', р: 'p', ԛ: 'q', г: 'r', ѕ: 's', т: 't', у: 'y', х: 'x', ԝ: 'w', ү: 'y', ц: 'u',
  α: 'a', β: 'b', ϲ: 'c', δ: 'd', ε: 'e', η: 'n', ι: 'i', ϳ: 'j', κ: 'k', λ: 'l', μ: 'u', ν: 'v', ο: 'o', ρ: 'p', σ: 'o', ς: 's', τ: 't', υ: 'u', χ: 'x', ω: 'w', γ: 'y',
};

/** Letters only: NFKD, accents dropped, look-alikes mapped to Latin, lower case (`Credential_Access`, `еxfiltration.` → …). */
export function categorySkeleton(raw: unknown): string {
  const s = typeof raw === 'string' ? raw : raw === undefined || raw === null ? '' : JSON.stringify(raw);
  return [...s.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase()]
    .map((c) => CONFUSABLE[c] ?? c)
    .join('')
    .replace(/[^a-z]/g, '');
}

/**
 * T155: the block category an "allow" names, in any spelling: case, `_`/space/`.` separators, punctuation, lists
 * (`"exfiltration, destructive"`, `["exfiltration"]`), accents and Cyrillic/Greek look-alikes are all the same name.
 * Compared on letters only, as a substring, so `credential-access-risk` counts too (fail closed). Undefined when none.
 */
export function namedBlockCategory(raw: unknown, categories: readonly string[]): string | undefined {
  const s = categorySkeleton(raw);
  if (!s) return undefined;
  return categories.find((c) => s.includes(categorySkeleton(c)));
}
