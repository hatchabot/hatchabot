import type { AIProfile, Agent } from './types.js';

/**
 * The models an agent can be moved between, with their API prices and one
 * line on what each is good for: what the management agent's model steward
 * matches an agent's work against (docs/features.md, "Right-size").
 *
 * Prices are USD per million tokens, read from Anthropic's pricing page
 * (https://platform.claude.com/docs/en/about-claude/pricing) on 2026-11-11.
 * Cache writes are 1.25× input to the 5-minute cache and 2× to the one-hour
 * one (CACHE_WRITE_5M, CACHE_WRITE_1H); cache reads are `cacheRead` × input
 * (a tenth, except where Anthropic lists less). A guard test keeps these in
 * step with pricing.ts where both price a model.
 *
 * `tier` orders capability (1 smallest). It is a coarse guide, not a
 * benchmark: within a tier the newer model is the better buy.
 *
 * Data and pure rules, so the sources, usage, lifecycle and memory features
 * read one catalog without importing each other (HB-1620: it was
 * src/orchestrator/sources/modelOptions.ts).
 */
export interface ModelOption {
  id: string;
  label: string;
  input: number;
  output: number;
  /** A cache read as a share of the input price. */
  cacheRead: number;
  tier: 1 | 2 | 3 | 4;
  note: string;
  /** Retired or superseded: not a model to move an agent TO. */
  legacy?: boolean;
  /** Offered by invitation only. */
  limited?: boolean;
  /**
   * USD per 1M tokens for a call whose prompt is over LONG_PROMPT_TOKENS, the
   * whole call (cache reads and writes at the same shares of this input
   * price); a model without it has one rate for every call (HB-1922).
   */
  long?: { input: number; output: number };
}

const TOOLS_SMALL = 'Fine for short chats and simple lookups; less reliable with many tools, long conversations or multi-step tool chains (more malformed or wrong tool calls).';

export const MODEL_CATALOG: ModelOption[] = [
  { id: 'claude-fable-5-2', label: 'Fable 5.2', input: 8, output: 40, cacheRead: 0.025, tier: 4, note: 'The largest model: long, hard, multi-step work and the most reliable tool use. Rarely worth its price for a routine agent.' },
  { id: 'claude-fable-5-1', label: 'Fable 5.1', input: 10, output: 50, cacheRead: 0.025, tier: 4, note: 'Largest-class model; Fable 5.2 is newer and costs less.' },
  { id: 'claude-fable-5', label: 'Fable 5', input: 10, output: 50, cacheRead: 0.1, tier: 4, note: 'Largest-class model; Fable 5.2 is newer, costs less and reads cache for a fortieth of the input price.' },
  { id: 'claude-mythos-5-2', label: 'Mythos 5.2', input: 8, output: 40, cacheRead: 0.025, tier: 4, limited: true, note: 'Limited availability.' },
  { id: 'claude-mythos-5-1', label: 'Mythos 5.1', input: 10, output: 50, cacheRead: 0.025, tier: 4, limited: true, note: 'Limited availability.' },
  { id: 'claude-mythos-5', label: 'Mythos 5', input: 10, output: 50, cacheRead: 0.1, tier: 4, limited: true, note: 'Invitation only (Project Glasswing). Priced like Fable.' },
  { id: 'claude-opus-5-5', label: 'Opus 5.5', input: 4, output: 20, cacheRead: 0.05, tier: 3, note: 'Frontier capability at the lowest Opus price; strong, reliable tool use over long conversations. Cheaper than every older Opus.' },
  { id: 'claude-opus-5', label: 'Opus 5', input: 5, output: 25, cacheRead: 0.1, tier: 3, note: 'Strong reasoning and tool use; Opus 5.5 is cheaper.' },
  { id: 'claude-opus-4-8', label: 'Opus 4.8', input: 5, output: 25, cacheRead: 0.1, tier: 3, note: 'Strong reasoning and tool use; Opus 5.5 is cheaper and newer.' },
  { id: 'claude-opus-4-7', label: 'Opus 4.7', input: 5, output: 25, cacheRead: 0.1, tier: 3, legacy: true, note: 'Older Opus; Opus 5.5 is cheaper and stronger.' },
  { id: 'claude-opus-4-6', label: 'Opus 4.6', input: 5, output: 25, cacheRead: 0.1, tier: 3, legacy: true, note: 'Older Opus; Opus 5.5 is cheaper and stronger.' },
  { id: 'claude-opus-4-5', label: 'Opus 4.5', input: 5, output: 25, cacheRead: 0.1, tier: 3, legacy: true, note: 'Older Opus; Opus 5.5 is cheaper and stronger.' },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', input: 2, output: 10, cacheRead: 0.05, tier: 2, note: 'The default for most agent work: good reasoning and reliable tool use at half the Opus price.' },
  { id: 'claude-sonnet-5', label: 'Sonnet 5', input: 2, output: 10, cacheRead: 0.1, tier: 2, note: 'Good reasoning and reliable tool use; Sonnet 5.5 costs the same.' },
  { id: 'claude-sonnet-4-6', label: 'Sonnet 4.6', input: 3, output: 15, cacheRead: 0.1, tier: 2, legacy: true, note: 'Older Sonnet; costs more than Sonnet 5 and 5.5.' },
  { id: 'claude-sonnet-4-5', label: 'Sonnet 4.5', input: 3, output: 15, cacheRead: 0.1, tier: 2, legacy: true, note: 'Older Sonnet; costs more than Sonnet 5 and 5.5.' },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5', input: 0.1, output: 0.5, cacheRead: 0.1, tier: 1, long: { input: 0.5, output: 2.5 }, note: 'Small and the cheapest. A call over 100,000 prompt tokens, cached input included, costs five times as much, and is priced so.' },
  { id: 'claude-haiku-4-5', label: 'Haiku 4.5', input: 1, output: 5, cacheRead: 0.1, tier: 1, note: `Small model. ${TOOLS_SMALL}` },
];

