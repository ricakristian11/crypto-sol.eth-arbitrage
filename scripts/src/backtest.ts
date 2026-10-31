/**
 * Backtest / validation CLI (ARCHITECTURE §3.5, §3.8, §10, §11 row 2).
 *
 * Runs `runSimulatedSession` from @arb/core for every chain × seed, scores the regression gate with
 * the execution-aware and the raw backtest on the recorded snapshots, and renders a Markdown report
 * (optionally `docs/VALIDATION.md`) plus a zod-validated JSON file. Pure functions are exported so the
 * test can drive the whole pipeline without spawning a process; `main` runs only when this file is
 * the entry point.
 *
 *   pnpm backtest -- --chain both --seeds 42,7,123,2024,1,99 --minutes 120 --write-docs
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CORE_VERSION,
  DEFAULT_LR_THRESHOLD_BPS,
  DEFAULT_PAPER_CHAIN_CONFIG,
  backtest,
  profileFor,
  runSimulatedSession,
  type BacktestResult,
  type Chain,
  type ChainProfile,
  type OpportunitySnapshot,
  type SessionResult,
} from '@arb/core';
import { z } from 'zod';

// ---------------------------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------------------------

/** The six seeds that tuned the paper defaults (core sim/venueProfiles.ts, sim/session.test.ts). */
export const DEFAULT_SEEDS: readonly number[] = [42, 7, 123, 2024, 1, 99];
/** The published Solana win-rate band (ARCHITECTURE §3.5). */
export const SOLANA_WIN_BAND = [0.5, 0.65] as const;
/** Mirrors the session: an opportunity trades when it clears minNetBps and the regression threshold. */
export const DEFAULT_MIN_NET_BPS = 5;

export class UsageError extends Error {
  override readonly name = 'UsageError';
}

const seedList = z
  .union([z.string(), z.array(z.number())])
  .transform((v, ctx) => {
    const parts = Array.isArray(v) ? v : v.split(',').map((s) => s.trim());
    const seeds: number[] = [];
    for (const p of parts) {
      const n = typeof p === 'number' ? p : Number(p);
      if (p === '' || !Number.isInteger(n) || n < 0) {
        ctx.addIssue({ code: 'custom', message: `invalid seed "${String(p)}"` });
        return z.NEVER;
      }
      seeds.push(n);
    }
    return seeds;
  })
  .pipe(z.array(z.number().int().nonnegative()).min(1).max(64));

export const BacktestArgsSchema = z
  .object({
    chain: z.enum(['solana', 'ethereum', 'both']).default('both'),
    seeds: seedList.default([...DEFAULT_SEEDS]),
    minutes: z.coerce
      .number()
      .int()
      .positive()
      .max(24 * 60)
      .default(120),
    tickMs: z.coerce.number().int().min(100).max(60_000).default(1_000),
    notional: z.coerce.number().positive().max(1_000_000).default(1_000),
    out: z.string().min(1).optional(),
    json: z.string().min(1).optional(),
    writeDocs: z.boolean().default(false),
    assert: z.boolean().default(true),
    help: z.boolean().default(false),
  })
  .strict();
export type BacktestArgs = z.output<typeof BacktestArgsSchema>;

const VALUE_FLAGS: Readonly<Record<string, keyof z.input<typeof BacktestArgsSchema>>> = {
  '--chain': 'chain',
  '--seeds': 'seeds',
  '--seed': 'seeds',
  '--minutes': 'minutes',
  '--tick-ms': 'tickMs',
  '--notional': 'notional',
  '--out': 'out',
  '--json': 'json',
};

const BOOL_FLAGS: Readonly<
  Record<string, { key: keyof z.input<typeof BacktestArgsSchema>; value: boolean }>
> = {
  '--write-docs': { key: 'writeDocs', value: true },
  '--no-assert': { key: 'assert', value: false },
  '--help': { key: 'help', value: true },
  '-h': { key: 'help', value: true },
};

export const USAGE = `Usage: pnpm backtest -- [options]

  --chain solana|ethereum|both   chains to simulate (default both)
  --seeds ${DEFAULT_SEEDS.join(',')}     comma-separated PRNG seeds (default; --seed is an alias)
  --minutes 120                  simulated minutes per run (default 120)
  --tick-ms 1000                 simulator tick in ms (default 1000)
  --notional 1000                USD per opportunity (default 1000)
  --out <path>                   write the Markdown report here
  --json <path>                  write the machine-readable results here
  --write-docs                   write the report to docs/VALIDATION.md at the repo root
  --no-assert                    do not fail when the Solana mean win rate leaves [${SOLANA_WIN_BAND.join(', ')}]
  -h, --help                     show this help

Exit codes: 0 ok, 1 Solana win rate outside the published band, 2 usage error.`;

