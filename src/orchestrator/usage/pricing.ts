import { CACHE_WRITE_1H, CACHE_WRITE_5M, LONG_PROMPT_TOKENS, MODEL_CATALOG, modelKey, modelOption, oneHourWrites, priceMix, type TokenParts } from '../../domain/modelOptions.js';

/**
 * Model prices in USD per 1M tokens, as [input, output]. The source of truth
 * the /v1/usage rollup prices against so the web and CLI agree; the app's
 * Model prices panel (Settings → AI sources) reads it through
 * GET /v1/model-prices and the page's own table is refreshed from there. A
 * test keeps it and modelOptions' MODEL_CATALOG pricing every model alike.
 */
/** When these were last checked against Anthropic's pricing page (PRICES_SOURCE). */
export const PRICES_CHECKED = '2026-12-20';
export const PRICES_SOURCE = 'https://platform.claude.com/docs/en/about-claude/pricing';
/** A cache write to Anthropic's 5-minute cache as a multiple of the input price; a write whose cache a transcript does not say is priced so. */
export const CACHE_WRITE_MULTIPLIER = CACHE_WRITE_5M;
/** A cache write to Anthropic's one-hour cache as a multiple of the input price (HB-1978). */
export const CACHE_WRITE_1H_MULTIPLIER = CACHE_WRITE_1H;
/** A cache read as a share of the input price, unless CACHE_READ_SHARE lists less. */
export const CACHE_READ_DEFAULT = 0.1;
export const MODEL_PRICES: Record<string, [number, number]> = {
  'claude-mythos-5-2': [8, 40],
  'claude-mythos-5-1': [10, 50],
  'claude-haiku-5-5': [0.1, 0.5],
  'claude-mythos-5': [10, 50],
  'claude-opus-5-5': [4, 20],
  'claude-opus-5': [5, 25],
  'claude-opus-4-8': [5, 25],
  'claude-opus-4-7': [5, 25],
  'claude-opus-4-6': [5, 25],
  'claude-opus-4-5': [5, 25],
  'claude-sonnet-5-5': [2, 10],
  // $2/$10 was Sonnet 5's launch price and stayed: the rise to $3/$15 planned
  // for 2026-09-01 was called off (Anthropic's pricing page, read 2026-10-01).
  'claude-sonnet-5': [2, 10],
  'claude-sonnet-4-6': [3, 15],
  'claude-sonnet-4-5': [3, 15],
  'claude-haiku-4-5': [1, 5],
  'claude-fable-5-2': [8, 40],
  'claude-fable-5-1': [10, 50],
  'claude-fable-5': [10, 50],
};

/** A cache read as a share of the input price: a tenth, except where Anthropic lists less. */
// Sonnet 5.5 reads cache at a twentieth like Opus 5.5 (it was priced at a tenth
// here until 2026-11-11); Fable 5.1 and 5.2 at a fortieth.
export const CACHE_READ_SHARE: Record<string, number> = { 'claude-mythos-5-2': 0.025, 'claude-mythos-5-1': 0.025, 'claude-opus-5-5': 0.05, 'claude-sonnet-5-5': 0.05, 'claude-fable-5-2': 0.025, 'claude-fable-5-1': 0.025 };

/**
 * A model's price, under any spelling the code meets (`anthropic/…`, a dated
 * id): looked up by its catalog key, and only among the table's own entries,
 * so a name like `constructor` is unknown rather than a function (review,
 * 2026-10-22: the exact-key lookup priced those spellings at nothing).
 */
export function priceOf(model: string): [number, number] | undefined {
  const k = modelKey(model);
  return Object.hasOwn(MODEL_PRICES, k) ? MODEL_PRICES[k] : undefined;
}
/** A cache read as a share of the input price, for any spelling of the model. */
export function cacheReadShareOf(model: string): number {
  const k = modelKey(model);
  return Object.hasOwn(CACHE_READ_SHARE, k) ? CACHE_READ_SHARE[k]! : CACHE_READ_DEFAULT;
}

export interface CostRange {
  /** Where only a token total is known: every token priced as fresh input,
   *  an estimate and not a bound (a cache read costs a tenth of input or
   *  less, so a reading mostly of cache reads costs less; review of HB-1922).
   *  With the split, the exact cost, as `high`. */
  low: number;
  /** Where only a token total is known: every token priced as output (a long
   *  call's, on a model with a long-prompt rate), a bound. */
  high: number;
  /** True if some model's tokens couldn't be priced (unknown model). */
  partial: boolean;
}