const BY_ID = new Map(MODEL_CATALOG.map((m) => [m.id, m]));

/** "anthropic/claude-haiku-4-5-20251001" → "claude-haiku-4-5": the catalog's key. */
/**
 * What a check of a model against SUBSCRIPTION_MIN_OPENCLAW read
 * (lifecycle/modelRuntime.ts): the running container, or an image (the tag
 * it asked, null = the fleet default, and the image id that tag named then,
 * when it was read). A check that asked nothing (not a Claude plan, or a
 * model with no minimum) read none, and nothing it read can change under it
 * (HB-1713 review 1).
 */
export type RuntimeRead = { kind: 'container'; generation?: string } | { kind: 'image'; image: string | null; imageId?: string };

/**
 * Where a model chosen for this agent now will run, when that is not the
 * container it runs now: a rebuild it waits for brings the model, its source
 * switch's (its new source not yet on its runtime, so a model write waits for
 * that rebuild) or the one its next start makes (`rebuildOnStart`), on its own
 * image or the fleet default (`rebuildOn`, null). `runs`: what its check says
 * of that image (subscriptionModelProblem). Undefined: no rebuild waits, and
 * the running container is what counts. Before, a model chosen while a switch
 * waited was judged against the old container, and the rebuild then landed it
 * on an image that could not run it (HB-1787).
 */
export function modelLandsOn(a: Pick<Agent, 'aiProfileId' | 'appliedProfileId' | 'rebuildOnStart' | 'image'>): { rebuildOn: string | null; runs: string } | undefined {
  const switchWaits = !!a.appliedProfileId && a.appliedProfileId !== a.aiProfileId;
  if (!switchWaits && !a.rebuildOnStart) return undefined;
  const rebuild = switchWaits ? 'the rebuild its source switch waits for' : 'the rebuild its next start makes';
  return { rebuildOn: a.image ?? null, runs: `${rebuild} lands on ${a.image ? `its image ${a.image}` : 'the fleet default image'}, which runs` };
}

