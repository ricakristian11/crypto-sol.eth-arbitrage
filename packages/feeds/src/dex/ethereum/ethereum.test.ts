import { ETHEREUM_GAS_UNITS, USDC_ETHEREUM, WETH, parseUnits } from '@arb/core';
import {
  custom,
  decodeFunctionData,
  encodeFunctionResult,
  isAddressEqual,
  multicall3Abi,
  numberToHex,
  type Address,
  type Hex,
} from 'viem';
import { describe, expect, it } from 'vitest';
import { FeedBootError } from '../../errors.js';
import { createFakeClock, settle } from '../../testing/fakeClock.js';
import { createRecordingSink } from '../../testing/fakeSink.js';
import {
  CURVE_TRICRYPTO_USDC_ADDRESS,
  MULTICALL3_ADDRESS,
  QUOTER_V2_ADDRESS,
  SUSHI_ROUTER02_ADDRESS,
  UNISWAP_V3_FACTORY_ADDRESS,
  ZERO_ADDRESS,
  curveTricryptoAbi,
  quoterV2Abi,
  uniswapV2RouterAbi,
  uniswapV3FactoryAbi,
} from './abis.js';
import { ETHEREUM_TX_OVERHEAD_GAS, EthereumDexAdapter } from './adapter.js';
import { USDC_ADDRESS, WETH_ADDRESS } from './addresses.js';
import { assertUniswapV3Pool } from './boot.js';
import { createEthereumClient } from './client.js';
import { assertCurveCoins } from './curve.js';
import { MIN_PRIORITY_FEE_WEI, feeStateFromHistory } from './gas.js';
import { quoteUniswapV3 } from './quoter.js';

/**
 * Fake EIP-1193 provider: every `eth_call` is ABI-decoded with viem, answered from a tiny pricing
 * model and ABI-encoded back, including Multicall3 `aggregate3` batches, so viem's real encoding,
 * batching and decoding run without a network.
 */
const MID = 3_000;
const POOL = '0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640' as const;
const WBTC = '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599' as const;

interface FakeNode {
  request(args: { method: string; params?: unknown }): Promise<unknown>;
  calls: { to: Address; data: Hex }[];
  rpcCalls: string[];
  coin2: Address;
  baseFees: bigint[];
  rewards: bigint[][];
  /** Contracts whose calls revert inside a Multicall3 batch (`success: false`). */
  reverting: Address[];
}

/** Uniswap fee tiers are in hundredths of a bp: 500 → 5 bps. */
function v3Fee(fee: number): bigint {
  return BigInt(fee) / 100n;
}

/** Out amount with a proportional fee and a 1 bp impact, in the output token's units. */
function swapOut(amountIn: bigint, feeBps: bigint, buy: boolean): bigint {
  const afterFee = (amountIn * (10_000n - feeBps)) / 10_000n;
  const impact = (afterFee * 9_999n) / 10_000n;
  // buy: USDC (6 dp) → WETH (18 dp); sell: WETH → USDC
  return buy
    ? (impact * 10n ** 18n) / (BigInt(MID) * 10n ** 6n)
    : (impact * BigInt(MID) * 10n ** 6n) / 10n ** 18n;
}

