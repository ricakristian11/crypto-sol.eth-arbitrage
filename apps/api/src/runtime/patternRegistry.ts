/**
 * Candidate / active / rejected lifecycle of LLM-mined PatternRules (ARCHITECTURE §5.2, LLM_PATTERNS.md).
 * Every rule is scored with core's execution-aware backtest on the chain's realised
 * OpportunitySnapshots; activation requires `n ≥ minSamples` and `avgNetBps > 0`. The number of
 * proposals ever evaluated (`trialsEvaluated`) is kept next to the survivors so a lucky rule among
 * many is not mistaken for an edge. Optional JSON persistence is atomic and zod-validated on load.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  BacktestResultWireSchema,
  CHAINS,
  ChainSchema,
  PatternRuleSchema,
  PatternStatusSchema,
  backtest,
  evaluateRule,
  type BacktestExecution,
  type BacktestResult,
  type Chain,
  type OpportunitySnapshot,
  type PatternRule,
  type PatternWire,
} from '@arb/core';
import {
  createEmitter,
  errorMessage,
  noopLogger,
  safeJsonParse,
  type Logger,
  type TypedEmitter,
} from '@arb/feeds';
import { z } from 'zod';

export type PatternStatus = PatternWire['status'];

export interface PatternSource {
  provider: string;
  model: string;
  minedAt: number;
}

export interface PatternEntry {
  /** Chain the rule was mined for and is scored on (a `chain: 'any'` rule still belongs here). */
  chain: Chain;
  rule: PatternRule;
  score: BacktestResult | null;
  status: PatternStatus;
  source: PatternSource;
  reason?: string;
  /** Switched off by an operator: automatic scoring never re-activates it. */
  manual: boolean;
}

export interface PatternRegistryEvents {
  change: Chain;
}

export interface PatternRegistryOptions {
  /** Backtest samples a rule needs before it can be activated (`LLM_MIN_SAMPLES`). */
  minSamples: number;
  /** JSON persistence path (`PATTERNS_FILE`); null keeps everything in memory. */
  file?: string | null;
  logger?: Logger;
  maxPerChain?: number;
}

export type ActivationResult =
  | { ok: true; entry: PatternEntry }
  | { ok: false; code: 'not_found' | 'not_eligible'; reason: string };

export const MAX_PATTERNS_PER_CHAIN = 200;
export const MAX_PATTERN_FILE_BYTES = 4 * 1024 * 1024;
export const PATTERN_FILE_VERSION = 1;

const SourceSchema = z.strictObject({
  provider: z.string().min(1).max(64),
  model: z.string().min(1).max(64),
  minedAt: z.number().finite(),
});

export const PatternFileSchema = z.strictObject({
  version: z.literal(PATTERN_FILE_VERSION),
  trials: z.strictObject({
    solana: z.number().int().nonnegative(),
    ethereum: z.number().int().nonnegative(),
  }),
  entries: z
    .array(
      z.strictObject({
        chain: ChainSchema,
        rule: PatternRuleSchema,
        score: BacktestResultWireSchema.nullable(),
        status: PatternStatusSchema,
        source: SourceSchema,
        reason: z.string().max(500).optional(),
        manual: z.boolean(),
      }),
    )
    .max(MAX_PATTERNS_PER_CHAIN * CHAINS.length),
});
export type PatternFile = z.infer<typeof PatternFileSchema>;

/** Rule → backtest gate over realised snapshots (same scorer as the regression, ARCHITECTURE §3.8). */
export function scoreRule(
  rule: PatternRule,
  snapshots: readonly OpportunitySnapshot[],
  execution: BacktestExecution,
  notionalUsd: number,
): BacktestResult {
  return backtest(
    snapshots,
    (s) =>
      evaluateRule(rule, s.features, {
        chain: s.chain,
        buyVenue: s.buyVenue,
        sellVenue: s.sellVenue,
        netBps: s.netBps,
        notionalUsd: s.notionalUsd,
      }),
    { notionalUsd, execution },
  );
}

