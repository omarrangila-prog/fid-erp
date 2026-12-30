import type { Metadata } from 'next';
import Link from 'next/link';
import { Blend, Plus } from 'lucide-react';
import { requirePageAccess, can } from '@/lib/auth/guards';
import { warehouseScope } from '@/lib/auth/scope';
import { PERMISSIONS } from '@/lib/constants';
import { dec, type Decimal } from '@/lib/money';
import { listBlends, type BlendRow } from '@/lib/services/blending';
import { formatDate, formatMoney, formatPercent, formatQuantityKg } from '@/lib/format';
import { cn } from '@/lib/utils';
import { PageHeader } from '@/components/shared/page-header';
import { Button } from '@/components/ui/button';
import { Table, TableWrap, TBody, TD, TH, THead, TR } from '@/components/ui/table';
import { beanName, blendColor } from '@/components/blending/blend-colors';
import { BlendBar, BlendDot, BlendJar, type BlendPart } from '@/components/blending/blend-visuals';

export const metadata: Metadata = { title: 'Blend Calculation' };
export const dynamic = 'force-dynamic';

const partsOf = (b: BlendRow): BlendPart[] =>
  b.coffees.map((c, i) => ({ key: `${c.batchId}:${c.warehouseId}`, label: beanName(c.itemName), value: c.sharePct.toNumber(), color: blendColor(i), detail: `${c.sharePct.toString()}% · ${formatQuantityKg(c.quantityKg)}` }));

const perKg = (r: BlendRow, v: Decimal) => (r.outputKg.isZero() ? dec(0) : v.dividedBy(r.outputKg));

