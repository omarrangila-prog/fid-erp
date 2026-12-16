import { beforeAll, describe, expect, it } from 'vitest';
import { prisma, resetDatabase, getContext, createMasters, utcDate, receiveEverything } from '../helpers';
import { createPurchaseContract, postPurchaseContract } from '@/lib/services/purchase';
import { createSalesInvoice, postSalesInvoice } from '@/lib/services/sales';
import { computeInventorySplit, restateInventorySplit } from '@/lib/services/inventory-split';
import { getPayables } from '@/lib/services/receivables';
import { getBatchStock } from '@/lib/services/stock';
import { getOrderCostSheets } from '@/lib/services/order-cost';
import { getShipmentPnl } from '@/lib/services/scoped-pnl';
import { getShipmentProfitList } from '@/lib/services/pnl-by-shipment';
import { getShipmentProfitability } from '@/lib/services/profitability';
import { getProfitAndLoss, getExpenseSplit } from '@/lib/services/reports';
import { reconcile } from '@/lib/services/reconciliation';
import { onceForKey } from '@/lib/services/idempotency';
import { completeRoasting, getRoastedBatchResults, getRoasting, listRoastings, sendToRoaster } from '@/lib/services/roasting';
import { dec } from '@/lib/money';

/**
 * The client's Pakistan example (14 Dec): 12.35 KG of green coffee dispatched
 * on 25 November and received on 30 November as 11.00 KG, 1.35 KG lost
 * (10.93%), at PKR 930 per KG of green sent: PKR 11,485.50. Entered later,
 * on the actual dates.
 */
const FROM = utcDate('2026-01-01');
const TO = utcDate('2026-12-31');
let companyId: string;
let userId: string;
let contractId: string;
let shipmentId: string;
let warehouseId: string;
let greenBatch: string;
let roasterId: string;
let customerId: string;
let supplierId: string;
let roastingId: string;
let roastedBatch: string;

const stockOf = async (batchId: string) => {
  const b = await prisma.inventoryBalance.aggregate({ where: { batchId }, _sum: { onHandKg: true, availableKg: true } });
  return { onHand: dec(b._sum.onHandKg ?? 0).toFixed(3), available: dec(b._sum.availableKg ?? 0).toFixed(3) };
};
const bill = { description: 'Roasting bill', ratePerKg: '930', currency: 'PKR', rateToUsd: '280' };
const sell = async (batchId: string, quantity: string, unitPrice: string, date: string) => {
  const invoice = await createSalesInvoice(
    { companyId, invoiceDate: utcDate(date), customerId, currency: 'PKR', rateToUsd: '280', rateLocalPerUsd: '280', lines: [{ batchId, warehouseId, quantity, unit: 'KG' as const, unitPrice }] },
    userId,
  );
  await postSalesInvoice({ id: invoice.id, companyId, userId });
  await restateInventorySplit({ companyId, userId, trigger: 'test' });
};

beforeAll(async () => {
  await resetDatabase();
  const ctx = await getContext();
  companyId = (await prisma.company.findUniqueOrThrow({ where: { code: 'FID-PK' } })).id;
  userId = ctx.admin.id;
  const masters = await createMasters(companyId, { currency: 'PKR' });
  customerId = masters.customer.id;
  supplierId = masters.vendor.id;
  warehouseId = masters.warehouses[0].id;
  roasterId = (
    await prisma.vendor.create({ data: { companyId, vendorCode: 'ROAST-PK', vendorName: 'Karachi Roasters', primaryCurrency: 'PKR', isRoaster: true } })
  ).id;
  const contract = await createPurchaseContract(
    {
      companyId, contractDate: utcDate('2026-10-01'), vendorId: supplierId, currency: 'USD', rateToUsd: '1', rateLocalPerUsd: '280', freightAmount: '0',
      contractReference: '001/PK/ROAST',
      lines: [{ itemId: masters.item.id, quantity: '1000', unit: 'KG' as const, unitPrice: '4.00', bagWeightKg: '60', lotNumber: 'PK-LOT-1', batchNumber: 'PK-GREEN-1', containerNumber: 'PKBOX001' }],
    },
    userId,
  );
  await postPurchaseContract({ id: contract.id, companyId, userId });
  contractId = contract.id;
  const batch = await prisma.batch.findFirstOrThrow({ where: { purchaseContractId: contract.id } });
  greenBatch = batch.id;
  shipmentId = batch.shipmentId!;
  await receiveEverything({ companyId, purchaseContractId: contract.id, warehouseId, userId, receiptDate: utcDate('2026-11-01') });
}, 300_000);

