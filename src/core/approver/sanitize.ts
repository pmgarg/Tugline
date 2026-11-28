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

/** Reasoning-block tag names models emit (`<think>`, `<thinking>`, `<reasoning>` …), matched case-insensitively. */
const REASONING_TAG = '(?:think(?:ing)?|thoughts?|reasoning|reflection|analysis|scratchpad|inner_monologue)';
const OPEN_TAG = new RegExp(`<\\s*${REASONING_TAG}(?:\\s[^>]*)?\\s*>|◁\\s*${REASONING_TAG}\\s*▷`, 'i');
const CLOSE_TAG = new RegExp(`<\\s*\\/\\s*${REASONING_TAG}\\s*>|◁\\s*\\/\\s*${REASONING_TAG}\\s*▷`, 'i');

/**
 * T154: the part of a classifier reply that is outside every reasoning block. A verdict that appears only inside one
 * (`<think>`, `<Think >`, `<THINKING>`, `<reasoning>`, `◁think▷` …, closed, unclosed or with only the closing tag) is not
 * a verdict, so the caller sees an empty string and fails closed. Classifier-only: the main model's text keeps the
 * general `splitThinking`.
 */
export function classifierVisibleText(text: string): string {
  let rest = String(text ?? '');
  let visible = '';
  for (let guard = 0; guard < 64; guard++) {
    const open = OPEN_TAG.exec(rest);
    const close = CLOSE_TAG.exec(rest);
    // a closing tag before any opening one: everything before it was reasoning (a template that emits only `</think>`)
    if (close && (!open || close.index < open.index)) {
      rest = rest.slice(close.index + close[0].length);
      visible = '';
      continue;
    }
    if (!open) break;
    visible += rest.slice(0, open.index);
    const after = rest.slice(open.index + open[0].length);
    const end = CLOSE_TAG.exec(after);
    // unclosed: the rest of the reply is reasoning
    if (!end) {
      rest = '';
      break;
    }
    rest = after.slice(end.index + end[0].length);
  }
  return (visible + rest).trim();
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
