import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Copy, Pencil, ShoppingCart } from 'lucide-react';
import { requirePageAccess, can } from '@/lib/auth/guards';
import { getCurrentUser } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/constants';
import { prisma } from '@/lib/db';
import { dec, type Decimal } from '@/lib/money';
import { getBlend } from '@/lib/services/blending';
import { formatDate, formatDateTime, formatMoney, formatPercent, formatQuantityKg } from '@/lib/format';
import { cn } from '@/lib/utils';
import { PageHeader } from '@/components/shared/page-header';
import { DetailRow } from '@/components/shared/stat-card';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Table, TableWrap, TBody, TD, TFoot, TH, THead, TR } from '@/components/ui/table';
import { AttachmentPanel } from '@/components/attachments/attachment-panel';
import { loadAttachments } from '@/components/attachments/load';
import { BLEND_EXPENSE_COLOR, beanName, blendColor } from '@/components/blending/blend-colors';
import { BlendBar, BlendDot, BlendJar } from '@/components/blending/blend-visuals';
import { BlendDeleteButton } from '@/app/(app)/blending/blend-delete';

export const dynamic = 'force-dynamic';

const HISTORY_LABELS: Record<string, string> = { BLEND_CREATED: 'Blend made', BLEND_EDITED: 'Corrected' };

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const { id } = await params;
  // Only this company's record, and only for someone signed in.
  const viewer = await getCurrentUser();
  const row = viewer ? await prisma.blendBatch.findFirst({ where: { id, companyId: viewer.activeCompany.id }, select: { name: true } }) : null;
  return { title: row?.name ?? 'Blend' };
}

