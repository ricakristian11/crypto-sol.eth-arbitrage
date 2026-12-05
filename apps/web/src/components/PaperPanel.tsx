/**
 * Paper trading: stat tiles, equity / realised-PnL curve, balances per venue, trade log with status
 * chips, and the settings form (notional, min net bps, auto-trade) with a two-step reset.
 */
import type { FormEvent } from 'react';
import { useEffect, useRef, useState } from 'react';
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
import type { PaperStateWire, PaperTradeWire } from '@arb/core/wire';
import {
  fmtBpsSigned,
  fmtClock,
  fmtClockShort,
  fmtInt,
  fmtMs,
  fmtPct,
  fmtUnits,
  fmtUsd,
  fmtUsdSigned,
  usdSign,
} from '../lib/format.js';
import {
  baseDecimals,
  baseSymbol,
  chainLabel,
  quoteDecimals,
  sortVenueIds,
  venueLabel,
} from '../lib/venues.js';
import { resetPaper, savePaperSettings } from '../state/actions.js';
import { useChainSlice, useSelector, useStore } from '../state/store.js';
import { AXIS_LINE, AXIS_TICK, CURSOR, GRID_STROKE, ChartTooltip, axisLabel } from './charts.js';
import type { Tone } from './ui.js';
import { Card, Chip, EmptyState, Spinner, StatTile } from './ui.js';

export const TRADE_STATUS_TONE: Readonly<Record<PaperTradeWire['status'], Tone>> = {
  filled: 'good',
  reverted: 'warning',
  failed: 'critical',
};

const TRADES_SHOWN = 50;

/** Range `PUT /api/paper/settings` accepts for `minNetBps` (SECURITY §3.4). */
const MIN_NET_BPS_MIN = 0;
const MIN_NET_BPS_MAX = 1000;

export function PaperStats({ state }: { state: PaperStateWire }) {
  const m = state.metrics;
  // The tone follows the displayed figure: a PnL that rounds to $0.00 is neutral, not red or green.
  const pnlSign = usdSign(state.pnlUsd);
  const pnlTone = pnlSign > 0 ? 'up' : pnlSign < 0 ? 'down' : 'neutral';
  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5" data-testid="paper-stats">
      <StatTile
        label="Equity"
        value={fmtUsd(state.equityUsd)}
        sub={`start ${fmtUsd(state.startingEquityUsd)}`}
        testId="stat-equity"
      />
      <StatTile
        label="PnL"
        value={fmtUsdSigned(state.pnlUsd)}
        sub={`realised ${fmtUsdSigned(state.realizedPnlUsd)}`}
        tone={pnlTone}
        testId="stat-pnl"
      />
      <StatTile
        label="Trades"
        value={fmtInt(m.trades)}
        sub={`${fmtInt(m.wins)} won · ${fmtInt(m.losses)} lost · ${fmtInt(state.inFlight)} in flight`}
        testId="stat-trades"
      />
      <StatTile
        label="Win rate"
        value={fmtPct(m.trades > 0 ? m.winRate : null)}
        sub={`avg ${fmtBpsSigned(m.trades > 0 ? m.avgNetBps : null)}`}
        testId="stat-win-rate"
      />
      <StatTile
        label="Max drawdown"
        value={fmtUsd(m.maxDrawdownUsd)}
        tone={m.maxDrawdownUsd > 0 ? 'down' : 'neutral'}
        testId="stat-drawdown"
      />
    </div>
  );
}

type CurveMode = 'equity' | 'realized';

