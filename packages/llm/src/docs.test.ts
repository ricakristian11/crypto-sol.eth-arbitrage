/**
 * Keeps the two hand-written model tables (docs/LLM_PATTERNS.md and this package's README) in sync with
 * `MODELS`: one row per allow-listed model, in order, with the same prices and fallback flag, and nothing
 * else inside the table.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MODELS, PRICING_AS_OF, type ModelInfo } from './models.js';

function readDoc(relative: string): string {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');
}

/** The lines from the `## Models` heading up to the next `## ` heading. */
function modelsSection(markdown: string): { heading: string; lines: string[] } {
  const lines = markdown.split('\n');
  const start = lines.findIndex((line) => line.startsWith('## Models'));
  expect(start).toBeGreaterThanOrEqual(0);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith('## '));
  return { heading: lines[start] ?? '', lines: end === -1 ? rest : rest.slice(0, end) };
}

function cells(row: string): string[] {
  return row
    .split('|')
    .slice(1, -1)
    .map((cell) => cell.trim());
}

function usd(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

function priceCell(model: ModelInfo): string {
  return [model.inputUsdPerMTok, model.outputUsdPerMTok, model.cacheReadUsdPerMTok]
    .map(usd)
    .join(' / ');
}

describe.each([
  ['docs/LLM_PATTERNS.md', '../../../docs/LLM_PATTERNS.md'],
  ['packages/llm/README.md', '../README.md'],
])('model table in %s', (_name, relative) => {
  const section = modelsSection(readDoc(relative));
  const tableRows = section.lines.filter((line) => line.startsWith('|'));
  const body = tableRows.slice(2).map(cells);

  it('has exactly one row per allow-listed model, in order, and no prose inside the table', () => {
    expect(cells(tableRows[0] ?? '')).toEqual(['id', 'tier', 'price', 'server fallback', 'notes']);
    expect(body.map((row) => row[0])).toEqual(MODELS.map((m) => `\`${m.id}\``));
    for (const row of body) expect(row).toHaveLength(5);
  });

  it('states the tier, prices and fallback flag of the price table', () => {
    expect(section.heading).toContain(`prices as of ${PRICING_AS_OF}`);
    expect(body.map((row) => [row[1], row[2], (row[3] ?? '').replaceAll('*', '')])).toEqual(
      MODELS.map((m) => [m.tier, priceCell(m), m.supportsServerFallback ? 'yes' : 'no']),
    );
  });

  it('follows the table with a paragraph (blank line first) about cache writes', () => {
    const last = section.lines.lastIndexOf(tableRows.at(-1) ?? '');
    expect(section.lines[last + 1]).toBe('');
    expect(section.lines[last + 2]).toMatch(/^Cache writes are billed at 1\.25/);
  });
});
