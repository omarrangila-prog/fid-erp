import type { Metadata } from 'next';
import Link from 'next/link';
import { Gift, Plus } from 'lucide-react';
import { requirePageAccess, can } from '@/lib/auth/guards';
import { COFFEE_FORM_LABELS, PERMISSIONS } from '@/lib/constants';
import { dec } from '@/lib/money';
import { listSamples, type SampleRow } from '@/lib/services/samples';
import { formatDate, formatMoney, formatQuantityKg } from '@/lib/format';
import { PageHeader } from '@/components/shared/page-header';
import { Metric, MetricGrid } from '@/components/shared/stat-card';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/feedback';
import { Table, TableWrap, TBody, TD, TH, THead, TR } from '@/components/ui/table';

export const metadata: Metadata = { title: 'Sampling Expense' };
export const dynamic = 'force-dynamic';

/**
 * Coffee given to customers as samples: the KG taken out of each batch, what
 * they cost (Sampling Expense on the profit and loss), and what customers paid.
 */
export default async function SamplesPage() {
  const user = await requirePageAccess(PERMISSIONS.SALES_VIEW);
  const local = user.activeCompany.localCurrency;
  const showCost = can(user, PERMISSIONS.PURCHASE_COST_VIEW);
  const rows = await listSamples({ companyId: user.activeCompany.id });
  const posted = rows.filter((r) => r.status === 'POSTED');
  const sumOf = (f: (r: SampleRow) => ReturnType<typeof dec>) => posted.reduce((t, r) => t.plus(f(r)), dec(0));
  const cost = sumOf((r) => r.costLocal);
  const received = sumOf((r) => r.receivedAmount);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Sampling Expense"
        description="Coffee given to customers as samples. Its cost is charged to Sampling Expense on the profit and loss; anything a customer paid is shown on its own line beneath it."
        breadcrumbs={[{ label: 'Sales', href: '/sales' }, { label: 'Sampling Expense' }]}
        actions={
          can(user, PERMISSIONS.SALES_CREATE) ? (
            <Button asChild>
              <Link href="/sales/samples/new" data-testid="samples-new">
                <Plus />
                New
              </Link>
            </Button>
          ) : null
        }
      />

      <MetricGrid>
        <Metric label="Samples" value={`${posted.length} · ${formatQuantityKg(sumOf((r) => r.quantityKg))}`} />
        {showCost ? <Metric label="Sampling Expense" value={formatMoney(cost, local)} /> : null}
        <Metric label="Received from customers" value={formatMoney(received, local)} />
        {showCost ? <Metric label="Net cost of samples" value={formatMoney(cost.minus(received), local)} /> : null}
      </MetricGrid>

      {rows.length === 0 ? (
        <EmptyState icon={Gift} title="No samples yet" description="Record coffee given to a customer as a sample with “New”." />
      ) : (
        <Card>
          <CardContent className="p-0">
            <TableWrap>
              <Table data-testid="samples-table">
                <THead>
                  <TR>
                    <TH>Sample</TH>
                    <TH>Date</TH>
                    <TH>Customer</TH>
                    <TH>Batch</TH>
                    <TH>Warehouse</TH>
                    <TH className="text-right">KG</TH>
                    {showCost ? <TH className="text-right">Cost</TH> : null}
                    <TH className="text-right">Received</TH>
                  </TR>
                </THead>
                <TBody>
                  {rows.map((r) => (
                    <TR key={r.id}>
                      <TD>
                        <Link href={`/sales/samples/${r.id}`} className="font-medium text-gold-700 hover:underline">
                          {r.sampleNumber}
                        </Link>
                        {r.status !== 'POSTED' ? (
                          <Badge tone="neutral" className="ml-2">
                            Deleted
                          </Badge>
                        ) : null}
                      </TD>
                      <TD>{formatDate(r.sampleDate)}</TD>
                      <TD>{r.customerName}</TD>
                      <TD>
                        <Link href={`/inventory/batches/${r.batchId}`} className="hover:underline">
                          {r.batchNumber}
                        </Link>
                        <span className="block text-xs text-ink-subtle">
                          {r.itemName} · {COFFEE_FORM_LABELS[r.itemForm]}
                        </span>
                      </TD>
                      <TD>{r.warehouseName}</TD>
                      <TD className="text-right tnum">{formatQuantityKg(r.quantityKg)}</TD>
                      {showCost ? <TD className="text-right tnum">{formatMoney(r.costLocal, local)}</TD> : null}
                      <TD className="text-right tnum">{formatMoney(r.receivedAmount, local)}</TD>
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
