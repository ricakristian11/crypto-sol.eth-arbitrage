/**
 * The dashboard must stay usable without its WebSocket: with `/ws` refused, prices still move
 * through the 5 s REST fallback poll and the status badge never claims an open socket.
 */
import { expect, test } from '@playwright/test';
import { buyPriceCell, setActiveChain } from './helpers.js';

test.describe('REST fallback while the WebSocket is down', () => {
  test('prices keep updating through polling and the badge is not "WS open"', async ({ page }) => {
    let refused = 0;
    await page.routeWebSocket(/\/ws$/, (ws) => {
      refused += 1;
      void ws.close({ code: 1011, reason: 'refused by the test' });
    });
    await setActiveChain(page.request, 'solana');
    await page.goto('/');

    await expect(page.getByTestId('venue-row-raydium')).toBeVisible();
    await expect(page.getByTestId('ws-status')).not.toHaveText(/WS open/);
    const cell = buyPriceCell(page, 'raydium');
    // The row can render from the feed statuses before the first REST price arrives.
    await expect(cell).toHaveText(/\$[\d,]+\.\d+/);
    const initial = (await cell.textContent()) ?? '';
    // Only polling can change the price now (one poll every 5 s while the socket is not open).
    await expect(cell).not.toHaveText(initial, { timeout: 20_000 });
    await expect(page.getByTestId('ws-status')).not.toHaveText(/WS open/);
    expect(refused).toBeGreaterThan(0);
  });
});
