import { beforeAll, describe, expect, it } from 'vitest';
import { prisma, resetDatabase, getContext, createMasters, getCashAccount, utcDate, receiveEverything } from '../helpers';
import { createPurchaseContract, postPurchaseContract } from '@/lib/services/purchase';
import { createExpense, postExpense, reverseExpense } from '@/lib/services/expense';
import { createSalesInvoice, postSalesInvoice } from '@/lib/services/sales';
import { computeInventorySplit, restateInventorySplit } from '@/lib/services/inventory-split';
import { getBatchCostings } from '@/lib/services/landed-cost';
import { getInventoryValuation } from '@/lib/services/stock';
import { getShipmentProfitability, getOrderSalesProgress } from '@/lib/services/profitability';
import { getCostOfSalesBreakdown } from '@/lib/services/cost-of-sales-breakdown';
import { getPayables } from '@/lib/services/receivables';
import { deletePostedEntry } from '@/lib/services/document-lifecycle';
import {
  cancelRoasting,
  completeRoasting,
  getGreenRoastedGrossProfit,
  getRoasting,
  listRoastings,
  roastingFigures,
  sendToRoaster,
  undoRoastingCompletion,
} from '@/lib/services/roasting';
import { ACCOUNT_KEYS } from '@/lib/constants';
import { dec, toMoney } from '@/lib/money';

/**
 * The client's specification, "Coffee Roasting & Batch Costing" (13 Dec), on
 * its own example: 1,000 KG of Vietnam green coffee landed at $4.00 per KG
 * (MAD 40 at the order's 10.00). 200 KG go to the roaster; 36 KG are lost;
 * the roasting bill is $100. 164 KG of roasted coffee cost $900, $5.4878 per
 * KG. 100 KG of it sell at $7 (MAD 70): revenue $700, cost of sales $548.78,
 * gross profit $151.22, and 64 KG are left worth $351.22.
 */

let companyId: string;
let userId: string;
let contractId: string;
let shipmentId: string;
let warehouseId: string;
let greenBatch: string;
let roasterId: string;
let masters: Awaited<ReturnType<typeof createMasters>>;

