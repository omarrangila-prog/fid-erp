import { beforeAll, describe, expect, it } from 'vitest';
import { prisma, resetDatabase, getContext, createMasters, getCashAccount, utcDate, receiveEverything, editOrderRate } from '../helpers';
import { createPurchaseContract, postPurchaseContract } from '@/lib/services/purchase';
import { createExpense, postExpense } from '@/lib/services/expense';
import { createSalesInvoice, postSalesInvoice } from '@/lib/services/sales';
import { createReceipt, postReceipt } from '@/lib/services/receipt';
import { getConsolidatedPoRate, atPoRate } from '@/lib/services/management-fx';
import { getCustomerReceivablesSummary } from '@/lib/services/receivables';
import { getDashboard } from '@/lib/services/dashboard';
import { getItemProfitability } from '@/lib/services/item-profitability';
import { getShipmentProfitability } from '@/lib/services/profitability';
import { getInventoryValuation } from '@/lib/services/stock';
import { restateInventorySplit } from '@/lib/services/inventory-split';
import { reconcile } from '@/lib/services/reconciliation';

/**
 * The P0 brief of 30 Nov 2026, the client's recurring complaints:
 *  - the dashboard's dollars must be the dirham figure ÷ ONE rate, the
 *    purchase orders' average, named on the card;
 *  - correcting a purchase order's rate (9.60 → 10.30 → 9.90 → 10.60) must
 *    move every cost that depends on it, and nothing a customer was invoiced;
 *  - the Customer Ledger must show what all the customers owe together.
 */
let companyId: string;
let userId: string;
let contractA: string;
let customerId: string;
let otherCustomerId: string;
let warehouseId: string;
let cashId: string;
let batchA: string;

beforeAll(async () => {
  await resetDatabase();
  const ctx = await getContext();
  companyId = ctx.morocco.id;
  userId = ctx.admin.id;
  const masters = await createMasters(companyId, { currency: 'MAD' });
  customerId = masters.customer.id;
  otherCustomerId = (await prisma.customer.create({ data: { companyId, customerCode: 'C-P0-2', customerName: 'Second Roaster', primaryCurrency: 'MAD', paymentTermDays: 30 } })).id;
  warehouseId = masters.warehouses[0].id;
  cashId = (await getCashAccount(companyId, 'MAD')).id;
  const order = async (ref: string, kg: string, price: string, rate: string) => {
    const c = await createPurchaseContract(
      {
        companyId, contractDate: utcDate('2026-06-01'), vendorId: masters.vendor.id, currency: 'USD', rateToUsd: '1', rateLocalPerUsd: rate, freightAmount: '0',
        contractReference: ref,
        lines: [{ itemId: masters.item.id, quantity: kg, unit: 'KG' as const, unitPrice: price, bagWeightKg: '60', containerNumber: `${ref.replace(/\W/g, '').slice(-4)}U0000001` }],
      },
      userId,
    );
    await postPurchaseContract({ id: c.id, companyId, userId });
    return c.id;
  };
  // USD 40,000 at 9.60, and a small USD 4,000 order at 11.00.
  contractA = await order('ICUL/FID/P0/A', '10000', '4.00', '9.60');
  await order('ICUL/FID/P0/B', '1000', '4.00', '11.00');
  batchA = (await prisma.batch.findFirstOrThrow({ where: { purchaseContractId: contractA } })).id;
  const shipmentId = (await prisma.batch.findFirstOrThrow({ where: { id: batchA } })).shipmentId;
  const category = await prisma.expenseCategory.findFirstOrThrow({ where: { companyId, kind: 'SHIPMENT', capitaliseByDefault: true } });
  const customs = await createExpense(
    {
      companyId, expenseDate: utcDate('2026-06-10'), expenseCategoryId: category.id, shipmentId, currency: 'MAD', amount: '20000', rateToUsd: '10', rateLocalPerUsd: '10',
      kind: 'SHIPMENT', capitaliseToLandedCost: true, paymentMethod: 'CASH', cashBankAccountId: cashId, description: 'Customs',
    } as never,
    userId,
  );
  await postExpense({ id: customs.id, companyId, userId });
  await receiveEverything({ companyId, purchaseContractId: contractA, warehouseId, userId, receiptDate: utcDate('2026-06-20') });
  // 4,000 KG sold at MAD 60.
  const inv = await createSalesInvoice(
    { companyId, invoiceDate: utcDate('2026-07-01'), customerId, currency: 'MAD', rateToUsd: '10', rateLocalPerUsd: '10', lines: [{ batchId: batchA, warehouseId, quantity: '4000', unit: 'KG' as const, unitPrice: '60' }] } as never,
    userId,
  );
  await postSalesInvoice({ id: inv.id, companyId, userId });
}, 300_000);

