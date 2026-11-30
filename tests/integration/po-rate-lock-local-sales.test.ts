import { beforeAll, describe, expect, it } from 'vitest';
import { prisma, resetDatabase, getContext, createMasters, getCashAccount, utcDate, receiveEverything, editOrderRate } from '../helpers';
import { createPurchaseContract, postPurchaseContract } from '@/lib/services/purchase';
import { createSalesInvoice, postSalesInvoice } from '@/lib/services/sales';
import { createReceipt } from '@/lib/services/receipt';
import { createPayment, postPayment, reversePayment, updatePayment } from '@/lib/services/payment';
import { getPurchaseRateLock } from '@/lib/services/purchase-rate-lock';
import { getShipmentProfitability } from '@/lib/services/profitability';
import { getInventoryValuation } from '@/lib/services/stock';
import { restateInventorySplit } from '@/lib/services/inventory-split';
import { reconcile } from '@/lib/services/reconciliation';
import { customerCurrencies, customerCurrencyProblem } from '@/lib/company-currencies';

/**
 * The client's final currency correction, 30 Nov 2026.
 *
 *  1. Morocco sells in MAD and Pakistan in PKR: customer invoices and
 *     receipts are in the company's own currency, with no rate on them.
 *     Everything else keeps its USD figures.
 *  2. A purchase order's rate is editable until the supplier is paid; the
 *     paid part is then locked at the rate it stood at, and only the unpaid
 *     part can still be corrected. Paid in full, the rate cannot change.
 *  3. Dubai keeps selling in dollars, with its rates.
 */
let companyId: string;
let dubaiId: string;
let userId: string;
let contractId: string;
let vendorId: string;
let customerId: string;
let madBank: string;
let warehouseId: string;
let invoiceTotal: string;

const pay = async (date: string, usd: string, rate: string) => {
  const mad = (Number(usd) * Number(rate)).toFixed(2);
  const p = await createPayment(
    {
      companyId, paymentDate: utcDate(date), vendorId, currency: 'MAD', amount: mad, rateToUsd: rate, rateLocalPerUsd: rate,
      paymentMethod: 'BANK_TRANSFER', cashBankAccountId: madBank, allocations: [{ purchaseContractId: contractId, amount: usd }],
    },
    userId,
  );
  await postPayment({ id: p.id, companyId, userId });
  return p.id;
};
const orderRate = async () => Number((await prisma.purchaseContract.findUniqueOrThrow({ where: { id: contractId } })).rateLocalPerUsd);
const goodsLocal = async () => Number((await getShipmentProfitability({ companyId })).find((r) => r.contractId === contractId)!.goodsCostLocal);

beforeAll(async () => {
  await resetDatabase();
  const ctx = await getContext();
  companyId = ctx.morocco.id;
  dubaiId = ctx.dubai.id;
  userId = ctx.admin.id;
  const masters = await createMasters(companyId, { currency: 'MAD' });
  vendorId = masters.vendor.id;
  customerId = masters.customer.id;
  madBank = (await getCashAccount(companyId, 'MAD')).id;
  warehouseId = masters.warehouses[0].id;
  // USD 100,000: 10,000 KG at USD 10.00, at 10.30.
  const c = await createPurchaseContract(
    {
      companyId, contractDate: utcDate('2026-08-01'), vendorId, currency: 'USD', rateToUsd: '1', rateLocalPerUsd: '10.30', freightAmount: '0',
      contractReference: 'ICUL/FID/LOCK/1',
      lines: [{ itemId: masters.item.id, quantity: '10000', unit: 'KG' as const, unitPrice: '10', bagWeightKg: '60', containerNumber: 'LOCK0000001' }],
    },
    userId,
  );
  contractId = c.id;
  await postPurchaseContract({ id: contractId, companyId, userId });
  await receiveEverything({ companyId, purchaseContractId: contractId, warehouseId: masters.warehouses[0].id, userId, receiptDate: utcDate('2026-08-20') });
  const batchId = (await prisma.batch.findFirstOrThrow({ where: { purchaseContractId: contractId } })).id;
  const inv = await createSalesInvoice(
    { companyId, invoiceDate: utcDate('2026-09-01'), customerId, currency: 'MAD', rateToUsd: '10.30', rateLocalPerUsd: '10.30', lines: [{ batchId, warehouseId: masters.warehouses[0].id, quantity: '4000', unit: 'KG' as const, unitPrice: '150' }] } as never,
    userId,
  );
  await postSalesInvoice({ id: inv.id, companyId, userId });
  invoiceTotal = String((await prisma.salesInvoice.findUniqueOrThrow({ where: { id: inv.id } })).totalAmount);
}, 300_000);

