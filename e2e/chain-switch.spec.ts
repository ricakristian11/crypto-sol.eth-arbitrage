/**
 * Acceptance step 2: switching between the two blockchains. Both chains run concurrently; the
 * toggle changes the view (`PUT /api/chain`), the venue table and the WebSocket subscription.
 */
import { expect, test } from '@playwright/test';
import {
  ETHEREUM_VENUES,
  SOLANA_VENUES,
  buyPriceCell,
  expectPriceToChange,
  getJson,
  openDashboard,
  setActiveChain,
} from './helpers.js';

interface ChainWire {
  chain: 'solana' | 'ethereum';
}

test.describe('step 2: chain switch', () => {
  test.beforeEach(async ({ page }) => {
    await openDashboard(page);
  });

  test.afterEach(async ({ request }) => {
    await setActiveChain(request, 'solana');
  });

  test('switches the venue set to Ethereum, keeps streaming, and switches back', async ({
    page,
  }) => {
    await page.getByTestId('chain-switch-ethereum').click();
    await expect(page.getByTestId('chain-switch-ethereum')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('chain-switch-solana')).toHaveAttribute('aria-pressed', 'false');

    for (const venue of ETHEREUM_VENUES) {
      await expect(page.getByTestId(`venue-row-${venue}`)).toBeVisible();
    }
    await expect(page.getByTestId('venue-row-raydium')).toHaveCount(0);
    await expect(page.getByTestId('venue-row-jupiter')).toHaveCount(0);
    await expect(page.getByTestId('exchange-area')).toContainText('ETH/USDC');
    await expect(page.getByTestId('paper-panel')).toContainText('Ethereum');

    await expect
      .poll(async () => (await getJson<ChainWire>(page.request, '/api/chain')).chain)
      .toBe('ethereum');

    // The stream keeps updating on the new chain (CEX quotes tick every second).
    const initial = await buyPriceCell(page, 'binance').textContent();
    await expectPriceToChange(page, 'binance', initial ?? '');

    await page.getByTestId('chain-switch-solana').click();
    await expect(page.getByTestId('chain-switch-solana')).toHaveAttribute('aria-pressed', 'true');
    for (const venue of SOLANA_VENUES) {
      await expect(page.getByTestId(`venue-row-${venue}`)).toBeVisible();
    }
    await expect(page.getByTestId('venue-row-uniswap-v3-500')).toHaveCount(0);
    await expect(page.getByTestId('exchange-area')).toContainText('SOL/USDC');
    await expect
      .poll(async () => (await getJson<ChainWire>(page.request, '/api/chain')).chain)
      .toBe('solana');
  });
});
