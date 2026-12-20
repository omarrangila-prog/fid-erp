import { beforeAll, describe, expect, it } from 'vitest';
import { prisma, resetDatabase, getContext, createMasters, utcDate, receiveEverything } from '../helpers';
import { createPurchaseContract, postPurchaseContract } from '@/lib/services/purchase';
import { computeInventorySplit, restateInventorySplit } from '@/lib/services/inventory-split';
import {
  cancelRoasting,
  completeRoasting,
  listRoastings,
  sendToRoaster,
  undoRoastingCompletion,
  deleteRoasting,
} from '@/lib/services/roasting';
import { ACCOUNT_KEYS } from '@/lib/constants';
import { dec, toMoney } from '@/lib/money';

/**
 * Deleting a roasting (client, 20 Dec): a cancelled one, or one still at the
 * roaster, is removed from everywhere — the list, the stock movements and the
 * journal — with the green coffee back in stock and the books unchanged. A
 * completed one is refused until its completion is undone.
 */

let companyId: string;
let userId: string;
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
  const batch = await prisma.batch.findFirstOrThrow({ where: { purchaseContractId: contract.id } });
  greenBatch = batch.id;
  await receiveEverything({ companyId, purchaseContractId: contract.id, warehouseId, userId, receiptDate: utcDate('2026-07-01') });
  await inStep();
}, 300_000);

const send = (kg = '200') => sendToRoaster({ companyId, userId, greenBatchId: greenBatch, warehouseId, inputKg: kg, sentDate: utcDate('2026-07-10'), vendorId: roasterId });
const traces = async (id: string) => ({
  rows: await prisma.roastingBatch.count({ where: { id } }),
  movements: await prisma.inventoryTransaction.count({ where: { referenceType: 'ROASTING', referenceId: id } }),
  entries: await prisma.journalEntry.count({ where: { sourceType: 'ROASTING', sourceId: { in: [id, `${id}:completion`] } } }),
});

describe('Deleting a roasting', () => {
  it('a cancelled roasting is gone from everywhere, green coffee in stock', async () => {
    const inventoryBefore = await balanceOf(ACCOUNT_KEYS.INVENTORY);
    const row = await send();
    await cancelRoasting({ id: row.id, companyId, userId, reason: 'mistakes' });
    expect((await traces(row.id)).entries).toBe(2);
    await expect(deleteRoasting({ id: row.id, companyId, userId, reason: ' ' })).rejects.toThrow(/Say why/);
    await deleteRoasting({ id: row.id, companyId, userId, reason: 'Entered by mistake' });
    expect(await traces(row.id)).toEqual({ rows: 0, movements: 0, entries: 0 });
    expect(await listRoastings({ companyId })).toEqual([]);
    expect((await onHand(greenBatch)).toFixed(3)).toBe('1000.000');
    expect((await balanceOf(ACCOUNT_KEYS.INVENTORY)).local.toFixed(2)).toBe(inventoryBefore.local.toFixed(2));
    expect(await unbalanced()).toBe(0);
    const audit = await prisma.auditLog.findFirst({ where: { action: 'ROASTING_DELETED', entityId: row.id } });
    expect(audit).not.toBeNull();
    await inStep();
  });

  it('one still at the roaster is cancelled and deleted in one step', async () => {
    const row = await send('150');
    expect((await onHand(greenBatch)).toFixed(3)).toBe('850.000');
    await deleteRoasting({ id: row.id, companyId, userId, reason: 'Roaster did not take it' });
    expect(await traces(row.id)).toEqual({ rows: 0, movements: 0, entries: 0 });
    expect((await onHand(greenBatch)).toFixed(3)).toBe('1000.000');
    await inStep();
  });

  it('a completed roasting is refused; once its completion is undone it can go', async () => {
    const row = await send();
    const done = await completeRoasting({ id: row.id, companyId, userId, completedDate: utcDate('2026-07-12'), lossKg: '36', charges: [bill('100')] });
    await expect(deleteRoasting({ id: row.id, companyId, userId, reason: 'x' })).rejects.toThrow(/Undo the completion first/);
    await undoRoastingCompletion({ id: row.id, companyId, userId, reason: 'wrong weight' });
    await deleteRoasting({ id: row.id, companyId, userId, reason: 'never roasted' });
    expect(await traces(row.id)).toEqual({ rows: 0, movements: 0, entries: 0 });
    expect((await onHand(greenBatch)).toFixed(3)).toBe('1000.000');
    expect((await onHand(done.roastedBatchId!)).toFixed(3)).toBe('0.000');
    // The reversed roasting bill stays as a reversed expense.
    expect(await prisma.expense.count({ where: { companyId, status: 'REVERSED', description: { contains: 'Roasting' } } })).toBeGreaterThan(0);
    expect(await unbalanced()).toBe(0);
    await inStep();
  });
});
