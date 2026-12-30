import { beforeAll, describe, expect, it } from 'vitest';
import { prisma, resetDatabase, getContext, createMasters, getCashAccount, utcDate, receiveEverything } from '../helpers';
import { createPurchaseContract, postPurchaseContract } from '@/lib/services/purchase';
import { createExpense, postExpense, reverseExpense } from '@/lib/services/expense';
import { createSalesInvoice, postSalesInvoice, reverseSalesInvoice } from '@/lib/services/sales';
import { computeInventorySplit, restateInventorySplit } from '@/lib/services/inventory-split';
import { getBatchCostings } from '@/lib/services/landed-cost';
import { getBatchStock, getInventoryValuation, getSellableStock } from '@/lib/services/stock';
import { getItemProfitability } from '@/lib/services/item-profitability';
import { getCostOfSalesBreakdown } from '@/lib/services/cost-of-sales-breakdown';
import { getExpenseSplit, getProfitAndLoss } from '@/lib/services/reports';
import { deletePostedEntry } from '@/lib/services/document-lifecycle';
import { completeRoasting, getGreenRoastedGrossProfit, getGreenRoastedSplit, getRoastedBatchResults, sendToRoaster, undoRoastingCompletion } from '@/lib/services/roasting';
import { createBlend, deleteBlend, editBlend, getBlend, getBlendableStock, listBlends, type BlendInput } from '@/lib/services/blending';
import { getFigureCheck } from '@/lib/services/figure-check';
import { poRateForLines } from '@/lib/services/invoice-po-rate';
import { ACCOUNT_KEYS } from '@/lib/constants';
import { dec, toMoney } from '@/lib/money';

/**
 * Blend Calculation (client, 30 Dec), on a worked example. Two green coffees
 * at MAD 40 and MAD 20 per KG. 100 KG of each is roasted, losing 20 KG, with a
 * roasting bill of MAD 800: roasted Ethiopia costs (4,000 + 800) / 80 = 60 per
 * KG, roasted Vietnam (2,000 + 800) / 80 = 35. A 5 KG blend, 70% / 30%:
 *
 *   3.5 KG × 60 + 1.5 KG × 35 = 210 + 52.50 = 262.50
 *   blending expense 10 per KG × 5 KG          =  50.00
 *   blend                                      = 312.50, 62.50 per KG
 */

let companyId: string;
let userId: string;
let warehouseId: string;
let secondWarehouseId: string;
let greenA: string;
let greenB: string;
let shipmentA: string;
let roastedA: string;
let roastedB: string;
let roastingA: string;
let cashId: string;
let masters: Awaited<ReturnType<typeof createMasters>>;

async function balanceOf(systemKey: string) {
  const rows = await prisma.$queryRaw<Array<{ local: string; usd: string }>>`
    SELECT COALESCE(SUM(jl."debitLocal" - jl."creditLocal"), 0)::text AS local, COALESCE(SUM(jl."debitUsd" - jl."creditUsd"), 0)::text AS usd
    FROM journal_lines jl JOIN journal_entries je ON je."id" = jl."journalEntryId" JOIN accounts a ON a."id" = jl."accountId"
    WHERE je."companyId" = ${companyId} AND je."status" = 'POSTED' AND a."systemKey" = ${systemKey}`;
  return { local: toMoney(rows[0]?.local ?? 0), usd: toMoney(rows[0]?.usd ?? 0) };
}

async function cashBalance() {
  const { glAccountId } = await prisma.cashBankAccount.findUniqueOrThrow({ where: { id: cashId } });
  const t = await prisma.journalLine.aggregate({ where: { accountId: glAccountId, journalEntry: { status: 'POSTED' } }, _sum: { debitLocal: true, creditLocal: true } });
  return dec(t._sum.debitLocal ?? 0).minus(t._sum.creditLocal ?? 0);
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
  await restateInventorySplit({ companyId, userId, trigger: 'blending test' });
  const split = await computeInventorySplit(companyId);
  expect(split.totalGap.abs().lessThan('0.05')).toBe(true);
  expect(split.difference.abs().lessThan('0.01')).toBe(true);
  expect(await unbalanced()).toBe(0);
  expect((await balanceOf(ACCOUNT_KEYS.BLENDING_WIP)).local.toFixed(2)).toBe('0.00');
  return split;
}

