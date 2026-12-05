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
  markdownTable,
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
    // the six seeds that tuned the paper defaults (packages/core/src/sim/venueProfiles.ts)
    expect(a.seeds).toEqual([42, 7, 123, 2024, 1, 99]);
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

  it('exits 1 when the Solana mean win rate leaves the band, 0 with --no-assert or without Solana', () => {
    // One 60 s tick cannot produce a trade, so the Solana win rate is 0 for every seed: a deterministic
    // out-of-band run that finishes in milliseconds (the report goes to `log`, nothing is written).
    const tiny = ['--seed', '42', '--minutes', '1', '--tick-ms', '60000'];
    const io = (lines: string[]): Parameters<typeof runCli>[1] => ({
      log: (l) => lines.push(l),
      error: (l) => lines.push(l),
    });
    const failing: string[] = [];
    expect(runCli(['--chain', 'solana', ...tiny], io(failing))).toBe(1);
    expect(failing.join('\n')).toContain('FAIL: Solana mean win rate 0.000 OUTSIDE [0.5, 0.65]');

    const warned: string[] = [];
    expect(runCli(['--chain', 'solana', ...tiny, '--no-assert'], io(warned))).toBe(0);
    expect(warned.join('\n')).toContain('WARN (--no-assert): Solana mean win rate 0.000 OUTSIDE');

    const ethOnly: string[] = [];
    expect(runCli(['--chain', 'ethereum', ...tiny], io(ethOnly))).toBe(0);
    expect(ethOnly.join('\n')).not.toContain('Solana mean win rate');
  });
});

describe('coarse ticks', () => {
  it('runs at one tick per Ethereum block (--tick-ms 12000) and exits 0', () => {
    // Used to exit 1 with `MoneyError: invalid bid/ask`: the simulator's Euler step diverged above ~6.7 s.
    const lines: string[] = [];
    const code = runCli(
      ['--chain', 'ethereum', '--seed', '42', '--minutes', '10', '--tick-ms', '12000'],
      { log: (l) => lines.push(l), error: (l) => lines.push(l) },
    );
    expect(code).toBe(0);
    expect(lines.join('\n')).toContain('12000 ms (50 ticks per run)');
  });
});

describe('markdownTable', () => {
  it('pads every cell to the column width and writes prettier-style separators', () => {
    const text = markdownTable(
      ['seed', 'win rate', 'x'],
      ['left', 'right', 'right'],
      [
        ['42', '57.0 %', '1'],
        ['**mean**', '100.0 %', '12'],
      ],
    );
    expect(text).toBe(
      [
        '| seed     | win rate |   x |',
        '| -------- | -------: | --: |',
        '| 42       |   57.0 % |   1 |',
        '| **mean** |  100.0 % |  12 |',
      ].join('\n'),
    );
    const lengths = new Set(text.split('\n').map((l) => l.length));
    expect(lengths.size).toBe(1);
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
    const tableLines = report.split('\n').filter((l) => l.startsWith('|'));
    for (const label of ['**mean**', '**min**', '**max**', ...SEEDS.map(String)]) {
      // first cell is the label, padded to the column width (no dynamic RegExp: SECURITY §3.8)
      const rows = tableLines.filter((l) => l.startsWith(`| ${label} `));
      expect(rows.length, label).toBe(4);
      for (const row of rows) expect(row.slice(2 + label.length)).toMatch(/^ *\| /);
    }
    // tables are laid out the way prettier prints them, so `prettier --check docs` stays green
    expect(tableLines.length).toBeGreaterThan(40);
    for (const line of tableLines) expect(line).toMatch(/^\| .* \|$/);
    expect(report).toMatch(/^\| seed {5}\| trades \|/m);
    expect(report).toMatch(/^\| -{8} \| -{5}: \|/m);
    expect(report).toMatch(/^\| parameter {22}\| value {2,}\|$/m);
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

  it('the Solana win-rate identity reproduces the reported mean (reverts are not wins)', () => {
    const solana = json.chains.find((c) => c.chain === 'solana');
    expect(solana).toBeDefined();
    if (solana === undefined) return;
    // win = filled trade with positive net, so win rate = (1 − fail rate − revert share) × filled-only win
    const pinned = {
      ...solana,
      mean: {
        ...solana.mean,
        trades: 100,
        filled: 50,
        reverted: 10,
        failed: 40,
        failRate: 0.4,
        filledWinRate: 0.96,
        winRate: 0.48,
      },
    };
    const text = interpret(pinned, MINUTES);
    expect(text).toContain('(1 − 40.0 % − 10.0 %) × 96.0 % = 48.0 %');
    // and a run without a single trade says so instead of reasoning about empty statistics
    const first = solana.runs[0];
    expect(first).toBeDefined();
    if (first === undefined) return;
    const empty = {
      ...solana,
      runs: [{ ...first, trades: 0, filled: 0, reverted: 0, failed: 0, winRate: 0 }],
      mean: { ...solana.mean, trades: 0, filled: 0, reverted: 0, failed: 0, winRate: 0 },
    };
    const none = interpret(empty, MINUTES);
    expect(none).toContain('No trade was taken');
    expect(none).not.toContain('Filled trades won');
    expect(none).not.toContain('NaN');
  });
});
