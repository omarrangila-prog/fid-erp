import { beforeAll, describe, expect, it } from 'vitest';
import { prisma, resetDatabase, getContext, createMasters, getCashAccount, utcDate } from '../helpers';
import { transaction } from '@/lib/db';
import { createPurchaseContract, postPurchaseContract } from '@/lib/services/purchase';
import { createExpense, postExpense } from '@/lib/services/expense';
import { createPayment } from '@/lib/services/payment';
import { getCashBankBalance, postJournalEntry } from '@/lib/services/accounting';
import { getCompanyContext } from '@/lib/services/company';
import { getExpenseSettlements } from '@/lib/services/expense-settlement';
import { getBalanceSheet, getProfitAndLoss } from '@/lib/services/reports';
import { getOrderCostSheets } from '@/lib/services/order-cost';
import { settleUnpaidExpense } from '@/lib/services/unpaid-expenses';
import { getBillLedgerRent, getOwedOnRentLedgers, getRentLedger, getRentLedgers, matchVoucherToBill, recordRentBill } from '@/lib/services/rent-bills';
import { quickCreateExpenseCategory } from '@/lib/services/expense-category';
import { quickCreateJournalAccount, updateLedgerAccount } from '@/lib/services/chart-of-accounts';
import { ACCOUNT_KEYS } from '@/lib/constants';

/**
 * Monthly rent from a supplier (client, 23 Dec), with SAMPLE figures — the
 * supplier's own invoices were not available, so none of these amounts are
 * the client's:
 *
 *   bills     Aug 8,000 · Sep 9,000 · Oct 8,500 · Nov 8,500       (SAMPLE)
 *   paid      Aug and Sep, already, by journal vouchers
 *             Dr Accrued Expenses / Cr Bank — as the client did on 20 Oct
 *   old way   Sep rent also booked on a shipment, unpaid, 1,000  (SAMPLE)
 *
 * Matched, the two vouchers pay the Aug and Sep bills; nothing moves in the
 * bank again. Rent is charged once a month; the supplier is owed Oct + Nov;
 * the shipment's rent shows as unpaid and as a possible duplicate. Paying
 * the October bill then lowers what is owed and leaves the expense alone.
 */

const SAMPLE = { aug: '8000', sep: '9000', oct: '8500', nov: '8500', shipmentRent: '1000' };

let ctx: Awaited<ReturnType<typeof getContext>>;
let companyId: string;
let bankId: string;
let vendorId: string;
let shipmentId: string;
const bills: Record<string, string> = {};
const vouchers: Record<string, string> = {};
let shipmentRentId: string;

const bank = () => transaction((tx) => getCashBankBalance(tx, companyId, bankId)).then(Number);
const rentInMonth = async (from: string, to: string) => {
  const pnl = await getProfitAndLoss({ companyId, from: utcDate(from), to: utcDate(to) });
  return Number(pnl.operatingExpenses.find((l) => l.name === 'Rent Expense')?.amountLocal ?? 0);
};
const owedToSupplier = async () => {
  const lines = await prisma.journalLine.findMany({
    where: { vendorId, account: { systemKey: ACCOUNT_KEYS.ACCOUNTS_PAYABLE }, journalEntry: { companyId, status: 'POSTED' } },
    select: { debitLocal: true, creditLocal: true },
  });
  return lines.reduce((t, l) => t + Number(l.creditLocal) - Number(l.debitLocal), 0);
};
const shipmentRentStatus = async () => {
  const e = await prisma.expense.findUniqueOrThrow({ where: { id: shipmentRentId } });
  return (await getExpenseSettlements(companyId, [e])).get(e.id)!.status;
};

async function voucher(key: string, date: string, amount: string, memo: string) {
  const company = await transaction((tx) => getCompanyContext(tx, companyId));
  const entry = await transaction((tx) =>
    postJournalEntry(tx, {
      companyId, entryDate: utcDate(date), description: memo, sourceType: 'MANUAL', sourceId: `jv-rent-${key}-${Date.now()}`,
      createdById: ctx.admin.id, localCurrency: company.localCurrency, rateLocalPerUsd: '10',
      lines: [
        { accountKey: ACCOUNT_KEYS.ACCRUED_EXPENSES, direction: 'DEBIT', currency: 'MAD', amount, rateToUsd: '10' },
        { cashBankAccountId: bankId, direction: 'CREDIT', currency: 'MAD', amount, rateToUsd: '10' },
      ],
    }),
  );
  vouchers[key] = entry.id;
}

