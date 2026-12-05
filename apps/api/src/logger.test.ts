import { describe, expect, it } from 'vitest';
import { bootSummary, loadConfig } from './config.js';
import { REDACT_CENSOR, createLogger, prettyTransportAvailable } from './logger.js';

function capture(): { lines: () => string[]; write: (chunk: string) => void } {
  const chunks: string[] = [];
  return {
    lines: () =>
      chunks
        .join('')
        .split('\n')
        .filter((l) => l !== ''),
    write: (c) => chunks.push(c),
  };
}

describe('createLogger', () => {
  it('redacts API keys and auth headers at any supported depth', () => {
    const out = capture();
    const logger = createLogger({ env: 'beta', logLevel: 'info' }, { destination: out });
    logger.info(
      {
        ANTHROPIC_API_KEY: 'sk-ant-top',
        config: { ANTHROPIC_API_KEY: 'sk-ant-nested', JUPITER_API_KEY: 'jup-nested', apiKey: 'k' },
        req: { headers: { authorization: 'Bearer abc', cookie: 'session=1' } },
        upstream: { headers: { authorization: 'Bearer def', cookie: 'session=2', host: 'x' } },
        token: 't0',
        nested: { secret: 's1', password: 'p1' },
      },
      'boot',
    );
    const text = out.lines().join('\n');
    for (const leak of [
      'sk-ant-top',
      'sk-ant-nested',
      'jup-nested',
      'Bearer abc',
      'session=1',
      'Bearer def',
      'session=2',
      't0',
      's1',
      'p1',
    ]) {
      expect(text).not.toContain(leak);
    }
    expect(text).toContain(REDACT_CENSOR);
    expect(text).toContain('"host":"x"');
    const line = JSON.parse(out.lines()[0] ?? '{}') as Record<string, unknown>;
    expect(line.env).toBe('beta');
    expect(line.msg).toBe('boot');
  });

  it('logs requests by method, url and ip only', () => {
    const out = capture();
    const logger = createLogger({ env: 'prod', logLevel: 'debug' }, { destination: out });
    logger.debug(
      {
        req: { method: 'GET', url: '/api/health', ip: '10.0.0.1', headers: { authorization: 'x' } },
      },
      'request',
    );
    const line = JSON.parse(out.lines()[0] ?? '{}') as { req: Record<string, unknown> };
    expect(line.req).toEqual({ method: 'GET', url: '/api/health', ip: '10.0.0.1' });
  });

  it('honours the level', () => {
    const out = capture();
    const logger = createLogger({ env: 'prod', logLevel: 'warn' }, { destination: out });
    logger.info({}, 'hidden');
    logger.warn({}, 'shown');
    expect(out.lines()).toHaveLength(1);
    expect(out.lines()[0]).toContain('shown');
  });
  it('falls back to JSON lines in dev when pino-pretty is not installed (the production image)', () => {
    const missing = (id: string): string => {
      throw new Error(`Cannot find module '${id}'`);
    };
    expect(prettyTransportAvailable(missing)).toBe(false);
    // Installed in the workspace as a devDependency, so `pnpm dev` keeps the pretty output.
    expect(prettyTransportAvailable()).toBe(true);
    // Before the fallback this threw `unable to determine transport target for "pino-pretty"`.
    const logger = createLogger({ env: 'dev', logLevel: 'silent' }, { resolveTransport: missing });
    expect(() => {
      logger.info({}, 'boot');
    }).not.toThrow();
    expect(logger.level).toBe('silent');
  });
  it('writes the boot summary as valid JSON with a single env key', () => {
    const out = capture();
    const config = loadConfig({ APP_ENV: 'dev' }, { cwd: '/srv/app' });
    const logger = createLogger(config, { destination: out });
    logger.info(bootSummary(config), 'api starting');
    const line = out.lines()[0] ?? '';
    expect(line.match(/"env":/g)).toHaveLength(1);
    expect((JSON.parse(line) as { env: string; feeds: string }).env).toBe('dev');
    expect((JSON.parse(line) as { env: string; feeds: string }).feeds).toBe('simulated');
  });
});
