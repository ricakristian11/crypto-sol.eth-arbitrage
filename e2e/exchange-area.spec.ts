/**
 * Acceptance step 1: SOL and ETH prices update in real time and the exchange area shows arbitrage
 * values with every fee line (ARCHITECTURE §3.4, §7). Runs against the simulated feed (SIM_SEED=7).
 */
import { expect, test } from '@playwright/test';
import {
  SOLANA_VENUES,
  buyPriceCell,
  expectPriceToChange,
  openDashboard,
  venueRows,
} from './helpers.js';

const FEE_LINES = [
  'fee-buy-lp-taker',
  'fee-sell-lp-taker',
  'fee-buy-network',
  'fee-sell-network',
  'fee-impact',
  'fee-rebalance',
  'fee-total',
] as const;

test.describe('step 1: exchange area', () => {
  test.beforeEach(async ({ page }) => {
    await openDashboard(page);
  });

  test('shows a price row for every venue of the active chain', async ({ page }) => {
    await expect.poll(() => venueRows(page).count()).toBeGreaterThanOrEqual(5);
    for (const venue of SOLANA_VENUES) {
      const row = page.getByTestId(`venue-row-${venue}`);
      await expect(row).toBeVisible();
      await expect(buyPriceCell(page, venue)).toHaveText(/^\$[\d,]+\.\d{2}$/);
      await expect(row.getByTestId('venue-source')).toHaveText('simulated');
    }
    await expect(page.getByTestId('exchange-area')).toContainText('SOL/USDC');
  });

  test('prices update in real time over the WebSocket', async ({ page }) => {
    const initial = await buyPriceCell(page, 'binance').textContent();
    expect(initial).toMatch(/\$/);
    await expectPriceToChange(page, 'binance', initial ?? '');
  });

  test('opportunity cards show every fee line, net and breakeven', async ({ page }) => {
    const cards = page.getByTestId('opportunity-card');
    await expect.poll(() => cards.count()).toBeGreaterThanOrEqual(1);
    const n = Math.min(await cards.count(), 4);
    for (let i = 0; i < n; i += 1) {
      const card = cards.nth(i);
      await expect(card.getByTestId('execution-class')).toBeVisible();
      await expect(card.getByTestId('gate-decision')).toHaveText(/gate: (pass|blocked|n\/a)/);
      await expect(card.getByTestId('gross-bps')).toContainText('bps');
      await expect(card.getByTestId('net-usd')).toHaveText(/^[+-]?\$[\d,]+\.\d{2}$/);
      await expect(card.getByTestId('net-bps')).toHaveText(/bps net$/);
      await expect(card.getByTestId('breakeven')).toContainText('Breakeven');
      await expect(card.getByTestId('breakeven').locator('dd')).toHaveText(/^\d+(\.\d+)? bps$/);
      for (const id of FEE_LINES) {
        await expect(card.getByTestId(id).locator('dd')).toHaveText(/^\$[\d,]+\.\d{2}$/);
      }
    }
  });

  test('badges the data source as SIMULATED in the dev environment', async ({ page }) => {
    await expect(page.getByTestId('data-source-badge')).toHaveText(/SIMULATED/);
    await expect(page.getByTestId('simulated-notice')).toBeVisible();
    await expect(page.getByTestId('simulated-notice')).toContainText(/simulated/i);
    await expect(page.getByTestId('env-badge')).toHaveText(/dev/i);
  });
});
