import { describe, expect, it } from 'vitest';
import { FeedHttpError, MAX_ERROR_MESSAGE_CHARS, errorMessage, redactUrls } from './errors.js';

/** What viem's HttpRequestError looks like when the RPC URL carries a provider key in its path. */
const VIEM_STYLE = [
  'HTTP request failed.',
  '',
  'Status: 429',
  'URL: https://eth-mainnet.g.alchemy.com/v2/AbCdEf0123456789secretkey',
  'Request body: {"method":"eth_call","params":[{"to":"0x61ff"}]}',
  '',
  'Details: Too Many Requests',
  'Version: viem@2.57.13',
].join('\n');

describe('redactUrls', () => {
  it('keeps scheme and host and drops path, query, fragment and userinfo', () => {
    expect(redactUrls('see https://rpc.example.com/v2/KEY123?token=abc#frag now')).toBe(
      'see https://rpc.example.com now',
    );
    expect(redactUrls('wss://user:pw@ws.example.com:8900/path')).toBe('wss://ws.example.com:8900');
    expect(redactUrls('http://10.0.0.5:8545/secret and ws://node:8546/x')).toBe(
      'http://10.0.0.5:8545 and ws://node:8546',
    );
  });

  it('leaves text without URLs untouched', () => {
    expect(redactUrls('curve-tricrypto: coins(2) is not WETH')).toBe(
      'curve-tricrypto: coins(2) is not WETH',
    );
    expect(redactUrls('')).toBe('');
  });
});

describe('errorMessage', () => {
  it('never carries the path of an RPC URL (provider keys live there)', () => {
    const message = errorMessage(new Error(VIEM_STYLE));
    expect(message).not.toContain('secretkey');
    expect(message).not.toContain('/v2/');
    expect(message).toContain('https://eth-mainnet.g.alchemy.com');
    expect(message).toContain('Status: 429');
    expect(message).not.toContain('\n');
  });

  it('redacts the URL kept by FeedHttpError', () => {
    const error = new FeedHttpError(500, 'https://rpc.example.com/v3/KEY');
    expect(errorMessage(error)).toBe('HTTP 500 from https://rpc.example.com');
  });

  it('caps the length and handles non-Error values', () => {
    const long = errorMessage(new Error('x'.repeat(MAX_ERROR_MESSAGE_CHARS + 50)));
    expect(long.length).toBe(MAX_ERROR_MESSAGE_CHARS + 1);
    expect(long.endsWith('…')).toBe(true);
    expect(errorMessage('plain https://a.b/c')).toBe('plain https://a.b');
    expect(errorMessage(42)).toBe('unknown error');
    expect(errorMessage(undefined)).toBe('unknown error');
  });
});
