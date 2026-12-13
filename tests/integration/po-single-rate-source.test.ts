import { beforeAll, describe, expect, it } from 'vitest';
import { prisma, resetDatabase, getContext, createMasters, getCashAccount, utcDate, receiveEverything, editOrderRate } from '../helpers';
import { createPurchaseContract, postPurchaseContract } from '@/lib/services/purchase';
import { createExpense, postExpense } from '@/lib/services/expense';
import { createSalesInvoice, postSalesInvoice } from '@/lib/services/sales';
import { createReceipt, postReceipt } from '@/lib/services/receipt';
import { getFormRateDefaults } from '@/lib/services/exchange-rate';
import { getShipmentProfitability } from '@/lib/services/profitability';
import { getShipmentCostingIndex } from '@/lib/services/landed-cost';
import { orderUsd } from '@/lib/management-usd';
import { restateInventorySplit } from '@/lib/services/inventory-split';
import { reconcile } from '@/lib/services/reconciliation';

/**
 * The client's rule of 1 Dec 2026: Morocco and Pakistan enter the dollar rate
 * once, on the purchase order. Their local vouchers ask for none, and every
 * dollar figure of a shipment — its costs, its sales, its stock, its profit —
 * follows the order when its rate is corrected, while the dirhams the
 * transactions were made in never move. Dubai keeps its own rates.
 */
let companyId: string;
let dubaiId: string;
let userId: string;
let contractId: string;
let shipmentId: string;
const EXPENSE_MAD = 20_000;
const SALE_MAD = 4_000 * 60;

beforeAll(async () => {
  await resetDatabase();
  const ctx = await getContext();
  companyId = ctx.morocco.id;
  dubaiId = ctx.dubai.id;
  userId = ctx.admin.id;
  const masters = await createMasters(companyId, { currency: 'MAD' });
  const madBank = await getCashAccount(companyId, 'MAD');
  const c = await createPurchaseContract(
    {
      companyId, contractDate: utcDate('2026-06-01'), vendorId: masters.vendor.id, currency: 'USD', rateToUsd: '1', rateLocalPerUsd: '9.60', freightAmount: '0',
      contractReference: 'ICUL/FID/ONE-RATE',
      lines: [{ itemId: masters.item.id, quantity: '10000', unit: 'KG' as const, unitPrice: '4.00', bagWeightKg: '60', containerNumber: 'ONER0000001' }],
    },
    userId,
  );
  contractId = c.id;
  await postPurchaseContract({ id: contractId, companyId, userId });
  const batch = await prisma.batch.findFirstOrThrow({ where: { purchaseContractId: contractId } });
  shipmentId = batch.shipmentId!;

  // The forms' rate: no box, the purchase orders' own.
  const formRates = await getFormRateDefaults(companyId);
  const category = await prisma.expenseCategory.findFirstOrThrow({ where: { companyId, kind: 'SHIPMENT', capitaliseByDefault: true } });
  const customs = await createExpense(
    {
      companyId, expenseDate: utcDate('2026-06-10'), expenseCategoryId: category.id, shipmentId, currency: 'MAD', amount: String(EXPENSE_MAD),
      rateToUsd: formRates.local, rateLocalPerUsd: formRates.local,
      kind: 'SHIPMENT', capitaliseToLandedCost: true, paymentMethod: 'CASH', cashBankAccountId: madBank.id, description: 'Customs',
    } as never,
    userId,
  );
  await postExpense({ id: customs.id, companyId, userId });
  await receiveEverything({ companyId, purchaseContractId: contractId, warehouseId: masters.warehouses[0].id, userId, receiptDate: utcDate('2026-06-20') });
  const inv = await createSalesInvoice(
    { companyId, invoiceDate: utcDate('2026-07-01'), customerId: masters.customer.id, currency: 'MAD', rateToUsd: formRates.local, rateLocalPerUsd: formRates.local, lines: [{ batchId: batch.id, warehouseId: masters.warehouses[0].id, quantity: '4000', unit: 'KG' as const, unitPrice: '60' }] } as never,
    userId,
  );
  await postSalesInvoice({ id: inv.id, companyId, userId });
  const receipt = await createReceipt(
    { companyId, receiptDate: utcDate('2026-07-05'), customerId: masters.customer.id, currency: 'MAD', amount: '100000', rateToUsd: formRates.local, rateLocalPerUsd: formRates.local, cashBankAccountId: madBank.id, paymentMethod: 'BANK_TRANSFER', allocations: [{ salesInvoiceId: inv.id, amount: '100000' }] } as never,
    userId,
  );
  await postReceipt({ id: receipt.id, companyId, userId });
}, 300_000);