export function meetsActivationBar(score: BacktestResult | null, minSamples: number): boolean {
  return score !== null && score.n >= minSamples && score.avgNetBps > 0;
}

function fmt(n: number): string {
  return n.toFixed(2);
}

export function patternToWire(entry: PatternEntry): PatternWire {
  const wire: PatternWire = {
    rule: entry.rule,
    score: entry.score === null ? null : { ...entry.score, byPair: { ...entry.score.byPair } },
    status: entry.status,
    source: { ...entry.source },
  };
  if (entry.reason !== undefined) wire.reason = entry.reason;
  return wire;
}

export class PatternRegistry {
  readonly minSamples: number;
  readonly file: string | null;
  private readonly logger: Logger;
  private readonly maxPerChain: number;
  private readonly entries = new Map<string, PatternEntry>();
  private readonly trials: Record<Chain, number> = { solana: 0, ethereum: 0 };
  private readonly emitter: TypedEmitter<PatternRegistryEvents>;
  private saveQueue: Promise<void> = Promise.resolve();
  private saves = 0;

  constructor(options: PatternRegistryOptions) {
    if (!Number.isInteger(options.minSamples) || options.minSamples < 1) {
      throw new RangeError('minSamples must be a positive integer');
    }
    this.minSamples = options.minSamples;
    this.file =
      options.file === undefined || options.file === null ? null : path.resolve(options.file);
    this.logger = options.logger ?? noopLogger;
    this.maxPerChain = options.maxPerChain ?? MAX_PATTERNS_PER_CHAIN;
    this.emitter = createEmitter<PatternRegistryEvents>(this.logger);
  }

  on<K extends keyof PatternRegistryEvents>(
    event: K,
    listener: (payload: PatternRegistryEvents[K]) => void,
  ): () => void {
    return this.emitter.on(event, listener);
  }

  get size(): number {
    return this.entries.size;
  }

  /** Completed persistence writes (tests). */
  get saveCount(): number {
    return this.saves;
  }

  /** Entries are keyed per chain: a `chain: 'any'` rule mined on both chains is two entries. */
  get(chain: Chain, id: string): PatternEntry | undefined {
    const entry = this.entries.get(entryKey(chain, id));
    return entry === undefined ? undefined : cloneEntry(entry);
  }

  /** Entries of one chain, newest mining run first, then by id. */
  list(chain: Chain): PatternWire[] {
    return this.entriesFor(chain).map(patternToWire);
  }

  /** Rules the strategy gate may use on `chain`. */
  active(chain: Chain): PatternRule[] {
    return this.entriesFor(chain)
      .filter((e) => e.status === 'active')
      .map((e) => e.rule);
  }

  trialsEvaluated(chain: Chain): number {
    return this.trials[chain];
  }

  /**
   * Registers the valid rules of a mining run as candidates (existing ids keep their status and
   * score; only the source is refreshed) and counts `evaluated` proposals towards the trials.
   */
  add(
    chain: Chain,
    rules: readonly PatternRule[],
    source: PatternSource,
    evaluated: number,
  ): PatternEntry[] {
    if (!Number.isInteger(evaluated) || evaluated < 0)
      throw new RangeError('evaluated must be ≥ 0');
    this.trials[chain] += evaluated;
    const out: PatternEntry[] = [];
    for (const rule of rules) {
      const existing = this.entries.get(entryKey(chain, rule.id));
      if (existing !== undefined) {
        existing.source = { ...source };
        out.push(existing);
        continue;
      }
      const entry: PatternEntry = {
        chain,
        rule,
        score: null,
        status: 'candidate',
        source: { ...source },
        reason: `awaiting ${String(this.minSamples)} backtest samples`,
        manual: false,
      };
      this.entries.set(entryKey(chain, rule.id), entry);
      out.push(entry);
    }
    this.evict(chain);
    this.changed(chain);
    return out.map(cloneEntry);
  }

