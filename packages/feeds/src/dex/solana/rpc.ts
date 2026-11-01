import {
  createSolanaRpc,
  createSolanaRpcFromTransport,
  type Address,
  type GetMultipleAccountsApi,
  type GetRecentPrioritizationFeesApi,
  type Rpc,
  type RpcTransport,
} from '@solana/kit';
import { FeedConfigError } from '../../errors.js';
import { assertAllowedUrl } from '../../util/fetchJson.js';

/** Account as returned by `getMultipleAccounts` with `encoding: 'base64'`. */
export interface SolanaAccountInfo {
  /** `[base64 payload, 'base64']`. */
  data: readonly [string, string];
  owner: string;
}

export interface SolanaPrioritizationFee {
  prioritizationFee: bigint;
  slot: bigint;
}

/**
 * The two read-only RPC methods this package uses (BLOCKCHAIN_PRINCIPLES: read-only RPC). Narrow
 * on purpose so tests can inject a fake and so no method that writes can be reached by mistake.
 */
export interface SolanaRpcLike {
  getMultipleAccounts(
    addresses: readonly Address[],
    signal?: AbortSignal,
  ): Promise<readonly (SolanaAccountInfo | null)[]>;
  getRecentPrioritizationFees(signal?: AbortSignal): Promise<readonly SolanaPrioritizationFee[]>;
}

type KitRpc = Rpc<GetMultipleAccountsApi & GetRecentPrioritizationFeesApi>;

function wrap(rpc: KitRpc): SolanaRpcLike {
  return {
    async getMultipleAccounts(addresses, signal) {
      const response = await rpc
        .getMultipleAccounts(addresses, { encoding: 'base64' })
        .send({ abortSignal: signal });
      return response.value.map((account) =>
        account === null ? null : { data: account.data, owner: account.owner },
      );
    },
    async getRecentPrioritizationFees(signal) {
      const fees = await rpc.getRecentPrioritizationFees().send({ abortSignal: signal });
      return fees.map((f) => ({ prioritizationFee: f.prioritizationFee, slot: f.slot }));
    },
  };
}

export interface SolanaRpcUrlSource {
  url: string;
  /** Hosts the URL may point to; defaults to the URL's own host (the URL comes from trusted config). */
  allowedHosts?: readonly string[];
  /** Allow `http:` (local validator in dev). Default false. */
  allowHttp?: boolean;
}

export interface SolanaRpcTransportSource {
  transport: RpcTransport;
}

/**
 * `@solana/kit` client over the configured URL (`createSolanaRpc(url)`), or over an injected
 * transport (tests: a fake that answers JSON-RPC envelopes so kit's real decoding runs).
 */
export function createSolanaRpcClient(
  source: SolanaRpcUrlSource | SolanaRpcTransportSource,
): SolanaRpcLike {
  if ('transport' in source) return wrap(createSolanaRpcFromTransport(source.transport));
  let parsed: URL;
  try {
    parsed = new URL(source.url);
  } catch {
    // The value is withheld on purpose: a malformed RPC URL may still carry a provider key.
    throw new FeedConfigError('invalid Solana RPC URL');
  }
  const protocols = source.allowHttp === true ? ['https:', 'http:'] : ['https:'];
  assertAllowedUrl(source.url, source.allowedHosts ?? [parsed.hostname], protocols);
  return wrap(createSolanaRpc(source.url));
}
