import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { requirePageAccess, can } from '@/lib/auth/guards';
import { COFFEE_FORM_LABELS, PERMISSIONS } from '@/lib/constants';
import { listSamples } from '@/lib/services/samples';
import { formatDate, formatMoney, formatQuantityKg } from '@/lib/format';
import { PageHeader } from '@/components/shared/page-header';
import { DetailRow } from '@/components/shared/stat-card';
import { DocumentJournal } from '@/components/shared/document-journal';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Pencil } from 'lucide-react';
import { SampleDeleteButton } from '@/app/(app)/sales/samples/[id]/sample-actions';

export const metadata: Metadata = { title: 'Sample' };
export const dynamic = 'force-dynamic';

export default async function SamplePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await requirePageAccess(PERMISSIONS.SALES_VIEW);
  const local = user.activeCompany.localCurrency;
  const showCost = can(user, PERMISSIONS.PURCHASE_COST_VIEW);
  const [s] = await listSamples({ companyId: user.activeCompany.id, id });
  if (!s) notFound();
  const posted = s.status === 'POSTED';

  return (
    <div className="space-y-6">
      <PageHeader
        title={s.sampleNumber}
        description={`Sample to ${s.customerName}`}
        breadcrumbs={[{ label: 'Sales', href: '/sales' }, { label: 'Sampling Expense', href: '/sales/samples' }, { label: s.sampleNumber }]}
        actions={
          posted ? (
            <div className="flex gap-2">
              {can(user, PERMISSIONS.SALES_EDIT) ? (
                <Button asChild variant="outline">
                  <Link href={`/sales/samples/${s.id}/edit`} data-testid="sample-edit">
                    <Pencil />
                    Edit
                  </Link>
                </Button>
              ) : null}
              {can(user, PERMISSIONS.SALES_DELETE) ? <SampleDeleteButton id={s.id} sampleNumber={s.sampleNumber} /> : null}
            </div>
          ) : null
        }
      />
      <Card>
        <CardContent className="pt-4">
          <dl>
            <DetailRow label="Status">{posted ? <Badge tone="success">Posted</Badge> : <Badge tone="neutral">Deleted{s.reversalReason ? ` — ${s.reversalReason}` : ''}</Badge>}</DetailRow>
            <DetailRow label="Date">{formatDate(s.sampleDate)}</DetailRow>
            <DetailRow label="Customer">{s.customerName}</DetailRow>
            <DetailRow label="Warehouse">{s.warehouseName}</DetailRow>
            <DetailRow label="Batch">
              <Link href={`/inventory/batches/${s.batchId}`} className="text-gold-700 hover:underline">
                {s.batchNumber}
              </Link>{' '}
              · {s.itemName} · {COFFEE_FORM_LABELS[s.itemForm]}
            </DetailRow>
            <DetailRow label="Quantity">{formatQuantityKg(s.quantityKg)}</DetailRow>
            {showCost ? <DetailRow label="Batch cost / KG">{formatMoney(s.costPerKgLocal, local)}</DetailRow> : null}
            {showCost ? <DetailRow label="Sampling Expense">{formatMoney(s.costLocal, local)}</DetailRow> : null}
            <DetailRow label="Received from the customer">
              {formatMoney(s.receivedAmount, local)}
              {s.cashBankAccountName ? <span className="block text-xs text-ink-subtle">into {s.cashBankAccountName}</span> : null}
            </DetailRow>
            {showCost ? <DetailRow label="Net cost">{formatMoney(s.costLocal.minus(s.receivedAmount), local)}</DetailRow> : null}
            {s.notes ? <DetailRow label="Notes">{s.notes}</DetailRow> : null}
            <DetailRow label="Recorded by">{s.createdBy}</DetailRow>
          </dl>
        </CardContent>
      </Card>
      {showCost ? <DocumentJournal localCurrency={local} companyId={user.activeCompany.id} sourceType="SAMPLE" sourceId={s.id} /> : null}
    </div>
  );
}