/** Hand-rolled `--flag value` / `--flag=value` parsing, then zod. Throws UsageError. */
export function parseBacktestArgs(argv: readonly string[]): BacktestArgs {
  const raw: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? '';
    // `pnpm backtest -- --flag` forwards the bare `--` into argv under pnpm 10; it carries no meaning here.
    if (token === '--') continue;
    const eq = token.indexOf('=');
    const flag = eq === -1 ? token : token.slice(0, eq);
    const inlineValue = eq === -1 ? undefined : token.slice(eq + 1);
    const bool = BOOL_FLAGS[flag];
    if (bool !== undefined) {
      if (inlineValue !== undefined) throw new UsageError(`${flag} does not take a value`);
      raw[bool.key] = bool.value;
      continue;
    }
    const key = VALUE_FLAGS[flag];
    if (key === undefined) throw new UsageError(`unknown option "${token}"\n\n${USAGE}`);
    const value = inlineValue ?? argv[i + 1];
    if (value === undefined || (inlineValue === undefined && value.startsWith('--'))) {
      throw new UsageError(`${flag} needs a value`);
    }
    if (inlineValue === undefined) i += 1;
    raw[key] = value;
  }
  const parsed = BacktestArgsSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((is) => `  ${is.path.join('.') || '(args)'}: ${is.message}`)
      .join('\n');
    throw new UsageError(`invalid arguments:\n${issues}\n\n${USAGE}`);
  }
  return parsed.data;
}

// ---------------------------------------------------------------------------------------------
// Results (zod first so the JSON file is validated by the same schema the test uses)
// ---------------------------------------------------------------------------------------------

const finite = z.number().refine(Number.isFinite, { message: 'must be finite' });
const count = z.number().int().nonnegative();

export const BacktestScoreSchema = z.object({
  n: count,
  hitRate: finite,
  avgNetBps: finite,
  totalNetUsd: finite,
  maxDrawdownUsd: finite,
});

export const SeedRunSchema = z.object({
  chain: z.enum(['solana', 'ethereum']),
  seed: count,
  ticks: count,
  opportunitiesConsidered: count,
  trades: count,
  filled: count,
  reverted: count,
  failed: count,
  winRate: finite,
  /** Win rate over filled trades only (reverts and failed fills excluded). */
  filledWinRate: finite,
  failRate: finite,
  /** Realised trading PnL: what the strategy earned, excluding inventory mark-to-market. */
  pnlUsd: finite,
  maxDrawdownUsd: finite,
  avgNetBps: finite,
  regression: z.object({ n: count, oosHitRate: finite, mae: finite, r2: finite }),
  /** The session's regression gate replayed over its recorded snapshots. */
  lrGate: z.object({
    snapshots: count,
    executionAware: BacktestScoreSchema,
    raw: BacktestScoreSchema,
  }),
});
export type SeedRun = z.output<typeof SeedRunSchema>;

export const METRIC_KEYS = [
  'trades',
  'filled',
  'reverted',
  'failed',
  'winRate',
  'filledWinRate',
  'failRate',
  'pnlUsd',
  'maxDrawdownUsd',
  'avgNetBps',
  'oosHitRate',
  'oosMae',
  'oosR2',
  'oosN',
  'execHitRate',
  'execAvgNetBps',
  'rawHitRate',
  'rawAvgNetBps',
] as const;
export type MetricKey = (typeof METRIC_KEYS)[number];

const statsRow = z.record(z.enum(METRIC_KEYS), finite);

export const PaperChainSummarySchema = z.object({
  latencyMs: count,
  fillFailureProb: finite,
  fillFailureSlopePerBps: finite,
  maxFillFailureProb: finite,
});

export const ProfileSummarySchema = z.object({
  initialPriceUsd: finite,
  calmVolBpsPerSqrtSec: finite,
  volatileVolBpsPerSqrtSec: finite,
  dislocationsPerMinute: finite,
  dislocationMinBps: finite,
  dislocationMaxBps: finite,
  dislocationTailMaxBps: finite,
  halfLifeMinSec: finite,
  halfLifeMaxSec: finite,
  dexUpdateIntervalMs: finite,
  feeModel: z.string(),
  venues: z.array(z.string()),
});

export const ChainReportSchema = z.object({
  chain: z.enum(['solana', 'ethereum']),
  runs: z.array(SeedRunSchema).min(1),
  mean: statsRow,
  min: statsRow,
  max: statsRow,
  paper: PaperChainSummarySchema,
  profile: ProfileSummarySchema,
});
export type ChainReport = z.output<typeof ChainReportSchema>;

export const ValidationParamsSchema = z.object({
  chains: z.array(z.enum(['solana', 'ethereum'])).min(1),
  seeds: z.array(count).min(1),
  minutes: count,
  tickMs: count,
  ticks: count,
  notionalUsd: finite,
  minNetBps: finite,
  lrThresholdBps: finite,
  gateMode: z.literal('lr'),
});

export const ValidationResultSchema = z.object({
  generatedAt: z.string(),
  coreVersion: z.string(),
  params: ValidationParamsSchema,
  chains: z.array(ChainReportSchema).min(1),
  solanaBand: z.tuple([finite, finite]),
  /** The CLI's exit criterion: present only when Solana was simulated. */
  solanaAssertion: z.object({ meanWinRate: finite, inBand: z.boolean() }).nullable(),
});
export type ValidationResult = z.output<typeof ValidationResultSchema>;

// ---------------------------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------------------------

export interface RunOptions {
  chains: readonly Chain[];
  seeds: readonly number[];
  minutes: number;
  tickMs: number;
  notionalUsd: number;
  /** Progress callback (one line per completed run). */
  onProgress?: (line: string) => void;
}

