import { readFileSync } from 'node:fs';
import { PublicConfigWireSchema } from '@arb/core';
import { describe, expect, it } from 'vitest';
import {
  ConfigError,
  bootSummary,
  loadConfig,
  pickEnv,
  publicConfig,
  type AppConfig,
} from './config.js';

const CWD = '/srv/app';
const PROD_BASE = {
  APP_ENV: 'prod',
  CORS_ORIGIN: 'https://arb.example.com',
  FEEDS: 'live',
  SOLANA_RPC_URL: 'https://solana-rpc.internal:8899',
  ETH_RPC_URL: 'https://eth-rpc.internal:8545',
};

function load(env: Record<string, string>): AppConfig {
  return loadConfig(env, { cwd: CWD });
}

function issuesOf(env: Record<string, string>): string[] {
  try {
    load(env);
  } catch (error) {
    if (error instanceof ConfigError) return [...error.issues];
    throw error;
  }
  throw new Error('expected a ConfigError');
}

describe('loadConfig: dev defaults', () => {
  it('fills every default from docs/ENVIRONMENTS.md', () => {
    const c = load({});
    expect(c.env).toBe('dev');
    expect(c.port).toBe(8787);
    expect(c.host).toBe('0.0.0.0');
    expect(c.logLevel).toBe('debug');
    expect(c.corsOrigin).toBe('*');
    expect(c.activeChain).toBe('solana');
    expect(c.tickIntervalMs).toBe(1_000);
    expect(c.historyMinutes).toBe(120);
    expect(c.historyLen).toBe(7_200);
    expect(c.historyDir).toBe('/srv/app/data/history');
    expect(c.patternsFile).toBe('/srv/app/data/patterns.json');
    expect(c.dataDir).toBe('/srv/app/data');
    expect(c.webDist).toBeNull();
    expect(c.trustProxy).toBe(false);
    expect(c.ws).toEqual({ maxConnections: 100, maxConnectionsPerIp: 5 });
    expect(c.simSeed).toBeNull();
    expect(c.feeds.mode).toBe('simulated');
    expect(c.feeds.fallback).toBe('simulated');
    expect(c.feeds.cex.venues).toEqual(['binance', 'coinbase', 'kraken']);
    expect(c.feeds.solana.rpcUrl).toBe('https://api.mainnet-beta.solana.com');
    expect(c.feeds.solana.venues).toEqual(['raydium', 'orca', 'meteora', 'jupiter']);
    expect(c.feeds.solana.jupiterPollMs).toBe(4_000);
    expect(c.feeds.solana.jitoTipLamports).toBe(100_000);
    expect(c.feeds.ethereum.rpcUrls).toEqual(['https://ethereum-rpc.publicnode.com']);
    expect(c.feeds.ethereum.venues).toEqual([
      'uniswap-v3-500',
      'uniswap-v3-3000',
      'sushiswap-v2',
      'curve-tricrypto',
    ]);
    expect(c.feeds.ethereum.pollMs).toBe(12_000);
    expect(c.strategy).toEqual({
      notionalUsd: 1_000,
      minNetBps: 5,
      gateMode: 'lr-or-rules',
      lrThresholdBps: 2,
      autoTrade: true,
      seedQuoteUsd: 5_000,
      seedBaseUsd: 5_000,
    });
    expect(c.llm).toEqual({
      enabled: true,
      provider: 'mock',
      model: 'claude-opus-5-5',
      effort: 'high',
      dailyBudgetUsd: 5,
      minSamples: 20,
      mineIntervalMin: 0,
      apiKey: null,
    });
    expect(c.llmEnabled).toBe(true);
  });

  it('parses numbers, booleans, lists and the off-switches', () => {
    const c = load({
      PORT: '9000',
      TICK_INTERVAL_MS: '500',
      HISTORY_MINUTES: '10',
      HISTORY_DIR: '',
      PATTERNS_FILE: '',
      AUTO_TRADE: 'false',
      CEX_VENUES: 'binance, kraken',
      ETH_RPC_URL: 'https://a.example.com, https://b.example.com',
      TRUST_PROXY: '10.0.0.0/8,172.16.0.1',
      SIM_SEED: '42',
      WEB_DIST: 'public',
      LLM_PROVIDER: 'off',
    });
    expect(c.port).toBe(9000);
    expect(c.tickIntervalMs).toBe(500);
    expect(c.historyLen).toBe(1_200);
    expect(c.historyDir).toBeNull();
    expect(c.patternsFile).toBeNull();
    expect(c.strategy.autoTrade).toBe(false);
    expect(c.feeds.cex.venues).toEqual(['binance', 'kraken']);
    expect(c.feeds.ethereum.rpcUrls).toEqual(['https://a.example.com', 'https://b.example.com']);
    expect(c.trustProxy).toEqual(['10.0.0.0/8', '172.16.0.1']);
    expect(c.simSeed).toBe(42);
    expect(c.webDist).toBe('/srv/app/public');
    expect(c.llm.enabled).toBe(false);
    expect(c.llmEnabled).toBe(false);
  });

  it('treats empty strings as unset except for the on/off paths', () => {
    expect(pickEnv({ PORT: '', HISTORY_DIR: '', PATH: '/bin' })).toEqual({ HISTORY_DIR: '' });
  });

  it('allows http RPC URLs in dev, and outside dev only towards a private host', () => {
    expect(load({ SOLANA_RPC_URL: 'http://localhost:8899' }).feeds.solana.rpcUrl).toBe(
      'http://localhost:8899',
    );
    expect(load({ SOLANA_RPC_URL: 'http://rpc.example.com:8899' }).feeds.solana.rpcUrl).toBe(
      'http://rpc.example.com:8899',
    );
    // Self-hosted nodes (AWS Node Runners) serve plain HTTP inside the VPC: that is what
    // .env.prod.example and docs/AWS_DEPLOYMENT.md prescribe, so prod must boot with it.
    const prod = load({
      ...PROD_BASE,
      SOLANA_RPC_URL: 'http://solana-rpc.internal:8899',
      ETH_RPC_URL:
        'http://10.0.2.7:8545,http://172.31.4.9:8545,https://ethereum-rpc.publicnode.com',
    });
    expect(prod.feeds.solana.rpcUrl).toBe('http://solana-rpc.internal:8899');
    expect(prod.feeds.ethereum.rpcUrls).toHaveLength(3);
    // A public host over plain HTTP is still refused outside dev.
    for (const url of ['http://rpc.example.com:8899', 'http://8.8.8.8:8899', 'http://172.32.0.1']) {
      expect(issuesOf({ ...PROD_BASE, SOLANA_RPC_URL: url }).join('\n')).toMatch(
        /solana\.rpcUrl.*https/,
      );
      expect(
        issuesOf({ APP_ENV: 'beta', CORS_ORIGIN: 'https://b.example', SOLANA_RPC_URL: url }).join(
          '\n',
        ),
      ).toMatch(/solana\.rpcUrl.*https/);
    }
  });

  it('boots prod from .env.prod.example as shipped', () => {
    const file = readFileSync(new URL('../../../.env.prod.example', import.meta.url), 'utf8');
    const env = Object.fromEntries(
      file
        .split('\n')
        .filter((line) => line.trim() !== '' && !line.startsWith('#'))
        .map((line) => {
          const at = line.indexOf('=');
          return [line.slice(0, at), line.slice(at + 1)];
        }),
    ) as Record<string, string>;
    const c = load(env);
    expect(c.env).toBe('prod');
    expect(c.feeds.mode).toBe('live');
    expect(c.llm.enabled).toBe(false);
  });

  it('rejects replayed data in prod unless the simulated-data override is set', () => {
    const replay = { ...PROD_BASE, FEEDS: 'replay', REPLAY_FILE: 'data/replay/x.jsonl' };
    expect(issuesOf(replay)).toEqual([
      'FEEDS: replay is rejected in prod unless ALLOW_SIMULATED_IN_PROD=true',
    ]);
    expect(load({ ...replay, ALLOW_SIMULATED_IN_PROD: 'true' }).feeds.mode).toBe('replay');
  });

  it('rejects credentials inside RPC URLs', () => {
    expect(issuesOf({ ETH_RPC_URL: 'https://user:pw@rpc.example.com' }).join('\n')).toMatch(
      /credentials/,
    );
  });

  it('aggregates every problem into one readable message', () => {
    expect(() => load({ PORT: 'abc', ACTIVE_CHAIN: 'bitcoin', FEEDS: 'replay' })).toThrow(
      ConfigError,
    );
    try {
      load({ PORT: 'abc', ACTIVE_CHAIN: 'bitcoin' });
    } catch (error) {
      const e = error as ConfigError;
      expect(e.message).toMatch(/^invalid configuration \(2 issues\):/);
      expect(e.message).toContain('PORT');
      expect(e.message).toContain('ACTIVE_CHAIN');
    }
    expect(issuesOf({ FEEDS: 'replay' })).toEqual(['REPLAY_FILE: required when FEEDS=replay']);
  });

  it('keeps HISTORY_DIR, REPLAY_FILE and PATTERNS_FILE inside DATA_DIR', () => {
    expect(issuesOf({ HISTORY_DIR: '/tmp/elsewhere' })[0]).toMatch(/HISTORY_DIR: must be inside/);
    expect(issuesOf({ PATTERNS_FILE: '../p.json' })[0]).toMatch(/PATTERNS_FILE: must be inside/);
    expect(
      issuesOf({ FEEDS: 'replay', REPLAY_FILE: '/etc/passwd' }).some((i) =>
        i.startsWith('REPLAY_FILE: must be inside'),
      ),
    ).toBe(true);
    const c = load({ FEEDS: 'replay', REPLAY_FILE: 'data/history/solana-2026-10-31.jsonl' });
    expect(c.feeds.replay?.file).toBe('/srv/app/data/history/solana-2026-10-31.jsonl');
    expect(c.feeds.replay?.root).toBe('/srv/app/data');
  });

  it('requires ANTHROPIC_API_KEY for the anthropic provider and never exposes it', () => {
    expect(issuesOf({ LLM_PROVIDER: 'anthropic' })).toEqual([
      'ANTHROPIC_API_KEY: required when LLM_PROVIDER=anthropic',
    ]);
    const c = load({ LLM_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'sk-ant-secret' });
    expect(c.llm.apiKey).toBe('sk-ant-secret');
    const serialised = JSON.stringify([publicConfig(c), bootSummary(c)]);
    expect(serialised).not.toContain('sk-ant-secret');
    expect(bootSummary(c).anthropicKeyPresent).toBe(true);
  });

  it('rejects an unknown LLM model id shape and unknown enum values', () => {
    expect(issuesOf({ LLM_MODEL: 'Claude Opus' })[0]).toMatch(/^LLM_MODEL/);
    expect(issuesOf({ LLM_EFFORT: 'max' })[0]).toMatch(/^LLM_EFFORT/);
    expect(issuesOf({ GATE_MODE: 'rules' })[0]).toMatch(/^GATE_MODE/);
    expect(issuesOf({ CEX_VENUES: 'binance,ftx' })[0]).toMatch(/^CEX_VENUES/);
  });
});