describe('the rate is entered once, on the purchase order', () => {
  it('Morocco’s vouchers start from the purchase orders’ rate; Dubai’s from its rate table', async () => {
    const morocco = await getFormRateDefaults(companyId);
    expect(morocco.fromPurchaseOrders).toBe(true);
    expect(Number(morocco.local)).toBeCloseTo(9.6, 6);
    expect(Number(morocco.byCurrency.MAD)).toBeCloseTo(9.6, 6);
    const dubai = await getFormRateDefaults(dubaiId);
    expect(dubai.fromPurchaseOrders).toBe(false);
  });

  it('Dubai keeps each transaction’s own dollars; Morocco states them at the order’s rate', () => {
    expect(Number(orderUsd({ localCurrency: 'AED', rateLocalPerUsd: '3.6725', local: '367.25', stored: '99' }))).toBe(99);
    expect(Number(orderUsd({ localCurrency: 'MAD', rateLocalPerUsd: '10', local: '1000', stored: '99' }))).toBe(100);
    expect(Number(orderUsd({ localCurrency: 'PKR', rateLocalPerUsd: '280', local: '28000', stored: '99' }))).toBe(100);
  });
});

describe('correcting the order’s rate 9.60 → 10.30 → 9.90 moves every dollar figure of the shipment', () => {
  it('and leaves the dirhams of the costs, the sale and the receipt where they were', async () => {
    const before = {
      expense: (await prisma.expense.findFirstOrThrow({ where: { companyId, shipmentId } })).amount.toString(),
      invoice: (await prisma.salesInvoice.findFirstOrThrow({ where: { companyId } })).totalAmount.toString(),
      receipt: (await prisma.receipt.findFirstOrThrow({ where: { companyId } })).amount.toString(),
    };

    for (const rate of ['10.30', '9.90']) {
      await editOrderRate({ companyId, contractId, userId, rateLocalPerUsd: rate });
      const r = Number(rate);
      const row = (await getShipmentProfitability({ companyId })).find((x) => x.contractId === contractId)!;
      // The coffee stays USD 40,000; its dirhams follow the rate.
      expect(Number(row.goodsCostUsd)).toBeCloseTo(40_000, 2);
      expect(Number(row.goodsCostLocal)).toBeCloseTo(40_000 * r, 2);
      // The customs stay MAD 20,000; their dollars follow the rate.
      expect(Number(row.capitalisedCostLocal)).toBeCloseTo(EXPENSE_MAD, 2);
      expect(Number(row.capitalisedCostUsd)).toBeCloseTo(EXPENSE_MAD / r, 2);
      // The sale stays MAD 240,000; its dollars follow the rate.
      expect(Number(row.salesRevenueLocal)).toBeCloseTo(SALE_MAD, 2);
      expect(Number(row.salesRevenueUsd)).toBeCloseTo(SALE_MAD / r, 2);
      // Cost of the coffee sold, stock left, profit: each its dirhams at the rate.
      expect(Number(row.allocatedLandedCostUsd)).toBeCloseTo(Number(row.allocatedLandedCostLocal) / r, 2);
      expect(Number(row.closingStockValueUsd)).toBeCloseTo(Number(row.closingStockValueLocal) / r, 2);
      expect(Number(row.grossProfitUsd)).toBeCloseTo(Number(row.grossProfitLocal) / r, 1);
      // The shipments list says the same.
      const listed = (await getShipmentCostingIndex(companyId)).get(shipmentId)!;
      expect(Number(listed.expenseUsd)).toBeCloseTo(EXPENSE_MAD / r, 2);
      expect(Number(listed.totalLandedUsd)).toBeCloseTo((40_000 * r + EXPENSE_MAD) / r, 1);
    }

    // Nothing anybody actually paid or invoiced was rewritten.
    expect((await prisma.expense.findFirstOrThrow({ where: { companyId, shipmentId } })).amount.toString()).toBe(before.expense);
    expect((await prisma.salesInvoice.findFirstOrThrow({ where: { companyId } })).totalAmount.toString()).toBe(before.invoice);
    expect((await prisma.receipt.findFirstOrThrow({ where: { companyId } })).amount.toString()).toBe(before.receipt);
  }, 600_000);

  it('the books, the costing and the reports still agree', async () => {
    await restateInventorySplit({ companyId, userId, trigger: 'a test' });
    const failed = (await reconcile(companyId)).checks.filter((c) => c.group === 'Reports' && !c.passed).map((c) => `${c.label}: ${c.left.value} vs ${c.right.value}`);
    expect(failed).toEqual([]);
  }, 300_000);
});