async function buy(reference: string, itemId: string, price: string, rate: string) {
  const contract = await createPurchaseContract(
    {
      companyId, contractDate: utcDate('2026-06-01'), vendorId: masters.vendor.id, currency: 'USD', rateToUsd: '1', rateLocalPerUsd: rate, freightAmount: '0', contractReference: reference,
      lines: [{ itemId, quantity: '1000', unit: 'KG' as const, unitPrice: price, bagWeightKg: '60', lotNumber: `${reference}-LOT`, batchNumber: `${reference}-GREEN`, containerNumber: `${reference}-BOX` }],
    },
    userId,
  );
  await postPurchaseContract({ id: contract.id, companyId, userId });
  await receiveEverything({ companyId, purchaseContractId: contract.id, warehouseId, userId, receiptDate: utcDate('2026-07-01') });
  return prisma.batch.findFirstOrThrow({ where: { purchaseContractId: contract.id } });
}

async function roast(greenBatchId: string) {
  const row = await sendToRoaster({ companyId, userId, greenBatchId, warehouseId, inputKg: '100', sentDate: utcDate('2026-07-05') });
  return completeRoasting({ id: row.id, companyId, userId, completedDate: utcDate('2026-07-08'), lossKg: '20', charges: [{ description: 'Roasting bill', amount: '800', currency: 'MAD', rateToUsd: '10', cashBankAccountId: cashId }] });
}

const recipe = (extra: Partial<BlendInput> = {}): BlendInput => ({
  companyId,
  userId,
  name: 'Karachi House',
  grind: 'POWDER',
  blendDate: utcDate('2026-07-10'),
  warehouseId,
  totalKg: '5',
  coffees: [
    { batchId: roastedA, warehouseId, sharePct: '70' },
    { batchId: roastedB, warehouseId, sharePct: '30' },
  ],
  charges: [{ description: 'Blending expense', ratePerKg: '10' }],
  ...extra,
});

async function sell(batchId: string, quantity: string, unitPrice: string, date: string) {
  const invoice = await createSalesInvoice(
    { companyId, invoiceDate: utcDate(date), customerId: masters.customer.id, currency: 'MAD', rateToUsd: '10', rateLocalPerUsd: '10', lines: [{ batchId, warehouseId, quantity, unit: 'KG' as const, unitPrice }] },
    userId,
  );
  await postSalesInvoice({ id: invoice.id, companyId, userId });
  return invoice;
}

beforeAll(async () => {
  await resetDatabase();
  const ctx = await getContext();
  companyId = ctx.morocco.id;
  userId = ctx.admin.id;
  masters = await createMasters(companyId, { currency: 'MAD' });
  warehouseId = masters.warehouses[0].id;
  secondWarehouseId = (await prisma.warehouse.create({ data: { companyId, code: 'BLD-2', name: 'Shop' } })).id;
  cashId = (await getCashAccount(companyId, 'MAD')).id;
  const vietnam = await prisma.coffeeItem.create({ data: { companyId, itemCode: 'VN-ROB', itemName: 'Vietnam Robusta', coffeeType: 'ROBUSTA', originCountry: 'Vietnam' } });
  const a = await buy('ET-1', masters.item.id, '4.00', '10');
  const b = await buy('VN-1', vietnam.id, '2.00', '10');
  greenA = a.id;
  greenB = b.id;
  shipmentA = a.shipmentId!;
  const ra = await roast(greenA);
  const rb = await roast(greenB);
  roastingA = ra.id;
  roastedA = ra.roastedBatchId!;
  roastedB = rb.roastedBatchId!;
  await inStep();
}, 300_000);

