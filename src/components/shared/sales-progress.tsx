import { formatQuantityKg } from '@/lib/format';
import { cn } from '@/lib/utils';
import type { SalesProgress } from '@/lib/shipment-progress';

/** "Sold Out", or "100% Completed" once a KG loss cleared what sales left; otherwise the share sold. */
export function salesProgressLabel(p: SalesProgress): string {
  if (p.state === 'none') return 'No Sales Yet';
  if (p.state === 'soldOut') return p.lostKg > 0 || p.roastedKg > 0 || p.sampledKg > 0 ? '100% Completed' : 'Sold Out';
  return `${p.pctLabel} Sold`;
}

const BAR: Record<SalesProgress['state'], string> = {
  none: 'bg-ink-subtle/40',
  partial: 'bg-sky-500',
  nearly: 'bg-emerald-500',
  soldOut: 'bg-emerald-600',
};

/**
 * A shipment's sales progress — the one bar every screen shows.
 * It says how much is sold, never whether it made money: a shipment 98%
 * sold can still be at a loss, so profit is shown beside it, not in it.
 */
export function SalesProgressBar({
  progress,
  size = 'md',
  showKg = true,
  className,
}: {
  progress: SalesProgress;
  size?: 'sm' | 'md';
  showKg?: boolean;
  className?: string;
}) {
  const p = progress;
  const lossShown = p.lostKg > 0 || p.roastedKg > 0 || p.sampledKg > 0;
  // What left the stock without a sale: KG lost, green coffee sent to the roaster.
  const outText = [p.lostKg > 0 ? `${formatQuantityKg(p.lostKg)} lost` : '', p.roastedKg > 0 ? `${formatQuantityKg(p.roastedKg)} roasted` : '', p.sampledKg > 0 ? `${formatQuantityKg(p.sampledKg)} sampled` : ''].filter(Boolean).join(' · ');
  const label = salesProgressLabel(p);
  return (
    <div className={cn('min-w-[8rem]', className)} data-testid="sales-progress" data-state={p.state}>
      <div className="flex items-baseline justify-between gap-2">
        <span
          className={cn(
            'font-semibold tnum',
            size === 'sm' ? 'text-xs' : 'text-sm',
            p.state === 'none' ? 'text-ink-subtle' : p.state === 'partial' ? 'text-sky-700' : 'text-emerald-700',
          )}
        >
          {label}
        </span>
        {showKg ? (
          <span className="tnum text-[11px] text-ink-muted">
            {formatQuantityKg(p.soldKg, { unit: false })} / {formatQuantityKg(p.totalKg)}
          </span>
        ) : null}
      </div>
      <div
        className={cn('mt-1 flex w-full overflow-hidden rounded-full bg-surface-sunken', size === 'sm' ? 'h-1.5' : 'h-2.5')}
        role="progressbar"
        aria-valuenow={Math.round(p.pct)}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label="Share of the shipment sold"
      >
        <span className={cn('block h-full rounded-full', BAR[p.state])} style={{ width: `${p.state === 'soldOut' ? 100 : p.pct}%` }} />
        {lossShown && p.state !== 'soldOut' ? <span className="block h-full bg-amber-400" style={{ width: `${Math.max(0, p.clearancePct - p.pct)}%` }} /> : null}
      </div>
      {lossShown ? (
        <span className="mt-0.5 block text-[11px] text-ink-subtle" data-testid="clearance">
          {p.cleared ? `${p.pctLabel} sold · ${outText}` : `${outText} · ${p.clearanceLabel} cleared`}
        </span>
      ) : null}
      {p.partlyReceived && p.totalKg > 0 ? (
        <span className="mt-0.5 block text-[11px] text-ink-subtle">
          {p.pctOfReceived === null ? 'Not received yet' : `Part still to arrive · ${Math.round(p.pctOfReceived)}% of what landed is sold`}
        </span>
      ) : null}
    </div>
  );
}
