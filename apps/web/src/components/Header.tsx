import type { Chain } from '@arb/core/wire';
import { chainLabel } from '../lib/venues.js';
import type { ChainSink } from '../state/actions.js';
import { selectModel, switchChain } from '../state/actions.js';
import type { DataSource } from '../state/store.js';
import { CHAINS, dataSourceFor, useSelector, useStore } from '../state/store.js';
import type { Tone } from './ui.js';
import { Chip } from './ui.js';

export function ChainSwitch({ socket }: { socket?: ChainSink }) {
  const store = useStore();
  const chain = useSelector((s) => s.chain);
  const pending = useSelector((s) => s.pending.chain);
  return (
    <div className="seg" role="group" aria-label="Blockchain" data-testid="chain-switch">
      {CHAINS.map((c: Chain) => (
        <button
          key={c}
          type="button"
          className="seg-btn"
          aria-pressed={chain === c}
          data-testid={`chain-switch-${c}`}
          disabled={pending && chain === c}
          onClick={() => {
            void switchChain(store, c, socket);
          }}
        >
          {chainLabel(c)}
        </button>
      ))}
    </div>
  );
}

const ENV_TONE: Readonly<Record<string, Tone>> = { dev: 'accent', beta: 'warning', prod: 'good' };

export function EnvBadge() {
  const env = useSelector((s) => s.config?.env ?? s.health?.env ?? null);
  return (
    <Chip tone={env === null ? 'neutral' : (ENV_TONE[env] ?? 'neutral')} testId="env-badge" title="APP_ENV">
      {env === null ? 'env ?' : env.toUpperCase()}
    </Chip>
  );
}

export const DATA_SOURCE_LABEL: Readonly<Record<DataSource, string>> = {
  live: 'LIVE',
  simulated: 'SIMULATED',
  mixed: 'MIXED',
  down: 'DOWN',
};

const DATA_SOURCE_TONE: Readonly<Record<DataSource, Tone>> = {
  live: 'good',
  simulated: 'warning',
  mixed: 'serious',
  down: 'critical',
};

export function DataSourceBadge() {
  const source = useSelector((s) => dataSourceFor(s));
  const feeds = useSelector((s) => s.chains[s.chain].feeds);
  const title = feeds.length
    ? feeds.map((f) => `${f.id}: ${f.health} (${f.source})`).join('\n')
    : 'No feed status received yet';
  return (
    <Chip tone={DATA_SOURCE_TONE[source]} testId="data-source-badge" title={title}>
      {DATA_SOURCE_LABEL[source]}
    </Chip>
  );
}

export function ModelPicker() {
  const store = useStore();
  const llm = useSelector((s) => s.config?.llm ?? null);
  const models = useSelector((s) => s.models);
  const pending = useSelector((s) => s.pending.model);
  if (llm === null || !llm.enabled) return null;
  const labelFor = (id: string): string =>
    models?.allowed.find((m) => m.id === id)?.label ?? id;
  const selected = llm.selectedModel ?? models?.selected ?? '';
  return (
    <label className="flex items-center gap-2 text-xs text-ink-2">
      <span>Model</span>
      <select
        className="input"
        data-testid="model-picker"
        value={selected}
        disabled={pending}
        aria-label="LLM model"
        onChange={(e) => {
          void selectModel(store, e.target.value);
        }}
      >
        {selected === '' ? <option value="">select…</option> : null}
        {llm.allowedModels.map((id) => (
          <option key={id} value={id}>
            {labelFor(id)}
          </option>
        ))}
      </select>
    </label>
  );
}

const CONNECTION_TONE: Readonly<Record<string, Tone>> = {
  open: 'good',
  connecting: 'warning',
  reconnecting: 'warning',
  closed: 'critical',
};

export function ConnectionBadge() {
  const status = useSelector((s) => s.connection);
  return (
    <Chip tone={CONNECTION_TONE[status] ?? 'neutral'} testId="ws-status" title="WebSocket">
      WS {status}
    </Chip>
  );
}

export function Header({ socket }: { socket?: ChainSink }) {
  return (
    <header className="card flex flex-wrap items-center gap-x-4 gap-y-3 px-4 py-3">
      <div className="min-w-0 flex-1">
        <h1 className="truncate text-base font-semibold tracking-tight text-ink">
          SOL / ETH arbitrage{' '}
          <span className="font-normal text-ink-2">paper trading</span>
        </h1>
      </div>
      <ChainSwitch socket={socket} />
      <div className="flex flex-wrap items-center gap-2">
        <EnvBadge />
        <DataSourceBadge />
        <ConnectionBadge />
        <ModelPicker />
      </div>
    </header>
  );
}