describe('loadConfig: beta', () => {
  it('defaults to live feeds with simulated fallback, anthropic provider, info logs', () => {
    const c = load({
      APP_ENV: 'beta',
      CORS_ORIGIN: 'https://beta.example.com',
      ANTHROPIC_API_KEY: 'sk-ant-x',
    });
    expect(c.feeds.mode).toBe('live');
    expect(c.feeds.fallback).toBe('simulated');
    expect(c.logLevel).toBe('info');
    expect(c.llm.provider).toBe('anthropic');
    expect(c.llm.enabled).toBe(true);
    expect(c.strategy.gateMode).toBe('lr-or-rules');
    expect(c.corsOrigin).toEqual(['https://beta.example.com']);
  });

  it('requires a concrete CORS_ORIGIN', () => {
    expect(issuesOf({ APP_ENV: 'beta', LLM_PROVIDER: 'mock' })).toEqual([
      'CORS_ORIGIN: required when APP_ENV=beta',
    ]);
    expect(issuesOf({ APP_ENV: 'beta', LLM_PROVIDER: 'mock', CORS_ORIGIN: '*' })[0]).toMatch(
      /'\*' is not allowed/,
    );
    expect(
      issuesOf({
        APP_ENV: 'beta',
        LLM_PROVIDER: 'mock',
        CORS_ORIGIN: 'https://x.example.com/app',
      })[0],
    ).toMatch(/not a valid origin/);
  });
});

