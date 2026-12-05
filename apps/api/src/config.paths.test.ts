/**
 * Path and proxy rules of loadConfig (docs/ENVIRONMENTS.md "Rules enforced in code"): the data root
 * and what is derived from it, history retention and the TRUST_PROXY list.
 */
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, type AppConfig } from './config.js';

const CWD = '/srv/app';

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

describe('loadConfig: DATA_DIR', () => {
  it('derives the HISTORY_DIR and PATTERNS_FILE defaults from DATA_DIR', () => {
    const moved = load({ DATA_DIR: '/var/lib/arb' });
    expect(moved.dataDir).toBe('/var/lib/arb');
    expect(moved.historyDir).toBe('/var/lib/arb/history');
    expect(moved.patternsFile).toBe('/var/lib/arb/patterns.json');

    const relative = load({ DATA_DIR: 'state' });
    expect(relative.dataDir).toBe('/srv/app/state');
    expect(relative.historyDir).toBe('/srv/app/state/history');
    expect(relative.patternsFile).toBe('/srv/app/state/patterns.json');
  });

  it('keeps the off-switches and explicit paths when DATA_DIR moves', () => {
    const off = load({ DATA_DIR: '/var/lib/arb', HISTORY_DIR: '', PATTERNS_FILE: '' });
    expect(off.historyDir).toBeNull();
    expect(off.patternsFile).toBeNull();

    const explicit = load({
      DATA_DIR: '/var/lib/arb',
      HISTORY_DIR: '/var/lib/arb/jsonl',
      PATTERNS_FILE: '/var/lib/arb/rules/p.json',
    });
    expect(explicit.historyDir).toBe('/var/lib/arb/jsonl');
    expect(explicit.patternsFile).toBe('/var/lib/arb/rules/p.json');

    // An explicit path is still resolved against cwd, so it must be moved with the root.
    expect(issuesOf({ DATA_DIR: '/var/lib/arb', HISTORY_DIR: 'data/history' })).toEqual([
      'HISTORY_DIR: must be inside DATA_DIR (/var/lib/arb)',
    ]);
  });
});