  /**
   * Re-scores every rule of `chain` on the realised snapshots. Status follows the activation bar
   * unless an operator switched the rule off. Returns whether anything changed.
   */
  score(
    chain: Chain,
    snapshots: readonly OpportunitySnapshot[],
    execution: BacktestExecution,
    notionalUsd: number,
  ): boolean {
    const chainSnapshots = snapshots.filter((s) => s.chain === chain);
    let changed = false;
    for (const entry of this.entriesFor(chain)) {
      const before = JSON.stringify([entry.score, entry.status, entry.reason]);
      entry.score = scoreRule(entry.rule, chainSnapshots, execution, notionalUsd);
      this.applyAutoStatus(entry);
      if (JSON.stringify([entry.score, entry.status, entry.reason]) !== before) changed = true;
    }
    if (changed) this.changed(chain);
    return changed;
  }

  /** Manual activation: allowed only when the backtest bar is met (LLM never gates unverified). */
  activate(chain: Chain, id: string): ActivationResult {
    const entry = this.entries.get(entryKey(chain, id));
    if (entry === undefined) return { ok: false, code: 'not_found', reason: `no pattern '${id}'` };
    if (!meetsActivationBar(entry.score, this.minSamples)) {
      const reason = this.ineligibleReason(entry.score);
      entry.reason = reason;
      this.changed(entry.chain);
      return { ok: false, code: 'not_eligible', reason };
    }
    entry.manual = false;
    entry.status = 'active';
    entry.reason = 'activated manually';
    this.changed(entry.chain);
    return { ok: true, entry: cloneEntry(entry) };
  }

  deactivate(chain: Chain, id: string): ActivationResult {
    const entry = this.entries.get(entryKey(chain, id));
    if (entry === undefined) return { ok: false, code: 'not_found', reason: `no pattern '${id}'` };
    entry.manual = true;
    entry.status = 'candidate';
    entry.reason = 'deactivated manually';
    this.changed(entry.chain);
    return { ok: true, entry: cloneEntry(entry) };
  }

