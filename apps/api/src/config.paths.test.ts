/**
 * Path and proxy rules of loadConfig (docs/ENVIRONMENTS.md "Rules enforced in code"): the data root
 * and what is derived from it, history retention and the TRUST_PROXY list.
 */
import { createFakeClock } from '@arb/feeds';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, type AppConfig } from './config.js';
import { silentLogger } from './logger.js';
import { buildServer } from './server.js';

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

describe('loadConfig: TRUST_PROXY', () => {
  it('rejects entries that are not IP addresses or valid CIDRs', () => {
    const bad = [
      '10.0.0.0/33',
      'cafe',
      '....',
      '1.2.3',
      'fd00::/129',
      '10.0.0.0/',
      'true',
      // "Trust everything" is what `true` means; proxy-addr refuses a zero prefix as well.
      '0.0.0.0/0',
      '::/0',
      'fe80::1%eth0',
    ];
    for (const entry of bad) {
      expect(issuesOf({ TRUST_PROXY: entry })).toEqual([
        `TRUST_PROXY: '${entry}' is not an IP address or CIDR (prefix 1-32 for IPv4, 1-128 for IPv6)`,
      ]);
    }
    // One bad entry does not hide the others, and good entries are not reported.
    const issues = issuesOf({ TRUST_PROXY: '10.0.0.0/8, 10.0.0.0/33, cafe' });
    expect(issues.length).toBe(2);
    expect(issues[0]).toContain("'10.0.0.0/33'");
    expect(issues[1]).toContain("'cafe'");
  });

  it('accepts IPv4 and IPv6 addresses and ranges, and Fastify compiles every accepted entry', async () => {
    const entries = [
      '10.0.0.0/8',
      '172.16.0.1',
      '192.168.1.7/32',
      '::1',
      'fd00::/8',
      '2001:db8::/32',
      '::ffff:10.0.0.1',
      '2001:db8::1/128',
    ];
    const config = load({ TRUST_PROXY: entries.join(', '), HISTORY_DIR: '', PATTERNS_FILE: '' });
    expect(config.trustProxy).toEqual(entries);
    const app = await buildServer(config, { logger: silentLogger(), clock: createFakeClock() });
    await app.close();
  });
});
