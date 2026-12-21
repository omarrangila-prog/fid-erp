'use server';

import { scheduleInventorySplit } from '@/server/inventory-split-hook';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requirePermission, can } from '@/lib/auth/guards';
import { PERMISSIONS } from '@/lib/constants';
import { BusinessRuleError, NotFoundError, ForbiddenError } from '@/lib/errors';
import { fieldErrors } from '@/lib/validation/common';
import {
  agentSettlementSchema,
  agentOffsetSchema,
  receiptSchema,
  paymentSchema,
  expenseSchema,
  splitExpenseSchema,
  settleUnpaidExpenseSchema,
  chequeStatusSchema,
  journalVoucherSchema,
  supplierEntrySchema,
  revaluationSchema,
  cashBankTransferSchema,
  intercompanyLoanSchema,
  loanSchema,
} from '@/lib/validation/finance';
import { createReceipt, updateReceipt, postReceipt, reverseReceipt, deleteDraftReceipt } from '@/lib/services/receipt';
import { createPayment, updatePayment, postPayment, reversePayment, deleteDraftPayment } from '@/lib/services/payment';
import {
  createExpense,
  createExpenseIn,
  updateExpense,
  postExpense,
  postExpenseIn,
  reverseExpense,
  deleteDraftExpense,
} from '@/lib/services/expense';
import { changeChequeStatus, editChequeDetails } from '@/lib/services/cheque';
import {
  createAgentSettlement,
  postAgentSettlement,
  recordAgentHandover,
  offsetAgentBalances,
  editAgentSettlement,
} from '@/lib/services/agent-ledger';
import { postRevaluation } from '@/lib/services/revaluation';
import { deletePostedEntry } from '@/lib/services/document-lifecycle';
import { postJournalEntry } from '@/lib/services/accounting';
import { getSupplierOpenItems, localDifference, postSupplierEntry, previewSupplierEntry } from '@/lib/services/supplier-payment-entry';
import { postCashBankTransfer, postIntercompanyLoan, correctCashBankTransfer } from '@/lib/services/cash-transfer';
import { postLoan } from '@/lib/services/loan';
import { allocateOverheads, withdrawOverheadAllocation } from '@/lib/services/overhead-allocation';
import { allocateOverheadsSchema } from '@/lib/validation/finance';
import {
  createRecurringFromExpense,
  generateFromRecurring,
  setRecurringStatus, deleteRecurring } from '@/lib/services/recurring-expense';
import { dateString, optionalDateString, requiredText, calendarDay } from '@/lib/validation/common';
import { getCompanyContext } from '@/lib/services/company';
import { prisma, transaction } from '@/lib/db';
import { onceForKey } from '@/lib/services/idempotency';
import { businessNumber } from '@/lib/short-number';
import { fail, ok, type ActionResult } from '@/server/actions/action-utils';
import type { DocFormState } from '@/server/actions/trading-actions';
import { settleUnpaidExpense } from '@/lib/services/unpaid-expenses';
import { agentScope, assertCustomerInScope, assertInScope, assertPaymentInScope, assertReceiptInScope } from '@/lib/auth/scope';

/**
 * Finance actions. As with trading, these validate and delegate — the posting
 * rules live in the services where they are tested.
 */

function toState(error: unknown): DocFormState {
  if (error instanceof z.ZodError) {
    return { ok: false, error: 'Please correct the highlighted fields.', errors: fieldErrors(error) };
  }
  const response = fail(error);
  return { ok: false, error: response.ok ? 'The action could not be completed.' : response.error };
}

function errorText(error: unknown): string {
  const state = toState(error);
  return state && !state.ok ? state.error : 'The action could not be completed.';
}

function parseJson(payload: string): unknown {
  try {
    return JSON.parse(payload);
  } catch {
    throw new BusinessRuleError('The submitted form could not be read. Please try again.');
  }
}

const paths = {
  receipts: ['/finance/receipts', '/finance/receivables', '/finance/cash-bank', '/dashboard'],
  payments: ['/finance/payments', '/finance/payables', '/finance/cash-bank', '/dashboard'],
  expenses: ['/finance/expenses', '/finance/cash-bank', '/profitability', '/dashboard'],
  cheques: ['/finance/cheques', '/finance/cash-bank', '/finance/receivables', '/dashboard'],
  journals: ['/accounting/journals', '/accounting/general-ledger', '/reports/trial-balance', '/dashboard'],
};

function revalidateAll(list: string[]) {
  for (const path of list) revalidatePath(path);
}

// ---------------------------------------------------------------------------
// Receipts
// ---------------------------------------------------------------------------

