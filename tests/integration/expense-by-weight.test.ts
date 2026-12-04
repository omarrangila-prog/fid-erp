import { beforeAll, describe, expect, it } from 'vitest';
import { prisma, resetDatabase, getContext, createMasters, getCashAccount, utcDate, receiveEverything } from '../helpers';
import { createPurchaseContract, postPurchaseContract } from '@/lib/services/purchase';
import { createExpense, postExpense, reshareExpenseByWeight } from '@/lib/services/expense';
import { createSalesInvoice, postSalesInvoice } from '@/lib/services/sales';
import { getShipmentProfitability } from '@/lib/services/profitability';
import { restateInventorySplit } from '@/lib/services/inventory-split';
import { reconcile } from '@/lib/services/reconciliation';

/**
 * The client's rule of 5 Dec: every KG carries the same expense, so a
 * shipment 64.49% sold shows 64.49% of its expenses on the coffee sold —
 * ICUL/FID/SCR/004 had three containers of 21,000 / 20,040 / 20,040 KG and
 * an equal share per container put 65.51% on the sold coffee.
 */
let companyId: string;
let userId: string;
let contractId: string;
let bankId: string;
let categoryId: string;
let shipmentId: string;
let batches: Array<{ id: string; orderedQuantityKg: unknown }>;
let warehouseId: string;
let customerId: string;

const expense = (amount: string, allocationMethod?: string) =>
  createExpense(
    {
      companyId, expenseDate: utcDate('2026-09-01'), expenseCategoryId: categoryId, kind: 'SHIPMENT', shipmentId,
      currency: 'MAD', amount, rateToUsd: '10', rateLocalPerUsd: '10', paymentMethod: 'CASH', cashBankAccountId: bankId,
      capitaliseToLandedCost: true, ...(allocationMethod ? { allocationMethod } : {}), description: 'Port charges',
    } as never,
    userId,
  );

beforeAll(async () => {
  await resetDatabase();
  const ctx = await getContext();
  companyId = ctx.morocco.id;
  userId = ctx.admin.id;
  const masters = await createMasters(companyId, { currency: 'MAD' });
  bankId = (await getCashAccount(companyId, 'MAD')).id;
  warehouseId = masters.warehouses[0].id;
  customerId = masters.customer.id;
  const c = await createPurchaseContract(
    {
      companyId, contractDate: utcDate('2026-08-01'), vendorId: masters.vendor.id, currency: 'USD', rateToUsd: '1', rateLocalPerUsd: '10',
      freightAmount: '0', contractReference: 'ICUL/FID/KG/1',
      lines: [
        { itemId: masters.item.id, quantity: '21000', unit: 'KG', unitPrice: '2.00', bagWeightKg: '60', containerNumber: 'KGXU0000001' },
        { itemId: masters.item.id, quantity: '20040', unit: 'KG', unitPrice: '2.00', bagWeightKg: '60', containerNumber: 'KGXU0000002' },
        { itemId: masters.item.id, quantity: '20040', unit: 'KG', unitPrice: '2.00', bagWeightKg: '60', containerNumber: 'KGXU0000003' },
      ],
    } as never,
    userId,
  );
  contractId = c.id;
  await postPurchaseContract({ id: contractId, companyId, userId });
  batches = await prisma.batch.findMany({ where: { purchaseContractId: contractId }, orderBy: { orderedQuantityKg: 'desc' }, select: { id: true, orderedQuantityKg: true, shipmentId: true } });
  shipmentId = (batches[0] as never as { shipmentId: string }).shipmentId;
  categoryId = (await prisma.expenseCategory.findFirstOrThrow({ where: { companyId, kind: 'SHIPMENT', capitaliseByDefault: true } })).id;
  await receiveEverything({ companyId, purchaseContractId: contractId, warehouseId, userId, receiptDate: utcDate('2026-08-20') });
}, 300_000);

const row = async () => {
  const rows = (await getShipmentProfitability({ companyId })).filter((r) => r.contractId === contractId);
  const t = (pick: (r: (typeof rows)[number]) => unknown) => rows.reduce((s, r) => s + Number(pick(r)), 0);
  return { cap: t((r) => r.capitalisedCostLocal), soldExp: t((r) => r.soldExpenseLocal), sold: t((r) => r.soldQuantityKg), ordered: t((r) => r.purchaseQuantityKg) };
};

describe('every KG carries the same expense', () => {
  it('a new expense is shared by weight unless told otherwise', async () => {
    const e = await expense('61080');
    expect(e.allocationMethod).toBe('BY_WEIGHT');
    await postExpense({ id: e.id, companyId, userId });
    const shares = await prisma.expenseBatchShare.findMany({ where: { expenseId: e.id } });
    // MAD 1 per KG: 21,000 / 20,040 / 20,040.
    expect(shares.map((s) => Number(s.amountUsd) * 10).sort((a, b) => b - a)).toEqual([21_000, 20_040, 20_040]);
  }, 300_000);

  it('an older equal-per-container cost is re-shared by weight, and the sold coffee carries exactly its KG share', async () => {
    const old = await expense('30000', 'PER_CONTAINER');
    await postExpense({ id: old.id, companyId, userId });
    // Sell both small containers (100% and 96.5%), none of the big one.
    for (const [b, kg] of [[batches[1], '20040'], [batches[2], '19347.7']] as const) {
      const inv = await createSalesInvoice(
        { companyId, invoiceDate: utcDate('2026-09-10'), customerId, currency: 'MAD', rateToUsd: '10', rateLocalPerUsd: '10', lines: [{ batchId: b.id, warehouseId, quantity: kg, unit: 'KG' as const, unitPrice: '30' }] } as never,
        userId,
      );
      await postSalesInvoice({ id: inv.id, companyId, userId });
    }
    const before = await row();
    expect(before.soldExp / before.cap).toBeGreaterThan(before.sold / before.ordered + 0.002);

    expect((await reshareExpenseByWeight({ companyId, expenseId: old.id, userId })).changed).toBe(true);
    expect((await reshareExpenseByWeight({ companyId, expenseId: old.id, userId })).changed).toBe(false);
    const after = await row();
    expect(after.cap).toBeCloseTo(91_080, 2);
    expect(after.soldExp).toBeCloseTo((91_080 * after.sold) / after.ordered, 1);
    const reloaded = await prisma.expense.findUniqueOrThrow({ where: { id: old.id } });
    expect(reloaded.status).toBe('POSTED');
    expect(reloaded.expenseNumber).toBe(old.expenseNumber);
    expect(Number(reloaded.amountLocal)).toBe(30_000);
  }, 300_000);

  it('the books, the costing and the reports still agree', async () => {
    await restateInventorySplit({ companyId, userId, trigger: 'a test' });
    const failed = (await reconcile(companyId)).checks.filter((c) => c.group === 'Reports' && !c.passed).map((c) => `${c.label}: ${c.left.value} vs ${c.right.value}`);
    expect(failed).toEqual([]);
  }, 300_000);
});
