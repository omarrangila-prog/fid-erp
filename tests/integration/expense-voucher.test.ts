import { beforeAll, describe, expect, it } from 'vitest';
import { prisma, resetDatabase, getContext, createMasters, getCashAccount, utcDate } from '../helpers';
import { transaction } from '@/lib/db';
import { createPurchaseContract, postPurchaseContract } from '@/lib/services/purchase';
import { getCashBankBalance, postJournalEntry } from '@/lib/services/accounting';
import { getCompanyContext } from '@/lib/services/company';
import { getExpenseSettlements } from '@/lib/services/expense-settlement';
import { getOrderCostSheets } from '@/lib/services/order-cost';
import { updatePayment } from '@/lib/services/payment';
import { postExpenseVoucher } from '@/lib/services/expense-voucher';
import { ACCOUNT_KEYS } from '@/lib/constants';
import { quickCreateJournalAccount } from '@/lib/services/chart-of-accounts';
import { getBillLedgers } from '@/lib/services/ledger-settlement';

/**
 * One cheque, two shipments (client, 24 Dec): MAD 10,000 from the bank paid
 * transport — 7,000 on one shipment, 3,000 on the other. The bank shows one
 * 10,000; each shipment carries its own share; both lines read Paid.
 */

let ctx: Awaited<ReturnType<typeof getContext>>;
let companyId: string;
let bankId: string;
const ship: Record<'a' | 'b', string> = { a: '', b: '' };
let transportId: string;

const bank = () => transaction((tx) => getCashBankBalance(tx, companyId, bankId)).then(Number);
const cost = async (ref: string) => Number((await getOrderCostSheets(companyId)).find((s) => s.contractReference === ref)!.expenseLocal);

beforeAll(async () => {
  await resetDatabase();
  ctx = await getContext();
  companyId = ctx.morocco.id;
  const masters = await createMasters(companyId, { currency: 'MAD' });
  await prisma.exchangeRate.create({ data: { companyId, quoteCurrency: 'MAD', rate: '10', effectiveDate: utcDate('2026-01-01') } });
  bankId = (await getCashAccount(companyId, 'MAD')).id;
  // Each order at its own USD rate, as on the live books: neither equals the company's rate.
  for (const [key, ref, orderRate] of [['a', 'ICUL/EV/A', '10.3'], ['b', 'ICUL/EV/B', '10.7']] as const) {
    const contract = await createPurchaseContract(
      {
        companyId, contractDate: utcDate('2026-11-01'), vendorId: masters.vendor.id, currency: 'USD', rateToUsd: '1', rateLocalPerUsd: orderRate,
        freightAmount: '0', contractReference: ref,
        lines: [{ itemId: masters.item.id, quantity: '6000', unit: 'KG', unitPrice: '2.00', bagWeightKg: '60', lotNumber: `EV-${key}` }],
      },
      ctx.admin.id,
    );
    await postPurchaseContract({ id: contract.id, companyId, userId: ctx.admin.id });
    ship[key] = (await prisma.batch.findFirstOrThrow({ where: { purchaseContractId: contract.id } })).shipmentId!;
  }
  transportId = (await prisma.expenseCategory.findFirstOrThrow({ where: { companyId, code: 'TRANSPORT' } })).id;
  const equity = await prisma.account.findFirstOrThrow({ where: { companyId, type: 'EQUITY' } });
  const company = await transaction((tx) => getCompanyContext(tx, companyId));
  await transaction((tx) =>
    postJournalEntry(tx, {
      companyId, entryDate: utcDate('2026-11-01'), description: 'Capital', sourceType: 'MANUAL', sourceId: `cap-${Date.now()}`,
      createdById: ctx.admin.id, localCurrency: company.localCurrency, rateLocalPerUsd: '10',
      lines: [
        { cashBankAccountId: bankId, direction: 'DEBIT', currency: 'MAD', amount: '50000', rateToUsd: '10' },
        { accountId: equity.id, direction: 'CREDIT', currency: 'MAD', amount: '50000', rateToUsd: '10' },
      ],
    }),
  );

  // As on the live books (28 Dec): a voucher paid more out of the bank against
  // Accrued Expenses than was owed there. The rest waits as an advance for the
  // next cost, and must not claim the costs this payment is itself paying.
  await transaction((tx) =>
    postJournalEntry(tx, {
      companyId, entryDate: utcDate('2026-11-20'), description: 'Rent overpaid', sourceType: 'MANUAL', sourceId: `over-${Date.now()}`,
      createdById: ctx.admin.id, localCurrency: company.localCurrency, rateLocalPerUsd: '10',
      lines: [
        { accountKey: ACCOUNT_KEYS.ACCRUED_EXPENSES, direction: 'DEBIT', currency: 'MAD', amount: '20000', rateToUsd: '10' },
        { cashBankAccountId: bankId, direction: 'CREDIT', currency: 'MAD', amount: '20000', rateToUsd: '10' },
      ],
    }),
  );
}, 300_000);

