import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_PAPER_CHAIN_CONFIG,
  PatternWireSchema,
  emptyFeatureVector,
  normalizeRule,
  type OpportunitySnapshot,
  type PatternRule,
} from '@arb/core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PatternFileSchema,
  PatternRegistry,
  meetsActivationBar,
  scoreRule,
} from './patternRegistry.js';

const EXEC = { chain: DEFAULT_PAPER_CHAIN_CONFIG.solana };
const SOURCE = { provider: 'mock', model: 'mock', minedAt: 1_700_000_000_000 };

function rule(name: string, threshold: number): PatternRule {
  return normalizeRule({
    name,
    hypothesis: `fires when spread_bps >= ${String(threshold)}`,
    chain: 'solana',
    when: { feature: 'spread_bps', op: '>=', value: threshold },
    minNetBps: 0,
    maxNotionalUsd: 10_000,
    expectedEdgeBps: 5,
    confidence: 0.5,
  });
}

function snapshot(i: number, spreadBps: number, realized: number): OpportunitySnapshot {
  const features = emptyFeatureVector();
  features.spread_bps = spreadBps;
  return {
    chain: 'solana',
    pairKey: 'binance->raydium',
    buyVenue: 'binance',
    sellVenue: 'raydium',
    ts: 1_700_000_000_000 + i * 1_000,
    notionalUsd: 1_000,
    netBps: spreadBps - 5,
    networkFeeBps: 0.1,
    executionClass: 'inventory',
    features,
    realizedNetBps: realized,
  };
}

/**
 * 30 winning samples with spread ≥ 50 (net 45+ bps, realised +25) and 30 losing ones with spread 10
 * (net 5 bps, realised −30). Under the Solana execution model the winners score ≈ +11 bps each
 * (p_fail capped at 0.55) and the losers ≈ −21, so a rule that fires on both loses on average.
 */
