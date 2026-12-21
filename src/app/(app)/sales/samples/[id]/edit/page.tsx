import type { Metadata } from 'next';
import { notFound, redirect } from 'next/navigation';
import { requirePageAccess, can } from '@/lib/auth/guards';
import { PERMISSIONS } from '@/lib/constants';
import { prisma } from '@/lib/db';
import { companyToday, toDateInputValue } from '@/lib/format';
import { PageHeader } from '@/components/shared/page-header';
import { SampleForm } from '@/app/(app)/sales/samples/new/sample-form';
import { loadSampleFormData } from '@/app/(app)/sales/samples/form-data';

export const metadata: Metadata = { title: 'Edit Sample' };
export const dynamic = 'force-dynamic';

/** Correct a sample (client, 21 Dec: everything editable), under the same number. */
export default async function EditSamplePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await requirePageAccess(PERMISSIONS.SALES_EDIT);
  const s = await prisma.sampleIssue.findFirst({ where: { id, companyId: user.activeCompany.id }, include: { batch: { select: { item: { select: { form: true } } } } } });
  if (!s) notFound();
  if (s.status !== 'POSTED') redirect(`/sales/samples/${id}`);
  const { customers, stock, cashAccounts } = await loadSampleFormData(user, { batchId: s.batchId, warehouseId: s.warehouseId, quantityKg: s.quantityKg.toString(), customerId: s.customerId });

  return (
    <div className="space-y-6">
      <PageHeader
        title={`Edit ${s.sampleNumber}`}
        description="Correct the sample. The KG go back to the batch and the entry is taken back, then it is posted again as corrected under the same number."
        breadcrumbs={[{ label: 'Sales', href: '/sales' }, { label: 'Sampling Expense', href: '/sales/samples' }, { label: s.sampleNumber, href: `/sales/samples/${id}` }, { label: 'Edit' }]}
      />
      <SampleForm
        today={toDateInputValue(companyToday(user.activeCompany.timezone))}
        currency={user.activeCompany.localCurrency}
        canCreateCustomer={can(user, PERMISSIONS.CUSTOMERS_CREATE)}
        customers={customers}
        cashAccounts={cashAccounts}
        stock={stock}
        edit={{
          id: s.id,
          customerId: s.customerId,
          date: toDateInputValue(s.sampleDate),
          warehouseId: s.warehouseId,
          form: s.batch.item.form === 'ROASTED' ? 'ROASTED' : 'GREEN',
          choice: `${s.batchId}:${s.warehouseId}`,
          kg: s.quantityKg.toString(),
          received: s.receivedAmount.toFixed(2),
          accountId: s.cashBankAccountId ?? '',
          notes: s.notes ?? '',
        }}
      />
    </div>
  );
}
