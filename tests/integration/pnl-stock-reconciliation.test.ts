import { beforeAll, describe, expect, it } from 'vitest';
import { prisma, resetDatabase, getContext, createMasters, getCashAccount, utcDate, receiveEverything } from '../helpers';
import { createPurchaseContract, postPurchaseContract } from '@/lib/services/purchase';
import { createExpense, postExpense } from '@/lib/services/expense';
import { createSalesInvoice, postSalesInvoice, updateSalesInvoice } from '@/lib/services/sales';
import { getProfitAndLoss } from '@/lib/services/reports';
import { getCostOfSalesBreakdown } from '@/lib/services/cost-of-sales-breakdown';
import { getShipmentProfitList } from '@/lib/services/pnl-by-shipment';
import { getItemProfitability } from '@/lib/services/item-profitability';
import { computeInventorySplit, restateInventorySplit } from '@/lib/services/inventory-split';
import { reconcile } from '@/lib/services/reconciliation';
import { getCompanyProfitSummary } from '@/lib/services/profitability';
import { getInvoiceOutstanding } from '@/lib/services/receipt';
import { transaction } from '@/lib/db';

/**
 * The client's P&L requirements PDF, and the Morocco complaint behind it:
 * "Stock on Hand shows a different profit from the P&L, and the COGS in the
 * P&L does not match the COGS shown in Stock on Hand."
 *
 * The cause on the live books was two things at once: the P&L showed Cost of
 * Goods Sold without the shipment expenses (they are under Expenses) while
 * Stock on Hand showed the landed cost; and the ledger's cost of sales sat
 * MAD 90,468.57 below the costing because a goods receipt had moved more out
 * of Inventory in Transit than the order had there, which stopped the
 * stock / cost-of-sales restatement from running. Here: an order paid for in
 * dollars at 10.00 with a dirham cost paid at 9.00, received and part sold.
 */
let companyId: string;
let userId: string;
let customerId: string;
let warehouseId: string;
let batchId: string;
let cashId: string;
const from = utcDate('2026-01-01');
const to = utcDate('2026-12-31');

beforeAll(async () => {
  await resetDatabase();
  const ctx = await getContext();
  companyId = ctx.morocco.id;
  userId = ctx.admin.id;
  const masters = await createMasters(companyId, { currency: 'MAD' });
  customerId = masters.customer.id;
  warehouseId = masters.warehouses[0].id;
  cashId = (await getCashAccount(companyId, 'MAD')).id;
  const contract = await createPurchaseContract(
    {
      companyId, contractDate: utcDate('2026-06-01'), vendorId: masters.vendor.id, currency: 'USD', rateToUsd: '1', rateLocalPerUsd: '10', freightAmount: '0',
      contractReference: 'ICUL/FID/PDF/001',
      lines: [{ itemId: masters.item.id, quantity: '10000', unit: 'KG' as const, unitPrice: '4.00', bagWeightKg: '60', containerNumber: 'PDFU0000001' }],
    },
    userId,
  );
  await postPurchaseContract({ id: contract.id, companyId, userId });
  batchId = (await prisma.batch.findFirstOrThrow({ where: { purchaseContractId: contract.id } })).id;
  const shipmentId = (await prisma.batch.findFirstOrThrow({ where: { id: batchId } })).shipmentId;
  // Import VAT paid in dirhams at 9.00 to the dollar, before the coffee lands.
  const category = await prisma.expenseCategory.findFirstOrThrow({ where: { companyId, kind: 'SHIPMENT', capitaliseByDefault: true } });
  const vat = await createExpense(
    {
      companyId, expenseDate: utcDate('2026-06-20'), expenseCategoryId: category.id, shipmentId,
      currency: 'MAD', amount: '45000', rateToUsd: '9', rateLocalPerUsd: '9', kind: 'SHIPMENT',
      capitaliseToLandedCost: true, paymentMethod: 'BANK_TRANSFER', cashBankAccountId: cashId, description: 'Import VAT',
    } as never,
    userId,
  );
  await postExpense({ id: vat.id, companyId, userId });
  await receiveEverything({ companyId, purchaseContractId: contract.id, warehouseId, userId, receiptDate: utcDate('2026-07-01') });
  const invoice = await createSalesInvoice(
    {
      companyId, invoiceDate: utcDate('2026-07-15'), customerId, currency: 'MAD', rateToUsd: '10', rateLocalPerUsd: '10',
      lines: [{ batchId, warehouseId, quantity: '4000', unit: 'KG' as const, unitPrice: '60' }],
    },
    userId,
  );
  await postSalesInvoice({ id: invoice.id, companyId, userId });
  // A general cost that belongs to no shipment.
  const general = await prisma.expenseCategory.findFirstOrThrow({ where: { companyId, kind: 'GENERAL', status: 'ACTIVE' } });
  const gift = await createExpense(
    {
      companyId, expenseDate: utcDate('2026-07-20'), expenseCategoryId: general.id, currency: 'MAD', amount: '1500', rateToUsd: '10', rateLocalPerUsd: '10',
      kind: 'GENERAL', capitaliseToLandedCost: false, paymentMethod: 'CASH', cashBankAccountId: cashId, description: 'Gift',
    } as never,
    userId,
  );
  await postExpense({ id: gift.id, companyId, userId });
}, 300_000);