beforeAll(async () => {
  await resetDatabase();
  ctx = await getContext();
  companyId = ctx.morocco.id;
  const masters = await createMasters(companyId, { currency: 'MAD' });
  await prisma.exchangeRate.create({ data: { companyId, quoteCurrency: 'MAD', rate: '10', effectiveDate: utcDate('2026-01-01') } });
  bankId = (await getCashAccount(companyId, 'MAD')).id;
  vendorId = (
    await prisma.vendor.create({ data: { companyId, vendorCode: 'SUP-IPSEN', vendorName: 'IPSEN (SAMPLE)', country: 'Morocco', primaryCurrency: 'MAD', paymentTermDays: 30 } })
  ).id;

  const contract = await createPurchaseContract(
    {
      companyId, contractDate: utcDate('2026-08-01'), vendorId: masters.vendor.id, currency: 'USD', rateToUsd: '1', rateLocalPerUsd: '10',
      freightAmount: '0', contractReference: 'ICUL/RENT/1',
      lines: [{ itemId: masters.item.id, quantity: '6000', unit: 'KG', unitPrice: '2.00', bagWeightKg: '60', lotNumber: 'RENT-LOT' }],
    },
    ctx.admin.id,
  );
  await postPurchaseContract({ id: contract.id, companyId, userId: ctx.admin.id });
  shipmentId = (await prisma.batch.findFirstOrThrow({ where: { purchaseContractId: contract.id } })).shipmentId!;

  // Money in the bank to pay from.
  const equity = await prisma.account.findFirstOrThrow({ where: { companyId, type: 'EQUITY' } });
  const company = await transaction((tx) => getCompanyContext(tx, companyId));
  await transaction((tx) =>
    postJournalEntry(tx, {
      companyId, entryDate: utcDate('2026-08-01'), description: 'Capital', sourceType: 'MANUAL', sourceId: `cap-${Date.now()}`,
      createdById: ctx.admin.id, localCurrency: company.localCurrency, rateLocalPerUsd: '10',
      lines: [
        { cashBankAccountId: bankId, direction: 'DEBIT', currency: 'MAD', amount: '100000', rateToUsd: '10' },
        { accountId: equity.id, direction: 'CREDIT', currency: 'MAD', amount: '100000', rateToUsd: '10' },
      ],
    }),
  );

  // The old way: September rent booked on a shipment, nobody named, unpaid.
  const category = await prisma.expenseCategory.findFirstOrThrow({ where: { companyId, kind: 'SHIPMENT', status: 'ACTIVE' }, orderBy: { code: 'asc' } });
  const old = await createExpense(
    {
      companyId, expenseDate: utcDate('2026-09-30'), expenseCategoryId: category.id, kind: 'SHIPMENT', shipmentId, currency: 'MAD',
      amount: SAMPLE.shipmentRent, rateToUsd: '10', rateLocalPerUsd: '10', capitaliseToLandedCost: true, paymentMethod: 'BANK_TRANSFER',
      description: 'Rent for September, 1 container (SAMPLE)',
    } as never,
    ctx.admin.id,
  );
  await postExpense({ id: old.id, companyId, userId: ctx.admin.id });
  shipmentRentId = old.id;

  await voucher('aug', '2026-10-20', SAMPLE.aug, 'IPSEN bill for August (SAMPLE)');
  await voucher('sep', '2026-10-20', SAMPLE.sep, 'IPSEN rent until 30 Sep (SAMPLE)');
}, 300_000);