export async function saveReceiptAction(id: string | null, payload: string): Promise<DocFormState> {
  try {
    const user = await requirePermission(PERMISSIONS.RECEIPTS_CREATE);
    const { clientKey, ...input } = receiptSchema.parse(parseJson(payload));
    // An agent records collections for his own customers, as himself.
    if (id) await assertReceiptInScope(user, id);
    await assertCustomerInScope(user, input.customerId);
    const ownAgent = agentScope(user);
    if (ownAgent && input.agentId && input.agentId !== ownAgent) assertInScope(false, 'agent');
    /*
     * Writing a shortfall off clears a customer's debt and lands it on the
     * profit and loss, which is what a credit note does. Someone who may
     * record receipts but not post credits must not be able to do it from
     * here instead — checked on the server, not by hiding the radio.
     */
    if (
      (input.paymentMethod === 'DISCOUNT' || input.allocations.some((a) => a.shortfall !== 'KEEP_OUTSTANDING')) &&
      !can(user, PERMISSIONS.CREDIT_NOTES_POST)
    ) {
      throw new ForbiddenError(
        'You do not have permission to write off what a customer still owes. Keep the difference outstanding, or ask someone who can post credit notes.',
      );
    }
    const data = { companyId: user.activeCompany.id, ...input, cheque: input.cheque ?? null };

    // A second submit of the same form returns the receipt the first created.
    const result = id
      ? { id: (await updateReceipt(id, data, user.id)).id, replayed: false }
      : await onceForKey({ companyId: user.activeCompany.id, userId: user.id, scope: 'RECEIPT', key: clientKey }, () =>
          createReceipt(data, user.id),
        );

    revalidateAll(paths.receipts);
    return {
      ok: true,
      id: result.id,
      message: id ? 'Receipt updated.' : result.replayed ? 'Already saved — this receipt was recorded once.' : 'Receipt created.',
    };
  } catch (error) {
    return toState(error);
  }
}

// ---------------------------------------------------------------------------
// Agent settlements
// ---------------------------------------------------------------------------

/**
 * Money actually moving between the company and a collection agent.
 *
 * Creating and posting are one action. A settlement that is recorded but not
 * posted has moved nothing — the agent still appears to be holding money he
 * has already handed over — and there is no reason anybody would want to keep
 * one as a draft.
 */
/**
 * Settle an agent's two balances against each other — never automatic.
 *
 * Showing a net position is a convenience; moving one balance against the
 * other changes both ledgers, so somebody has to ask for it and say why.
 */
export async function offsetAgentBalancesAction(payload: string): Promise<DocFormState> {
  try {
    const user = await requirePermission(PERMISSIONS.ACCOUNTING_POST);
    const { clientKey, ...input } = agentOffsetSchema.parse(parseJson(payload));

    const posted = await onceForKey(
      { companyId: user.activeCompany.id, userId: user.id, scope: 'AGENT_OFFSET', key: clientKey },
      () => offsetAgentBalances({ companyId: user.activeCompany.id, userId: user.id, ...input }),
    );

    revalidateAll(paths.journals);
    revalidatePath('/agents');
    revalidatePath(`/agents/${input.agentId}`);
    return {
      ok: true,
      id: posted.id,
      message: posted.created
        ? `Adjusted against each other as ${posted.created.entryNumber}.`
        : 'Already adjusted against each other.',
    };
  } catch (error) {
    return toState(error);
  }
}

export async function recordAgentSettlementAction(payload: string): Promise<DocFormState> {
  try {
    const user = await requirePermission(PERMISSIONS.RECEIPTS_POST);
    const { clientKey, ...input } = agentSettlementSchema.parse(parseJson(payload));

    // Recorded and posted once, even if Record is pressed twice.
    const created = await onceForKey(
      { companyId: user.activeCompany.id, userId: user.id, scope: 'AGENT_SETTLEMENT', key: clientKey },
      async () => {
        /*
         * Money coming back from an agent may be more than he was holding,
         * because part of it is his own. That part is a loan, and it has to be
         * said so rather than inferred, so the hand-over splits the amount and
         * refuses an excess nobody has explained.
         */
        if (input.direction === 'COLLECTION') {
          if (!input.cashBankAccountId) throw new BusinessRuleError('Choose the account the money was paid into.');
          const { settlementId, lent } = await recordAgentHandover({
            companyId: user.activeCompany.id,
            userId: user.id,
            ...input,
            cashBankAccountId: input.cashBankAccountId,
            excess: input.excess ?? null,
          });
          return { id: settlementId ?? input.agentId, lent };
        }
        const settlement = await createAgentSettlement({ companyId: user.activeCompany.id, ...input }, user.id);
        await postAgentSettlement({ id: settlement.id, companyId: user.activeCompany.id, userId: user.id });
        return { id: settlement.id, lent: null };
      },
    );

    revalidateAll(paths.receipts);
    revalidatePath('/agents');
    revalidatePath(`/agents/${input.agentId}`);
    return {
      ok: true,
      id: created.id,
      message:
        input.direction !== 'COLLECTION'
          ? 'Commission paid.'
          : created.created?.lent && created.created.lent.greaterThan(0)
            ? `Recorded. ${input.currency} ${created.created.lent.toFixed(2)} of it is his own money, booked as a loan to the company.`
            : 'Recorded. The money is now in the account you chose.',
    };
  } catch (error) {
    return toState(error);
  }
}

export async function postReceiptAction(id: string): Promise<ActionResult<undefined>> {
  try {
    const user = await requirePermission(PERMISSIONS.RECEIPTS_POST);
    await assertReceiptInScope(user, id);
    await postReceipt({ id, companyId: user.activeCompany.id, userId: user.id });
    revalidateAll([...paths.receipts, `/finance/receipts/${id}`]);
    return { ok: true, data: undefined };
  } catch (error) {
    return fail(error);
  }
}

