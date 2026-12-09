import { beforeAll, describe, expect, it } from 'vitest';
import { prisma, resetDatabase, getContext, createMasters, getCashAccount, utcDate, receiveEverything, editOrderRate } from '../helpers';
import { transaction } from '@/lib/db';
import { createPurchaseContract, postPurchaseContract } from '@/lib/services/purchase';
import { createSalesInvoice, postSalesInvoice, updateSalesInvoice } from '@/lib/services/sales';
import { createReceipt, postReceipt, getInvoiceOutstanding } from '@/lib/services/receipt';
import { restateInvoiceRate } from '@/lib/services/invoice-rate-restate';
import { weightedPoRate } from '@/lib/calc/invoice-rate';
import { dec } from '@/lib/money';

/**
 * The client's rule, 9 Dec 2026: nobody types an invoice's dollar rate. It is
 * the rates of the purchase orders whose coffee it sells, weighted by the kilos
 * sold from each, and it is locked on the invoice.
 *
 *   70% from an order at 10.30 + 30% from one at 10.00 = 10.21
 *   80% / 20% = 10.24
 */
let companyId: string;
let userId: string;
let customerId: string;
let warehouseId: string;
let madCash: string;
let batchA: string;
let batchB: string;
let contractA: string;

const order = async (ref: string, rate: string, usdPerKg: string, masters: Awaited<ReturnType<typeof createMasters>>) => {
  const c = await createPurchaseContract(
    {
      companyId, contractDate: utcDate('2026-08-01'), vendorId: masters.vendor.id, currency: 'USD', rateToUsd: '1', rateLocalPerUsd: rate, freightAmount: '0',
      contractReference: ref,
      lines: [{ itemId: masters.item.id, quantity: '10000', unit: 'KG' as const, unitPrice: usdPerKg, bagWeightKg: '60', containerNumber: `${ref.replace(/\W/g, '').slice(-7)}0001` }],
    },
    userId,
  );
  await postPurchaseContract({ id: c.id, companyId, userId });
  await receiveEverything({ companyId, purchaseContractId: c.id, warehouseId, userId, receiptDate: utcDate('2026-08-20') });
  return { contractId: c.id, batchId: (await prisma.batch.findFirstOrThrow({ where: { purchaseContractId: c.id } })).id };
};

const sell = (kgA: string, kgB: string, typedRate = '9.85') =>
  ({
    companyId, invoiceDate: utcDate('2026-09-01'), customerId, currency: 'MAD', rateToUsd: typedRate, rateLocalPerUsd: typedRate,
    lines: [
      { batchId: batchA, warehouseId, quantity: kgA, unit: 'KG' as const, unitPrice: '50' },
      { batchId: batchB, warehouseId, quantity: kgB, unit: 'KG' as const, unitPrice: '50' },
    ],
  }) as never;

const usdBalance = async (sourceId: string) => {
  const lines = await prisma.journalLine.findMany({ where: { journalEntry: { sourceId, status: 'POSTED' } } });
  return lines.reduce((t, l) => t.plus(dec(l.debitUsd)).minus(dec(l.creditUsd)), dec(0)).abs().toFixed(2);
};
const localOf = async (sourceId: string) => {
  const lines = await prisma.journalLine.findMany({ where: { journalEntry: { sourceId } }, orderBy: { id: 'asc' } });
  return lines.map((l) => `${dec(l.debitLocal).toFixed(2)}/${dec(l.creditLocal).toFixed(2)}`).join(',');
};

beforeAll(async () => {
  await resetDatabase();
  const ctx = await getContext();
  companyId = ctx.morocco.id;
  userId = ctx.admin.id;
  const masters = await createMasters(companyId, { currency: 'MAD' });
  customerId = masters.customer.id;
  warehouseId = masters.warehouses[0].id;
  madCash = (await getCashAccount(companyId, 'MAD')).id;
  const a = await order('ICUL/FID/RATE/A', '10.30', '4.40', masters);
  const b = await order('ICUL/FID/RATE/B', '10.00', '4.50', masters);
  batchA = a.batchId;
  batchB = b.batchId;
  contractA = a.contractId;
}, 300_000);

