import { beforeAll, describe, expect, it } from 'vitest';
import { prisma, resetDatabase, getContext, createMasters, getCashAccount, utcDate, receiveEverything, editOrderRate } from '../helpers';
import { createPurchaseContract, postPurchaseContract } from '@/lib/services/purchase';
import { createExpense, postExpense } from '@/lib/services/expense';
import { createSalesInvoice, postSalesInvoice } from '@/lib/services/sales';
import { restateInventorySplit, computeInventorySplit } from '@/lib/services/inventory-split';
import { listKgLosses, recordKgLosses } from '@/lib/services/kg-loss';
import { onceForKey } from '@/lib/services/idempotency';
import { getCompanyProfitSummary, getOrderSalesProgress, getShipmentExpenseSplit, getShipmentProfitability } from '@/lib/services/profitability';
import { getOrderCostSheets } from '@/lib/services/order-cost';
import { getShipmentProfitList } from '@/lib/services/pnl-by-shipment';
import { getShipmentPnl } from '@/lib/services/scoped-pnl';
import { getProfitAndLoss } from '@/lib/services/reports';
import { getBatchStock, getInventoryValuation } from '@/lib/services/stock';
import { getConsolidatedPoRate, getReportUsdRate } from '@/lib/services/management-fx';
import { getInvoicePoRates } from '@/lib/services/invoice-po-rate';
import { getReceivables } from '@/lib/services/receivables';
import { getShipmentCountsByOrder } from '@/lib/services/shipment-counts';
import { getFigureCheck } from '@/lib/services/figure-check';
import { buildAuditWorkbook } from '@/lib/services/audit-workbook';
import { ACCOUNT_KEYS } from '@/lib/constants';
import { dec, toMoney, type Decimal } from '@/lib/money';

/**
 * The client's brief of 15 Dec, sections 1 and 2, on its own figures:
 * ICUL/FID/002, 41,040 KG at 10.03812, 83.08 KG lost at 52.31 = 4,345.91 on
 * the shipment and on every report; a shipment 90% sold, 5% lost, 5% left;
 * and one shared PO rate, the plain average of the orders, behind every USD.
 */
const FROM = utcDate('2026-01-01');
const TO = utcDate('2026-12-31');
let companyId: string;
let userId: string;
let warehouseId: string;
let masters: Awaited<ReturnType<typeof createMasters>>;

async function start() {
  await resetDatabase();
  const ctx = await getContext();
  companyId = ctx.morocco.id;
  userId = ctx.admin.id;
  masters = await createMasters(companyId, { currency: 'MAD' });
  warehouseId = masters.warehouses[0].id;
}

async function order(reference: string, rate: string, lines: Array<{ kg: string; price: string }>, expense?: string, receive = true) {
  const c = await createPurchaseContract(
    {
      companyId, contractDate: utcDate('2026-06-01'), vendorId: masters.vendor.id, currency: 'USD', rateToUsd: '1', rateLocalPerUsd: rate, freightAmount: '0', contractReference: reference,
      lines: lines.map((l, i) => ({ itemId: masters.item.id, quantity: l.kg, unit: 'KG' as const, unitPrice: l.price, bagWeightKg: '60', lotNumber: `${reference}-L${i}`, batchNumber: `${reference}-B${i}`, containerNumber: `${reference}-C${i}` })),
    },
    userId,
  );
  await postPurchaseContract({ id: c.id, companyId, userId });
  const batches = await prisma.batch.findMany({ where: { purchaseContractId: c.id }, orderBy: { batchNumber: 'asc' } });
  if (receive) await receiveEverything({ companyId, purchaseContractId: c.id, warehouseId, userId, receiptDate: utcDate('2026-07-01') });
  if (expense) {
    const category = await prisma.expenseCategory.findFirstOrThrow({ where: { companyId, kind: 'SHIPMENT', capitaliseByDefault: true } });
    const cash = await getCashAccount(companyId, 'MAD');
    const e = await createExpense(
      {
        companyId, expenseDate: utcDate('2026-07-02'), expenseCategoryId: category.id, shipmentId: batches[0].shipmentId, currency: 'MAD', amount: expense, rateToUsd: rate, rateLocalPerUsd: rate,
        kind: 'SHIPMENT', capitaliseToLandedCost: true, allocationMethod: 'PER_CONTAINER', paymentMethod: 'BANK_TRANSFER', cashBankAccountId: cash.id, description: 'Clearing',
      } as never,
      userId,
    );
    await postExpense({ id: e.id, companyId, userId });
  }
  return { id: c.id, shipmentId: batches[0].shipmentId!, batches: batches.map((b) => b.id) };
}