export async function reverseReceiptAction(id: string, reason: string): Promise<ActionResult<undefined>> {
  try {
    const user = await requirePermission(PERMISSIONS.RECEIPTS_POST);
    await assertReceiptInScope(user, id);
    await reverseReceipt({ id, companyId: user.activeCompany.id, userId: user.id, reason });
    revalidateAll([...paths.receipts, `/finance/receipts/${id}`]);
    return { ok: true, data: undefined };
  } catch (error) {
    return fail(error);
  }
}

export async function deleteReceiptAction(id: string): Promise<ActionResult<undefined>> {
  try {
    const user = await requirePermission(PERMISSIONS.RECEIPTS_DELETE);
    await assertReceiptInScope(user, id);
    await deleteDraftReceipt({ id, companyId: user.activeCompany.id, userId: user.id });
    revalidateAll(paths.receipts);
    return { ok: true, data: undefined };
  } catch (error) {
    return fail(error);
  }
}

// ---------------------------------------------------------------------------
// Payments
// ---------------------------------------------------------------------------

export async function savePaymentAction(id: string | null, payload: string): Promise<DocFormState> {
  try {
    const user = await requirePermission(PERMISSIONS.PAYMENTS_CREATE);
    const { clientKey, ...input } = paymentSchema.parse(parseJson(payload));
    if (id) await assertPaymentInScope(user, id);
    const data = { companyId: user.activeCompany.id, ...input, cheque: input.cheque ?? null };

    const result = id
      ? { id: (await updatePayment(id, data, user.id)).id, replayed: false }
      : await onceForKey({ companyId: user.activeCompany.id, userId: user.id, scope: 'PAYMENT', key: clientKey }, () =>
          createPayment(data, user.id),
        );

    revalidateAll(paths.payments);
    return {
      ok: true,
      id: result.id,
      message: id ? 'Payment updated.' : result.replayed ? 'Already saved — this payment was recorded once.' : 'Payment created.',
    };
  } catch (error) {
    return toState(error);
  }
}

/** Settle an unpaid cost — cash, bank, cheque or set-off — from the Unpaid Expenses ledger. */
export async function settleUnpaidExpenseAction(payload: string): Promise<DocFormState> {
  try {
    const user = await requirePermission(PERMISSIONS.PAYMENTS_POST);
    const input = settleUnpaidExpenseSchema.parse(parseJson(payload));
    const result = await settleUnpaidExpense(
      {
        companyId: user.activeCompany.id,
        ...input,
        cheque: input.cheque ?? null,
        setOffAgainst: input.setOffAgainst ?? null,
      },
      user.id,
    );
    revalidateAll([
      ...paths.payments,
      ...paths.expenses,
      '/finance/unpaid-expenses',
      `/finance/expenses/${input.expenseId}`,
      '/ledgers/agents',
      '/finance/agent-commission',
      '/reports/shipment-cost',
    ]);
    return { ok: true, id: result.id, message: 'Settlement posted.' };
  } catch (error) {
    return toState(error);
  }
}

export async function postPaymentAction(id: string): Promise<ActionResult<undefined>> {
  try {
    const user = await requirePermission(PERMISSIONS.PAYMENTS_POST);
    await assertPaymentInScope(user, id);
    await postPayment({ id, companyId: user.activeCompany.id, userId: user.id });
    revalidateAll([...paths.payments, `/finance/payments/${id}`]);
    return { ok: true, data: undefined };
  } catch (error) {
    return fail(error);
  }
}

export async function reversePaymentAction(id: string, reason: string): Promise<ActionResult<undefined>> {
  try {
    const user = await requirePermission(PERMISSIONS.PAYMENTS_POST);
    await assertPaymentInScope(user, id);
    await reversePayment({ id, companyId: user.activeCompany.id, userId: user.id, reason });
    revalidateAll([...paths.payments, `/finance/payments/${id}`]);
    return { ok: true, data: undefined };
  } catch (error) {
    return fail(error);
  }
}

export async function deletePaymentAction(id: string): Promise<ActionResult<undefined>> {
  try {
    const user = await requirePermission(PERMISSIONS.PAYMENTS_DELETE);
    await assertPaymentInScope(user, id);
    await deleteDraftPayment({ id, companyId: user.activeCompany.id, userId: user.id });
    revalidateAll(paths.payments);
    return { ok: true, data: undefined };
  } catch (error) {
    return fail(error);
  }
}

// ---------------------------------------------------------------------------
// Expenses
// ---------------------------------------------------------------------------

export async function saveExpenseAction(id: string | null, payload: string): Promise<DocFormState> {
  try {
    const user = await requirePermission(PERMISSIONS.EXPENSES_CREATE);
    const { clientKey, ...input } = expenseSchema.parse(parseJson(payload));
    const data = { companyId: user.activeCompany.id, ...input };

    scheduleInventorySplit(user, 'an edited expense');
    const result = id
      ? { id: (await updateExpense(id, data, user.id)).id, replayed: false }
      : await onceForKey({ companyId: user.activeCompany.id, userId: user.id, scope: 'EXPENSE', key: clientKey }, () =>
          createExpense(data, user.id),
        );

    revalidateAll(paths.expenses);
    return {
      ok: true,
      id: result.id,
      message: id ? 'Expense updated.' : result.replayed ? 'Already saved — this expense was recorded once.' : 'Expense created.',
    };
  } catch (error) {
    return toState(error);
  }
}