describe('the invoice rate is the orders’ rates weighted by the kilos sold', () => {
  it('works the client’s two examples', () => {
    const r = (a: string, b: string) => weightedPoRate([{ quantityKg: dec(a), poRate: dec('10.30') }, { quantityKg: dec(b), poRate: dec('10.00') }])!.toFixed(4);
    expect(r('7000', '3000')).toBe('10.2100');
    expect(r('8000', '2000')).toBe('10.2400');
    expect(weightedPoRate([{ quantityKg: dec('10'), poRate: dec(0) }])).toBeNull();
  });

  it('ignores a typed rate and locks 10.21 on a 70/30 invoice', async () => {
    const inv = await createSalesInvoice(sell('7000', '3000'), userId);
    expect(dec(inv.rateLocalPerUsd).toFixed(4)).toBe('10.2100');
    expect(dec(inv.rateToUsd).toFixed(4)).toBe('10.2100');
    expect(dec(inv.totalAmountUsd).toFixed(2)).toBe((500_000 / 10.21).toFixed(2));
    await postSalesInvoice({ id: inv.id, companyId, userId });
    expect(await usdBalance(inv.id)).toBe('0.00');
  }, 120_000);

  it('locks 10.24 on an 80/20 invoice', async () => {
    const inv = await createSalesInvoice(sell('800', '200'), userId);
    expect(dec(inv.rateLocalPerUsd).toFixed(4)).toBe('10.2400');
  }, 60_000);

  it('keeps a posted invoice’s rate when an order’s rate is changed later', async () => {
    const inv = await prisma.salesInvoice.findFirstOrThrow({ where: { companyId, status: 'POSTED' } });
    await editOrderRate({ companyId, contractId: contractA, userId, rateLocalPerUsd: '10.50' });
    const after = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: inv.id } });
    expect(dec(after.rateLocalPerUsd).toFixed(4)).toBe('10.2100');
  }, 120_000);
});

