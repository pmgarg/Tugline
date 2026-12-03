/**
 * Automation policy (research CU §4, §5.4; S9/S10): deterministic code outside
 * the model that every browser (and later desktop) action passes through.
 *
 *  - kill switch: one global flag that stops every automation surface at once;
 *  - rate limits: actions per minute, and a loop breaker for identical actions;
 *  - the S9 fence rule: at most N actions per model turn, and a "fence" action
 *    (dropdown/menu/combobox trigger, submit, navigation) must be alone in its
 *    turn, because the model "has no eyes between turns";
 *  - human handoff: payments, 2FA and CAPTCHAs are never automated;
 *  - destructive targets need an explicit post-condition;
 *  - domain allowlists (attached mode).
 *
 * Surface-agnostic on purpose: WS6 desktop reuses it with its own targets.
 */
import type { AutomationErrorCode } from '../types.js';
import { hostMatches } from '../../tools/web.js';

export interface PolicyVerdict {
  ok: boolean;
  code?: AutomationErrorCode;
  message?: string;
}

const OK: PolicyVerdict = { ok: true };

// ------------------------------------------------------------ kill switch

let killed: { reason: string; at: number } | undefined;
const killListeners = new Set<(reason: string) => void>();

/** Stop all automation now. Drivers listening release input and close. */
export function killAutomation(reason = 'kill switch'): void {
  killed = { reason, at: Date.now() };
  for (const l of killListeners) {
    try {
      l(reason);
    } catch {
      /* listeners never block the kill */
    }
  }
}

export function resetKillSwitch(): void {
  killed = undefined;
}

export function isKilled(): boolean {
  return !!killed;
}

export function onKill(fn: (reason: string) => void): () => void {
  killListeners.add(fn);
  return () => killListeners.delete(fn);
}

export function assertNotKilled(): PolicyVerdict {
  return killed ? { ok: false, code: 'killed', message: `automation was stopped (${killed.reason}); a human must reset it` } : OK;
}

// ------------------------------------------------------------ rate limits

export class ActionLimiter {
  private times: number[] = [];
  private lastSig = '';
  private same = 0;
  constructor(private perMinute: number, private maxIdentical: number, private now: () => number = Date.now) {}

  /** Check and record one action. `sig` identifies identical actions (tool + target + value). */
  take(sig: string, o: { identicalOk?: boolean } = {}): PolicyVerdict {
    const t = this.now();
    this.times = this.times.filter((x) => t - x < 60_000);
    if (this.perMinute > 0 && this.times.length >= this.perMinute) return { ok: false, code: 'rate_limited', message: `more than ${this.perMinute} actions in a minute; slow down or ask the user` };
    // identicalOk (typing): never counts toward the identical-action loop breaker, and breaks a run of identical clicks
    const same = !o.identicalOk && sig === this.lastSig ? this.same + 1 : 1;
    if (this.maxIdentical > 0 && same > this.maxIdentical) return { ok: false, code: 'rate_limited', message: `the same action was repeated ${same - 1} times in a row; it is not working. Take a snapshot and change approach.` };
    this.times.push(t);
    this.lastSig = sig;
    this.same = same;
    return OK;
  }
}

// ------------------------------------------------------------ fence rule

export interface FenceTarget {
  /** What kind of action: act (click/select/…), type, key, navigate. */
  kind: 'act' | 'type' | 'key' | 'navigate' | 'point';
  action?: string;
  role?: string;
  name?: string;
  states?: string[];
  /** aria-haspopup on the target */
  haspopup?: boolean;
  /** The action submits a form (submit button, Enter in a form field). */
  submit?: boolean;
}

const FENCE_ROLES = new Set(['combobox', 'menu', 'menubar', 'listbox', 'menuitem']);

/** Why this action is a fence (changes the DOM in ways the model must re-read), or undefined. */
export function fenceReason(t: FenceTarget): string | undefined {
  if (t.kind === 'navigate') return 'navigation';
  if (t.submit) return 'form submit';
  if (t.kind === 'key') return /^(Enter|NumpadEnter)$/i.test(t.action ?? '') ? 'Enter may submit' : undefined;
  if (t.kind === 'type') return undefined;
  if (t.role && FENCE_ROLES.has(t.role)) return `${t.role} (dropdown)`;
  if (t.haspopup || t.states?.some((s) => s === 'haspopup' || s.startsWith('expanded') || s.startsWith('haspopup='))) return 'opens a popup';
  if (t.role === 'link' && (t.action ?? 'click') === 'click') return 'link (navigation)';
  // S9 dropdown heuristics on the visible label
  const name = (t.name ?? '').trim();
  if (/[▾▼⌄]$|:$/.test(name) || /^sort\s*:/i.test(name)) return 'dropdown trigger';
  return undefined;
}

