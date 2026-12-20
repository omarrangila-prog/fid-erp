import type { Metadata } from 'next';
import Link from 'next/link';
import { Flame, Plus } from 'lucide-react';
import { requirePageAccess, can } from '@/lib/auth/guards';
import { PERMISSIONS } from '@/lib/constants';
import { dec } from '@/lib/money';
import { listRoastings, type RoastingRow } from '@/lib/services/roasting';
import { formatDate, formatMoney, formatPercent, formatQuantityKg } from '@/lib/format';
import { PageHeader } from '@/components/shared/page-header';
import { Metric, MetricGrid } from '@/components/shared/stat-card';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/feedback';
import { ROASTING_STATUS } from '@/app/(app)/roasting/status';
import { RoastingDeleteButton } from '@/app/(app)/roasting/[id]/roasting-forms';
import { Table, TableWrap, TBody, TD, TH, THead, TR } from '@/components/ui/table';

export const metadata: Metadata = { title: 'Coffee Roasting' };
export const dynamic = 'force-dynamic';

/**
 * Every roasting batch of the active company: green coffee sent to the
 * roaster, the roasted coffee that came back, and what each KG of it cost.
 */
export default async function RoastingPage({ searchParams }: { searchParams: Promise<{ status?: string }> }) {
  const { status } = await searchParams;
  const user = await requirePageAccess(PERMISSIONS.INVENTORY_VIEW);
  const companyId = user.activeCompany.id;
  const local = user.activeCompany.localCurrency;
  const showCost = can(user, PERMISSIONS.PURCHASE_COST_VIEW);
  const canDelete = can(user, PERMISSIONS.INVENTORY_ADJUST);
  const filter = status === 'IN_ROASTING' || status === 'COMPLETED' || status === 'CANCELLED' ? status : undefined;
  const rows = await listRoastings({ companyId, status: filter });
  const live = rows.filter((r) => r.status !== 'CANCELLED');
  const atRoaster = live.filter((r) => r.status === 'IN_ROASTING');
  const done = live.filter((r) => r.status === 'COMPLETED');
  const sumOf = (list: RoastingRow[], f: (r: RoastingRow) => ReturnType<typeof dec> | null) => list.reduce((t, r) => t.plus(f(r) ?? 0), dec(0));

  return (
    <div className="space-y-6">
      <PageHeader
        title="Coffee Roasting"
        description="Green coffee sent to the roaster and the roasted coffee received back, with the cost of every roasted KG."
        breadcrumbs={[{ label: 'Inventory', href: '/inventory' }, { label: 'Coffee Roasting' }]}
        actions={
          can(user, PERMISSIONS.INVENTORY_ADJUST) ? (
            <Button asChild>
              <Link href="/roasting/new" data-testid="roasting-new">
                <Plus />
                Send to roaster
              </Link>
            </Button>
          ) : null
        }
      />

      <MetricGrid>
        <Metric label="At the roaster" value={`${atRoaster.length} · ${formatQuantityKg(sumOf(atRoaster, (r) => r.inputKg))}`} />
        <Metric label="Roasted (completed)" value={`${done.length} · ${formatQuantityKg(sumOf(done, (r) => r.outputKg))}`} />
        <Metric label="Roasted coffee in stock" value={formatQuantityKg(sumOf(done, (r) => r.roastedOnHandKg))} />
        {showCost ? <Metric label="Roasted cost, completed batches" value={formatMoney(sumOf(done, (r) => r.roastedCostLocal), local)} /> : null}
      </MetricGrid>

      <div className="flex flex-wrap gap-2 text-sm">
        {[
          { key: undefined, label: 'All' },
          { key: 'IN_ROASTING', label: 'At the roaster' },
          { key: 'COMPLETED', label: 'Completed' },
          { key: 'CANCELLED', label: 'Cancelled' },
        ].map((t) => (
          <Link
            key={t.label}
            href={t.key ? `/roasting?status=${t.key}` : '/roasting'}
            className={`rounded-md px-3 py-1 ring-1 ring-inset ${filter === t.key ? 'bg-forest-800 text-white ring-forest-800' : 'ring-line-strong hover:bg-forest-50'}`}
          >
            {t.label}
          </Link>
        ))}
      </div>

      {rows.length === 0 ? (
        <EmptyState
          icon={Flame}
          title="No roasting batches yet"
          description="Send green coffee to the roaster with “Send to roaster”. When the roasted coffee comes back, complete the batch with the weight loss and the roasting bill."
        />
      ) : (
        <Card>
          <CardContent className="p-0">
            <TableWrap>
              <Table data-testid="roasting-table">
                <THead>
                  <TR>
                    <TH>Roasting</TH>
                    <TH>Status</TH>
                    <TH>Dispatched</TH>
                    <TH>Received</TH>
                    <TH>Roaster</TH>
                    <TH>Green batch</TH>
                    <TH>Order</TH>
                    <TH className="text-right">Input</TH>
                    <TH className="text-right">Loss</TH>
                    <TH className="text-right">Roasted</TH>
                    {showCost ? <TH className="text-right">Green cost / KG</TH> : null}
                    {showCost ? <TH className="text-right">Roasting bill</TH> : null}
                    {showCost ? <TH className="text-right">Roasted cost / KG</TH> : null}
                    <TH>Roasted batch</TH>
                    {canDelete ? <TH /> : null}
                  </TR>
                </THead>
                <TBody>
                  {rows.map((r) => (
                    <TR key={r.id}>
                      <TD>
                        <Link href={`/roasting/${r.id}`} className="font-medium text-gold-700 hover:underline">
                          {r.roastingNumber}
                        </Link>
                      </TD>
                      <TD>
                        <Badge tone={ROASTING_STATUS[r.status].tone}>{ROASTING_STATUS[r.status].label}</Badge>
                      </TD>
                      <TD>{formatDate(r.sentDate)}</TD>
                      <TD>{r.completedDate ? formatDate(r.completedDate) : '—'}</TD>
                      <TD>{r.vendorName ?? '—'}</TD>
                      <TD>
                        <Link href={`/inventory/batches/${r.greenBatchId}`} className="hover:underline">
                          {r.greenBatchNumber}
                        </Link>
                        <span className="block text-xs text-ink-subtle">
                          {r.greenItemName} · Lot {r.greenLotNumber} · {r.warehouseName}
                        </span>
                      </TD>
                      <TD>
                        {r.shipmentId ? (
                          <Link href={`/shipments/${r.shipmentId}`} className="hover:underline">
                            {r.orderReference}
                          </Link>
                        ) : (
                          r.orderReference
                        )}
                      </TD>
                      <TD className="text-right tnum">{formatQuantityKg(r.inputKg)}</TD>
                      <TD className="text-right tnum">
                        {r.lossKg ? (
                          <>
                            {formatQuantityKg(r.lossKg.plus(r.abnormalLossKg))}
                            <span className="block text-xs text-ink-subtle">{formatPercent(r.lossPct)}</span>
                          </>
                        ) : (
                          '—'
                        )}
                      </TD>
                      <TD className="text-right tnum">{r.outputKg ? formatQuantityKg(r.outputKg) : '—'}</TD>
                      {showCost ? <TD className="text-right tnum">{formatMoney(r.greenCostPerKgLocal, local)}</TD> : null}
                      {showCost ? (
                        <TD className="text-right tnum">
                          {r.status === 'COMPLETED' ? formatMoney(r.chargesLocal, local) : '—'}
                          {r.roastRatePerKg && r.roastRateCurrency ? <span className="block text-xs text-ink-subtle">{formatMoney(r.roastRatePerKg, r.roastRateCurrency)} per green KG</span> : null}
                        </TD>
                      ) : null}
                      {showCost ? <TD className="text-right tnum font-medium">{r.roastedCostPerKgLocal ? formatMoney(r.roastedCostPerKgLocal, local) : '—'}</TD> : null}
                      <TD>
                        {r.roastedBatchId ? (
                          <Link href={`/inventory/batches/${r.roastedBatchId}`} className="hover:underline">
                            {r.roastedBatchNumber}
                          </Link>
                        ) : (
                          '—'
                        )}
                      </TD>
                      {canDelete ? (
                        <TD className="text-right">
                          <RoastingDeleteButton id={r.id} status={r.status} roastingNumber={r.roastingNumber} compact />
                        </TD>
                      ) : null}
                    </TR>
                  ))}
                </TBody>
              </Table>
            </TableWrap>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