export default async function BlendPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await requirePageAccess(PERMISSIONS.INVENTORY_VIEW);
  const companyId = user.activeCompany.id;
  const local = user.activeCompany.localCurrency;
  const showCost = can(user, PERMISSIONS.PURCHASE_COST_VIEW);
  const canAdjust = can(user, PERMISSIONS.INVENTORY_ADJUST);
  const b = await getBlend(companyId, id);
  if (!b) notFound();
  const attachments = can(user, PERMISSIONS.ATTACHMENTS_VIEW) ? await loadAttachments(companyId, 'BlendBatch', id) : [];

  const money = (v: Decimal) => formatMoney(v, local);
  const perKg = (v: Decimal) => (b.outputKg.isZero() ? dec(0) : v.dividedBy(b.outputKg));
  const coffees = b.coffees.map((c, i) => ({ ...c, key: `${c.batchId}:${c.warehouseId}`, name: beanName(c.itemName), color: blendColor(i) }));
  const margin = b.revenueLocal.greaterThan(0) ? b.profitLocal.dividedBy(b.revenueLocal).times(100) : null;
  const movedKg = b.outputKg.minus(b.soldKg).minus(b.onHandKg);

  return (
    <div className="space-y-6">
      <PageHeader
        title={b.name}
        description={`${b.grind === 'POWDER' ? 'Powder' : 'Whole beans'}, blended ${formatDate(b.blendDate)}. Sold as “${b.itemName}”.`}
        breadcrumbs={[{ label: 'Inventory', href: '/inventory' }, { label: 'Blend Calculation', href: '/blending' }, { label: b.name }]}
        actions={
          <>
            {canAdjust ? (
              <>
                <Button asChild variant="outline">
                  <Link href={`/blending/new?from=${id}`} data-testid="blend-again">
                    <Copy />
                    Make again
                  </Link>
                </Button>
                <Button asChild variant="outline">
                  <Link href={`/blending/${id}/edit`} data-testid="blend-edit">
                    <Pencil />
                    Edit
                  </Link>
                </Button>
                <BlendDeleteButton id={id} name={b.name} />
              </>
            ) : null}
            {can(user, PERMISSIONS.SALES_CREATE) && b.onHandKg.greaterThan(0) ? (
              <Button asChild>
                <Link href="/sales/new">
                  <ShoppingCart />
                  Sell on an invoice
                </Link>
              </Button>
            ) : null}
          </>
        }
      />

      <section className="overflow-hidden rounded-2xl bg-forest-950 text-ink-inverse shadow-overlay" data-testid="blend-hero">
        <div className="grid items-center gap-8 bg-[radial-gradient(80%_140%_at_12%_0%,rgba(209,154,43,0.24),transparent_60%)] p-6 sm:p-8 md:grid-cols-[11rem_minmax(0,1fr)] xl:grid-cols-[12rem_minmax(0,1fr)_minmax(0,1fr)]">
          <BlendJar grind={b.grind} className="mx-auto w-40 md:w-full" parts={coffees.map((c) => ({ key: c.key, label: c.name, value: c.sharePct.toNumber(), color: c.color }))} />
          <ul className="space-y-4">
            {coffees.map((c) => (
              <li key={c.key} className="flex items-start gap-3">
                <BlendDot color={c.color} className="mt-2.5 size-3" />
                <div className="min-w-0 flex-1">
                  <p className="tnum text-2xl font-semibold leading-tight">{c.sharePct.toString()}%</p>
                  <p className="break-words text-sm text-white/75">
                    {c.name}, {formatQuantityKg(c.quantityKg)}
                  </p>
                </div>
              </li>
            ))}
          </ul>
          {showCost ? (
            <div className="md:col-span-2 xl:col-span-1">
              <p className="text-sm text-white/70">Cost of one KG</p>
              <p className="tnum mt-1 text-4xl font-semibold leading-none tracking-tight text-gold-200" data-testid="blend-cost-per-kg">
                {money(b.costPerKgLocal)}
              </p>
              <BlendBar
                dark
                className="mt-5"
                label="What the cost of one KG is made of"
                parts={[
                  ...coffees.map((c) => ({ key: c.key, label: c.name, value: c.costLocal.toNumber(), color: c.color, detail: `${money(perKg(c.costLocal))} per KG` })),
                  { key: 'expense', label: 'Blending expense', value: b.chargesLocal.toNumber(), color: BLEND_EXPENSE_COLOR, detail: `${money(perKg(b.chargesLocal))} per KG` },
                ]}
              />
              <p className="mt-3 text-sm text-white/70">
                {money(perKg(b.coffeeCostLocal))} of roasted coffee and {money(perKg(b.chargesLocal))} of blending in every KG
              </p>
            </div>
          ) : null}
        </div>
      </section>

      <div className="grid gap-6 xl:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
        <Card>
          <CardHeader>
            <CardTitle>How the cost is made</CardTitle>
            <CardDescription>Each roasted coffee at its own roasted cost per KG, plus the blending expense, over the KG that came out.</CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            <TableWrap>
              <Table className="min-w-0" data-testid="blend-costing">
                <THead>
                  <TR>
                    <TH>Roasted coffee</TH>
                    <TH className="hidden text-right sm:table-cell">Share</TH>
                    <TH className={cn('text-right', showCost && 'hidden sm:table-cell')}>KG</TH>
                    {showCost ? <TH className="hidden text-right sm:table-cell">Cost per KG</TH> : null}
                    {showCost ? <TH className="text-right">Cost</TH> : null}
                  </TR>
                </THead>
                <TBody>
                  {coffees.map((c) => (
                    <TR key={c.key}>
                      <TD className="whitespace-normal">
                        <span className="flex items-start gap-2">
                          <BlendDot color={c.color} className="mt-1.5" />
                          <span className="min-w-0">
                            <Link href={c.roastingId ? `/roasting/${c.roastingId}` : `/inventory/batches/${c.batchId}`} className="font-medium text-gold-700 hover:underline">
                              {c.name}
                            </Link>
                            <span className="tnum block text-xs text-ink sm:hidden">
                              {c.sharePct.toString()}%, {formatQuantityKg(c.quantityKg)}
                              {showCost ? ` × ${money(c.costPerKgLocal)}` : ''}
                            </span>
                            <span className="block text-xs text-ink-subtle">
                              Roasted batch {c.batchNumber}, {c.warehouseName}
                            </span>
                          </span>
                        </span>
                      </TD>
                      <TD className="tnum hidden text-right sm:table-cell">{c.sharePct.toString()}%</TD>
                      <TD className={cn('tnum whitespace-nowrap text-right', showCost && 'hidden sm:table-cell')}>{formatQuantityKg(c.quantityKg)}</TD>
                      {showCost ? <TD className="tnum hidden whitespace-nowrap text-right sm:table-cell">{money(c.costPerKgLocal)}</TD> : null}
                      {showCost ? <TD className="tnum whitespace-nowrap text-right">{money(c.costLocal)}</TD> : null}
                    </TR>
                  ))}
                  {showCost
                    ? b.charges.map((c, i) => (
                        <TR key={c.id}>
                          <TD className="whitespace-normal">
                            <span className="flex items-start gap-2">
                              <BlendDot color={BLEND_EXPENSE_COLOR} className="mt-1.5" />
                              <span className="min-w-0">
                                <Link href={`/finance/expenses/${c.id}`} className="font-medium text-gold-700 hover:underline">
                                  {(c.description ?? 'Blending expense').split(' — ')[0]}
                                </Link>
                                <span className="block text-xs text-ink-subtle">
                                  {c.cashBankAccount ? `Paid from ${c.cashBankAccount.name}` : c.vendor ? `Owed to ${c.vendor.vendorName}` : 'Not paid yet'}
                                  {c.reference ? ` · Bill ${c.reference}` : ''}
                                </span>
                              </span>
                            </span>
                          </TD>
                          <TD className="hidden sm:table-cell" />
                          <TD className="tnum hidden whitespace-nowrap text-right sm:table-cell">{i === 0 && b.ratePerKg ? formatQuantityKg(b.inputKg) : ''}</TD>
                          <TD className="tnum hidden whitespace-nowrap text-right sm:table-cell">{i === 0 && b.ratePerKg ? money(b.ratePerKg) : ''}</TD>
                          <TD className="tnum whitespace-nowrap text-right">{formatMoney(c.amount, c.currency)}</TD>
                        </TR>
                      ))
                    : null}
                </TBody>
                <TFoot>
                  <tr>
                    <TD>
                      The blend
                      {b.lossKg.isZero() ? null : <span className="block text-xs font-normal text-ink-subtle">{formatQuantityKg(b.lossKg)} lost in blending</span>}
                    </TD>
                    <TD className="tnum hidden text-right sm:table-cell">100%</TD>
                    <TD className={cn('tnum whitespace-nowrap text-right', showCost && 'hidden sm:table-cell')}>{formatQuantityKg(b.outputKg)}</TD>
                    {showCost ? <TD className="tnum hidden whitespace-nowrap text-right sm:table-cell">{money(b.costPerKgLocal)}</TD> : null}
                    {showCost ? (
                      <TD className="tnum whitespace-nowrap text-right" data-testid="blend-cost-total">
                        {money(b.costLocal)}
                      </TD>
                    ) : null}
                  </tr>
                </TFoot>
              </Table>
            </TableWrap>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Sold and left</CardTitle>
            <CardDescription>This blend alone, apart from green and roasted coffee.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            <div className="space-y-2">
              <div className="h-2 overflow-hidden rounded-full bg-surface-sunken" aria-hidden>
                <div className="h-full rounded-full bg-forest-600" style={{ width: `${b.outputKg.isZero() ? 0 : Math.min(100, b.soldKg.dividedBy(b.outputKg).times(100).toNumber())}%` }} />
              </div>
              <dl className="tnum grid grid-cols-2 gap-4" data-testid="blend-stock">
                <div>
                  <dt className="text-xs text-ink-muted">Sold</dt>
                  <dd className="text-lg font-semibold">{formatQuantityKg(b.soldKg)}</dd>
                </div>
                <div className="text-right">
                  <dt className="text-xs text-ink-muted">Left</dt>
                  <dd className="text-lg font-semibold">{formatQuantityKg(b.onHandKg)}</dd>
                </div>
              </dl>
              {movedKg.greaterThan(0) ? <p className="text-xs text-ink-subtle">{formatQuantityKg(movedKg)} given as samples or adjusted</p> : null}
            </div>
            {showCost ? (
              <dl className="border-t border-line pt-3" data-testid="blend-result">
                <DetailRow label="Sales">{money(b.revenueLocal)}</DetailRow>
                <DetailRow label="Cost of the KG sold">{money(b.cogsLocal)}</DetailRow>
                <DetailRow label="Profit">
                  <span className={cn('font-semibold', b.profitLocal.isNegative() ? 'text-red-600' : b.profitLocal.isZero() ? undefined : 'text-emerald-700')}>{money(b.profitLocal)}</span>
                  {margin ? <span className="block text-xs text-ink-subtle">{formatPercent(margin)} margin</span> : null}
                </DetailRow>
                <DetailRow label="Stock left, at cost">{money(b.onHandKg.times(b.costPerKgLocal))}</DetailRow>
              </dl>
            ) : null}
            {b.invoices.length > 0 ? (
              <ul className="space-y-2 border-t border-line pt-3 text-sm" data-testid="blend-invoices">
                {b.invoices.map((l) => (
                  <li key={l.id} className="flex items-start justify-between gap-3">
                    <span className="min-w-0">
                      <Link href={`/sales/${l.salesInvoice.id}`} className="font-medium text-gold-700 hover:underline">
                        {l.salesInvoice.customer.customerName}
                      </Link>
                      <span className="block text-xs text-ink-subtle">
                        Invoice of {formatDate(l.salesInvoice.invoiceDate)}
                        {l.salesInvoice.status === 'DRAFT' ? ' (draft)' : ''}
                      </span>
                    </span>
                    <span className="tnum shrink-0 text-right">
                      {formatQuantityKg(l.quantityKg)}
                      <span className="block text-xs text-ink-subtle">{formatMoney(l.lineTotal, l.salesInvoice.currency)}</span>
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Batch and books</CardTitle>
          </CardHeader>
          <CardContent>
            <dl>
              <DetailRow label="Blend batch">
                {b.blendBatchId ? (
                  <Link href={`/inventory/batches/${b.blendBatchId}`} className="text-gold-700 hover:underline">
                    {b.blendNumber}
                  </Link>
                ) : (
                  b.blendNumber
                )}
              </DetailRow>
              <DetailRow label="Kept in">{b.warehouseName}</DetailRow>
              <DetailRow label="Journal entry">
                {b.journal.length === 0
                  ? '—'
                  : b.journal.map((j) => (
                      <Link key={j.id} href={`/reports/journal?q=${encodeURIComponent(j.entryNumber)}`} className="block text-gold-700 hover:underline">
                        {j.entryNumber}
                      </Link>
                    ))}
              </DetailRow>
              {b.notes ? <DetailRow label="Notes">{b.notes}</DetailRow> : null}
              {b.history.map((h) => (
                <DetailRow key={h.id} label={HISTORY_LABELS[h.action] ?? h.action}>
                  {h.user?.name ?? 'the system'}, {formatDateTime(h.createdAt)}
                </DetailRow>
              ))}
            </dl>
          </CardContent>
        </Card>
        <AttachmentPanel entityType="BlendBatch" entityId={b.id} attachments={attachments} canManage={can(user, PERMISSIONS.ATTACHMENTS_MANAGE)} />
      </div>
    </div>
  );
}