describe('Pakistan roasting, dispatch to sale (12.35 KG at PKR 930)', () => {
  it('dispatches on the actual date, from the right lot and warehouse, once however often it is sent', async () => {
    const key = '11111111-2222-3333-4444-555555555555';
    const send = () =>
      onceForKey({ companyId, userId, scope: 'ROASTING_SEND', key }, () =>
        sendToRoaster({ companyId, userId, greenBatchId: greenBatch, warehouseId, inputKg: '12.35', sentDate: utcDate('2026-11-25'), vendorId: roasterId }),
      );
    const first = await send();
    const again = await send();
    expect(again).toMatchObject({ id: first.id, replayed: true });
    roastingId = first.id;
    expect(await prisma.roastingBatch.count({ where: { companyId } })).toBe(1);
    expect(await prisma.inventoryTransaction.count({ where: { companyId, referenceType: 'ROASTING' } })).toBe(1);
    expect(await stockOf(greenBatch)).toEqual({ onHand: '987.650', available: '987.650' });
    const r = (await getRoasting(companyId, roastingId))!;
    expect(r.sentDate.toISOString().slice(0, 10)).toBe('2026-11-25');
    expect([r.shipmentId, r.greenLotNumber, r.vendorName]).toEqual([shipmentId, 'PK-LOT-1', 'Karachi Roasters']);
    const movement = await prisma.inventoryTransaction.findFirstOrThrow({ where: { companyId, referenceType: 'ROASTING' } });
    expect([movement.batchId, movement.warehouseId, movement.shipmentId]).toEqual([greenBatch, warehouseId, shipmentId]);
    expect(movement.transactionDate.toISOString().slice(0, 10)).toBe('2026-11-25');
  });

  it('refuses a receipt before the dispatch, a loss above the input, and a bill with no roaster — booking nothing', async () => {
    const complete = (over: Record<string, unknown>) => completeRoasting({ id: roastingId, companyId, userId, completedDate: utcDate('2026-11-30'), lossKg: '1.35', charges: [bill], ...over });
    await expect(complete({ completedDate: utcDate('2026-11-24') })).rejects.toThrow(/cannot be before/);
    await expect(complete({ lossKg: '12.36' })).rejects.toThrow(/less than the batch quantity/);
    await prisma.roastingBatch.update({ where: { id: roastingId }, data: { vendorId: null } });
    await expect(complete({})).rejects.toThrow(/Choose the roaster/);
    await prisma.roastingBatch.update({ where: { id: roastingId }, data: { vendorId: roasterId } });
    expect(await prisma.expense.count({ where: { companyId, roastingBatchId: roastingId } })).toBe(0);
  });

  it('receives 11.00 KG on 30 November: 10.93% lost, PKR 11,485.50 owed to the roaster, posted once', async () => {
    const key = '66666666-2222-3333-4444-555555555555';
    const complete = () =>
      onceForKey({ companyId, userId, scope: 'ROASTING_COMPLETE', key }, () =>
        completeRoasting({ id: roastingId, companyId, userId, completedDate: utcDate('2026-11-30'), lossKg: '1.35', charges: [bill] }),
      );
    await complete();
    expect((await complete()).replayed).toBe(true);
    // Opened again and saved from another form: refused, nothing more booked.
    await expect(completeRoasting({ id: roastingId, companyId, userId, completedDate: utcDate('2026-11-30'), lossKg: '1.35', charges: [bill] })).rejects.toThrow(/already completed/);
    await restateInventorySplit({ companyId, userId, trigger: 'test' });

    const r = (await getRoasting(companyId, roastingId))!;
    roastedBatch = r.roastedBatchId!;
    expect(r.completedDate!.toISOString().slice(0, 10)).toBe('2026-11-30');
    expect(r.outputKg!.toFixed(2)).toBe('11.00');
    expect(r.lossPct!.toFixed(2)).toBe('10.93');
    expect([r.roastRatePerKg!.toFixed(2), r.roastRateCurrency]).toEqual(['930.00', 'PKR']);
    expect(r.charges).toHaveLength(1);
    expect(dec(r.charges[0].amount).toFixed(2)).toBe('11485.50');
    expect(r.charges[0].vendor?.vendorName).toBe('Karachi Roasters');
    const owed = await getPayables({ companyId, vendorId: roasterId });
    expect(owed.map((p) => `${p.currency} ${p.outstandingAmount.toFixed(2)}`)).toEqual(['PKR 11485.50']);
    expect((await getPayables({ companyId, vendorId: supplierId })).some((p) => p.currency === 'PKR')).toBe(false);

    // 12.35 × PKR 1,120 + 11,485.50 = 25,317.50 over 11 KG: the 1.35 KG is inside it, once.
    expect(r.greenCostLocal.toFixed(2)).toBe('13832.00');
    expect(r.roastedCostLocal!.toFixed(2)).toBe('25317.50');
    expect(r.roastedCostPerKgLocal!.toFixed(4)).toBe('2301.5909');
    expect(await stockOf(roastedBatch)).toEqual({ onHand: '11.000', available: '11.000' });
    expect(await stockOf(greenBatch)).toEqual({ onHand: '987.650', available: '987.650' });
    const split = await computeInventorySplit(companyId);
    expect(split.totalGap.abs().lessThan('0.05')).toBe(true);
  });

  it('the roasting bill is part of the roasted coffee, not a period expense: the Expense Report agrees with the ledger (live audit, 16 Dec)', async () => {
    const split = await getExpenseSplit({ companyId });
    expect(split.periodChargeLocal.toFixed(2)).toBe('0.00');
    expect(split.roastingLocal.toFixed(2)).toBe('11485.50');
    const check = (await reconcile(companyId)).checks.find((c) => c.id === 'expense-report-ledger');
    expect(check?.passed ?? true).toBe(true);
  });

  it('lists the roasted batch in stock, apart from the green', async () => {
    const rows = await getBatchStock({ companyId });
    const roasted = rows.find((b) => b.batchId === roastedBatch)!;
    expect(roasted.roastingBatchId).toBe(roastingId);
    expect(roasted.availableKg.toFixed(2)).toBe('11.00');
    expect((await listRoastings({ companyId }))[0].roastedOnHandKg.toFixed(2)).toBe('11.00');
  });

  it('sells green and roasted: apart under the one shipment, and the same total on every report', async () => {
    await sell(greenBatch, '100', '1500', '2026-12-01');
    await sell(roastedBatch, '5', '3000', '2026-12-02');
    expect((await stockOf(roastedBatch)).onHand).toBe('6.000');

    const [r] = await getRoastedBatchResults({ companyId, contractId });
    expect(r.soldKg.toFixed(2)).toBe('5.00');
    expect(r.revenueLocal.toFixed(2)).toBe('15000.00');
    expect(r.cogsLocal.toFixed(2)).toBe('11507.95'); // 5 × 2,301.5909
    expect(r.profitLocal.toFixed(2)).toBe('3492.05');
    expect(r.marginPct!.toFixed(2)).toBe('23.28');

    const [green] = await getShipmentProfitability({ companyId, shipmentId });
    expect(green.netProfitLocal.toFixed(2)).toBe('38000.00'); // 100 × (1,500 − 1,120)

    const [sheet] = await getOrderCostSheets(companyId);
    expect([sheet.netProfitLocal.toFixed(2), sheet.roastedProfitLocal.toFixed(2), sheet.totalProfitLocal.toFixed(2)]).toEqual(['38000.00', '3492.05', '41492.05']);
    expect(sheet.totalProfitUsd.toFixed(2)).toBe('148.19'); // at the one order's 280

    const scoped = (await getShipmentPnl({ companyId, contractId, from: FROM, to: TO }))!;
    expect(scoped.netProfit!.local.toFixed(2)).toBe('38000.00');
    expect(scoped.roasted!.profit.local.toFixed(2)).toBe('3492.05');
    expect(scoped.roasted!.shipmentTotal.local.toFixed(2)).toBe('41492.05');

    const list = await getShipmentProfitList({ companyId, from: FROM, to: TO });
    expect(list.rows.map((x) => [x.reference, x.profit.local.toFixed(2), x.shipmentId])).toEqual([
      ['001/PK/ROAST', '38000.00', shipmentId],
      ['001/PK/ROAST — Roasted coffee', '3492.05', shipmentId],
    ]);
    const pnl = await getProfitAndLoss({ companyId, from: FROM, to: TO });
    expect(pnl.totals.netProfitLocal.minus('41492.05').abs().lessThan('0.05')).toBe(true);
    expect(list.netProfit.local.toFixed(2)).toBe(pnl.totals.netProfitLocal.toFixed(2));
  });

  it('cannot sell more roasted coffee than the batch holds', async () => {
    await expect(sell(roastedBatch, '6.01', '3000', '2026-12-03')).rejects.toThrow();
    expect((await stockOf(roastedBatch)).onHand).toBe('6.000');
  });
});
