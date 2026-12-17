import type { Metadata } from 'next';
import { requirePageAccess, can } from '@/lib/auth/guards';
import { customerScopeWhere, warehouseScope } from '@/lib/auth/scope';
import { PERMISSIONS } from '@/lib/constants';
import { prisma } from '@/lib/db';
import { getSellableStock } from '@/lib/services/stock';
import { getBatchCostingIndex } from '@/lib/services/landed-cost';
import { companyToday, formatQuantityKg, toDateInputValue } from '@/lib/format';
import { PageHeader } from '@/components/shared/page-header';
import { EmptyState } from '@/components/ui/feedback';
import { SampleForm } from '@/app/(app)/sales/samples/new/sample-form';

export const metadata: Metadata = { title: 'New Sample' };
export const dynamic = 'force-dynamic';

export default async function NewSamplePage() {
  const user = await requirePageAccess(PERMISSIONS.SALES_CREATE);
  const companyId = user.activeCompany.id;
  const local = user.activeCompany.localCurrency;
  const showCost = can(user, PERMISSIONS.PURCHASE_COST_VIEW);
  const allowed = warehouseScope(user);
  const [customers, stock, cashAccounts] = await Promise.all([
    prisma.customer.findMany({
      where: { companyId, status: 'ACTIVE', ...customerScopeWhere(user) },
      orderBy: { customerName: 'asc' },
      select: { id: true, customerName: true, customerCode: true, primaryCurrency: true },
    }),
    getSellableStock(companyId).then((rows) => (allowed ? rows.filter((r) => allowed.includes(r.warehouseId)) : rows)),
    // Money for a sample is taken in the company's own currency.
    prisma.cashBankAccount.findMany({
      where: { companyId, status: 'ACTIVE', currency: local },
      orderBy: [{ accountType: 'asc' }, { name: 'asc' }],
      select: { id: true, name: true },
    }),
  ]);
  const costs = showCost && stock.length ? await getBatchCostingIndex({ companyId, batchIds: [...new Set(stock.map((s) => s.batchId))] }) : null;

  return (
    <div className="space-y-6">
      <PageHeader
        title="New Sample"
        description="Coffee given to a customer as a sample leaves the batch at its landed cost, charged to Sampling Expense. Anything the customer paid for it is recorded against the same sample."
        breadcrumbs={[{ label: 'Sales', href: '/sales' }, { label: 'Sampling Expense', href: '/sales/samples' }, { label: 'New' }]}
      />
      {stock.length === 0 ? (
        <EmptyState title="No coffee in stock" description="A sample comes out of a batch with KG available in a warehouse." />
      ) : (
        <SampleForm
          today={toDateInputValue(companyToday(user.activeCompany.timezone))}
          currency={local}
          canCreateCustomer={can(user, PERMISSIONS.CUSTOMERS_CREATE)}
          customers={customers.map((c) => ({ value: c.id, label: c.customerName, hint: c.primaryCurrency, keywords: c.customerCode }))}
          cashAccounts={cashAccounts.map((a) => ({ id: a.id, name: a.name }))}
          stock={stock.map((s) => {
            const cost = costs?.get(s.batchId) ?? null;
            return {
              value: `${s.batchId}:${s.warehouseId}`,
              batchId: s.batchId,
              warehouseId: s.warehouseId,
              warehouseName: s.warehouseName,
              form: s.itemForm,
              label: `${s.batchNumber} · ${s.itemName}`,
              hint: `${s.contractReference} · ${formatQuantityKg(s.availableKg)} available · Lot ${s.lotNumber}`,
              keywords: `${s.contractReference} ${s.itemCode} ${s.lotNumber} ${s.containerNumber ?? ''}`,
              availableKg: s.availableKg.toString(),
              perKgLocal: cost ? cost.landedPerKgLocal.toString() : null,
            };
          })}
        />
      )}
    </div>
  );
}