function createFakeNode(): FakeNode {
  const node: FakeNode = {
    calls: [],
    rpcCalls: [],
    coin2: WETH_ADDRESS,
    reverting: [],
    baseFees: Array.from({ length: 11 }, (_, i) => 2_000_000_000n + BigInt(i) * 10_000_000n),
    rewards: Array.from({ length: 10 }, (_, i) => [500_000_000n + BigInt(i % 3) * 100_000_000n]),
    request: ({ method, params }) => {
      node.rpcCalls.push(method);
      switch (method) {
        case 'eth_call': {
          const [tx] = params as [{ to: Address; data: Hex }];
          return Promise.resolve(dispatch(tx.to, tx.data));
        }
        case 'eth_feeHistory':
          return Promise.resolve({
            oldestBlock: '0x1',
            baseFeePerGas: node.baseFees.map((v) => numberToHex(v)),
            gasUsedRatio: node.rewards.map(() => 0.5),
            reward: node.rewards.map((r) => r.map((v) => numberToHex(v))),
          });
        case 'eth_chainId':
          return Promise.resolve('0x1');
        default:
          return Promise.reject(new Error(`unexpected method ${method}`));
      }
    },
  };

  const dispatch = (to: Address, data: Hex): Hex => {
    node.calls.push({ to, data });
    if (isAddressEqual(to, MULTICALL3_ADDRESS)) {
      const { args } = decodeFunctionData({ abi: multicall3Abi, data });
      const calls = args[0] as readonly { target: Address; callData: Hex }[];
      const results = calls.map((c): { success: boolean; returnData: Hex } =>
        node.reverting.some((address) => isAddressEqual(address, c.target))
          ? { success: false, returnData: '0x' }
          : { success: true, returnData: dispatch(c.target, c.callData) },
      );
      return encodeFunctionResult({
        abi: multicall3Abi,
        functionName: 'aggregate3',
        result: results,
      });
    }
    if (isAddressEqual(to, QUOTER_V2_ADDRESS)) {
      const { args } = decodeFunctionData({ abi: quoterV2Abi, data });
      const [p] = args;
      const buy = isAddressEqual(p.tokenIn, USDC_ADDRESS);
      const out = swapOut(p.amountIn, v3Fee(p.fee), buy);
      return encodeFunctionResult({
        abi: quoterV2Abi,
        functionName: 'quoteExactInputSingle',
        result: [out, 0n, 1, p.fee === 500 ? 118_000n : 121_000n],
      });
    }
    if (isAddressEqual(to, UNISWAP_V3_FACTORY_ADDRESS)) {
      const decoded = decodeFunctionData({ abi: uniswapV3FactoryAbi, data });
      if (decoded.functionName === 'getPool') {
        return encodeFunctionResult({
          abi: uniswapV3FactoryAbi,
          functionName: 'getPool',
          result: POOL,
        });
      }
      const fee = decoded.args[0];
      return encodeFunctionResult({
        abi: uniswapV3FactoryAbi,
        functionName: 'feeAmountTickSpacing',
        result: fee === 500 ? 10 : fee === 3000 ? 60 : 0,
      });
    }
    if (isAddressEqual(to, SUSHI_ROUTER02_ADDRESS)) {
      const { args } = decodeFunctionData({ abi: uniswapV2RouterAbi, data });
      const [amountIn, path] = args;
      const buy = isAddressEqual(path[0] ?? ZERO_ADDRESS, USDC_ADDRESS);
      return encodeFunctionResult({
        abi: uniswapV2RouterAbi,
        functionName: 'getAmountsOut',
        result: [amountIn, swapOut(amountIn, 30n, buy)],
      });
    }
    if (isAddressEqual(to, CURVE_TRICRYPTO_USDC_ADDRESS)) {
      const decoded = decodeFunctionData({ abi: curveTricryptoAbi, data });
      if (decoded.functionName === 'coins') {
        const idx = decoded.args[0];
        const coin = idx === 0n ? USDC_ADDRESS : idx === 1n ? WBTC : node.coin2;
        return encodeFunctionResult({
          abi: curveTricryptoAbi,
          functionName: 'coins',
          result: coin,
        });
      }
      const [i, , dx] = decoded.args;
      return encodeFunctionResult({
        abi: curveTricryptoAbi,
        functionName: 'get_dy',
        result: swapOut(dx, 4n, i === 0n),
      });
    }
    throw new Error(`unexpected call to ${to}`);
  };
  return node;
}

function clientFor(node: FakeNode) {
  return createEthereumClient({ transport: custom(node) });
}

