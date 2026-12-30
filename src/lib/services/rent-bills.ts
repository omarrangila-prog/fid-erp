import { Prisma } from '@prisma/client';
import type { Tx } from '@/lib/db';
import { prisma, transaction } from '@/lib/db';
import { dec, toMoney, type Decimal } from '@/lib/money';
import { ACCOUNT_KEYS } from '@/lib/constants';
import { BusinessRuleError, NotFoundError } from '@/lib/errors';
import { getCompanyContext } from '@/lib/services/company';
import { ensureChartOfAccounts } from '@/lib/services/chart-of-accounts';
import { createExpenseIn, postExpenseIn } from '@/lib/services/expense';
import { createPayment, postPaymentIn } from '@/lib/services/payment';
import { getExpenseSettlements, readBillLedgers, type ExpensePaymentStatus } from '@/lib/services/expense-settlement';
import { assertLedgerSettlementAccount, getBillLedgers } from '@/lib/services/ledger-settlement';
import { isBillLedger } from '@/lib/ledger-sections';
import { companyToday } from '@/lib/format';
import { getFormRateDefaults } from '@/lib/services/exchange-rate';
import { LIVE_ENTRY_SQL } from '@/lib/services/journal-visibility';
import { writeAudit } from '@/lib/services/audit';

/**
 * Monthly rent billed by a supplier (client, 23 Dec — the warehouse IPSEN).
 *
 * One bill a month, owed on the supplier's own account: the rent is an
 * operating expense of the month it is for (Rent Expense), the bill is a
 * payable on the supplier's ledger, and no shipment or container is named.
 * It is an ordinary general expense owed to a supplier, so everything the
 * books already do for those — the supplier ledger, Unpaid Expenses,
 * settling by cash, bank or cheque, reversal — applies unchanged.
 *
 *   booked     Dr Rent Expense (net)  [Dr recoverable tax]  Cr Accounts Payable — supplier
 *   paid       Dr Accounts Payable — supplier   Cr Cash / Bank          (expense untouched)
 *   matched    Dr Accounts Payable — supplier   Cr Accrued Expenses     (no cash, no bank)
 *
 * "Matched" is for money already paid out of the bank by a journal voucher
 * against Accrued Expenses before the bill was on the supplier's account. The
 * voucher stays exactly as it is — it is the one bank movement — and the
 * match only says which bill it paid.
 *
 * Or billed by the holder of a ledger (client, 28 Dec: the warehouse IPSEN is
 * a ledger with its expense and its liability, not a supplier). The bill is
 * then owed on that ledger, in its own name on the balance sheet:
 *
 *   booked     Dr the ledger's own rent expense (else Rent Expense)   Cr IPSEN
 *   paid       Dr IPSEN   Cr Cash / Bank, by a journal entry "Money paid"
 *
 * What is paid goes to the oldest bill first; paid before any bill is
 * entered, it waits on the ledger and settles the bill when it comes.
 */

export const RENT_CATEGORY_CODE = 'SUPPLIER_RENT';

/** The Rent Expense account and the Rent category over it, created on first use. */
export async function ensureRentCategory(tx: Tx, companyId: string) {
  const account = async () => tx.account.findFirst({ where: { companyId, systemKey: ACCOUNT_KEYS.RENT_EXPENSE }, select: { id: true } });
  let rent = await account();
  if (!rent) {
    await ensureChartOfAccounts(tx, companyId);
    rent = await account();
  }
  if (!rent) throw new BusinessRuleError('The Rent Expense account could not be opened: account code 6917 is already used by another account.');
  const existing = await tx.expenseCategory.findFirst({ where: { companyId, code: RENT_CATEGORY_CODE } });
  if (existing) return existing;
  return tx.expenseCategory.create({
    data: { companyId, code: RENT_CATEGORY_CODE, name: 'Rent', glAccountId: rent.id, kind: 'GENERAL', capitaliseByDefault: false },
  });
}