export function modelKey(model: string): string {
  return model.replace(/^[a-z-]+\//, '').replace(/-\d{8}$/, '');
}

/**
 * One id per model (HB-0669): a runtime catalogues `claude-haiku-4-5` and
 * `claude-haiku-4-5-20251001`, which modelKey takes as one model, and a menu
 * offering both let a source spend two of its 16 places on it. The undated id
 * is kept where there is one, else the first dated one; the order is kept.
 */
export function foldDatedIds(ids: string[]): string[] {
  const pick = new Map<string, string>();
  for (const id of ids) {
    const k = modelKey(id);
    const had = pick.get(k);
    if (had === undefined || (had !== k && id === k)) pick.set(k, id);
  }
  const kept = new Set(pick.values());
  return ids.filter((id, i) => kept.has(id) && ids.indexOf(id) === i);
}

export function modelOption(model: string): ModelOption | undefined {
  return BY_ID.get(modelKey(model));
}

/** A model that runs on the owner's own machine: no bill, so no price is missing. */
export const LOCAL_MODEL = /^(ollama|local|lmstudio|llamacpp)\//i;

/**
 * Over this many prompt tokens (input, cache reads and cache writes) a call is
 * a long one, priced at its model's long-prompt rate when it has one
 * (ModelOption.long; Haiku 5.5's), judged per call (HB-1922).
 */
export const LONG_PROMPT_TOKENS = 100_000;

/** A cache write as a multiple of the input price: to Anthropic's 5-minute cache, and to its one-hour cache (HB-1978). */
export const CACHE_WRITE_5M = 1.25;
export const CACHE_WRITE_1H = 2;

export interface TokenParts {
  input: number; output: number; cacheRead: number;
  /** Every cache write, to either cache. */
  cacheWrite: number;
  /**
   * Of `cacheWrite`, the writes to the one-hour cache, where the transcripts
   * said (OpenClaw's `cacheWrite1h`, from Anthropic's
   * `cache_creation.ephemeral_1h_input_tokens`); the rest, or every write when
   * absent, went to the 5-minute cache (HB-1978).
   */
  cacheWrite1h?: number;
}
/**
 * A count from figures a container made or a store kept: a finite number above
 * none, else none. A numeric string is not a number, nor is a negative or NaN
 * (HB-1978 review): one malformed figure cannot take from or add to the rest.
 */
export const countOf = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : 0);
/** Of a mix's cache writes, those to the one-hour cache: never more than its writes, none when it does not say. */
export function oneHourWrites(x: Pick<TokenParts, 'cacheWrite' | 'cacheWrite1h'>): number {
  return Math.min(countOf(x.cacheWrite1h), countOf(x.cacheWrite));
}
/** A mix's cache writes in input-price tokens: the 5-minute ones at 1.25, the one-hour ones at 2. */
const writeWeight = (x: TokenParts) => { const h = oneHourWrites(x); return CACHE_WRITE_5M * ((x.cacheWrite || 0) - h) + CACHE_WRITE_1H * h; };
/** The one-hour writes of `x`, as a field to spread into a mix: none when it has none. */
const withOneHour = (h: number): { cacheWrite1h?: number } => (h > 0 ? { cacheWrite1h: h } : {});
/**
 * A model's tokens. `long`: the part of them that long calls carried (over
 * LONG_PROMPT_TOKENS), counted per call by the readers since HB-1922, for
 * every model, so a what-if on a model with a long-prompt rate prices them at
 * it too. Without it, a mix of one call (`calls: 1`, a reading or an hour
 * from before then) is that call, its tier known from its own prompt
 * (longPart); a mix of more calls, or of an unknown number, is priced at the
 * base rate: the stated estimate of a reading from before then, low on Haiku
 * 5.5's long calls.
 */
export interface TokenMix extends TokenParts { long?: TokenParts; calls?: number }

const LONG_PARTS = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;
/**
 * The part of a mix its long calls carried: its `long`; else, for one call
 * (`calls: 1`), the whole of it when its prompt is over LONG_PROMPT_TOKENS
 * (review of HB-1922: a single call's tier is in its own counts); else none.
 */