/**
 * One payment, several cost categories, entered once.
 *
 * MAD 20,000 handed over at the port is rarely one thing: it is port charges,
 * labour and documentation, and typing three vouchers with the same date, the
 * same cash account and the same reference is where the third one ends up
 * slightly wrong.
 *
 * Each line becomes an expense of its own rather than one record with a
 * breakdown, because the categories genuinely behave differently — port
 * charges are capitalised into the coffee's landed cost, documentation may not
 * be — and one record cannot be capitalised and expensed at the same time.
 * They share a reference so the payment reads as one event, and they are
 * written and posted inside a single transaction, so either the whole split
 * lands or none of it does.
 */
export async function saveSplitExpenseAction(payload: string): Promise<ActionResult<{ ids: string[] }>> {
  try {
    const user = await requirePermission(PERMISSIONS.EXPENSES_CREATE);
    const post = await requirePermission(PERMISSIONS.EXPENSES_POST);
    const companyId = user.activeCompany.id;
    const { clientKey, ...input } = splitExpenseSchema.parse(parseJson(payload));

    // One transaction for the whole split: nesting `transaction()` would open a
    // second connection rather than joining this one, so the services are
    // called through their tx-body variants and share this `tx`. The split as
    // a whole is recorded once per submission key.
    const once = await onceForKey({ companyId, userId: user.id, scope: 'SPLIT_EXPENSE', key: clientKey }, async () => ({
      id: (await splitNow()).join(','),
    }));
    const ids = once.id.split(',');

    revalidateAll([...paths.expenses, '/shipments', '/finance/cash-bank']);
    return { ok: true, data: { ids } };

    async function splitNow() {
      return transaction(async (tx) => {
      const created: string[] = [];
      for (const line of input.lines) {
        const expense = await createExpenseIn(
          tx,
          {
            companyId,
            expenseDate: input.expenseDate,
            expenseCategoryId: line.expenseCategoryId,
            shipmentId: input.kind === 'SHIPMENT' ? input.shipmentId : null,
            purchaseContractId: null,
            containerId: input.kind === 'SHIPMENT' ? line.containerId : null,
            batchId: input.kind === 'SHIPMENT' ? line.batchId : null,
            vendorId: input.vendorId,
            agentId: input.agentId,
            payableToAgentId: input.payableToAgentId,
            currency: input.currency,
            amount: line.amount,
            rateToUsd: input.rateToUsd,
            rateLocalPerUsd: input.rateLocalPerUsd,
            paymentMethod: input.paymentMethod,
            cashBankAccountId: input.cashBankAccountId,
            ledgerAccountId: input.ledgerAccountId,
            ledgerAgentId: input.ledgerAgentId,
            kind: input.kind,
            taxCodeId: line.taxCodeId,
            reference: input.reference,
            description: line.description,
          },
          user.id,
        );
        await postExpenseIn(tx, { id: expense.id, companyId, userId: post.id });
        created.push(expense.id);
      }
      return created;
      }, 120_000);
    }
  } catch (error) {
    return fail(error);
  }
}


// ---------------------------------------------------------------------------
// Recurring expenses
// ---------------------------------------------------------------------------

const recurringSchema = z.object({
  name: requiredText('Name'),
  frequency: z.enum(['WEEKLY', 'MONTHLY', 'QUARTERLY', 'YEARLY']),
  nextDate: dateString('First due date'),
  endDate: optionalDateString,
});

/** Turn the expense on screen into a template that comes round on a rhythm. */
export async function makeRecurringAction(expenseId: string, payload: string): Promise<ActionResult<{ id: string }>> {
  try {
    const user = await requirePermission(PERMISSIONS.EXPENSES_CREATE);
    const input = recurringSchema.parse(parseJson(payload));
    const created = await createRecurringFromExpense({
      companyId: user.activeCompany.id,
      expenseId,
      name: input.name,
      frequency: input.frequency,
      nextDate: input.nextDate,
      endDate: input.endDate ?? null,
      userId: user.id,
    });
    revalidateAll([...paths.expenses, '/finance/expenses/recurring']);
    return { ok: true, data: { id: created.id }, message: `${input.name} will come round ${input.frequency.toLowerCase()}.` };
  } catch (error) {
    return fail(error);
  }
}

/** Make the draft that is due. It is a draft; posting is a separate, read decision. */
export async function generateRecurringAction(id: string): Promise<ActionResult<{ expenseId: string; number: string }>> {
  try {
    const user = await requirePermission(PERMISSIONS.EXPENSES_CREATE);
    const expense = await generateFromRecurring({ id, companyId: user.activeCompany.id, userId: user.id });
    revalidateAll([...paths.expenses, '/finance/expenses/recurring']);
    return { ok: true, data: { expenseId: expense.id, number: expense.expenseNumber } };
  } catch (error) {
    return fail(error);
  }
}

export async function setRecurringStatusAction(id: string, status: 'ACTIVE' | 'INACTIVE'): Promise<ActionResult<undefined>> {
  try {
    const user = await requirePermission(PERMISSIONS.EXPENSES_CREATE);
    await setRecurringStatus({ id, companyId: user.activeCompany.id, status, userId: user.id });
    revalidateAll(['/finance/expenses/recurring']);
    return { ok: true, data: undefined };
  } catch (error) {
    return fail(error);
  }
}