/** The ledgers rent is owed on: opened in the name of whoever bills it, not the chart's own "Other Payables". */
export async function getRentLedgers(companyId: string, currency: string): Promise<Array<{ value: string; label: string }>> {
  const [ledgers, opened] = await Promise.all([
    getBillLedgers(companyId, currency),
    prisma.account.findMany({ where: { companyId, type: 'LIABILITY', isSystem: false }, select: { id: true } }),
  ]);
  return ledgers.filter((l) => opened.some((a) => a.id === l.value));
}

/** What is owed on each of them, in the company's currency; below zero when it was paid ahead of its bills. */
export async function getOwedOnRentLedgers(companyId: string, currency: string): Promise<Record<string, string>> {
  const ledgers = await getRentLedgers(companyId, currency);
  if (ledgers.length === 0) return {};
  const { bills, ahead } = await readBillLedgers(companyId, ledgers.map((l) => l.value));
  return Object.fromEntries(
    ledgers.map((l) => [
      l.value,
      bills.filter((b) => b.accountId === l.value).reduce((t, b) => t.plus(b.open), dec(0)).minus(ahead.get(l.value) ?? 0).toFixed(2),
    ]),
  );
}

/** The general expense named after the ledger ("IPSEN Warehouse Rent" for IPSEN Warehouse), or Rent. */
async function ledgerRentCategory(tx: Tx, companyId: string, ledgerName: string) {
  const own = await tx.expenseCategory.findFirst({
    where: { companyId, kind: 'GENERAL', status: 'ACTIVE', name: { startsWith: ledgerName, mode: 'insensitive' } },
    orderBy: { createdAt: 'asc' },
  });
  return own ?? ensureRentCategory(tx, companyId);
}

/** "2026-08" → 31 Aug 2026: the bill is booked on the last day of the month it is for. */
export function rentMonthEnd(rentMonth: string): Date {
  const match = /^(\d{4})-(\d{2})$/.exec(rentMonth.trim());
  if (!match) throw new BusinessRuleError('Choose the month the rent is for.');
  const month = Number(match[2]);
  if (month < 1 || month > 12) throw new BusinessRuleError('Choose the month the rent is for.');
  return new Date(Date.UTC(Number(match[1]), month, 0));
}

export type RentBillInput = {
  companyId: string;
  /** Whose rent it is: a supplier, or the ledger of whoever bills it. One of the two. */
  vendorId?: string | null;
  ledgerAccountId?: string | null;
  /** YYYY-MM: the month the rent is for, which decides the month the expense lands in. */
  rentMonth: string;
  /** The date on the supplier's invoice. */
  billDate: Date;
  reference?: string | null;
  /** Before any tax, in the company's own currency. */
  amount: string | number;
  taxCodeId?: string | null;
  description?: string | null;
};

