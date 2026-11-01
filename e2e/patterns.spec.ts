/**
 * Acceptance step 3: the LLM pattern miner (dev/beta only). The API runs with LLM_PROVIDER=mock, so
 * mining is deterministic and costs nothing; the model picker still goes through the allow-list
 * (`PUT /api/models/selected`). The mine route has a per-IP token bucket (burst 2, one token per
 * 30 s), so a run that lands on the limit waits and retries once.
 */
import { expect, test, type Page } from '@playwright/test';
import { DEFAULT_MODEL, getJson, openDashboard } from './helpers.js';

interface ModelsWire {
  selected: string | null;
  allowed: { id: string; label: string; default: boolean }[];
}

const ALT_MODEL = 'claude-sonnet-5-5';
/** Feature labels as `apps/web/src/lib/rulePretty.ts` prints them (no raw DSL identifiers). */
const FEATURE_LABEL =
  /spread \(bps\)|net after fees \(bps\)|spread z-score \(20\)|quote age \(ms\)|hour \(UTC\)|mid return \(1\)|regression prediction \(bps\)/;

async function mineOnce(page: Page): Promise<void> {
  const button = page.getByTestId('mine-button');
  await expect(button).toBeEnabled();
  await button.click();
  await expect(page.getByTestId('mine-run')).toBeVisible({ timeout: 30_000 });
  await expect(button).toBeEnabled({ timeout: 30_000 });
}

async function mine(page: Page): Promise<void> {
  await mineOnce(page);
  const error = page.getByTestId('mine-error');
  if ((await error.count()) > 0 && /429|rate|too many/i.test((await error.textContent()) ?? '')) {
    await page.waitForTimeout(31_000);
    await mineOnce(page);
  }
  await expect(error).toHaveCount(0);
}

test.describe('step 3: LLM patterns', () => {
  test.beforeEach(async ({ page }) => {
    await openDashboard(page);
  });

  test.afterEach(async ({ request }) => {
    const res = await request.put('/api/models/selected', { data: { model: DEFAULT_MODEL } });
    expect(res.ok()).toBe(true);
  });

  test('model picker is visible with the default model selected', async ({ page }) => {
    const picker = page.getByTestId('model-picker');
    await expect(picker).toBeVisible();
    await expect(picker).toHaveValue(DEFAULT_MODEL);
    const models = await getJson<ModelsWire>(page.request, '/api/models');
    expect(models.selected).toBe(DEFAULT_MODEL);
    expect(models.allowed.find((m) => m.default)?.id).toBe(DEFAULT_MODEL);
    await expect(page.getByTestId('patterns-panel')).toContainText('LLM patterns');
  });

  test('mining produces scored pattern cards with readable rules', async ({ page }) => {
    await mine(page);

    const run = page.getByTestId('mine-run');
    await expect(run).toContainText(/\d+ rules? returned/);
    await expect(run).toContainText(/\d+ trials evaluated/);
    await expect(page.getByTestId('refusal-banner')).toHaveCount(0);

    const cards = page.getByTestId('pattern-card');
    await expect.poll(() => cards.count()).toBeGreaterThanOrEqual(1);
    const first = cards.first();
    await expect(first).toHaveAttribute('data-status', /^(active|candidate|rejected)$/);
    await expect(first.getByTestId('pattern-name')).not.toBeEmpty();
    await expect(first.getByTestId('pattern-hypothesis')).not.toBeEmpty();
    const rule = first.getByTestId('pattern-rule');
    await expect(rule).toContainText(/ALL of|ANY of|NOT/);
    await expect(rule).toContainText(FEATURE_LABEL);
    await expect(rule).toContainText(/[<>≤≥] -?\d/);
    await expect(rule).not.toContainText(/spread_bps|net_bps|hour_utc|quote_age_ms/);

    const score = first.getByTestId('pattern-score');
    await expect(score).toContainText('Backtest n');
    await expect(score).toContainText('Hit rate');
    await expect(score).toContainText('Avg net');
    await expect(score.locator('dd').first()).toHaveText(/^\d[\d,]*$/);
    await expect(first).toContainText(/Execution-aware score|Not scored yet/);
    await expect(page.getByTestId('pattern-counts')).toContainText(/\d+ active · \d+ candidate/);
  });

  test('selecting another model updates the server-side selection', async ({ page }) => {
    const picker = page.getByTestId('model-picker');
    await picker.selectOption(ALT_MODEL);
    await expect(picker).toHaveValue(ALT_MODEL);
    await expect
      .poll(async () => (await getJson<ModelsWire>(page.request, '/api/models')).selected)
      .toBe(ALT_MODEL);
    await expect(picker).toBeEnabled();

    await picker.selectOption(DEFAULT_MODEL);
    await expect
      .poll(async () => (await getJson<ModelsWire>(page.request, '/api/models')).selected)
      .toBe(DEFAULT_MODEL);
  });
});
