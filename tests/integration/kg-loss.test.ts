import { beforeAll, describe, expect, it } from 'vitest';
import { prisma, resetDatabase, getContext, createMasters, getCashAccount, utcDate, receiveEverything } from '../helpers';
import { createPurchaseContract, postPurchaseContract } from '@/lib/services/purchase';
import { createExpense, postExpense } from '@/lib/services/expense';
import { createSalesInvoice, postSalesInvoice } from '@/lib/services/sales';
import { computeInventorySplit, restateInventorySplit } from '@/lib/services/inventory-split';
import { recordKgLosses, updateKgLoss, reverseKgLoss, listKgLosses } from '@/lib/services/kg-loss';
import { getBatchCostings } from '@/lib/services/landed-cost';
import { getOrderSalesProgress, getShipmentProfitability, getShipmentExpenseSplit } from '@/lib/services/profitability';
import { getShipmentProfitList } from '@/lib/services/pnl-by-shipment';
import { getProfitAndLoss } from '@/lib/services/reports';
import { getReceivables } from '@/lib/services/receivables';
import { deletePostedEntry } from '@/lib/services/document-lifecycle';
import { ACCOUNT_KEYS } from '@/lib/constants';
import { dec, toMoney } from '@/lib/money';

/**
 * The client's example (10 Dec): shipment received at 41,040 KG, sold to
 * 40,956.92 KG, 83.08 KG left — 44.42 KG of batch 120216 and 38.66 KG of
 * batch 150660 — lost to moisture. Recorded, the stock is cleared, sales stay
 * at 99.80%, clearance is 100%, revenue does not move, and the KG's landed
 * cost moves from Inventory to KG Loss Expense once.
 */

let ctx: Awaited<ReturnType<typeof getContext>>;
let companyId: string;
let userId: string;
let contractId: string;
let shipmentId: string;
let warehouseId: string;
let batchA: string;
let batchB: string;
let masters: Awaited<ReturnType<typeof createMasters>>;

async function balanceOf(systemKey: string) {
  const rows = await prisma.$queryRaw<Array<{ local: string }>>`
    SELECT COALESCE(SUM(jl."debitLocal" - jl."creditLocal"), 0)::text AS local
    FROM journal_lines jl JOIN journal_entries je ON je."id" = jl."journalEntryId" JOIN accounts a ON a."id" = jl."accountId"
    WHERE je."companyId" = ${companyId} AND je."status" = 'POSTED' AND a."systemKey" = ${systemKey}`;
  return toMoney(rows[0]?.local ?? 0);
}