export async function recordRentBill(input: RentBillInput, userId: string) {
  const amount = toMoney(input.amount);
  if (!amount.greaterThan(0)) throw new BusinessRuleError('Enter the rent amount.');
  const monthEnd = rentMonthEnd(input.rentMonth);
  const monthStart = new Date(Date.UTC(monthEnd.getUTCFullYear(), monthEnd.getUTCMonth(), 1));
  const reference = input.reference?.trim() || null;

  return transaction(async (tx) => {
    const company = await getCompanyContext(tx, input.companyId);
    // This month's bill counts from today: dated at a month end still to come, today's balance sheet would not show it.
    const today = companyToday((await tx.company.findUniqueOrThrow({ where: { id: input.companyId }, select: { timezone: true } })).timezone);
    const expenseDate = monthStart <= today && today < monthEnd ? today : monthEnd;
    let payee: { vendorId: string | null; ledgerAccountId: string | null; name: string };
    if (input.ledgerAccountId) {
      await assertLedgerSettlementAccount(tx, input.companyId, input.ledgerAccountId, company.localCurrency);
      const ledger = await tx.account.findUniqueOrThrow({ where: { id: input.ledgerAccountId }, select: { id: true, name: true, type: true, systemKey: true, agentId: true } });
      if (!isBillLedger(ledger)) throw new BusinessRuleError(`${ledger.name} is not a ledger bills are kept on.`);
      payee = { vendorId: null, ledgerAccountId: ledger.id, name: ledger.name };
    } else {
      const vendor = await tx.vendor.findFirst({ where: { id: input.vendorId ?? '', companyId: input.companyId }, select: { id: true, vendorName: true } });
      if (!vendor) throw new NotFoundError('Supplier');
      payee = { vendorId: vendor.id, ledgerAccountId: null, name: vendor.vendorName };
    }
    const category = payee.ledgerAccountId ? await ledgerRentCategory(tx, input.companyId, payee.name) : await ensureRentCategory(tx, input.companyId);

    // The same month's bill entered twice would charge the rent twice.
    const twin = await tx.expense.findFirst({
      where: {
        companyId: input.companyId,
        vendorId: payee.vendorId,
        ledgerAccountId: payee.ledgerAccountId,
        expenseCategoryId: category.id,
        expenseDate: { gte: monthStart, lte: monthEnd },
        status: { in: ['DRAFT', 'POSTED'] },
        reference: reference ? { equals: reference, mode: 'insensitive' } : null,
      },
      select: { expenseNumber: true },
    });
    if (twin) {
      throw new BusinessRuleError(
        `${payee.name} already has a rent bill for this month${reference ? ` with reference ${reference}` : ''}. Open it from Warehouse Rent to correct it. A second bill for the same month needs its own reference.`,
      );
    }

    const rates = await getFormRateDefaults(input.companyId);
    const rate = dec(rates.local ?? 0);
    if (!rate.greaterThan(0)) throw new BusinessRuleError(`Set the USD rate for ${company.localCurrency} before entering a bill.`);

    const expense = await createExpenseIn(
      tx,
      {
        companyId: input.companyId,
        expenseDate,
        billDate: input.billDate,
        expenseCategoryId: category.id,
        vendorId: payee.vendorId,
        ledgerAccountId: payee.ledgerAccountId,
        currency: company.localCurrency,
        amount: amount.toFixed(4),
        rateToUsd: rate.toString(),
        rateLocalPerUsd: rate.toString(),
        kind: 'GENERAL',
        capitaliseToLandedCost: false,
        taxCodeId: payee.ledgerAccountId ? null : (input.taxCodeId ?? null),
        reference,
        description: input.description?.trim() || `Rent for ${monthLabel(expenseDate)} — ${payee.name}`,
      },
      userId,
    );
    await postExpenseIn(tx, { id: expense.id, companyId: input.companyId, userId });
    return expense;
  });
}

/** A journal voucher that paid money out of cash or bank against Accrued Expenses. */
export type VoucherPayment = {
  id: string;
  entryNumber: string;
  entryDate: Date;
  description: string;
  reference: string | null;
  /** What it took off Accrued Expenses, in the company's currency. */
  paidLocal: Decimal;
  /** Of that, what has been matched to bills already. */
  matchedLocal: Decimal;
  availableLocal: Decimal;
  paidFrom: string;
};