describe('1 — a rent bill: expense in its month, owed to the supplier, no cash', () => {
  it('posts four monthly bills with no shipment, each in the month it is for', async () => {
    const before = await bank();
    for (const [key, month, billDate] of [
      ['aug', '2026-08', '2026-09-02'],
      ['sep', '2026-09', '2026-10-01'],
      ['oct', '2026-10', '2026-11-03'],
      ['nov', '2026-11', '2026-12-01'],
    ] as const) {
      const bill = await recordRentBill(
        { companyId, vendorId, rentMonth: month, billDate: utcDate(billDate), reference: `IPS-${month} (SAMPLE)`, amount: SAMPLE[key] },
        ctx.admin.id,
      );
      bills[key] = bill.id;
      expect(bill.shipmentId).toBeNull();
      expect(bill.containerId).toBeNull();
    }
    const aug = await prisma.expense.findUniqueOrThrow({ where: { id: bills.aug } });
    expect(aug.expenseDate.toISOString().slice(0, 10)).toBe('2026-08-31');
    expect(aug.billDate!.toISOString().slice(0, 10)).toBe('2026-09-02');

    expect(await rentInMonth('2026-08-01', '2026-08-31')).toBe(8000);
    expect(await rentInMonth('2026-09-01', '2026-09-30')).toBe(9000);
    expect(await rentInMonth('2026-10-01', '2026-10-31')).toBe(8500);
    expect(await rentInMonth('2026-11-01', '2026-11-30')).toBe(8500);
    expect(await owedToSupplier()).toBe(34000);
    expect(await bank()).toBe(before);
  }, 300_000);

  it('refuses the same month and reference twice', async () => {
    await expect(
      recordRentBill({ companyId, vendorId, rentMonth: '2026-08', billDate: utcDate('2026-09-02'), reference: 'ips-2026-08 (sample)', amount: '8000' }, ctx.admin.id),
    ).rejects.toThrow(/already has a rent bill/);
  }, 300_000);
});

describe('2 — existing bank payments matched to the Aug and Sep bills', () => {
  it('before matching, the vouchers are read as paying the old accrued shipment rent', async () => {
    expect(await shipmentRentStatus()).toBe('PAID');
  }, 300_000);

  it('matches each voucher to its bill without touching the bank', async () => {
    const before = await bank();
    const costBefore = Number((await getOrderCostSheets(companyId)).find((s) => s.contractReference === 'ICUL/RENT/1')!.expenseLocal);
    await matchVoucherToBill({ companyId, expenseId: bills.aug, journalEntryId: vouchers.aug }, ctx.admin.id);
    await matchVoucherToBill({ companyId, expenseId: bills.sep, journalEntryId: vouchers.sep }, ctx.admin.id);
    expect(await bank()).toBe(before);
    expect(await owedToSupplier()).toBe(17000);
    // The shipment's cost is untouched by any of this.
    expect(Number((await getOrderCostSheets(companyId)).find((s) => s.contractReference === 'ICUL/RENT/1')!.expenseLocal)).toBe(costBefore);
  }, 300_000);

  it('does not let one voucher pay twice', async () => {
    await expect(matchVoucherToBill({ companyId, expenseId: bills.oct, journalEntryId: vouchers.aug }, ctx.admin.id)).rejects.toThrow(/nothing left to match/);
  }, 300_000);

  it('still refuses Accrued Expenses as an ordinary ledger-to-ledger payment', async () => {
    const accrued = await prisma.account.findFirstOrThrow({ where: { companyId, systemKey: ACCOUNT_KEYS.ACCRUED_EXPENSES } });
    await expect(
      createPayment(
        {
          companyId, paymentDate: utcDate('2026-12-01'), vendorId, currency: 'MAD', amount: '100', rateToUsd: '10', rateLocalPerUsd: '10',
          paymentMethod: 'LEDGER_TRANSFER', ledgerAccountId: accrued.id, allocations: [{ expenseId: bills.oct, amount: '100' }],
        },
        ctx.admin.id,
      ),
    ).rejects.toThrow(/moved only by its own postings/);
  }, 300_000);

  it('shows the shipment rent as unpaid now, and as a possible duplicate', async () => {
    expect(await shipmentRentStatus()).toBe('UNPAID');
    const ledger = await getRentLedger(companyId, vendorId);
    const entry = ledger.shipmentRent.find((e) => e.expenseId === shipmentRentId)!;
    expect(entry.sameMonthBill).toBe(true);
    expect(entry.paidAtBooking).toBeNull();
    expect(ledger.vouchers.every((v) => Number(v.availableLocal) === 0)).toBe(true);
  }, 300_000);
});