/** Per-turn action counter implementing the fence rule. One per session. */
export class FenceTracker {
  private turn: number | string | undefined;
  private count = 0;
  private fence: string | undefined;
  constructor(private maxPerTurn = 2) {}

  beginTurn(turn: number | string): void {
    if (turn === this.turn) return;
    this.turn = turn;
    this.count = 0;
    this.fence = undefined;
  }

  get actionsThisTurn(): number {
    return this.count;
  }

  check(t: FenceTarget): PolicyVerdict {
    if (this.fence) return { ok: false, code: 'policy_denied', message: `fence rule: the previous action this turn (${this.fence}) can change the page. Take a fresh browser_snapshot in your next turn before acting again.` };
    if (this.count >= this.maxPerTurn) return { ok: false, code: 'policy_denied', message: `fence rule: at most ${this.maxPerTurn} actions per turn. Check the result, then continue next turn.` };
    const why = fenceReason(t);
    if (why && this.count > 0) return { ok: false, code: 'policy_denied', message: `fence rule: this action is a fence (${why}) and must be the only action in its turn. Send it alone next turn.` };
    return OK;
  }

  record(t: FenceTarget): void {
    this.count++;
    const why = fenceReason(t);
    if (why) this.fence = why;
  }
}

// ------------------------------------------------------------ human handoff

export interface PageFacts {
  /** Card number / CVC / expiry inputs present. */
  cardFields: boolean;
  /** One-time-code / 2FA input present. */
  otpField: boolean;
  captcha?: boolean;
}

export interface HandoffTarget {
  kind: 'act' | 'type' | 'key' | 'point' | 'scroll' | 'dialog';
  name?: string;
  submit?: boolean;
  /** The target itself is a card / OTP field. */
  fieldKind?: 'card' | 'otp' | 'password' | 'other';
}

/** Words that name a purchase on their own. */
const PAY_WORDS = /\b(pay|payment|purchase|checkout|check out|buy|subscribe|donate|donation)\b/i;
/** Words that are a purchase only as the whole label ("Upgrade", "Renew now") or with a plan / price word ("Upgrade to Pro", "Renew membership"), not "Upgrade pip" or "Transfer files". */
const SOFT = '(?:upgrade|renew|rent|enrol{1,2}(?:ment)?|transfer|pledge)';
const SOFT_BARE = new RegExp(`^\\W*${SOFT}(?:\\s+(?:now|today))?\\W*$`, 'i');
const SOFT_PLAN = new RegExp(`\\b${SOFT}\\b.{0,24}\\b(?:to\\s+(?:pro|premium|plus|paid|business|team|enterprise|plan)|pro|premium|plus|plan|subscription|membership|licen[sc]e|funds|money|now|today)\\b`, 'i');
/** Purchase words in other languages (Latin script, matched on word boundaries). */
const PAY_FOREIGN = /\b(bestellen|zahlungspflichtig|kasse|kaufen|comprar|pagar|acheter|payer|acquista|paga|kopen|betalen)\b/i;
/** "Commander" is also a product name ("Total Commander"): only as the first word of the label. */
const PAY_COMMANDER = /^\W*commander\b/i;
/** Non-Latin scripts have no \b: plain substring match. */
const PAY_FOREIGN_SCRIPT = /купить|оплатить|購入|支付|खरीदें|भुगतान|satın\s*al|satin\s*al/iu;
/** A price: a currency sign or code with digits, or a billing period ("/mo"). A bare decimal is not a price on its own. */
const PAY_AMOUNT = /[$€£¥₹]\s?\d|\d\s?[$€£¥₹]|\b(?:rs\.?|inr|usd|eur|gbp|chf|aud|cad|jpy|cny|aed)\s?\d|\d[\d.,]*\s?(?:rs|inr|usd|eur|gbp|chf|aud|cad|jpy|cny|aed)\b|\/\s?(?:mo|month|yr|year|mth)\b|\bper\s+(?:month|year)\b/i;
/** A bare decimal ("9.99", "12,50") counts only on a page with card / one-time-code fields. */
const BARE_DECIMAL = /\b\d+[.,]\d{2}\b/;
/** Enter, Return, space, {ENTER} and ~ (SendKeys) all press the focused control / submit the form. */
export const isSubmitKey = (action: string): boolean => /Enter|Return|\{ENTER\}|~/i.test(action) || /^(space|\{space\}| )$/i.test(action);
/** Purchase intents in any word order: "Place your order", "Submit order", "Send money", "Start free trial", "Confirm booking". */
const PAY_INTENT = [
  /\b(place|submit|complete|confirm|finali[sz]e|send|make|process|authori[sz]e|approve|review and)\b.{0,24}\b(order|payment|purchase|booking|reservation|donation|money|transfer|transaction|checkout)\b/i,
  /\b(order|payment|purchase|booking|reservation|donation|money|transfer|transaction)\b.{0,16}\b(now|confirm|submit|place)\b/i,
  /\b(start|begin|get|activate)\b.{0,20}\b(trial|subscription|membership|plan)\b/i,
  /\b(trial|membership)\b.{0,12}\b(start|now)\b/i,
  /\bbook( it| this| your)? now\b|\bbook(ing)? (and )?(pay|confirm)\b|\breserve now\b|\bbuy now\b|\bgive now\b|\bsend (a )?gift\b|\badd funds\b|\btop ?up\b/i,
];
const looksLikePayment = (name: string | undefined, sensitivePage = false): boolean =>
  !!name && (PAY_WORDS.test(name) || SOFT_BARE.test(name) || SOFT_PLAN.test(name) || PAY_FOREIGN.test(name) || PAY_COMMANDER.test(name) || PAY_FOREIGN_SCRIPT.test(name) || PAY_AMOUNT.test(name) || (sensitivePage && BARE_DECIMAL.test(name)) || PAY_INTENT.some((r) => r.test(name)));