export async function getVoucherPayments(companyId: string, db: Tx | typeof prisma = prisma): Promise<VoucherPayment[]> {
  const rows = await db.$queryRaw<Array<{ id: string; entryNumber: string; entryDate: Date; description: string; reference: string | null; accrued: string; banks: string | null }>>`
    SELECT je."id", je."entryNumber", je."entryDate", je."description", je."reference",
           COALESCE(SUM(CASE WHEN acc."systemKey" = 'ACCRUED_EXPENSES' THEN jl."debitLocal" - jl."creditLocal" ELSE 0 END), 0)::text AS accrued,
           string_agg(DISTINCT CASE WHEN jl."creditLocal" > 0 AND EXISTS (SELECT 1 FROM cash_bank_accounts c WHERE c."glAccountId" = acc."id")
                                    THEN acc."name" END, ', ') AS banks
    FROM journal_lines jl
    JOIN journal_entries je ON je."id" = jl."journalEntryId"
    JOIN accounts acc ON acc."id" = jl."accountId"
    WHERE je."companyId" = ${companyId} AND ${LIVE_ENTRY_SQL}
      AND je."sourceType" = 'MANUAL'
      AND EXISTS (SELECT 1 FROM journal_lines x JOIN accounts xa ON xa."id" = x."accountId"
                  WHERE x."journalEntryId" = je."id" AND xa."systemKey" = 'ACCRUED_EXPENSES' AND x."debitLocal" > 0)
    GROUP BY je."id"
    ORDER BY je."entryDate", je."entryNumber"`;
  const paid = rows.filter((r) => r.banks && dec(r.accrued).greaterThan('0.005'));
  if (paid.length === 0) return [];
  const matches = await db.payment.groupBy({
    by: ['matchedJournalEntryId'],
    where: { companyId, status: 'POSTED', matchedJournalEntryId: { in: paid.map((r) => r.id) } },
    _sum: { amountLocal: true },
  });
  const matched = new Map(matches.map((m) => [m.matchedJournalEntryId!, toMoney(m._sum.amountLocal ?? 0)]));
  return paid.map((r) => {
    const paidLocal = toMoney(r.accrued);
    const matchedLocal = matched.get(r.id) ?? toMoney(0);
    return {
      id: r.id,
      entryNumber: r.entryNumber,
      entryDate: r.entryDate,
      description: r.description,
      reference: r.reference,
      paidLocal,
      matchedLocal,
      availableLocal: toMoney(Prisma.Decimal.max(paidLocal.minus(matchedLocal), 0)),
      paidFrom: r.banks!,
    };
  });
}

/**
 * Says which bill a voucher already paid. No cash or bank moves: the voucher
 * was the payment. The bill's payable is cleared against Accrued Expenses,
 * where the voucher put the money.
 */
