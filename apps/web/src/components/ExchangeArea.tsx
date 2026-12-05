import { useEffect, useState } from 'react';
import type { Chain } from '@arb/core';
import type { FeedStatusWire, OpportunityViewWire, VenueQuoteWire } from '@arb/core/wire';
import { fmtAge, fmtBps, fmtBpsSigned, fmtUsd, fmtUsdSigned } from '../lib/format.js';
import { pairLabel, venueKind, venueLabel, venueOrder, venueQuoteAsset } from '../lib/venues.js';
import {
  rankedOpportunities,
  sortedQuotes,
  useChainSlice,
  useSelector,
  venueRows,
} from '../state/store.js';
import type { Tone } from './ui.js';
import { Card, Chip, EmptyState, Kv, sourceTone } from './ui.js';

/** Age of a server timestamp, or null when there is none (rendered as an em dash). */
function ageMs(now: number, ts: number | null | undefined): number | null {
  return ts === null || ts === undefined ? null : Math.max(0, now - ts);
}

/** Re-render once a second so quote ages tick. */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => {
      setNow(Date.now());
    }, intervalMs);
    return () => {
      clearInterval(id);
    };
  }, [intervalMs]);
  return now;
}

interface VenueTableProps {
  chain: Chain;
  quotes: readonly VenueQuoteWire[];
  /** Feed statuses of the chain: a venue with a status but no quote keeps a row without prices. */
  feeds?: readonly FeedStatusWire[];
  now: number;
}

const HEALTH_TONE: Readonly<Record<FeedStatusWire['health'], Tone>> = {
  live: 'good',
  stale: 'warning',
  down: 'critical',
};

function HealthChip({ feed }: { feed: FeedStatusWire }) {
  return (
    <Chip tone={HEALTH_TONE[feed.health]} testId="venue-health" title={feed.message}>
      {feed.health}
    </Chip>
  );
}

