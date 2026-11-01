/**
 * Shared helpers for the Playwright specs. The dashboard (Vite, :5173) proxies `/api` and `/ws` to
 * the API (:8787, simulated feeds, mock LLM), so `page.request` against the baseURL reaches the API.
 * The API keeps global state across specs (active chain, paper settings, selected model); every spec
 * starts from the Solana view and restores what it changed.
 */
import { expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';

export type Chain = 'solana' | 'ethereum';

export const SOLANA_VENUES = [
  'binance',
  'coinbase',
  'kraken',
  'raydium',
  'orca',
  'meteora',
  'jupiter',
] as const;

export const ETHEREUM_VENUES = [
  'binance',
  'coinbase',
  'kraken',
  'uniswap-v3-500',
  'uniswap-v3-3000',
  'sushiswap-v2',
  'curve-tricrypto',
] as const;

export const DEFAULT_MODEL = 'claude-opus-5-5';

export const usd = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/** `$70,004.62` → 70004.62; `+$1.20` → 1.2. */
export function parseUsd(text: string): number {
  const m = /-?\$[\d,]+(?:\.\d+)?/.exec(text);
  if (m === null) throw new Error(`no USD amount in ${JSON.stringify(text)}`);
  return Number(m[0].replace(/[$,]/g, ''));
}

export async function getJson<T>(request: APIRequestContext, path: string): Promise<T> {
  const res = await request.get(path);
  expect(res.ok(), `${path} → ${String(res.status())}`).toBe(true);
  return (await res.json()) as T;
}

export async function setActiveChain(request: APIRequestContext, chain: Chain): Promise<void> {
  const res = await request.put('/api/chain', { data: { chain } });
  expect(res.ok(), `PUT /api/chain → ${String(res.status())}`).toBe(true);
}

/** Open the dashboard on the Solana view and wait until the WebSocket is open and quotes render. */
export async function openDashboard(page: Page): Promise<void> {
  await setActiveChain(page.request, 'solana');
  await page.goto('/');
  await expect(page.getByTestId('ws-status')).toHaveText(/WS open/);
  await expect(page.getByTestId('chain-switch-solana')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('venue-row-raydium')).toBeVisible();
}

export function venueRows(page: Page): Locator {
  return page.locator('[data-testid^="venue-row-"]');
}

/** The "Buy" cell of a venue row (second column of the venue table). */
export function buyPriceCell(page: Page, venue: string): Locator {
  return page.getByTestId(`venue-row-${venue}`).locator('td').nth(1);
}

/** Wait until the buy price text of `venue` differs from `initial` (the stream is live). */
export async function expectPriceToChange(
  page: Page,
  venue: string,
  initial: string,
): Promise<void> {
  await expect(buyPriceCell(page, venue)).not.toHaveText(initial, { timeout: 15_000 });
}
