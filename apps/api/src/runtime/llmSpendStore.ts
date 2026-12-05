/**
 * Persistence of the LLM cost meter's daily spend (`LLM_DAILY_BUDGET_USD`), so that a restart (deploy,
 * crash, `tsx watch` reload) does not hand out the day's budget again. One small JSON file next to
 * `PATTERNS_FILE`, written atomically after every metered call and zod-validated on load.
 *
 * This module never imports `@arb/llm` (prod must not load it): it owns the file's schema, which is
 * structurally the miner's `CostMeterState`. Whether a stored day still counts is the cost meter's call.
 */
import fs from 'node:fs';
import path from 'node:path';
import { errorMessage, safeJsonParse, type Logger } from '@arb/feeds';
import { z } from 'zod';

export const LLM_SPEND_FILE_NAME = 'llm-spend.json';
const MAX_SPEND_FILE_BYTES = 4096;

export const LlmSpendSchema = z.strictObject({
  /** UTC calendar day, `YYYY-MM-DD`. */
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  spentUsd: z.number().refine((v) => Number.isFinite(v) && v >= 0, {
    error: 'must be a finite number >= 0',
  }),
  calls: z.int().min(0),
});
export type LlmSpend = z.infer<typeof LlmSpendSchema>;

/**
 * Where the spend is kept: `llm-spend.json` in the directory of `PATTERNS_FILE`. Null (in-memory only)
 * when pattern persistence is off or the file would not be inside `DATA_DIR`.
 */
export function llmSpendFile(patternsFile: string | null, dataDir: string): string | null {
  if (patternsFile === null) return null;
  const file = path.join(path.dirname(patternsFile), LLM_SPEND_FILE_NAME);
  return file.startsWith(dataDir + path.sep) ? file : null;
}

export interface LlmSpendStore {
  readonly file: string;
  /** The stored state; undefined when there is none or it is unusable (logged, never thrown). */
  load(): LlmSpend | undefined;
  /** Atomic (temp file + rename) and synchronous, so nothing is pending at shutdown. Never throws. */
  save(state: LlmSpend): void;
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
  );
}

export function createLlmSpendStore(file: string, logger: Logger): LlmSpendStore {
  return {
    file,
    load() {
      let json: unknown;
      try {
        const size = fs.statSync(file).size;
        if (size > MAX_SPEND_FILE_BYTES) {
          logger.error({ file, size }, 'llm spend file too large; ignored');
          return undefined;
        }
        json = safeJsonParse(fs.readFileSync(file, 'utf8'));
      } catch (error) {
        if (isEnoent(error)) return undefined;
        logger.error({ file, err: errorMessage(error) }, 'llm spend file unreadable; ignored');
        return undefined;
      }
      const parsed = LlmSpendSchema.safeParse(json);
      if (!parsed.success) {
        const first = parsed.error.issues[0];
        logger.error(
          { file, issue: first === undefined ? '?' : first.message },
          'llm spend file failed validation; ignored',
        );
        return undefined;
      }
      return parsed.data;
    },
    save(state) {
      const tmp = `${file}.${String(process.pid)}.tmp`;
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(tmp, JSON.stringify(state), { encoding: 'utf8', mode: 0o644 });
        fs.renameSync(tmp, file);
      } catch (error) {
        logger.error({ file, err: errorMessage(error) }, 'llm spend save failed');
      }
    },
  };
}