describe('Morocco and Pakistan: customers are invoiced and pay in the company’s own currency', () => {
  it('offers only MAD in Morocco and PKR in Pakistan, and every currency it had in Dubai', () => {
    expect(customerCurrencies('MAD')).toEqual(['MAD']);
    expect(customerCurrencies('PKR')).toEqual(['PKR']);
    expect(customerCurrencies('AED')).toEqual(['USD', 'AED', 'MAD']);
    expect(customerCurrencyProblem('MAD', 'USD')).toMatch(/in MAD only/);
    expect(customerCurrencyProblem('PKR', 'USD')).toMatch(/in PKR only/);
    expect(customerCurrencyProblem('AED', 'USD')).toBeNull();
    // An old record keeps the currency it already has.
    expect(customerCurrencyProblem('MAD', 'USD', 'USD')).toBeNull();
  });

  it('refuses a dollar invoice or a dollar receipt in Morocco, on the server', async () => {
    const batchId = (await prisma.batch.findFirstOrThrow({ where: { purchaseContractId: contractId } })).id;
    await expect(
      createSalesInvoice(
        { companyId, invoiceDate: utcDate('2026-09-02'), customerId, currency: 'USD', rateToUsd: '1', rateLocalPerUsd: '10.30', lines: [{ batchId, warehouseId, quantity: '10', unit: 'KG' as const, unitPrice: '15' }] } as never,
        userId,
      ),
    ).rejects.toThrow(/in MAD only/);
    const usdBank = await prisma.cashBankAccount.findFirst({ where: { companyId, currency: 'USD' } });
    await expect(
      createReceipt(
        { companyId, receiptDate: utcDate('2026-09-03'), customerId, currency: 'USD', amount: '1000', rateToUsd: '1', rateLocalPerUsd: '10.30', cashBankAccountId: usdBank?.id ?? madBank, paymentMethod: 'BANK_TRANSFER', allocations: [] } as never,
        userId,
      ),
    ).rejects.toThrow(/in MAD only/);
  }, 60_000);

  it('still lets Dubai receive dollars, with the rate on the voucher', async () => {
    const dubaiMasters = await createMasters(dubaiId, { currency: 'USD' });
    const usdBank = await getCashAccount(dubaiId, 'USD');
    const receipt = await createReceipt(
      { companyId: dubaiId, receiptDate: utcDate('2026-09-03'), customerId: dubaiMasters.customer.id, currency: 'USD', amount: '1000', rateToUsd: '1', rateLocalPerUsd: '3.6725', cashBankAccountId: usdBank.id, paymentMethod: 'BANK_TRANSFER', allocations: [], keepRemainderAsAdvance: true } as never,
      userId,
    );
    expect(receipt.currency).toBe('USD');
    expect(String(receipt.rateLocalPerUsd)).toBe('3.6725');
  }, 60_000);
});