/** Delete a recurring schedule; the expenses already made from it stay. */
export async function deleteRecurringAction(id: string): Promise<ActionResult<undefined>> {
  try {
    const user = await requirePermission(PERMISSIONS.EXPENSES_DELETE);
    await deleteRecurring({ id, companyId: user.activeCompany.id, userId: user.id });
    revalidateAll(['/finance/expenses/recurring']);
    return { ok: true, data: undefined };
  } catch (error) {
    return fail(error);
  }
}

export async function postExpenseAction(id: string): Promise<ActionResult<undefined>> {
  try {
    const user = await requirePermission(PERMISSIONS.EXPENSES_POST);
    scheduleInventorySplit(user, 'an expense');
    await postExpense({ id, companyId: user.activeCompany.id, userId: user.id });
    revalidateAll([...paths.expenses, `/finance/expenses/${id}`, '/shipments']);
    return { ok: true, data: undefined };
  } catch (error) {
    return fail(error);
  }
}

export async function reverseExpenseAction(id: string, reason: string): Promise<ActionResult<undefined>> {
  try {
    const user = await requirePermission(PERMISSIONS.EXPENSES_POST);
    scheduleInventorySplit(user, 'a reversed expense');
    await reverseExpense({ id, companyId: user.activeCompany.id, userId: user.id, reason });
    revalidateAll([...paths.expenses, `/finance/expenses/${id}`, '/shipments']);
    return { ok: true, data: undefined };
  } catch (error) {
    return fail(error);
  }
}

export async function deleteExpenseAction(id: string): Promise<ActionResult<undefined>> {
  try {
    const user = await requirePermission(PERMISSIONS.EXPENSES_DELETE);
    await deleteDraftExpense({ id, companyId: user.activeCompany.id, userId: user.id });
    revalidateAll(paths.expenses);
    return { ok: true, data: undefined };
  } catch (error) {
    return fail(error);
  }
}
// ---------------------------------------------------------------------------
// Cheques
// ---------------------------------------------------------------------------

export async function changeChequeStatusAction(chequeId: string, payload: string): Promise<DocFormState> {
  try {
    const user = await requirePermission(PERMISSIONS.CHEQUES_UPDATE_STATUS);
    const input = chequeStatusSchema.parse(parseJson(payload));

    await changeChequeStatus({
      chequeId,
      companyId: user.activeCompany.id,
      userId: user.id,
      toStatus: input.toStatus,
      cashBankAccountId: input.cashBankAccountId,
      effectiveDate: input.effectiveDate ?? undefined,
      reason: input.reason,
      notes: input.notes,
    });

    revalidateAll([...paths.cheques, `/finance/cheques/${chequeId}`]);
    return { ok: true, id: chequeId, message: `Cheque marked ${input.toStatus.toLowerCase()}.` };
  } catch (error) {
    return toState(error);
  }
}

/** Correct a posted agent settlement under its own number (client, 21 Dec). */
export async function editAgentSettlementAction(
  id: string,
  input: { settlementDate: string; cashBankAccountId?: string | null; currency: string; amount: string; rateToUsd: string; rateLocalPerUsd: string; reference?: string | null; notes?: string | null },
): Promise<DocFormState> {
  try {
    const user = await requirePermission(PERMISSIONS.ACCOUNTING_POST);
    const settlementDate = calendarDay(input.settlementDate);
    if (!settlementDate) return { ok: false, error: 'Enter a valid date.' };
    const saved = await editAgentSettlement({ id, companyId: user.activeCompany.id, userId: user.id, settlementDate, cashBankAccountId: input.cashBankAccountId || null, currency: input.currency, amount: input.amount, rateToUsd: input.rateToUsd, rateLocalPerUsd: input.rateLocalPerUsd, reference: input.reference, notes: input.notes });
    revalidateAll(paths.receipts);
    revalidatePath('/agents', 'layout');
    revalidatePath('/reports', 'layout');
    return { ok: true, id: saved.id, message: `${saved.settlementNumber} corrected.` };
  } catch (error) {
    return toState(error);
  }
}

/** Correct a cheque's number, date, bank, beneficiary and notes (client, 21 Dec). */
export async function editChequeDetailsAction(
  chequeId: string,
  input: { chequeNumber: string; chequeDate: string; bankName?: string | null; beneficiary?: string | null; notes?: string | null },
): Promise<DocFormState> {
  try {
    const user = await requirePermission(PERMISSIONS.CHEQUES_UPDATE_STATUS);
    const chequeDate = calendarDay(input.chequeDate);
    if (!chequeDate) return { ok: false, error: 'Enter a valid cheque date.' };
    await editChequeDetails({ chequeId, companyId: user.activeCompany.id, userId: user.id, chequeNumber: input.chequeNumber, chequeDate, bankName: input.bankName, beneficiary: input.beneficiary, notes: input.notes });
    revalidateAll([...paths.cheques, `/finance/cheques/${chequeId}`]);
    return { ok: true, id: chequeId, message: 'Cheque details corrected.' };
  } catch (error) {
    return toState(error);
  }
}

// ---------------------------------------------------------------------------
// Manual journal voucher
// ---------------------------------------------------------------------------

