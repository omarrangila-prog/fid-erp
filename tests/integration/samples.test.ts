import { beforeAll, describe, expect, it } from 'vitest';
import { prisma, resetDatabase, getContext, createMasters, getCashAccount, utcDate, receiveEverything } from '../helpers';
import { createPurchaseContract, postPurchaseContract } from '@/lib/services/purchase';
import { createExpense, postExpense } from '@/lib/services/expense';
import { computeInventorySplit, restateInventorySplit } from '@/lib/services/inventory-split';
import { recordSample, reverseSample, listSamples, editSample } from '@/lib/services/samples';
import { getBatchCostings } from '@/lib/services/landed-cost';
import { getOrderSalesProgress } from '@/lib/services/profitability';
import { getProfitAndLoss } from '@/lib/services/reports';
import { reconcile } from '@/lib/services/reconciliation';
import { ACCOUNT_KEYS } from '@/lib/constants';
import { dec, toMoney } from '@/lib/money';

/**
 * The client's request (17 Dec): 5 KG in a batch, 3 KG given to a customer
 * as a sample. The 3 KG leave the batch, their full cost goes to Sampling
 * Expense, and what the customer paid is recorded on its own line against
 * the same sample. Both are separate lines on the profit and loss.
 */

let companyId: string;
let userId: string;
let contractId: string;
let shipmentId: string;
let warehouseId: string;
let batchId: string;
let customerId: string;
let cashId: string;

async function balanceOf(systemKey: string) {
  const rows = await prisma.$queryRaw<Array<{ local: string }>>`
    SELECT COALESCE(SUM(jl."debitLocal" - jl."creditLocal"), 0)::text AS local
    FROM journal_lines jl JOIN journal_entries je ON je."id" = jl."journalEntryId" JOIN accounts a ON a."id" = jl."accountId"
    WHERE je."companyId" = ${companyId} AND je."status" = 'POSTED' AND a."systemKey" = ${systemKey}`;
  return toMoney(rows[0]?.local ?? 0);
}

async function onHand() {
  const b = await prisma.inventoryBalance.aggregate({ where: { batchId }, _sum: { onHandKg: true } });
  return dec(b._sum.onHandKg ?? 0);
}

async function perKg() {
  const [c] = await getBatchCostings({ companyId, batchIds: [batchId] });
  return dec(c.landedPerKgLocal);
}

async function shipmentExpense(amount: string, date: string) {
  const category = await prisma.expenseCategory.findFirstOrThrow({ where: { companyId, kind: 'SHIPMENT', capitaliseByDefault: true } });
  const expense = await createExpense(
    {
      companyId, expenseDate: utcDate(date), expenseCategoryId: category.id, shipmentId,
      currency: 'MAD', amount, rateToUsd: '10', rateLocalPerUsd: '10', kind: 'SHIPMENT',
      capitaliseToLandedCost: true, allocationMethod: 'PER_CONTAINER', paymentMethod: 'BANK_TRANSFER', cashBankAccountId: cashId, description: 'Clearing',
    } as never,
    userId,
  );
  await postExpense({ id: expense.id, companyId, userId });
}

async function inStep() {
  await restateInventorySplit({ companyId, userId, trigger: 'samples test' });
  const split = await computeInventorySplit(companyId);
  expect(split.totalGap.abs().lessThan('0.05')).toBe(true);
  expect(split.samplingCorrection.abs().lessThan('0.01')).toBe(true);
  return split;
}

const year = { from: utcDate('2026-01-01'), to: utcDate('2026-12-31') };
const pnlLine = (lines: Array<{ name: string; amountLocal: ReturnType<typeof dec> }>, name: string) => lines.find((l) => l.name === name)?.amountLocal.toFixed(2) ?? null;

beforeAll(async () => {
  await resetDatabase();
  const ctx = await getContext();
  companyId = ctx.morocco.id;
  userId = ctx.admin.id;
  const masters = await createMasters(companyId, { currency: 'MAD' });
  warehouseId = masters.warehouses[0].id;
  customerId = masters.customer.id;
  cashId = (await getCashAccount(companyId, 'MAD')).id;
  const contract = await createPurchaseContract(
    {
      companyId, contractDate: utcDate('2026-06-01'), vendorId: masters.vendor.id, currency: 'USD', rateToUsd: '1', rateLocalPerUsd: '10', freightAmount: '0',
      contractReference: 'ICUL/FID/SMP/1',
      lines: [{ itemId: masters.item.id, quantity: '1000', unit: 'KG' as const, unitPrice: '5.00', bagWeightKg: '60', lotNumber: 'SM-L1', batchNumber: 'SMP1', containerNumber: 'SMPBOX01' }],
    },
    userId,
  );
  await postPurchaseContract({ id: contract.id, companyId, userId });
  contractId = contract.id;
  const batch = await prisma.batch.findFirstOrThrow({ where: { purchaseContractId: contract.id } });
  batchId = batch.id;
  shipmentId = batch.shipmentId!;
  await receiveEverything({ companyId, purchaseContractId: contract.id, warehouseId, userId, receiptDate: utcDate('2026-07-01') });
  await inStep();
}, 300_000);