describe('one rate for every report: the plain average of the purchase orders’ rates', () => {
  it('is Σ rate ÷ the number of approved orders, each once; vouchers still post at the dollar-weighted rate', async () => {
    const fx = await getConsolidatedPoRate(companyId);
    expect(fx.orders.map((o) => o.reference).sort()).toEqual(['ICUL/FID/P0/A', 'ICUL/FID/P0/B']);
    // (40,000 × 9.60 + 4,000 × 11.00) ÷ 44,000 = 9.7273
    expect(Number(fx.postingRate)).toBeCloseTo(9.7273, 4);
    expect(Number(fx.rate)).toBeCloseTo((9.6 + 11) / 2, 10);
    expect(fx.excluded).toEqual([]);
  }, 60_000);

  it('the dashboard’s net profit in USD is its MAD net profit ÷ that rate', async () => {
    const dash = await getDashboard({ companyId });
    const fx = dash.fx;
    expect(fx.rate).not.toBeNull();
    const usd = atPoRate(dash.profit.netProfitLocal, fx)!;
    expect(Number(usd)).toBeCloseTo(Number(dash.profit.netProfitLocal) / Number(fx.rate), 2);
  }, 120_000);
});

describe('correcting a purchase order’s rate 9.60 → 10.30 → 9.90 → 10.60', () => {
  it('moves the purchase cost, landed cost, cost of the coffee sold, stock value and the dashboard rate — and no invoice', async () => {
    const invoicesBefore = await prisma.salesInvoice.findMany({ where: { companyId }, select: { id: true, totalAmount: true, subtotal: true } });
    const kgBefore = await prisma.inventoryBalance.aggregate({ where: { companyId }, _sum: { onHandKg: true } });

    for (const rate of ['10.30', '9.90', '10.60']) {
      await editOrderRate({ companyId, contractId: contractA, userId, rateLocalPerUsd: rate });
      const r = Number(rate);
      const row = (await getShipmentProfitability({ companyId })).find((x) => x.contractId === contractA)!;
      // USD 40,000 of coffee stays USD 40,000; only its dirhams follow the rate. The MAD 20,000 customs never moves.
      expect(Number(row.goodsCostLocal)).toBeCloseTo(40_000 * r, 2);
      expect(Number(row.totalLandedCostLocal)).toBeCloseTo(40_000 * r + 20_000, 2);
      const perKg = (40_000 * r + 20_000) / 10_000;
      expect(Number(row.allocatedLandedCostLocal)).toBeCloseTo(4_000 * perKg, 2);
      const stockValue = (await getInventoryValuation(companyId)).reduce((t, l) => t + Number(l.valueLocal), 0);
      expect(stockValue).toBeCloseTo(6_000 * perKg, 1);
      const stock = await getItemProfitability({ companyId } as never);
      expect(Number(stock.total.coffeeCogs.local)).toBeCloseTo(4_000 * 4 * r, 1);
      const fx = await getConsolidatedPoRate(companyId);
      expect(Number(fx.rate)).toBeCloseTo((r + 11) / 2, 10);
    }

    // What the customer was invoiced, and the stock in the warehouses, never moved.
    const invoicesAfter = await prisma.salesInvoice.findMany({ where: { companyId }, select: { id: true, totalAmount: true, subtotal: true } });
    expect(invoicesAfter.map((i) => [i.id, String(i.totalAmount)])).toEqual(invoicesBefore.map((i) => [i.id, String(i.totalAmount)]));
    expect(String((await prisma.inventoryBalance.aggregate({ where: { companyId }, _sum: { onHandKg: true } }))._sum.onHandKg)).toBe(String(kgBefore._sum.onHandKg));

    // The books follow the costing once the split is restated — the automatic step after every posting.
    await restateInventorySplit({ companyId, userId, trigger: 'a test' });
    const checks = (await reconcile(companyId)).checks.filter((c) => c.group === 'Reports' && !c.passed).map((c) => `${c.label}: ${c.left.value} vs ${c.right.value}`);
    expect(checks).toEqual([]);
  }, 600_000);
});

