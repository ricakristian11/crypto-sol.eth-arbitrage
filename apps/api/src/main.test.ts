/**
 * Boot smoke test: the exact command playwright.config.ts uses (`tsx src/main.ts` with the
 * simulated/mock environment) must come up, answer /api/health, never print a key and exit 0 on
 * SIGTERM. Loopback only; no network. SECURITY §3.13: `--disallow-code-generation-from-strings`
 * is NOT used because Fastify's router (find-my-way) compiles parameter objects with `new
 * Function` even when no route has a schema; see README.
 */
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HealthWireSchema, type HealthWire } from '@arb/core';
import { describe, expect, it } from 'vitest';

const API_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SECRET = 'jup-secret-never-logged';

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('no port'));
        return;
      }
      probe.close(() => resolve(address.port));
    });
  });
}

async function waitForHealth(url: string, alive: () => boolean, ms: number): Promise<HealthWire> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!alive()) throw new Error('the api exited before /api/health answered');
    try {
      const res = await fetch(url);
      if (res.ok) return HealthWireSchema.parse(await res.json());
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`timed out waiting for ${url}`);
}

describe('main.ts', () => {
  it('boots like playwright starts it, serves /api/health, hides keys and stops on SIGTERM', async () => {
    const port = await freePort();
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
      cwd: API_DIR,
      env: {
        ...process.env,
        APP_ENV: 'dev',
        FEEDS: 'simulated',
        LLM_PROVIDER: 'mock',
        PORT: String(port),
        SIM_SEED: '7',
        HISTORY_DIR: '',
        PATTERNS_FILE: '',
        LOG_LEVEL: 'info',
        JUPITER_API_KEY: SECRET,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    let exited = false;
    const exit = new Promise<number | null>((resolve) => {
      child.once('exit', (code) => {
        exited = true;
        resolve(code);
      });
    });
    try {
      const health = await waitForHealth(
        `http://127.0.0.1:${String(port)}/api/health`,
        () => !exited,
        20_000,
      );
      expect(health.ok).toBe(true);
      expect(health.env).toBe('dev');
      expect(health.chains.solana.source).toBe('simulated');
      expect(health.llm.provider).toBe('mock');
    } finally {
      child.kill('SIGTERM');
    }
    expect(await exit).toBe(0);
    expect(output).toContain('api listening');
    expect(output).toContain('shutdown complete');
    expect(output).not.toContain(SECRET);
  }, 40_000);
});