describe('the purchase order’s rate: editable until paid, the paid part locked', () => {
  it('locks a part payment at the order’s rate when it is posted, and moves no cost', async () => {
    const before = await goodsLocal();
    await pay('2026-09-10', '40000', '10.25');
    const lock = await getPurchaseRateLock(prisma, contractId);
    expect(lock.paidUsd.toFixed(2)).toBe('40000.00');
    expect(lock.portions[0].rate.toFixed(4)).toBe('10.3000');
    expect(lock.portions[0].pending).toBe(false);
    expect(lock.fullyPaid).toBe(false);
    expect(await orderRate()).toBeCloseTo(10.3, 8);
    expect(await goodsLocal()).toBeCloseTo(before, 2);
  }, 120_000);

  it('a correction moves only the unpaid part: 60,000 at 10.60 with 40,000 kept at 10.30 is 10.48', async () => {
    await editOrderRate({ companyId, contractId, userId, rateLocalPerUsd: '10.60' });
    expect(await orderRate()).toBeCloseTo(10.48, 8);
    expect(await goodsLocal()).toBeCloseTo(40_000 * 10.3 + 60_000 * 10.6, 2);
    const lock = await getPurchaseRateLock(prisma, contractId);
    expect(lock.unpaidRate.toFixed(4)).toBe('10.6000');
    expect(lock.paidLocal.toFixed(2)).toBe('412000.00');

    // And again, down to 9.90 — the paid 412,000 never moves.
    await editOrderRate({ companyId, contractId, userId, rateLocalPerUsd: '9.90' });
    expect(await orderRate()).toBeCloseTo(10.06, 8);
    expect(await goodsLocal()).toBeCloseTo(412_000 + 60_000 * 9.9, 2);
    // Stock and cost of sales follow the order's rate; the invoice does not.
    const perKg = (412_000 + 594_000) / 10_000;
    const stock = (await getInventoryValuation(companyId)).reduce((t, l) => t + Number(l.valueLocal), 0);
    expect(stock).toBeCloseTo(6_000 * perKg, 1);
    const invoice = await prisma.salesInvoice.findFirstOrThrow({ where: { companyId, status: 'POSTED' } });
    expect(String(invoice.totalAmount)).toBe(invoiceTotal);
  }, 300_000);

  it('paid in full, the rate is locked: a change is refused, a save without one is not', async () => {
    const second = await pay('2026-09-20', '60000', '9.95');
    const lock = await getPurchaseRateLock(prisma, contractId);
    expect(lock.fullyPaid).toBe(true);
    expect(lock.portions.map((p) => p.rate.toFixed(4))).toEqual(['10.3000', '9.9000']);
    await expect(editOrderRate({ companyId, contractId, userId, rateLocalPerUsd: '10.00' })).rejects.toThrow(/paid in full/);
    // The rate as it stands saves (a note, a port …) and moves nothing.
    await editOrderRate({ companyId, contractId, userId, rateLocalPerUsd: lock.orderRate.toString() });
    expect(await orderRate()).toBeCloseTo(10.06, 8);

    // A payment corrected in place keeps the rate its dollars were locked at.
    const p = await prisma.payment.findUniqueOrThrow({ where: { id: second }, include: { allocations: true } });
    await updatePayment(
      second,
      {
        companyId, paymentDate: p.paymentDate, vendorId, currency: 'MAD', amount: p.amount.toString(), rateToUsd: p.rateToUsd.toString(), rateLocalPerUsd: p.rateLocalPerUsd.toString(),
        paymentMethod: 'BANK_TRANSFER', cashBankAccountId: madBank, reference: 'Corrected reference', allocations: [{ purchaseContractId: contractId, amount: '60000' }],
      } as never,
      userId,
    );
    expect((await getPurchaseRateLock(prisma, contractId)).portions.map((p) => p.rate.toFixed(4))).toEqual(['10.3000', '9.9000']);

    // Taken back, its dollars are unpaid again — still at 9.90, nothing moved — and correctable.
    await reversePayment({ id: second, companyId, userId, reason: 'Wrong bank' });
    const reopened = await getPurchaseRateLock(prisma, contractId);
    expect(reopened.fullyPaid).toBe(false);
    expect(reopened.unpaidRate.toFixed(4)).toBe('9.9000');
    expect(await orderRate()).toBeCloseTo(10.06, 8);
    await editOrderRate({ companyId, contractId, userId, rateLocalPerUsd: '10.10' });
    expect(await orderRate()).toBeCloseTo((412_000 + 60_000 * 10.1) / 100_000, 8);
  }, 600_000);

  it('a payment from before the lock is locked at the order’s rate the next time it is corrected', async () => {
    await pay('2026-09-25', '30000', '10.12');
    // As if posted before this column existed.
    await prisma.paymentAllocation.updateMany({ where: { purchaseContractId: contractId, payment: { paymentDate: utcDate('2026-09-25') } }, data: { lockedRateLocalPerUsd: null } });
    const legacy = await getPurchaseRateLock(prisma, contractId);
    expect(legacy.portions.find((p) => p.pending)!.rate.toFixed(4)).toBe('10.1000');
    await editOrderRate({ companyId, contractId, userId, rateLocalPerUsd: '10.40' });
    const after = await getPurchaseRateLock(prisma, contractId);
    expect(after.portions.every((p) => !p.pending)).toBe(true);
    expect(after.portions.map((p) => p.rate.toFixed(4))).toEqual(['10.3000', '10.1000']);
    // 40,000 at 10.30 + 30,000 at 10.10 + 30,000 unpaid at 10.40.
    expect(await orderRate()).toBeCloseTo((412_000 + 303_000 + 312_000) / 100_000, 8);
  }, 300_000);

  it('the books, the costing and the reports still agree', async () => {
    await restateInventorySplit({ companyId, userId, trigger: 'a test' });
    const failed = (await reconcile(companyId)).checks.filter((c) => c.group === 'Reports' && !c.passed).map((c) => `${c.label}: ${c.left.value} vs ${c.right.value}`);
    expect(failed).toEqual([]);
  }, 300_000);
});
