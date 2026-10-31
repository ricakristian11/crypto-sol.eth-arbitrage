/**
 * Shared chart chrome for recharts: a tooltip that lists every series at the hovered X with the
 * value first and a line-key in the series colour, and the recessive axis/grid styling.
 */
export interface TooltipEntry {
  name?: number | string;
  value?: number | string | ReadonlyArray<number | string>;
  color?: string;
  stroke?: string;
  fill?: string;
  dataKey?: unknown;
}

interface ChartTooltipProps {
  active?: boolean;
  payload?: ReadonlyArray<TooltipEntry>;
  label?: string | number;
  formatLabel: (label: string | number | undefined) => string;
  formatValue: (value: number) => string;
  nameFor?: (entry: TooltipEntry) => string;
}

export function ChartTooltip({
  active,
  payload,
  label,
  formatLabel,
  formatValue,
  nameFor,
}: ChartTooltipProps) {
  if (active !== true || payload === undefined || payload.length === 0) return null;
  const rows = payload.filter((p) => typeof p.value === 'number');
  if (rows.length === 0) return null;
  return (
    <div className="card px-3 py-2 text-xs shadow-sm" role="tooltip">
      <div className="mb-1 text-[11px] text-ink-2">{formatLabel(label)}</div>
      <ul className="m-0 list-none space-y-0.5 p-0">
        {rows.map((p, i) => (
          <li key={String(p.dataKey ?? p.name ?? i)} className="flex items-center gap-2">
            <span
              aria-hidden="true"
              className="inline-block h-0.5 w-3 rounded"
              style={{ background: p.color ?? p.stroke ?? p.fill ?? 'var(--muted)' }}
            />
            <span className="tnum font-semibold text-ink">
              {formatValue(p.value as number)}
            </span>
            <span className="text-ink-2">{nameFor ? nameFor(p) : String(p.name ?? '')}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export const AXIS_TICK = { fill: 'var(--muted)', fontSize: 11 } as const;
export const AXIS_LINE = { stroke: 'var(--axis)' } as const;
export const GRID_STROKE = 'var(--grid)';
export const CURSOR = { stroke: 'var(--axis)', strokeWidth: 1 } as const;

export function axisLabel(value: string, position: 'insideBottom' | 'insideLeft') {
  return position === 'insideLeft'
    ? { value, angle: -90, position, offset: 12, fill: 'var(--muted)', fontSize: 11 }
    : { value, position, offset: -2, fill: 'var(--muted)', fontSize: 11 };
}
