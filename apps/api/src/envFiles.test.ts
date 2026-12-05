import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { bootSummary, loadConfig } from './config.js';
import { findWorkspaceRoot, loadEnvFiles } from './envFiles.js';

let root: string | null = null;
afterEach(() => {
  if (root !== null) rmSync(root, { recursive: true, force: true });
  root = null;
});

/** `<tmp>/pnpm-workspace.yaml` + `<tmp>/apps/api` (the cwd pnpm gives the API's scripts). */
function workspace(): { root: string; cwd: string } {
  root = mkdtempSync(path.join(os.tmpdir(), 'arb-env-'));
  const cwd = path.join(root, 'apps', 'api');
  mkdirSync(cwd, { recursive: true });
  writeFileSync(path.join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*'\n");
  return { root, cwd };
}

describe('loadEnvFiles', () => {
  it('finds the workspace root by walking up to pnpm-workspace.yaml', () => {
    const ws = workspace();
    expect(findWorkspaceRoot(ws.cwd)).toBe(ws.root);
    expect(findWorkspaceRoot(ws.root)).toBe(ws.root);
    const outside = mkdtempSync(path.join(os.tmpdir(), 'arb-env-none-'));
    try {
      // Nothing above a fresh temp directory is a pnpm workspace on a test machine.
      expect(findWorkspaceRoot(outside)).toBeNull();
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('loads a .env at the workspace root when the API runs from apps/api', () => {
    const ws = workspace();
    writeFileSync(
      path.join(ws.root, '.env'),
      'FEEDS=live\nLLM_PROVIDER=off\nACTIVE_CHAIN=ethereum\n',
    );
    const env: Record<string, string | undefined> = {};
    expect(loadEnvFiles({ cwd: ws.cwd, env })).toEqual(['.env (workspace root)']);
    expect(env).toEqual({ FEEDS: 'live', LLM_PROVIDER: 'off', ACTIVE_CHAIN: 'ethereum' });
    const config = loadConfig(env, { cwd: ws.cwd });
    expect(config.feeds.mode).toBe('live');
    expect(config.activeChain).toBe('ethereum');
  });

  it('reads <cwd>/.env first and never overrides a variable that is already set', () => {
    const ws = workspace();
    writeFileSync(path.join(ws.cwd, '.env'), 'PORT=9001\nACTIVE_CHAIN=ethereum\n');
    writeFileSync(path.join(ws.root, '.env'), 'PORT=9002\nACTIVE_CHAIN=solana\nMIN_NET_BPS=9\n');
    const env: Record<string, string | undefined> = { PORT: '9000', HISTORY_DIR: '' };
    expect(loadEnvFiles({ cwd: ws.cwd, env })).toEqual(['.env (cwd)', '.env (workspace root)']);
    expect(env).toEqual({
      PORT: '9000', // the real environment wins over both files
      HISTORY_DIR: '', // an explicit empty value is "set" (it switches recording off)
      ACTIVE_CHAIN: 'ethereum', // <cwd>/.env wins over the workspace root
      MIN_NET_BPS: '9',
    });
  });

  it('reports nothing when there is no file, and reads the root once when cwd is the root', () => {
    const ws = workspace();
    expect(loadEnvFiles({ cwd: ws.cwd, env: {} })).toEqual([]);
    writeFileSync(path.join(ws.root, '.env'), 'PORT=9003\n');
    const env: Record<string, string | undefined> = {};
    expect(loadEnvFiles({ cwd: ws.root, env })).toEqual(['.env (cwd)']);
    expect(env.PORT).toBe('9003');
  });

  it('names the loaded files in the boot summary, never their values', () => {
    const ws = workspace();
    writeFileSync(path.join(ws.root, '.env'), 'JUPITER_API_KEY=jup-secret-value\n');
    const env: Record<string, string | undefined> = {};
    const files = loadEnvFiles({ cwd: ws.cwd, env });
    const summary = bootSummary(loadConfig(env, { cwd: ws.cwd }), files);
    expect(summary.envFiles).toBe('.env (workspace root)');
    expect(summary.jupiterKeyPresent).toBe(true);
    expect(JSON.stringify(summary)).not.toContain('jup-secret-value');
    expect(JSON.stringify(summary)).not.toContain(ws.root);
    expect(bootSummary(loadConfig({}, { cwd: ws.cwd })).envFiles).toBe('none');
  });
});