async function unbalanced() {
  const rows = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT je."id" FROM journal_entries je JOIN journal_lines jl ON jl."journalEntryId" = je."id"
    WHERE je."companyId" = ${companyId} AND je."status" = 'POSTED'
    GROUP BY je."id"
    HAVING ABS(SUM(jl."debitUsd" - jl."creditUsd")) > 0.005 OR ABS(SUM(jl."debitLocal" - jl."creditLocal")) > 0.005`;
  return rows.length;
}

async function onHand(batchId: string) {
  const b = await prisma.inventoryBalance.aggregate({ where: { batchId }, _sum: { onHandKg: true } });
  return dec(b._sum.onHandKg ?? 0);
}

async function landedPerKg(batchId: string) {
  const [c] = await getBatchCostings({ companyId, batchIds: [batchId] });
  return dec(c.landedPerKgLocal);
}

async function shipmentExpense(amount: string, date: string) {
  const category = await prisma.expenseCategory.findFirstOrThrow({ where: { companyId, kind: 'SHIPMENT', capitaliseByDefault: true } });
  const cash = await getCashAccount(companyId, 'MAD');
  const expense = await createExpense(
    {
      companyId, expenseDate: utcDate(date), expenseCategoryId: category.id, shipmentId,
      currency: 'MAD', amount, rateToUsd: '10', rateLocalPerUsd: '10', kind: 'SHIPMENT',
      capitaliseToLandedCost: true, allocationMethod: 'PER_CONTAINER', paymentMethod: 'BANK_TRANSFER', cashBankAccountId: cash.id, description: 'Clearing',
    } as never,
    userId,
  );
  await postExpense({ id: expense.id, companyId, userId });
}

async function inStep() {
  await restateInventorySplit({ companyId, userId, trigger: 'kg-loss test' });
  const split = await computeInventorySplit(companyId);
  expect(split.totalGap.abs().lessThan('0.05')).toBe(true);
  expect(split.difference.abs().lessThan('0.01')).toBe(true);
  expect(split.lossCorrections).toEqual([]);
  return split;
}

const lossTotal = async () => (await listKgLosses({ companyId })).reduce((t, r) => t.plus(r.amountLocal), dec(0));

beforeAll(async () => {
  await resetDatabase();
  ctx = await getContext();
  companyId = ctx.morocco.id;
  userId = ctx.admin.id;
  masters = await createMasters(companyId, { currency: 'MAD' });
  warehouseId = masters.warehouses[0].id;
  const contract = await createPurchaseContract(
    {
      companyId, contractDate: utcDate('2026-06-01'), vendorId: masters.vendor.id, currency: 'USD', rateToUsd: '1', rateLocalPerUsd: '10', freightAmount: '0',
      contractReference: 'ICUL/FID/002/SCR15-12/6',
      lines: [
        { itemId: masters.item.id, quantity: '20520', unit: 'KG' as const, unitPrice: '4.00', bagWeightKg: '60', lotNumber: 'KL-L1', batchNumber: '120216', containerNumber: 'KLBOX001' },
        { itemId: masters.item.id, quantity: '20520', unit: 'KG' as const, unitPrice: '4.20', bagWeightKg: '60', lotNumber: 'KL-L2', batchNumber: '150660', containerNumber: 'KLBOX002' },
      ],
    },
    userId,
  );
  await postPurchaseContract({ id: contract.id, companyId, userId });
  contractId = contract.id;
  const batches = await prisma.batch.findMany({ where: { purchaseContractId: contract.id }, orderBy: { batchNumber: 'asc' } });
  [batchA, batchB] = [batches[0].id, batches[1].id];
  shipmentId = batches[0].shipmentId!;
  await receiveEverything({ companyId, purchaseContractId: contract.id, warehouseId, userId, receiptDate: utcDate('2026-07-01') });
  await shipmentExpense('60000', '2026-07-02');
  const invoice = await createSalesInvoice(
    {
      companyId, invoiceDate: utcDate('2026-07-15'), customerId: masters.customer.id, currency: 'MAD', rateToUsd: '10', rateLocalPerUsd: '10',
      lines: [
        { batchId: batchA, warehouseId, quantity: '20475.58', unit: 'KG' as const, unitPrice: '50' },
        { batchId: batchB, warehouseId, quantity: '20481.34', unit: 'KG' as const, unitPrice: '50' },
      ],
    },
    userId,
  );
  await postSalesInvoice({ id: invoice.id, companyId, userId });
  await inStep();
}, 300_000);

describe('KG loss — the client example (44.42 + 38.66 KG)', () => {
  let revenueBefore: string;
  let receivablesBefore: string;
  let soldBefore: string;

  it('starts at 99.80% sold with 83.08 KG left', async () => {
    const progress = (await getOrderSalesProgress(companyId)).get(contractId)!;
    expect(progress.pctLabel).toBe('99.80%');
    expect(progress.remainingKg.toFixed(2)).toBe('83.08');
    expect(progress.cleared).toBe(false);
    expect((await onHand(batchA)).toFixed(2)).toBe('44.42');
    expect((await onHand(batchB)).toFixed(2)).toBe('38.66');
    const pnl = await getProfitAndLoss({ companyId, from: utcDate('2026-01-01'), to: utcDate('2026-12-31') });
    revenueBefore = pnl.totals.revenueLocal.toFixed(2);
    receivablesBefore = (await getReceivables({ companyId })).reduce((t, r) => t.plus(r.outstandingAmount), dec(0)).toFixed(2);
    const b = await prisma.batch.aggregate({ where: { purchaseContractId: contractId }, _sum: { soldQuantityKg: true } });
    soldBefore = dec(b._sum.soldQuantityKg ?? 0).toFixed(3);
  });

  it('refuses more than is available', async () => {
    await expect(
      recordKgLosses({ companyId, userId, shipmentId, lossDate: utcDate('2026-08-01'), reason: 'MOISTURE_LOSS', lines: [{ batchId: batchA, warehouseId, quantityKg: '44.43' }] }),
    ).rejects.toThrow(/only 44\.42 KG available/);
    expect(await prisma.kgLoss.count({ where: { companyId } })).toBe(0);
  });

  it('refuses the same batch twice and another company', async () => {
    await expect(
      recordKgLosses({
        companyId, userId, shipmentId, lossDate: utcDate('2026-08-01'), reason: 'MOISTURE_LOSS',
        lines: [{ batchId: batchA, warehouseId, quantityKg: '1' }, { batchId: batchA, warehouseId, quantityKg: '2' }],
      }),
    ).rejects.toThrow(/listed twice/);
    await expect(
      recordKgLosses({ companyId: ctx.dubai.id, userId, shipmentId, lossDate: utcDate('2026-08-01'), reason: 'MOISTURE_LOSS', lines: [{ batchId: batchA, warehouseId, quantityKg: '1' }] }),
    ).rejects.toThrow();
    expect(await prisma.kgLoss.count()).toBe(0);
  });

  it('records both lines: stock to zero, 100% cleared, sales still 99.80%, revenue unchanged', async () => {
    const perA = await landedPerKg(batchA);
    const perB = await landedPerKg(batchB);
    const created = await recordKgLosses({
      companyId, userId, shipmentId, lossDate: utcDate('2026-08-01'), reason: 'MOISTURE_LOSS', remarks: 'Dried in store',
      lines: [{ batchId: batchA, warehouseId, quantityKg: '44.42' }, { batchId: batchB, warehouseId, quantityKg: '38.66', reason: 'DRYING' }],
    });
    expect(created).toHaveLength(2);
    expect((await onHand(batchA)).toFixed(3)).toBe('0.000');
    expect((await onHand(batchB)).toFixed(3)).toBe('0.000');

    // Valued at the shipment's average landed cost per KG, to two decimals (client, 15 Dec): 83.08 KG × that average, whichever container dried out.
    const average = dec(perA).plus(perB).dividedBy(2).toDecimalPlaces(2); // two containers of the same weight
    const expected = toMoney(dec('83.08').times(average));
    expect(dec(created[0].amountLocal).toFixed(2)).toBe(toMoney(dec('44.42').times(average)).toFixed(2));
    expect(dec(created[1].amountLocal).toFixed(2)).toBe(toMoney(dec('38.66').times(average)).toFixed(2));
    expect(perA.equals(perB)).toBe(false);
    expect((await balanceOf(ACCOUNT_KEYS.KG_LOSS_EXPENSE)).toFixed(2)).toBe(expected.toFixed(2));
    expect(await unbalanced()).toBe(0);

    const progress = (await getOrderSalesProgress(companyId)).get(contractId)!;
    expect(progress.pctLabel).toBe('99.80%');
    expect(progress.state).toBe('soldOut');
    expect(progress.lostKg.toFixed(2)).toBe('83.08');
    expect(progress.remainingKg).toBe(0);
    expect(progress.cleared).toBe(true);
    expect(progress.clearanceLabel).toBe('100.00%');

    // Nothing sold, invoiced or owed moved.
    const b = await prisma.batch.aggregate({ where: { purchaseContractId: contractId }, _sum: { soldQuantityKg: true } });
    expect(dec(b._sum.soldQuantityKg ?? 0).toFixed(3)).toBe(soldBefore);
    const pnl = await getProfitAndLoss({ companyId, from: utcDate('2026-01-01'), to: utcDate('2026-12-31') });
    expect(pnl.totals.revenueLocal.toFixed(2)).toBe(revenueBefore);
    expect((await getReceivables({ companyId })).reduce((t, r) => t.plus(r.outstandingAmount), dec(0)).toFixed(2)).toBe(receivablesBefore);
    expect(pnl.operatingExpenses.some((l) => l.amountLocal.toFixed(2) === expected.toFixed(2))).toBe(true);

    await inStep();
  }, 300_000);

  it('takes the loss off the shipment profit once, and the P&L by shipment still adds up', async () => {
    const rows = await getShipmentProfitability({ companyId });
    const mine = rows.filter((r) => r.contractId === contractId);
    const kgLoss = mine.reduce((t, r) => t.plus(r.kgLossLocal), dec(0));
    expect(kgLoss.minus(await lossTotal()).abs().lessThan('0.05')).toBe(true);
    for (const r of mine) {
      expect(r.netProfitLocal.toFixed(2)).toBe(r.grossProfitLocal.minus(r.otherCostsLocal).minus(r.kgLossLocal).toFixed(2));
      expect(r.remainingQuantityKg.toFixed(3)).toBe('0.000');
      // The lost KG's share of the shipment costs left the shelf with them.
      expect(r.remainingExpenseLocal.abs().lessThan('0.05')).toBe(true);
      // Sold + lost = 100% of the shipment expenses, each counted once.
      expect(r.soldExpenseLocal.plus(r.lostExpenseLocal).minus(r.capitalisedCostLocal).abs().lessThan('0.05')).toBe(true);
      expect(r.lostExpenseLocal.greaterThan(0)).toBe(true);
    }
    const ids = [...new Set(mine.map((r) => r.shipmentId))];
    const split = await getShipmentExpenseSplit(companyId, ids);
    const s = split.reduce((t, x) => ({ total: t.total.plus(x.totalLocal), used: t.used.plus(x.soldLocal).plus(x.lostLocal), rem: t.rem.plus(x.remainingLocal) }), { total: dec(0), used: dec(0), rem: dec(0) });
    expect(s.rem.abs().lessThan('0.05')).toBe(true);
    expect(s.used.minus(s.total).abs().lessThan('0.05')).toBe(true);

    const list = await getShipmentProfitList({ companyId, from: utcDate('2026-01-01'), to: utcDate('2026-12-31') });
    const row = list.rows.find((r) => r.contractId === contractId)!;
    expect(row.kgLoss.local.toFixed(2)).toBe((await balanceOf(ACCOUNT_KEYS.KG_LOSS_EXPENSE)).toFixed(2));
    expect(row.profit.local.toFixed(2)).toBe(row.grossProfit.local.minus(row.kgLoss.local).toFixed(2));
    expect(list.netProfit.local.toFixed(2)).toBe(list.statementNetProfit.local.toFixed(2));
  }, 300_000);

  it('a shipment cost posted after the loss reaches the lost KG, counted once', async () => {
    await shipmentExpense('8304', '2026-08-10');
    await inStep();
    expect((await balanceOf(ACCOUNT_KEYS.KG_LOSS_EXPENSE)).minus(await lossTotal()).abs().lessThan('0.02')).toBe(true);
    expect(await unbalanced()).toBe(0);
  }, 300_000);

  it('an edit corrects stock, books and clearance together', async () => {
    const [a] = (await listKgLosses({ companyId })).filter((r) => r.batchId === batchA);
    await updateKgLoss({ id: a.id, companyId, userId, quantityKg: '40', lossDate: utcDate('2026-08-02'), reason: 'HANDLING_LOSS', remarks: 'Recounted' });
    expect((await onHand(batchA)).toFixed(2)).toBe('4.42');
    const progress = (await getOrderSalesProgress(companyId)).get(contractId)!;
    expect(progress.cleared).toBe(false);
    expect(progress.remainingKg.toFixed(2)).toBe('4.42');
    await inStep();
    expect((await balanceOf(ACCOUNT_KEYS.KG_LOSS_EXPENSE)).minus(await lossTotal()).abs().lessThan('0.02')).toBe(true);
    expect(await prisma.auditLog.count({ where: { companyId, action: 'KG_LOSS_EDITED' } })).toBe(1);
    // It can grow back only to what is there.
    await expect(updateKgLoss({ id: a.id, companyId, userId, quantityKg: '44.43', lossDate: utcDate('2026-08-02'), reason: 'HANDLING_LOSS' })).rejects.toThrow();
    expect(await unbalanced()).toBe(0);
  }, 300_000);

  it('deleting puts the KG back and reverses the entry — from the shipment or the journal', async () => {
    const rows = await listKgLosses({ companyId });
    const b = rows.find((r) => r.batchId === batchB)!;
    await reverseKgLoss({ id: b.id, companyId, userId, reason: 'Entered by mistake' });
    expect((await onHand(batchB)).toFixed(2)).toBe('38.66');
    expect((await prisma.kgLoss.findUniqueOrThrow({ where: { id: b.id } })).status).toBe('REVERSED');

    const a = rows.find((r) => r.batchId === batchA)!;
    const entry = await prisma.journalEntry.findFirstOrThrow({
      where: { companyId, sourceType: 'KG_LOSS', sourceId: a.id, isReversal: false, reversedBy: { is: null } },
    });
    await deletePostedEntry({ companyId, userId, entryId: entry.id, reason: 'Undo from the journal' });
    expect((await onHand(batchA)).toFixed(2)).toBe('44.42');

    await inStep();
    expect((await balanceOf(ACCOUNT_KEYS.KG_LOSS_EXPENSE)).abs().lessThan('0.01')).toBe(true);
    expect((await getOrderSalesProgress(companyId)).get(contractId)!.remainingKg.toFixed(2)).toBe('83.08');
    expect(await listKgLosses({ companyId })).toHaveLength(0);
    expect(await listKgLosses({ companyId: ctx.dubai.id, includeReversed: true })).toHaveLength(0);
    expect(await unbalanced()).toBe(0);
  }, 300_000);
});