function score(result: BacktestResult): z.output<typeof BacktestScoreSchema> {
  return {
    n: result.n,
    hitRate: result.hitRate,
    avgNetBps: result.avgNetBps,
    totalNetUsd: result.totalNetUsd,
    maxDrawdownUsd: result.maxDrawdownUsd,
  };
}

/** Collapses one session into the numbers the report shows. */
export function summarizeSession(r: SessionResult, notionalUsd: number): SeedRun {
  const filledTrades = r.trades.filter((t) => t.status === 'filled');
  const reverted = r.trades.filter((t) => t.status === 'reverted').length;
  const failed = r.trades.filter((t) => t.status === 'failed').length;
  const filledWins = filledTrades.filter((t) => t.realizedNetUsd > 0).length;
  const gate = (s: OpportunitySnapshot): boolean =>
    s.netBps > DEFAULT_MIN_NET_BPS && s.features.lr_pred_bps > DEFAULT_LR_THRESHOLD_BPS;
  const executionAware = backtest(r.snapshots, gate, {
    notionalUsd,
    execution: { chain: DEFAULT_PAPER_CHAIN_CONFIG[r.chain] },
  });
  const raw = backtest(r.snapshots, gate, { notionalUsd });
  const m = r.state.metrics;
  return {
    chain: r.chain,
    seed: r.seed,
    ticks: r.ticks,
    opportunitiesConsidered: r.opportunitiesConsidered,
    trades: m.trades,
    filled: filledTrades.length,
    reverted,
    failed,
    winRate: m.winRate,
    filledWinRate: filledTrades.length === 0 ? 0 : filledWins / filledTrades.length,
    failRate: m.trades === 0 ? 0 : failed / m.trades,
    pnlUsd: r.state.realizedPnlUsd,
    maxDrawdownUsd: m.maxDrawdownUsd,
    avgNetBps: m.avgNetBps,
    regression: { ...r.signal },
    lrGate: {
      snapshots: r.snapshots.length,
      executionAware: score(executionAware),
      raw: score(raw),
    },
  };
}

export function metric(run: SeedRun, key: MetricKey): number {
  switch (key) {
    case 'trades':
      return run.trades;
    case 'filled':
      return run.filled;
    case 'reverted':
      return run.reverted;
    case 'failed':
      return run.failed;
    case 'winRate':
      return run.winRate;
    case 'filledWinRate':
      return run.filledWinRate;
    case 'failRate':
      return run.failRate;
    case 'pnlUsd':
      return run.pnlUsd;
    case 'maxDrawdownUsd':
      return run.maxDrawdownUsd;
    case 'avgNetBps':
      return run.avgNetBps;
    case 'oosHitRate':
      return run.regression.oosHitRate;
    case 'oosMae':
      return run.regression.mae;
    case 'oosR2':
      return run.regression.r2;
    case 'oosN':
      return run.regression.n;
    case 'execHitRate':
      return run.lrGate.executionAware.hitRate;
    case 'execAvgNetBps':
      return run.lrGate.executionAware.avgNetBps;
    case 'rawHitRate':
      return run.lrGate.raw.hitRate;
    case 'rawAvgNetBps':
      return run.lrGate.raw.avgNetBps;
  }
}

function aggregate(
  runs: readonly SeedRun[],
  fold: (values: readonly number[]) => number,
): Record<MetricKey, number> {
  const out = {} as Record<MetricKey, number>;
  for (const key of METRIC_KEYS) out[key] = fold(runs.map((r) => metric(r, key)));
  return out;
}

const mean = (xs: readonly number[]): number =>
  xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;

export function profileSummary(profile: ChainProfile): z.output<typeof ProfileSummarySchema> {
  const fee =
    profile.fee.kind === 'solana'
      ? `priority fee log-OU around ${String(profile.fee.cuPriceMeanMicroLamports)} µ-lamports/CU, spikes ×${String(profile.fee.spikeMultiplier)}`
      : `base fee log-OU around ${String(profile.fee.baseFeeMeanGwei)} gwei (${String(profile.fee.baseFeeMinGwei)}–${String(profile.fee.baseFeeMaxGwei)}), tip ${String(profile.fee.priorityFeeGwei)} gwei, spikes ×${String(profile.fee.spikeMultiplier)}`;
  return {
    initialPriceUsd: profile.initialPriceUsd,
    calmVolBpsPerSqrtSec: profile.regime.calmVolBpsPerSqrtSec,
    volatileVolBpsPerSqrtSec: profile.regime.volatileVolBpsPerSqrtSec,
    dislocationsPerMinute: profile.dislocation.ratePerSec * 60,
    dislocationMinBps: profile.dislocation.minBps,
    dislocationMaxBps: profile.dislocation.maxBps,
    dislocationTailMaxBps: profile.dislocation.tailMaxBps,
    halfLifeMinSec: profile.dislocation.halfLifeMinSec,
    halfLifeMaxSec: profile.dislocation.halfLifeMaxSec,
    dexUpdateIntervalMs: profile.dexUpdateIntervalMs,
    feeModel: fee,
    venues: Object.keys(profile.venues),
  };
}

export function ticksFor(minutes: number, tickMs: number): number {
  return Math.max(1, Math.round((minutes * 60_000) / tickMs));
}