export function EquityCurve({ state }: { state: PaperStateWire }) {
  const [mode, setMode] = useState<CurveMode>('equity');
  const points = state.equityCurve;
  const key = mode === 'equity' ? 'equityUsd' : 'realizedPnlUsd';
  const format = mode === 'equity' ? fmtUsd : fmtUsdSigned;
  return (
    <div data-testid="paper-equity">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-ink-2">
          {mode === 'equity' ? 'Equity (mark-to-market)' : 'Realised PnL (cumulative)'}
        </h3>
        <div className="seg" role="group" aria-label="Curve">
          <button
            type="button"
            className="seg-btn"
            aria-pressed={mode === 'equity'}
            onClick={() => {
              setMode('equity');
            }}
          >
            Equity
          </button>
          <button
            type="button"
            className="seg-btn"
            aria-pressed={mode === 'realized'}
            onClick={() => {
              setMode('realized');
            }}
          >
            Realised PnL
          </button>
        </div>
      </div>
      {points.length < 2 ? (
        <EmptyState testId="paper-equity-empty">No equity points yet.</EmptyState>
      ) : (
        <div className="h-44 w-full">
          <ResponsiveContainer
            width="100%"
            height="100%"
            initialDimension={{ width: 600, height: 176 }}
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
                label={axisLabel('USD', 'insideLeft')}
              />
              <Tooltip
                cursor={CURSOR}
                isAnimationActive={false}
                content={
                  <ChartTooltip
                    formatLabel={(l) => fmtClock(typeof l === 'number' ? l : Number(l))}
                    formatValue={format}
                    nameFor={() => (mode === 'equity' ? 'equity' : 'realised PnL')}
                  />
                }
              />
              <Line
                type="monotone"
                dataKey={key}
                name={mode === 'equity' ? 'equity' : 'realised PnL'}
                stroke="var(--series-1)"
                strokeWidth={2}
                dot={false}
                activeDot={{ r: 4, strokeWidth: 2, stroke: 'var(--surface)' }}
                isAnimationActive={false}
              />
            </LineChart>
          </ResponsiveContainer>
        </div>
      )}
    </div>
  );
}

/** Display-only float of a smallest-units string (balances stay bigint strings on the wire). */
function unitsToFloat(amount: string, decimals: number): number {
  if (!/^-?\d+$/.test(amount)) return Number.NaN;
  return Number(amount) / 10 ** decimals;
}

