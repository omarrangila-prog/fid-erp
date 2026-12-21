import { beforeAll, describe, expect, it } from 'vitest';
import { prisma, resetDatabase, getContext, createMasters, utcDate, receiveEverything } from '../helpers';
import { createPurchaseContract, postPurchaseContract } from '@/lib/services/purchase';
import { createSalesInvoice, postSalesInvoice } from '@/lib/services/sales';
import { editGoodsReceipt } from '@/lib/services/goods-receipt';
import { ACCOUNT_KEYS } from '@/lib/constants';
import { dec, toMoney } from '@/lib/money';

/**
 * Correcting a goods receipt (client, 21 Dec: everything editable): a wrong
 * warehouse moves the coffee it brought in, a wrong date moves its stock
 * movements and its Transit → Inventory entry, and the books stay whole.
 */

let ctx: Awaited<ReturnType<typeof getContext>>;
let masters: Awaited<ReturnType<typeof createMasters>>;
let companyId: string;
let batchId: string;
let grnId: string;

async function control(systemKey: string, before?: Date) {
  const rows = await prisma.$queryRaw<Array<{ usd: string }>>`
    SELECT COALESCE(SUM(jl."debitUsd" - jl."creditUsd"), 0)::text AS usd
    FROM journal_lines jl JOIN journal_entries je ON je."id" = jl."journalEntryId" JOIN accounts a ON a."id" = jl."accountId"
    WHERE je."companyId" = ${companyId} AND je."status" = 'POSTED' AND a."systemKey" = ${systemKey}
      AND je."entryDate" <= ${before ?? utcDate('2099-01-01')}`;
  return toMoney(rows[0]?.usd ?? 0);
}

async function unbalanced() {
  const rows = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT je."id" FROM journal_entries je JOIN journal_lines jl ON jl."journalEntryId" = je."id"
    WHERE je."companyId" = ${companyId} AND je."status" = 'POSTED'
    GROUP BY je."id"
    HAVING ABS(SUM(jl."debitUsd" - jl."creditUsd")) > 0.005 OR ABS(SUM(jl."debitLocal" - jl."creditLocal")) > 0.005`;
  return rows.length;
}

const onHand = async (warehouseId: string) =>
  dec((await prisma.inventoryBalance.findUnique({ where: { batchId_warehouseId: { batchId, warehouseId } } }))?.onHandKg ?? 0);

beforeAll(async () => {
  await resetDatabase();
  ctx = await getContext();
  companyId = ctx.morocco.id;
  masters = await createMasters(companyId, { currency: 'MAD' });
  const contract = await createPurchaseContract(
    {
      companyId,
      contractDate: utcDate('2026-08-01'),
      vendorId: masters.vendor.id,
      currency: 'USD',
      rateToUsd: '1',
      rateLocalPerUsd: '9.6',
      freightAmount: '0',
      lines: [{ itemId: masters.item.id, quantity: '1000', unit: 'KG', unitPrice: '4.00', bagWeightKg: '60', lotNumber: 'GE-1', batchNumber: 'GE-B1' }],
    },
    ctx.admin.id,
  );
  await postPurchaseContract({ id: contract.id, companyId, userId: ctx.admin.id });
  const { grn } = await receiveEverything({ companyId, purchaseContractId: contract.id, warehouseId: masters.warehouses[0].id, userId: ctx.admin.id, receiptDate: utcDate('2026-08-15') });
  grnId = grn.id;
  batchId = (await prisma.batch.findFirstOrThrow({ where: { purchaseContractId: contract.id } })).id;
}, 300_000);

describe('Editing a goods receipt', () => {
  it('moves the coffee to the right warehouse and the receipt to the right day', async () => {
    const [a, b] = masters.warehouses;
    expect(b).toBeDefined();
    const saved = await editGoodsReceipt({ id: grnId, companyId, userId: ctx.admin.id, receiptDate: utcDate('2026-08-20'), warehouseId: b.id, reference: 'WB-77', notes: 'Wrong gate' });
    expect(saved.warehouseId).toBe(b.id);
    expect((await onHand(a.id)).toFixed(3)).toBe('0.000');
    expect((await onHand(b.id)).toFixed(3)).toBe('1000.000');
    const batch = await prisma.batch.findUniqueOrThrow({ where: { id: batchId } });
    expect(dec(batch.receivedQuantityKg).toFixed(3)).toBe('1000.000');
    const moves = await prisma.inventoryTransaction.findMany({ where: { referenceType: 'GOODS_RECEIPT', referenceId: grnId } });
    expect(moves.every((m) => m.warehouseId === b.id && m.transactionDate.getTime() === utcDate('2026-08-20').getTime())).toBe(true);
    // On the 16th the coffee was still in transit; from the 20th it is stock.
    expect((await control(ACCOUNT_KEYS.INVENTORY, utcDate('2026-08-16'))).toFixed(2)).toBe('0.00');
    expect((await control(ACCOUNT_KEYS.INVENTORY)).toFixed(2)).toBe('4000.00');
    expect((await control(ACCOUNT_KEYS.INVENTORY_IN_TRANSIT)).toFixed(2)).toBe('0.00');
    expect(await unbalanced()).toBe(0);
  });

  it('refuses a new date after coffee left, and a new warehouse once some has gone', async () => {
    const [a, b] = masters.warehouses;
    const invoice = await createSalesInvoice(
      { companyId, invoiceDate: utcDate('2026-09-01'), customerId: masters.customer.id, currency: 'MAD', rateToUsd: '9.6', rateLocalPerUsd: '9.6', lines: [{ batchId, warehouseId: b.id, quantity: '100', unit: 'KG', unitPrice: '80' }] },
      ctx.admin.id,
    );
    await postSalesInvoice({ id: invoice.id, companyId, userId: ctx.admin.id });
    await expect(editGoodsReceipt({ id: grnId, companyId, userId: ctx.admin.id, receiptDate: utcDate('2026-09-05'), warehouseId: b.id })).rejects.toThrow(/before the new receipt date/);
    await expect(editGoodsReceipt({ id: grnId, companyId, userId: ctx.admin.id, receiptDate: utcDate('2026-08-20'), warehouseId: a.id })).rejects.toThrow(/Only 900\.00 KG/);
    // The reference and the notes are still free to correct.
    const saved = await editGoodsReceipt({ id: grnId, companyId, userId: ctx.admin.id, receiptDate: utcDate('2026-08-18'), warehouseId: b.id, reference: 'WB-78' });
    expect(saved.reference).toBe('WB-78');
    expect((await onHand(b.id)).toFixed(3)).toBe('900.000');
    expect(await unbalanced()).toBe(0);
  });
});
