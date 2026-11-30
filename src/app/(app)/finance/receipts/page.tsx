import type { Metadata } from 'next';
import Link from 'next/link';
import { Plus } from 'lucide-react';
import { requirePageAccess, can } from '@/lib/auth/guards';
import { PERMISSIONS, TRANSACTION_STATUS_META, PAYMENT_METHOD_LABELS, VISIBLE_DOCUMENT_STATUSES } from '@/lib/constants';
import { prisma } from '@/lib/db';
import { formatMoney, formatDate, formatRate } from '@/lib/format';
import { equivalentText } from '@/lib/dual-currency';
import { getWarehouseLabels } from '@/lib/services/stock';
import { PageHeader } from '@/components/shared/page-header';
import { Button } from '@/components/ui/button';
import { VoucherTable, type VoucherRow } from '@/components/shared/voucher-table';
import { EmptyAction } from '@/components/shared/empty-action';
import { settledThrough } from '@/lib/ledger-target';
import { receiptScopeWhere } from '@/lib/auth/scope';
import { sellsInLocalCurrencyOnly } from '@/lib/company-currencies';

export const metadata: Metadata = { title: 'Receipts' };
export const dynamic = 'force-dynamic';

export default async function ReceiptsPage() {
  const user = await requirePageAccess(PERMISSIONS.RECEIPTS_VIEW);
  const companyId = user.activeCompany.id;

  const [receipts, warehouses] = await Promise.all([
    prisma.receipt.findMany({
      where: { companyId, status: { in: [...VISIBLE_DOCUMENT_STATUSES] }, ...receiptScopeWhere(user) },
      orderBy: [{ receiptDate: 'desc' }, { receiptNumber: 'desc' }],
      include: {
        customer: { select: { customerName: true } },
        cashBankAccount: { select: { name: true } },
        ledgerAccount: { select: { name: true } },
        ledgerAgent: { select: { agentName: true } },
        allocations: { select: { id: true } },
      },
    }),
    getWarehouseLabels(companyId),
  ]);

  // Morocco and Pakistan receive in their own money: no rate, no dollar figure on a receipt.
  const local = user.activeCompany.localCurrency;
  const localOnly = sellsInLocalCurrencyOnly(local);
  const rows: VoucherRow[] = receipts.map((r) => ({
    id: r.id,
    number: r.receiptNumber,
    date: formatDate(r.receiptDate),
    dateSort: r.receiptDate.getTime(),
    party: r.customer.customerName,
    account: settledThrough(r, 'Cheques on hand'),
    method: PAYMENT_METHOD_LABELS[r.paymentMethod] ?? r.paymentMethod,
    currency: r.currency,
    amount: formatMoney(r.amount, r.currency),
    amountSort: Number(localOnly ? r.amountLocal : r.amountUsd),
    amountUsd: formatMoney(r.amountUsd, 'USD'),
    amountEquivalent:
      localOnly && r.currency === local
        ? null
        : equivalentText({ amount: r.amount, currency: r.currency, localCurrency: local, amountUsd: r.amountUsd, amountLocal: r.amountLocal, rateLocalPerUsd: r.rateLocalPerUsd }),
    rate: r.currency === 'USD' || (localOnly && r.currency === local) ? '—' : formatRate(r.rateToUsd),
    reference: r.reference,
    allocationCount: r.allocations.length,
    status: r.status,
    warehouseNames: warehouses.byReceipt.get(r.id) ?? '',
  }));

  return (
    <div className="space-y-6">
      <PageHeader
        title="Receipts"
        description={
          localOnly
            ? `Money in from customers, in ${local}.`
            : 'Money in from customers. Each voucher keeps the exchange rate it was agreed at, permanently.'
        }
        breadcrumbs={[{ label: 'Finance' }, { label: 'Receipts' }]}
        actions={
          can(user, PERMISSIONS.RECEIPTS_CREATE) ? (
            <Button asChild>
              <Link href="/finance/receipts/new">
                <Plus />
                <span className="hidden sm:inline">New receipt</span>
                <span className="sm:hidden">New</span>
              </Link>
            </Button>
          ) : undefined
        }
      />
      <VoucherTable
        emptyAction={
          can(user, PERMISSIONS.RECEIPTS_CREATE) ? (
            <EmptyAction href="/finance/receipts/new" label="Record a receipt" />
          ) : undefined
        }
        rows={rows}
        basePath="/finance/receipts"
        kind="receipt"
        hideRate={localOnly}
        canPost={can(user, PERMISSIONS.RECEIPTS_POST)}
        canDelete={can(user, PERMISSIONS.RECEIPTS_DELETE)}
        partyLabel="Customer"
        statusMeta={TRANSACTION_STATUS_META}
        emptyTitle="No receipts yet"
        emptyDescription="Record a customer payment to reduce their outstanding balance."
      />
    </div>
  );
}