/** needs_human for payments, 2FA and CAPTCHAs (never automated), else ok. */
export function handoffCheck(t: HandoffTarget, facts: PageFacts, opts: { allowPayments: boolean }): PolicyVerdict {
  if (facts.captcha) return { ok: false, code: 'blocked_captcha', message: 'this page shows a CAPTCHA. Do not try to solve it: ask the human to complete it in a headed browser, or use another source.' };
  if (!opts.allowPayments) {
    if (t.fieldKind === 'card') return { ok: false, code: 'needs_human', message: 'this is a payment-card field. The agent never enters card details: ask the human to complete the payment.' };
    if (facts.cardFields && (t.submit || looksLikePayment(t.name, true))) return { ok: false, code: 'needs_human', message: 'this submits a payment (the page has card fields). Stop and ask the human to review and complete the payment themselves.' };
    // a pay / checkout control is a payment even where the card is saved or entered elsewhere (no card fields on the page)
    if (t.kind !== 'type' && looksLikePayment(t.name, !!facts.otpField)) return { ok: false, code: 'needs_human', message: `"${t.name}" looks like a payment or checkout step. Stop and ask the human to review and complete it themselves.` };
  }
  if (t.fieldKind === 'otp') return { ok: false, code: 'needs_human', message: 'this is a 2FA / one-time-code field. Ask the human to enter the code.' };
  // a page asking for a one-time code: submitting it (or anything that reads like submitting) is the human's step
  if (facts.otpField && (t.submit || OTP_SUBMIT_WORDS.test(t.name ?? ''))) return { ok: false, code: 'needs_human', message: 'this page asks for a 2FA / one-time code. Ask the human to enter and submit it.' };
  return OK;
}

const OTP_SUBMIT_WORDS = /\b(ok|okay|done|go|enter|verify|confirm|submit|continue|next|proceed|finish|save|apply|activate|sign ?in|log ?in|authenticate|send( code)?|resend|enter code|trust|unlock|approve|allow|accept|yes|let me in)\b/i;

const DESTRUCTIVE = /\b(delete|remove|destroy|erase|drop|discard|wipe|purge|deactivate|close account|cancel (my )?subscription|unsubscribe)\b/i;

/** Destructive targets need an explicit `expect` (research CU §5.6). */
export function destructiveCheck(t: { name?: string; action?: string; hasExpect: boolean }, required: boolean): PolicyVerdict {
  if (!required || t.hasExpect) return OK;
  if (DESTRUCTIVE.test(t.name ?? '') && (t.action ?? 'click') !== 'hover' && (t.action ?? 'click') !== 'focus')
    return { ok: false, code: 'policy_denied', message: `"${t.name}" looks destructive: repeat the call with an explicit "expect" describing the intended result, e.g. {"text_present":"deleted"}` };
  return OK;
}

// ------------------------------------------------------------ domains

/** `example.com` matches itself, `*.example.com` the apex and subdomains, `*` all: the one matcher shared with the egress guard (tools/web.ts). */
export function domainAllowed(host: string, patterns: string[]): boolean {
  return hostMatches(host, patterns);
}