/** Runs every chain × seed and aggregates. Deterministic for the given seeds. */
export function runValidation(opts: RunOptions): ValidationResult {
  const ticks = ticksFor(opts.minutes, opts.tickMs);
  const chains: ChainReport[] = [];
  for (const chain of opts.chains) {
    const runs: SeedRun[] = [];
    for (const seed of opts.seeds) {
      const session = runSimulatedSession({
        chain,
        seed,
        ticks,
        tickMs: opts.tickMs,
        notionalUsd: opts.notionalUsd,
        minNetBps: DEFAULT_MIN_NET_BPS,
        lrThresholdBps: DEFAULT_LR_THRESHOLD_BPS,
        mode: 'lr',
        keepSnapshots: true,
      });
      const run = summarizeSession(session, opts.notionalUsd);
      runs.push(run);
      opts.onProgress?.(
        `${chain} seed ${String(seed)}: ${String(run.trades)} trades, win rate ${run.winRate.toFixed(3)}, realised ${fmtUsd(run.pnlUsd)}`,
      );
    }
    const paper = DEFAULT_PAPER_CHAIN_CONFIG[chain];
    chains.push({
      chain,
      runs,
      mean: aggregate(runs, mean),
      min: aggregate(runs, (xs) => Math.min(...xs)),
      max: aggregate(runs, (xs) => Math.max(...xs)),
      paper: {
        latencyMs: paper.latencyMs,
        fillFailureProb: paper.fillFailureProb,
        fillFailureSlopePerBps: paper.fillFailureSlopePerBps,
        maxFillFailureProb: paper.maxFillFailureProb,
      },
      profile: profileSummary(profileFor(chain)),
    });
  }
  const solana = chains.find((c) => c.chain === 'solana');
  const solanaAssertion =
    solana === undefined
      ? null
      : {
          meanWinRate: solana.mean.winRate,
          inBand:
            solana.mean.winRate >= SOLANA_WIN_BAND[0] && solana.mean.winRate <= SOLANA_WIN_BAND[1],
        };
  return ValidationResultSchema.parse({
    generatedAt: new Date().toISOString(),
    coreVersion: `@arb/core ${CORE_VERSION}`,
    params: {
      chains: [...opts.chains],
      seeds: [...opts.seeds],
      minutes: opts.minutes,
      tickMs: opts.tickMs,
      ticks,
      notionalUsd: opts.notionalUsd,
      minNetBps: DEFAULT_MIN_NET_BPS,
      lrThresholdBps: DEFAULT_LR_THRESHOLD_BPS,
      gateMode: 'lr',
    },
    chains,
    solanaBand: [...SOLANA_WIN_BAND],
    solanaAssertion,
  });
}

// ---------------------------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------------------------

export const REPORT_SECTIONS = [
  '## Purpose and caveats',
  '## Parameters',
  '## Solana',
  '## Ethereum',
  '## What would change with live data',
  '## Reproduction',
] as const;

const fmtPct = (v: number): string => `${(v * 100).toFixed(1)} %`;
const fmtUsd = (v: number): string => `${v < 0 ? '−' : '+'}$${Math.abs(v).toFixed(2)}`;
const fmtBps = (v: number): string => `${v < 0 ? '−' : ''}${Math.abs(v).toFixed(2)}`;
const fmtNum = (v: number, digits = 0): string => v.toFixed(digits);
const fmtInt = (v: number): string => (Number.isInteger(v) ? String(v) : v.toFixed(1));
const chainLabel = (chain: Chain): string => (chain === 'solana' ? 'Solana' : 'Ethereum');

interface Column {
  header: string;
  key: MetricKey;
  fmt: (v: number) => string;
}

const PAPER_COLUMNS: readonly Column[] = [
  { header: 'trades', key: 'trades', fmt: fmtInt },
  { header: 'filled', key: 'filled', fmt: fmtInt },
  { header: 'reverted', key: 'reverted', fmt: fmtInt },
  { header: 'failed', key: 'failed', fmt: fmtInt },
  { header: 'win rate', key: 'winRate', fmt: fmtPct },
  { header: 'filled-only win', key: 'filledWinRate', fmt: fmtPct },
  { header: 'fail rate', key: 'failRate', fmt: fmtPct },
  { header: 'realised PnL', key: 'pnlUsd', fmt: fmtUsd },
  { header: 'max drawdown', key: 'maxDrawdownUsd', fmt: (v) => `$${v.toFixed(2)}` },
  { header: 'avg net bps', key: 'avgNetBps', fmt: fmtBps },
];

const SIGNAL_COLUMNS: readonly Column[] = [
  { header: 'OOS n', key: 'oosN', fmt: fmtInt },
  { header: 'OOS hit rate', key: 'oosHitRate', fmt: fmtPct },
  { header: 'MAE (bps)', key: 'oosMae', fmt: (v) => fmtNum(v, 2) },
  { header: 'R²', key: 'oosR2', fmt: (v) => fmtNum(v, 3) },
  { header: 'exec-aware hit', key: 'execHitRate', fmt: fmtPct },
  { header: 'exec-aware avg bps', key: 'execAvgNetBps', fmt: fmtBps },
  { header: 'raw hit', key: 'rawHitRate', fmt: fmtPct },
  { header: 'raw avg bps', key: 'rawAvgNetBps', fmt: fmtBps },
];