function snapshots(): OpportunitySnapshot[] {
  const out: OpportunitySnapshot[] = [];
  for (let i = 0; i < 30; i += 1) out.push(snapshot(i, 50 + i, 25));
  for (let i = 30; i < 60; i += 1) out.push(snapshot(i, 10, -30));
  return out;
}

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('PatternRegistry', () => {
  it('registers candidates, counts trials and reports them per chain as wire patterns', () => {
    const registry = new PatternRegistry({ minSamples: 20 });
    const changes: string[] = [];
    registry.on('change', (chain) => changes.push(chain));
    const entries = registry.add('solana', [rule('a', 50), rule('b', 5)], SOURCE, 5);
    expect(entries).toHaveLength(2);
    expect(registry.trialsEvaluated('solana')).toBe(5);
    expect(registry.trialsEvaluated('ethereum')).toBe(0);
    expect(registry.list('ethereum')).toEqual([]);
    const list = registry.list('solana');
    expect(list).toHaveLength(2);
    for (const p of list) {
      expect(PatternWireSchema.parse(p)).toEqual(p);
      expect(p.status).toBe('candidate');
      expect(p.score).toBeNull();
    }
    expect(registry.active('solana')).toEqual([]);
    expect(changes).toEqual(['solana']);
  });

  it('scores with the execution-aware backtest and activates only above the bar', () => {
    const registry = new PatternRegistry({ minSamples: 20 });
    const good = rule('good', 50);
    const bad = rule('bad', 5);
    const unseen = rule('unseen', 500);
    registry.add('solana', [good, bad, unseen], SOURCE, 3);
    expect(registry.score('solana', snapshots(), EXEC, 1_000)).toBe(true);

    const byId = new Map(registry.list('solana').map((p) => [p.rule.id, p]));
    const g = byId.get(good.id);
    const b = byId.get(bad.id);
    const u = byId.get(unseen.id);
    expect(g?.status).toBe('active');
    expect(g?.score?.n).toBe(30);
    expect(g?.score?.avgNetBps).toBeGreaterThan(0);
    expect(g?.score).toEqual(scoreRule(good, snapshots(), EXEC, 1_000));
    expect(b?.status).toBe('rejected');
    expect(b?.score?.n).toBe(60);
    expect(b?.reason).toMatch(/≤ 0/);
    expect(u?.status).toBe('candidate');
    expect(u?.score?.n).toBe(0);
    expect(u?.reason).toMatch(/0 of 20/);
    expect(registry.active('solana').map((r) => r.id)).toEqual([good.id]);
    expect(meetsActivationBar(g?.score ?? null, 20)).toBe(true);
    expect(meetsActivationBar(b?.score ?? null, 20)).toBe(false);
    // A second identical scoring pass changes nothing.
    expect(registry.score('solana', snapshots(), EXEC, 1_000)).toBe(false);
  });

  it('respects the execution model: raw winners that revert atomically do not activate', () => {
    const registry = new PatternRegistry({ minSamples: 10 });
    const r = rule('atomic', 50);
    registry.add('solana', [r], SOURCE, 1);
    const snaps = snapshots().map((s) => ({
      ...s,
      executionClass: 'atomic' as const,
      realizedNetBps: (s.realizedNetBps ?? 0) > 0 ? -1 : s.realizedNetBps,
    }));
    registry.score('solana', snaps, EXEC, 1_000);
    const entry = registry.list('solana')[0];
    expect(entry?.status).toBe('rejected');
    expect(entry?.score?.hitRate).toBe(0);
  });

  it('manual deactivation pins a rule off; manual activation needs the bar', () => {
    const registry = new PatternRegistry({ minSamples: 20 });
    const good = rule('good', 50);
    const unseen = rule('unseen', 500);
    registry.add('solana', [good, unseen], SOURCE, 2);
    registry.score('solana', snapshots(), EXEC, 1_000);
    expect(registry.get('solana', good.id)?.status).toBe('active');

    expect(registry.deactivate('solana', good.id)).toMatchObject({ ok: true });
    expect(registry.get('solana', good.id)?.status).toBe('candidate');
    expect(registry.active('solana')).toEqual([]);
    // Re-scoring does not re-activate a rule an operator switched off.
    registry.score('solana', snapshots(), EXEC, 1_000);
    expect(registry.get('solana', good.id)?.status).toBe('candidate');

    const back = registry.activate('solana', good.id);
    expect(back.ok).toBe(true);
    expect(registry.get('solana', good.id)?.status).toBe('active');

    const refused = registry.activate('solana', unseen.id);
    expect(refused).toMatchObject({ ok: false, code: 'not_eligible' });
    expect(registry.get('solana', unseen.id)?.status).toBe('candidate');
    expect(registry.activate('solana', 'rule_missing')).toMatchObject({
      ok: false,
      code: 'not_found',
    });
  });

  it('persists atomically and reloads with validation', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'arb-patterns-'));
    tmpDirs.push(dir);
    const file = path.join(dir, 'nested', 'patterns.json');
    const registry = new PatternRegistry({ minSamples: 20, file });
    const good = rule('good', 50);
    registry.add('solana', [good], SOURCE, 7);
    registry.score('solana', snapshots(), EXEC, 1_000);
    await registry.flush();
    expect(registry.saveCount).toBeGreaterThan(0);
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    expect(PatternFileSchema.parse(raw)).toEqual(raw);

    const reloaded = new PatternRegistry({ minSamples: 20, file });
    expect(await reloaded.load()).toBe(true);
    expect(reloaded.trialsEvaluated('solana')).toBe(7);
    expect(reloaded.get('solana', good.id)?.status).toBe('active');
    expect(reloaded.active('solana').map((r) => r.id)).toEqual([good.id]);

    writeFileSync(file, JSON.stringify({ version: 1, trials: {}, entries: [{ junk: true }] }));
    const corrupt = new PatternRegistry({ minSamples: 20, file });
    expect(await corrupt.load()).toBe(false);
    expect(corrupt.size).toBe(0);

    writeFileSync(file, '{"__proto__": {"polluted": true}, "version": 1}');
    expect(await new PatternRegistry({ minSamples: 20, file }).load()).toBe(false);

    const missing = new PatternRegistry({ minSamples: 20, file: path.join(dir, 'none.json') });
    expect(await missing.load()).toBe(false);
  });

  it('keeps one entry per chain for a chain:any rule mined on both chains', () => {
    const registry = new PatternRegistry({ minSamples: 20 });
    const generic = normalizeRule({
      name: 'generic',
      hypothesis: 'fires on a wide spread on either chain',
      chain: 'any',
      when: { feature: 'spread_bps', op: '>=', value: 50 },
      minNetBps: 0,
      maxNotionalUsd: 10_000,
      expectedEdgeBps: 5,
      confidence: 0.5,
    });
    const twin = normalizeRule({
      name: 'generic',
      hypothesis: 'fires on a wide spread on either chain',
      chain: 'any',
      when: { feature: 'spread_bps', op: '>=', value: 50 },
      minNetBps: 0,
      maxNotionalUsd: 10_000,
      expectedEdgeBps: 5,
      confidence: 0.5,
    });
    expect(twin.id).toBe(generic.id); // content-hash ids collide across chains
    registry.add('solana', [generic], SOURCE, 1);
    registry.score('solana', snapshots(), EXEC, 1_000);
    expect(registry.get('solana', generic.id)?.status).toBe('active');
    registry.add('ethereum', [twin], { ...SOURCE, minedAt: 2 }, 1);
    expect(registry.size).toBe(2);
    expect(registry.list('solana')).toHaveLength(1);
    expect(registry.list('ethereum')).toHaveLength(1);
    // The solana entry (score, active status) survived the ethereum mining run.
    expect(registry.get('solana', generic.id)?.status).toBe('active');
    expect(registry.get('ethereum', generic.id)?.status).toBe('candidate');
    expect(registry.active('solana').map((r) => r.id)).toEqual([generic.id]);
    expect(registry.active('ethereum')).toEqual([]);
    expect(registry.deactivate('ethereum', generic.id)).toMatchObject({ ok: true });
    expect(registry.get('solana', generic.id)?.status).toBe('active');
    const file = registry.toFile();
    expect(file.entries.map((e) => e.chain).sort()).toEqual(['ethereum', 'solana']);
  });

  it('caps the number of rules per chain, evicting non-active ones first', () => {
    const registry = new PatternRegistry({ minSamples: 20, maxPerChain: 3 });
    const good = rule('good', 50);
    registry.add('solana', [good], SOURCE, 1);
    registry.score('solana', snapshots(), EXEC, 1_000);
    registry.add(
      'solana',
      [rule('x1', 1), rule('x2', 2), rule('x3', 3)],
      { ...SOURCE, minedAt: 2 },
      3,
    );
    expect(registry.list('solana')).toHaveLength(3);
    expect(registry.get('solana', good.id)?.status).toBe('active');
  });
});
