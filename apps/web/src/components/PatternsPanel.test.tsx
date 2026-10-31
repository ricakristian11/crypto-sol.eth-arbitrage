import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CANDIDATE_PATTERN,
  MODELS,
  PATTERN,
  PROD_CONFIG,
  T0,
  config,
} from '../__fixtures__/wire.js';
import type { MineRun } from '../state/store.js';
import { createStore, initialState } from '../state/store.js';
import { fixtureStore, renderWithStore, stubFetch } from '../test/helpers.js';
import { PatternsPanel, sortPatterns } from './PatternsPanel.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

const REFUSAL_RUN: MineRun = {
  ts: T0,
  model: 'claude-opus-5-5',
  refusal: 'The model declined to propose rules for this digest.',
  trialsEvaluated: 12,
  usage: { inputTokens: 4200, outputTokens: 150, costUsd: 0.0231 },
  patternCount: 0,
  error: null,
};

describe('PatternsPanel', () => {
  it('renders the refusal banner, the last-run usage and the pattern cards', () => {
    const store = fixtureStore({ lastMineRun: REFUSAL_RUN });
    store.dispatch({
      type: 'envelope',
      envelope: {
        type: 'patterns',
        chain: 'solana',
        ts: T0,
        payload: [CANDIDATE_PATTERN, PATTERN],
      },
    });
    renderWithStore(<PatternsPanel />, store);
    expect(screen.getByTestId('patterns-panel')).toBeInTheDocument();
    expect(screen.getByTestId('refusal-banner')).toHaveTextContent(
      'Model refused: The model declined',
    );
    const run = screen.getByTestId('mine-run');
    expect(run).toHaveTextContent('12 trials evaluated');
    expect(run).toHaveTextContent('tokens 4.2k in / 150 out');
    expect(run).toHaveTextContent('cost $0.0231');
    expect(run).toHaveTextContent('model claude-opus-5-5');

    const cards = screen.getAllByTestId('pattern-card');
    expect(cards).toHaveLength(2);
    const [active, candidate] = cards;
    if (active === undefined || candidate === undefined) throw new Error('expected two cards');
    expect(active).toHaveAttribute('data-status', 'active');
    expect(within(active).getByTestId('pattern-name')).toHaveTextContent('Wide spread off-hours');
    expect(within(active).getByTestId('pattern-hypothesis')).toHaveTextContent(
      'Dislocations widen',
    );
    const rule = within(active).getByTestId('pattern-rule');
    expect(rule).toHaveTextContent('ALL of');
    expect(rule).toHaveTextContent('spread (bps) > 12');
    expect(rule).toHaveTextContent('ANY of');
    expect(rule).toHaveTextContent('hour (UTC) ≥ 20');
    expect(rule).toHaveTextContent('NOT');
    expect(rule.textContent).not.toContain('{');
    const score = within(active).getByTestId('pattern-score');
    expect(score).toHaveTextContent('42');
    expect(score).toHaveTextContent('62.0%');
    expect(score).toHaveTextContent('+4.4 bps');
    expect(score).toHaveTextContent('+$18.40');
    expect(within(active).getByTestId('pattern-status')).toHaveTextContent('active');
    expect(within(active).getByTestId<HTMLInputElement>('pattern-activate').checked).toBe(true);

    expect(candidate).toHaveAttribute('data-status', 'candidate');
    expect(within(candidate).getByTestId('pattern-status')).toHaveTextContent('candidate');
    expect(within(candidate).getByTestId('pattern-reason')).toHaveTextContent('needs 20 samples');
    expect(within(candidate).getByTestId('pattern-score')).toHaveTextContent('—');
    expect(within(candidate).getByTestId<HTMLInputElement>('pattern-activate').checked).toBe(false);
    expect(screen.getByTestId('pattern-counts')).toHaveTextContent(
      '1 active · 1 candidate · 0 rejected',
    );
    expect(screen.getByTestId('mine-button')).toBeEnabled();
  });

  it('renders the prod note instead of the miner when the LLM is disabled', () => {
    const store = createStore(initialState());
    store.dispatch({ type: 'config', config: PROD_CONFIG });
    renderWithStore(<PatternsPanel />, store);
    expect(screen.getByTestId('patterns-panel')).toBeInTheDocument();
    expect(screen.getByTestId('patterns-disabled')).toHaveTextContent(
      'LLM disabled in prod; regression gate only.',
    );
    expect(screen.queryByTestId('mine-button')).toBeNull();
    expect(screen.queryByTestId('pattern-card')).toBeNull();
  });

  it('shows a provider-off note outside prod', () => {
    const store = createStore(initialState());
    store.dispatch({ type: 'config', config: config({ llm: { ...PROD_CONFIG.llm } }) });
    renderWithStore(<PatternsPanel />, store);
    expect(screen.getByTestId('patterns-disabled')).toHaveTextContent('provider off');
  });

  it('mines with the chosen model, shows a spinner, then reloads the patterns', async () => {
    let resolveMine: (value: unknown) => void = () => undefined;
    const { calls } = stubFetch({
      '/api/patterns/mine': () =>
        new Promise((resolve) => {
          resolveMine = resolve;
        }),
      '/api/patterns': [CANDIDATE_PATTERN],
    });
    const store = fixtureStore();
    store.dispatch({ type: 'models', models: MODELS });
    store.dispatch({
      type: 'envelope',
      envelope: { type: 'patterns', chain: 'solana', ts: T0, payload: [] },
    });
    renderWithStore(<PatternsPanel />, store);
    expect(screen.getByTestId('patterns-empty')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('mine-model'), { target: { value: 'claude-haiku-5-5' } });
    fireEvent.click(screen.getByTestId('mine-button'));
    await waitFor(() => {
      expect(screen.getByTestId('mine-button')).toBeDisabled();
    });
    expect(screen.getByTestId('mine-button')).toHaveAttribute('aria-busy', 'true');
    expect(calls[0]).toEqual({
      url: '/api/patterns/mine?chain=solana',
      method: 'POST',
      body: { model: 'claude-haiku-5-5' },
    });
    resolveMine({
      patterns: [CANDIDATE_PATTERN],
      trialsEvaluated: 3,
      usage: { inputTokens: 10, outputTokens: 2, costUsd: 0.001 },
    });
    await waitFor(() => {
      expect(screen.getByTestId('mine-button')).toBeEnabled();
    });
    expect(screen.getAllByTestId('pattern-card')).toHaveLength(1);
    expect(screen.getByTestId('mine-run')).toHaveTextContent('3 trials evaluated');
    expect(screen.queryByTestId('refusal-banner')).toBeNull();
  });

  it('toggles activation through PUT /api/patterns/:id', async () => {
    const { calls } = stubFetch({
      '/api/patterns/rule-def': {},
      '/api/patterns': [{ ...CANDIDATE_PATTERN, status: 'active' }],
    });
    const store = fixtureStore();
    store.dispatch({
      type: 'envelope',
      envelope: { type: 'patterns', chain: 'solana', ts: T0, payload: [CANDIDATE_PATTERN] },
    });
    renderWithStore(<PatternsPanel />, store);
    fireEvent.click(screen.getByTestId('pattern-activate'));
    expect(calls[0]).toEqual({
      url: '/api/patterns/rule-def?chain=solana',
      method: 'PUT',
      body: { active: true },
    });
    await waitFor(() => {
      expect(screen.getByTestId('pattern-status')).toHaveTextContent('active');
    });
  });

  it('reports a failed mining run', async () => {
    stubFetch({
      '/api/patterns/mine': () =>
        new Response(
          JSON.stringify({ error: { code: 'budget', message: 'daily budget exhausted' } }),
          { status: 429 },
        ),
    });
    const store = fixtureStore();
    renderWithStore(<PatternsPanel />, store);
    fireEvent.click(screen.getByTestId('mine-button'));
    await waitFor(() => {
      expect(screen.getByTestId('mine-error')).toHaveTextContent('budget: daily budget exhausted');
    });
  });
});

describe('sortPatterns', () => {
  it('orders active, candidate, rejected and then by score', () => {
    const rejected = {
      ...CANDIDATE_PATTERN,
      status: 'rejected' as const,
      rule: { ...CANDIDATE_PATTERN.rule, id: 'r' },
    };
    const better = {
      ...PATTERN,
      status: 'candidate' as const,
      rule: { ...PATTERN.rule, id: 'b', name: 'B' },
    };
    const sorted = sortPatterns([rejected, CANDIDATE_PATTERN, better, PATTERN]);
    expect(sorted.map((p) => p.rule.id)).toEqual(['rule-abc', 'b', 'rule-def', 'r']);
  });
});