async function sell(lines: Array<{ batchId: string; kg: string; price: string }>) {
  const invoice = await createSalesInvoice(
    { companyId, invoiceDate: utcDate('2026-07-15'), customerId: masters.customer.id, currency: 'MAD', rateToUsd: '10', rateLocalPerUsd: '10', lines: lines.map((l) => ({ batchId: l.batchId, warehouseId, quantity: l.kg, unit: 'KG' as const, unitPrice: l.price })) },
    userId,
  );
  await postSalesInvoice({ id: invoice.id, companyId, userId });
  return invoice.id;
}
const restate = () => restateInventorySplit({ companyId, userId, trigger: 'test' });
const sumOf = <T,>(rows: T[], pick: (r: T) => Decimal) => rows.reduce((t, r) => t.plus(pick(r)), dec(0));

/** One shipment's loss, expenses and net, as each screen and report states them. */
async function everywhere(contractId: string) {
  const detail = (await getShipmentProfitability({ companyId })).filter((r) => r.contractId === contractId);
  const sheet = (await getOrderCostSheets(companyId)).find((s) => s.contractId === contractId)!;
  const scoped = (await getShipmentPnl({ companyId, contractId, from: FROM, to: TO }))!;
  const list = (await getShipmentProfitList({ companyId, from: FROM, to: TO })).rows.find((r) => r.contractId === contractId)!;
  const recorded = await listKgLosses({ companyId, purchaseContractId: contractId });
  const f = (v: Decimal) => v.toFixed(2);
  return {
    'shipment detail': [f(sumOf(detail, (r) => r.lostQuantityKg)), f(sumOf(detail, (r) => r.kgLossLocal)), f(sumOf(detail, (r) => r.totalExpensesLocal)), f(sumOf(detail, (r) => r.netProfitLocal)), f(sumOf(detail, (r) => r.netProfitUsd))],
    'shipment-wise profitability': [f(sheet.lostKg), f(sheet.lossLocal), f(sheet.totalExpensesLocal), f(sheet.netProfitLocal), f(sheet.netProfitUsd)],
    'P&L for the shipment': [f(scoped.lostKg!), f(scoped.kgLoss!.local), f(scoped.totalExpenses!.local), f(scoped.netProfit!.local), f(scoped.netProfit!.usd!)],
    'P&L by shipment': [f(list.lostKg), f(list.kgLoss.local), f(list.totalExpenses.local), f(list.profit.local), f(list.profit.usd)],
    'loss records': [f(sumOf(recorded, (r) => r.quantityKg)), f(sumOf(recorded, (r) => r.amountLocal))],
  };
}

