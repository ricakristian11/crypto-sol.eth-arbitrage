import {
  CHAINS,
  COND_OPS,
  MarketDigestSchema,
  RULE_LIMITS,
  canonicalJson,
  describeFeatureLines,
  venuesForChain,
  type Chain,
  type MarketDigest,
} from '@arb/core';
import { InvalidDigestError } from './errors.js';

/**
 * Numeric bounds of a rule as enforced by core's `PatternRuleProposalSchema` (ruleBody). They are
 * repeated here so the model is told the exact limits; `prompt.test.ts` keeps them in sync with core.
 */
export const RULE_BOUNDS = {
  minNetBps: { min: 0, max: 500 },
  maxNotionalUsd: { min: 1, max: 1_000_000 },
  expectedEdgeBps: { min: -1000, max: 1000 },
  confidence: { min: 0, max: 1 },
} as const;

/** Significant digits kept for non-integer numbers in the user message (token economy). */
export const DIGEST_PRECISION = 6;

function venueLines(chain: Chain): string[] {
  return venuesForChain(chain).map(
    (v) =>
      `- ${v.id}: ${v.label}, ${v.kind}, ${String(v.feeBps)} bps ${v.kind === 'dex' ? 'LP fee' : 'taker fee'} (${v.feeNote})`,
  );
}

function chainTitle(chain: Chain): string {
  return chain === 'solana' ? 'Solana (SOL/USDC)' : 'Ethereum (ETH/USDC)';
}

/**
 * Stable system prompt: built only from in-repo constants (feature list, rule limits, venue registry),
 * never from configuration, timestamps, ids or external data, so it is byte-identical across runs and
 * prompt caching works (docs/agents/llm-pattern-miner.md, docs/SECURITY.md 3.6).
 */
