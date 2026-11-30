import type { Metadata } from 'next';
import { requirePageAccess, can } from '@/lib/auth/guards';
import { PERMISSIONS } from '@/lib/constants';
import { getReceivables, summariseAgeing, AGEING_LABELS } from '@/lib/services/receivables';
import { getInvoicePoRates } from '@/lib/services/invoice-po-rate';
import { toMoney } from '@/lib/money';
import { getWarehouseLabels } from '@/lib/services/stock';
import { formatMoney, formatDate, daysUntil, companyToday } from '@/lib/format';
import { PageHeader } from '@/components/shared/page-header';
import { StatCard } from '@/components/shared/stat-card';
import { AgeingClient, type AgeingRow } from '@/app/(app)/finance/receivables/ageing-client';

export const metadata: Metadata = { title: 'Receivables' };
export const dynamic = 'force-dynamic';

export default async function ReceivablesPage() {
  const user = await requirePageAccess(PERMISSIONS.RECEIVABLES_VIEW);
  const companyDay = companyToday(user.activeCompany.timezone);
  const [owed, warehouses] = await Promise.all([
    getReceivables({ companyId: user.activeCompany.id, onlyOutstanding: true }),
    getWarehouseLabels(user.activeCompany.id),
  ]);
  /*
   * An invoice in the company's own money states its dollars at the rate of
   * the purchase orders whose coffee it sold, so what a customer owes in
   * dollars follows those orders as their rate is edited. The amount owed —
   * in the invoice's own money — never moves.
   */
  const poRates = await getInvoicePoRates({ companyId: user.activeCompany.id, invoiceIds: owed.map((r) => r.invoiceId) });
  const receivables = owed.map((r) => {
    const rate = poRates.get(r.invoiceId);
    return rate ? { ...r, outstandingAmountUsd: toMoney(r.outstandingAmount.dividedBy(rate)) } : r;
  });
  const ageing = summariseAgeing(receivables);

  const rows: AgeingRow[] = receivables.map((r) => {
    const days = daysUntil(r.dueDate, companyDay);
    return {
      id: r.invoiceId,
      documentNumber: r.invoiceNumber,
      documentHref: `/sales/${r.invoiceId}`,
      date: formatDate(r.invoiceDate),
      dateSort: r.invoiceDate.getTime(),
      dueDate: formatDate(r.dueDate),
      dueDateSort: r.dueDate?.getTime() ?? 0,
      party: r.customerName,
      partyHref: `/ledgers/customers/${r.customerId}`,
      job: r.shipmentNumber,
      eta: formatDate(r.etaDate),
      currency: r.currency,
      original: formatMoney(r.originalAmount, r.currency),
      paid: formatMoney(r.paidAmount, r.currency),
      outstanding: formatMoney(r.outstandingAmount, r.currency),
      outstandingSort: Number(r.outstandingAmountUsd),
      outstandingUsd: formatMoney(r.outstandingAmountUsd, 'USD'),
      bucket: r.bucket,
      daysOverdue: days !== null && days < 0 ? Math.abs(days) : 0,
      warehouseNames: warehouses.byInvoice.get(r.invoiceId) ?? '',
      status: r.status,
    };
  });

  // In the company's own currency — the figure the Customer Ledger and the
  // dashboard show — each invoice at its own amount (a foreign-currency
  // invoice at its own rate). Never a dollar total.
  const local = user.activeCompany.localCurrency;
  const localOf = (r: (typeof owed)[number]) => (r.currency === local ? r.outstandingAmount : r.outstandingAmountUsd.times(r.rateLocalPerUsd));
  const bucketLocal = new Map<string, ReturnType<typeof toMoney>>();
  for (const r of owed) bucketLocal.set(r.bucket, toMoney((bucketLocal.get(r.bucket) ?? toMoney(0)).plus(localOf(r))));
  const total = toMoney(owed.reduce((a, r) => a.plus(localOf(r)), toMoney(0)));
  const overdue = toMoney(owed.filter((r) => r.bucket !== 'CURRENT').reduce((a, r) => a.plus(localOf(r)), toMoney(0)));

  return (
    <div className="space-y-6">
      <PageHeader
        title="Receivables"
        description="What customers owe, and how long it has been owed."
        breadcrumbs={[{ label: 'Finance' }, { label: 'Receivables' }]}
      />

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-6">
        <StatCard label="Total outstanding" value={formatMoney(total, local)} />
        <StatCard label="Overdue" value={formatMoney(overdue, local)} tone={overdue.greaterThan(0) ? 'negative' : 'default'} />
        {ageing.map((bucket) => (
          <StatCard key={bucket.bucket} label={AGEING_LABELS[bucket.bucket]} value={formatMoney(bucketLocal.get(bucket.bucket) ?? 0, local)} />
        ))}
      </div>

      <AgeingClient
        exportHref="/api/export/receivables"
        rows={rows}
        partyLabel="Customer"
        documentLabel="Invoice"
        canExport={can(user, PERMISSIONS.REPORTS_EXPORT)}
        showEta
      />
    </div>
  );
}