describe('shipment loss: one figure on the shipment and every report', () => {
  let cleared: Awaited<ReturnType<typeof order>>;
  let partial: Awaited<ReturnType<typeof order>>;

  beforeAll(async () => {
    await start();
    cleared = await order('ICUL/FID/002', '10.03812', [{ kg: '21000', price: '3.998' }, { kg: '20040', price: '4.108' }], '477524.50');
    partial = await order('PARTIAL-1', '10.50', [{ kg: '1000', price: '4.00' }], '10000');
    await sell([{ batchId: cleared.batches[0], kg: '20955.58', price: '56.42' }, { batchId: cleared.batches[1], kg: '20001.34', price: '57.81' }]);
    await sell([{ batchId: partial.batches[0], kg: '900', price: '60' }]);
    await restate();
  }, 300_000);

  it('fully cleared: 83.08 KG × 52.31 = 4,345.91, the same everywhere, recorded once on a retry', async () => {
    const record = () =>
      onceForKey({ companyId, userId, scope: 'KG_LOSS', key: 'aaaaaaaa-2222-3333-4444-555555555555' }, async () => {
        const rows = await recordKgLosses({
          companyId, userId, shipmentId: cleared.shipmentId, lossDate: utcDate('2026-08-01'), reason: 'MOISTURE_LOSS',
          lines: [{ batchId: cleared.batches[0], warehouseId, quantityKg: '44.42' }, { batchId: cleared.batches[1], warehouseId, quantityKg: '38.66' }],
        });
        return { id: rows[0].id };
      });
    await record();
    expect((await record()).replayed).toBe(true);
    await restate();
    expect(await prisma.kgLoss.count({ where: { companyId } })).toBe(2);
    expect(await prisma.inventoryTransaction.count({ where: { companyId, batchId: { in: cleared.batches }, transactionType: 'ADJUSTMENT_OUT' } })).toBe(2);

    const seen = await everywhere(cleared.id);
    const [kg, loss, expenses, net, netUsd] = seen['shipment detail'];
    expect([kg, loss, expenses]).toEqual(['83.08', '4345.91', '4345.91']);
    expect(seen['shipment-wise profitability']).toEqual([kg, loss, expenses, net, netUsd]);
    expect(seen['P&L for the shipment']).toEqual([kg, loss, expenses, net, netUsd]);
    expect(seen['P&L by shipment']).toEqual([kg, loss, expenses, net, netUsd]);
    expect(seen['loss records']).toEqual([kg, loss]);
    // Everything received is used up, so net = sales − the whole landed cost.
    const landed = dec('166282.32').times('10.03812').plus('477524.50');
    const sales = dec('20955.58').times('56.42').plus(dec('20001.34').times('57.81'));
    expect(dec(net).minus(toMoney(sales.minus(landed))).abs().lessThan('0.02')).toBe(true);
  }, 300_000);

  it('fully cleared: no stock anywhere, 100% of the expenses used, still in the reports and the history', async () => {
    const stock = (await getBatchStock({ companyId, purchaseContractId: cleared.id, includeEmpty: true })).map((b) => b.availableKg.toFixed(2));
    expect(stock).toEqual(['0.00', '0.00']);
    const balances = await prisma.inventoryBalance.findMany({ where: { companyId, batchId: { in: cleared.batches } } });
    expect(balances.every((b) => dec(b.onHandKg).isZero() && dec(b.availableKg).isZero())).toBe(true);
    expect((await getInventoryValuation(companyId)).filter((l) => cleared.batches.includes(l.batchId) && !l.onHandKg.isZero())).toEqual([]);
    const rows = (await getShipmentProfitability({ companyId })).filter((r) => r.contractId === cleared.id);
    const split = sumOf(rows, (r) => r.soldExpenseLocal.plus(r.lostExpenseLocal));
    expect(split.minus('477524.50').abs().lessThan('0.05')).toBe(true);
    expect((await getOrderSalesProgress(companyId)).get(cleared.id)!.cleared).toBe(true);
    expect((await getOrderCostSheets(companyId)).some((s) => s.contractId === cleared.id)).toBe(true);
  });

  it('partially sold: 90% sold, 5% lost, 5% in stock — KG, expenses and stock all say so', async () => {
    await recordKgLosses({ companyId, userId, shipmentId: partial.shipmentId, lossDate: utcDate('2026-08-02'), reason: 'MOISTURE_LOSS', lines: [{ batchId: partial.batches[0], warehouseId, quantityKg: '50' }] });
    await restate();
    const [r] = (await getShipmentProfitability({ companyId })).filter((x) => x.contractId === partial.id);
    expect([r.soldQuantityKg, r.lostQuantityKg, r.remainingQuantityKg].map((v) => v.toFixed(0))).toEqual(['900', '50', '50']);
    expect([r.soldExpenseLocal, r.lostExpenseLocal, r.remainingExpenseLocal].map((v) => v.toFixed(2))).toEqual(['9000.00', '500.00', '500.00']);
    const split = await getShipmentExpenseSplit(companyId, [partial.shipmentId]);
    expect([sumOf(split, (s) => s.soldLocal), sumOf(split, (s) => s.lostLocal), sumOf(split, (s) => s.remainingLocal)].map((v) => v.toFixed(2))).toEqual(['9000.00', '500.00', '500.00']);

    // 42,000 + 10,000 over 1,000 KG = 52.00: loss 2,600, net 900 × (60 − 52) − 2,600.
    const seen = await everywhere(partial.id);
    const figures = ['50.00', '2600.00', '2600.00', '4600.00'];
    for (const [where, v] of Object.entries(seen)) expect([where, ...v.slice(0, 4)]).toEqual([where, ...figures.slice(0, v.length === 2 ? 2 : 4)]);

    const [stock] = await getBatchStock({ companyId, purchaseContractId: partial.id, includeEmpty: true });
    const balance = await prisma.inventoryBalance.findFirstOrThrow({ where: { companyId, batchId: partial.batches[0], warehouseId } });
    expect([stock.availableKg.toFixed(2), dec(balance.onHandKg).toFixed(2), dec(balance.availableKg).toFixed(2)]).toEqual(['50.00', '50.00', '50.00']);
    await expect(sell([{ batchId: partial.batches[0], kg: '50.01', price: '60' }])).rejects.toThrow();
  }, 300_000);

  it('both shipments together: the P&L carries the sum of their losses, once', async () => {
    const list = await getShipmentProfitList({ companyId, from: FROM, to: TO });
    expect(list.totals.kgLoss.local.toFixed(2)).toBe('6945.91');
    expect(list.netProfit.local.toFixed(2)).toBe(list.statementNetProfit.local.toFixed(2));
    const [ledger] = await prisma.$queryRaw<Array<{ v: string }>>`
      SELECT SUM(jl."debitLocal" - jl."creditLocal")::text AS v FROM journal_lines jl JOIN journal_entries je ON je."id" = jl."journalEntryId" JOIN accounts a ON a."id" = jl."accountId"
       WHERE je."companyId" = ${companyId} AND je."status" = 'POSTED' AND a."systemKey" = ${ACCOUNT_KEYS.KG_LOSS_EXPENSE}`;
    expect(dec(ledger.v).toFixed(2)).toBe('6945.91');
    const split = await computeInventorySplit(companyId);
    expect(split.totalGap.abs().lessThan('0.05')).toBe(true);
  });

  it('a new order at 10.50 moves every USD view to the new average, and no dirham figure', async () => {
    const before = { a: await everywhere(cleared.id), rate: (await getReportUsdRate(companyId))! };
    expect(before.rate.toFixed(8)).toBe(dec('10.03812').plus('10.5').dividedBy(2).toFixed(8));
    await order('NEW-1', '10.50', [{ kg: '100', price: '4.00' }], undefined, false);
    const rate = (await getReportUsdRate(companyId))!;
    expect(rate.toFixed(8)).toBe(dec('10.03812').plus('21').dividedBy(3).toFixed(8));
    const after = await everywhere(cleared.id);
    for (const where of ['shipment detail', 'shipment-wise profitability', 'P&L for the shipment', 'P&L by shipment'] as const) {
      expect(after[where].slice(0, 4)).toEqual(before.a[where].slice(0, 4));
      expect([where, after[where][4]]).toEqual([where, dec(after[where][3]).dividedBy(rate).toFixed(2)]);
      expect(after[where][4]).not.toBe(before.a[where][4]);
    }
    // The order itself keeps the rate it was bought and paid at.
    expect((await getOrderCostSheets(companyId)).find((s) => s.contractId === cleared.id)!.rateLocalPerUsd.toFixed(5)).toBe('10.03812');
  }, 300_000);
});

