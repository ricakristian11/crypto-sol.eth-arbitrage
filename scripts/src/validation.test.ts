import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  REPORT_SECTIONS,
  SOLANA_WIN_BAND,
  UsageError,
  ValidationResultSchema,
  interpret,
  parseBacktestArgs,
  renderReport,
  runCli,
  type ValidationResult,
} from './backtest.js';

/** Looser than the CLI's [0.50, 0.65] so a 60-minute run on two seeds stays robust. */
const TEST_BAND = [0.45, 0.7] as const;
const SEEDS = [42, 7];
const MINUTES = 60;

describe('backtest argument parsing', () => {
  it('applies the documented defaults', () => {
    const a = parseBacktestArgs([]);
    expect(a.chain).toBe('both');
    expect(a.seeds).toEqual([42, 7, 11, 23, 99]);
    expect(a.minutes).toBe(120);
    expect(a.tickMs).toBe(1_000);
    expect(a.notional).toBe(1_000);
    expect(a.assert).toBe(true);
    expect(a.writeDocs).toBe(false);
  });

  it('accepts --flag value, --flag=value, --seed as an alias and the boolean switches', () => {
    const a = parseBacktestArgs([
      '--chain=solana',
      '--seed',
      '42',
      '--minutes',
      '30',
      '--tick-ms=500',
      '--notional',
      '250',
      '--out',
      'r.md',
      '--json=r.json',
      '--write-docs',
      '--no-assert',
    ]);
    expect(a).toMatchObject({
      chain: 'solana',
      seeds: [42],
      minutes: 30,
      tickMs: 500,
      notional: 250,
      out: 'r.md',
      json: 'r.json',
      writeDocs: true,
      assert: false,
    });
  });

  it('ignores the bare -- that pnpm 10 forwards from `pnpm backtest -- --flag`', () => {
    expect(parseBacktestArgs(['--', '--write-docs'])).toMatchObject({ writeDocs: true });
    expect(parseBacktestArgs(['--', '--chain', 'solana', '--seed', '42'])).toMatchObject({
      chain: 'solana',
      seeds: [42],
    });
  });

  it('rejects unknown options, missing values and bad seeds with a UsageError', () => {
    expect(() => parseBacktestArgs(['--bogus'])).toThrow(UsageError);
    expect(() => parseBacktestArgs(['--minutes'])).toThrow(UsageError);
    expect(() => parseBacktestArgs(['--minutes', '--chain', 'solana'])).toThrow(UsageError);
    expect(() => parseBacktestArgs(['--seeds', '1,x'])).toThrow(UsageError);
    expect(() => parseBacktestArgs(['--chain', 'bitcoin'])).toThrow(UsageError);
    expect(() => parseBacktestArgs(['--minutes', '0'])).toThrow(UsageError);
  });

  it('returns exit code 2 and prints usage for bad arguments, 0 for --help', () => {
    const errors: string[] = [];
    const logs: string[] = [];
    expect(runCli(['--nope'], { error: (l) => errors.push(l), log: (l) => logs.push(l) })).toBe(2);
    expect(errors.join('\n')).toContain('Usage:');
    expect(runCli(['--help'], { log: (l) => logs.push(l) })).toBe(0);
    expect(logs.join('\n')).toContain('--write-docs');
  });
});

