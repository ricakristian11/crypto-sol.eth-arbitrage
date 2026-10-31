/**
 * LLM pattern miner (dev/beta only, ARCHITECTURE §5.2): mine button with model select, candidate /
 * active / rejected rule cards with their execution-aware backtest score, an activate toggle, the
 * cost and trial count of the last run, and a refusal banner. In prod (or with the provider off)
 * the panel only states that the regression gate is in charge.
 */
import { useState } from 'react';
import type { PatternWire } from '@arb/core/wire';
import {
  fmtBpsSigned,
  fmtDateTime,
  fmtInt,
  fmtPct,
  fmtTokens,
  fmtUsdFine,
  fmtUsdSigned,
} from '../lib/format.js';
import { exprLines, prettyScope, prettyThresholds } from '../lib/rulePretty.js';
import { venueLabel } from '../lib/venues.js';
import { mine, setPatternActive } from '../state/actions.js';
import type { MineRun } from '../state/store.js';
import { isPatternPending, useChainSlice, useSelector, useStore } from '../state/store.js';
import type { Tone } from './ui.js';
import { Card, Chip, EmptyState, Spinner } from './ui.js';

export const PATTERN_STATUS_TONE: Readonly<Record<PatternWire['status'], Tone>> = {
  active: 'good',
  candidate: 'accent',
  rejected: 'critical',
};

const STATUS_ORDER: Readonly<Record<PatternWire['status'], number>> = {
  active: 0,
  candidate: 1,
  rejected: 2,
};

export function sortPatterns(patterns: readonly PatternWire[]): PatternWire[] {
  return [...patterns].sort(
    (a, b) =>
      STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
      (b.score?.avgNetBps ?? Number.NEGATIVE_INFINITY) -
        (a.score?.avgNetBps ?? Number.NEGATIVE_INFINITY) ||
      a.rule.name.localeCompare(b.rule.name),
  );
}

export function MineButton() {
  const store = useStore();
  const chain = useSelector((s) => s.chain);
  const llm = useSelector((s) => s.config?.llm ?? null);
  const models = useSelector((s) => s.models);
  const mining = useSelector((s) => s.pending.mining);
  const [model, setModel] = useState<string>('');
  if (!llm?.enabled) return null;
  const selected = model !== '' ? model : (llm.selectedModel ?? models?.selected ?? '');
  const labelFor = (id: string): string => models?.allowed.find((m) => m.id === id)?.label ?? id;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <label className="flex items-center gap-2 text-xs text-ink-2">
        <span>Model</span>
        <select
          className="input"
          data-testid="mine-model"
          aria-label="Model for this mining run"
          value={selected}
          disabled={mining}
          onChange={(e) => {
            setModel(e.target.value);
          }}
        >
          {selected === '' ? <option value="">server default</option> : null}
          {llm.allowedModels.map((id) => (
            <option key={id} value={id}>
              {labelFor(id)}
            </option>
          ))}
        </select>
      </label>
      <button
        type="button"
        className="btn btn-primary"
        data-testid="mine-button"
        disabled={mining}
        aria-busy={mining}
        onClick={() => {
          void mine(store, chain, selected === '' ? undefined : selected);
        }}
      >
        {mining ? <Spinner /> : null}
        {mining ? 'Mining…' : 'Mine patterns'}
      </button>
    </div>
  );
}

export function MineRunSummary({ run }: { run: MineRun }) {
  const parts: string[] = [];
  if (run.model !== null) parts.push(`model ${run.model}`);
  parts.push(`${fmtInt(run.patternCount)} rule${run.patternCount === 1 ? '' : 's'} returned`);
  if (run.trialsEvaluated !== null) parts.push(`${fmtInt(run.trialsEvaluated)} trials evaluated`);
  if (run.usage !== null) {
    const tokens: string[] = [];
    if (run.usage.inputTokens !== null) tokens.push(`${fmtTokens(run.usage.inputTokens)} in`);
    if (run.usage.outputTokens !== null) tokens.push(`${fmtTokens(run.usage.outputTokens)} out`);
    if (tokens.length > 0) parts.push(`tokens ${tokens.join(' / ')}`);
    if (run.usage.costUsd !== null) parts.push(`cost ${fmtUsdFine(run.usage.costUsd)}`);
  }
  return (
    <div className="space-y-1 text-xs" data-testid="mine-run">
      {run.refusal !== null ? (
        <p
          className="rounded-lg border border-serious/40 bg-surface-2 px-3 py-2 text-ink"
          role="alert"
          data-testid="refusal-banner"
        >
          <span className="font-semibold">Model refused:</span> {run.refusal}
        </p>
      ) : null}
      {run.error !== null ? (
        <p className="text-critical" data-testid="mine-error">
          Mining failed: {run.error}
        </p>
      ) : null}
      <p className="text-ink-2">
        Last run {fmtDateTime(run.ts)} · {parts.join(' · ')}
      </p>
    </div>
  );
}

