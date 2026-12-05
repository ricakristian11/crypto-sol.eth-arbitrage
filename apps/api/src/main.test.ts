/**
 * Boot smoke test: the exact command playwright.config.ts uses (`tsx src/main.ts` with the
 * simulated/mock environment) must come up, answer /api/health, never print a key and exit 0 on
 * SIGTERM. Loopback only; no network. SECURITY §3.13: `--disallow-code-generation-from-strings`
 * is NOT used because Fastify's router (find-my-way) compiles parameter objects with `new
 * Function` even when no route has a schema; see README.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HealthWireSchema, PublicConfigWireSchema, type HealthWire } from '@arb/core';
import { afterEach, describe, expect, it } from 'vitest';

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

interface ApiProcess {
  output: () => string;
  exited: () => boolean;
  exit: Promise<number | null>;
  stop: () => void;
}

/** Starts `main.ts` the way `tsx src/main.ts` does, from `cwd`, and collects stdout + stderr. */
function startApi(cwd: string, entry: string, env: NodeJS.ProcessEnv): ApiProcess {
  // An absolute loader URL: the working directory may be a temp dir with no node_modules.
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
  const child = spawn(process.execPath, ['--import', tsx, entry], {
    cwd,
    env,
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
  return {
    output: () => output,
    exited: () => exited,
    exit,
    stop: () => {
      child.kill('SIGTERM');
    },
  };
}

let tempRoot: string | null = null;
afterEach(() => {
  if (tempRoot !== null) rmSync(tempRoot, { recursive: true, force: true });
  tempRoot = null;
});

describe('main.ts', () => {
  it('boots like playwright starts it, serves /api/health, hides keys and stops on SIGTERM', async () => {
    const port = await freePort();
    const api = startApi(API_DIR, 'src/main.ts', {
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
    });
    try {
      const health = await waitForHealth(
        `http://127.0.0.1:${String(port)}/api/health`,
        () => !api.exited(),
        20_000,
      );
      expect(health.ok).toBe(true);
      expect(health.env).toBe('dev');
      expect(health.chains.solana.source).toBe('simulated');
      expect(health.llm.provider).toBe('mock');
    } finally {
      api.stop();
    }
    expect(await api.exit).toBe(0);
    expect(api.output()).toContain('api listening');
    expect(api.output()).toContain('shutdown complete');
    expect(api.output()).not.toContain(SECRET);
  }, 40_000);

  it('applies a .env at the workspace root when started from the package directory', async () => {
    // The layout `pnpm dev` produces: cwd is <root>/apps/api, the developer's .env is at <root>.
    tempRoot = mkdtempSync(path.join(os.tmpdir(), 'arb-main-'));
    const cwd = path.join(tempRoot, 'apps', 'api');
    mkdirSync(cwd, { recursive: true });
    writeFileSync(path.join(tempRoot, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*'\n");
    writeFileSync(
      path.join(tempRoot, '.env'),
      [
        'APP_ENV=dev',
        'FEEDS=simulated',
        'SIM_SEED=7',
        'ACTIVE_CHAIN=ethereum',
        'LLM_PROVIDER=off',
        'MIN_NET_BPS=9',
        'HISTORY_DIR=',
        'PATTERNS_FILE=',
        'LOG_LEVEL=info',
        `JUPITER_API_KEY=${SECRET}`,
        'PORT=1', // already set in the real environment below: must not win
        '',
      ].join('\n'),
    );
    const port = await freePort();
    const api = startApi(cwd, path.join(API_DIR, 'src', 'main.ts'), {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      PORT: String(port),
    });
    const base = `http://127.0.0.1:${String(port)}`;
    try {
      const health = await waitForHealth(`${base}/api/health`, () => !api.exited(), 20_000);
      expect(health.llm.provider).toBe('off');
      const config = PublicConfigWireSchema.parse(await (await fetch(`${base}/api/config`)).json());
      expect(config.activeChain).toBe('ethereum');
      expect(config.minNetBps).toBe(9);
    } finally {
      api.stop();
    }
    expect(await api.exit).toBe(0);
    expect(api.output()).toContain('.env (workspace root)');
    expect(api.output()).not.toContain(SECRET);
  }, 40_000);
});
