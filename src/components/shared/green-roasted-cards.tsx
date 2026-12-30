import Link from 'next/link';
import { Bean, Blend, Flame } from 'lucide-react';
import type { Decimal } from '@/lib/money';
import { formatMoney, formatPercent, formatQuantityKg } from '@/lib/format';
import { cn } from '@/lib/utils';

/** One coffee's figures. Leave a figure out where the screen does not have it, or the reader may not see it. */
export type CoffeeSide = {
  stockKg?: Decimal;
  stockValueLocal?: Decimal;
  soldKg?: Decimal;
  revenueLocal?: Decimal;
  cogsLocal?: Decimal;
  expensesLocal?: Decimal;
  profitLocal?: Decimal;
};

/**
 * Green coffee beans in one card and roasted coffee beans in another, side by
 * side (client, 15 Dec) — the same two cards on every screen that carries
 * both, so neither is ever read as the other. Blended coffee is a third card
 * where the company blends.
 */
export function GreenRoastedCards({
  green,
  roasted,
  blended,
  atRoasterKg,
  local,
  usdRate,
  profitLabel = 'Gross profit',
  note,
}: {
  green: CoffeeSide;
  roasted: CoffeeSide;
  /** Blends made in Blend Calculation. Left out where the company has none. */
  blended?: CoffeeSide;
  /** Green KG now with the roaster: in neither stock until it comes back. */
  atRoasterKg?: Decimal;
  local: string;
  usdRate: Decimal | null;
  profitLabel?: string;
  note?: string;
}) {
  const money = (v: Decimal) => (
    <>
      <span className="block">{formatMoney(v, local)}</span>
      {usdRate && local !== 'USD' ? <span className="block text-[11px] font-normal text-ink-subtle">≈ {formatMoney(v.dividedBy(usdRate), 'USD')}</span> : null}
    </>
  );
  const card = (title: string, side: CoffeeSide, testId: string, Icon: typeof Bean, tone: string, waiting?: Decimal) => {
    const { profitLocal: profit, revenueLocal: revenue } = side;
    const figures: Array<[string, React.ReactNode, string?]> = [];
    if (side.stockKg) figures.push(['In stock', formatQuantityKg(side.stockKg)]);
    if (waiting?.greaterThan(0)) figures.push(['At the roaster (green KG)', formatQuantityKg(waiting)]);
    if (side.stockValueLocal) figures.push(['Stock value', money(side.stockValueLocal)]);
    if (side.soldKg) figures.push(['Sold', formatQuantityKg(side.soldKg)]);
    if (revenue) figures.push(['Sales', money(revenue)]);
    if (side.cogsLocal) figures.push(['Cost of sales', money(side.cogsLocal)]);
    if (side.expensesLocal) figures.push(['Expenses', money(side.expensesLocal)]);
    if (profit) figures.push([profitLabel, money(profit), profit.isNegative() ? 'text-red-600' : profit.isZero() ? undefined : 'text-emerald-700']);
    if (profit && revenue?.greaterThan(0)) figures.push(['Margin', formatPercent(profit.dividedBy(revenue).times(100))]);
    return (
      <section className={cn('min-w-0 rounded-xl border border-line border-t-4 bg-surface p-4', tone)} data-testid={testId}>
        <h3 className="mb-3 flex items-center gap-2 text-sm font-semibold text-ink">
          <Icon className="size-4 shrink-0" aria-hidden />
          {title}
        </h3>
        <dl className={cn('grid grid-cols-2 gap-3 sm:grid-cols-3', blended && 'lg:grid-cols-2 2xl:grid-cols-3')}>
          {figures.map(([label, value, color]) => (
            <div key={label} className="min-w-0">
              <dt className="text-[11px] text-ink-muted">{label}</dt>
              <dd className={cn('tnum text-sm font-semibold', color)}>{value}</dd>
            </div>
          ))}
        </dl>
      </section>
    );
  };
  return (
    <div className="space-y-2" data-testid="green-roasted-cards">
      <div className={cn('grid gap-3', blended ? 'lg:grid-cols-3' : 'lg:grid-cols-2')}>
        {card('Green coffee beans', green, 'green-card', Bean, 'border-t-emerald-600')}
        {card('Roasted coffee beans', roasted, 'roasted-card', Flame, 'border-t-amber-700', atRoasterKg)}
        {blended ? card('Blended coffee', blended, 'blended-card', Blend, 'border-t-gold-500') : null}
      </div>
      {note ? (
        <p className="text-xs text-ink-subtle">
          {note}{' '}
          <Link href="/roasting" className="text-forest-800 hover:underline print:hidden">
            Coffee Roasting
          </Link>
          {blended ? (
            <>
              {' · '}
              <Link href="/blending" className="text-forest-800 hover:underline print:hidden">
                Blend Calculation
              </Link>
            </>
          ) : null}
        </p>
      ) : null}
    </div>
  );
}