export function PatternCard({ pattern }: { pattern: PatternWire }) {
  const store = useStore();
  const chain = useSelector((s) => s.chain);
  const pending = useSelector((s) => isPatternPending(s, pattern.rule.id));
  const { rule, score, status } = pattern;
  const active = status === 'active';
  const lines = exprLines(rule.when);
  return (
    <article className="card min-w-0 p-3" data-testid="pattern-card" data-status={status}>
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-ink" data-testid="pattern-name">
            {rule.name}
          </h3>
          <p className="text-[11px] text-muted">
            {prettyScope(rule, venueLabel)} · id {rule.id}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Chip tone={PATTERN_STATUS_TONE[status]} testId="pattern-status">
            {status}
          </Chip>
          <label className="flex items-center gap-1 text-xs text-ink-2">
            <input
              type="checkbox"
              checked={active}
              disabled={pending || status === 'rejected'}
              data-testid="pattern-activate"
              title={
                status === 'rejected' ? 'Rejected rules cannot be activated' : 'Toggle gate use'
              }
              onChange={(e) => {
                void setPatternActive(store, chain, rule.id, e.target.checked);
              }}
            />
            {pending ? <Spinner /> : 'active'}
          </label>
        </div>
      </header>
      <p className="mt-2 text-xs text-ink-2" data-testid="pattern-hypothesis">
        {rule.hypothesis}
      </p>
      <pre className="rule-tree mt-2" data-testid="pattern-rule">
        {lines.map((l, i) => (
          <span
            key={`${String(i)}-${l.text}`}
            className="block"
            style={{ paddingLeft: `${String(l.depth)}rem` }}
          >
            {l.depth > 0 ? '• ' : ''}
            {l.text}
          </span>
        ))}
      </pre>
      <p className="mt-1 text-[11px] text-muted">{prettyThresholds(rule)}</p>
      <dl
        className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-xs sm:grid-cols-4"
        data-testid="pattern-score"
      >
        <div>
          <dt className="text-ink-2">Backtest n</dt>
          <dd className="tnum text-ink">{fmtInt(score?.n ?? null)}</dd>
        </div>
        <div>
          <dt className="text-ink-2">Hit rate</dt>
          <dd className="tnum text-ink">{fmtPct(score?.hitRate ?? null)}</dd>
        </div>
        <div>
          <dt className="text-ink-2">Avg net</dt>
          <dd className="tnum text-ink">{fmtBpsSigned(score?.avgNetBps ?? null)}</dd>
        </div>
        <div>
          <dt className="text-ink-2">Total net</dt>
          <dd className="tnum text-ink">{fmtUsdSigned(score?.totalNetUsd ?? null)}</dd>
        </div>
      </dl>
      {score === null ? (
        <p className="mt-1 text-[11px] text-muted">
          Not scored yet (execution-aware backtest pending).
        </p>
      ) : (
        <p className="mt-1 text-[11px] text-muted">
          Execution-aware score (reverts and fill failure priced in) · max drawdown{' '}
          {fmtUsdSigned(-Math.abs(score.maxDrawdownUsd))}
        </p>
      )}
      {pattern.reason !== undefined && pattern.reason !== '' ? (
        <p className="mt-1 text-[11px] text-ink-2" data-testid="pattern-reason">
          {pattern.reason}
        </p>
      ) : null}
      <p className="mt-2 text-[11px] text-muted">
        Mined by {pattern.source.provider} / {pattern.source.model} at{' '}
        {fmtDateTime(pattern.source.minedAt)}
      </p>
    </article>
  );
}

export function PatternsPanel() {
  const config = useSelector((s) => s.config);
  const env = useSelector((s) => s.config?.env ?? s.health?.env ?? null);
  const lastRun = useSelector((s) => s.lastMineRun);
  const slice = useChainSlice();
  const llm = config?.llm ?? null;
  const enabled = llm?.enabled === true;
  const patterns = sortPatterns(slice.patterns);
  const counts = { active: 0, candidate: 0, rejected: 0 };
  for (const p of patterns) counts[p.status] += 1;

  return (
    <Card
      title="LLM patterns"
      subtitle={
        enabled
          ? 'Claude proposes rules in a closed DSL; a deterministic, execution-aware backtest decides. The model never executes.'
          : undefined
      }
      actions={enabled ? <MineButton /> : undefined}
      testId="patterns-panel"
    >
      {config === null ? (
        <EmptyState testId="patterns-waiting">Waiting for config…</EmptyState>
      ) : !enabled ? (
        <p className="text-sm text-ink-2" data-testid="patterns-disabled">
          {env === 'prod'
            ? 'LLM disabled in prod; regression gate only.'
            : 'LLM miner disabled (provider off); regression gate only.'}
        </p>
      ) : (
        <div className="space-y-3">
          {lastRun !== null ? <MineRunSummary run={lastRun} /> : null}
          <p className="text-[11px] text-muted" data-testid="pattern-counts">
            {fmtInt(counts.active)} active · {fmtInt(counts.candidate)} candidate ·{' '}
            {fmtInt(counts.rejected)} rejected
          </p>
          {patterns.length === 0 ? (
            <EmptyState testId="patterns-empty">
              No mined patterns yet. Mine a batch to get candidates scored against the paper
              history.
            </EmptyState>
          ) : (
            <div className="space-y-3" data-testid="pattern-cards">
              {patterns.map((p) => (
                <PatternCard key={p.rule.id} pattern={p} />
              ))}
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