describe('restating an old invoice’s rate moves dollars only', () => {
  it('re-rates the invoice and its receipt; a paid invoice still clears to zero in dollars; no local figure moves', async () => {
    const inv = await createSalesInvoice(sell('100', '100'), userId);
    await postSalesInvoice({ id: inv.id, companyId, userId });
    const receipt = await createReceipt(
      { companyId, receiptDate: utcDate('2026-09-05'), customerId, currency: 'MAD', amount: '10000', rateToUsd: '9.85', rateLocalPerUsd: '9.85', paymentMethod: 'CASH', cashBankAccountId: madCash, allocations: [{ salesInvoiceId: inv.id, amount: '10000' }] } as never,
      userId,
    );
    await postReceipt({ id: receipt.id, companyId, userId });

    // As if typed at 9.60 in the old days, then restated to the order rates.
    await transaction((tx) => restateInvoiceRate(tx, { companyId, invoiceId: inv.id, rate: dec('9.60') }));
    const invLocal = await localOf(inv.id);
    const rcpLocal = await localOf(receipt.id);
    const result = await transaction((tx) => restateInvoiceRate(tx, { companyId, invoiceId: inv.id, rate: dec('10.4000') }));
    expect(result.oldRate.toFixed(2)).toBe('9.60');

    const after = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: inv.id }, include: { allocations: true } });
    expect(dec(after.rateLocalPerUsd).toFixed(4)).toBe('10.4000');
    expect(dec(after.totalAmountUsd).toFixed(2)).toBe((10_000 / 10.4).toFixed(2));
    expect(dec(after.allocations[0].amountUsd).toFixed(2)).toBe((10_000 / 10.4).toFixed(2));
    const outstanding = await transaction((tx) => getInvoiceOutstanding(tx, inv.id));
    expect(outstanding.amount.abs().toFixed(2)).toBe('0.00');
    expect(outstanding.amountUsd.abs().toFixed(2)).toBe('0.00');
    expect(await usdBalance(inv.id)).toBe('0.00');
    expect(await usdBalance(receipt.id)).toBe('0.00');
    expect(await localOf(inv.id)).toBe(invLocal);
    expect(await localOf(receipt.id)).toBe(rcpLocal);

    // The cash keeps its own 9.85; the difference sits on FX gain/loss.
    const fx = await prisma.journalLine.findMany({ where: { journalEntry: { sourceId: receipt.id }, account: { systemKey: 'FX_GAIN_LOSS' } } });
    const fxUsd = fx.reduce((t, l) => t.plus(dec(l.debitUsd)).minus(dec(l.creditUsd)), dec(0));
    expect(fxUsd.toFixed(2)).toBe(dec(10_000 / 10.4).minus(dec(10_000 / 9.85)).toFixed(2));

    // Twice is the same as once.
    await transaction((tx) => restateInvoiceRate(tx, { companyId, invoiceId: inv.id, rate: dec('10.4000') }));
    expect(await usdBalance(receipt.id)).toBe('0.00');
    const fxAgain = await prisma.journalLine.findMany({ where: { journalEntry: { sourceId: receipt.id }, account: { systemKey: 'FX_GAIN_LOSS' } } });
    expect(fxAgain.reduce((t, l) => t.plus(dec(l.debitUsd)).minus(dec(l.creditUsd)), dec(0)).toFixed(2)).toBe(fxUsd.toFixed(2));
  }, 180_000);

  it('restates an older receipt whose receivable line does not name the invoice', async () => {
    const inv = await createSalesInvoice(sell('50', '50'), userId);
    await postSalesInvoice({ id: inv.id, companyId, userId });
    const receipt = await createReceipt(
      { companyId, receiptDate: utcDate('2026-09-06'), customerId, currency: 'MAD', amount: '5000', rateToUsd: '9.60', rateLocalPerUsd: '9.60', paymentMethod: 'CASH', cashBankAccountId: madCash, allocations: [{ salesInvoiceId: inv.id, amount: '5000' }] } as never,
      userId,
    );
    await postReceipt({ id: receipt.id, companyId, userId });
    // As the first receipts were written: the receivable line names no invoice.
    await prisma.journalLine.updateMany({ where: { journalEntry: { sourceId: receipt.id }, salesInvoiceId: inv.id }, data: { salesInvoiceId: null } });
    await transaction((tx) => restateInvoiceRate(tx, { companyId, invoiceId: inv.id, rate: dec('9.85') }));
    await transaction((tx) => restateInvoiceRate(tx, { companyId, invoiceId: inv.id, rate: dec('10.15') }));
    expect(await usdBalance(receipt.id)).toBe('0.00');
    const ar = await prisma.journalLine.findFirstOrThrow({ where: { journalEntry: { sourceId: receipt.id }, account: { systemKey: 'ACCOUNTS_RECEIVABLE' } } });
    expect(dec(ar.creditUsd).toFixed(2)).toBe((5000 / 10.15).toFixed(2));
  }, 180_000);

  it('editing a paid invoice re-locks the rate and keeps the receipt clearing it', async () => {
    const inv = await prisma.salesInvoice.findFirstOrThrow({ where: { companyId, status: 'POSTED', allocations: { some: {} } } });
    const updated = await updateSalesInvoice(inv.id, sell('150', '50'), userId);
    // A at 10.50 now (edited above), B at 10.00: (150×10.50 + 50×10.00) ÷ 200.
    expect(dec(updated.rateLocalPerUsd).toFixed(4)).toBe('10.3750');
    const outstanding = await transaction((tx) => getInvoiceOutstanding(tx, inv.id));
    expect(outstanding.amountUsd.abs().toFixed(2)).toBe('0.00');
    const receipt = await prisma.receiptAllocation.findFirstOrThrow({ where: { salesInvoiceId: inv.id } });
    expect(await usdBalance(receipt.receiptId)).toBe('0.00');
  }, 180_000);
});
