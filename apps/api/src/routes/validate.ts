/** zod validation for params, queries and bodies: 400 with the issue list only (SECURITY §3.4). */
import type { z } from 'zod';
import { HttpError, type ErrorIssue } from '../errors.js';

export type Part = 'query' | 'body' | 'params';

export function issuesOf(error: z.ZodError): ErrorIssue[] {
  return error.issues.slice(0, 20).map((i) => ({
    path: i.path.map((p) => String(p)).join('.'),
    message: i.message,
  }));
}

export function validate<T>(schema: z.ZodType<T>, input: unknown, part: Part): T {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  const issues = issuesOf(parsed.error);
  const first = issues[0];
  const summary =
    first === undefined
      ? 'invalid input'
      : `${first.path === '' ? '' : `${first.path}: `}${first.message}`;
  throw new HttpError(400, 'validation_error', `invalid ${part}: ${summary}`, issues);
}