describe('the Customer Ledger shows what all the customers owe', () => {
  it('counts a part-paid invoice for what is left, a paid one not at all, and keeps an advance apart', async () => {
    const before = await getCustomerReceivablesSummary(companyId);
    expect(Number(before.totalOutstandingLocal)).toBeCloseTo(240_000, 2);

    // Part payment of 100,000 on the 240,000 invoice.
    const invoice = await prisma.salesInvoice.findFirstOrThrow({ where: { companyId, customerId, status: 'POSTED' } });
    const part = await createReceipt(
      { companyId, receiptDate: utcDate('2026-07-10'), customerId, currency: 'MAD', amount: '100000', rateToUsd: '10', rateLocalPerUsd: '10', cashBankAccountId: cashId, paymentMethod: 'CASH', allocations: [{ salesInvoiceId: invoice.id, amount: '100000' }] } as never,
      userId,
    );
    await postReceipt({ id: part.id, companyId, userId });

    // A second customer: one invoice paid in full, one owed, and money paid ahead.
    const sale = async (kg: string) => {
      const i = await createSalesInvoice(
        { companyId, invoiceDate: utcDate('2026-07-05'), customerId: otherCustomerId, currency: 'MAD', rateToUsd: '10', rateLocalPerUsd: '10', lines: [{ batchId: batchA, warehouseId, quantity: kg, unit: 'KG' as const, unitPrice: '50' }] } as never,
        userId,
      );
      await postSalesInvoice({ id: i.id, companyId, userId });
      return i.id;
    };
    const paidInvoice = await sale('100');
    await sale('200');
    const full = await createReceipt(
      { companyId, receiptDate: utcDate('2026-07-12'), customerId: otherCustomerId, currency: 'MAD', amount: '5000', rateToUsd: '10', rateLocalPerUsd: '10', cashBankAccountId: cashId, paymentMethod: 'CASH', allocations: [{ salesInvoiceId: paidInvoice, amount: '5000' }] } as never,
      userId,
    );
    await postReceipt({ id: full.id, companyId, userId });
    const advance = await createReceipt(
      { companyId, receiptDate: utcDate('2026-07-15'), customerId: otherCustomerId, currency: 'MAD', amount: '3000', rateToUsd: '10', rateLocalPerUsd: '10', cashBankAccountId: cashId, paymentMethod: 'CASH', allocations: [], keepRemainderAsAdvance: true } as never,
      userId,
    );
    await postReceipt({ id: advance.id, companyId, userId });

    const s = await getCustomerReceivablesSummary(companyId);
    const first = s.rows.find((r) => r.customerId === customerId)!;
    const second = s.rows.find((r) => r.customerId === otherCustomerId)!;
    expect(Number(first.invoiced)).toBeCloseTo(240_000, 2);
    expect(Number(first.received)).toBeCloseTo(100_000, 2);
    expect(Number(first.outstanding)).toBeCloseTo(140_000, 2);
    expect(Number(second.invoiced)).toBeCloseTo(15_000, 2);
    expect(Number(second.received)).toBeCloseTo(5_000, 2);
    expect(Number(second.outstanding)).toBeCloseTo(10_000, 2);
    // The advance is not set against the 10,000 owed, nor against the other customer.
    expect(Number(s.advancesByCustomer.get(otherCustomerId))).toBeCloseTo(3_000, 2);
    expect(Number(s.totalOutstandingLocal)).toBeCloseTo(150_000, 2);
    expect(s.customersWithBalance).toBe(2);

    // The dashboard card is the same figure, and so is the books' receivables account.
    const dash = await getDashboard({ companyId });
    expect(Number(dash.customerReceivables.totalLocal)).toBeCloseTo(150_000, 2);
    const failing = (await reconcile(companyId)).checks
      .filter((c) => ['dashboard-receivables-ledger', 'customer-ledger-ar-control', 'dashboard-inventory-stock', 'dashboard-net-usd', 'dashboard-commission'].includes(c.id) && !c.passed)
      .map((c) => `${c.label}: ${c.left.value} vs ${c.right.value}`);
    expect(failing).toEqual([]);
  }, 600_000);
});