export function BalancesTable({ chain, state }: { chain: Chain; state: PaperStateWire }) {
  const venues = sortVenueIds(Object.keys(state.balances));
  const base = baseSymbol(chain);
  const bDec = baseDecimals(chain);
  const qDec = quoteDecimals(chain);
  const mid = state.markMidUsd;
  if (venues.length === 0) {
    return <EmptyState testId="balances-empty">No balances yet.</EmptyState>;
  }
  return (
    <div className="overflow-x-auto">
      <table className="table" data-testid="balances-table">
        <thead>
          <tr>
            <th scope="col">Venue</th>
            <th scope="col" className="num">
              {base}
            </th>
            <th scope="col" className="num">
              USDC
            </th>
            <th scope="col" className="num">
              Value (USD)
            </th>
          </tr>
        </thead>
        <tbody>
          {venues.map((venue) => {
            const b = state.balances[venue];
            if (b === undefined) return null;
            const value =
              mid === null ? null : unitsToFloat(b.base, bDec) * mid + unitsToFloat(b.quote, qDec);
            return (
              <tr key={venue} data-testid={`balance-row-${venue}`}>
                <td className="font-medium">{venueLabel(venue)}</td>
                <td className="num">{fmtUnits(b.base, bDec, 4)}</td>
                <td className="num">{fmtUnits(b.quote, qDec, 2)}</td>
                <td className="num">{fmtUsd(value)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="mt-1 text-[11px] text-muted">
        Marked at the {chainLabel(chain)} reference mid {fmtUsd(mid)}.
      </p>
    </div>
  );
}

export function TradesTable({ trades }: { trades: readonly PaperTradeWire[] }) {
  if (trades.length === 0) {
    return <EmptyState testId="trades-empty">No paper trades yet.</EmptyState>;
  }
  const shown = trades.slice(0, TRADES_SHOWN);
  return (
    <div className="overflow-x-auto">
      <table className="table" data-testid="trades-table">
        <thead>
          <tr>
            <th scope="col">Time</th>
            <th scope="col">Pair</th>
            <th scope="col">Class</th>
            <th scope="col" className="num">
              Notional
            </th>
            <th scope="col" className="num">
              Expected
            </th>
            <th scope="col" className="num">
              Realised
            </th>
            <th scope="col">Status</th>
            <th scope="col" className="num">
              Latency
            </th>
            <th scope="col">Gate</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((t) => (
            <tr key={t.id} data-testid="trade-row" data-status={t.status}>
              <td className="tnum" title={t.id}>
                {fmtClock(t.ts)}
              </td>
              <td>
                {venueLabel(t.buyVenue)} <span aria-hidden="true">→</span> {venueLabel(t.sellVenue)}
              </td>
              <td className="text-ink-2">{t.executionClass}</td>
              <td className="num">{fmtUsd(t.notionalUsd)}</td>
              <td className="num">{fmtUsdSigned(t.expectedNetUsd)}</td>
              <td
                className={`num ${t.realizedNetUsd > 0 ? 'text-delta-up' : t.realizedNetUsd < 0 ? 'text-delta-down' : ''}`}
              >
                {fmtUsdSigned(t.realizedNetUsd)}
              </td>
              <td>
                <Chip tone={TRADE_STATUS_TONE[t.status]} testId="trade-status">
                  {t.status}
                </Chip>
              </td>
              <td className="num">{fmtMs(t.latencyMs)}</td>
              <td className="text-ink-2">
                LR {fmtBpsSigned(t.gate.lrPredBps)}
                {t.gate.patternIds.length > 0 ? ` · ${t.gate.patternIds.join(', ')}` : ''}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {trades.length > shown.length ? (
        <p className="mt-1 text-[11px] text-muted">
          Showing the latest {String(shown.length)} of {String(trades.length)} trades.
        </p>
      ) : null}
    </div>
  );
}

interface SettingsFormProps {
  chain: Chain;
  settings: PaperStateWire['settings'];
}

export function SettingsForm({ chain, settings }: SettingsFormProps) {
  const store = useStore();
  const saving = useSelector((s) => s.pending.settings);
  const resetting = useSelector((s) => s.pending.reset);
  const notional = String(settings.notionalUsd);
  const [minNetBps, setMinNetBps] = useState(String(settings.minNetBps));
  const [autoTrade, setAutoTrade] = useState(settings.autoTrade);
  const [confirmReset, setConfirmReset] = useState(false);
  const [issue, setIssue] = useState<string | null>(null);

  // Follow server-side changes (another client, a reset) unless the user is mid-edit.
  useEffect(() => {
    setMinNetBps(String(settings.minNetBps));
    setAutoTrade(settings.autoTrade);
  }, [settings.minNetBps, settings.autoTrade]);

  useEffect(() => {
    setConfirmReset(false);
  }, [chain]);

  // The reset button and the confirm prompt replace each other, which unmounts whichever one has
  // focus and would drop it to <body>. Move it instead: to Cancel (the safe default) when the
  // prompt opens, back to the reset button when it closes.
  const resetRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const wasConfirming = useRef(false);
  useEffect(() => {
    if (confirmReset) cancelRef.current?.focus();
    else if (wasConfirming.current) resetRef.current?.focus();
    wasConfirming.current = confirmReset;
  }, [confirmReset]);

  const submit = (e: FormEvent): void => {
    e.preventDefault();
    // `Number('')` is 0, and a number input reports '' for anything it cannot parse: a blank field
    // must be refused, not saved as a 0 bps hurdle.
    if (minNetBps.trim() === '') {
      setIssue('Enter a min net bps value between 0 and 1000.');
      return;
    }
    const m = Number(minNetBps);
    // Same range as PUT /api/paper/settings (wire maximum 1000, API minimum 0).
    if (!Number.isFinite(m) || m < MIN_NET_BPS_MIN || m > MIN_NET_BPS_MAX) {
      setIssue('Min net bps must be between 0 and 1000.');
      return;
    }
    setIssue(null);
    // The notional is not sent: quotes are priced for NOTIONAL_USD and the API rejects any other size.
    void savePaperSettings(store, chain, { minNetBps: m, autoTrade });
  };

  return (
    <form className="space-y-3" onSubmit={submit} noValidate data-testid="settings-form">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label
          className="flex flex-col gap-1 text-xs text-ink-2"
          title="Fixed to the size every venue quote is priced for (NOTIONAL_USD); impact and slippage are not re-quoted for other sizes."
        >
          Notional (USD, quoted size)
          <input
            className="input"
            type="number"
            inputMode="decimal"
            value={notional}
            data-testid="settings-notional"
            readOnly
            disabled
          />
        </label>
        <label className="flex flex-col gap-1 text-xs text-ink-2">
          Min net (bps)
          <input
            className="input"
            type="number"
            inputMode="decimal"
            min={MIN_NET_BPS_MIN}
            max={MIN_NET_BPS_MAX}
            step="any"
            value={minNetBps}
            data-testid="settings-min-net-bps"
            onChange={(e) => {
              setMinNetBps(e.target.value);
            }}
          />
        </label>
      </div>
      <label className="flex items-center gap-2 text-xs text-ink-2">
        <input
          type="checkbox"
          checked={autoTrade}
          data-testid="settings-auto-trade"
          onChange={(e) => {
            setAutoTrade(e.target.checked);
          }}
        />
        Auto-trade gated opportunities
      </label>
      {issue !== null ? (
        <p className="text-xs text-critical" role="alert">
          {issue}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="submit"
          className="btn btn-primary"
          disabled={saving}
          data-testid="settings-save"
        >
          {saving ? <Spinner /> : null}
          Save settings
        </button>
        {confirmReset ? (
          <span
            className="inline-flex flex-wrap items-center gap-2"
            role="group"
            aria-label="Confirm ledger reset"
            data-testid="reset-confirm"
          >
            <span className="text-xs text-ink-2">Reset the {chainLabel(chain)} paper ledger?</span>
            <button
              type="button"
              className="btn btn-danger"
              disabled={resetting}
              data-testid="reset-confirm-yes"
              onClick={() => {
                setConfirmReset(false);
                void resetPaper(store, chain);
              }}
            >
              Yes, reset
            </button>
            <button
              ref={cancelRef}
              type="button"
              className="btn"
              data-testid="reset-confirm-no"
              onClick={() => {
                setConfirmReset(false);
              }}
            >
              Cancel
            </button>
          </span>
        ) : (
          // `aria-disabled`, not `disabled`, while the reset runs: a disabled button cannot hold
          // focus, and focus returns here the moment the prompt closes.
          <button
            ref={resetRef}
            type="button"
            className="btn"
            aria-disabled={resetting}
            data-testid="reset-button"
            onClick={() => {
              if (!resetting) setConfirmReset(true);
            }}
          >
            {resetting ? <Spinner /> : null}
            Reset ledger…
          </button>
        )}
      </div>
    </form>
  );
}

export function PaperPanel() {
  const chain = useSelector((s) => s.chain);
  const slice = useChainSlice();
  const state = slice.paperState;
  return (
    <Card
      title={`Paper trading · ${chainLabel(chain)}`}
      subtitle="Virtual balances per venue; executions are re-priced after latency and can revert or fail. No real funds."
      testId="paper-panel"
    >
      {state === null ? (
        <EmptyState testId="paper-empty">Waiting for the paper ledger…</EmptyState>
      ) : (
        <div className="space-y-4">
          <PaperStats state={state} />
          <EquityCurve state={state} />
          <section>
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-ink-2">
              Balances
            </h3>
            <BalancesTable chain={chain} state={state} />
          </section>
          <section>
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-ink-2">
              Trades
            </h3>
            <TradesTable trades={slice.trades} />
          </section>
          <section>
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-ink-2">
              Settings
            </h3>
            <SettingsForm key={chain} chain={chain} settings={state.settings} />
          </section>
        </div>
      )}
    </Card>
  );
}