async function balanceOf(systemKey: string) {
  const rows = await prisma.$queryRaw<Array<{ local: string; usd: string }>>`
    SELECT COALESCE(SUM(jl."debitLocal" - jl."creditLocal"), 0)::text AS local, COALESCE(SUM(jl."debitUsd" - jl."creditUsd"), 0)::text AS usd
    FROM journal_lines jl JOIN journal_entries je ON je."id" = jl."journalEntryId" JOIN accounts a ON a."id" = jl."accountId"
    WHERE je."companyId" = ${companyId} AND je."status" = 'POSTED' AND a."systemKey" = ${systemKey}`;
  return { local: toMoney(rows[0]?.local ?? 0), usd: toMoney(rows[0]?.usd ?? 0) };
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

async function inStep() {
  await restateInventorySplit({ companyId, userId, trigger: 'roasting test' });
  const split = await computeInventorySplit(companyId);
  expect(split.totalGap.abs().lessThan('0.05')).toBe(true);
  expect(split.difference.abs().lessThan('0.01')).toBe(true);
  expect(split.wipCorrection.isZero()).toBe(true);
  expect(split.abnormalCorrection.isZero()).toBe(true);
  return split;
}

async function valuation() {
  const lines = await getInventoryValuation(companyId);
  const of = (form: 'GREEN' | 'ROASTED') => lines.filter((l) => l.itemForm === form);
  const total = (ls: typeof lines, f: (l: (typeof lines)[number]) => ReturnType<typeof dec>) => ls.reduce((t, l) => t.plus(f(l)), dec(0));
  return {
    greenKg: total(of('GREEN'), (l) => l.onHandKg),
    greenLocal: total(of('GREEN'), (l) => l.valueLocal),
    roastedKg: total(of('ROASTED'), (l) => l.onHandKg),
    roastedLocal: total(of('ROASTED'), (l) => l.valueLocal),
    roastedUsd: total(of('ROASTED'), (l) => l.valueUsd),
  };
}

const bill = (amount: string, extra: Record<string, unknown> = {}) => ({
  description: 'Roasting bill',
  amount,
  currency: 'USD',
  rateToUsd: '1',
  rateLocalPerUsd: '10',
  vendorId: roasterId,
  reference: 'RB-1001',
  ...extra,
});

beforeAll(async () => {
  await resetDatabase();
  const ctx = await getContext();
  companyId = ctx.morocco.id;
  userId = ctx.admin.id;
  masters = await createMasters(companyId, { currency: 'MAD' });
  warehouseId = masters.warehouses[0].id;
  const roaster = await prisma.vendor.create({
    data: { companyId, vendorCode: 'ROAST-1', vendorName: 'Casablanca Roasting Works', country: 'Morocco', primaryCurrency: 'USD', paymentTermDays: 30 },
  });
  roasterId = roaster.id;
  const contract = await createPurchaseContract(
    {
      companyId, contractDate: utcDate('2026-06-01'), vendorId: masters.vendor.id, currency: 'USD', rateToUsd: '1', rateLocalPerUsd: '10', freightAmount: '0',
      contractReference: 'VN/ROAST/2026/1',
      lines: [{ itemId: masters.item.id, quantity: '1000', unit: 'KG' as const, unitPrice: '4.00', bagWeightKg: '60', lotNumber: 'VN-LOT-1', batchNumber: 'VN-GREEN-1', containerNumber: 'VNBOX001' }],
    },
    userId,
  );
  await postPurchaseContract({ id: contract.id, companyId, userId });
  contractId = contract.id;
  const batch = await prisma.batch.findFirstOrThrow({ where: { purchaseContractId: contract.id } });
  greenBatch = batch.id;
  shipmentId = batch.shipmentId!;
  await receiveEverything({ companyId, purchaseContractId: contract.id, warehouseId, userId, receiptDate: utcDate('2026-07-01') });
  await inStep();
}, 300_000);

describe('Roasting — the PDF example (200 KG, 36 KG loss, $100 bill)', () => {
  let roastingId: string;
  let roastedBatch: string;

  it('works out the figures exactly as the specification', () => {
    const f = roastingFigures({
      inputKg: dec(200), lossKg: dec(36), abnormalLossKg: dec(0),
      greenCostPerKgLocal: dec(40), greenCostPerKgUsd: dec(4), greenCostLocal: dec(8000), greenCostUsd: dec(800),
      chargesLocal: dec(1000), chargesUsd: dec(100),
    });
    expect(f.lossPct.toFixed(2)).toBe('18.00');
    expect(f.outputKg.toFixed(3)).toBe('164.000');
    expect(f.roastedCostUsd.toFixed(2)).toBe('900.00');
    expect(f.roastedCostPerKgUsd.toFixed(4)).toBe('5.4878');
    expect(f.roastedCostPerKgUsd.toFixed(2)).toBe('5.49');
    // The 30 KG case: 15%, 170 KG, $5.29.
    const g = roastingFigures({
      inputKg: dec(200), lossKg: dec(30), abnormalLossKg: dec(0),
      greenCostPerKgLocal: dec(40), greenCostPerKgUsd: dec(4), greenCostLocal: dec(8000), greenCostUsd: dec(800),
      chargesLocal: dec(1000), chargesUsd: dec(100),
    });
    expect(g.lossPct.toFixed(2)).toBe('15.00');
    expect(g.outputKg.toFixed(0)).toBe('170');
    expect(g.roastedCostPerKgUsd.toFixed(2)).toBe('5.29');
  });

  it('starts with 1,000 KG green at $4.00 ($4,000)', async () => {
    const [c] = await getBatchCostings({ companyId, batchIds: [greenBatch] });
    expect(dec(c.landedPerKgUsd).toFixed(2)).toBe('4.00');
    expect(dec(c.landedPerKgLocal).toFixed(2)).toBe('40.00');
    const v = await valuation();
    expect(v.greenKg.toFixed(0)).toBe('1000');
    expect(v.greenLocal.toFixed(2)).toBe('40000.00');
  });

  it('refuses more than is available, nothing, and a negative or total loss', async () => {
    await expect(sendToRoaster({ companyId, userId, greenBatchId: greenBatch, warehouseId, inputKg: '1000.5', sentDate: utcDate('2026-07-10') })).rejects.toThrow(/only 1000\.00 KG available/);
    await expect(sendToRoaster({ companyId, userId, greenBatchId: greenBatch, warehouseId, inputKg: '0', sentDate: utcDate('2026-07-10') })).rejects.toThrow(/more than zero/);
    expect(() => roastingFigures({ inputKg: dec(200), lossKg: dec(-1), abnormalLossKg: dec(0), greenCostPerKgLocal: dec(40), greenCostPerKgUsd: dec(4), greenCostLocal: dec(8000), greenCostUsd: dec(800), chargesLocal: dec(0), chargesUsd: dec(0) })).toThrow(/negative/);
    expect(() => roastingFigures({ inputKg: dec(200), lossKg: dec(200), abnormalLossKg: dec(0), greenCostPerKgLocal: dec(40), greenCostPerKgUsd: dec(4), greenCostLocal: dec(8000), greenCostUsd: dec(800), chargesLocal: dec(0), chargesUsd: dec(0) })).toThrow(/less than the batch quantity/);
    expect(await prisma.roastingBatch.count({ where: { companyId } })).toBe(0);
  });

  it('sends 200 KG: green 1,000 → 800 KG, the full 200 KG out of stock into Work in Progress', async () => {
    const row = await sendToRoaster({ companyId, userId, greenBatchId: greenBatch, warehouseId, inputKg: '200', sentDate: utcDate('2026-07-10'), vendorId: roasterId });
    roastingId = row.id;
    expect(row.status).toBe('IN_ROASTING');
    expect(dec(row.greenCostLocal).toFixed(2)).toBe('8000.00');
    expect(dec(row.greenCostUsd).toFixed(2)).toBe('800.00');
    expect((await onHand(greenBatch)).toFixed(0)).toBe('800');
    expect((await balanceOf(ACCOUNT_KEYS.ROASTING_WIP)).local.toFixed(2)).toBe('8000.00');
    const v = await valuation();
    expect(v.greenLocal.toFixed(2)).toBe('32000.00'); // $3,200
    expect(await unbalanced()).toBe(0);
    await inStep();
  });

  it('refuses a completion whose loss is the whole batch, and books nothing for it', async () => {
    await expect(completeRoasting({ id: roastingId, companyId, userId, completedDate: utcDate('2026-07-12'), lossKg: '200', charges: [bill('100')] })).rejects.toThrow(/less than the batch quantity/);
    expect(await prisma.expense.count({ where: { companyId, roastingBatchId: roastingId } })).toBe(0);
  });

  it('completes: 164 KG roasted at $900 = $5.4878 per KG, the bill owed to the roaster', async () => {
    const saved = await completeRoasting({ id: roastingId, companyId, userId, completedDate: utcDate('2026-07-12'), lossKg: '36', charges: [bill('100')] });
    expect(saved.status).toBe('COMPLETED');
    expect(dec(saved.outputKg!).toFixed(3)).toBe('164.000');
    expect(dec(saved.chargesUsd).toFixed(2)).toBe('100.00');
    expect(dec(saved.chargesLocal).toFixed(2)).toBe('1000.00');
    expect(dec(saved.roastedCostUsd!).toFixed(2)).toBe('900.00');
    expect(dec(saved.roastedCostLocal!).toFixed(2)).toBe('9000.00');
    expect(dec(saved.roastedCostPerKgUsd!).toFixed(8)).toBe('5.48780488');
    expect(dec(saved.roastedCostPerKgUsd!).toFixed(2)).toBe('5.49');
    roastedBatch = saved.roastedBatchId!;

    // A separate roasted item and batch, linked to the green.
    const b = await prisma.batch.findUniqueOrThrow({ where: { id: roastedBatch }, include: { item: true } });
    expect(b.item.form).toBe('ROASTED');
    expect(b.item.greenItemId).toBe(masters.item.id);
    expect(b.purchaseContractId).toBeNull();
    expect(b.shipmentId).toBeNull();
    expect((await onHand(roastedBatch)).toFixed(0)).toBe('164');
    const [costing] = await getBatchCostings({ companyId, batchIds: [roastedBatch] });
    expect(dec(costing.landedUsd).toFixed(2)).toBe('900.00');
    expect(dec(costing.landedPerKgLocal).toFixed(4)).toBe('54.8780');

    // Work in Progress cleared; the normal loss is in the roasted cost, never expensed.
    expect((await balanceOf(ACCOUNT_KEYS.ROASTING_WIP)).local.toFixed(2)).toBe('0.00');
    expect((await balanceOf(ACCOUNT_KEYS.ABNORMAL_ROASTING_LOSS)).local.toFixed(2)).toBe('0.00');
    expect((await balanceOf(ACCOUNT_KEYS.KG_LOSS_EXPENSE)).local.toFixed(2)).toBe('0.00');
    // Inventory $4,000 → $4,100: green 800 KG $3,200 + roasted 164 KG $900.
    const v = await valuation();
    expect(v.greenKg.toFixed(0)).toBe('800');
    expect(v.greenLocal.toFixed(2)).toBe('32000.00');
    expect(v.roastedKg.toFixed(0)).toBe('164');
    expect(v.roastedLocal.toFixed(2)).toBe('9000.00');
    expect(v.roastedUsd.toFixed(2)).toBe('900.00');
    expect((await balanceOf(ACCOUNT_KEYS.INVENTORY)).local.toFixed(2)).toBe('41000.00');
    expect((await balanceOf(ACCOUNT_KEYS.INVENTORY)).usd.toFixed(2)).toBe('4100.00');

    // Unpaid: a payable to the roaster, $100 — once.
    const payables = await getPayables({ companyId, vendorId: roasterId });
    expect(payables.length).toBe(1);
    expect(payables[0].outstandingAmount.toFixed(2)).toBe('100.00');
    expect(await prisma.expense.count({ where: { companyId, roastingBatchId: roastingId, status: 'POSTED' } })).toBe(1);
    expect(await unbalanced()).toBe(0);
    await inStep();
  });

  it('the green order shows 200 KG roasted, not 200 KG remaining', async () => {
    const [p] = await getShipmentProfitability({ companyId, shipmentId });
    expect(p.roastedQuantityKg.toFixed(0)).toBe('200');
    expect(p.remainingQuantityKg.toFixed(0)).toBe('800');
    expect(p.roastedCostLocal.toFixed(2)).toBe('8000.00');
    // Sales progress: the 200 KG roasted are cleared from the order, never counted as sold.
    const progress = (await getOrderSalesProgress(companyId)).get(contractId);
    expect(progress?.roastedKg).toBe(200);
    expect(progress?.soldKg).toBe(0);
    expect(progress?.remainingKg).toBe(800);
  });

  it('a roasting charge cannot be changed or entered outside its batch', async () => {
    const expense = await prisma.expense.findFirstOrThrow({ where: { companyId, roastingBatchId: roastingId } });
    await expect(reverseExpense({ id: expense.id, companyId, userId, reason: 'test' })).rejects.toThrow(/roasting batch/);
    const cash = await getCashAccount(companyId, 'MAD');
    await expect(
      createExpense(
        { companyId, expenseDate: utcDate('2026-07-12'), expenseCategoryId: expense.expenseCategoryId, currency: 'MAD', amount: '100', rateToUsd: '10', rateLocalPerUsd: '10', kind: 'GENERAL', cashBankAccountId: cash.id } as never,
        userId,
      ),
    ).rejects.toThrow(/entered on a roasting batch/);
  });

  it('sells 100 KG at $7: revenue $700, cost of sales $548.78, gross profit $151.22, 64 KG left $351.22', async () => {
    const invoice = await createSalesInvoice(
      {
        companyId, invoiceDate: utcDate('2026-07-20'), customerId: masters.customer.id, currency: 'MAD', rateToUsd: '10', rateLocalPerUsd: '10',
        lines: [{ batchId: roastedBatch, warehouseId, quantity: '100', unit: 'KG' as const, unitPrice: '70' }],
      },
      userId,
    );
    await postSalesInvoice({ id: invoice.id, companyId, userId });
    await inStep();
    expect((await onHand(roastedBatch)).toFixed(0)).toBe('64');
    const cogs = await balanceOf(ACCOUNT_KEYS.COST_OF_GOODS_SOLD);
    // The ledger carries four places: MAD 5,487.805 (100 KG × MAD 54.8780 at the dollar cost's four places), within half a centime of the costing.
    expect(cogs.local.minus('5487.80').abs().lessThanOrEqualTo('0.01')).toBe(true);
    expect(cogs.usd.toFixed(2)).toBe('548.78');
    const v = await valuation();
    expect(v.roastedUsd.toFixed(2)).toBe('351.22');
    expect(v.roastedLocal.toFixed(2)).toBe('3512.20');

    const split = await getGreenRoastedGrossProfit({ companyId });
    expect(split.roasted.revenueLocal.toFixed(2)).toBe('7000.00');
    expect(split.roasted.cogsLocal.toFixed(2)).toBe('5487.80');
    expect(split.roasted.grossProfitLocal.toFixed(2)).toBe('1512.20'); // $151.22
    expect(split.green.revenueLocal.toFixed(2)).toBe('0.00');
    // The cost of sales by order lists it as roasted coffee, not "No purchase order".
    const breakdown = await getCostOfSalesBreakdown({ companyId });
    expect(breakdown.byOrder.map((o) => o.reference)).toContain('VN/ROAST/2026/1 — Roasted coffee');
    expect(breakdown.byOrder.map((o) => o.reference)).not.toContain('No purchase order');
    expect(await unbalanced()).toBe(0);
  });

  it('green sales stay apart from roasted sales', async () => {
    const invoice = await createSalesInvoice(
      {
        companyId, invoiceDate: utcDate('2026-07-21'), customerId: masters.customer.id, currency: 'MAD', rateToUsd: '10', rateLocalPerUsd: '10',
        lines: [{ batchId: greenBatch, warehouseId, quantity: '100', unit: 'KG' as const, unitPrice: '50' }],
      },
      userId,
    );
    await postSalesInvoice({ id: invoice.id, companyId, userId });
    await inStep();
    const split = await getGreenRoastedGrossProfit({ companyId });
    expect(split.green.revenueLocal.toFixed(2)).toBe('5000.00');
    expect(split.green.cogsLocal.toFixed(2)).toBe('4000.00');
    expect(split.green.grossProfitLocal.toFixed(2)).toBe('1000.00');
    expect(split.roasted.grossProfitLocal.toFixed(2)).toBe('1512.20');
    // Together they are the ledger's cost of sales.
    expect((await balanceOf(ACCOUNT_KEYS.COST_OF_GOODS_SOLD)).local.minus(split.green.cogsLocal.plus(split.roasted.cogsLocal)).abs().lessThanOrEqualTo('0.01')).toBe(true);
  });

  it('cannot undo a completion once the roasted coffee has sold', async () => {
    await expect(undoRoastingCompletion({ id: roastingId, companyId, userId, reason: 'test' })).rejects.toThrow(/already been sold/);
  });

  it('a shipment cost on the green order later reaches the roasted coffee, and the books stay in step', async () => {
    const category = await prisma.expenseCategory.findFirstOrThrow({ where: { companyId, kind: 'SHIPMENT', capitaliseByDefault: true } });
    const cash = await getCashAccount(companyId, 'MAD');
    const expense = await createExpense(
      {
        companyId, expenseDate: utcDate('2026-07-25'), expenseCategoryId: category.id, shipmentId,
        currency: 'MAD', amount: '10000', rateToUsd: '10', rateLocalPerUsd: '10', kind: 'SHIPMENT',
        capitaliseToLandedCost: true, paymentMethod: 'BANK_TRANSFER', cashBankAccountId: cash.id, description: 'Late clearing',
      } as never,
      userId,
    );
    await postExpense({ id: expense.id, companyId, userId });
    await inStep();
    // MAD 10 more per green KG: the 200 KG roasted carry MAD 2,000 more → 11,000 / 164.
    const [c] = await getBatchCostings({ companyId, batchIds: [roastedBatch] });
    expect(dec(c.landedLocal).toFixed(2)).toBe('11000.00');
    expect(dec(c.landedUsd).toFixed(2)).toBe('1100.00');
    const b = await prisma.batch.findUniqueOrThrow({ where: { id: roastedBatch } });
    expect(dec(b.landedUnitCostUsd).toFixed(4)).toBe('6.7073');
    expect(await unbalanced()).toBe(0);
  });
});

describe('Roasting — the 30 KG case, abnormal loss, cancel and undo', () => {
  it('200 KG with 30 KG lost: 170 KG at $5.29 per KG (before the later cost)', async () => {
    const row = await sendToRoaster({ companyId, userId, greenBatchId: greenBatch, warehouseId, inputKg: '200', sentDate: utcDate('2026-07-26') });
    const [g] = await getBatchCostings({ companyId, batchIds: [greenBatch] });
    expect(dec(row.greenCostPerKgUsd).toFixed(2)).toBe(dec(g.landedPerKgUsd).toFixed(2)); // $5.00 now
    const saved = await completeRoasting({ id: row.id, companyId, userId, completedDate: utcDate('2026-07-27'), lossKg: '30', charges: [bill('100')] });
    expect(dec(saved.outputKg!).toFixed(0)).toBe('170');
    // 200 × $5.00 + $100 = $1,100 / 170.
    expect(dec(saved.roastedCostUsd!).toFixed(2)).toBe('1100.00');
    expect(dec(saved.roastedCostPerKgUsd!).toFixed(2)).toBe('6.47');
    await inStep();
  });

  it('an abnormal loss is expensed on its own at the green cost; a charge paid from the bank is not a payable', async () => {
    const cash = await getCashAccount(companyId, 'MAD');
    const row = await sendToRoaster({ companyId, userId, greenBatchId: greenBatch, warehouseId, inputKg: '100', sentDate: utcDate('2026-07-28') });
    const payablesBefore = (await getPayables({ companyId, vendorId: roasterId })).length;
    const saved = await completeRoasting({
      id: row.id, companyId, userId, completedDate: utcDate('2026-07-29'), lossKg: '15', abnormalLossKg: '5',
      charges: [{ description: 'Roasting bill', amount: '500', currency: 'MAD', rateToUsd: '10', cashBankAccountId: cash.id }],
    });
    // 100 − 15 − 5 = 80 KG; green MAD 50 / KG now: (100 − 5) × 50 + 500 = 5,250.
    expect(dec(saved.outputKg!).toFixed(0)).toBe('80');
    expect(dec(saved.abnormalLossLocal).toFixed(2)).toBe('250.00');
    expect(dec(saved.roastedCostLocal!).toFixed(2)).toBe('5250.00');
    expect((await balanceOf(ACCOUNT_KEYS.ABNORMAL_ROASTING_LOSS)).local.toFixed(2)).toBe('250.00');
    expect((await getPayables({ companyId, vendorId: roasterId })).length).toBe(payablesBefore);
    expect(await unbalanced()).toBe(0);
    await inStep();
  });

  it('cancelled at the roaster: the green coffee comes back and the entry is mirrored', async () => {
    const before = await onHand(greenBatch);
    const wipBefore = (await balanceOf(ACCOUNT_KEYS.ROASTING_WIP)).local;
    const row = await sendToRoaster({ companyId, userId, greenBatchId: greenBatch, warehouseId, inputKg: '50', sentDate: utcDate('2026-07-30') });
    expect((await onHand(greenBatch)).toFixed(0)).toBe(before.minus(50).toFixed(0));
    await expect(cancelRoasting({ id: row.id, companyId, userId, reason: '' })).rejects.toThrow(/Say why/);
    await cancelRoasting({ id: row.id, companyId, userId, reason: 'Roaster closed' });
    expect((await onHand(greenBatch)).toFixed(0)).toBe(before.toFixed(0));
    expect((await balanceOf(ACCOUNT_KEYS.ROASTING_WIP)).local.toFixed(2)).toBe(wipBefore.toFixed(2));
    await expect(completeRoasting({ id: row.id, companyId, userId, completedDate: utcDate('2026-07-31'), lossKg: '5', charges: [] })).rejects.toThrow(/cancelled/);
    await inStep();
  });

  it('a completion entered wrongly is undone (from the journal too) and completed again', async () => {
    const row = await sendToRoaster({ companyId, userId, greenBatchId: greenBatch, warehouseId, inputKg: '100', sentDate: utcDate('2026-08-01') });
    const first = await completeRoasting({ id: row.id, companyId, userId, completedDate: utcDate('2026-08-02'), lossKg: '50', charges: [bill('80')] });
    const payablesWith = (await getPayables({ companyId, vendorId: roasterId, onlyOutstanding: true })).length;
    // Deleted from the journal: the completion as a whole is undone.
    const entry = await prisma.journalEntry.findFirstOrThrow({ where: { companyId, sourceType: 'ROASTING', sourceId: `${row.id}:completion`, isReversal: false } });
    await deletePostedEntry({ companyId, userId, entryId: entry.id, reason: 'Wrong loss' });
    const back = await prisma.roastingBatch.findUniqueOrThrow({ where: { id: row.id } });
    expect(back.status).toBe('IN_ROASTING');
    expect((await onHand(first.roastedBatchId!)).toFixed(0)).toBe('0');
    expect((await getPayables({ companyId, vendorId: roasterId, onlyOutstanding: true })).length).toBe(payablesWith - 1);
    expect((await balanceOf(ACCOUNT_KEYS.ROASTING_WIP)).local.toFixed(2)).toBe(dec(back.greenCostLocal).toFixed(2));
    await inStep();

    const again = await completeRoasting({ id: row.id, companyId, userId, completedDate: utcDate('2026-08-03'), lossKg: '16', charges: [bill('80')] });
    expect(dec(again.outputKg!).toFixed(0)).toBe('84');
    expect(again.roastedBatchId).not.toBe(first.roastedBatchId);
    const detail = await getRoasting(companyId, row.id);
    expect(detail!.charges.map((c) => c.status)).toEqual(['REVERSED', 'POSTED']);
    expect(detail!.history.map((h) => h.action)).toEqual(['ROASTING_SENT', 'ROASTING_COMPLETED', 'ROASTING_COMPLETION_UNDONE', 'ROASTING_COMPLETED']);
    expect(await unbalanced()).toBe(0);
    await inStep();
  });

  it('keeps every batch in its history, this company only', async () => {
    const rows = await listRoastings({ companyId });
    expect(rows.length).toBe(5);
    expect(rows.filter((r) => r.status === 'COMPLETED').length).toBe(4);
    expect(rows.filter((r) => r.status === 'CANCELLED').length).toBe(1);
    const ctx = await getContext();
    expect((await listRoastings({ companyId: ctx.dubai.id })).length).toBe(0);
    await expect(sendToRoaster({ companyId: ctx.dubai.id, userId, greenBatchId: greenBatch, warehouseId, inputKg: '1', sentDate: utcDate('2026-08-04') })).rejects.toThrow(/not found|Batch/i);
  });
});
