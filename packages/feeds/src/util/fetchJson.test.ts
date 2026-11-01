import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { FeedHttpError, FeedParseError, FeedTimeoutError, FeedUrlError } from '../errors.js';
import { createFakeClock } from '../testing/fakeClock.js';
import { createFakeFetch, jsonResponse } from '../testing/fakeFetch.js';
import { assertAllowedUrl, fetchJson } from './fetchJson.js';

const Schema = z.object({ price: z.string() });
const HOSTS = ['api.example.com'];

describe('assertAllowedUrl', () => {
  it('enforces protocol, host allow-list and no credentials', () => {
    expect(assertAllowedUrl('https://api.example.com/x', HOSTS).hostname).toBe('api.example.com');
    expect(assertAllowedUrl('https://API.example.com/x', HOSTS).hostname).toBe('api.example.com');
    expect(() => assertAllowedUrl('http://api.example.com/x', HOSTS)).toThrow(FeedUrlError);
    expect(() => assertAllowedUrl('https://evil.example.com/x', HOSTS)).toThrow(FeedUrlError);
    expect(() => assertAllowedUrl('https://user:pw@api.example.com/x', HOSTS)).toThrow(
      FeedUrlError,
    );
    expect(() => assertAllowedUrl('not a url', HOSTS)).toThrow(FeedUrlError);
    expect(assertAllowedUrl('wss://ws.example.com/v2', ['ws.example.com'], ['wss:']).protocol).toBe(
      'wss:',
    );
    expect(() => assertAllowedUrl('ws://ws.example.com/v2', ['ws.example.com'], ['wss:'])).toThrow(
      FeedUrlError,
    );
  });
});

describe('fetchJson', () => {
  it('GETs, validates and returns typed data; forwards headers and the abort signal', async () => {
    const fake = createFakeFetch({
      '/v1/price': () => jsonResponse({ price: '1.5', extra: true }),
    });
    const data = await fetchJson('https://api.example.com/v1/price', Schema, {
      allowedHosts: HOSTS,
      fetch: fake.fetch,
      headers: { 'x-api-key': 'k' },
    });
    expect(data).toEqual({ price: '1.5' });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.init.headers).toMatchObject({
      accept: 'application/json',
      'x-api-key': 'k',
    });
    expect(fake.calls[0]?.init.redirect).toBe('error');
    expect(fake.calls[0]?.init.signal).toBeInstanceOf(AbortSignal);
  });

  it('never calls fetch for a disallowed URL', async () => {
    const fake = createFakeFetch();
    await expect(
      fetchJson('https://other.example.com/x', Schema, { allowedHosts: HOSTS, fetch: fake.fetch }),
    ).rejects.toBeInstanceOf(FeedUrlError);
    expect(fake.calls).toHaveLength(0);
  });

  it('maps non-2xx to FeedHttpError with the status (451 for Binance regional blocks)', async () => {
    const fake = createFakeFetch({ '/ping': () => jsonResponse({}, 451) });
    const error = await fetchJson('https://api.example.com/ping', z.object({}), {
      allowedHosts: HOSTS,
      fetch: fake.fetch,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FeedHttpError);
    expect((error as FeedHttpError).status).toBe(451);
  });

  it('rejects bodies above maxBytes, declared or streamed', async () => {
    const big = JSON.stringify({ price: 'x'.repeat(5_000) });
    const fake = createFakeFetch({
      '/declared': () => jsonResponse({}, 200, { 'content-length': '99999' }),
      '/streamed': () => new Response(big, { status: 200 }),
    });
    await expect(
      fetchJson('https://api.example.com/declared', Schema, {
        allowedHosts: HOSTS,
        fetch: fake.fetch,
        maxBytes: 1_000,
      }),
    ).rejects.toBeInstanceOf(FeedTimeoutError);
    await expect(
      fetchJson('https://api.example.com/streamed', Schema, {
        allowedHosts: HOSTS,
        fetch: fake.fetch,
        maxBytes: 1_000,
      }),
    ).rejects.toBeInstanceOf(FeedTimeoutError);
  });

  it('times out on the injected clock by aborting the request', async () => {
    const clock = createFakeClock();
    const fake = createFakeFetch({
      '/slow': (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }),
    });
    const outcome = fetchJson('https://api.example.com/slow', Schema, {
      allowedHosts: HOSTS,
      fetch: fake.fetch,
      clock,
      timeoutMs: 2_000,
    }).then(
      () => 'resolved',
      (error: unknown) => error,
    );
    await clock.advanceAsync(2_000, 500);
    expect(await outcome).toBeInstanceOf(FeedTimeoutError);
    expect(clock.pending()).toBe(0);
  });

  it('wraps schema failures and prototype pollution in FeedParseError', async () => {
    const fake = createFakeFetch({
      '/bad': () => jsonResponse({ price: 1 }),
      '/proto': () => new Response('{"__proto__":{"x":1},"price":"1"}', { status: 200 }),
    });
    await expect(
      fetchJson('https://api.example.com/bad', Schema, { allowedHosts: HOSTS, fetch: fake.fetch }),
    ).rejects.toBeInstanceOf(FeedParseError);
    await expect(
      fetchJson('https://api.example.com/proto', Schema, {
        allowedHosts: HOSTS,
        fetch: fake.fetch,
      }),
    ).rejects.toBeInstanceOf(FeedParseError);
  });
});