export default async function BlendingPage() {
  const user = await requirePageAccess(PERMISSIONS.INVENTORY_VIEW);
  const local = user.activeCompany.localCurrency;
  const showCost = can(user, PERMISSIONS.PURCHASE_COST_VIEW);
  const canMake = can(user, PERMISSIONS.INVENTORY_ADJUST);
  const allowed = warehouseScope(user);
  const rows = (await listBlends({ companyId: user.activeCompany.id })).filter((r) => !allowed || allowed.includes(r.warehouseId));
  const total = (pick: (r: BlendRow) => Decimal) => rows.reduce((t, r) => t.plus(pick(r)), dec(0));
  const made = total((r) => r.outputKg);
  const revenue = total((r) => r.revenueLocal);
  const profit = total((r) => r.profitLocal);
  const newButton = (label: string) => (
    <Button asChild>
      <Link href="/blending/new" data-testid="blend-new">
        <Plus />
        {label}
      </Link>
    </Button>
  );
  const figures: Array<{ label: string; value: string; hint?: string; tone?: string }> = [
    { label: 'Blended coffee in stock', value: formatQuantityKg(total((r) => r.onHandKg)), hint: showCost ? `${formatMoney(total((r) => r.onHandKg.times(r.costPerKgLocal)), local)} at cost` : undefined },
    { label: 'Blended so far', value: formatQuantityKg(made), hint: `${rows.length} ${rows.length === 1 ? 'blend' : 'blends'}` },
    { label: 'Sold', value: formatQuantityKg(total((r) => r.soldKg)), hint: showCost ? `${formatMoney(revenue, local)} of sales` : undefined },
    ...(showCost
      ? [{ label: 'Profit on blends sold', value: formatMoney(profit, local), hint: revenue.greaterThan(0) ? `${formatPercent(profit.dividedBy(revenue).times(100))} margin` : 'Nothing sold yet', tone: profit.isNegative() ? 'text-red-600' : profit.isZero() ? undefined : 'text-emerald-700' }]
      : []),
  ];

  return (
    <div className="space-y-6">
      <PageHeader
        title="Blend Calculation"
        description="Roasted coffees mixed into a blend of their own: its recipe, its cost per KG, and what it sells for, apart from green and roasted coffee."
        breadcrumbs={[{ label: 'Inventory', href: '/inventory' }, { label: 'Blend Calculation' }]}
        actions={canMake && rows.length > 0 ? newButton('New blend') : null}
      />

      {rows.length === 0 ? (
        <section className="overflow-hidden rounded-2xl bg-forest-950 text-ink-inverse shadow-overlay" data-testid="blend-empty">
          <div className="grid items-center gap-8 bg-[radial-gradient(90%_120%_at_85%_20%,rgba(209,154,43,0.24),transparent_60%)] px-6 py-10 sm:px-10 md:grid-cols-[minmax(0,1fr)_16rem]">
            <div className="max-w-xl space-y-4">
              <h2 className="text-2xl font-semibold leading-tight tracking-tight sm:text-3xl">Make your first blend</h2>
              <p className="text-white/75">
                Choose roasted coffees and give each its share, say 70% Ethiopia and 30% Vietnam. Add the blending expense per KG. The blend becomes a coffee of its own, at its own cost, ready to sell on an invoice.
              </p>
              {canMake ? (
                <Button asChild size="lg" variant="accent" className="bg-gold-300 text-forest-950 hover:bg-gold-200">
                  <Link href="/blending/new" data-testid="blend-new">
                    <Blend />
                    New blend
                  </Link>
                </Button>
              ) : null}
            </div>
            <BlendJar
              grind="BEANS"
              className="mx-auto w-44 md:w-full"
              parts={[
                { key: 'a', label: 'Ethiopia', value: 70, color: blendColor(0) },
                { key: 'b', label: 'Vietnam', value: 30, color: blendColor(1) },
              ]}
            />
          </div>
        </section>
      ) : (
        <>
          <dl className="grid gap-px overflow-hidden rounded-xl border border-line bg-line shadow-card grid-cols-2 xl:grid-cols-4" data-testid="blend-figures">
            {figures.map((f) => (
              <div key={f.label} className="min-w-0 bg-surface px-4 py-4 sm:px-5">
                <dt className="text-xs text-ink-muted">{f.label}</dt>
                <dd className={cn('tnum mt-1.5 text-lg font-semibold tracking-tight sm:text-xl', f.tone ?? 'text-ink')}>{f.value}</dd>
                {f.hint ? <dd className="tnum mt-0.5 text-xs text-ink-subtle">{f.hint}</dd> : null}
              </div>
            ))}
          </dl>

          <ul className="grid gap-5 md:grid-cols-2 xl:grid-cols-3" data-testid="blend-cards">
            {rows.slice(0, 6).map((r) => {
              const parts = partsOf(r);
              const soldPct = r.outputKg.isZero() ? 0 : Math.min(100, r.soldKg.dividedBy(r.outputKg).times(100).toNumber());
              return (
                <li key={r.id} className="min-w-0">
                  <Link href={`/blending/${r.id}`} className="group flex h-full flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-card transition-[box-shadow,transform] duration-200 hover:-translate-y-0.5 hover:shadow-overlay" data-testid="blend-card">
                    <div className="flex items-center gap-4 bg-forest-950 bg-[radial-gradient(110%_120%_at_0%_0%,rgba(209,154,43,0.2),transparent_60%)] px-5 py-4 text-ink-inverse">
                      <BlendJar parts={parts} grind={r.grind} className="w-16 shrink-0" />
                      <div className="min-w-0 flex-1">
                        <h2 className="break-words text-base font-semibold leading-snug">{r.name}</h2>
                        <p className="mt-0.5 text-xs text-white/60">
                          {r.grind === 'POWDER' ? 'Powder' : 'Whole beans'} · {formatDate(r.blendDate)}
                        </p>
                        {showCost ? (
                          <p className="tnum mt-2 text-xl font-semibold leading-none text-gold-200">
                            {formatMoney(r.costPerKgLocal, local)}
                            <span className="ml-1 text-xs font-normal text-white/60">per KG</span>
                          </p>
                        ) : null}
                      </div>
                    </div>
                    <div className="flex flex-1 flex-col gap-4 p-5">
                      <ul className="space-y-1.5 text-sm">
                        {parts.map((p) => (
                          <li key={p.key} className="flex items-start gap-2">
                            <BlendDot color={p.color} className="mt-1.5" />
                            <span className="min-w-0 flex-1 break-words text-ink-muted">{p.label}</span>
                            <span className="tnum font-semibold text-ink">{p.value}%</span>
                          </li>
                        ))}
                      </ul>
                      <div className="mt-auto space-y-2">
                        <div className="h-1.5 overflow-hidden rounded-full bg-surface-sunken" role="img" aria-label={`${soldPct.toFixed(0)}% sold`}>
                          <div className="h-full rounded-full bg-forest-600" style={{ width: `${soldPct}%` }} />
                        </div>
                        <p className="tnum flex flex-wrap justify-between gap-x-3 text-xs text-ink-muted">
                          <span>
                            {formatQuantityKg(r.soldKg)} sold of {formatQuantityKg(r.outputKg)}
                          </span>
                          {showCost && !r.revenueLocal.isZero() ? (
                            <span className={cn('font-semibold', r.profitLocal.isNegative() ? 'text-red-600' : 'text-emerald-700')}>{formatMoney(r.profitLocal, local)} profit</span>
                          ) : (
                            <span className="font-semibold text-ink">{formatQuantityKg(r.onHandKg)} left</span>
                          )}
                        </p>
                      </div>
                    </div>
                  </Link>
                </li>
              );
            })}
            {canMake && rows.length < 3 ? (
              <li className="min-w-0">
                <Link
                  href="/blending/new"
                  className="group flex h-full min-h-48 flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-line-strong p-6 text-center transition-colors hover:border-gold-500 hover:bg-surface"
                >
                  <span className="grid size-11 place-items-center rounded-full bg-forest-950 text-gold-200 transition-transform duration-200 group-hover:scale-105">
                    <Plus className="size-5" aria-hidden />
                  </span>
                  <span className="text-sm font-semibold text-ink">Make another blend</span>
                </Link>
              </li>
            ) : null}
          </ul>

          <TableWrap>
            <Table data-testid="blend-table">
              <THead>
                <TR>
                  <TH>Blend</TH>
                  <TH>Recipe</TH>
                  <TH className="text-right">KG made</TH>
                  {showCost ? <TH className="text-right">Coffee / KG</TH> : null}
                  {showCost ? <TH className="text-right">Expense / KG</TH> : null}
                  {showCost ? <TH className="text-right">Cost / KG</TH> : null}
                  <TH className="text-right">Sold</TH>
                  <TH className="text-right">Left</TH>
                  {showCost ? <TH className="text-right">Profit</TH> : null}
                </TR>
              </THead>
              <TBody>
                {rows.map((r) => (
                  <TR key={r.id}>
                    <TD>
                      <Link href={`/blending/${r.id}`} className="font-medium text-gold-700 hover:underline">
                        {r.name}
                      </Link>
                      <span className="block text-xs text-ink-subtle">
                        {r.grind === 'POWDER' ? 'Powder' : 'Whole beans'}, {formatDate(r.blendDate)}
                      </span>
                    </TD>
                    <TD>
                      <div className="w-56 whitespace-normal">
                        <BlendBar parts={partsOf(r)} label={`Recipe of ${r.name}`} className="h-2" />
                        <span className="mt-1.5 block text-xs text-ink-muted">{r.coffees.map((c) => `${c.sharePct.toString()}% ${beanName(c.itemName)}`).join(', ')}</span>
                      </div>
                    </TD>
                    <TD className="tnum text-right">
                      {formatQuantityKg(r.outputKg)}
                      {r.lossKg.isZero() ? null : <span className="block text-xs text-ink-subtle">{formatQuantityKg(r.lossKg)} lost</span>}
                    </TD>
                    {showCost ? <TD className="tnum text-right">{formatMoney(perKg(r, r.coffeeCostLocal), local)}</TD> : null}
                    {showCost ? <TD className="tnum text-right">{formatMoney(perKg(r, r.chargesLocal), local)}</TD> : null}
                    {showCost ? <TD className="tnum text-right font-semibold">{formatMoney(r.costPerKgLocal, local)}</TD> : null}
                    <TD className="tnum text-right">{formatQuantityKg(r.soldKg)}</TD>
                    <TD className="tnum text-right">{formatQuantityKg(r.onHandKg)}</TD>
                    {showCost ? <TD className={cn('tnum text-right', r.profitLocal.isNegative() && 'text-red-600')}>{r.revenueLocal.isZero() ? '—' : formatMoney(r.profitLocal, local)}</TD> : null}
                  </TR>
                ))}
              </TBody>
            </Table>
          </TableWrap>
        </>
      )}
    </div>
  );
}