type Align = 'left' | 'right';

const width = (s: string): number => [...s].length;

/**
 * A GitHub-flavoured Markdown table laid out the way prettier prints one (every cell padded to the
 * column width, `---` / `--:` separators of that width), so the generated report passes the
 * repository's `prettier --check` without a post-processing step.
 */
export function markdownTable(
  header: readonly string[],
  align: readonly Align[],
  rows: readonly (readonly string[])[],
): string {
  const widths = header.map((h, i) => Math.max(3, width(h), ...rows.map((r) => width(r[i] ?? ''))));
  const pad = (cell: string, i: number): string => {
    const w = widths[i] ?? 3;
    const fill = ' '.repeat(Math.max(0, w - width(cell)));
    return align[i] === 'right' ? `${fill}${cell}` : `${cell}${fill}`;
  };
  const line = (cells: readonly string[]): string =>
    `| ${cells.map((c, i) => pad(c, i)).join(' | ')} |`;
  const sep = `| ${widths.map((w, i) => (align[i] === 'right' ? `${'-'.repeat(w - 1)}:` : '-'.repeat(w))).join(' | ')} |`;
  return [line(header), sep, ...rows.map(line)].join('\n');
}

function table(report: ChainReport, columns: readonly Column[]): string {
  const header = ['seed', ...columns.map((c) => c.header)];
  const align: Align[] = ['left', ...columns.map((): Align => 'right')];
  const rows = report.runs.map((run) => [
    String(run.seed),
    ...columns.map((c) => c.fmt(metric(run, c.key))),
  ]);
  const agg = (label: string, stats: Record<MetricKey, number>): string[] => [
    `**${label}**`,
    ...columns.map((c) => c.fmt(stats[c.key])),
  ];
  return markdownTable(header, align, [
    ...rows,
    agg('mean', report.mean),
    agg('min', report.min),
    agg('max', report.max),
  ]);
}

/**
 * Interpretation written from the numbers: every sentence is chosen by a condition on the aggregate,
 * so a re-run with different results produces a different paragraph rather than stale prose.
 */
