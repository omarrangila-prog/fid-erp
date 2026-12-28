import { transaction } from '@/lib/db';
import { dec, toMoney } from '@/lib/money';
import { BusinessRuleError, NotFoundError } from '@/lib/errors';
import { getCompanyContext } from '@/lib/services/company';
import { createExpenseIn, postExpenseIn } from '@/lib/services/expense';
import { createPayment, postPaymentIn } from '@/lib/services/payment';
import { postJournalEntry } from '@/lib/services/accounting';
import { isBillLedger } from '@/lib/ledger-sections';
import { voucherPaymentSourceId } from '@/lib/services/expense-settlement';
import { getFormRateDefaults } from '@/lib/services/exchange-rate';
import { effectiveLocalRate } from '@/lib/purchase-fx';

/**
 * One payment, several shipments (client, 24 Dec).
 *
 * A cheque of MAD 10,000 from the bank paid transport on two shipments —
 * 7,000 on one, 3,000 on the other. Entered as two paid expenses, the bank
 * would show two lines that never match the statement's one. So:
 *
 *   each line   an expense of its own, on its shipment (into that shipment's
 *               landed cost when its category is capitalised) or a general
 *               cost, booked as owed for a moment (Accrued Expenses);
 *   the money   ONE payment for the total, from the account it left, that
 *               settles every line: Dr Accrued Expenses per line,
 *               Cr Cash / Bank / Cheques Issued once.
 *
 * The bank statement and the cash book then carry one 10,000; each shipment
 * carries its own share, and every line reads Paid from that account.
 *
 * On a ledger (client, 28 Dec — the warehouse IPSEN is a ledger with its
 * expense and its liability, not a supplier): the same lines, billed by the
 * holder of a liability account.
 *
 *   each line   Dr the shipment's cost (or the general cost)   Cr IPSEN
 *   paid now    Dr IPSEN   Cr Cash / Bank, once, for the total
 *   not paid    nothing more: the bill stays owed on the ledger until a
 *               journal entry "Money paid" pays it
 */

export type ExpenseVoucherLine = {
  /** Required for a shipment expense; the shipment it belongs to. */
  shipmentId?: string | null;
  expenseCategoryId: string;
  amount: string | number;
  description?: string | null;
};

export type ExpenseVoucherInput = {
  companyId: string;
  date: Date;
  /** The liability account of whoever billed it; its ledger carries the bill and what is paid on it. */
  ledgerAccountId?: string | null;
  /** Where the money came from; empty only for a bill that stays owed on a ledger. */
  cashBankAccountId?: string | null;
  method: 'CASH' | 'BANK_TRANSFER' | 'CHEQUE';
  cheque?: { chequeNumber: string; chequeDate: Date; bankName: string; beneficiary?: string | null } | null;
  kind: 'SHIPMENT' | 'GENERAL';
  reference?: string | null;
  memo?: string | null;
  lines: ExpenseVoucherLine[];
};

