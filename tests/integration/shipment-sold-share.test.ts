import { beforeAll, describe, expect, it } from 'vitest';
import { prisma, resetDatabase, getContext, createMasters, getCashAccount, utcDate, receiveEverything, editOrderRate } from '../helpers';
import { createPurchaseContract, postPurchaseContract } from '@/lib/services/purchase';
import { createExpense, postExpense } from '@/lib/services/expense';
import { createSalesInvoice, postSalesInvoice, reverseSalesInvoice } from '@/lib/services/sales';
import { getShipmentProfitability, getShipmentExpenseSplit, getOrderSalesProgress } from '@/lib/services/profitability';
import { salesProgress } from '@/lib/shipment-progress';
import { restateInventorySplit } from '@/lib/services/inventory-split';
import { reconcile } from '@/lib/services/reconciliation';

/**
 * The client's worked example of 3 Dec: a shipment 98% sold carries 98% of
 * its shipment expenses into profit and keeps 2% with the stock.
 *
 *   10,000 KG · USD 40,000 · rate 10.00 → MAD 400,000; expenses MAD 100,000
 *   Sold 9,800 KG for MAD 550,000
 *   → purchase cost of sold 392,000 + expenses on sold 98,000 = 490,000
 *   → profit 60,000; remaining 8,000 + 2,000 = 10,000; 490,000 + 10,000 = 500,000
 */
let companyId: string;
let userId: string;
let contractId: string;
let unsoldContractId: string;
let masters: Awaited<ReturnType<typeof createMasters>>;
let batchId: string;

const row = async () => {
  const rows = (await getShipmentProfitability({ companyId })).filter((r) => r.contractId === contractId);
  const t = (pick: (r: (typeof rows)[number]) => unknown) => rows.reduce((s, r) => s + Number(pick(r)), 0);
  return {
    sold: t((r) => r.soldQuantityKg),
    purchase: t((r) => r.goodsCostLocal),
    expenses: t((r) => r.capitalisedCostLocal),
    soldPurchase: t((r) => r.soldPurchaseCostLocal),
    soldExpense: t((r) => r.soldExpenseLocal),
    remainingExpense: t((r) => r.remainingExpenseLocal),
    cogs: t((r) => r.allocatedLandedCostLocal),
    revenue: t((r) => r.salesRevenueLocal),
    profit: t((r) => r.netProfitLocal),
    closing: t((r) => r.closingStockValueLocal),
    landed: t((r) => r.totalLandedCostLocal),
  };
};

async function order(reference: string, container: string) {
  const c = await createPurchaseContract(
    {
      companyId, contractDate: utcDate('2026-06-01'), vendorId: masters.vendor.id, currency: 'USD', rateToUsd: '1', rateLocalPerUsd: '10.00', freightAmount: '0',
      contractReference: reference,
      lines: [{ itemId: masters.item.id, quantity: '10000', unit: 'KG' as const, unitPrice: '4.00', bagWeightKg: '60', containerNumber: container }],
    },
    userId,
  );
  await postPurchaseContract({ id: c.id, companyId, userId });
  return c.id;
}

async function sell(kg: string, price: string, date: string) {
  const inv = await createSalesInvoice(
    { companyId, invoiceDate: utcDate(date), customerId: masters.customer.id, currency: 'MAD', rateToUsd: '10', rateLocalPerUsd: '10', lines: [{ batchId, warehouseId: masters.warehouses[0].id, quantity: kg, unit: 'KG' as const, unitPrice: price }] } as never,
    userId,
  );
  await postSalesInvoice({ id: inv.id, companyId, userId });
  return inv.id;
}

beforeAll(async () => {
  await resetDatabase();
  const ctx = await getContext();
  companyId = ctx.morocco.id;
  userId = ctx.admin.id;
  masters = await createMasters(companyId, { currency: 'MAD' });
  const madBank = await getCashAccount(companyId, 'MAD');
  contractId = await order('ICUL/FID/SOLD-SHARE', 'SOLD0000001');
  unsoldContractId = await order('ICUL/FID/NOT-SOLD', 'SOLD0000002');
  const batch = await prisma.batch.findFirstOrThrow({ where: { purchaseContractId: contractId } });
  batchId = batch.id;
  const category = await prisma.expenseCategory.findFirstOrThrow({ where: { companyId, kind: 'SHIPMENT', capitaliseByDefault: true } });
  // Two categories' worth of charges, MAD 100,000 in all.
  for (const [amount, description] of [['60000', 'Customs'], ['40000', 'Transport']] as const) {
    const e = await createExpense(
      {
        companyId, expenseDate: utcDate('2026-06-10'), expenseCategoryId: category.id, shipmentId: batch.shipmentId, currency: 'MAD', amount,
        rateToUsd: '10', rateLocalPerUsd: '10', kind: 'SHIPMENT', capitaliseToLandedCost: true, paymentMethod: 'CASH', cashBankAccountId: madBank.id, description,
      } as never,
      userId,
    );
    await postExpense({ id: e.id, companyId, userId });
  }
  await receiveEverything({ companyId, purchaseContractId: contractId, warehouseId: masters.warehouses[0].id, userId, receiptDate: utcDate('2026-06-20') });
  // 9,000 KG at 56 + 800 KG at 57.50 = MAD 550,000 for 9,800 KG.
  await sell('9000', '56', '2026-07-01');
  await sell('800', '57.50', '2026-07-02');
}, 300_000);

