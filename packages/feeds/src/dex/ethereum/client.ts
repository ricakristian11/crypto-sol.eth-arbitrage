import { createPublicClient, fallback, http, type PublicClient, type Transport } from 'viem';
import { mainnet } from 'viem/chains';
import { FeedConfigError } from '../../errors.js';
import { assertAllowedUrl } from '../../util/fetchJson.js';

export type EthereumClient = PublicClient<Transport, typeof mainnet>;

export interface EthereumUrlSource {
  /** One or more JSON-RPC URLs; more than one becomes viem `fallback()` (ARCHITECTURE §11 row 10). */
  urls: readonly string[];
  timeoutMs?: number;
  /** Allow `http:` (local node in dev). Default false. */
  allowHttp?: boolean;
}

export interface EthereumTransportSource {
  /** Tests: `custom()` over a fake EIP-1193 provider so ABI encoding/decoding runs without a network. */
  transport: Transport;
}

export const DEFAULT_ETH_RPC_TIMEOUT_MS = 10_000;

/**
 * viem public client for mainnet with Multicall3 batching: every `readContract`/`simulateContract`
 * in one tick is aggregated into one `eth_call` (ARCHITECTURE §3.2). Retries are owned by the
 * adapter (`withRetry`), so the transports do not retry on their own.
 */
export function createEthereumClient(
  source: EthereumUrlSource | EthereumTransportSource,
): EthereumClient {
  if ('transport' in source) {
    return createPublicClient({
      chain: mainnet,
      transport: source.transport,
      batch: { multicall: true },
    });
  }
  if (source.urls.length === 0)
    throw new FeedConfigError('at least one Ethereum RPC URL is required');
  const protocols = source.allowHttp === true ? ['https:', 'http:'] : ['https:'];
  const transports = source.urls.map((url) => {
    const parsed = assertAllowedUrl(url, [new URL(url).hostname], protocols);
    return http(parsed.toString(), {
      timeout: source.timeoutMs ?? DEFAULT_ETH_RPC_TIMEOUT_MS,
      retryCount: 0,
    });
  });
  const transport =
    transports.length === 1 && transports[0] !== undefined
      ? transports[0]
      : fallback(transports, { retryCount: 0 });
  return createPublicClient({ chain: mainnet, transport, batch: { multicall: true } });
}