export function longPart(t: TokenMix): TokenParts | undefined {
  if (t.long) return t.long;
  // A share of a call (an hour bucket a window only partly covers) is not judged here: hourMix judges the whole bucket first.
  if (t.calls === 1 && countOf(t.input) + countOf(t.cacheRead) + countOf(t.cacheWrite) > LONG_PROMPT_TOKENS) {
    return { input: countOf(t.input), output: countOf(t.output), cacheRead: countOf(t.cacheRead), cacheWrite: countOf(t.cacheWrite), ...withOneHour(oneHourWrites(t)) };
  }
  return undefined;
}
/** The long part of a mix that a model prices apart, no more than the mix holds; undefined when it prices none apart. */
function longOf(m: ModelOption, t: TokenMix): TokenParts | undefined {
  const l = longPart(t);
  if (!m.long || !l || !(l.input + l.output + l.cacheRead + l.cacheWrite > 0)) return undefined;
  const part = Object.fromEntries(LONG_PARTS.map((k) => [k, Math.max(0, Math.min(l[k] || 0, t[k]))])) as unknown as TokenParts;
  // Its one-hour writes: no more than its writes, nor than the whole mix's.
  return { ...part, ...withOneHour(Math.min(oneHourWrites({ cacheWrite: part.cacheWrite, cacheWrite1h: l.cacheWrite1h }), oneHourWrites(t))) };
}
/**
 * A mix as counts (countOf), each long part no more than the mix's own, the
 * one-hour writes no more than the writes: what priceMix and priceParts price,
 * so a stored profile's or reading's figure that is no count (a numeric
 * string, a negative) costs nothing and takes nothing (HB-1978 review).
 */
function countsOf(t: TokenMix): TokenMix {
  const c = countOf;
  const out: TokenMix = { input: c(t.input), output: c(t.output), cacheRead: c(t.cacheRead), cacheWrite: c(t.cacheWrite), ...withOneHour(oneHourWrites(t)) };
  if (t.calls !== undefined) out.calls = t.calls;
  if (t.long && typeof t.long === 'object') {
    const l = t.long;
    out.long = { input: Math.min(c(l.input), out.input), output: Math.min(c(l.output), out.output), cacheRead: Math.min(c(l.cacheRead), out.cacheRead), cacheWrite: Math.min(c(l.cacheWrite), out.cacheWrite) };
    Object.assign(out.long, withOneHour(Math.min(oneHourWrites(l), out.long.cacheWrite, out.cacheWrite1h ?? 0)));
  }
  return out;
}
const minus = (t: TokenParts, l: TokenParts): TokenParts => ({
  ...(Object.fromEntries(LONG_PARTS.map((k) => [k, t[k] - l[k]])) as unknown as TokenParts),
  ...withOneHour(Math.max(0, oneHourWrites(t) - oneHourWrites(l))),
});

/**
 * The API price of a token mix on a model, in USD; undefined when the model
 * has no known price. Its long calls' part at the model's long-prompt rate
 * (HB-1922). The one pricing every cost in Hatchabot shares (priceParts is
 * the same, part by part; pricing.ts estimateCost uses it).
 */
export function priceMix(model: string, mix: TokenMix): number | undefined {
  const m = modelOption(model);
  if (!m) return undefined;
  const t = countsOf(mix);
  const at = (x: TokenParts, input: number, output: number) => ((x.input + writeWeight(x) + m.cacheRead * x.cacheRead) * input + x.output * output) / 1e6;
  const l = longOf(m, t);
  return l && m.long ? at(minus(t, l), m.input, m.output) + at(l, m.long.input, m.long.output) : at(t, m.input, m.output);
}

/** A cost split by what it paid for, USD. */
export interface CostParts { input: number; cacheWrite: number; cacheRead: number; output: number }
/** One model's token mix priced part by part (the same arithmetic as priceMix, long calls included); undefined when the model has no price. */
export function priceParts(model: string, mix: TokenMix): CostParts | undefined {
  const m = modelOption(model);
  if (!m) return undefined;
  const t = countsOf(mix);
  const at = (x: TokenParts, input: number, output: number): CostParts => ({ input: (x.input * input) / 1e6, cacheWrite: (writeWeight(x) * input) / 1e6, cacheRead: (m.cacheRead * x.cacheRead * input) / 1e6, output: (x.output * output) / 1e6 });
  const l = longOf(m, t);
  if (!l || !m.long) return at(t, m.input, m.output);
  const b = at(minus(t, l), m.input, m.output), x = at(l, m.long.input, m.long.output);
  return { input: b.input + x.input, cacheWrite: b.cacheWrite + x.cacheWrite, cacheRead: b.cacheRead + x.cacheRead, output: b.output + x.output };
}

