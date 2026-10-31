import type { ReactNode } from 'react';

export type Tone = 'good' | 'warning' | 'serious' | 'critical' | 'accent' | 'neutral';

interface CardProps {
  title?: string;
  subtitle?: string;
  actions?: ReactNode;
  children: ReactNode;
  testId?: string;
  className?: string;
}

export function Card({ title, subtitle, actions, children, testId, className }: CardProps) {
  return (
    <section className={`card min-w-0 p-4 ${className ?? ''}`} data-testid={testId}>
      {title !== undefined || actions !== undefined ? (
        <header className="mb-3 flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            {title !== undefined ? (
              <h2 className="text-sm font-semibold tracking-tight text-ink">{title}</h2>
            ) : null}
            {subtitle !== undefined ? <p className="text-xs text-ink-2">{subtitle}</p> : null}
          </div>
          {actions !== undefined ? (
            <div className="flex flex-wrap items-center gap-2">{actions}</div>
          ) : null}
        </header>
      ) : null}
      {children}
    </section>
  );
}

interface ChipProps {
  tone?: Tone;
  children: ReactNode;
  testId?: string;
  title?: string;
  className?: string;
}

/** Status chip: colour dot + text label, never colour alone. */
export function Chip({ tone = 'neutral', children, testId, title, className }: ChipProps) {
  return (
    <span className={`chip chip-${tone} ${className ?? ''}`} data-testid={testId} title={title}>
      <span className="chip-dot" aria-hidden="true" />
      {children}
    </span>
  );
}

interface StatTileProps {
  label: string;
  value: string;
  sub?: string;
  tone?: 'up' | 'down' | 'neutral';
  testId?: string;
}

export function StatTile({ label, value, sub, tone = 'neutral', testId }: StatTileProps) {
  const valueClass =
    tone === 'up' ? 'text-delta-up' : tone === 'down' ? 'text-delta-down' : 'text-ink';
  return (
    <div className="min-w-0 rounded-lg bg-surface-2 px-3 py-2" data-testid={testId}>
      <div className="truncate text-[11px] font-medium text-ink-2">{label}</div>
      <div className={`truncate text-lg font-semibold leading-tight ${valueClass}`}>{value}</div>
      {sub !== undefined ? <div className="truncate text-[11px] text-muted">{sub}</div> : null}
    </div>
  );
}

export function EmptyState({ children, testId }: { children: ReactNode; testId?: string }) {
  return (
    <p
      className="rounded-lg border border-dashed border-hairline px-3 py-6 text-center text-sm text-ink-2"
      data-testid={testId}
    >
      {children}
    </p>
  );
}

export function Spinner({ label }: { label?: string }) {
  return (
    <span className="inline-flex items-center gap-2" role="status" aria-live="polite">
      <span className="spinner" aria-hidden="true" />
      {label !== undefined ? <span className="text-xs text-ink-2">{label}</span> : null}
    </span>
  );
}

export function Kv({ k, v, testId }: { k: string; v: ReactNode; testId?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3 text-xs" data-testid={testId}>
      <dt className="text-ink-2">{k}</dt>
      <dd className="tnum text-ink">{v}</dd>
    </div>
  );
}

export function sourceTone(source: string): Tone {
  if (source === 'live') return 'good';
  if (source === 'simulated' || source === 'replay') return 'warning';
  return 'neutral';
}
