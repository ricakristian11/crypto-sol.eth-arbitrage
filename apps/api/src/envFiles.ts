/**
 * `.env` loading for local runs (docs/ENVIRONMENTS.md). `pnpm dev` runs the API with `apps/api` as
 * the working directory while the documented place for `.env` is the repository root, so two
 * candidates are read: `<cwd>/.env` first, then `.env` in the workspace root (the directory that
 * holds `pnpm-workspace.yaml`, found by walking up from cwd). A variable that is already set, in
 * the real environment or by the earlier file, is never overridden. The Docker image has no
 * workspace file, so only `/app/.env` is a candidate there (and it does not ship one).
 */
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { config as loadDotenv } from 'dotenv';

export const WORKSPACE_MARKER = 'pnpm-workspace.yaml';

export const ENV_FILE_LABELS = { cwd: '.env (cwd)', root: '.env (workspace root)' } as const;
export type EnvFileLabel = (typeof ENV_FILE_LABELS)[keyof typeof ENV_FILE_LABELS];

/** The closest directory at or above `start` that holds `pnpm-workspace.yaml`, or null. */
export function findWorkspaceRoot(start: string): string | null {
  let dir = path.resolve(start);
  for (;;) {
    if (existsSync(path.join(dir, WORKSPACE_MARKER))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export interface LoadEnvFilesOptions {
  /** Default `process.cwd()`. */
  cwd?: string;
  /** Target of the assignments (default `process.env`); tests pass a plain object. */
  env?: Record<string, string | undefined>;
}

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * Loads the candidates in order and returns the labels of the files that were read, for the boot
 * summary (labels only: no path, no value). A file that exists but cannot be read is an error
 * rather than a silent fall back to the defaults.
 */
export function loadEnvFiles(options: LoadEnvFilesOptions = {}): EnvFileLabel[] {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const target = options.env ?? process.env;
  const candidates: [string, EnvFileLabel][] = [[path.join(cwd, '.env'), ENV_FILE_LABELS.cwd]];
  const root = findWorkspaceRoot(cwd);
  if (root !== null && root !== cwd) {
    candidates.push([path.join(root, '.env'), ENV_FILE_LABELS.root]);
  }
  const loaded: EnvFileLabel[] = [];
  for (const [file, label] of candidates) {
    if (!isFile(file)) continue;
    const result = loadDotenv({ path: file, quiet: true, override: false, processEnv: target });
    if (result.error !== undefined) {
      throw new Error(`cannot read ${label}: ${result.error.message}`, { cause: result.error });
    }
    loaded.push(label);
  }
  return loaded;
}