describe('ethereum calls through viem with a fake EIP-1193 node', () => {
  it('quotes QuoterV2 both directions via simulateContract and returns the gas estimate', async () => {
    const node = createFakeNode();
    const q = await quoteUniswapV3(clientFor(node), 500, 1_000, MID);
    expect(q.amountInBuy).toBe(parseUnits(1_000, USDC_ETHEREUM.decimals));
    expect(q.amountInSell).toBe(parseUnits(1_000 / MID, WETH.decimals));
    expect(q.amountOutBuy).toBe(swapOut(q.amountInBuy, 5n, true));
    expect(q.amountOutSell).toBe(swapOut(q.amountInSell, 5n, false));
    expect(q.gasEstimate).toBe(118_000);
    // simulateContract opts out of Multicall3 batching (viem passes batch: false): one eth_call per leg
    expect(node.rpcCalls.filter((m) => m === 'eth_call')).toHaveLength(2);
    expect(node.calls.filter((c) => isAddressEqual(c.to, MULTICALL3_ADDRESS))).toHaveLength(0);
    expect(node.calls.filter((c) => isAddressEqual(c.to, QUOTER_V2_ADDRESS))).toHaveLength(2);
  });

  it('runs the boot invariants and fails on a wrong Curve coin order or a disabled fee tier', async () => {
    const node = createFakeNode();
    await expect(assertUniswapV3Pool(clientFor(node), 500)).resolves.toBeUndefined();
    await expect(assertCurveCoins(clientFor(node))).resolves.toBeUndefined();
    node.coin2 = WBTC;
    await expect(assertCurveCoins(clientFor(node))).rejects.toBeInstanceOf(FeedBootError);
    await expect(
      assertUniswapV3Pool(clientFor(node), 10_000 as unknown as 500),
    ).rejects.toBeInstanceOf(FeedBootError);
  });

  it('derives the fee state from eth_feeHistory (next base fee, median p50 tip floored at 0.01 gwei)', () => {
    const state = feeStateFromHistory(
      { baseFeePerGas: [10n, 20n, 30n], reward: [[1n], [5n], [3n]] },
      42,
    );
    expect(state).toEqual({
      chain: 'ethereum',
      ts: 42,
      baseFeePerGasWei: 30n,
      priorityFeePerGasWei: MIN_PRIORITY_FEE_WEI,
    });
    const high = feeStateFromHistory(
      { baseFeePerGas: [1n], reward: [[2_000_000_000n], [1_000_000_000n], [3_000_000_000n]] },
      1,
    );
    expect(high.priorityFeePerGasWei).toBe(2_000_000_000n);
    expect(() => feeStateFromHistory({ baseFeePerGas: [] }, 1)).toThrow();
  });
});

