import { act, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import {
  BLOCKED_OPPORTUNITY,
  FEEDS,
  OPPORTUNITY,
  SOLANA_QUOTES,
  T0,
  feed,
} from '../__fixtures__/wire.js';
import { createStore, initialState } from '../state/store.js';
import { fixtureStore, renderWithStore } from '../test/helpers.js';
import { ExchangeArea, OpportunityCard, VenueTable } from './ExchangeArea.js';

describe('VenueTable', () => {
  it('renders one row per venue with prices, fees, impact, age, source and quote asset', () => {
    renderWithStore(<VenueTable chain="solana" quotes={SOLANA_QUOTES} now={T0 + 1500} />);
    const raydium = screen.getByTestId('venue-row-raydium');
    expect(within(raydium).getByText('Raydium AMM v4')).toBeInTheDocument();
    expect(within(raydium).getByText('$185.48')).toBeInTheDocument(); // buy = mid × 1.0015
    expect(within(raydium).getByText('$184.92')).toBeInTheDocument(); // sell = mid × 0.9985
    expect(within(raydium).getByText('25.0 bps')).toBeInTheDocument(); // LP fee
    expect(within(raydium).getByText('$0.02')).toBeInTheDocument(); // network fee
    expect(within(raydium).getByText('3.5 bps')).toBeInTheDocument(); // impact
    expect(within(raydium).getByTestId('venue-age')).toHaveTextContent('1.5 s');
    expect(within(raydium).getByTestId('venue-source')).toHaveTextContent('simulated');
    expect(within(raydium).getByText('USDC')).toBeInTheDocument();
    const binance = screen.getByTestId('venue-row-binance');
    expect(within(binance).getByTestId('venue-source')).toHaveTextContent('live');
    expect(within(binance).getByText('USDT')).toBeInTheDocument();
    expect(within(binance).getByText('cex')).toBeInTheDocument();
    expect(screen.getByTestId('venue-row-orca')).toBeInTheDocument();
  });

  it('shows an empty state without quotes', () => {
    renderWithStore(<VenueTable chain="ethereum" quotes={[]} now={T0} />);
    expect(screen.getByTestId('venue-table-empty')).toHaveTextContent('ETH/USDC');
  });

  it('keeps a venue that has a feed status but no quote as a row with its health and no prices', () => {
    const quotes = SOLANA_QUOTES.filter((q) => q.venue !== 'binance');
    const feeds = [
      feed('binance', 'cex', 'down', { lastTs: T0 - 60_000 }),
      feed('raydium', 'dex', 'live'),
      feed('orca', 'dex', 'stale'),
      // Not a venue: the simulator / replay generator never gets a row of its own.
      ...FEEDS,
    ];
    renderWithStore(<VenueTable chain="solana" quotes={quotes} feeds={feeds} now={T0} />);
    const rows = screen.getAllByTestId(/^venue-row-/);
    expect(rows.map((r) => r.getAttribute('data-testid'))).toEqual([
      'venue-row-binance',
      'venue-row-raydium',
      'venue-row-orca',
    ]);
    const binance = screen.getByTestId('venue-row-binance');
    expect(binance).toHaveAttribute('data-quote', 'none');
    expect(within(binance).getByText('Binance')).toBeInTheDocument();
    expect(within(binance).getByTestId('venue-health')).toHaveTextContent('down');
    expect(within(binance).queryByTestId('venue-source')).toBeNull();
    expect(binance).not.toHaveTextContent('$');
    expect(within(binance).getByTestId('venue-age')).toHaveTextContent('1.0 min');
    // A venue that still quotes keeps its prices; a health other than live is shown next to them.
    const orca = screen.getByTestId('venue-row-orca');
    expect(within(orca).getByTestId('venue-health')).toHaveTextContent('stale');
    expect(within(orca).getByTestId('venue-source')).toHaveTextContent('simulated');
    const raydium = screen.getByTestId('venue-row-raydium');
    expect(within(raydium).queryByTestId('venue-health')).toBeNull();
    expect(raydium).not.toHaveAttribute('data-quote');
  });

  it('lists every venue as down instead of the empty state when no venue quotes', () => {
    const feeds = [feed('binance', 'cex', 'down'), feed('raydium', 'dex', 'down')];
    renderWithStore(<VenueTable chain="solana" quotes={[]} feeds={feeds} now={T0} />);
    expect(screen.queryByTestId('venue-table-empty')).toBeNull();
    expect(screen.getAllByTestId('venue-health').map((c) => c.textContent)).toEqual([
      'down',
      'down',
    ]);
    expect(
      within(screen.getByTestId('venue-row-raydium')).getByTestId('venue-age'),
    ).toHaveTextContent('—');
  });
});

describe('OpportunityCard', () => {
  it('shows gross, every fee line, net, breakeven, class, gate and notional', () => {
    renderWithStore(<OpportunityCard opp={OPPORTUNITY} rank={1} />);
    const card = screen.getByTestId('opportunity-card');
    expect(card).toHaveAttribute('data-buy', 'raydium');
    expect(within(card).getByText(/buy Raydium AMM v4/)).toBeInTheDocument();
    expect(within(card).getByTestId('gross-bps')).toHaveTextContent('+12.4 bps');
    expect(within(card).getByTestId('mid-spread-bps')).toHaveTextContent('+16.2 bps');
    expect(within(card).getByTestId('fee-buy-lp-taker')).toHaveTextContent('$0.25');
    expect(within(card).getByTestId('fee-sell-lp-taker')).toHaveTextContent('$0.30');
    expect(within(card).getByTestId('fee-buy-network')).toHaveTextContent('$0.02');
    expect(within(card).getByTestId('fee-sell-network')).toHaveTextContent('$0.03');
    expect(within(card).getByTestId('fee-impact')).toHaveTextContent('$0.11');
    expect(within(card).getByTestId('fee-rebalance')).toHaveTextContent('$0.00');
    expect(within(card).getByTestId('fee-total')).toHaveTextContent('$0.71');
    expect(within(card).getByTestId('net-usd')).toHaveTextContent('+$0.83');
    expect(within(card).getByTestId('net-bps')).toHaveTextContent('+8.3 bps');
    expect(within(card).getByTestId('breakeven')).toHaveTextContent('7.9 bps');
    expect(within(card).getByTestId('notional')).toHaveTextContent('$1,000.00');
    expect(within(card).getByTestId('execution-class')).toHaveTextContent('atomic');
    expect(within(card).getByTestId('gate-decision')).toHaveTextContent('gate: pass');
    expect(within(card).getByTestId('lr-pred')).toHaveTextContent('+3.1 bps');
    expect(within(card).getByTestId('matched-patterns')).toHaveTextContent('rule-abc');
    expect(within(card).getByTestId('gate-reasons')).toHaveTextContent('lr_pred_bps 3.1 > 2');
    expect(within(card).getByTestId('quote-age')).toHaveTextContent('0.4 s');
  });

  it('renders a blocked inventory opportunity with its reasons', () => {
    renderWithStore(<OpportunityCard opp={BLOCKED_OPPORTUNITY} rank={2} />);
    const card = screen.getByTestId('opportunity-card');
    expect(within(card).getByTestId('execution-class')).toHaveTextContent('inventory');
    expect(within(card).getByTestId('gate-decision')).toHaveTextContent('gate: blocked');
    expect(within(card).getByTestId('gate-reasons')).toHaveTextContent('net below minNetBps');
    expect(within(card).getByTestId('net-usd')).toHaveTextContent('-$1.20');
    expect(within(card).getByTestId('fee-rebalance')).toHaveTextContent('$0.20');
    expect(within(card).queryByTestId('matched-patterns')).toBeNull();
  });

  it('handles a missing gate decision', () => {
    renderWithStore(<OpportunityCard opp={{ ...OPPORTUNITY, gate: null }} rank={1} />);
    expect(screen.getByTestId('gate-decision')).toHaveTextContent('gate: n/a');
    expect(screen.queryByTestId('gate-details')).toBeNull();
  });
});

describe('ExchangeArea', () => {
  it('renders the venue table and ranked cards from the store', () => {
    const store = fixtureStore();
    store.dispatch({
      type: 'envelope',
      envelope: {
        type: 'opportunities',
        chain: 'solana',
        ts: T0,
        payload: [BLOCKED_OPPORTUNITY, OPPORTUNITY],
      },
    });
    renderWithStore(<ExchangeArea />, store);
    expect(screen.getByTestId('exchange-area')).toBeInTheDocument();
    expect(screen.getAllByTestId(/^venue-row-/)).toHaveLength(3);
    const cards = screen.getAllByTestId('opportunity-card');
    expect(cards).toHaveLength(2);
    expect(cards[0]).toHaveAttribute('data-buy', 'raydium');
    expect(cards[1]).toHaveAttribute('data-buy', 'binance');
  });

  it('turns the row of a withdrawn venue into a priceless "down" row', () => {
    const store = fixtureStore();
    renderWithStore(<ExchangeArea />, store);
    expect(screen.getByTestId('venue-row-binance')).toHaveTextContent('$185.58');
    const tick = SOLANA_QUOTES.filter((q) => q.venue !== 'binance').map((q) => ({
      ...q,
      ts: T0 + 1000,
    }));
    act(() => {
      store.dispatch({
        type: 'envelope',
        envelope: {
          type: 'feed_status',
          chain: 'solana',
          ts: T0 + 1000,
          payload: [
            feed('binance', 'cex', 'down'),
            feed('raydium', 'dex', 'live'),
            feed('orca', 'dex', 'live'),
          ],
        },
      });
      store.dispatch({
        type: 'envelope',
        envelope: { type: 'quotes', chain: 'solana', ts: T0 + 1000, payload: tick },
      });
    });
    const binance = screen.getByTestId('venue-row-binance');
    expect(binance).not.toHaveTextContent('$');
    expect(within(binance).getByTestId('venue-health')).toHaveTextContent('down');
    expect(within(binance).queryByTestId('venue-source')).toBeNull();
    expect(screen.getByTestId('venue-row-raydium')).toHaveTextContent('$185.48');
  });

  it('shows empty states for a chain without data', () => {
    const store = createStore(initialState('ethereum'));
    renderWithStore(<ExchangeArea />, store);
    expect(screen.getByTestId('venue-table-empty')).toBeInTheDocument();
    expect(screen.getByTestId('opportunities-empty')).toHaveTextContent(
      'No arbitrage opportunities',
    );
    expect(screen.queryAllByTestId('opportunity-card')).toHaveLength(0);
  });
});