/**
 * Add one mix to another, its long part too (kept only when there is one; a
 * one-call mix's, longPart, made explicit, as the sum is of more calls).
 */
export function addMix(into: TokenMix, m: TokenMix, w = 1): TokenMix {
  // A one-call mix added to: its own call's tier said first, as it is no longer one call.
  if (into.calls !== undefined) {
    const own = into.long ? undefined : longPart(into);
    if (own) into.long = { ...own };
    delete into.calls;
  }
  // Each part a count (countOf): a stored profile's string or negative adds nothing.
  for (const k of LONG_PARTS) into[k] += countOf(m[k]) * w;
  // Its one-hour writes (HB-1978), only once a mix has some.
  const add1h = (to: TokenParts, from: Pick<TokenParts, 'cacheWrite' | 'cacheWrite1h'>) => { const h = oneHourWrites(from) * w; if (h > 0) to.cacheWrite1h = (to.cacheWrite1h || 0) + h; };
  add1h(into, m);
  const l = longPart(m);
  if (l && countOf(l.input) + countOf(l.output) + countOf(l.cacheRead) + countOf(l.cacheWrite) > 0) {
    const t = (into.long ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    // No more of a part than the mix itself has of it.
    for (const k of LONG_PARTS) t[k] += Math.min(countOf(l[k]), countOf(m[k])) * w;
    add1h(t, { cacheWrite: Math.min(countOf(l.cacheWrite), countOf(m.cacheWrite)), cacheWrite1h: Math.min(oneHourWrites(l), oneHourWrites(m)) });
  }
  return into;
}

/** The models a source offers, as its owner listed them (its default first), once each. */
export function sourceModels(p: Pick<AIProfile, 'model' | 'models'>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of [p.model, ...(p.models ?? [])]) {
    if (!m) continue;
    const k = modelKey(m);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(m);
  }
  return out;
}

export interface SourceOptions {
  source: string;
  kind: 'subscription' | 'api_key';
  vendor: string;
  /** subscription: the plan pays, so prices are what the same use would cost by API (and how much of the plan it takes). */
  billing: 'plan' | 'api' | 'local';
  models: Array<{ id: string; label?: string; inUSDPerM?: number; outUSDPerM?: number; cacheReadUSDPerM?: number; tier?: number; note: string; legacy?: boolean }>;
}

/**
 * Per source the caller may use: its models with prices and a note. Only
 * what the source lists (the agent sheet's menu); set_model still checks the
 * live list when a change is proposed.
 */
export function modelOptionsFor(profiles: AIProfile[]): { sources: SourceOptions[]; notes: string[] } {
  const sources = profiles.map((p): SourceOptions => {
    const billing = p.vendor === 'local' ? 'local' : p.kind === 'subscription' ? 'plan' : 'api';
    const models = sourceModels(p).map((id): SourceOptions['models'][number] => {
      const o = modelOption(id);
      if (!o) {
        return { id, note: p.vendor === 'local' ? 'Runs on this machine: no per-token price; slower, and weaker at tool use than Claude.' : 'No price known to Hatchabot.' };
      }
      return {
        id, label: o.label, inUSDPerM: o.input, outUSDPerM: o.output, cacheReadUSDPerM: Math.round(o.input * o.cacheRead * 1000) / 1000,
        tier: o.tier, note: o.note, ...(o.legacy ? { legacy: true } : {}),
      };
    }).sort((a, b) => (b.tier ?? 0) - (a.tier ?? 0) || (b.inUSDPerM ?? 0) - (a.inUSDPerM ?? 0));
    return { source: p.name, kind: p.kind, vendor: p.vendor, billing, models };
  });
  return {
    sources,
    notes: [
      'Prices: USD per million tokens (Anthropic, read 2026-11-11). Cache writes cost 1.25x input (the 5-minute cache) or 2x (the one-hour cache).',
      'Larger models are more reliable at tool use: an agent that calls many tools per turn, or carries a long conversation, is the last to move to a smaller model.',
      'On a Claude plan nothing is billed per token: a cheaper model leaves more of the plan\'s limits for the other agents.',
    ],
  };
}
