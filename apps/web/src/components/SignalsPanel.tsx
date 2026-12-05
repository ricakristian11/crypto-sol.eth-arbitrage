/**
 * Ridge-regression status (ARCHITECTURE §5.1): one horizontal bar per standardised-feature
 * coefficient (diverging colour by sign around a zero baseline), the out-of-sample metrics as stat
 * tiles, and the last prediction.
 */
import { useMemo } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type { SignalsWire } from '@arb/core/wire';
import { fmtBpsSigned, fmtInt, fmtNum, fmtPct } from '../lib/format.js';
import { featureLabel } from '../lib/rulePretty.js';
import { useChainSlice } from '../state/store.js';
import { AXIS_LINE, AXIS_TICK, GRID_STROKE, ChartTooltip, axisLabel } from './charts.js';
import { Card, EmptyState, StatTile } from './ui.js';

export interface CoefficientRow {
  feature: string;
  label: string;
  value: number;
}

export function coefficientRows(coefficients: Readonly<Record<string, number>>): CoefficientRow[] {
  return Object.entries(coefficients)
    .filter((entry): entry is [string, number] => typeof entry[1] === 'number')
    .map(([feature, value]) => ({ feature, label: featureLabel(feature), value }))
    .sort((a, b) => Math.abs(b.value) - Math.abs(a.value));
}

const ROW_HEIGHT = 24;

export function CoefficientChart({ rows }: { rows: readonly CoefficientRow[] }) {
  const height = Math.max(120, rows.length * ROW_HEIGHT + 44);
  return (
    <div className="w-full" style={{ height }} data-testid="signals-coefficients">
      <ResponsiveContainer width="100%" height="100%" initialDimension={{ width: 600, height }}>
        <BarChart
          data={rows}
          layout="vertical"
          margin={{ top: 4, right: 16, bottom: 4, left: 4 }}
          barCategoryGap={4}
        >
          <CartesianGrid stroke={GRID_STROKE} horizontal={false} />
          <XAxis
            type="number"
            tickFormatter={(v: number) => fmtNum(v, 2)}
            tick={AXIS_TICK}
            axisLine={AXIS_LINE}
            tickLine={false}
            label={axisLabel('coefficient (bps per standardised unit)', 'insideBottom')}
            height={34}
          />
          <YAxis
            type="category"
            dataKey="label"
            tick={AXIS_TICK}
            axisLine={AXIS_LINE}
            tickLine={false}
            width={170}
            interval={0}
          />
          <ReferenceLine x={0} stroke="var(--axis)" />
          <Tooltip
            cursor={{ fill: 'var(--surface-2)' }}
            isAnimationActive={false}
            content={
              <ChartTooltip
                formatLabel={(l) => String(l ?? '')}
                formatValue={(v) => fmtNum(v, 2)}
                nameFor={() => 'coefficient'}
              />
            }
          />
          <Bar dataKey="value" name="coefficient" maxBarSize={18} isAnimationActive={false}>
            {rows.map((r) => (
              <Cell
                key={r.feature}
                fill={r.value >= 0 ? 'var(--diverge-pos)' : 'var(--diverge-neg)'}
              />
            ))}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

export function SignalMetrics({ signals }: { signals: SignalsWire }) {
  const m = signals.metrics;
  const fitted = signals.coefficients !== null;
  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3" data-testid="signals-metrics">
      <StatTile
        label="OOS hit rate"
        value={fmtPct(fitted && m.n > 0 ? m.oosHitRate : null)}
        testId="stat-hit-rate"
      />
      <StatTile
        label="OOS MAE (bps)"
        value={fmtNum(fitted && m.n > 0 ? m.mae : null, 2)}
        testId="stat-mae"
      />
      <StatTile
        label="OOS R²"
        value={fmtNum(fitted && m.n > 0 ? m.r2 : null, 2)}
        testId="stat-r2"
      />
      <StatTile
        label="OOS samples"
        value={fmtInt(m.n)}
        sub={`${fmtInt(signals.samples)} stored`}
        testId="stat-n"
      />
      <StatTile
        label="Last prediction"
        value={fmtBpsSigned(signals.lastPredBps)}
        tone={signals.lastPredBps === null ? 'neutral' : signals.lastPredBps > 0 ? 'up' : 'down'}
        testId="stat-last-pred"
      />
    </div>
  );
}

export function SignalsPanel() {
  const slice = useChainSlice();
  const signals = slice.signals;
  const rows = useMemo(
    () => (signals?.coefficients ? coefficientRows(signals.coefficients) : []),
    [signals],
  );
  return (
    <Card
      title="Regression signal"
      subtitle="Walk-forward ridge regression on standardised features; target = realised net bps after latency."
      testId="signals-panel"
    >
      {signals === null ? (
        <EmptyState testId="signals-empty">Waiting for the regression status…</EmptyState>
      ) : (
        <div className="space-y-4">
          <SignalMetrics signals={signals} />
          {rows.length === 0 ? (
            <EmptyState testId="signals-unfitted">
              No model yet: the regression refits every {fmtInt(signals.refitEvery)} samples on a
              window of {fmtInt(signals.window)} (λ = {fmtNum(signals.lambda, 2)}).
            </EmptyState>
          ) : (
            <div>
              <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-ink-2">
                Coefficients, by magnitude
              </h3>
              <CoefficientChart rows={rows} />
              <p className="mt-1 text-[11px] text-muted">
                Intercept {fmtNum(signals.intercept, 2)} · λ {fmtNum(signals.lambda, 2)} · refit
                every {fmtInt(signals.refitEvery)} · window {fmtInt(signals.window)}
              </p>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
