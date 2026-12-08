import { beforeAll, describe, expect, it } from 'vitest';
import { prisma, resetDatabase, getContext, createMasters, utcDate } from '../helpers';
import { createPurchaseContract, postPurchaseContract } from '@/lib/services/purchase';
import { createGoodsReceipt, postGoodsReceipt } from '@/lib/services/goods-receipt';

/**
 * The client's 8 Dec receipt: FID/SWEETBEAN-001/26, two containers the
 * supplier both marked lot "2026/030". Receiving them was refused with
 * "Batch number 2026/030 is already used by" the same order.
 */
let companyId: string;
let userId: string;
let warehouseId: string;
let masters: Awaited<ReturnType<typeof createMasters>>;

async function order(reference: string, containers: string[]) {
  const c = await createPurchaseContract(
    {
      companyId, contractDate: utcDate('2026-11-01'), vendorId: masters.vendor.id, currency: 'USD', rateToUsd: '1', rateLocalPerUsd: '10',
      freightAmount: '0', contractReference: reference,
      lines: containers.map((containerNumber) => ({ itemId: masters.item.id, quantity: '19200', unit: 'KG' as const, unitPrice: '2.00', bagWeightKg: '60', containerNumber })),
    } as never,
    userId,
  );
  await postPurchaseContract({ id: c.id, companyId, userId });
  const batches = await prisma.batch.findMany({ where: { purchaseContractId: c.id }, orderBy: { batchNumber: 'asc' }, select: { id: true } });
  return { id: c.id, batches };
}

const receive = async (contractId: string, lines: Array<{ batchId: string; lot: string }>) => {
  const grn = await createGoodsReceipt(
    {
      companyId, purchaseContractId: contractId, warehouseId, receiptDate: utcDate('2026-12-08'), receivedById: userId,
      lines: lines.map((l) => ({ batchId: l.batchId, quantityKg: '19200', lotNumber: l.lot, batchNumber: l.lot })),
    } as never,
    userId,
  );
  await postGoodsReceipt({ id: grn.id, companyId, userId });
};

beforeAll(async () => {
  await resetDatabase();
  const ctx = await getContext();
  companyId = ctx.morocco.id;
  userId = ctx.admin.id;
  masters = await createMasters(companyId, { currency: 'MAD' });
  warehouseId = masters.warehouses[0].id;
}, 300_000);

describe('two containers of one order with the same supplier lot', () => {
  it('both receive; the lot is shared and each batch keeps its own number', async () => {
    const o = await order('FID/SHARED-LOT/1', ['SHLU0000001', 'SHLU0000002']);
    await receive(o.id, o.batches.map((b) => ({ batchId: b.id, lot: '2026/030' })));
    const after = await prisma.batch.findMany({ where: { purchaseContractId: o.id }, select: { batchNumber: true, receivedQuantityKg: true, lot: { select: { lotNumber: true } } }, orderBy: { batchNumber: 'asc' } });
    expect(after.map((b) => b.batchNumber)).toEqual(['2026/030', '2026/030/2']);
    expect(after.every((b) => b.lot.lotNumber === '2026/030')).toBe(true);
    expect(after.reduce((t, b) => t + Number(b.receivedQuantityKg), 0)).toBe(38_400);
  }, 300_000);

  it('a batch number already on another order is still refused', async () => {
    const other = await order('FID/SHARED-LOT/2', ['SHLU0000003']);
    await expect(receive(other.id, [{ batchId: other.batches[0].id, lot: '2026/030' }])).rejects.toThrow(/already used on another order \(FID\/SHARED-LOT\/1\)/);
  }, 300_000);
});
