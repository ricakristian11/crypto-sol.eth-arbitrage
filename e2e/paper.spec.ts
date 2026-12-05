/**
 * Acceptance step 4 (paper figures instead of real money): the paper panel shows equity, PnL and
 * per-venue balances, settings round-trip through `PUT /api/paper/settings`, and the two-step
 * reset clears the ledger. No spec waits for a trade (the first gated trade can take ten simulated
 * minutes); the trades table's empty state and the API/UI equity consistency are asserted instead.
 */
import { expect, test } from '@playwright/test';
import { getJson, openDashboard, parseUsd, usd } from './helpers.js';

interface PaperStateWire {
  chain: string;
  balances: Record<string, { base: string; quote: string }>;
  equityUsd: number;
  startingEquityUsd: number;
  pnlUsd: number;
  settings: { notionalUsd: number; minNetBps: number; autoTrade: boolean };
  metrics: { trades: number };
}

const DEFAULT_SETTINGS = { notionalUsd: 1000, minNetBps: 5, autoTrade: true };
const STATE = '/api/paper/state?chain=solana';

test.describe('step 4: paper trading', () => {
  test.beforeEach(async ({ page }) => {
    await openDashboard(page);
  });

  test.afterEach(async ({ request }) => {
    const res = await request.put('/api/paper/settings?chain=solana', { data: DEFAULT_SETTINGS });
    expect(res.ok()).toBe(true);
  });

  test('shows equity and PnL tiles and per-venue balances', async ({ page }) => {
    const panel = page.getByTestId('paper-panel');
    await expect(panel).toContainText('Paper trading · Solana');
    await expect(page.getByTestId('stat-equity')).toContainText(/\$[\d,]+\.\d{2}/);
    await expect(page.getByTestId('stat-equity')).toContainText(/start \$[\d,]+\.\d{2}/);
    await expect(page.getByTestId('stat-pnl')).toContainText(/[+-]?\$[\d,]+\.\d{2}/);
    await expect(page.getByTestId('stat-trades')).toBeVisible();
    await expect(page.getByTestId('stat-win-rate')).toBeVisible();
    await expect(page.getByTestId('stat-drawdown')).toBeVisible();

    const rows = page.locator('[data-testid^="balance-row-"]');
    await expect.poll(() => rows.count()).toBeGreaterThanOrEqual(5);
    const state = await getJson<PaperStateWire>(page.request, STATE);
    for (const venue of Object.keys(state.balances)) {
      await expect(page.getByTestId(`balance-row-${venue}`)).toBeVisible();
    }
    await expect(panel).toContainText('No real funds');
  });

  test('settings form updates minNetBps through the API', async ({ page }) => {
    const input = page.getByTestId('settings-min-net-bps');
    await expect(input).toHaveValue(String(DEFAULT_SETTINGS.minNetBps));
    await input.fill('7');
    await page.getByTestId('settings-save').click();
    await expect
      .poll(async () => (await getJson<PaperStateWire>(page.request, STATE)).settings.minNetBps)
      .toBe(7);
    await expect(input).toHaveValue('7');
    await expect(page.getByTestId('error-banner')).toHaveCount(0);

    await page.reload();
    await expect(page.getByTestId('settings-min-net-bps')).toHaveValue('7');
  });

  test('two-step reset clears the ledger; the trades table shows its empty state', async ({
    page,
  }) => {
    // Auto-trade off so no trade can land between the reset and the assertions.
    const auto = page.getByTestId('settings-auto-trade');
    await auto.uncheck();
    await page.getByTestId('settings-save').click();
    await expect
      .poll(async () => (await getJson<PaperStateWire>(page.request, STATE)).settings.autoTrade)
      .toBe(false);

    // The whole confirmation is driven from the keyboard: focus must follow the control instead
    // of dropping to <body> when the button and the prompt replace each other.
    await expect(page.getByTestId('reset-confirm')).toHaveCount(0);
    await page.getByTestId('reset-button').click();
    await expect(page.getByTestId('reset-confirm')).toBeVisible();
    await expect(page.getByTestId('reset-confirm-no')).toBeFocused();
    await page.keyboard.press('Enter'); // Cancel
    await expect(page.getByTestId('reset-confirm')).toHaveCount(0);
    await expect(page.getByTestId('reset-button')).toBeFocused();

    await page.keyboard.press('Enter'); // reopen the prompt
    await expect(page.getByTestId('reset-confirm-no')).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(page.getByTestId('reset-confirm-yes')).toBeFocused();
    await page.keyboard.press('Enter'); // Yes, reset
    await expect(page.getByTestId('reset-confirm')).toHaveCount(0);
    await expect(page.getByTestId('reset-button')).toBeFocused();
    await expect(page.getByTestId('reset-button')).toBeEnabled();

    await expect(page.getByTestId('trades-empty')).toHaveText('No paper trades yet.');
    await expect(page.getByTestId('trades-table')).toHaveCount(0);
    await expect(page.getByTestId('stat-trades')).toContainText(/^Trades0/);
    await expect
      .poll(async () => (await getJson<PaperStateWire>(page.request, STATE)).metrics.trades)
      .toBe(0);
  });

  test('the equity tile is consistent with /api/paper/state', async ({ page }) => {
    const tile = page.getByTestId('stat-equity');
    await expect(tile).toContainText(/start \$[\d,]+\.\d{2}/);
    const text = (await tile.textContent()) ?? '';
    const state = await getJson<PaperStateWire>(page.request, STATE);
    expect(state.chain).toBe('solana');
    expect(text).toContain(`start ${usd.format(state.startingEquityUsd)}`);
    // Equity is marked to market every tick, so the tile and the API read moments apart.
    const shown = parseUsd(text);
    expect(Math.abs(shown - state.equityUsd) / state.equityUsd).toBeLessThan(0.005);
    await expect(page.getByTestId('stat-pnl')).toContainText(/^PnL[+-]?\$/);
  });
});