describe('3 — the supplier rent ledger', () => {
  it('lists four bills with billed, paid, outstanding, status and a running balance', async () => {
    const ledger = await getRentLedger(companyId, vendorId);
    expect(ledger.rows.map((r) => [r.rentMonth.toISOString().slice(0, 7), Number(r.billed), Number(r.paid), Number(r.outstanding), r.status, Number(r.running)])).toEqual([
      ['2026-08', 8000, 8000, 0, 'PAID', 0],
      ['2026-09', 9000, 9000, 0, 'PAID', 0],
      ['2026-10', 8500, 0, 8500, 'UNPAID', 8500],
      ['2026-11', 8500, 0, 8500, 'UNPAID', 17000],
    ]);
    expect(Number(ledger.totals.billed)).toBe(34000);
    expect(Number(ledger.totals.paid)).toBe(17000);
    expect(Number(ledger.totals.outstanding)).toBe(17000);
    expect(ledger.rows[0].payments[0].how).toMatch(/^Matched to /);
  }, 300_000);
});

describe('4 — paying the October bill', () => {
  it('lowers the payable and the bank, and leaves the rent expense alone', async () => {
    const bankBefore = await bank();
    const rentBefore = await rentInMonth('2026-08-01', '2026-11-30');
    await settleUnpaidExpense(
      { companyId, expenseId: bills.oct, settlementDate: utcDate('2026-12-05'), method: 'BANK', amount: SAMPLE.oct, rateToUsd: '10', rateLocalPerUsd: '10', cashBankAccountId: bankId },
      ctx.admin.id,
    );
    expect(await bank()).toBe(bankBefore - 8500);
    expect(await owedToSupplier()).toBe(8500);
    expect(await rentInMonth('2026-08-01', '2026-11-30')).toBe(rentBefore);
    expect(await rentInMonth('2026-12-01', '2026-12-31')).toBe(0);
    const ledger = await getRentLedger(companyId, vendorId);
    expect(Number(ledger.totals.outstanding)).toBe(8500);
    expect(ledger.rows.find((r) => r.expenseId === bills.oct)!.status).toBe('PAID');
  }, 300_000);
});

describe('5 — editing an account', () => {
  it('renames it and puts it under a heading of its own type, changing no figure', async () => {
    const rent = await prisma.account.findFirstOrThrow({ where: { companyId, systemKey: ACCOUNT_KEYS.RENT_EXPENSE } });
    const heading = await prisma.account.create({ data: { companyId, code: '6950', name: 'Premises', type: 'EXPENSE', reportGroup: 'OPERATING' } });
    const before = await rentInMonth('2026-08-01', '2026-11-30');
    await updateLedgerAccount({ id: rent.id, companyId, name: 'IPSEN Rent', parentId: heading.id });
    const after = await prisma.account.findUniqueOrThrow({ where: { id: rent.id } });
    expect(after.name).toBe('IPSEN Rent');
    expect(after.parentId).toBe(heading.id);
    expect(after.type).toBe('EXPENSE');
    const pnl = await getProfitAndLoss({ companyId, from: utcDate('2026-08-01'), to: utcDate('2026-11-30') });
    expect(Number(pnl.operatingExpenses.find((l) => l.name === 'IPSEN Rent')!.amountLocal)).toBe(before);

    const liability = await prisma.account.findFirstOrThrow({ where: { companyId, type: 'LIABILITY', systemKey: null } });
    await expect(updateLedgerAccount({ id: rent.id, companyId, name: 'IPSEN Rent', parentId: liability.id })).rejects.toThrow(/heading of its own type/);
    await expect(updateLedgerAccount({ id: heading.id, companyId, name: 'Premises', parentId: rent.id })).rejects.toThrow(/already sits under/);
  }, 300_000);

  it('changes the type only of an account with nothing posted', async () => {
    const accrued = await prisma.account.findFirstOrThrow({ where: { companyId, systemKey: ACCOUNT_KEYS.ACCRUED_EXPENSES } });
    await expect(updateLedgerAccount({ id: accrued.id, companyId, name: accrued.name, type: 'EXPENSE' })).rejects.toThrow(/system account/);

    const used = await prisma.account.create({ data: { companyId, code: '2390', name: 'Old rent accrual', type: 'LIABILITY', reportGroup: 'CURRENT_LIABILITY' } });
    const company = await transaction((tx) => getCompanyContext(tx, companyId));
    await transaction((tx) =>
      postJournalEntry(tx, {
        companyId, entryDate: utcDate('2026-12-01'), description: 'Test line', sourceType: 'MANUAL', sourceId: `used-${Date.now()}`,
        createdById: ctx.admin.id, localCurrency: company.localCurrency, rateLocalPerUsd: '10',
        lines: [
          { cashBankAccountId: bankId, direction: 'DEBIT', currency: 'MAD', amount: '10', rateToUsd: '10' },
          { accountId: used.id, direction: 'CREDIT', currency: 'MAD', amount: '10', rateToUsd: '10' },
        ],
      }),
    );
    await expect(updateLedgerAccount({ id: used.id, companyId, name: used.name, type: 'EXPENSE' })).rejects.toThrow(/cannot be changed/);

    const empty = await prisma.account.create({ data: { companyId, code: '2391', name: 'Typed wrong', type: 'LIABILITY', reportGroup: 'CURRENT_LIABILITY' } });
    const fixed = await updateLedgerAccount({ id: empty.id, companyId, name: 'Typed wrong', type: 'EXPENSE' });
    expect(fixed.type).toBe('EXPENSE');
    expect(fixed.reportGroup).toBe('OPERATING');
  }, 300_000);
});