describe('EthereumDexAdapter', () => {
  it('polls once per block: boot checks, fee history, then all venues in both directions (batched)', async () => {
    const clock = createFakeClock();
    const node = createFakeNode();
    const adapter = new EthereumDexAdapter({
      client: clientFor(node),
      notionalUsd: 1_000,
      pollMs: 12_000,
      clock,
      random: () => 0,
    });
    const sink = createRecordingSink();
    await adapter.start(sink);
    await settle();
    expect(sink.fees).toHaveLength(1);
    const fee = sink.fees[0];
    expect(fee).toMatchObject({
      chain: 'ethereum',
      baseFeePerGasWei: 2_100_000_000n,
      priorityFeePerGasWei: 600_000_000n,
    });
    expect(sink.quotes.map((q) => q.venue)).toEqual([
      'uniswap-v3-500',
      'uniswap-v3-3000',
      'sushiswap-v2',
      'curve-tricrypto',
    ]);
    const uni = sink.latest('uniswap-v3-500');
    expect(uni).toMatchObject({
      chain: 'ethereum',
      pair: 'ETH/USDC',
      source: 'live',
      ts: clock.now(),
    });
    // buy: $1 000 → WETH after 5 bps fee and 1 bp impact ⇒ effective price = 3000 / (0.9995 × 0.9999)
    expect(uni?.buyPrice).toBeCloseTo(MID / (0.9995 * 0.9999), 3);
    expect(uni?.sellPrice).toBeCloseTo(MID * 0.9995 * 0.9999, 3); // bigint truncation in the fake
    expect(uni?.fee.lpOrTakerBps).toBe(5);
    expect(uni?.fee.impactBps).toBeCloseTo(1, 3);
    // network fee: QuoterV2 gasEstimate (118 000, the pool swap only) + the intrinsic/router
    // overhead of a real swap transaction, × (base + tip) wei at the mid
    const feeWei = (118_000n + BigInt(ETHEREUM_TX_OVERHEAD_GAS)) * (2_100_000_000n + 600_000_000n);
    expect(118_000 + ETHEREUM_TX_OVERHEAD_GAS).toBeGreaterThan(
      ETHEREUM_GAS_UNITS['uniswap-v3-500'],
    );
    expect(uni?.fee.networkFeeUsd).toBeCloseTo((Number(feeWei) / 1e18) * uni!.mid, 9);
    const sushi = sink.latest('sushiswap-v2');
    expect(sushi?.fee.lpOrTakerBps).toBe(30);
    const sushiWei = BigInt(ETHEREUM_GAS_UNITS['sushiswap-v2']) * (2_100_000_000n + 600_000_000n);
    expect(sushi?.fee.networkFeeUsd).toBeCloseTo((Number(sushiWei) / 1e18) * sushi!.mid, 9);
    expect(sink.latest('curve-tricrypto')?.fee.lpOrTakerBps).toBe(4);
    expect(sink.lastStatus()).toMatchObject({ id: 'ethereum-dex', health: 'live' });
    // readContract calls are batched through Multicall3 (boot checks, Sushi, Curve); the six QuoterV2
    // simulations (bootstrap mid + two tiers × two legs) go out as direct eth_calls
    const ethCalls = node.rpcCalls.filter((m) => m === 'eth_call').length;
    expect(ethCalls).toBeLessThanOrEqual(8);
    expect(
      node.calls.filter((c) => isAddressEqual(c.to, MULTICALL3_ADDRESS)).length,
    ).toBeGreaterThan(0);
    expect(node.calls.filter((c) => isAddressEqual(c.to, SUSHI_ROUTER02_ADDRESS))).toHaveLength(2);

    const quotesBefore = sink.quotes.length;
    await clock.advanceAsync(11_999, 1_000);
    expect(sink.quotes.length).toBe(quotesBefore);
    await clock.advanceAsync(1, 1);
    await settle();
    expect(sink.quotes.length).toBe(quotesBefore + 4);
    await adapter.stop();
    expect(sink.lastStatus()?.health).toBe('down');
  });

  it('keeps quoting the other venues when one venue call reverts after boot', async () => {
    const clock = createFakeClock();
    const node = createFakeNode();
    const adapter = new EthereumDexAdapter({
      client: clientFor(node),
      notionalUsd: 1_000,
      pollMs: 12_000,
      clock,
      random: () => 0,
    });
    const sink = createRecordingSink();
    await adapter.start(sink);
    await settle();
    expect(sink.quotes).toHaveLength(4);
    // Sushi Router02 getAmountsOut starts reverting; viem reports it for that call only.
    node.reverting = [SUSHI_ROUTER02_ADDRESS];
    for (let block = 1; block <= 5; block += 1) {
      await clock.advanceAsync(12_000, 1_000);
      await settle();
      expect(sink.quotes.slice(4 + (block - 1) * 3).map((q) => q.venue)).toEqual([
        'uniswap-v3-500',
        'uniswap-v3-3000',
        'curve-tricrypto',
      ]);
      expect(sink.latest('uniswap-v3-500')?.ts).toBe(clock.now());
    }
    // The adapter stays live and says which venue is failing; nothing was retried as a whole.
    expect(sink.lastStatus()).toMatchObject({ id: 'ethereum-dex', health: 'live' });
    expect(sink.lastStatus()?.message).toContain('sushiswap-v2');
    expect(sink.statuses.filter((s) => s.health === 'down').map((s) => s.message)).toEqual([
      'starting',
    ]);
    expect(adapter.stats).toMatchObject({ ticks: 6, failures: 0, quotes: 19 });
    expect(sink.latest('sushiswap-v2')?.ts).toBe(clock.now() - 60_000);
    node.reverting = [];
    await clock.advanceAsync(12_000, 1_000);
    await settle();
    expect(sink.latest('sushiswap-v2')?.ts).toBe(clock.now());
    expect(sink.lastStatus()).toMatchObject({ health: 'live', message: 'ok' });
    await adapter.stop();
  });

  it('goes down when every venue call fails', async () => {
    const clock = createFakeClock();
    const node = createFakeNode();
    const adapter = new EthereumDexAdapter({
      client: clientFor(node),
      notionalUsd: 1_000,
      venues: ['sushiswap-v2', 'curve-tricrypto'],
      pollMs: 12_000,
      clock,
      random: () => 0,
    });
    const sink = createRecordingSink();
    await adapter.start(sink);
    await settle();
    expect(sink.quotes).toHaveLength(2);
    node.reverting = [SUSHI_ROUTER02_ADDRESS, CURVE_TRICRYPTO_USDC_ADDRESS];
    await clock.advanceAsync(13_000, 500);
    await settle();
    expect(sink.quotes).toHaveLength(2);
    expect(sink.lastStatus()?.health).toBe('down');
    expect(adapter.stats.failures).toBe(1);
    await adapter.stop();
  });

  it('reports a provider failure without the RPC URL path, where provider keys live (SECURITY §3.9)', async () => {
    const clock = createFakeClock();
    const node = createFakeNode();
    let failFees = false;
    // viem's HttpRequestError text: the full RPC URL (key included) and the request body.
    const providerError = [
      'HTTP request failed.',
      '',
      'Status: 429',
      'URL: https://eth-mainnet.g.alchemy.com/v2/AbCdEf0123456789secretkey',
      'Request body: {"method":"eth_feeHistory"}',
      '',
      'Details: Too Many Requests',
    ].join('\n');
    const client = createEthereumClient({
      transport: custom({
        request: (args: { method: string; params?: unknown }) =>
          failFees && args.method === 'eth_feeHistory'
            ? // -32600 is deterministic for viem (no transport retries): the adapter's own retry runs.
              Promise.reject(Object.assign(new Error(providerError), { code: -32600 }))
            : node.request(args),
      }),
    });
    const adapter = new EthereumDexAdapter({
      client,
      notionalUsd: 1_000,
      venues: ['uniswap-v3-500'],
      pollMs: 12_000,
      clock,
      random: () => 0,
    });
    const sink = createRecordingSink();
    await adapter.start(sink);
    await clock.advanceAsync(10_000, 500);
    await settle();
    expect(sink.lastStatus()?.health).toBe('live');
    failFees = true;
    await clock.advanceAsync(24_000, 1_000);
    await settle();
    const status = sink.lastStatus();
    expect(status?.health).toBe('down');
    expect(status?.message).toContain('https://eth-mainnet.g.alchemy.com');
    expect(status?.message).toContain('429');
    expect(status?.message).not.toContain('secretkey');
    expect(status?.message).not.toContain('/v2/');
    expect(status?.message).not.toContain('\n');
    await adapter.stop();
  });

  it('stays down with the boot error message when an invariant fails, then recovers', async () => {
    const clock = createFakeClock();
    const node = createFakeNode();
    node.coin2 = WBTC;
    const adapter = new EthereumDexAdapter({
      client: clientFor(node),
      notionalUsd: 1_000,
      venues: ['uniswap-v3-500', 'curve-tricrypto'],
      pollMs: 12_000,
      clock,
      random: () => 0,
    });
    const sink = createRecordingSink();
    await adapter.start(sink);
    await clock.advanceAsync(10_000, 500);
    await settle();
    expect(sink.quotes).toHaveLength(0);
    expect(sink.lastStatus()?.health).toBe('down');
    expect(sink.lastStatus()?.message).toContain('coins(2)');
    node.coin2 = WETH_ADDRESS;
    await clock.advanceAsync(12_000, 1_000);
    await settle();
    expect(sink.quotes.map((q) => q.venue)).toEqual(['uniswap-v3-500', 'curve-tricrypto']);
    await adapter.stop();
  });
});