describe('loadConfig: prod rules', () => {
  it('accepts the documented prod profile and derives llmEnabled=false', () => {
    const c = load(PROD_BASE);
    expect(c.env).toBe('prod');
    expect(c.feeds.mode).toBe('live');
    expect(c.feeds.fallback).toBe('none');
    expect(c.llm.enabled).toBe(false);
    expect(c.llm.provider).toBe('off');
    expect(c.llmEnabled).toBe(false);
    expect(c.strategy.gateMode).toBe('lr');
    expect(c.corsOrigin).toEqual(['https://arb.example.com']);
  });

  it('rejects LLM_ENABLED=true', () => {
    expect(issuesOf({ ...PROD_BASE, LLM_ENABLED: 'true' })).toEqual([
      'LLM_ENABLED: cannot be forced on in prod (it is derived from APP_ENV and LLM_PROVIDER)',
    ]);
    expect(load({ ...PROD_BASE, LLM_ENABLED: 'false' }).llmEnabled).toBe(false);
  });

  it('never enables the miner even when a provider and key are set', () => {
    const c = load({ ...PROD_BASE, LLM_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'sk-ant-x' });
    expect(c.llm.enabled).toBe(false);
    expect(c.llm.provider).toBe('off');
    expect(c.llm.apiKey).toBeNull();
  });

  it('forces GATE_MODE to lr', () => {
    expect(load({ ...PROD_BASE, GATE_MODE: 'lr-or-rules' }).strategy.gateMode).toBe('lr');
    expect(load({ ...PROD_BASE, GATE_MODE: 'lr-and-rules' }).strategy.gateMode).toBe('lr');
  });

  it('rejects simulated feeds unless ALLOW_SIMULATED_IN_PROD=true', () => {
    expect(issuesOf({ ...PROD_BASE, FEEDS: 'simulated' })).toEqual([
      'FEEDS: simulated is rejected in prod unless ALLOW_SIMULATED_IN_PROD=true',
    ]);
    const c = load({ ...PROD_BASE, FEEDS: 'simulated', ALLOW_SIMULATED_IN_PROD: 'true' });
    expect(c.feeds.mode).toBe('simulated');
    expect(c.feeds.allowSimulatedInProd).toBe(true);
  });

  it('rejects any fallback and a wildcard or missing CORS origin', () => {
    expect(issuesOf({ ...PROD_BASE, FEEDS_FALLBACK: 'simulated' })).toEqual([
      'FEEDS_FALLBACK: prod never substitutes data; must be none',
    ]);
    expect(issuesOf({ ...PROD_BASE, CORS_ORIGIN: '*' })[0]).toMatch(/CORS_ORIGIN: '\*'/);
    const { CORS_ORIGIN: _omit, ...withoutCors } = PROD_BASE;
    expect(issuesOf(withoutCors)).toEqual(['CORS_ORIGIN: required when APP_ENV=prod']);
  });
});

describe('publicConfig', () => {
  it('matches the wire schema and carries runtime overrides', () => {
    const c = load({});
    const wire = publicConfig(c, {
      activeChain: 'ethereum',
      llm: { selectedModel: 'claude-haiku-5-5', allowedModels: ['claude-haiku-5-5'] },
    });
    expect(PublicConfigWireSchema.parse(wire)).toEqual(wire);
    expect(wire.activeChain).toBe('ethereum');
    expect(wire.llm).toEqual({
      enabled: true,
      provider: 'mock',
      selectedModel: 'claude-haiku-5-5',
      allowedModels: ['claude-haiku-5-5'],
    });
    expect(Object.keys(wire)).not.toContain('feeds');
  });

  it('reports the LLM as off in prod', () => {
    const wire = publicConfig(load(PROD_BASE));
    expect(wire.llm).toEqual({
      enabled: false,
      provider: 'off',
      selectedModel: null,
      allowedModels: [],
    });
    expect(wire.gateMode).toBe('lr');
  });
});