export async function postExpenseVoucher(input: ExpenseVoucherInput, userId: string) {
  if (input.lines.length === 0) throw new BusinessRuleError('Add at least one line.');
  if (input.lines.length > 30) throw new BusinessRuleError('Thirty lines is the most one payment can be split across.');
  const amounts = input.lines.map((l) => toMoney(l.amount));
  if (amounts.some((a) => !a.greaterThan(0))) throw new BusinessRuleError('Every line needs an amount greater than zero.');
  if (input.kind === 'SHIPMENT' && input.lines.some((l) => !l.shipmentId)) {
    throw new BusinessRuleError('Choose the shipment on every line.');
  }
  if (!input.cashBankAccountId && !input.ledgerAccountId) throw new BusinessRuleError('Choose the account it was paid from.');
  if (input.ledgerAccountId && input.method === 'CHEQUE') {
    throw new BusinessRuleError('A bill on a ledger is paid by cash or bank here: put the cheque number in Reference.');
  }
  if (input.method === 'CHEQUE' && (!input.cheque?.chequeNumber?.trim() || !input.cheque.bankName?.trim() || !input.cheque.beneficiary?.trim())) {
    throw new BusinessRuleError('Enter the cheque number, the bank it is drawn on and who it is made out to.');
  }

  return transaction(async (tx) => {
    const company = await getCompanyContext(tx, input.companyId);
    const local = company.localCurrency.toUpperCase();
    const drawer = input.cashBankAccountId
      ? await tx.cashBankAccount.findFirst({
          where: { id: input.cashBankAccountId, companyId: input.companyId },
          select: { id: true, name: true, currency: true, status: true },
        })
      : null;
    if (input.cashBankAccountId && !drawer) throw new NotFoundError('Cash/bank account');
    if (drawer && drawer.status !== 'ACTIVE') throw new BusinessRuleError(`${drawer.name} is inactive.`);
    if (drawer && drawer.currency.toUpperCase() !== local) {
      throw new BusinessRuleError(`Choose a ${local} account: this voucher pays in ${local}.`);
    }
    const ledger = input.ledgerAccountId
      ? await tx.account.findFirst({
          where: { id: input.ledgerAccountId, companyId: input.companyId },
          select: { id: true, name: true, type: true, systemKey: true, agentId: true },
        })
      : null;
    if (input.ledgerAccountId && !ledger) throw new NotFoundError('Account');
    if (ledger && !isBillLedger(ledger)) throw new BusinessRuleError(`${ledger.name} is not a ledger bills are kept on.`);

    const defaults = await getFormRateDefaults(input.companyId);
    const companyRate = dec(defaults.local ?? 0);
    if (!companyRate.greaterThan(0)) throw new BusinessRuleError(`Set the USD rate for ${local} first.`);

    const expenseIds: string[] = [];
    let billedUsd = dec(0);
    for (const [i, line] of input.lines.entries()) {
      // A shipment cost is stated in dollars at its own order's rate, as on the expense form.
      let rate = companyRate;
      if (input.kind === 'SHIPMENT') {
        const shipment = await tx.shipment.findFirst({
          where: { id: line.shipmentId!, companyId: input.companyId },
          select: { purchaseContract: { select: { rateLocalPerUsd: true, actualRateLocalPerUsd: true } } },
        });
        if (!shipment) throw new NotFoundError('Shipment');
        if (shipment.purchaseContract) rate = effectiveLocalRate(shipment.purchaseContract);
      }
      const expense = await createExpenseIn(
        tx,
        {
          companyId: input.companyId,
          expenseDate: input.date,
          expenseCategoryId: line.expenseCategoryId,
          shipmentId: input.kind === 'SHIPMENT' ? line.shipmentId! : null,
          currency: local,
          amount: amounts[i].toFixed(4),
          rateToUsd: rate.toString(),
          rateLocalPerUsd: rate.toString(),
          kind: input.kind,
          ledgerAccountId: ledger?.id ?? null,
          paymentMethod: ledger ? 'LEDGER_TRANSFER' : input.method,
          reference: input.reference?.trim() || null,
          description: line.description?.trim() || input.memo?.trim() || null,
        },
        userId,
      );
      await postExpenseIn(tx, { id: expense.id, companyId: input.companyId, userId });
      expenseIds.push(expense.id);
      billedUsd = billedUsd.plus(expense.amountUsd);
    }

    const total = toMoney(amounts.reduce((t, a) => t.plus(a), dec(0)));
    if (ledger) {
      if (drawer) {
        // At the bills' own dollars, so a ledger paid in full holds none.
        const rate = total.dividedBy(billedUsd).toFixed(8);
        await postJournalEntry(tx, {
          companyId: input.companyId,
          entryDate: input.date,
          description: `Paid to ${ledger.name}${input.memo?.trim() ? ` — ${input.memo.trim()}` : ''}`,
          reference: input.reference?.trim() || undefined,
          sourceType: 'MANUAL',
          sourceId: voucherPaymentSourceId(expenseIds),
          createdById: userId,
          localCurrency: company.localCurrency,
          rateLocalPerUsd: rate,
          lines: [
            { accountId: ledger.id, direction: 'DEBIT', currency: local, amount: total.toFixed(4), rateToUsd: rate, description: [`Paid from ${drawer.name}`, input.reference?.trim()].filter(Boolean).join(' · ') },
            { cashBankAccountId: drawer.id, direction: 'CREDIT', currency: local, amount: total.toFixed(4), rateToUsd: rate, description: `Paid to ${ledger.name}` },
          ],
        });
      }
      return { paymentId: null, expenseIds };
    }

    const payment = await createPayment(
      {
        companyId: input.companyId,
        paymentDate: input.date,
        vendorId: null,
        currency: local,
        amount: total.toFixed(4),
        rateToUsd: companyRate.toString(),
        rateLocalPerUsd: companyRate.toString(),
        paymentMethod: input.method,
        cashBankAccountId: drawer!.id,
        cheque: input.method === 'CHEQUE' ? { ...input.cheque!, beneficiary: input.cheque!.beneficiary ?? null } : null,
        reference: input.reference?.trim() || null,
        description: input.memo?.trim() || `One payment for ${input.lines.length} expense${input.lines.length === 1 ? '' : 's'}`,
        allocations: expenseIds.map((id, i) => ({ expenseId: id, amount: amounts[i].toFixed(4) })),
        ownCostIds: expenseIds,
      },
      userId,
    );
    await postPaymentIn(tx, { id: payment.id, companyId: input.companyId, userId, ownCostIds: expenseIds });
    return { paymentId: payment.id, expenseIds };
  }, 120_000);
}
