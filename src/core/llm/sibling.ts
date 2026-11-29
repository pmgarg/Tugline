/**
 * F015: suggest a small sibling of the main model for `smallProfile` (compaction and memory summaries, the classifier,
 * commit messages, docs, web extraction). A pure heuristic over the server's model list; `tug setup` and the VS Code
 * connection form show the result as an explicit suggestion the user accepts with one keypress or click. Nothing is
 * ever set from it silently.
 *
 * A candidate is
 *   - in the same family as the main model (`llama3.1:70b` and `llama3.2:3b`; `gpt-4o` and `gpt-4o-mini`;
 *     `gemini-2.5-pro` and `models/gemini-2.5-flash`; `anthropic/claude-sonnet-4` and `anthropic/claude-haiku-4`),
 *   - small: 0.5-8 billion parameters (from the name, `8b`, `3b-instruct`, `0.5b`), or a name with
 *     mini / flash / haiku / small / lite / nano / tiny,
 *   - not the main model, and smaller than it when both sizes are known,
 *   - not an embedding, speech, image, moderation or realtime model.
 * Among candidates the same generation as the main model wins, then the sturdier tier (haiku/mini/flash, then small/lite,
 * then nano/tiny), then the larger of the small parameter sizes.
 */
import type { ModelInfo } from './modelInfo.js';

export interface SmallSuggestion {
  /** the model id exactly as the server lists it */
  id: string;
  /** one line for the prompt: why this model */
  reason: string;
}

const NOT_CHAT = /embed|rerank|whisper|tts|speech|transcri|audio|realtime|dall-?e|image|imagen|moderat|guard|safeguard|vision-only|search-preview|computer-use|\bocr\b/i;
const TIER: [RegExp, number][] = [
  [/(^|[^a-z])(haiku|mini|flash)([^a-z]|$)/, 100],
  [/(^|[^a-z])(small|lite)([^a-z]|$)/, 80],
  [/(^|[^a-z])nano([^a-z]|$)/, 60],
  [/(^|[^a-z])tiny([^a-z]|$)/, 50],
];

/** Lower-case name without the provider prefix (`openai/`, `models/`, `meta-llama/`). */
function baseName(id: string): string {
  return id.toLowerCase().replace(/^.*\//, '');
}

/** `llama3.1:70b` → llama, `gpt-4o-mini` → gpt, `models/gemini-2.5-pro` → gemini, `qwen2.5-coder:7b` → qwen. */
export function modelFamily(id: string): string {
  return /^[a-z]+/.exec(baseName(id))?.[0] ?? '';
}

/** The parameter count in billions named in the id (`8b`, `0.5b`, `8x7b` = 56), else undefined. Active-parameter tags (`a3b`, `e4b`) are not sizes. */
export function paramsB(id: string): number | undefined {
  const n = baseName(id);
  const moe = /(?<![a-z\d.])(\d+)x(\d+(?:\.\d+)?)b(?![a-z])/.exec(n);
  if (moe) return Number(moe[1]) * Number(moe[2]);
  const m = /(?<![a-z\d.])(\d+(?:\.\d+)?)b(?![a-z\d])/.exec(n);
  return m ? Number(m[1]) : undefined;
}

/** First version number in the name: `llama3.1` → 3.1, `gpt-4o` → 4, `gemini-2.5-flash` → 2.5, `claude-sonnet-4.5` → 4.5 (not a size such as `8b`). */
function version(id: string): string | undefined {
  const n = baseName(id);
  for (const m of n.matchAll(/\d+(?:\.\d+)?/g)) {
    const next = n.slice(m.index! + m[0].length, m.index! + m[0].length + 2);
    if (/^b(?![a-z])/.test(next)) continue; // a parameter count (8b), not a version
    return m[0];
  }
  return undefined;
}

const tierOf = (id: string): number => TIER.find(([re]) => re.test(baseName(id)))?.[1] ?? 0;
const isSmall = (id: string): boolean => {
  const b = paramsB(id);
  return tierOf(id) > 0 || (b !== undefined && b >= 0.5 && b <= 8);
};

/**
 * The best small sibling of `main` in `models`, or undefined (the server lists only the main model, no sibling in its
 * family, the main model is already small, or only unsuitable ones).
 */
export function suggestSmallModel(models: (string | Pick<ModelInfo, 'id'>)[], main: string): SmallSuggestion | undefined {
  const mainId = String(main ?? '').trim();
  if (!mainId) return undefined;
  const fam = modelFamily(mainId);
  if (!fam) return undefined;
  const mainB = paramsB(mainId);
  // a main model that is itself small has no smaller sibling worth the switch
  if (isSmall(mainId)) return undefined;
  const mv = version(mainId);
  let best: { id: string; score: number; why: string } | undefined;
  for (const m of models) {
    const id = typeof m === 'string' ? m : m.id;
    if (!id || id === mainId || baseName(id) === baseName(mainId)) continue;
    if (modelFamily(id) !== fam || NOT_CHAT.test(id) || !isSmall(id)) continue;
    const b = paramsB(id);
    if (b !== undefined && mainB !== undefined && b >= mainB) continue;
    const tier = tierOf(id);
    const v = version(id);
    let score = tier > 0 ? tier : 40 + (b ?? 0);
    if (mv && v) score += v === mv ? 15 : v.split('.')[0] === mv.split('.')[0] ? 10 : 0;
    if (/coder|code/.test(baseName(mainId)) && /coder|code/.test(baseName(id))) score += 5;
    if (!best || score > best.score || (score === best.score && (id.length < best.id.length || (id.length === best.id.length && id < best.id)))) {
      best = { id, score, why: tier > 0 ? `a ${/(haiku|mini|flash|small|lite|nano|tiny)/.exec(baseName(id))?.[1]} model of the ${fam} family` : `${b}B parameters, same ${fam} family` };
    }
  }
  return best ? { id: best.id, reason: best.why } : undefined;
}
