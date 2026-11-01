import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestServer, type TestServer } from '../testing/testServer.js';

let server: TestServer | null = null;
let dir: string | null = null;
afterEach(async () => {
  await server?.close();
  server = null;
  if (dir !== null) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

describe('static dashboard', () => {
  it('serves the build, falls back to index.html for SPA paths and blocks traversal and dotfiles', async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'arb-web-'));
    const dist = path.join(dir, 'dist');
    mkdirSync(path.join(dist, 'assets'), { recursive: true });
    writeFileSync(path.join(dist, 'index.html'), '<!doctype html><title>dash</title>');
    writeFileSync(path.join(dist, 'assets', 'app.js'), 'console.log(1)');
    writeFileSync(path.join(dist, '.secret'), 'nope');
    writeFileSync(path.join(dir, 'outside.txt'), 'outside');
    server = await createTestServer({ WEB_DIST: dist });
    const { app } = server;

    const index = await app.inject({ url: '/' });
    expect(index.statusCode).toBe(200);
    expect(index.headers['content-type']).toContain('text/html');
    expect(index.body).toContain('dash');
    expect(index.headers['x-frame-options']).toBe('DENY');

    const asset = await app.inject({ url: '/assets/app.js' });
    expect(asset.statusCode).toBe(200);
    expect(asset.body).toBe('console.log(1)');

    const spa = await app.inject({ url: '/paper/trades' });
    expect(spa.statusCode).toBe(200);
    expect(spa.body).toContain('dash');

    for (const url of [
      '/.secret',
      '/../outside.txt',
      '/..%2Foutside.txt',
      '/assets/../../outside.txt',
      '/assets/..%2f..%2foutside.txt',
      '/%2e%2e/outside.txt',
      '/missing.js',
    ]) {
      const res = await app.inject({ url });
      expect(res.statusCode, url).toBe(404);
      expect(res.body, url).not.toContain('outside');
      expect(res.body, url).not.toContain('nope');
    }
    expect((await app.inject({ url: '/api/health' })).statusCode).toBe(200);
    expect((await app.inject({ url: '/api/missing' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: '/paper/trades' })).statusCode).toBe(404);
  });

  it('refuses a WEB_DIST that is not a directory', async () => {
    await expect(createTestServer({ WEB_DIST: '/definitely/not/here' })).rejects.toThrow(
      /WEB_DIST/,
    );
  });
});