/**
 * The warehouse on its own ledger (client, 30 Dec): "they bill November's
 * 100,000 and I pay it in December or January — the rent is November's
 * expense, and until I pay, the balance sheet shows I owe IPSEN".
 */
describe('rent owed on the ledger of whoever bills it', () => {
  let ledgerId: string;
  const inMonth = async (from: string, to: string) =>
    Number((await getProfitAndLoss({ companyId, from: utcDate(from), to: utcDate(to) })).operatingExpenses.find((l) => /^IPSEN Warehouse Rent/.test(l.name))?.amountLocal ?? 0);
  const onSheet = async (asOf: string) => {
    const sheet = await getBalanceSheet({ companyId, asOf: utcDate(asOf) });
    expect(sheet.balancesLocal).toBe(true);
    const line = sheet.liabilities.lines.find((l) => l.accountId === ledgerId);
    return line ? [line.displayName, Number(line.amountLocal), line.group] : null;
  };
  const jv = (date: string, amount: string, other: { accountId: string; direction: 'DEBIT' | 'CREDIT' } | null = null) =>
    transaction((tx) =>
      postJournalEntry(tx, {
        companyId, entryDate: utcDate(date), description: other ? 'IPSEN guard, billed by journal' : 'Money paid', sourceType: 'MANUAL', sourceId: `jv-ipsen-${date}-${amount}`,
        createdById: ctx.admin.id, localCurrency: 'MAD', rateLocalPerUsd: '10',
        lines: [
          { accountId: ledgerId, direction: other ? 'CREDIT' : 'DEBIT', currency: 'MAD', amount, rateToUsd: '10' },
          other ? { ...other, currency: 'MAD', amount, rateToUsd: '10' } : { cashBankAccountId: bankId, direction: 'CREDIT', currency: 'MAD', amount, rateToUsd: '10' },
        ],
      }),
    );
  const bill = (rentMonth: string, amount: string, reference: string | null = null) =>
    recordRentBill({ companyId, ledgerAccountId: ledgerId, rentMonth, billDate: utcDate(`${rentMonth}-15`), amount, reference }, ctx.admin.id);

  beforeAll(async () => {
    ledgerId = (await quickCreateJournalAccount({ companyId, userId: ctx.admin.id, name: 'IPSEN Warehouse', kind: 'OTHER_LIABILITY', currency: 'MAD' })).id;
    await quickCreateExpenseCategory({ companyId, userId: ctx.admin.id, name: 'IPSEN Warehouse Rent', kind: 'GENERAL' });
  }, 300_000);

  it('November billed and not paid: the expense is November’s and the balance sheet owes IPSEN', async () => {
    expect((await getRentLedgers(companyId, 'MAD')).map((l) => l.label)).toContain('IPSEN Warehouse');
    const before = await bank();
    await bill('2026-11', '100000');
    expect(await bank()).toBe(before);
    expect(await inMonth('2026-11-01', '2026-11-30')).toBe(100000);
    expect(await onSheet('2026-11-30')).toEqual(['IPSEN Warehouse', 100000, 'Unpaid freight, warehouse, and other bills']);
    expect((await getOwedOnRentLedgers(companyId, 'MAD'))[ledgerId]).toBe('100000.00');
  }, 300_000);

  it('paid in December and January: what is owed falls, no expense is added', async () => {
    await jv('2026-12-15', '60000');
    expect(await onSheet('2026-12-31')).toEqual(['IPSEN Warehouse', 40000, 'Unpaid freight, warehouse, and other bills']);
    let rent = await getBillLedgerRent(companyId, ledgerId);
    expect(rent.bills.map((b) => [Number(b.billed), Number(b.paid), Number(b.outstanding), b.status])).toEqual([[100000, 60000, 40000, 'PARTIAL']]);
    await jv('2027-01-10', '40000');
    expect(await onSheet('2027-01-31')).toBeNull();
    expect(await inMonth('2026-12-01', '2027-01-31')).toBe(0);
    expect(await inMonth('2026-11-01', '2027-01-31')).toBe(100000);
    rent = await getBillLedgerRent(companyId, ledgerId);
    expect(rent.bills[0].status).toBe('PAID');
    expect(rent.payments.map((p) => [Number(p.amount), p.from.length > 0])).toEqual([[60000, true], [40000, true]]);
  }, 300_000);

  it('paid before its bill was entered: it says so, and the bill then settles it', async () => {
    await jv('2027-02-20', '23870.86');
    expect(await onSheet('2027-02-28')).toEqual(['IPSEN Warehouse (paid ahead, bill not entered)', -23870.86, 'Unpaid freight, warehouse, and other bills']);
    expect(Number((await getBillLedgerRent(companyId, ledgerId)).totals.ahead)).toBe(23870.86);
    await bill('2026-09', '23870.86');
    expect(await inMonth('2026-09-01', '2026-09-30')).toBe(23870.86);
    expect(await onSheet('2027-02-28')).toBeNull();
    const { totals, bills: all } = await getBillLedgerRent(companyId, ledgerId);
    expect([Number(totals.ahead), Number(totals.outstanding), all.every((b) => b.status === 'PAID')]).toEqual([0, 0, true]);
  }, 300_000);

  it('refuses the same month twice unless the second bill has its own reference, and any account that is not a bill ledger', async () => {
    await expect(bill('2026-11', '5')).rejects.toThrow(/already has a rent bill for this month/);
    await bill('2026-11', '5', 'IPS-11-B');
    const loan = await quickCreateJournalAccount({ companyId, userId: ctx.admin.id, name: 'Loan from a friend', kind: 'OTHER_LIABILITY', currency: 'MAD' });
    await expect(recordRentBill({ companyId, ledgerAccountId: loan.id, rentMonth: '2026-11', billDate: utcDate('2026-11-15'), amount: '5' }, ctx.admin.id)).rejects.toThrow(/not a ledger bills are kept on/);
  }, 300_000);

  it('a bill entered as a journal entry is owed on the ledger like any other', async () => {
    const cost = await prisma.account.findFirstOrThrow({ where: { companyId, type: 'EXPENSE', name: { startsWith: 'IPSEN Warehouse Rent' } } });
    await jv('2027-03-31', '700', { accountId: cost.id, direction: 'DEBIT' });
    expect(await inMonth('2027-03-01', '2027-03-31')).toBe(700);
    expect((await getBillLedgerRent(companyId, ledgerId)).bills.at(-1)).toMatchObject({ what: 'IPSEN guard, billed by journal', status: 'UNPAID' });
    expect(await onSheet('2027-03-31')).toEqual(['IPSEN Warehouse', 705, 'Unpaid freight, warehouse, and other bills']);
  }, 300_000);
});