export function interpret(report: ChainReport, minutes: number): string {
  const { mean, min, max, paper, runs } = report;
  const label = chainLabel(report.chain);
  const seeds = runs.length;
  const sentences: string[] = [];

  sentences.push(
    `Over ${String(seeds)} seed${seeds === 1 ? '' : 's'} of ${String(minutes)} simulated minutes, ${label} took ${fmtInt(min.trades)}–${fmtInt(max.trades)} paper trades per run with a mean win rate of ${fmtPct(mean.winRate)} (range ${fmtPct(min.winRate)}–${fmtPct(max.winRate)}) and a mean realised PnL of ${fmtUsd(mean.pnlUsd)} (${fmtUsd(min.pnlUsd)}…${fmtUsd(max.pnlUsd)}).`,
  );

  if (mean.trades === 0) {
    sentences.push(
      'No trade was taken in any run (the session was too short for the regression gate to see an opportunity), so every statistic below is zero by construction and this report proves nothing.',
    );
    return sentences.join(' ');
  }

  if (report.chain === 'solana') {
    const inBand = mean.winRate >= SOLANA_WIN_BAND[0] && mean.winRate <= SOLANA_WIN_BAND[1];
    sentences.push(
      inBand
        ? `The mean sits inside the published ${fmtPct(SOLANA_WIN_BAND[0])}–${fmtPct(SOLANA_WIN_BAND[1])} band.`
        : `The mean is ${mean.winRate < SOLANA_WIN_BAND[0] ? 'below' : 'above'} the published ${fmtPct(SOLANA_WIN_BAND[0])}–${fmtPct(SOLANA_WIN_BAND[1])} band, so either the fill-failure defaults or the simulator profile drifted and should be re-tuned before this report is published.`,
    );
  }

  if (mean.filledWinRate >= 0.9) {
    // A win is a filled trade with positive net, so win rate = (filled / trades) × filled-only win rate,
    // and filled / trades = 1 − fail rate − revert share. Spelling the identity out with the revert
    // share keeps the derived figure equal to the reported mean instead of a few points above it.
    const revertShare = mean.reverted / mean.trades;
    sentences.push(
      `Filled trades won ${fmtPct(mean.filledWinRate)} of the time: ${String(paper.latencyMs)} ms of latency rarely erases a dislocation that decays over seconds, so the win rate is essentially (1 − fail rate − revert share) × filled-only win rate = (1 − ${fmtPct(mean.failRate)} − ${fmtPct(revertShare)}) × ${fmtPct(mean.filledWinRate)} = ${fmtPct((1 - mean.failRate - revertShare) * mean.filledWinRate)}, i.e. a statement about the fill-failure parameter (base ${String(paper.fillFailureProb)}, +${String(paper.fillFailureSlopePerBps)} per bps, cap ${String(paper.maxFillFailureProb)}) rather than about the gate.`,
    );
  } else if (mean.filledWinRate >= 0.6) {
    sentences.push(
      `Filled trades won ${fmtPct(mean.filledWinRate)} of the time, so adverse re-pricing over ${String(paper.latencyMs)} ms costs a visible share of the edge on top of the ${fmtPct(mean.failRate)} of sends that failed outright.`,
    );
  } else {
    sentences.push(
      `Even filled trades won only ${fmtPct(mean.filledWinRate)} of the time: re-pricing both legs ${String(paper.latencyMs)} ms later is where the edge disappears, and ${fmtPct(mean.failRate)} of sends failed outright on top of that (fill-failure base ${String(paper.fillFailureProb)}, +${String(paper.fillFailureSlopePerBps)} per bps, cap ${String(paper.maxFillFailureProb)}).`,
    );
  }

  if (mean.reverted > 0) {
    sentences.push(
      `${fmtInt(mean.reverted)} trade${mean.reverted === 1 ? '' : 's'} per run reverted (atomic DEX→DEX legs whose re-priced net was ≤ 0, costing network fees only).`,
    );
  }

  const execVsRaw = mean.rawHitRate - mean.execHitRate;
  sentences.push(
    `Replaying the regression gate over the recorded snapshots, the execution-aware backtest reports a ${fmtPct(mean.execHitRate)} hit rate and ${fmtBps(mean.execAvgNetBps)} bps per trade, against ${fmtPct(mean.rawHitRate)} and ${fmtBps(mean.rawAvgNetBps)} bps for the raw re-priced score: ${
      execVsRaw >= 0.2
        ? `the raw score overstates the hit rate by ${fmtNum(execVsRaw * 100, 0)} points, which is why rule activation uses the execution-aware scorer`
        : `the two agree within ${fmtNum(Math.abs(execVsRaw) * 100, 0)} points on this chain`
    }.`,
  );
  const gap = Math.abs(mean.execHitRate - mean.winRate);
  sentences.push(
    gap < 0.1
      ? `The execution-aware hit rate is within ${fmtNum(gap * 100, 1)} points of the paper win rate, so the backtest scorer and the paper engine tell the same story.`
      : `The execution-aware hit rate differs from the paper win rate by ${fmtNum(gap * 100, 1)} points; the engine additionally enforces one in-flight execution per pair and per-venue funding, which explains part of the gap.`,
  );

  sentences.push(
    mean.oosHitRate >= 0.7
      ? `The walk-forward ridge model predicted the sign of the realised net ${fmtPct(mean.oosHitRate)} of the time out-of-sample (MAE ${fmtNum(mean.oosMae, 1)} bps, R² ${fmtNum(mean.oosR2, 2)}, n ≈ ${fmtInt(mean.oosN)}), ${mean.oosR2 > 0 ? 'with a positive R²' : 'although the negative R² shows the magnitude is not well explained'}.`
      : `The walk-forward ridge model predicted the sign of the realised net only ${fmtPct(mean.oosHitRate)} of the time out-of-sample (MAE ${fmtNum(mean.oosMae, 1)} bps, R² ${fmtNum(mean.oosR2, 2)}), so the gate adds little here.`,
  );

  sentences.push(
    mean.pnlUsd > 0
      ? `Net of everything the paper searcher is profitable on ${label}, with a mean maximum drawdown of $${fmtNum(mean.maxDrawdownUsd, 2)}.`
      : `Net of everything the paper searcher loses money on ${label} (mean maximum drawdown $${fmtNum(mean.maxDrawdownUsd, 2)}); this is the honest outcome for a non-integrated searcher and is shown rather than tuned away.`,
  );
  return sentences.join(' ');
}

function paramsTable(result: ValidationResult): string {
  const p = result.params;
  const rows: [string, string][] = [
    ['chains', p.chains.map(chainLabel).join(', ')],
    ['seeds', p.seeds.join(', ')],
    ['simulated minutes per run', String(p.minutes)],
    ['tick', `${String(p.tickMs)} ms (${String(p.ticks)} ticks per run)`],
    ['notional per opportunity', `$${String(p.notionalUsd)}`],
    ['minNetBps (opportunity filter)', String(p.minNetBps)],
    [
      'regression gate',
      `lr_pred_bps > ${String(p.lrThresholdBps)} (mode \`${p.gateMode}\`, walk-forward ridge, λ = 1, refit every 10, window 500)`,
    ],
    ['data', 'deterministic market simulator (`@arb/core` sim); no live feed, no replay'],
  ];
  for (const c of result.chains) {
    rows.push([
      `${chainLabel(c.chain)} paper config`,
      `latency ${String(c.paper.latencyMs)} ms; fill failure base ${String(c.paper.fillFailureProb)}, +${String(c.paper.fillFailureSlopePerBps)} per bps of expected net, cap ${String(c.paper.maxFillFailureProb)}`,
    ]);
    const pr = c.profile;
    rows.push([
      `${chainLabel(c.chain)} simulator profile`,
      `start $${String(pr.initialPriceUsd)}; vol ${String(pr.calmVolBpsPerSqrtSec)} / ${String(pr.volatileVolBpsPerSqrtSec)} bps/√s (calm / volatile); dislocations ${fmtNum(pr.dislocationsPerMinute, 1)}/min of ${String(pr.dislocationMinBps)}–${String(pr.dislocationMaxBps)} bps (tail to ${String(pr.dislocationTailMaxBps)}), half-life ${String(pr.halfLifeMinSec)}–${String(pr.halfLifeMaxSec)} s; DEX state every ${String(pr.dexUpdateIntervalMs)} ms; ${pr.feeModel}; venues ${pr.venues.join(', ')}`,
    ]);
  }
  return markdownTable(['parameter', 'value'], ['left', 'left'], rows);
}