describe('one bank payment across two shipments', () => {
  let result: Awaited<ReturnType<typeof postExpenseVoucher>>;

  it('takes 10,000 out of the bank once and puts 7,000 and 3,000 on the shipments', async () => {
    const before = await bank();
    const [a0, b0] = [await cost('ICUL/EV/A'), await cost('ICUL/EV/B')];
    result = await postExpenseVoucher(
      {
        companyId, date: utcDate('2026-12-10'), cashBankAccountId: bankId, method: 'BANK_TRANSFER', kind: 'SHIPMENT', reference: 'CHQ 4411',
        lines: [
          { shipmentId: ship.a, expenseCategoryId: transportId, amount: '7000', description: 'Transport to warehouse' },
          { shipmentId: ship.b, expenseCategoryId: transportId, amount: '3000', description: 'Transport to warehouse' },
        ],
      },
      ctx.admin.id,
    );
    expect(await bank()).toBe(before - 10000);
    expect((await cost('ICUL/EV/A')) - a0).toBe(7000);
    expect((await cost('ICUL/EV/B')) - b0).toBe(3000);
  }, 300_000);

  it('shows one line of 10,000 on the bank account', async () => {
    const gl = (await prisma.cashBankAccount.findUniqueOrThrow({ where: { id: bankId } })).glAccountId;
    const bankLines = await prisma.journalLine.findMany({
      where: { accountId: gl, journalEntry: { companyId, status: 'POSTED', entryDate: utcDate('2026-12-10') } },
      select: { creditLocal: true },
    });
    expect(bankLines.map((l) => Number(l.creditLocal))).toEqual([10000]);
  }, 300_000);

  it('reads both lines as paid from the bank, and leaves Accrued Expenses where it was', async () => {
    const expenses = await prisma.expense.findMany({ where: { id: { in: result.expenseIds } }, include: { cashBankAccount: true } });
    const settled = await getExpenseSettlements(companyId, expenses);
    expect(expenses.map((e) => settled.get(e.id)!.status)).toEqual(['PAID', 'PAID']);
    const accrued = await prisma.journalLine.aggregate({
      where: { account: { systemKey: ACCOUNT_KEYS.ACCRUED_EXPENSES }, journalEntry: { companyId, status: 'POSTED' } },
      _sum: { debitLocal: true, creditLocal: true },
    });
    expect(Number(accrued._sum.creditLocal) - Number(accrued._sum.debitLocal)).toBe(-20000);
  }, 300_000);

  it('refuses a shipment line with no shipment, and an account in another currency', async () => {
    await expect(
      postExpenseVoucher({ companyId, date: utcDate('2026-12-11'), cashBankAccountId: bankId, method: 'CASH', kind: 'SHIPMENT', lines: [{ expenseCategoryId: transportId, amount: '10' }] }, ctx.admin.id),
    ).rejects.toThrow(/shipment on every line/);
    const usd = await getCashAccount(companyId, 'USD');
    await expect(
      postExpenseVoucher({ companyId, date: utcDate('2026-12-11'), cashBankAccountId: usd.id, method: 'BANK_TRANSFER', kind: 'SHIPMENT', lines: [{ shipmentId: ship.a, expenseCategoryId: transportId, amount: '10' }] }, ctx.admin.id),
    ).rejects.toThrow(/Choose a MAD account/);
  }, 300_000);

  it('can be corrected after posting: the date and reference change, the bank still moves once', async () => {
    const before = await bank();
    const payment = await prisma.payment.findUniqueOrThrow({ where: { id: result.paymentId! }, include: { allocations: true } });
    await updatePayment(
      payment.id,
      {
        companyId, paymentDate: utcDate('2026-12-11'), vendorId: null, currency: 'MAD', amount: payment.amount.toString(),
        rateToUsd: payment.rateToUsd.toString(), rateLocalPerUsd: payment.rateLocalPerUsd.toString(), paymentMethod: 'BANK_TRANSFER',
        cashBankAccountId: bankId, reference: 'CHQ 4412',
        allocations: payment.allocations.map((a) => ({ expenseId: a.expenseId, amount: a.amount.toString() })),
      },
      ctx.admin.id,
    );
    expect(await bank()).toBe(before);
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe('POSTED');
  }, 300_000);

  it('pays by cheque: one cheque for the total, nothing in the bank until it clears', async () => {
    const before = await bank();
    const res = await postExpenseVoucher(
      {
        companyId, date: utcDate('2026-12-12'), cashBankAccountId: bankId, method: 'CHEQUE', kind: 'SHIPMENT',
        cheque: { chequeNumber: '000777', chequeDate: utcDate('2026-12-12'), bankName: 'Test bank', beneficiary: 'Transport Atlas' },
        lines: [
          { shipmentId: ship.a, expenseCategoryId: transportId, amount: '600' },
          { shipmentId: ship.b, expenseCategoryId: transportId, amount: '400' },
        ],
      },
      ctx.admin.id,
    );
    const cheque = await prisma.cheque.findFirstOrThrow({ where: { paymentId: res.paymentId! } });
    expect(Number(cheque.amount)).toBe(1000);
    expect(await bank()).toBe(before);
  }, 300_000);
});

