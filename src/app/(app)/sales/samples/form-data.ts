import { can } from '@/lib/auth/guards';
import { customerScopeWhere, warehouseScope } from '@/lib/auth/scope';
import type { SessionUser } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/constants';
import { prisma } from '@/lib/db';
import { getSellableStock } from '@/lib/services/stock';
import { getBatchCostingIndex } from '@/lib/services/landed-cost';
import { formatQuantityKg } from '@/lib/format';
import type { SampleStockChoice } from '@/app/(app)/sales/samples/new/sample-form';

/**
 * What the sample form chooses from: customers, coffee in stock and the
 * accounts money is taken into. When a sample is corrected, its own KG count
 * as available again — they go back to the batch before leaving as corrected.
 */
export async function loadSampleFormData(user: SessionUser, own?: { batchId: string; warehouseId: string; quantityKg: string; customerId: string }) {
  const companyId = user.activeCompany.id;
  const local = user.activeCompany.localCurrency;
  const showCost = can(user, PERMISSIONS.PURCHASE_COST_VIEW);
  const allowed = warehouseScope(user);
  const [customers, stock, cashAccounts] = await Promise.all([
    prisma.customer.findMany({
      where: { companyId, OR: [{ status: 'ACTIVE', ...customerScopeWhere(user) }, ...(own ? [{ id: own.customerId }] : [])] },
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
  const mine = own ? stock.find((s) => s.batchId === own.batchId && s.warehouseId === own.warehouseId) : undefined;
  if (mine && own) mine.availableKg = mine.availableKg.plus(own.quantityKg);
  const costs = showCost && stock.length ? await getBatchCostingIndex({ companyId, batchIds: [...new Set(stock.map((s) => s.batchId))] }) : null;
  return {
    customers: customers.map((c) => ({ value: c.id, label: c.customerName, hint: c.primaryCurrency, keywords: c.customerCode })),
    cashAccounts: cashAccounts.map((a) => ({ id: a.id, name: a.name })),
    stock: stock.map((s): SampleStockChoice => {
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
    }),
  };
}