describe('Sampling Expense', () => {
  let sampleId: string;
  let netBefore: ReturnType<typeof dec>;

  it('refuses more KG than the batch holds, and a paid sample with no account', async () => {
    await expect(recordSample({ companyId, userId, customerId, warehouseId, batchId, sampleDate: utcDate('2026-08-01'), quantityKg: '1000.5' })).rejects.toThrow();
    await expect(recordSample({ companyId, userId, customerId, warehouseId, batchId, sampleDate: utcDate('2026-08-01'), quantityKg: '3', receivedAmount: '20' })).rejects.toThrow();
  });

  it('takes 3 KG out of the batch and charges their full cost to Sampling Expense', async () => {
    netBefore = (await getProfitAndLoss({ companyId, ...year })).totals.netProfitLocal;
    const cost = (await perKg()).times(3);
    expect(cost.toFixed(2)).toBe('150.00');
    const s = await recordSample({ companyId, userId, customerId, warehouseId, batchId, sampleDate: utcDate('2026-08-01'), quantityKg: '3', receivedAmount: '60', cashBankAccountId: cashId, notes: 'Cupping' });
    sampleId = s.id;
    expect(s.sampleNumber).toMatch(/SMP-000001$/);
    expect((await onHand()).toFixed(3)).toBe('997.000');
    expect((await balanceOf(ACCOUNT_KEYS.SAMPLING_EXPENSE)).toFixed(2)).toBe('150.00');
    expect((await balanceOf(ACCOUNT_KEYS.SAMPLE_RECEIPTS)).toFixed(2)).toBe('-60.00');
    const pnl = await getProfitAndLoss({ companyId, ...year });
    expect(pnlLine(pnl.operatingExpenses, 'Sampling Expense')).toBe('150.00');
    expect(pnlLine(pnl.operatingExpenses, 'Received from Customers for Samples')).toBe('-60.00');
    expect(pnl.totals.revenueLocal.toFixed(2)).toBe('0.00');
    expect(netBefore.minus(pnl.totals.netProfitLocal).toFixed(2)).toBe('90.00');
    const [row] = await listSamples({ companyId, id: sampleId });
    expect(row.costLocal.toFixed(2)).toBe('150.00');
    expect(row.receivedAmount.toFixed(2)).toBe('60.00');
    const progress = (await getOrderSalesProgress(companyId)).get(contractId)!;
    expect(progress.sampledKg.toFixed(3)).toBe('3.000');
    await inStep();
    const rec = await reconcile(companyId);
    expect(rec.checks.filter((c) => !c.passed).map((c) => c.label)).toEqual([]);
  });

  it('follows the batch cost when a later shipment cost arrives', async () => {
    await shipmentExpense('10000', '2026-08-05');
    const cost = toMoney((await perKg()).times(3));
    expect(cost.toFixed(2)).toBe('180.00');
    await inStep();
    expect((await balanceOf(ACCOUNT_KEYS.SAMPLING_EXPENSE)).toFixed(2)).toBe('180.00');
    const [row] = await listSamples({ companyId, id: sampleId });
    expect(row.costLocal.toFixed(2)).toBe('180.00');
  });

  it('correcting the sample (client, 21 Dec) keeps its number; stock and books follow', async () => {
    const saved = await editSample({ id: sampleId, companyId, userId, customerId, warehouseId, batchId, sampleDate: utcDate('2026-08-06'), quantityKg: '5', receivedAmount: '0', notes: 'Free after all', reason: 'Wrong KG' });
    expect(saved.id).toBe(sampleId);
    expect(saved.sampleNumber).toMatch(/SMP-000001$/);
    expect((await onHand()).toFixed(3)).toBe('995.000');
    await inStep();
    expect((await balanceOf(ACCOUNT_KEYS.SAMPLING_EXPENSE)).toFixed(2)).toBe('300.00');
    expect((await balanceOf(ACCOUNT_KEYS.SAMPLE_RECEIPTS)).toFixed(2)).toBe('0.00');
    const [row] = await listSamples({ companyId, id: sampleId });
    expect(row.status).toBe('POSTED');
    expect(row.quantityKg.toFixed(3)).toBe('5.000');
    expect(await prisma.sampleIssue.count({ where: { companyId } })).toBe(1);
    await expect(editSample({ id: sampleId, companyId, userId, customerId, warehouseId, batchId, sampleDate: utcDate('2026-08-06'), quantityKg: '1000.5' })).rejects.toThrow();
    expect((await onHand()).toFixed(3)).toBe('995.000');
    const rec = await reconcile(companyId);
    expect(rec.checks.filter((c) => !c.passed).map((c) => c.label)).toEqual([]);
  });

  it('deleting the sample puts the KG back and reverses the entry', async () => {
    await reverseSample({ id: sampleId, companyId, userId, reason: 'Entered by mistake' });
    expect((await onHand()).toFixed(3)).toBe('1000.000');
    await inStep();
    expect((await balanceOf(ACCOUNT_KEYS.SAMPLING_EXPENSE)).toFixed(2)).toBe('0.00');
    expect((await balanceOf(ACCOUNT_KEYS.SAMPLE_RECEIPTS)).toFixed(2)).toBe('0.00');
    const [row] = await listSamples({ companyId, id: sampleId });
    expect(row.status).toBe('REVERSED');
    const rec = await reconcile(companyId);
    expect(rec.checks.filter((c) => !c.passed).map((c) => c.label)).toEqual([]);
  });
});