/**
 * The warehouse IPSEN is a ledger, not a supplier (client, 28 Dec): its bills
 * are a cost on the shipments and a liability on its own account, and what is
 * paid on that account settles its oldest bill first.
 */
describe('a bill on a ledger', () => {
  let ledgerId: string;
  const onLedger = async () => {
    const t = await prisma.journalLine.aggregate({
      where: { accountId: ledgerId, journalEntry: { companyId, status: 'POSTED' } },
      _sum: { debitLocal: true, creditLocal: true, debitUsd: true, creditUsd: true },
    });
    return { local: Number(t._sum.creditLocal ?? 0) - Number(t._sum.debitLocal ?? 0), usd: Number(t._sum.creditUsd ?? 0) - Number(t._sum.debitUsd ?? 0) };
  };
  const statuses = async (ids: string[]) => {
    const settled = await getExpenseSettlements(companyId, await prisma.expense.findMany({ where: { id: { in: ids } } }));
    return ids.map((id) => [settled.get(id)!.status, Number(settled.get(id)!.outstanding), settled.get(id)!.billLedger]);
  };
  const pay = (amount: string) =>
    transaction((tx) =>
      postJournalEntry(tx, {
        companyId, entryDate: utcDate('2026-12-20'), description: 'Money paid', sourceType: 'MANUAL', sourceId: `pay-${Date.now()}`,
        createdById: ctx.admin.id, localCurrency: 'MAD', rateLocalPerUsd: '10',
        lines: [
          { accountId: ledgerId, direction: 'DEBIT', currency: 'MAD', amount, rateToUsd: '10' },
          { cashBankAccountId: bankId, direction: 'CREDIT', currency: 'MAD', amount, rateToUsd: '10' },
        ],
      }),
    );
  let bill: Awaited<ReturnType<typeof postExpenseVoucher>>;

  beforeAll(async () => {
    ledgerId = (await quickCreateJournalAccount({ companyId, userId: ctx.admin.id, name: 'IPSEN Warehouse', kind: 'OTHER_LIABILITY', currency: 'MAD' })).id;
  }, 300_000);

  it('not paid yet: the cost is on the two shipments, the bank does not move, the ledger owes it', async () => {
    expect((await getBillLedgers(companyId, 'MAD')).map((l) => l.label)).toContain('IPSEN Warehouse');
    const before = await bank();
    const [a0, b0] = [await cost('ICUL/EV/A'), await cost('ICUL/EV/B')];
    bill = await postExpenseVoucher(
      {
        companyId, date: utcDate('2026-12-15'), ledgerAccountId: ledgerId, cashBankAccountId: null, method: 'BANK_TRANSFER', kind: 'SHIPMENT',
        lines: [
          { shipmentId: ship.a, expenseCategoryId: transportId, amount: '700' },
          { shipmentId: ship.b, expenseCategoryId: transportId, amount: '300' },
        ],
      },
      ctx.admin.id,
    );
    expect(bill.paymentId).toBeNull();
    expect(await bank()).toBe(before);
    expect([(await cost('ICUL/EV/A')) - a0, (await cost('ICUL/EV/B')) - b0]).toEqual([700, 300]);
    expect((await onLedger()).local).toBe(1000);
    expect(await statuses(bill.expenseIds)).toEqual([['UNPAID', 700, 'IPSEN Warehouse'], ['UNPAID', 300, 'IPSEN Warehouse']]);
  }, 300_000);

  it('paid later from the bank: the oldest bill first, until the ledger owes nothing', async () => {
    await pay('800');
    expect((await onLedger()).local).toBe(200);
    expect(await statuses(bill.expenseIds)).toEqual([['PAID', 0, 'IPSEN Warehouse'], ['PARTIAL', 200, 'IPSEN Warehouse']]);
    await pay('200');
    expect((await onLedger()).local).toBe(0);
    expect((await statuses(bill.expenseIds)).map((s) => s[0])).toEqual(['PAID', 'PAID']);
  }, 300_000);

  it('paid now: the bank moves once for the total, and the ledger shows the bill and the payment', async () => {
    // An older bill still open does not take the money: a payment entered with its bills pays those.
    const older = await postExpenseVoucher(
      { companyId, date: utcDate('2026-12-20'), ledgerAccountId: ledgerId, method: 'CASH', kind: 'SHIPMENT', lines: [{ shipmentId: ship.a, expenseCategoryId: transportId, amount: '150' }] },
      ctx.admin.id,
    );
    const before = await bank();
    const was = await onLedger();
    const res = await postExpenseVoucher(
      {
        companyId, date: utcDate('2026-12-21'), ledgerAccountId: ledgerId, cashBankAccountId: bankId, method: 'BANK_TRANSFER', kind: 'SHIPMENT', reference: 'IPSEN DEC',
        lines: [
          { shipmentId: ship.a, expenseCategoryId: transportId, amount: '5000' },
          { shipmentId: ship.b, expenseCategoryId: transportId, amount: '4350' },
        ],
      },
      ctx.admin.id,
    );
    expect(await bank()).toBe(before - 9350);
    const lines = await prisma.journalLine.findMany({
      where: { accountId: ledgerId, journalEntry: { companyId, status: 'POSTED', entryDate: utcDate('2026-12-21') } },
      select: { debitLocal: true, creditLocal: true, description: true },
    });
    expect(lines.map((l) => l.description).sort()).toEqual(['ICUL/EV/A · IPSEN DEC', 'ICUL/EV/B · IPSEN DEC', expect.stringMatching(/^Paid from .* · IPSEN DEC$/)]);
    expect(lines.map((l) => Number(l.debitLocal)).filter(Boolean)).toEqual([9350]);
    expect(lines.map((l) => Number(l.creditLocal)).filter(Boolean).sort()).toEqual([4350, 5000]);
    const now = await onLedger();
    expect(now.local).toBe(was.local);
    expect(now.usd).toBeCloseTo(was.usd, 2);
    expect((await statuses(res.expenseIds)).map((s) => s[0])).toEqual(['PAID', 'PAID']);
    expect(await statuses(older.expenseIds)).toEqual([['UNPAID', 150, 'IPSEN Warehouse']]);
  }, 300_000);

  it('a general bill is an expense of the Profit & Loss, owed on the ledger', async () => {
    const general = await prisma.expenseCategory.findFirstOrThrow({ where: { companyId, kind: 'GENERAL', glAccountId: { not: null }, status: 'ACTIVE' } });
    const was = (await onLedger()).local;
    const res = await postExpenseVoucher(
      { companyId, date: utcDate('2026-12-31'), ledgerAccountId: ledgerId, method: 'CASH', kind: 'GENERAL', lines: [{ expenseCategoryId: general.id, amount: '450' }] },
      ctx.admin.id,
    );
    expect((await onLedger()).local).toBe(was + 450);
    const debit = await prisma.journalLine.findFirstOrThrow({
      where: { journalEntry: { companyId, sourceType: 'EXPENSE', sourceId: res.expenseIds[0] }, debitLocal: { gt: 0 } }, include: { account: true },
    });
    expect([debit.account.type, Number(debit.debitLocal)]).toEqual(['EXPENSE', 450]);
  }, 300_000);

  it('refuses a loan account, a cheque, and a bill with neither a ledger nor an account', async () => {
    const loan = await quickCreateJournalAccount({ companyId, userId: ctx.admin.id, name: 'Loan from a friend', kind: 'OTHER_LIABILITY', currency: 'MAD' });
    const base = { companyId, date: utcDate('2026-12-22'), kind: 'SHIPMENT' as const, lines: [{ shipmentId: ship.a, expenseCategoryId: transportId, amount: '10' }] };
    await expect(postExpenseVoucher({ ...base, method: 'CASH', ledgerAccountId: loan.id }, ctx.admin.id)).rejects.toThrow(/not a ledger bills are kept on/);
    await expect(postExpenseVoucher({ ...base, method: 'CHEQUE', ledgerAccountId: ledgerId, cashBankAccountId: bankId }, ctx.admin.id)).rejects.toThrow(/cheque number in Reference/);
    await expect(postExpenseVoucher({ ...base, method: 'CASH' }, ctx.admin.id)).rejects.toThrow(/Choose the account it was paid from/);
  }, 300_000);
});