/**
 * Delete any posted entry, from wherever it is being read.
 *
 * The journal, a ledger, the cash book: a row that is in the books can be
 * taken back out of them from the screen it is on, whatever kind of document
 * put it there. A loan, a transfer between the company's own accounts, a
 * revaluation, an agent's settlement and a hand-raised voucher had no way to
 * be deleted at all before this.
 */
export async function deletePostedEntryAction(entryId: string, reason: string): Promise<ActionResult<undefined>> {
  try {
    const user = await requirePermission(PERMISSIONS.ACCOUNTING_POST);
    scheduleInventorySplit(user, 'a deleted posting');
    await deletePostedEntry({ companyId: user.activeCompany.id, userId: user.id, entryId, reason });
    revalidateAll([...paths.journals, ...paths.receipts, ...paths.payments, ...paths.expenses]);
    revalidatePath('/agents');
    revalidatePath('/ledgers');
    revalidatePath('/sales');
    revalidatePath('/purchases');
    return { ok: true, data: undefined };
  } catch (error) {
    return fail(error);
  }
}

/**
 * Correct a posted voucher: the old entry out, the new one in.
 *
 * A hand-raised voucher could be deleted and written again, which is two
 * acts and two chances to get it wrong. This is one: the entry it replaces
 * is mirrored, the new figures are posted, and the journal keeps all three
 * so the correction reads as a correction.
 *
 * Unlike a receipt or a cost, a voucher is not rewritten under its own
 * number — an entry number is the order things reached the books, and the
 * new entry reaches them now. The old number stays where it was, marked as
 * replaced.
 */
export async function replaceJournalVoucherAction(entryId: string, payload: string): Promise<DocFormState> {
  try {
    const user = await requirePermission(PERMISSIONS.ACCOUNTING_POST);
    const companyId = user.activeCompany.id;
    const input = journalVoucherSchema.parse(parseJson(payload));

    const original = await prisma.journalEntry.findFirst({
      where: { id: entryId, companyId, sourceType: 'MANUAL', status: 'POSTED' },
      select: { id: true, entryNumber: true },
    });
    if (!original) throw new NotFoundError('Journal entry');

    scheduleInventorySplit(user, 'a deleted posting');
    await deletePostedEntry({
      companyId,
      userId: user.id,
      entryId,
      reason: `Corrected — replaced by a new voucher dated ${input.entryDate.toISOString().slice(0, 10)}`,
    });

    const sourceId = input.clientKey ? `JV-${input.clientKey}` : `JV-${Date.now()}`;
    const entry = await transaction(async (tx) => {
      const company = await getCompanyContext(tx, companyId);
      return postJournalEntry(tx, {
        companyId,
        entryDate: input.entryDate,
        description: input.description,
        reference: input.reference,
        sourceType: 'MANUAL',
        sourceId,
        createdById: user.id,
        localCurrency: company.localCurrency,
        rateLocalPerUsd: input.rateLocalPerUsd,
        lines: input.lines.map((line) => ({
          accountId: line.accountId,
          direction: line.direction,
          currency: line.currency,
          amount: line.amount,
          rateToUsd: line.rateToUsd,
          description: line.description ?? undefined,
          customerId: line.customerId,
          vendorId: line.vendorId,
          agentId: line.agentId,
          shipmentId: line.shipmentId,
        })),
      }).catch((error: unknown) => {
        /*
         * The entry being replaced is already out of the books by now. If the
         * replacement will not post — a closed period, an inactive account —
         * say so plainly rather than leaving somebody to discover that both
         * the old figures and the new ones are missing.
         */
        throw new BusinessRuleError(
          `The entry this replaces has been taken out of the books, but the correction could not be posted: ` +
            `${error instanceof Error ? error.message : String(error)}. Write it as a new journal entry.`,
        );
      });
    });

    revalidateAll(['/accounting/journal', '/reports', '/ledgers', '/ledgers/customers', '/ledgers/vendors', '/agents', '/dashboard']);
    return { ok: true, id: entry.id, message: 'Entry corrected. The entry it replaces is out of the books.' };
  } catch (error) {
    return toState(error);
  }
}

export async function postJournalVoucherAction(payload: string): Promise<DocFormState> {
  try {
    const user = await requirePermission(PERMISSIONS.ACCOUNTING_POST);
    const input = journalVoucherSchema.parse(parseJson(payload));

    // The voucher's identity is the key the form was opened with, so posting
    // is idempotent: the same form submitted twice posts once.
    const sourceId = input.clientKey ? `JV-${input.clientKey}` : `JV-${Date.now()}`;

    const entry = await transaction(async (tx) => {
      const already = await tx.journalEntry.findFirst({
        where: { companyId: user.activeCompany.id, sourceType: 'MANUAL', sourceId },
        select: { id: true, entryNumber: true },
      });
      if (already) return already;

      const company = await getCompanyContext(tx, user.activeCompany.id);
      return postJournalEntry(tx, {
        companyId: user.activeCompany.id,
        entryDate: input.entryDate,
        description: input.description,
        reference: input.reference,
        sourceType: 'MANUAL',
        sourceId,
        createdById: user.id,
        localCurrency: company.localCurrency,
        rateLocalPerUsd: input.rateLocalPerUsd,
        lines: input.lines.map((line) => ({
          accountId: line.accountId,
          direction: line.direction,
          currency: line.currency,
          amount: line.amount,
          rateToUsd: line.rateToUsd,
          description: line.description ?? undefined,
          customerId: line.customerId,
          vendorId: line.vendorId,
          agentId: line.agentId,
          shipmentId: line.shipmentId,
        })),
      });
    });

    revalidateAll(['/accounting/journal', '/reports', '/ledgers', '/ledgers/customers', '/ledgers/vendors', '/agents', '/dashboard']);
    return { ok: true, id: entry.id, message: `Journal entry ${businessNumber(entry.entryNumber)} posted.` };
  } catch (error) {
    return toState(error);
  }
}

