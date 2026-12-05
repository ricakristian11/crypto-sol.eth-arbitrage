/// <reference lib="dom" />
/**
 * Responsive and theme checks: the single-page dashboard must not scroll horizontally on a phone
 * viewport, the chain switch must stay usable there, and the dark colour scheme must render from the
 * CSS tokens (`prefers-color-scheme`, apps/web/src/styles.css).
 */
import { expect, test } from '@playwright/test';
import { getJson, openDashboard, setActiveChain } from './helpers.js';

function luminance(rgb: string): number {
  const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(rgb);
  if (m === null) throw new Error(`unexpected colour ${rgb}`);
  const [r, g, b] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

test.describe('layout', () => {
  test.describe('phone viewport', () => {
    test.use({ viewport: { width: 390, height: 844 } });

    test.afterEach(async ({ request }) => {
      await setActiveChain(request, 'solana');
    });

    test('has no horizontal scroll and the chain switch is usable', async ({ page }) => {
      await openDashboard(page);
      await expect(page.getByTestId('opportunity-card').first()).toBeVisible();
      const overflow = () =>
        page.evaluate(() => {
          const el = document.scrollingElement;
          return el === null ? 0 : el.scrollWidth - el.clientWidth;
        });
      await expect.poll(overflow).toBeLessThanOrEqual(0);

      const eth = page.getByTestId('chain-switch-ethereum');
      await expect(eth).toBeInViewport();
      await eth.click();
      await expect(eth).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByTestId('venue-row-uniswap-v3-500')).toBeVisible();
      await expect
        .poll(async () => (await getJson<{ chain: string }>(page.request, '/api/chain')).chain)
        .toBe('ethereum');
      await expect.poll(overflow).toBeLessThanOrEqual(0);

      await page.getByTestId('chain-switch-solana').click();
      await expect(page.getByTestId('venue-row-raydium')).toBeVisible();
    });
  });

  test('renders the dark colour scheme', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await openDashboard(page);
    const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    expect(luminance(bg)).toBeLessThan(0.2);
    const ink = await page.evaluate(
      () => getComputedStyle(document.querySelector('h1') as HTMLElement).color,
    );
    expect(luminance(ink)).toBeGreaterThan(0.6);
    await expect(page.getByTestId('venue-row-raydium')).toBeVisible();
  });

  test('renders the light colour scheme', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'light' });
    await openDashboard(page);
    const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    expect(luminance(bg)).toBeGreaterThan(0.8);
  });
  test('stat tiles show their full values at a desktop width', async ({ page }) => {
    // Five tiles in one row of the narrow right-hand column used to clip "$69,8…" / "9 won · 8 lo…".
    await page.setViewportSize({ width: 1440, height: 1000 });
    await openDashboard(page);
    await expect(page.getByTestId('stat-equity')).toContainText(/start \$[\d,]+\.\d{2}/);
    for (const group of ['paper-stats', 'signals-metrics']) {
      const clipped = await page
        .getByTestId(group)
        .evaluate((el) =>
          [...el.querySelectorAll('div')]
            .filter((d) => d.children.length === 0 && d.scrollWidth > d.clientWidth)
            .map((d) => d.textContent),
        );
      expect(clipped, group).toEqual([]);
    }
  });
});