describe('the P&L and Stock on Hand tell one story', () => {
  it('in transit is part of the restatement: what a receipt over-moved is put back, and the books meet the costing', async () => {
    const before = await computeInventorySplit(companyId);
    // The ledger and the costing agree on the total cost, transit included.
    expect(before.totalGap.abs().lessThan('0.05')).toBe(true);
    await restateInventorySplit({ companyId, userId, trigger: 'a test' });
    const after = await computeInventorySplit(companyId);
    expect(after.transitCorrections).toEqual([]);
    expect(after.difference.abs().lessThan('0.01')).toBe(true);
    expect(after.glTransit.abs().lessThan('0.01')).toBe(true);
    expect(after.glCogs.minus(after.costingCogs).abs().lessThan('0.01')).toBe(true);
  }, 300_000);

  it('COGS and Gross Profit are the same on the P&L and on Stock on Hand, and the shipment expenses are deducted once', async () => {
    const pnl = await getProfitAndLoss({ companyId, from, to });
    const breakdown = await getCostOfSalesBreakdown({ companyId, from, to });
    const shipmentExpenses = breakdown.byOrder.reduce((t, o) => t + Number(o.expenses.local), 0);
    const statementCogs = Number(pnl.totals.costOfSalesLocal) - shipmentExpenses;
    const stock = await getItemProfitability({ companyId } as never);

    // 4,000 of 10,000 KG sold: the coffee 40,000 USD × 10 × 0.4, the VAT 45,000 × 0.4.
    expect(statementCogs).toBeCloseTo(160_000, 2);
    expect(shipmentExpenses).toBeCloseTo(18_000, 2);
    expect(Number(stock.total.coffeeCogs.local)).toBeCloseTo(statementCogs, 2);
    expect(Number(stock.total.shipmentExpensesSold.local)).toBeCloseTo(shipmentExpenses, 2);
    expect(Number(stock.total.cogs.local)).toBeCloseTo(statementCogs + shipmentExpenses, 2);
    // Client, 9 Dec: COGS is the landed cost (purchase cost + shipment fees), so
    // Gross Profit is sales less it — the ledger's own figure, and Stock on Hand's.
    expect(Number(pnl.totals.costOfSalesLocal)).toBeCloseTo(178_000, 2);
    const statementGross = Number(pnl.totals.grossProfitLocal);
    expect(statementGross).toBeCloseTo(240_000 - 178_000, 2);
    expect(Number(stock.total.grossProfit.local)).toBeCloseTo(statementGross, 2);

    // Net Profit = Gross Profit − General Expenses: the ledger's, to the cent.
    expect(statementGross - Number(pnl.totals.operatingExpensesLocal) + Number(pnl.totals.otherLocal)).toBeCloseTo(Number(pnl.totals.netProfitLocal), 2);
    expect(Number(pnl.totals.netProfitLocal)).toBeCloseTo(240_000 - 160_000 - 18_000 - 1_500, 2);
  }, 300_000);

  it('Net Profit opens the profit of each shipment, which adds up to it', async () => {
    const list = await getShipmentProfitList({ companyId, from, to });
    expect(list.rows).toHaveLength(1);
    const row = list.rows[0];
    expect(row.reference).toBe('ICUL/FID/PDF/001');
    expect(Number(row.sales.local)).toBeCloseTo(240_000, 2);
    expect(Number(row.purchaseCost.local)).toBeCloseTo(160_000, 2);
    expect(Number(row.shipmentExpenses.local)).toBeCloseTo(18_000, 2);
    expect(Number(row.cogs.local)).toBeCloseTo(178_000, 2);
    expect(Number(row.grossProfit.local)).toBeCloseTo(62_000, 2);
    expect(Number(row.profit.local)).toBeCloseTo(62_000, 2);
    expect(Number(list.generalExpenses.local)).toBeCloseTo(1_500, 2);
    expect(Number(list.netProfit.local)).toBeCloseTo(Number(list.statementNetProfit.local), 2);
  }, 300_000);

  it('the dashboard net profit, margin and gross profit are the statement’s, in dirhams', async () => {
    const summary = await getCompanyProfitSummary({ companyId, from, to });
    expect(Number(summary.netProfitLocal)).toBeCloseTo(60_500, 2);
    expect(Number(summary.netMarginLocalPct)).toBeCloseTo((60_500 / 240_000) * 100, 1);
    expect(Number(summary.statementGrossProfitLocal)).toBeCloseTo(62_000, 2);
  }, 300_000);

  it('the reconciliation monitor passes every report check, P&L against Stock on Hand included', async () => {
    const result = await reconcile(companyId);
    const ids = result.checks.filter((c) => c.group === 'Reports').map((c) => c.id);
    expect(ids).toEqual(expect.arrayContaining(['pnl-cogs-stock', 'pnl-gross-stock', 'books-costing-total', 'shipment-profit-net']));
    expect(result.checks.filter((c) => !c.passed).map((c) => `${c.label}: ${c.left.value} vs ${c.right.value}`)).toEqual([]);
  }, 300_000);
});