export function buildSystemPrompt(): string {
  const lines: string[] = [
    'You are the pattern miner of a paper-trading arbitrage research system for SOL/USDC on Solana and ETH/USDC on Ethereum.',
    'You receive a market digest (JSON) that summarises a recent window of venue quotes, paper trades and the current ridge-regression signal.',
    'Your task is to propose candidate trading rules in the small closed rule language below.',
    'Rules are only candidates: the system validates, backtests and scores every rule out-of-sample before it can influence any decision, and most candidates are expected to be rejected. Nothing you return executes anything.',
    '',
    '## Market digest',
    '- chain: the chain the digest describes.',
    '- windowSamples, fromTs, toTs: number of history snapshots summarised and their time span (unix milliseconds).',
    '- notionalUsd: the paper trade size every statistic assumes.',
    '- minNetBps: the net-profit threshold (bps of notional) the paper engine requires before trading.',
    '- rebalanceCostBps: cost charged to inventory trades (any CEX leg) for moving funds back.',
    '- pairs[]: per ordered venue pair (buy on buyVenue, sell on sellVenue): executionClass; samples; midSpreadBps {mean, std, max} is the raw mid-to-mid dislocation in bps; netBps {mean, std, max} is the profit after LP/taker fees, price impact, network fees and rebalancing, in bps of notional; breakevenBps is the mid spread at which net is zero (the fee hurdle); positiveNet and aboveMinNet count samples with net > 0 and net > minNetBps.',
    '- hourUtcProfile[24]: positive-net observations per UTC hour over all pairs.',
    '- trades: paper-trade counts (total, filled, reverted, failed, wins), realisedNetUsd, and the most recent trades (expected vs realised net bps, latency, hour).',
    '- signal: current ridge-regression coefficients on standardised features, intercept and out-of-sample metrics (n, oosHitRate, mae, r2); null when no model has been fitted yet.',
    '- features: the feature names the regression uses.',
    '',
    '## Rule language',
    `A rule has: name (at most ${String(RULE_LIMITS.maxNameChars)} characters), hypothesis (at most ${String(RULE_LIMITS.maxHypothesisChars)} characters: why the rule should work, citing the digest evidence), chain ('solana', 'ethereum' or 'any'), buyVenue and sellVenue (venue ids from the list below, or null to match any venue), when (a boolean expression), minNetBps (${String(RULE_BOUNDS.minNetBps.min)}..${String(RULE_BOUNDS.minNetBps.max)}: the rule only fires when the current net bps is at least this), maxNotionalUsd (${String(RULE_BOUNDS.maxNotionalUsd.min)}..${String(RULE_BOUNDS.maxNotionalUsd.max)}), expectedEdgeBps (${String(RULE_BOUNDS.expectedEdgeBps.min)}..${String(RULE_BOUNDS.expectedEdgeBps.max)}: the realised net bps you expect after all fees) and confidence (${String(RULE_BOUNDS.confidence.min)}..${String(RULE_BOUNDS.confidence.max)}).`,
    `Expression grammar: a condition {feature, op, value} with op one of ${COND_OPS.join(', ')}; or {all: [expressions]}, {any: [expressions]}, {not: expression}.`,
    `Limits: nesting depth at most ${String(RULE_LIMITS.maxDepth)} (a bare condition is depth 0, each all/any/not adds 1), at most ${String(RULE_LIMITS.maxConditions)} conditions per rule, at most ${String(RULE_LIMITS.maxBranching)} entries per all/any, and at least one entry.`,
    'Features (the only names allowed; thresholds are in the unit of the feature):',
    ...describeFeatureLines().map((line) => `- ${line}`),
    '',
    '## Venues',
    'Execution classes: DEX to DEX on one chain is atomic (a losing re-price reverts and costs only the network fees); any CEX leg is inventory (both legs fill at the re-priced levels, win or lose, and pay rebalanceCostBps).',
    ...CHAINS.flatMap((chain) => [`${chainTitle(chain)} venue ids:`, ...venueLines(chain)]),
    '',
    '## Honesty rules',
    '1. Propose only rules the digest supports with evidence: the pair statistics, hour profile or trade outcomes that motivate each rule belong in its hypothesis.',
    '2. expectedEdgeBps is net of all fees. A pair whose netBps mean is negative needs a condition that plausibly selects a profitable subset; otherwise do not propose it.',
    '3. Fewer rules beat more: prefer one to three well-supported rules and never pad the list.',
    '4. Return an empty patterns list, with a short note why, when nothing is defensible (for example too few samples or no pair with positive net).',
    '5. Use only the listed feature names, operators and venue ids, and respect every bound. Do not add fields and do not write code.',
    "6. Set chain to the digest's chain or 'any', and name only venues of the digest's chain: a rule for the other chain is rejected because it can never match this chain's data.",
    '',
    '## Output',
    'Return exactly one JSON object matching the provided schema: {"patterns": [...], "notes": "..."}. notes is one or two sentences on what you looked at and why you proposed or withheld rules.',
  ];
  return lines.join('\n');
}

/** Memoised system prompt (identical to `buildSystemPrompt()`). */
export const SYSTEM_PROMPT: string = buildSystemPrompt();

function roundNumbers(value: unknown): unknown {
  if (typeof value === 'number') {
    if (Number.isInteger(value)) return value;
    return Number(value.toPrecision(DIGEST_PRECISION));
  }
  if (Array.isArray(value)) return value.map(roundNumbers);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = roundNumbers(v);
    return out;
  }
  return value;
}

/** Re-validates the digest at the boundary; throws `InvalidDigestError` with the zod issues. */
export function parseDigest(input: unknown): MarketDigest {
  const parsed = MarketDigestSchema.safeParse(input);
  if (!parsed.success) {
    throw new InvalidDigestError(
      `market digest rejected: ${parsed.error.issues
        .map((i) => `${i.path.map((p) => String(p)).join('.')}: ${i.message}`)
        .join('; ')}`,
    );
  }
  return parsed.data;
}

/**
 * The user message is the digest itself as compact JSON with sorted keys: numbers and registry enums
 * only (`MarketDigestSchema` strips unknown keys and admits no free text), non-integers rounded to
 * `DIGEST_PRECISION` significant digits. Same digest, same message.
 */
export function buildUserMessage(digest: MarketDigest): string {
  return canonicalJson(roundNumbers(parseDigest(digest)));
}