describe('validation pipeline (seeds 42 and 7, 60 simulated minutes, both chains)', () => {
  let tmp: string;
  let exitCode: number;
  let report: string;
  let json: ValidationResult;
  const logs: string[] = [];

  beforeAll(() => {
    tmp = mkdtempSync(path.join(tmpdir(), 'arb-validation-'));
    exitCode = runCli(
      [
        '--chain',
        'both',
        '--seeds',
        SEEDS.join(','),
        '--minutes',
        String(MINUTES),
        '--out',
        path.join(tmp, 'report.md'),
        '--json',
        path.join(tmp, 'report.json'),
        '--write-docs',
        '--no-assert',
      ],
      { repoRoot: tmp, log: (l) => logs.push(l), error: (l) => logs.push(l) },
    );
    report = readFileSync(path.join(tmp, 'report.md'), 'utf8');
    json = ValidationResultSchema.parse(
      JSON.parse(readFileSync(path.join(tmp, 'report.json'), 'utf8')),
    );
  }, 40_000);

  afterAll(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it('exits 0 with --no-assert and writes --out, --json and docs/VALIDATION.md under the given root', () => {
    expect(exitCode).toBe(0);
    expect(existsSync(path.join(tmp, 'report.md'))).toBe(true);
    expect(existsSync(path.join(tmp, 'report.json'))).toBe(true);
    const docs = path.join(tmp, 'docs', 'VALIDATION.md');
    expect(existsSync(docs)).toBe(true);
    expect(readFileSync(docs, 'utf8')).toBe(report);
    expect(logs.some((l) => l.includes('Solana mean win rate'))).toBe(true);
  });

  it('report contains every required section, both chain tables and the reproduction command', () => {
    for (const section of REPORT_SECTIONS) expect(report).toContain(section);
    expect(report).toContain('# Validation report');
    expect(report).toContain('### Interpretation');
    expect(report).toContain('| **mean** |');
    expect(report).toContain('| **min** |');
    expect(report).toContain('| **max** |');
    for (const seed of SEEDS) expect(report).toContain(`| ${String(seed)} |`);
    expect(report).toContain('fill failure base 0.25, +0.01 per bps of expected net, cap 0.55');
    expect(report).toContain('latency 12000 ms');
    expect(report).toContain(
      `pnpm backtest -- --chain both --seeds 42,7 --minutes ${String(MINUTES)}`,
    );
    expect(report).toContain('reduced from the default 120 minutes');
    expect(report).toContain('Why Ethereum is worse');
  });

  it('Solana win rate for both seeds is within the test band and Ethereum is worse', () => {
    const solana = json.chains.find((c) => c.chain === 'solana');
    const ethereum = json.chains.find((c) => c.chain === 'ethereum');
    expect(solana).toBeDefined();
    expect(ethereum).toBeDefined();
    if (solana === undefined || ethereum === undefined) return;
    expect(solana.runs.map((r) => r.seed)).toEqual(SEEDS);
    for (const run of solana.runs) {
      expect(run.trades, `seed ${String(run.seed)}`).toBeGreaterThanOrEqual(10);
      expect(run.winRate, `seed ${String(run.seed)}`).toBeGreaterThanOrEqual(TEST_BAND[0]);
      expect(run.winRate, `seed ${String(run.seed)}`).toBeLessThanOrEqual(TEST_BAND[1]);
      expect(run.filled + run.reverted + run.failed).toBe(run.trades);
      expect(run.lrGate.executionAware.n).toBeGreaterThanOrEqual(run.trades);
      expect(run.lrGate.raw.hitRate).toBeGreaterThan(run.lrGate.executionAware.hitRate);
    }
    expect(ethereum.mean.winRate).toBeLessThan(solana.mean.winRate);
    expect(ethereum.mean.pnlUsd).toBeLessThan(solana.mean.pnlUsd);
  });

  it('JSON validates against the schema and matches the rendered report', () => {
    expect(json.params).toMatchObject({
      chains: ['solana', 'ethereum'],
      seeds: SEEDS,
      minutes: MINUTES,
      tickMs: 1_000,
      ticks: MINUTES * 60,
      notionalUsd: 1_000,
      gateMode: 'lr',
    });
    expect(json.solanaBand).toEqual([...SOLANA_WIN_BAND]);
    expect(json.solanaAssertion).not.toBeNull();
    const rendered = renderReport(json);
    // same numbers, only the header timestamp differs and it is taken from the JSON itself
    expect(rendered).toBe(report);
    expect(() => ValidationResultSchema.parse({ ...json, chains: [] })).toThrow();
  });

  it('interpretation is written from the numbers (conditional template, not fixed prose)', () => {
    const solana = json.chains.find((c) => c.chain === 'solana');
    expect(solana).toBeDefined();
    if (solana === undefined) return;
    const text = interpret(solana, MINUTES);
    expect(text).toContain(`${(solana.mean.winRate * 100).toFixed(1)} %`);
    const flipped = {
      ...solana,
      mean: { ...solana.mean, winRate: 0.2, pnlUsd: -50, filledWinRate: 0.3 },
    };
    const other = interpret(flipped, MINUTES);
    expect(other).not.toBe(text);
    expect(other).toContain('below the published');
    expect(other).toContain('loses money');
  });
});
