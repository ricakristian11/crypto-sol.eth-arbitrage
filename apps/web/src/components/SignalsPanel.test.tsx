import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { SIGNALS, T0 } from '../__fixtures__/wire.js';
import { createStore, initialState } from '../state/store.js';
import { fixtureStore, renderWithStore } from '../test/helpers.js';
import { SignalsPanel, coefficientRows } from './SignalsPanel.js';

describe('SignalsPanel', () => {
  it('renders the OOS metrics, the last prediction and the coefficient chart', () => {
    renderWithStore(<SignalsPanel />);
    expect(screen.getByTestId('signals-panel')).toBeInTheDocument();
    expect(screen.getByTestId('stat-hit-rate')).toHaveTextContent('58.0%');
    expect(screen.getByTestId('stat-mae')).toHaveTextContent('2.40');
    expect(screen.getByTestId('stat-r2')).toHaveTextContent('0.11');
    expect(screen.getByTestId('stat-n')).toHaveTextContent('120');
    expect(screen.getByTestId('stat-n')).toHaveTextContent('160 stored');
    expect(screen.getByTestId('stat-last-pred')).toHaveTextContent('+3.1 bps');
    expect(screen.getByTestId('signals-coefficients')).toBeInTheDocument();
  });

  it('shows the unfitted state when there are no coefficients yet', () => {
    const store = createStore(initialState());
    store.dispatch({
      type: 'envelope',
      envelope: {
        type: 'signals',
        chain: 'solana',
        ts: T0,
        payload: {
          ...SIGNALS,
          coefficients: null,
          intercept: null,
          lastPredBps: null,
          metrics: { n: 0, oosHitRate: 0, mae: 0, r2: 0 },
        },
      },
    });
    renderWithStore(<SignalsPanel />, store);
    expect(screen.getByTestId('signals-unfitted')).toHaveTextContent('refits every 20 samples');
    expect(screen.getByTestId('stat-hit-rate')).toHaveTextContent('—');
    expect(screen.getByTestId('stat-last-pred')).toHaveTextContent('—');
  });

  it('shows a waiting state without signals', () => {
    renderWithStore(<SignalsPanel />, createStore(initialState()));
    expect(screen.getByTestId('signals-empty')).toBeInTheDocument();
  });
});

describe('coefficientRows', () => {
  it('labels features and sorts by absolute magnitude', () => {
    const rows = coefficientRows({ spread_bps: 0.42, net_bps: -0.9, hour_utc: 0.01 });
    expect(rows.map((r) => r.feature)).toEqual(['net_bps', 'spread_bps', 'hour_utc']);
    expect(rows[0]?.label).toBe('net after fees (bps)');
    expect(fixtureStore().getState().chains.solana.signals?.lastPredBps).toBe(3.1);
  });
});