/** The supplier's open orders and bills, for "what does this pay?". */
export async function supplierOpenItemsAction(vendorId: string) {
  try {
    const user = await requirePermission(PERMISSIONS.ACCOUNTING_POST);
    return { ok: true as const, items: await getSupplierOpenItems(user.activeCompany.id, z.string().cuid().parse(vendorId)) };
  } catch (error) {
    return { ok: false as const, error: errorText(error) };
  }
}

/** What a bank-to-supplier entry would post, exactly as posting writes it, then rolled back. */
export async function previewSupplierEntryAction(payload: string) {
  try {
    const user = await requirePermission(PERMISSIONS.ACCOUNTING_POST);
    await requirePermission(PERMISSIONS.PAYMENTS_POST);
    const input = supplierEntrySchema.omit({ clientKey: true }).parse(parseJson(payload));
    const lines = await previewSupplierEntry({ companyId: user.activeCompany.id, ...input }, user.id);
    return { ok: true as const, lines, difference: localDifference(lines).toFixed(2) };
  } catch (error) {
    return { ok: false as const, error: errorText(error) };
  }
}

/** Bank to supplier from the journal entry screen, posted as the supplier payment it is. */
export async function postSupplierEntryAction(payload: string): Promise<DocFormState> {
  try {
    const user = await requirePermission(PERMISSIONS.ACCOUNTING_POST);
    await requirePermission(PERMISSIONS.PAYMENTS_POST);
    const { clientKey, ...input } = supplierEntrySchema.parse(parseJson(payload));
    const result = await onceForKey(
      { companyId: user.activeCompany.id, userId: user.id, scope: 'SUPPLIER_ENTRY', key: clientKey },
      () => postSupplierEntry({ companyId: user.activeCompany.id, ...input }, user.id).then((r) => ({ id: r.paymentNumber })),
    );
    revalidateAll([...paths.payments, '/accounting/journal', '/reports', '/ledgers/vendors']);
    return {
      ok: true,
      id: result.id,
      message: result.replayed ? 'Already posted — this payment was recorded once.' : `Supplier payment ${businessNumber(result.id)} posted.`,
    };
  } catch (error) {
    return toState(error);
  }
}

// ---------------------------------------------------------------------------
// Foreign currency revaluation
// ---------------------------------------------------------------------------

export async function postCashBankTransferAction(payload: string): Promise<DocFormState> {
  try {
    const user = await requirePermission(PERMISSIONS.ACCOUNTING_POST);
    const input = cashBankTransferSchema.parse(parseJson(payload));
    const entry = await postCashBankTransfer({
      companyId: user.activeCompany.id,
      userId: user.id,
      transferDate: input.transferDate,
      fromAccountId: input.fromAccountId,
      toAccountId: input.toAccountId,
      amount: input.amount,
      receivedAmount: input.receivedAmount,
      reference: input.reference,
      description: input.description,
    });
    revalidateAll([...paths.expenses, '/finance/cash-bank', '/accounting/journal', '/reports', '/dashboard']);
    return { ok: true, id: entry.id, message: `Transfer posted as ${entry.entryNumber}.` };
  } catch (error) {
    return toState(error);
  }
}


/** Correct a transfer between the company's own accounts (client, 21 Dec). */
export async function correctCashBankTransferAction(entryId: string, payload: string): Promise<DocFormState> {
  try {
    const user = await requirePermission(PERMISSIONS.ACCOUNTING_POST);
    const input = cashBankTransferSchema.parse(parseJson(payload));
    const entry = await correctCashBankTransfer({
      entryId,
      companyId: user.activeCompany.id,
      userId: user.id,
      transferDate: input.transferDate,
      fromAccountId: input.fromAccountId,
      toAccountId: input.toAccountId,
      amount: input.amount,
      receivedAmount: input.receivedAmount,
      reference: input.reference,
      description: input.description,
    });
    revalidateAll([...paths.expenses, '/finance/cash-bank', '/accounting/journal', '/reports', '/dashboard']);
    return { ok: true, id: entry.id, message: `Transfer corrected: ${entry.replaced} replaced by ${entry.entryNumber}.` };
  } catch (error) {
    return toState(error);
  }
}

/**
 * Lend money from one FID company to the other.
 *
 * Needs the right to post in both sets of books, because it writes to both.
 * A user who can only reach one company cannot move money between them.
 */