describe('correcting cash or credit on a posted invoice', () => {
  const sale = async (paymentType: 'CASH' | 'CREDIT') => {
    const invoice = await createSalesInvoice(
      {
        companyId, invoiceDate: utcDate('2026-08-01'), customerId, currency: 'MAD', rateToUsd: '10', rateLocalPerUsd: '10', paymentType,
        ...(paymentType === 'CASH' ? { cashBankAccountId: cashId } : {}),
        lines: [{ batchId, warehouseId, quantity: '100', unit: 'KG' as const, unitPrice: '60' }],
      } as never,
      userId,
    );
    await postSalesInvoice({ id: invoice.id, companyId, userId });
    return invoice.id;
  };
  const asInput = async (id: string, paymentType: 'CASH' | 'CREDIT') => {
    const inv = await prisma.salesInvoice.findUniqueOrThrow({ where: { id }, include: { lines: true } });
    return {
      companyId, invoiceDate: inv.invoiceDate, customerId: inv.customerId, currency: inv.currency, rateToUsd: inv.rateToUsd.toString(), rateLocalPerUsd: inv.rateLocalPerUsd.toString(),
      paymentType, ...(paymentType === 'CASH' ? { cashBankAccountId: cashId } : {}),
      lines: inv.lines.map((l) => ({ batchId: l.batchId, warehouseId: l.warehouseId!, quantity: l.quantity.toString(), unit: l.unit as 'KG', unitPrice: l.unitPrice.toString() })),
    } as never;
  };
  const cashLedger = async () =>
    Number(
      (
        await prisma.$queryRaw<Array<{ v: string }>>`
          SELECT COALESCE(SUM(jl."debitLocal" - jl."creditLocal"), 0)::text AS v
            FROM journal_lines jl JOIN journal_entries je ON je."id" = jl."journalEntryId"
           WHERE je."companyId" = ${companyId} AND je."status" = 'POSTED' AND jl."cashBankAccountId" = ${cashId}`
      )[0].v,
    );

  it('Cash — paid now, entered by mistake, becomes Credit: the cash comes back out and the customer owes it again', async () => {
    const cashBefore = await cashLedger();
    const id = await sale('CASH');
    expect(await cashLedger()).toBeCloseTo(cashBefore + 6_000, 2);
    expect(Number((await transaction((tx) => getInvoiceOutstanding(tx, id))).amount)).toBeCloseTo(0, 2);

    await updateSalesInvoice(id, await asInput(id, 'CREDIT'), userId);
    const inv = await prisma.salesInvoice.findUniqueOrThrow({ where: { id } });
    expect(inv.paymentType).toBe('CREDIT');
    expect(inv.cashBankAccountId).toBeNull();
    expect(await cashLedger()).toBeCloseTo(cashBefore, 2);
    expect(Number((await transaction((tx) => getInvoiceOutstanding(tx, id))).amount)).toBeCloseTo(6_000, 2);
    // The wrong receipt is reversed, not deleted.
    const receipts = await prisma.receipt.findMany({ where: { companyId, allocations: { some: { salesInvoiceId: id } } } });
    expect(receipts.every((r) => r.status === 'REVERSED')).toBe(true);
    const audit = await prisma.auditLog.findFirst({ where: { entityId: id, action: 'SALES_INVOICE_PAYMENT_TYPE_CORRECTED' } });
    expect(audit).not.toBeNull();
  }, 300_000);

  it('Credit becomes Cash while nothing has been paid: the cash receipt is written once', async () => {
    const cashBefore = await cashLedger();
    const id = await sale('CREDIT');
    await updateSalesInvoice(id, await asInput(id, 'CASH'), userId);
    expect(await cashLedger()).toBeCloseTo(cashBefore + 6_000, 2);
    expect(Number((await transaction((tx) => getInvoiceOutstanding(tx, id))).amount)).toBeCloseTo(0, 2);
  }, 300_000);

  it('a credit invoice already paid cannot be turned into a cash sale on top of the payment', async () => {
    const id = await sale('CREDIT');
    const { createReceipt, postReceipt } = await import('@/lib/services/receipt');
    const receipt = await createReceipt(
      {
        companyId, receiptDate: utcDate('2026-08-05'), customerId, currency: 'MAD', amount: '2000', rateToUsd: '10', rateLocalPerUsd: '10',
        cashBankAccountId: cashId, paymentMethod: 'CASH', allocations: [{ salesInvoiceId: id, amount: '2000' }],
      } as never,
      userId,
    );
    await postReceipt({ id: receipt.id, companyId, userId } as never);
    await expect(updateSalesInvoice(id, await asInput(id, 'CASH'), userId)).rejects.toThrow(/Payments are already recorded/);
  }, 300_000);
});

describe('an expense in a currency that is not the dollar needs its rate', () => {
  it('refuses 1 as the rate for dirhams', async () => {
    const general = await prisma.expenseCategory.findFirstOrThrow({ where: { companyId, kind: 'GENERAL', status: 'ACTIVE' } });
    await expect(
      createExpense(
        {
          companyId, expenseDate: utcDate('2026-08-01'), expenseCategoryId: general.id, currency: 'MAD', amount: '100', rateToUsd: '1', rateLocalPerUsd: '1',
          kind: 'GENERAL', capitaliseToLandedCost: false, paymentMethod: 'CASH', cashBankAccountId: cashId, description: 'No rate',
        } as never,
        userId,
      ),
    ).rejects.toThrow(/1 is not the rate for MAD/);
  }, 60_000);
});
