import { beforeAll, describe, expect, it } from 'vitest';
import { prisma, resetDatabase, getContext, createMasters, utcDate, receiveEverything } from '../helpers';
import { createPurchaseContract, postPurchaseContract } from '@/lib/services/purchase';
import { computeInventorySplit, restateInventorySplit } from '@/lib/services/inventory-split';
import {
  completeRoasting,
  sendToRoaster,
  editRoastingDispatch,
  editRoastingCompletion,
} from '@/lib/services/roasting';
import { ACCOUNT_KEYS } from '@/lib/constants';
import { dec, toMoney } from '@/lib/money';

/**
 * Editing a roasting (client, 21 Dec: everything editable): what was sent,
 * while at the roaster, and the completion once done — the stock, the cost
 * and the books follow, under the same roasting and roasted batch numbers.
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

describe('Editing a roasting', () => {
  let id: string;
  it('corrects what was sent: KG and date; the stock and work in progress follow', async () => {
    const row = await sendToRoaster({ companyId, userId, greenBatchId: greenBatch, warehouseId, inputKg: '200', sentDate: utcDate('2026-07-10'), vendorId: roasterId });
    id = row.id;
    const saved = await editRoastingDispatch({ id, companyId, userId, greenBatchId: greenBatch, warehouseId, inputKg: '150', sentDate: utcDate('2026-07-11'), vendorId: roasterId, notes: 'fixed' });
    expect(saved.roastingNumber).toBe(row.roastingNumber);
    expect(dec(saved.inputKg).toFixed(3)).toBe('150.000');
    expect((await onHand(greenBatch)).toFixed(3)).toBe('850.000');
    expect((await balanceOf(ACCOUNT_KEYS.ROASTING_WIP)).local.toFixed(2)).toBe(dec(saved.greenCostLocal).toFixed(2));
    expect(await unbalanced()).toBe(0);
    await expect(editRoastingDispatch({ id, companyId, userId, greenBatchId: greenBatch, warehouseId, inputKg: '1000.5', sentDate: utcDate('2026-07-11'), vendorId: roasterId })).rejects.toThrow(/available/);
    await inStep();
  });

  it('corrects the completion: loss and bill, the roasted batch keeps its number', async () => {
    const done = await completeRoasting({ id, companyId, userId, completedDate: utcDate('2026-07-12'), lossKg: '30', charges: [bill('100')] });
    const fixed = await editRoastingCompletion({ id, companyId, userId, completedDate: utcDate('2026-07-13'), lossKg: '20', charges: [bill('80')] });
    expect(fixed.roastedBatchId).toBe(done.roastedBatchId);
    expect(dec(fixed.outputKg!).toFixed(3)).toBe('130.000');
    expect(dec(fixed.chargesUsd).toFixed(2)).toBe('80.00');
    expect((await onHand(fixed.roastedBatchId!)).toFixed(3)).toBe('130.000');
    expect(await prisma.expense.count({ where: { companyId, roastingBatchId: id, status: 'POSTED' } })).toBe(1);
    expect((await balanceOf(ACCOUNT_KEYS.ROASTING_WIP)).local.toFixed(2)).toBe('0.00');
    expect(await unbalanced()).toBe(0);
    await inStep();
    // Not while it is completed: the dispatch is corrected after undoing.
    await expect(editRoastingDispatch({ id, companyId, userId, greenBatchId: greenBatch, warehouseId, inputKg: '100', sentDate: utcDate('2026-07-11') })).rejects.toThrow(/completed/);
  });
});