function reproductionCommand(result: ValidationResult): string {
  const p = result.params;
  const chain = p.chains.length === 2 ? 'both' : (p.chains[0] ?? 'both');
  return `pnpm backtest -- --chain ${chain} --seeds ${p.seeds.join(',')} --minutes ${String(p.minutes)} --tick-ms ${String(p.tickMs)} --notional ${String(p.notionalUsd)} --write-docs`;
}

export function renderReport(result: ValidationResult): string {
  const p = result.params;
  const reduced =
    p.minutes < 120
      ? ` Run length was reduced from the default 120 minutes to ${String(p.minutes)} to keep the run short; the band is defined on 120-minute sessions.`
      : '';
  const assertion = result.solanaAssertion;
  const lines: string[] = [];
  lines.push('# Validation report');
  lines.push('');
  lines.push(
    `> Generated ${result.generatedAt} by \`pnpm backtest\` (${result.coreVersion}) from ${String(p.seeds.length)} seed${p.seeds.length === 1 ? '' : 's'} × ${String(p.chains.length)} chain${p.chains.length === 1 ? '' : 's'} × ${String(p.minutes)} simulated minutes at ${String(p.tickMs)} ms ticks.${reduced}`,
  );
  if (assertion !== null) {
    lines.push('>');
    lines.push(
      `> **Solana mean win rate ${fmtPct(assertion.meanWinRate)}: ${assertion.inBand ? 'inside' : 'OUTSIDE'} the published ${fmtPct(result.solanaBand[0])}–${fmtPct(result.solanaBand[1])} band.**`,
    );
  }
  lines.push('');
  lines.push('## Purpose and caveats');
  lines.push('');
  lines.push(
    'This report is the evidence behind the "medium success rate" acceptance step: it shows what the paper engine does when the strategy gate (walk-forward ridge regression, the prod configuration) is run end-to-end against the deterministic market simulator, and it publishes the assumptions that produce those numbers. It is regenerated by the CLI, never edited by hand.',
  );
  lines.push('');
  lines.push('Caveats, in order of importance:');
  lines.push('');
  lines.push(
    "- **Simulated data.** Prices come from `@arb/core`'s seeded simulator (GBM fair price with regime-switching volatility, mean-reverting per-venue basis, decaying dislocation events, constant-product impact, log-OU network fees). The parameters are realism choices documented in `packages/core/src/sim/venueProfiles.ts`, not a fit to recorded ticks; the exchange hosts are blocked in the build environment, so no live or replayed data was used.",
  );
  lines.push(
    '- **Paper engine, not a track record.** Nothing is signed or broadcast (ADR-0002). Realism is recovered by modelling execution latency, re-pricing both legs after that latency, atomic reverts (DEX→DEX, network fees lost) versus inventory fills (any CEX leg, win or lose), and an independent fill-failure probability that grows with the expected net. "Realised PnL" below is the strategy\'s trading PnL and excludes inventory mark-to-market from price drift.',
  );
  lines.push(
    '- **Why Ethereum is worse.** Ethereum is re-priced a full block (12 s) later, pool prices only move on block boundaries, gas is paid on every revert or failed fill, and non-integrated searchers land only 0.20–0.50 of contested opportunities (fill-failure base 0.40, +0.015 per bps, cap 0.80), whereas Solana is re-priced after 600 ms with a 0.25 base / +0.01 per bps / 0.55 cap anchored to the ~58 % failure rate measured for bot transactions. Published evidence says a non-integrated Ethereum searcher loses; the simulator reproduces that and the report shows it rather than tuning it away. On Ethereum the regression gate is what limits the loss.',
  );
  lines.push(
    '- **The Solana band is mostly a fill-failure statement.** Filled Solana trades win almost always, so the win rate is close to (1 − fail rate) × filled-only win rate; the 50–65 % band therefore validates the researched fill-failure parameter, not the predictive power of the gate (disabling the gate moves it by a few points).',
  );
  lines.push(
    "- **Execution-aware versus raw backtest.** The same `backtest()` scorer that gates LLM rule activation is replayed here over the session's recorded snapshots with the regression gate. The raw re-priced score (no fill failure, no revert clamp) is an upper bound no searcher realises and is shown only to make the gap visible.",
  );
  lines.push('');
  lines.push('## Parameters');
  lines.push('');
  lines.push(paramsTable(result));
  lines.push('');
  for (const chain of ['solana', 'ethereum'] as const) {
    lines.push(`## ${chainLabel(chain)}`);
    lines.push('');
    const report = result.chains.find((c) => c.chain === chain);
    if (report === undefined) {
      lines.push(`_Not simulated in this run (\`--chain ${result.params.chains.join(',')}\`)._`);
      lines.push('');
      continue;
    }
    lines.push('### Paper engine (one row per seed)');
    lines.push('');
    lines.push(table(report, PAPER_COLUMNS));
    lines.push('');
    lines.push('### Regression signal and the regression gate replayed through `backtest()`');
    lines.push('');
    lines.push(table(report, SIGNAL_COLUMNS));
    lines.push('');
    lines.push('### Interpretation');
    lines.push('');
    lines.push(interpret(report, p.minutes));
    lines.push('');
  }
  lines.push('## What would change with live data');
  lines.push('');
  lines.push(
    "- **Dislocation statistics.** The simulator's event rate, magnitude and half-life are the main lever on trade count and on how much a 600 ms / 12 s delay costs. Live venues will have a different mix; the first thing to compare is the per-pair `midSpreadBps` distribution in the market digest against the simulator's.",
  );
  lines.push(
    '- **Fill failure becomes an observation, not a parameter.** On live data the paper engine still draws fill failure from the configured probability, because nothing is sent. The honest next step is to calibrate `fillFailureProb` / slope / cap per chain against public measurements of landed-vs-failed bot transactions for the venues actually traded, and to re-run this report.',
  );
  lines.push(
    '- **Fees are real inputs.** Priority fees (`getRecentPrioritizationFees`) and `eth_feeHistory` replace the log-OU fee processes; CEX taker fees stay at the base tier unless configured. The breakeven column in the dashboard shows how much of the spread they eat.',
  );
  lines.push(
    '- **Quote staleness and latency are measured.** Live quotes carry `latencyMs` and age; the `quote_age_ms` feature becomes informative and the regression coefficients will move. Expect the OOS hit rate to fall from the simulated values, where features and outcomes come from the same generative model.',
  );
  lines.push(
    '- **Replay closes the loop.** Recording live quotes to `data/history/*.jsonl` (`FEEDS=live`, `HISTORY_DIR`) and running the paper engine over them with `FEEDS=replay` gives a report of the same shape on real prices with simulated execution; the sim-to-real gap is then only the execution model.',
  );
  lines.push(
    '- **Ethereum stays hard.** With one-block latency and integrated competitors, live data is expected to confirm the losing picture for a non-integrated searcher; the useful question is whether the gate keeps the loss per considered opportunity small, which this report measures as the execution-aware average net bps.',
  );
  lines.push('');
  lines.push('## Reproduction');
  lines.push('');
  lines.push('```bash');
  lines.push(reproductionCommand(result));
  lines.push('```');
  lines.push('');
  lines.push(
    `The run is fully deterministic: the same seeds produce byte-identical tables (only the timestamp in the header changes). Add \`--json <path>\` for the machine-readable results, \`--out <path>\` to write the Markdown elsewhere, and \`--no-assert\` to skip the exit-code check on the Solana band. \`pnpm --filter @arb/scripts test\` runs the same pipeline for seeds 42 and 7 at 60 minutes and asserts the report structure and the band.`,
  );
  lines.push('');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------

export interface CliIo {
  /** Where the report is written with --write-docs (default: this repository's root). */
  repoRoot?: string;
  log?: (line: string) => void;
  error?: (line: string) => void;
}

export function defaultRepoRoot(): string {
  return fileURLToPath(new URL('../..', import.meta.url));
}

function writeText(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text, 'utf8');
}