export function VenueTable({ chain, quotes, feeds = [], now }: VenueTableProps) {
  const rows = venueRows(quotes, feeds, venueOrder);
  if (rows.length === 0) {
    return (
      <EmptyState testId="venue-table-empty">No quotes yet for {pairLabel(chain)}.</EmptyState>
    );
  }
  return (
    <div className="overflow-x-auto">
      <table className="table" data-testid="venue-table">
        <thead>
          <tr>
            <th scope="col">Venue</th>
            <th scope="col" className="num">
              Buy
            </th>
            <th scope="col" className="num">
              Sell
            </th>
            <th
              scope="col"
              className="num"
              title="LP fee (DEX) or taker fee (CEX, base tier, as of 2026-10)"
            >
              LP / taker
            </th>
            <th scope="col" className="num">
              Network fee
            </th>
            <th scope="col" className="num">
              Impact
            </th>
            <th scope="col" className="num">
              Age
            </th>
            <th scope="col">Source</th>
            <th scope="col">Quote</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ venue, quote: q, feed }) => (
            <tr
              key={venue}
              data-testid={`venue-row-${venue}`}
              data-quote={q === null ? 'none' : undefined}
            >
              <td>
                <div className="flex items-center gap-2">
                  <span className="font-medium">{venueLabel(venue)}</span>
                  <span className="text-[10px] font-semibold uppercase text-muted">
                    {venueKind(venue)}
                  </span>
                </div>
              </td>
              <td className="num">{fmtUsd(q?.buyPrice)}</td>
              <td className="num">{fmtUsd(q?.sellPrice)}</td>
              <td className="num">{fmtBps(q?.fee.lpOrTakerBps)}</td>
              <td className="num">{fmtUsd(q?.fee.networkFeeUsd)}</td>
              <td className="num">{fmtBps(q?.fee.impactBps)}</td>
              <td className="num" data-testid="venue-age">
                {fmtAge(ageMs(now, q?.ts ?? feed?.lastTs))}
              </td>
              <td>
                <div className="flex flex-wrap items-center gap-1.5">
                  {/* No quote: only the health is shown, never the source of a price that is gone. */}
                  {q !== null ? (
                    <Chip tone={sourceTone(q.source)} testId="venue-source">
                      {q.source}
                    </Chip>
                  ) : null}
                  {feed !== null && (q === null || feed.health !== 'live') ? (
                    <HealthChip feed={feed} />
                  ) : null}
                </div>
              </td>
              <td className="text-ink-2">{venueQuoteAsset(venue)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function FeeLine({ id, label, usd }: { id: string; label: string; usd: number }) {
  return <Kv k={label} v={fmtUsd(usd)} testId={`fee-${id}`} />;
}

export function OpportunityCard({ opp, rank }: { opp: OpportunityViewWire; rank: number }) {
  const gate = opp.gate;
  const positive = opp.netUsd > 0;
  return (
    <article
      className="card min-w-0 p-3"
      data-testid="opportunity-card"
      data-buy={opp.buyVenue}
      data-sell={opp.sellVenue}
    >
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-[11px] font-medium text-muted">#{rank}</div>
          <h3 className="text-sm font-semibold text-ink">
            buy {venueLabel(opp.buyVenue)} <span aria-hidden="true">→</span> sell{' '}
            {venueLabel(opp.sellVenue)}
          </h3>
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            <Chip
              tone={opp.executionClass === 'atomic' ? 'accent' : 'neutral'}
              testId="execution-class"
            >
              {opp.executionClass === 'atomic' ? 'atomic (DEX→DEX)' : 'inventory (CEX leg)'}
            </Chip>
            {gate !== null ? (
              <Chip tone={gate.pass ? 'good' : 'critical'} testId="gate-decision">
                {gate.pass ? 'gate: pass' : 'gate: blocked'}
              </Chip>
            ) : (
              <Chip tone="neutral" testId="gate-decision">
                gate: n/a
              </Chip>
            )}
          </div>
        </div>
        <div className="text-right">
          <div
            className={`tnum text-lg font-semibold ${positive ? 'text-delta-up' : 'text-delta-down'}`}
            data-testid="net-usd"
          >
            {fmtUsdSigned(opp.netUsd)}
          </div>
          <div className="tnum text-xs text-ink-2" data-testid="net-bps">
            {fmtBpsSigned(opp.netBps)} net
          </div>
        </div>
      </header>

      <dl className="mt-3 grid grid-cols-1 gap-x-6 gap-y-1 sm:grid-cols-2">
        <div className="space-y-1">
          <Kv k="Gross spread" v={fmtBpsSigned(opp.grossBps)} testId="gross-bps" />
          <Kv k="Mid-to-mid spread" v={fmtBpsSigned(opp.midSpreadBps)} testId="mid-spread-bps" />
          <Kv k="Breakeven (fee hurdle)" v={fmtBps(opp.breakevenBps)} testId="breakeven" />
          <Kv k="Notional" v={fmtUsd(opp.notionalUsd)} testId="notional" />
          <Kv k="Quote age" v={fmtAge(opp.quoteAgeMs)} testId="quote-age" />
        </div>
        <div className="space-y-1">
          <FeeLine
            id="buy-lp-taker"
            label={`LP/taker fee, buy leg`}
            usd={opp.fees.buyLpOrTakerUsd}
          />
          <FeeLine
            id="sell-lp-taker"
            label={`LP/taker fee, sell leg`}
            usd={opp.fees.sellLpOrTakerUsd}
          />
          <FeeLine id="buy-network" label="Network fee, buy leg" usd={opp.fees.buyNetworkFeeUsd} />
          <FeeLine
            id="sell-network"
            label="Network fee, sell leg"
            usd={opp.fees.sellNetworkFeeUsd}
          />
          <FeeLine id="impact" label="Price impact / slippage" usd={opp.fees.impactUsd} />
          <FeeLine id="rebalance" label="Rebalance cost" usd={opp.fees.rebalanceUsd} />
          <div className="border-t border-grid pt-1">
            <FeeLine id="total" label="Total fees" usd={opp.fees.totalUsd} />
          </div>
        </div>
      </dl>

      {gate !== null ? (
        <div className="mt-3 rounded-lg bg-surface-2 px-3 py-2 text-xs" data-testid="gate-details">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-ink-2">
              Gate mode <span className="font-medium text-ink">{gate.mode}</span>
            </span>
            <span className="tnum text-ink-2">
              LR prediction{' '}
              <span className="font-medium text-ink" data-testid="lr-pred">
                {fmtBpsSigned(gate.lrPredBps)}
              </span>
            </span>
          </div>
          {gate.matchedRuleIds.length > 0 ? (
            <div className="mt-1 text-ink-2">
              Matched patterns:{' '}
              <span className="font-medium text-ink" data-testid="matched-patterns">
                {gate.matchedRuleIds.join(', ')}
              </span>
            </div>
          ) : null}
          {gate.reasons.length > 0 ? (
            <ul className="mt-1 list-disc space-y-0.5 pl-4 text-ink-2" data-testid="gate-reasons">
              {gate.reasons.map((r, i) => (
                <li key={`${String(i)}-${r}`}>{r}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}

export function OpportunityCards({
  chain,
  opportunities,
}: {
  chain: Chain;
  opportunities: readonly OpportunityViewWire[];
}) {
  if (opportunities.length === 0) {
    return (
      <EmptyState testId="opportunities-empty">
        No arbitrage opportunities on {pairLabel(chain)} right now: every venue pair is below its
        fee hurdle.
      </EmptyState>
    );
  }
  return (
    <div className="grid grid-cols-1 gap-3 xl:grid-cols-2" data-testid="opportunity-cards">
      {opportunities.map((opp, i) => (
        <OpportunityCard key={`${opp.buyVenue}->${opp.sellVenue}`} opp={opp} rank={i + 1} />
      ))}
    </div>
  );
}

export function ExchangeArea() {
  const chain = useSelector((s) => s.chain);
  const slice = useChainSlice();
  const now = useNow();
  const quotes = sortedQuotes(slice, venueOrder);
  const opportunities = rankedOpportunities(slice);
  return (
    <Card
      title={`Exchange area · ${pairLabel(chain)}`}
      subtitle="Effective buy/sell prices include LP or taker fee and impact; network fees are added per leg. CEX taker fees are base tier as of 2026-10."
      testId="exchange-area"
    >
      <VenueTable chain={chain} quotes={quotes} feeds={slice.feeds} now={now} />
      <h3 className="mt-4 mb-2 text-xs font-semibold uppercase tracking-wide text-ink-2">
        Opportunities, ranked by net bps
      </h3>
      <OpportunityCards chain={chain} opportunities={opportunities} />
    </Card>
  );
}