describe('Blend — 5 KG, 70% / 30%, at the roasted cost plus the blending expense', () => {
  let blendId: string;
  let blendBatch: string;

  it('offers roasted coffee only, at its roasted cost per KG', async () => {
    const stock = await getBlendableStock(companyId);
    expect(stock.map((s) => s.batchId).sort()).toEqual([roastedA, roastedB].sort());
    expect(stock.find((s) => s.batchId === roastedA)!.perKgLocal.toFixed(2)).toBe('60.00');
    expect(stock.find((s) => s.batchId === roastedB)!.perKgLocal.toFixed(2)).toBe('35.00');
  });

  it('refuses green coffee, shares off 100%, a coffee twice, more than there is, and a date before the roast', async () => {
    await expect(createBlend(recipe({ coffees: [{ batchId: greenA, warehouseId, sharePct: '100' }] }))).rejects.toThrow(/roasted coffee only/);
    await expect(createBlend(recipe({ coffees: [{ batchId: roastedA, warehouseId, sharePct: '70' }, { batchId: roastedB, warehouseId, sharePct: '20' }] }))).rejects.toThrow(/add up to 90\.00%/);
    await expect(createBlend(recipe({ coffees: [{ batchId: roastedA, warehouseId, sharePct: '70' }, { batchId: roastedA, warehouseId, sharePct: '30' }] }))).rejects.toThrow(/twice/);
    await expect(createBlend(recipe({ totalKg: '200' }))).rejects.toThrow(/only 80\.00 KG/);
    await expect(createBlend(recipe({ lossKg: '5' }))).rejects.toThrow(/must be less than the blend/);
    await expect(createBlend(recipe({ blendDate: utcDate('2026-07-07') }))).rejects.toThrow(/cannot be dated before/);
    await expect(createBlend(recipe({ name: '  ' }))).rejects.toThrow(/name/);
    expect(await prisma.blendBatch.count({ where: { companyId } })).toBe(0);
    expect(await prisma.expense.count({ where: { companyId, blendBatchId: { not: null } } })).toBe(0);
  });

  it('makes the blend: 262.50 of roasted coffee + 50.00 = 312.50, 62.50 per KG', async () => {
    const stockBefore = (await balanceOf(ACCOUNT_KEYS.INVENTORY)).local;
    const saved = await createBlend(recipe());
    blendId = saved.id;
    blendBatch = saved.blendBatchId!;
    expect(dec(saved.coffeeCostLocal).toFixed(2)).toBe('262.50');
    expect(dec(saved.chargesLocal).toFixed(2)).toBe('50.00');
    expect(dec(saved.costLocal).toFixed(2)).toBe('312.50');
    expect(saved.costPerKgLocal.toFixed(4)).toBe('62.5000');
    expect((await onHand(roastedA)).toFixed(3)).toBe('76.500');
    expect((await onHand(roastedB)).toFixed(3)).toBe('78.500');
    expect((await onHand(blendBatch)).toFixed(3)).toBe('5.000');
    // Green coffee is not touched.
    expect((await onHand(greenA)).toFixed(0)).toBe('900');
    // Stock is up by the blending expense alone: the coffee only changed shape.
    expect((await balanceOf(ACCOUNT_KEYS.INVENTORY)).local.minus(stockBefore).toFixed(2)).toBe('50.00');
    const [cost] = await getBatchCostings({ companyId, batchIds: [blendBatch] });
    expect(cost.landedPerKgLocal.toFixed(4)).toBe('62.5000');
    expect(cost.landedPerKgUsd.toFixed(4)).toBe('6.2500');
    expect(cost.blendBatchId).toBe(blendId);
    const item = await prisma.coffeeItem.findFirstOrThrow({ where: { companyId, form: 'BLEND' } });
    expect(item.itemName).toBe('Karachi House — Powder');
    await inStep();
  });

  it('is not in the profit and loss until it is sold', async () => {
    const pnl = await getProfitAndLoss({ companyId, from: utcDate('2026-07-01'), to: utcDate('2026-07-31') });
    expect(JSON.stringify(pnl)).not.toContain('Blending');
    const split = await getExpenseSplit({ companyId });
    expect(split.blendingLocal.toFixed(2)).toBe('50.00');
    expect(split.generalLocal.toFixed(2)).toBe('0.00');
  });

  it('its expense cannot be changed or entered outside the blend', async () => {
    const expense = await prisma.expense.findFirstOrThrow({ where: { companyId, blendBatchId: blendId } });
    await expect(reverseExpense({ id: expense.id, companyId, userId, reason: 'test' })).rejects.toThrow(/expense of the blend Karachi House/);
    await expect(
      createExpense({ companyId, expenseDate: utcDate('2026-07-12'), expenseCategoryId: expense.expenseCategoryId, currency: 'MAD', amount: '100', rateToUsd: '10', rateLocalPerUsd: '10', kind: 'GENERAL', cashBankAccountId: cashId } as never, userId),
    ).rejects.toThrow(/entered on a blend/);
  });

  it('is offered for sale as its own coffee, at its coffees’ order rate', async () => {
    const row = (await getSellableStock(companyId)).find((s) => s.batchId === blendBatch)!;
    expect(row.itemForm).toBe('BLEND');
    expect(row.itemName).toBe('Karachi House — Powder');
    expect(row.availableKg.toFixed(3)).toBe('5.000');
    expect(row.contractReference).toContain('blend of');
    const locked = await poRateForLines(prisma as never, companyId, [{ batchId: blendBatch, quantityKg: dec(1) }]);
    expect(row.poRate.toDecimalPlaces(4).toString()).toBe(locked!.toString());
    expect(locked!.toString()).toBe('10');
    expect((await getBatchStock({ companyId })).find((b) => b.batchId === blendBatch)?.blendBatchId).toBe(blendId);
  });

  it('sells 2 KG at 100: revenue 200, cost 125, profit 75, apart from green and roasted', async () => {
    await sell(roastedA, '10', '90', '2026-07-15');
    await sell(blendBatch, '2', '100', '2026-07-15');
    await inStep();
    const split = await getGreenRoastedGrossProfit({ companyId });
    expect(split.blended.kg.toFixed(3)).toBe('2.000');
    expect(split.blended.revenueLocal.toFixed(2)).toBe('200.00');
    expect(split.blended.cogsLocal.toFixed(2)).toBe('125.00');
    expect(split.blended.grossProfitLocal.toFixed(2)).toBe('75.00');
    expect(split.roasted.revenueLocal.toFixed(2)).toBe('900.00');
    expect(split.roasted.cogsLocal.toFixed(2)).toBe('600.00');
    expect(split.green.revenueLocal.toFixed(2)).toBe('0.00');
    expect((await balanceOf(ACCOUNT_KEYS.COST_OF_GOODS_SOLD)).local.minus('725').abs().lessThan('0.02')).toBe(true);

    const [row] = await listBlends({ companyId });
    expect([row.soldKg.toFixed(1), row.onHandKg.toFixed(1), row.profitLocal.toFixed(2)]).toEqual(['2.0', '3.0', '75.00']);
    const breakdown = await getCostOfSalesBreakdown({ companyId });
    expect(breakdown.byOrder.map((o) => o.reference)).toContain('Blended coffee');
  });

  it('stock, items and the figure check carry the blend as itself', async () => {
    const valuation = await getInventoryValuation(companyId);
    const blend = valuation.filter((l) => l.itemForm === 'BLEND');
    expect(blend.length).toBe(1);
    expect(blend[0].valueLocal.toFixed(2)).toBe('187.50');
    const report = await getItemProfitability({ companyId });
    const item = report.items.find((i) => i.itemName === 'Karachi House — Powder')!;
    expect(item.shipments[0].shipmentLabel).toBe('Blend');
    const sides = (await getGreenRoastedSplit(companyId, report))!;
    expect(sides.blended!.stockKg.toFixed(1)).toBe('3.0');
    const total = [sides.green, sides.roasted, sides.blended!].reduce((t, s) => t.plus(s.stockValueLocal), dec(0));
    expect(total.minus(valuation.reduce((t, l) => t.plus(l.valueLocal), dec(0))).abs().lessThan('0.02')).toBe(true);
    const check = await getFigureCheck(companyId);
    for (const f of check.figures) {
      const values = f.screens.map((s) => dec(s.local));
      expect(values.every((v) => v.minus(values[0]).abs().lessThan('0.05')), `${f.key}: ${values.map(String).join(' / ')}`).toBe(true);
    }
    const results = await getRoastedBatchResults({ companyId });
    expect(results.find((r) => r.roastedBatchId === roastedA)!.blendedKg.toFixed(1)).toBe('3.5');
  });

  it('a cost that lands on the green order later reaches the blend through the roasted coffee', async () => {
    const category = await prisma.expenseCategory.findFirstOrThrow({ where: { companyId, kind: 'SHIPMENT', capitaliseByDefault: true } });
    const expense = await createExpense(
      { companyId, expenseDate: utcDate('2026-07-25'), expenseCategoryId: category.id, shipmentId: shipmentA, currency: 'MAD', amount: '8000', rateToUsd: '10', rateLocalPerUsd: '10', kind: 'SHIPMENT', capitaliseToLandedCost: true, paymentMethod: 'BANK_TRANSFER', cashBankAccountId: cashId } as never,
      userId,
    );
    await postExpense({ id: expense.id, companyId, userId });
    // 8 more per green KG: roasted Ethiopia 60 → 70; the blend 3.5 × 10 / 5 = 7 more.
    const costs = new Map((await getBatchCostings({ companyId, batchIds: [roastedA, blendBatch] })).map((c) => [c.batchId, c]));
    expect(costs.get(roastedA)!.landedPerKgLocal.toFixed(2)).toBe('70.00');
    expect(costs.get(blendBatch)!.landedPerKgLocal.toFixed(2)).toBe('69.50');
    const batch = await prisma.batch.findUniqueOrThrow({ where: { id: blendBatch } });
    expect(dec(batch.landedUnitCostUsd).toFixed(4)).toBe('6.9500');
    await inStep();
  });

  it('cannot be changed or deleted while some of it is sold, nor the roast it came from undone', async () => {
    await expect(deleteBlend({ id: blendId, companyId, userId, reason: 'test' })).rejects.toThrow(/already been sold/);
    await expect(editBlend({ ...recipe({ totalKg: '6' }), id: blendId })).rejects.toThrow(/already been sold/);
    await expect(undoRoastingCompletion({ id: roastingA, companyId, userId, reason: 'test' })).rejects.toThrow(/blended/);
    expect((await onHand(blendBatch)).toFixed(1)).toBe('3.0');
  });
});