/** Runs the CLI with `argv` (without node/script) and returns the exit code. */
export function runCli(argv: readonly string[], io: CliIo = {}): number {
  const log = io.log ?? ((line: string): void => console.log(line));
  const error = io.error ?? ((line: string): void => console.error(line));
  let args: BacktestArgs;
  try {
    args = parseBacktestArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      error(err.message);
      return 2;
    }
    throw err;
  }
  if (args.help) {
    log(USAGE);
    return 0;
  }
  const chains: Chain[] = args.chain === 'both' ? ['solana', 'ethereum'] : [args.chain];
  const result = runValidation({
    chains,
    seeds: args.seeds,
    minutes: args.minutes,
    tickMs: args.tickMs,
    notionalUsd: args.notional,
    onProgress: log,
  });
  const markdown = renderReport(result);
  if (args.out !== undefined) {
    writeText(path.resolve(args.out), markdown);
    log(`report written to ${path.resolve(args.out)}`);
  }
  if (args.writeDocs) {
    const target = path.join(io.repoRoot ?? defaultRepoRoot(), 'docs', 'VALIDATION.md');
    writeText(target, markdown);
    log(`report written to ${target}`);
  }
  if (args.json !== undefined) {
    writeText(path.resolve(args.json), JSON.stringify(result, null, 2) + '\n');
    log(`json written to ${path.resolve(args.json)}`);
  }
  if (args.out === undefined && !args.writeDocs && args.json === undefined) log(markdown);

  const assertion = result.solanaAssertion;
  if (assertion !== null) {
    const verdict = `Solana mean win rate ${assertion.meanWinRate.toFixed(3)} ${assertion.inBand ? 'inside' : 'OUTSIDE'} [${SOLANA_WIN_BAND.join(', ')}]`;
    if (!assertion.inBand && args.assert) {
      error(`FAIL: ${verdict}`);
      return 1;
    }
    log(assertion.inBand ? `OK: ${verdict}` : `WARN (--no-assert): ${verdict}`);
  }
  return 0;
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) process.exitCode = runCli(process.argv.slice(2));