describe('the shared PO rate', () => {
  let first: Awaited<ReturnType<typeof order>>;
  let second: Awaited<ReturnType<typeof order>>;

  beforeAll(async () => {
    await start();
    // Three containers on the first order: still one order, counted once.
    first = await order('R-1020', '10.20', [{ kg: '1000', price: '4.00' }, { kg: '1000', price: '4.00' }, { kg: '1000', price: '4.00' }]);
    second = await order('R-1040', '10.40', [{ kg: '1000', price: '4.00' }]);
    await sell([{ batchId: first.batches[0], kg: '700', price: '50' }, { batchId: second.batches[0], kg: '300', price: '50' }]);
    await restate();
  }, 300_000);

  const usdViews = async () => {
    const [summary, sheets, list, shipments] = await Promise.all([
      getCompanyProfitSummary({ companyId, from: FROM, to: TO }),
      getOrderCostSheets(companyId),
      getShipmentProfitList({ companyId, from: FROM, to: TO }),
      getShipmentProfitability({ companyId }),
    ]);
    const pnl = await getProfitAndLoss({ companyId, from: FROM, to: TO });
    return {
      local: pnl.totals.grossProfitLocal,
      summary: summary.grossProfitUsd,
      'shipment-wise profitability': sumOf(sheets, (s) => s.grossProfitUsd),
      'P&L by shipment': list.totals.grossProfit.usd,
      'shipment detail': sumOf(shipments, (s) => s.grossProfitUsd),
    };
  };
  const allAt = async (rate: Decimal) => {
    const { local, ...views } = await usdViews();
    for (const [where, usd] of Object.entries(views)) expect([where, usd.minus(local.dividedBy(rate)).abs().lessThan('0.02')]).toEqual([where, true]);
  };

  it('10.20 and 10.40 make 10.30, each order once, behind every report', async () => {
    const fx = await getConsolidatedPoRate(companyId);
    expect(fx.orders).toHaveLength(2);
    expect(fx.rate!.toString()).toBe('10.3');
    await allAt(fx.rate!);
  });

  it('a third at 10.50 makes 10.3666…, unrounded', async () => {
    await order('R-1050', '10.50', [{ kg: '1000', price: '4.00' }], undefined, false);
    const fx = await getConsolidatedPoRate(companyId);
    expect(fx.rate!.toFixed(10)).toBe('10.3666666667');
    expect(fx.rate!.times(3).toFixed(10)).toBe('31.1000000000');
    await allAt(fx.rate!);
  });

  it('the invoice keeps its KG-weighted rate, 70% at 10.20 and 30% at 10.40', async () => {
    const [rate] = [...(await getInvoicePoRates({ companyId })).values()];
    expect(rate.toFixed(4)).toBe('10.2600');
  });

  it('counts shipments as orders and containers as containers: 3 orders, 5 containers, not one per record (client, 16 Dec)', async () => {
    // R-1020 with three containers, R-1040 and R-1050 with one each.
    const counts = await getShipmentCountsByOrder(companyId);
    expect(counts.shipments).toBe(3);
    expect(counts.containers).toBe(5);
    expect(counts.activeShipments).toBe(3);
    expect(counts.activeContainers).toBe(5);
    expect(Object.values(counts.containersByStatus).reduce((a, b) => a + b, 0)).toBe(5);
  });

  it('what the customer owes reads the same dollars as the dashboard and reports, not the invoice’s 10.26 (client, 16 Dec)', async () => {
    const rate = (await getReportUsdRate(companyId))!;
    const [shown] = await getReceivables({ companyId, onlyOutstanding: true, usd: 'report' });
    const [books] = await getReceivables({ companyId, onlyOutstanding: true });
    expect(shown.outstandingAmount.toFixed(2)).toBe('50000.00');
    expect(shown.outstandingAmountUsd.toFixed(2)).toBe(toMoney(dec(50000).dividedBy(rate)).toFixed(2));
    expect(shown.originalAmountUsd.toFixed(2)).toBe(shown.outstandingAmountUsd.toFixed(2));
    // The books keep the invoice's own dollars; receipts and the reconciliation work in those.
    expect(books.outstandingAmountUsd.toFixed(2)).toBe(toMoney(dec(50000).dividedBy('10.26')).toFixed(2));
  });

  it('Check the Numbers: every screen states sales, COGS, profit, owed and stock alike; the audit workbook carries the formulas (client, 16 Dec)', async () => {
    const check = await getFigureCheck(companyId);
    expect(check.figures.map((f) => f.key)).toEqual(['sales', 'cogs', 'gross', 'net', 'receivables', 'stock']);
    for (const f of check.figures) expect({ key: f.key, agrees: f.agrees }).toEqual({ key: f.key, agrees: true });
    expect(check.figures.find((f) => f.key === 'receivables')!.local.toFixed(2)).toBe('50000.00');

    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await buildAuditWorkbook({ companyId, companyName: 'Test' })) as unknown as ArrayBuffer);
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Rate', 'Sales and COGS', 'Still owed', 'Stock', 'Screens']);
    const rate = wb.getWorksheet('Rate')!;
    const formulas: string[] = [];
    rate.eachRow((r) => r.eachCell((c) => { if (c.formula) formulas.push(c.formula); }));
    expect(formulas).toEqual(['SUM(C5:C7)', 'COUNT(C5:C7)', 'AVERAGE(C5:C7)']);
    const owed = wb.getWorksheet('Still owed')!;
    expect(owed.getCell('H5').formula).toMatch(/^IFERROR\(G5\/Rate!\$C\$\d+,0\)$/);
  });

  it('the daily alert refuses a caller without the cron secret, and leaves no alert when every screen agrees', async () => {
    const { GET } = await import('@/app/api/cron/figure-check/route');
    process.env.CRON_SECRET = 'test-secret';
    expect((await GET(new Request('http://x/api/cron/figure-check'))).status).toBe(401);
    const ok = await GET(new Request('http://x/api/cron/figure-check', { headers: { authorization: 'Bearer test-secret' } }));
    expect(ok.status).toBe(200);
    expect(await prisma.notification.count({ where: { type: 'FIGURE_MISMATCH' } })).toBe(0);
    delete process.env.CRON_SECRET;
  }, 120_000);

  it('correcting an unlocked order’s rate recalculates the average', async () => {
    await editOrderRate({ companyId, contractId: second.id, userId, rateLocalPerUsd: '10.80' });
    const fx = await getConsolidatedPoRate(companyId);
    expect(fx.rate!.toString()).toBe('10.5'); // (10.20 + 10.80 + 10.50) / 3
    await restate();
    await allAt(fx.rate!);
  }, 120_000);
});