export async function postIntercompanyLoanAction(payload: string): Promise<DocFormState> {
  try {
    const user = await requirePermission(PERMISSIONS.ACCOUNTING_POST);
    const input = intercompanyLoanSchema.parse(parseJson(payload));

    const reachable = new Set(user.companies.map((c) => c.id));
    if (!reachable.has(input.fromCompanyId) || !reachable.has(input.toCompanyId)) {
      return { ok: false, error: 'You can only record a loan between companies you have access to.' };
    }

    const result = await postIntercompanyLoan({
      fromCompanyId: input.fromCompanyId,
      toCompanyId: input.toCompanyId,
      userId: user.id,
      transferDate: input.transferDate,
      fromAccountId: input.fromAccountId,
      toAccountId: input.toAccountId,
      amount: input.amount,
      exchangeRate: input.exchangeRate,
      receivedAmount: input.receivedAmount,
      fromLoanAccountId: input.fromLoanAccountId,
      toLoanAccountId: input.toLoanAccountId,
      reference: input.reference,
      description: input.description,
    });

    revalidateAll(['/finance/cash-bank', '/accounting/journal', '/reports', '/dashboard', '/finance/expenses']);
    return {
      ok: true,
      id: result.lenderEntry.id,
      message: `Loan posted: ${result.lenderEntry.entryNumber} and ${result.borrowerEntry.entryNumber}.`,
    };
  } catch (error) {
    return toState(error);
  }
}

/**
 * A loan with anybody, in either direction.
 *
 * Distinct from the inter-company screen, which writes to two sets of books.
 * This writes to one: the money moved through a company account and the other
 * side is a ledger in somebody's name.
 */
export async function postLoanAction(payload: string): Promise<DocFormState> {
  try {
    const user = await requirePermission(PERMISSIONS.ACCOUNTING_POST);
    const { clientKey, ...input } = loanSchema.parse(parseJson(payload));

    // One Post is one loan, even if the button is pressed twice.
    const once = await onceForKey(
      { companyId: user.activeCompany.id, userId: user.id, scope: 'LOAN', key: clientKey },
      async () => {
        const result = await postLoan({
          companyId: user.activeCompany.id,
          userId: user.id,
          loanDate: input.loanDate,
          direction: input.direction,
          counterpartyName: input.counterpartyName,
          loanAccountId: input.loanAccountId,
          agentId: input.agentId,
          cashBankAccountId: input.cashBankAccountId,
          currency: input.currency,
          amount: input.amount,
          exchangeRate: input.exchangeRate,
          bankAmount: input.bankAmount,
          reference: input.reference,
          description: input.description,
        });
        return result.entry;
      },
    );

    revalidateAll([
      '/finance/cash-bank',
      '/finance/loans',
      '/accounting/journal',
      '/accounting/chart',
      '/reports',
      '/dashboard',
      '/agents',
      '/ledgers',
    ]);
    if (once.replayed) {
      return { ok: true, id: once.id, message: 'Already posted — this loan was recorded once.' };
    }
    const posted = await prisma.journalEntry.findUniqueOrThrow({
      where: { id: once.id },
      select: { id: true, entryNumber: true, lines: { select: { account: { select: { name: true } } } } },
    });
    const loanLine = posted.lines.find((l) => /loan/i.test(l.account.name)) ?? posted.lines[posted.lines.length - 1];
    return {
      ok: true,
      id: posted.id,
      message: `${businessNumber(posted.entryNumber)} posted to ${loanLine?.account.name ?? 'the loan account'}.`,
    };
  } catch (error) {
    return toState(error);
  }
}

export async function postRevaluationAction(payload: string): Promise<DocFormState> {
  try {
    const user = await requirePermission(PERMISSIONS.ACCOUNTING_POST);
    const input = revaluationSchema.parse(parseJson(payload));

    const { entry } = await postRevaluation({
      companyId: user.activeCompany.id,
      asOf: input.asOf,
      rates: input.rates,
      userId: user.id,
    });

    revalidateAll(['/reports', '/accounting/journal', '/dashboard']);
    return { ok: true, id: entry.id, message: 'Revaluation posted.' };
  } catch (error) {
    return toState(error);
  }
}

// ---------------------------------------------------------------------------
// Overhead allocation (management view; nothing posts to the ledger)
// ---------------------------------------------------------------------------

/**
 * Share a period's general expenses across shipments for management
 * reporting. The expenses stay exactly where they are on the company profit
 * and loss; this records a view beside them.
 */
export async function allocateOverheadsAction(payload: string): Promise<ActionResult<{ shipments: number }>> {
  try {
    const user = await requirePermission(PERMISSIONS.ACCOUNTING_POST);
    const input = allocateOverheadsSchema.parse(parseJson(payload));
    const allocation = await allocateOverheads({
      companyId: user.activeCompany.id,
      userId: user.id,
      from: input.from,
      to: input.to,
      basis: input.basis,
      shipments: input.shipments,
      notes: input.notes,
    });
    revalidatePath('/reports/overhead-allocation');
    revalidatePath('/reports/analytics');
    revalidatePath('/profitability');
    return ok({ shipments: allocation.lines.length });
  } catch (error) {
    return fail(error);
  }
}

/** Withdraw an allocation. The expenses are untouched; only the view goes. */
export async function withdrawOverheadAllocationAction(id: string): Promise<ActionResult<undefined>> {
  try {
    const user = await requirePermission(PERMISSIONS.ACCOUNTING_POST);
    await withdrawOverheadAllocation({ companyId: user.activeCompany.id, id, userId: user.id });
    revalidatePath('/reports/overhead-allocation');
    revalidatePath('/profitability');
    return ok(undefined);
  } catch (error) {
    return fail(error);
  }
}
