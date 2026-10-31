/**
 * Mid price per venue over the last N minutes, fed by the quotes stream (the store keeps an
 * in-memory ring buffer per chain). Each venue keeps its registry colour slot so a venue that stops
 * quoting, or is toggled off in the legend, never repaints the others.
 */
import { useMemo, useState } from 'react';
import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type { Chain } from '@arb/core';
import { fmtClock, fmtClockShort, fmtUsd } from '../lib/format.js';
import { pairLabel, sortVenueIds, venueLabel, venueSeriesVar } from '../lib/venues.js';
import type { PriceRow } from '../state/store.js';
import { PRICE_HISTORY_MINUTES, useChainSlice, useSelector } from '../state/store.js';
import {
  AXIS_LINE,
  AXIS_TICK,
  CURSOR,
  GRID_STROKE,
  ChartTooltip,
  axisLabel,
  entryKey,
} from './charts.js';
import { Card, EmptyState } from './ui.js';

export interface PricePoint {
  ts: number;
  [venue: string]: number;
}

/** Ring-buffer rows → recharts rows (`{ ts, raydium: 185.2, orca: 185.3, ... }`) and venue list. */
export function toPricePoints(history: readonly PriceRow[]): {
  points: PricePoint[];
  venues: string[];
} {
  const venues = new Set<string>();
  const points = history.map((row) => {
    const point: PricePoint = { ts: row.ts };
    for (const [venue, mid] of Object.entries(row.mids)) {
      point[venue] = mid;
      venues.add(venue);
    }
    return point;
  });
  return { points, venues: sortVenueIds(venues) };
}

interface LegendProps {
  chain: Chain;
  venues: readonly string[];
  hidden: ReadonlySet<string>;
  onToggle: (venue: string) => void;
}

/** Legend with toggles: a line-key swatch in the series colour and the venue label as text. */
export function PriceLegend({ chain, venues, hidden, onToggle }: LegendProps) {
  return (
    <ul className="m-0 flex list-none flex-wrap gap-x-3 gap-y-1 p-0" data-testid="price-legend">
      {venues.map((venue) => {
        const off = hidden.has(venue);
        return (
          <li key={venue}>
            <button
              type="button"
              className={`inline-flex min-h-7 items-center gap-1.5 rounded px-1 text-xs ${off ? 'text-muted line-through' : 'text-ink-2'}`}
              aria-pressed={!off}
              data-testid={`price-legend-${venue}`}
              onClick={() => {
                onToggle(venue);
              }}
            >
              <span
                aria-hidden="true"
                className="inline-block h-0.5 w-4 rounded"
                style={{ background: off ? 'var(--axis)' : venueSeriesVar(chain, venue) }}
              />
              {venueLabel(venue)}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

export function PriceChart() {
  const chain = useSelector((s) => s.chain);
  const slice = useChainSlice();
  const [hiddenByChain, setHidden] = useState<Record<Chain, ReadonlySet<string>>>({
    solana: new Set(),
    ethereum: new Set(),
  });
  const hidden = hiddenByChain[chain];
  const { points, venues } = useMemo(() => toPricePoints(slice.priceHistory), [slice.priceHistory]);

  const toggle = (venue: string): void => {
    setHidden((prev) => {
      const next = new Set(prev[chain]);
      if (next.has(venue)) next.delete(venue);
      else next.add(venue);
      return { ...prev, [chain]: next };
    });
  };

  return (
    <Card
      title={`Mid price · ${pairLabel(chain)}`}
      subtitle={`Per venue, last ${String(PRICE_HISTORY_MINUTES)} minutes of the quotes stream. Click a venue to hide or show it.`}
      testId="price-chart"
    >
      {points.length < 2 ? (
        <EmptyState testId="price-chart-empty">Waiting for at least two quote ticks…</EmptyState>
      ) : (
        <div className="space-y-2">
          <PriceLegend chain={chain} venues={venues} hidden={hidden} onToggle={toggle} />
          <div className="h-60 w-full" data-testid="price-chart-plot">
            <ResponsiveContainer
              width="100%"
              height="100%"
              initialDimension={{ width: 600, height: 240 }}
            >
              <LineChart data={points} margin={{ top: 8, right: 12, bottom: 4, left: 4 }}>
                <CartesianGrid stroke={GRID_STROKE} vertical={false} />
                <XAxis
                  dataKey="ts"
                  type="number"
                  domain={['dataMin', 'dataMax']}
                  scale="time"
                  tickFormatter={(v: number) => fmtClockShort(v)}
                  tick={AXIS_TICK}
                  axisLine={AXIS_LINE}
                  tickLine={false}
                  minTickGap={40}
                  label={axisLabel('time (local)', 'insideBottom')}
                  height={34}
                />
                <YAxis
                  type="number"
                  domain={['auto', 'auto']}
                  tickFormatter={(v: number) => fmtUsd(v)}
                  tick={AXIS_TICK}
                  axisLine={AXIS_LINE}
                  tickLine={false}
                  width={78}
                  label={axisLabel('mid (USD)', 'insideLeft')}
                />
                <Tooltip
                  cursor={CURSOR}
                  isAnimationActive={false}
                  content={
                    <ChartTooltip
                      formatLabel={(l) => fmtClock(typeof l === 'number' ? l : Number(l))}
                      formatValue={fmtUsd}
                      nameFor={(e) => venueLabel(entryKey(e))}
                    />
                  }
                />
                {venues.map((venue) => (
                  <Line
                    key={venue}
                    type="monotone"
                    dataKey={venue}
                    name={venueLabel(venue)}
                    stroke={venueSeriesVar(chain, venue)}
                    strokeWidth={2}
                    dot={false}
                    activeDot={{ r: 4, strokeWidth: 2, stroke: 'var(--surface)' }}
                    connectNulls
                    hide={hidden.has(venue)}
                    isAnimationActive={false}
                  />
                ))}
              </LineChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}
    </Card>
  );
}