export async function matchVoucherToBill(
  input: { companyId: string; expenseId: string; journalEntryId: string; amount?: string | number | null },
  userId: string,
) {
  return transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM journal_entries WHERE "id" = ${input.journalEntryId} AND "companyId" = ${input.companyId} FOR UPDATE`;
    const company = await getCompanyContext(tx, input.companyId);
    const expense = await tx.expense.findFirst({
      where: { id: input.expenseId, companyId: input.companyId },
      include: { vendor: { select: { vendorName: true, country: true } } },
    });
    if (!expense) throw new NotFoundError('Bill');
    if (expense.status !== 'POSTED') throw new BusinessRuleError('Only a posted bill can be matched to a payment.');
    if (!expense.vendorId || expense.cashBankAccountId || expense.ledgerAccountId || expense.ledgerAgentId) {
      throw new BusinessRuleError('Only a bill owed on a supplier’s account can be matched to a payment.');
    }
    if (expense.currency.toUpperCase() !== company.localCurrency.toUpperCase()) {
      throw new BusinessRuleError(`Only a ${company.localCurrency} bill can be matched to a voucher paid in ${company.localCurrency}.`);
    }

    const voucher = (await getVoucherPayments(input.companyId, tx)).find((v) => v.id === input.journalEntryId);
    if (!voucher) throw new BusinessRuleError('That journal entry is not a payment out of cash or bank against Accrued Expenses.');
    const owed = (await getExpenseSettlements(input.companyId, [expense])).get(expense.id)!;
    const amount = input.amount ? toMoney(input.amount) : toMoney(Prisma.Decimal.min(owed.outstanding, voucher.availableLocal));
    if (!amount.greaterThan(0)) throw new BusinessRuleError('There is nothing left to match: the bill is paid or the voucher is fully used.');
    if (amount.greaterThan(owed.outstanding.plus('0.005'))) {
      throw new BusinessRuleError(`Only ${owed.outstanding.toFixed(2)} is still owed on this bill.`);
    }
    if (amount.greaterThan(voucher.availableLocal.plus('0.005'))) {
      throw new BusinessRuleError(`${voucher.entryNumber} has only ${voucher.availableLocal.toFixed(2)} not yet matched to a bill.`);
    }

    const accrued = await tx.account.findFirst({ where: { companyId: input.companyId, systemKey: ACCOUNT_KEYS.ACCRUED_EXPENSES }, select: { id: true } });
    if (!accrued) throw new NotFoundError('Accrued Expenses account');

    const payment = await createPayment(
      {
        companyId: input.companyId,
        paymentDate: voucher.entryDate,
        vendorId: expense.vendorId,
        currency: expense.currency,
        amount: amount.toFixed(4),
        rateToUsd: expense.rateToUsd.toString(),
        rateLocalPerUsd: expense.rateLocalPerUsd.toString(),
        paymentMethod: 'LEDGER_TRANSFER',
        ledgerAccountId: accrued.id,
        matchedJournalEntryId: voucher.id,
        reference: voucher.entryNumber,
        description: `Paid by ${voucher.entryNumber} on ${voucher.entryDate.toISOString().slice(0, 10)} from ${voucher.paidFrom} — matched to the ${monthLabel(expense.expenseDate)} bill${expense.reference ? ` ${expense.reference}` : ''}`,
        allocations: [{ expenseId: expense.id, amount: amount.toFixed(4) }],
      },
      userId,
    );
    await postPaymentIn(tx, { id: payment.id, companyId: input.companyId, userId });
    await writeAudit(tx, {
      companyId: input.companyId,
      userId,
      action: 'RENT_BILL_MATCHED',
      entityType: 'Expense',
      entityId: expense.id,
      after: { voucher: voucher.entryNumber, payment: payment.paymentNumber, amount: amount.toFixed(2) },
    });
    return payment;
  });
}

export function monthLabel(date: Date) {
  return date.toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

export type RentLedgerPayment = {
  id: string;
  number: string;
  date: Date;
  amount: Decimal;
  /** Cash, Bank, Cheque — or the voucher it was matched to. */
  how: string;
};

export type RentLedgerRow = {
  expenseId: string;
  expenseNumber: string;
  vendorId: string;
  vendorName: string;
  billDate: Date;
  rentMonth: Date;
  reference: string | null;
  /** What the supplier is owed: the invoice total, tax included. */
  billed: Decimal;
  /** What the profit and loss carries: before recoverable tax. */
  expense: Decimal;
  paid: Decimal;
  outstanding: Decimal;
  status: ExpensePaymentStatus;
  running: Decimal;
  payments: RentLedgerPayment[];
};

export type ShipmentRentEntry = {
  expenseId: string;
  expenseNumber: string;
  date: Date;
  month: Date;
  shipment: string | null;
  description: string;
  amountLocal: Decimal;
  /** Paid in cash or bank when it was booked: reversing it would also take that payment out. */
  paidAtBooking: string | null;
  /** A rent bill is already entered for the same month. */
  sameMonthBill: boolean;
};

export type RentLedger = {
  localCurrency: string;
  vendors: Array<{ id: string; name: string }>;
  vendorId: string | null;
  rows: RentLedgerRow[];
  totals: { billed: Decimal; paid: Decimal; outstanding: Decimal; expense: Decimal };
  shipmentRent: ShipmentRentEntry[];
  vouchers: VoucherPayment[];
};

const RENT_WORDS = /\brent|loyer|kira/i;

/** Rent booked on shipments before monthly bills existed: shown for review, never changed here. */
export async function getShipmentRent(companyId: string, billMonths: Set<string>): Promise<ShipmentRentEntry[]> {
  const shipmentCosts = await prisma.expense.findMany({
    // One billed on a ledger is among that ledger's own bills.
    where: { companyId, status: 'POSTED', shipmentId: { not: null }, ledgerAccountId: null },
    orderBy: [{ expenseDate: 'asc' }, { expenseNumber: 'asc' }],
    select: {
      id: true,
      expenseNumber: true,
      expenseDate: true,
      description: true,
      amountLocal: true,
      taxAmount: true,
      cashBankAccount: { select: { name: true } },
      expenseCategory: { select: { name: true } },
      shipment: { select: { purchaseContract: { select: { contractReference: true } } } },
    },
  });
  return shipmentCosts
    .filter((e) => RENT_WORDS.test(e.description ?? '') || (!e.description && RENT_WORDS.test(e.expenseCategory.name)))
    .map((e) => ({
      expenseId: e.id,
      expenseNumber: e.expenseNumber,
      date: e.expenseDate,
      month: new Date(Date.UTC(e.expenseDate.getUTCFullYear(), e.expenseDate.getUTCMonth() + 1, 0)),
      shipment: e.shipment?.purchaseContract?.contractReference ?? null,
      description: e.description ?? e.expenseCategory.name,
      amountLocal: toMoney(e.amountLocal),
      paidAtBooking: e.cashBankAccount?.name ?? null,
      sameMonthBill: billMonths.has(e.expenseDate.toISOString().slice(0, 7)),
    }));
}

export async function getRentLedger(companyId: string, vendorId?: string | null): Promise<RentLedger> {
  const company = await prisma.company.findUniqueOrThrow({ where: { id: companyId }, select: { localCurrency: true } });
  const category = await transaction((tx) => ensureRentCategory(tx, companyId));
  const [vendors, bills] = await Promise.all([
    prisma.vendor.findMany({ where: { companyId, status: 'ACTIVE' }, orderBy: { vendorName: 'asc' }, select: { id: true, vendorName: true } }),
    prisma.expense.findMany({
      where: { companyId, expenseCategoryId: category.id, status: 'POSTED', vendorId: vendorId ? vendorId : { not: null } },
      orderBy: [{ expenseDate: 'asc' }, { expenseNumber: 'asc' }],
      include: { vendor: { select: { vendorName: true, country: true } } },
    }),
  ]);

  const settlements = await getExpenseSettlements(companyId, bills);
  const allocations = bills.length
    ? await prisma.paymentAllocation.findMany({
        where: { expenseId: { in: bills.map((b) => b.id) }, payment: { status: 'POSTED' } },
        include: { payment: { include: { cashBankAccount: { select: { name: true } }, cheque: { select: { status: true } } } } },
        orderBy: { payment: { paymentDate: 'asc' } },
      })
    : [];
  const voucherIds = allocations.map((a) => a.payment.matchedJournalEntryId).filter((id): id is string => Boolean(id));
  const voucherNumbers = new Map(
    (voucherIds.length ? await prisma.journalEntry.findMany({ where: { id: { in: voucherIds } }, select: { id: true, entryNumber: true } }) : []).map((v) => [v.id, v.entryNumber]),
  );

  let running = dec(0);
  const totals = { billed: dec(0), paid: dec(0), outstanding: dec(0), expense: dec(0) };
  const rows: RentLedgerRow[] = bills.map((bill) => {
    const s = settlements.get(bill.id)!;
    const expense = toMoney(bill.amountLocal);
    running = running.plus(s.grossLocal).minus(s.paidLocal);
    totals.billed = totals.billed.plus(s.grossLocal);
    totals.paid = totals.paid.plus(s.paidLocal);
    totals.outstanding = totals.outstanding.plus(s.outstandingLocal);
    totals.expense = totals.expense.plus(expense);
    return {
      expenseId: bill.id,
      expenseNumber: bill.expenseNumber,
      vendorId: bill.vendorId!,
      vendorName: bill.vendor?.vendorName ?? '',
      billDate: bill.billDate ?? bill.expenseDate,
      rentMonth: bill.expenseDate,
      reference: bill.reference,
      billed: s.grossLocal,
      expense,
      paid: s.paidLocal,
      outstanding: s.outstandingLocal,
      status: s.status,
      running: toMoney(running),
      payments: allocations
        .filter((a) => a.expenseId === bill.id && !(a.payment.cheque && ['BOUNCED', 'CANCELLED'].includes(a.payment.cheque.status)))
        .map((a) => ({
          id: a.payment.id,
          number: a.payment.paymentNumber,
          date: a.payment.paymentDate,
          amount: toMoney(a.amount),
          how: a.payment.matchedJournalEntryId
            ? `Matched to ${voucherNumbers.get(a.payment.matchedJournalEntryId) ?? 'a journal voucher'}`
            : a.payment.paymentMethod === 'CHEQUE'
              ? 'Cheque'
              : a.payment.paymentMethod === 'LEDGER_TRANSFER'
                ? 'Set-off'
                : (a.payment.cashBankAccount?.name ?? 'Bank'),
        })),
    };
  });

  return {
    localCurrency: company.localCurrency,
    vendors: vendors.map((v) => ({ id: v.id, name: v.vendorName })),
    vendorId: vendorId ?? null,
    rows,
    totals: {
      billed: toMoney(totals.billed),
      paid: toMoney(totals.paid),
      outstanding: toMoney(totals.outstanding),
      expense: toMoney(totals.expense),
    },
    shipmentRent: await getShipmentRent(companyId, new Set(rows.map((r) => r.rentMonth.toISOString().slice(0, 7)))),
    vouchers: await getVoucherPayments(companyId),
  };
}

export type BillLedgerRent = {
  name: string;
  bills: Array<{
    key: string;
    href: string;
    /** The month whose profit and loss carries it. */
    date: Date;
    what: string;
    reference: string | null;
    billed: Decimal;
    paid: Decimal;
    outstanding: Decimal;
    status: ExpensePaymentStatus;
  }>;
  payments: Array<{ key: string; href: string; date: Date; from: string; what: string; reference: string | null; amount: Decimal }>;
  /** `ahead`: paid with no bill entered for it, so the ledger stands below zero. */
  totals: { billed: Decimal; paid: Decimal; outstanding: Decimal; ahead: Decimal };
};

/** One biller's ledger as rent: every bill, every payment, and what is owed — the balance the balance sheet shows. */
export async function getBillLedgerRent(companyId: string, accountId: string): Promise<BillLedgerRent> {
  const account = await prisma.account.findFirst({
    where: { id: accountId, companyId },
    select: { name: true, type: true, systemKey: true, agentId: true },
  });
  if (!account || !isBillLedger(account)) throw new NotFoundError('Ledger');
  const { lines, bills, ahead } = await readBillLedgers(companyId, [accountId]);
  const paidLines = lines.filter((l) => dec(l.debit).greaterThan(0));
  const [costs, others] = await Promise.all([
    prisma.expense.findMany({
      where: { companyId, id: { in: bills.filter((b) => b.sourceType === 'EXPENSE').map((b) => b.sourceId) } },
      select: { id: true, description: true, reference: true, expenseCategory: { select: { name: true } } },
    }),
    prisma.journalLine.findMany({
      where: { journalEntryId: { in: paidLines.map((l) => l.entryId) }, creditLocal: { gt: 0 }, accountId: { not: accountId } },
      select: { journalEntryId: true, account: { select: { name: true } } },
    }),
  ]);
  const costOf = new Map(costs.map((c) => [c.id, c]));
  const journalPage = (entryId: string) => `/accounting/journal/${entryId}`;
  const total = (values: Decimal[]) => toMoney(values.reduce((t, v) => t.plus(v), dec(0)));
  return {
    name: account.name,
    bills: bills.map((b, i) => {
      const cost = b.sourceType === 'EXPENSE' ? costOf.get(b.sourceId) : undefined;
      const outstanding = toMoney(b.open);
      const paid = toMoney(dec(b.credit).minus(b.open));
      return {
        key: `${b.entryId}-${i}`,
        href: cost ? `/finance/expenses/${cost.id}` : journalPage(b.entryId),
        date: b.entryDate,
        what: cost ? (cost.description ?? cost.expenseCategory.name) : b.description,
        reference: cost ? cost.reference : b.reference,
        billed: toMoney(b.credit),
        paid,
        outstanding,
        status: outstanding.isZero() ? 'PAID' : paid.isZero() ? 'UNPAID' : 'PARTIAL',
      };
    }),
    payments: paidLines.map((l, i) => ({
      key: `${l.entryId}-${i}`,
      href: journalPage(l.entryId),
      date: l.entryDate,
      from: [...new Set(others.filter((o) => o.journalEntryId === l.entryId).map((o) => o.account.name))].join(', '),
      what: l.description,
      reference: l.reference,
      amount: toMoney(l.debit),
    })),
    totals: {
      billed: total(bills.map((b) => dec(b.credit))),
      paid: total(paidLines.map((l) => dec(l.debit))),
      outstanding: total(bills.map((b) => b.open)),
      ahead: toMoney(ahead.get(accountId) ?? 0),
    },
  };
}