describe('the client’s example: 98% sold', () => {
  it('recognises 98% of the expenses and keeps 2% with the stock', async () => {
    const r = await row();
    expect(r.sold).toBeCloseTo(9_800, 3);
    expect(r.purchase).toBeCloseTo(400_000, 2);
    expect(r.expenses).toBeCloseTo(100_000, 2);
    expect(r.revenue).toBeCloseTo(550_000, 2);
    expect(r.soldPurchase).toBeCloseTo(392_000, 2);
    expect(r.soldExpense).toBeCloseTo(98_000, 2);
    expect(r.cogs).toBeCloseTo(490_000, 2);
    expect(r.profit).toBeCloseTo(60_000, 2);
    expect(r.purchase - r.soldPurchase).toBeCloseTo(8_000, 2);
    expect(r.remainingExpense).toBeCloseTo(2_000, 2);
    expect(r.closing).toBeCloseTo(10_000, 2);
    expect(r.cogs + r.closing).toBeCloseTo(r.landed, 2);
    expect(r.landed).toBeCloseTo(500_000, 2);
  });

  it('splits each expense category the same way, adding up to the costing', async () => {
    const shipmentIds = (await prisma.shipment.findMany({ where: { purchaseContractId: contractId }, select: { id: true } })).map((s) => s.id);
    const split = await getShipmentExpenseSplit(companyId, shipmentIds);
    const total = split.reduce((t, s) => t + Number(s.totalLocal), 0);
    const sold = split.reduce((t, s) => t + Number(s.soldLocal), 0);
    expect(total).toBeCloseTo(100_000, 2);
    expect(sold).toBeCloseTo(98_000, 2);
    for (const s of split) expect(Number(s.soldLocal) + Number(s.remainingLocal)).toBeCloseTo(Number(s.totalLocal), 2);
  });

  it('shows 98% sold, and the unsold shipment as No Sales Yet', async () => {
    const progress = await getOrderSalesProgress(companyId);
    expect(progress.get(contractId)!.pctLabel).toBe('98.00%');
    expect(progress.get(contractId)!.state).toBe('nearly');
    expect(progress.get(unsoldContractId)!.state).toBe('none');
    // An unsold shipment has no profit and no expense in profit: all its cost is stock-in-transit/stock.
    const unsold = (await getShipmentProfitability({ companyId })).filter((r) => r.contractId === unsoldContractId);
    expect(unsold.reduce((t, r) => t + Number(r.allocatedLandedCostLocal) + Number(r.salesRevenueLocal), 0)).toBe(0);
  });

  it('follows a corrected order rate: 10.00 → 10.30 moves the coffee’s dirhams, not the expenses', async () => {
    await editOrderRate({ companyId, contractId, userId, rateLocalPerUsd: '10.30' });
    const r = await row();
    expect(r.purchase).toBeCloseTo(412_000, 2);
    expect(r.soldPurchase).toBeCloseTo(403_760, 2);
    expect(r.soldExpense).toBeCloseTo(98_000, 2);
    expect(r.profit).toBeCloseTo(550_000 - 403_760 - 98_000, 2);
    expect(r.cogs + r.closing).toBeCloseTo(r.landed, 2);
    await editOrderRate({ companyId, contractId, userId, rateLocalPerUsd: '10.00' });
  }, 300_000);

  it('a reversed sale gives its kilos and its share of the expenses back to the stock', async () => {
    const last = await prisma.salesInvoice.findFirstOrThrow({ where: { companyId, invoiceDate: utcDate('2026-07-02') } });
    await reverseSalesInvoice({ id: last.id, companyId, userId, reason: 'test return' });
    const r = await row();
    expect(r.sold).toBeCloseTo(9_000, 3);
    expect(r.soldExpense).toBeCloseTo(90_000, 2);
    expect(r.remainingExpense).toBeCloseTo(10_000, 2);
    expect(r.profit).toBeCloseTo(504_000 - 360_000 - 90_000, 2);
    expect((await getOrderSalesProgress(companyId)).get(contractId)!.pctLabel).toBe('90.00%');
  }, 300_000);

  it('the books, the costing and the reports still agree', async () => {
    await restateInventorySplit({ companyId, userId, trigger: 'a test' });
    const failed = (await reconcile(companyId)).checks.filter((c) => c.group === 'Reports' && !c.passed).map((c) => `${c.label}: ${c.left.value} vs ${c.right.value}`);
    expect(failed).toEqual([]);
  }, 300_000);
});

describe('one sales percentage', () => {
  it('reads 0 / 22 / 33 / 98 / 100 and never “sold out” while coffee is still to arrive', () => {
    const p = (sold: number, received = 40_000, ordered = 40_000) => salesProgress({ orderedKg: ordered, receivedKg: received, soldKg: sold });
    expect(p(0).state).toBe('none');
    expect(p(8_800).pctLabel).toBe('22.00%');
    expect(p(13_200).pctLabel).toBe('33.00%');
    expect(p(39_200).pctLabel).toBe('98.00%');
    expect(p(39_900).pctLabel).toBe('99.75%');
    expect(p(39_999).pctLabel).toBe('99.99%'); // not "100.00%" while 1 KG is left
    // ICUL/FID/SCR/004: 39,387.5 of 61,080 KG.
    expect(salesProgress({ orderedKg: 61_080, receivedKg: 61_080, soldKg: 39_387.5 }).pctLabel).toBe('64.49%');
    expect(p(40_000).state).toBe('soldOut');
    const partial = p(20_000, 20_000, 40_000);
    expect(partial.state).not.toBe('soldOut');
    expect(partial.pctLabel).toBe('50.00%');
    expect(partial.pctOfReceived).toBe(100);
    expect(partial.partlyReceived).toBe(true);
  });
});