  /** Loads the persisted file when configured; a missing file is fine, a corrupt one is logged and ignored. */
  async load(): Promise<boolean> {
    if (this.file === null) return false;
    let text: string;
    try {
      const stat = await fs.stat(this.file);
      if (stat.size > MAX_PATTERN_FILE_BYTES) {
        this.logger.error({ file: this.file, size: stat.size }, 'patterns file too large; ignored');
        return false;
      }
      text = await fs.readFile(this.file, 'utf8');
    } catch (error) {
      if (isEnoent(error)) return false;
      this.logger.error({ file: this.file, err: errorMessage(error) }, 'patterns file unreadable');
      return false;
    }
    let json: unknown;
    try {
      json = safeJsonParse(text);
    } catch (error) {
      this.logger.error({ file: this.file, err: errorMessage(error) }, 'patterns file is not JSON');
      return false;
    }
    const parsed = PatternFileSchema.safeParse(json);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      this.logger.error(
        { file: this.file, issue: first === undefined ? '?' : first.message },
        'patterns file failed validation; ignored',
      );
      return false;
    }
    this.entries.clear();
    for (const chain of CHAINS) this.trials[chain] = parsed.data.trials[chain];
    for (const e of parsed.data.entries) {
      const entry: PatternEntry = {
        chain: e.chain,
        rule: e.rule,
        score: e.score,
        status: e.status,
        source: e.source,
        manual: e.manual,
      };
      if (e.reason !== undefined) entry.reason = e.reason;
      this.entries.set(entryKey(e.chain, e.rule.id), entry);
    }
    this.logger.info({ file: this.file, entries: this.entries.size }, 'patterns loaded');
    return true;
  }

  /** Serialises the registry (atomic: temp file + rename). Writes are queued, never interleaved. */
  save(): Promise<void> {
    const file = this.file;
    if (file === null) return Promise.resolve();
    const payload = JSON.stringify(this.toFile(), null, 2);
    const task = this.saveQueue.then(async () => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${String(process.pid)}.tmp`;
      await fs.writeFile(tmp, payload, { encoding: 'utf8', mode: 0o644 });
      await fs.rename(tmp, file);
      this.saves += 1;
    });
    this.saveQueue = task.catch((error: unknown) => {
      this.logger.error({ file, err: errorMessage(error) }, 'patterns save failed');
    });
    return this.saveQueue;
  }

  /** Waits for queued writes (shutdown). */
  async flush(): Promise<void> {
    await this.saveQueue;
  }

  toFile(): PatternFile {
    return {
      version: PATTERN_FILE_VERSION,
      trials: { ...this.trials },
      entries: [...this.entries.values()].map((e) => {
        const out: PatternFile['entries'][number] = {
          chain: e.chain,
          rule: e.rule,
          score: e.score,
          status: e.status,
          source: { ...e.source },
          manual: e.manual,
        };
        if (e.reason !== undefined) out.reason = e.reason;
        return out;
      }),
    };
  }

  private entriesFor(chain: Chain): PatternEntry[] {
    return [...this.entries.values()]
      .filter((e) => e.chain === chain)
      .sort(
        (a, b) =>
          b.source.minedAt - a.source.minedAt ||
          (a.rule.id < b.rule.id ? -1 : a.rule.id > b.rule.id ? 1 : 0),
      );
  }

  private ineligibleReason(score: BacktestResult | null): string {
    if (score === null) return `awaiting ${String(this.minSamples)} backtest samples`;
    if (score.n < this.minSamples) {
      return `${String(score.n)} of ${String(this.minSamples)} backtest samples`;
    }
    return `avg net ${fmt(score.avgNetBps)} bps ≤ 0 over ${String(score.n)} samples`;
  }

  private applyAutoStatus(entry: PatternEntry): void {
    if (entry.manual) {
      entry.status = 'candidate';
      entry.reason = 'deactivated manually';
      return;
    }
    const score = entry.score;
    if (meetsActivationBar(score, this.minSamples) && score !== null) {
      entry.status = 'active';
      entry.reason = `avg net ${fmt(score.avgNetBps)} bps over ${String(score.n)} samples`;
      return;
    }
    if (score !== null && score.n >= this.minSamples) {
      entry.status = 'rejected';
      entry.reason = this.ineligibleReason(score);
      return;
    }
    entry.status = 'candidate';
    entry.reason = this.ineligibleReason(score);
  }

  /** Keeps at most `maxPerChain` rules per chain, dropping the oldest non-active ones first. */
  private evict(chain: Chain): void {
    const list = this.entriesFor(chain);
    if (list.length <= this.maxPerChain) return;
    const removable = list.filter((e) => e.status !== 'active').reverse();
    let excess = list.length - this.maxPerChain;
    for (const entry of removable) {
      if (excess === 0) break;
      this.entries.delete(entryKey(entry.chain, entry.rule.id));
      excess -= 1;
    }
  }

  private changed(chain: Chain): void {
    this.emitter.emit('change', chain);
    void this.save();
  }
}

/** Map key: rule ids are content hashes, so the same generic rule can exist once per chain. */
function entryKey(chain: Chain, id: string): string {
  return `${chain}:${id}`;
}

function cloneEntry(entry: PatternEntry): PatternEntry {
  const out: PatternEntry = {
    chain: entry.chain,
    rule: entry.rule,
    score: entry.score === null ? null : { ...entry.score, byPair: { ...entry.score.byPair } },
    status: entry.status,
    source: { ...entry.source },
    manual: entry.manual,
  };
  if (entry.reason !== undefined) out.reason = entry.reason;
  return out;
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}