describe('Blend — correct, make again, delete', () => {
  it('is corrected under the same number and batch, and the old figures leave the books', async () => {
    const before = await balanceOf(ACCOUNT_KEYS.INVENTORY);
    const cashBefore = (await cashBalance());
    const made = await createBlend(recipe({ name: 'Morning Mix', grind: 'BEANS', totalKg: '10', charges: [{ description: 'Blending expense', ratePerKg: '10', cashBankAccountId: cashId }] }));
    const edited = await editBlend({
      ...recipe({ name: 'Morning Blend', grind: 'BEANS', totalKg: '10', lossKg: '0.5', coffees: [{ batchId: roastedA, warehouseId, sharePct: '50' }, { batchId: roastedB, warehouseId, sharePct: '50' }], charges: [{ description: 'Blending expense', ratePerKg: '12', cashBankAccountId: cashId }, { description: 'Bags', amount: '30' }], warehouseId: secondWarehouseId }),
      id: made.id,
    });
    expect(edited.blendNumber).toBe(made.blendNumber);
    expect(edited.blendBatchId).toBe(made.blendBatchId);
    // 5 × 70 + 5 × 35 = 525, + 120 + 30 = 675, over 9.5 KG.
    expect(dec(edited.costLocal).toFixed(2)).toBe('675.00');
    expect(edited.costPerKgLocal.toFixed(4)).toBe('71.0526');
    expect((await onHand(edited.blendBatchId!)).toFixed(3)).toBe('9.500');
    expect((await prisma.inventoryBalance.findMany({ where: { batchId: edited.blendBatchId!, onHandKg: { gt: 0 } } })).map((b) => b.warehouseId)).toEqual([secondWarehouseId]);
    expect((await balanceOf(ACCOUNT_KEYS.INVENTORY)).local.minus(before.local).toFixed(2)).toBe('150.00');
    expect((await cashBalance()).minus(cashBefore).toFixed(2)).toBe('-120.00');
    // The misspelt name left no item behind.
    expect(await prisma.coffeeItem.count({ where: { companyId, itemName: 'Morning Mix' } })).toBe(0);
    const full = (await getBlend(companyId, made.id))!;
    expect(full.charges.length).toBe(2);
    expect(full.journal.length).toBe(1);
    // Every entry of it sits in the month it was made in.
    const days = await prisma.journalEntry.findMany({ where: { companyId, OR: [{ sourceType: 'BLENDING', sourceId: made.id }, { sourceType: 'EXPENSE', sourceId: { in: (await prisma.expense.findMany({ where: { blendBatchId: made.id }, select: { id: true } })).map((e) => e.id) } }] }, select: { entryDate: true } });
    expect([...new Set(days.map((d) => d.entryDate.toISOString().slice(0, 10)))]).toEqual(['2026-07-10']);
    await inStep();

    // The same recipe again uses the same item.
    const again = await createBlend(recipe({ name: 'morning blend', grind: 'BEANS', totalKg: '2' }));
    expect(again.blendItemId).toBe(edited.blendItemId);

    // Sold, then the invoice deleted: it can be changed again.
    const invoice = await sell(again.blendBatchId!, '1', '100', '2026-07-20');
    await expect(deleteBlend({ id: again.id, companyId, userId, reason: 'test' })).rejects.toThrow(/already been sold/);
    await reverseSalesInvoice({ id: invoice.id, companyId, userId, reason: 'test' });
    await deleteBlend({ id: again.id, companyId, userId, reason: 'test' });
    expect((await prisma.batch.findUnique({ where: { id: again.blendBatchId! } }))?.status).toBe('INACTIVE');

    // Deleted from the journal: the whole blend goes, coffee back on the shelf.
    const roastedNow = await onHand(roastedA);
    const entry = await prisma.journalEntry.findFirstOrThrow({ where: { companyId, sourceType: 'BLENDING', sourceId: made.id, isReversal: false, reversedBy: { is: null } } });
    await deletePostedEntry({ companyId, userId, entryId: entry.id, reason: 'entered twice' });
    expect((await onHand(roastedA)).minus(roastedNow).toFixed(3)).toBe('5.000');
    expect(await prisma.blendBatch.count({ where: { id: made.id } })).toBe(0);
    expect(await prisma.journalEntry.count({ where: { companyId, sourceType: 'BLENDING', sourceId: made.id } })).toBe(0);
    expect((await balanceOf(ACCOUNT_KEYS.INVENTORY)).local.minus(before.local).toFixed(2)).toBe('0.00');
    expect((await cashBalance()).minus(cashBefore).toFixed(2)).toBe('0.00');
    await inStep();
  });

  it('three equal shares and one coffee alone both add up to the gram', async () => {
    const one = await createBlend(recipe({ name: 'Pure Ethiopia', totalKg: '1.001', coffees: [{ batchId: roastedA, warehouseId, sharePct: '100' }], charges: [] }));
    expect(dec(one.outputKg).toFixed(3)).toBe('1.001');
    const odd = await createBlend(recipe({ name: 'Odd', totalKg: '1', coffees: [{ batchId: roastedA, warehouseId, sharePct: '33.33' }, { batchId: roastedB, warehouseId, sharePct: '66.67' }], charges: [] }));
    const parts = await prisma.blendComponent.findMany({ where: { blendId: odd.id }, orderBy: { position: 'asc' } });
    expect(parts.map((p) => dec(p.quantityKg).toFixed(3))).toEqual(['0.333', '0.667']);
    await inStep();
  });
});