/**
 * Estimate a dollar cost RANGE from a per-model token breakdown. OpenClaw
 * reports one combined input+output counter with no split, and in/out prices
 * differ (e.g. fable-5 is $10 in / $50 out), so an exact figure is impossible —
 * the range runs from low = all fresh input (an estimate: cache reads cost
 * less, so it is no lower bound) to high = all-output (a bound; on a model with a
 * long-prompt rate, Haiku 5.5's, at that rate's output price: any call may
 * have been a long one, HB-1922). Unknown models contribute nothing and set
 * `partial`. With the split, exact: modelOptions.priceMix, long calls (`long`)
 * at their rate.
 */
export function estimateCost(
  byModel: Array<{ model: string; tokens: number; calls?: number; input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cacheWrite1h?: number; long?: TokenParts }>,
): CostRange {
  let low = 0;
  let high = 0;
  let partial = false;
  for (const m of byModel) {
    const price = priceOf(m.model);
    if (!price) {
      if (m.tokens > 0) partial = true;
      continue;
    }
    // With the per-call split (2026-09-28) the figure is exact: input and
    // output at their prices, cache reads at a tenth of input (less on the
    // models in CACHE_READ_SHARE), cache writes at 1.25× (Anthropic's
    // 5-minute cache), those the transcripts said went to the one-hour cache
    // at 2× (HB-1978). Without it, the old bracket.
    if (typeof m.input === 'number' && typeof m.output === 'number') {
      // The same pricing as every other cost (a test holds the two tables alike).
      // A reading of one call from before the long counts is that call: its tier is in its counts (calls).
      const writes = { cacheWrite: m.cacheWrite ?? 0, ...(m.cacheWrite1h !== undefined ? { cacheWrite1h: m.cacheWrite1h } : {}) };
      const hour = oneHourWrites(writes);
      const exact = priceMix(m.model, { input: m.input, output: m.output, cacheRead: m.cacheRead ?? 0, ...writes, ...(m.long ? { long: m.long } : {}), ...(m.calls !== undefined ? { calls: m.calls } : {}) })
        ?? ((m.input + CACHE_WRITE_MULTIPLIER * (writes.cacheWrite - hour) + CACHE_WRITE_1H_MULTIPLIER * hour + cacheReadShareOf(m.model) * (m.cacheRead ?? 0)) * price[0] + m.output * price[1]) / 1e6;
      low += exact; high += exact;
      continue;
    }
    low += (m.tokens / 1e6) * price[0];
    high += (m.tokens / 1e6) * (modelOption(m.model)?.long?.output ?? price[1]);
  }
  return { low, high, partial };
}

/** A range that priced nothing because no model's price is known: shown as
 *  "no price known", never "$0.00+" (2026-09-30). */
export const pricesNothing = (c: CostRange | null | undefined): boolean => !!c && c.partial && c.high === 0;

export interface PriceRow {
  id: string;
  label: string;
  /** USD per 1M tokens. */
  input: number;
  output: number;
  cacheRead: number;
  /** A write to the 5-minute cache. */
  cacheWrite: number;
  /** A write to the one-hour cache (HB-1978). */
  cacheWrite1h: number;
  /** A cache read as a share of input (0.1, or less where Anthropic lists less). */
  cacheReadShare: number;
  legacy?: boolean;
  limited?: boolean;
  /** A call over `over` prompt tokens (cached input included) costs these instead, the whole call (Haiku 5.5's, HB-1922). */
  long?: { over: number; input: number; output: number; cacheRead: number; cacheWrite: number; cacheWrite1h: number };
}

/** The price list, current models first (the catalog's order: largest first), retired ones last. */
export function priceList(): PriceRow[] {
  const order = new Map(MODEL_CATALOG.map((m, i) => [m.id, i]));
  return Object.entries(MODEL_PRICES)
    .map(([id, [input, output]]) => {
      const opt = modelOption(id);
      const share = cacheReadShareOf(id);
      const r4 = (x: number) => Math.round(x * 10_000) / 10_000;
      return {
        id, label: opt?.label ?? id, input, output,
        cacheRead: r4(input * share), cacheWrite: r4(input * CACHE_WRITE_MULTIPLIER), cacheWrite1h: r4(input * CACHE_WRITE_1H_MULTIPLIER), cacheReadShare: share,
        ...(opt?.legacy ? { legacy: true } : {}), ...(opt?.limited ? { limited: true } : {}),
        ...(opt?.long ? { long: { over: LONG_PROMPT_TOKENS, input: opt.long.input, output: opt.long.output, cacheRead: r4(opt.long.input * share), cacheWrite: r4(opt.long.input * CACHE_WRITE_MULTIPLIER), cacheWrite1h: r4(opt.long.input * CACHE_WRITE_1H_MULTIPLIER) } } : {}),
      };
    })
    .sort((a, b) => Number(!!a.legacy) - Number(!!b.legacy) || (order.get(a.id) ?? 99) - (order.get(b.id) ?? 99));
}
