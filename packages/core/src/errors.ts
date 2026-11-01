/** Base class for every error thrown by @arb/core. */
export class CoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class MoneyError extends CoreError {}
export class UnknownVenueError extends CoreError {
  constructor(chain: string, id: string) {
    super(`unknown venue '${id}' on chain '${chain}'`);
  }
}
export class HistoryError extends CoreError {}
export class SingularMatrixError extends CoreError {}
export class RuleError extends CoreError {}
/** `evaluateExpr` reached a nesting level above `RULE_LIMITS.maxDepth` (defence in depth: the schema already caps it). */
export class RuleTooDeepError extends RuleError {
  constructor(
    readonly depth: number,
    readonly maxDepth: number,
  ) {
    super(`rule expression depth ${String(depth)} exceeds ${String(maxDepth)}`);
  }
}
export class PaperError extends CoreError {}
