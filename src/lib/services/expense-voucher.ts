import { transaction } from '@/lib/db';
import { dec, toMoney } from '@/lib/money';
import { BusinessRuleError, NotFoundError } from '@/lib/errors';
import { getCompanyContext } from '@/lib/services/company';
import { createExpenseIn, postExpenseIn } from '@/lib/services/expense';
import { createPayment, postPaymentIn } from '@/lib/services/payment';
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
  cashBankAccountId: string;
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
  if (input.method === 'CHEQUE' && (!input.cheque?.chequeNumber?.trim() || !input.cheque.bankName?.trim() || !input.cheque.beneficiary?.trim())) {
    throw new BusinessRuleError('Enter the cheque number, the bank it is drawn on and who it is made out to.');
  }

  return transaction(async (tx) => {
    const company = await getCompanyContext(tx, input.companyId);
    const local = company.localCurrency.toUpperCase();
    const drawer = await tx.cashBankAccount.findFirst({
      where: { id: input.cashBankAccountId, companyId: input.companyId },
      select: { id: true, name: true, currency: true, status: true },
    });
    if (!drawer) throw new NotFoundError('Cash/bank account');
    if (drawer.status !== 'ACTIVE') throw new BusinessRuleError(`${drawer.name} is inactive.`);
    if (drawer.currency.toUpperCase() !== local) {
      throw new BusinessRuleError(`Choose a ${local} account: this voucher pays in ${local}.`);
    }

    const defaults = await getFormRateDefaults(input.companyId);
    const companyRate = dec(defaults.local ?? 0);
    if (!companyRate.greaterThan(0)) throw new BusinessRuleError(`Set the USD rate for ${local} first.`);

    const expenseIds: string[] = [];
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
          paymentMethod: input.method,
          reference: input.reference?.trim() || null,
          description: line.description?.trim() || input.memo?.trim() || null,
        },
        userId,
      );
      await postExpenseIn(tx, { id: expense.id, companyId: input.companyId, userId });
      expenseIds.push(expense.id);
    }

    const total = toMoney(amounts.reduce((t, a) => t.plus(a), dec(0)));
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
        cashBankAccountId: drawer.id,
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
