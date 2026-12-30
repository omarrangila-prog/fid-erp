import { transaction } from '@/lib/db';
import type { Tx } from '@/lib/db';
import type { CostAllocationMethod } from '@prisma/client';
import type { PaymentMethod } from '@prisma/client';
import { dec, toMoney, convertToUsd, convertFromUsd, type Decimal } from '@/lib/money';
import { ACCOUNT_KEYS, DOC_TYPES } from '@/lib/constants';
import { BusinessRuleError, NotFoundError } from '@/lib/errors';
import { nextReference } from '@/lib/services/numbering';
import { postJournalEntry, reverseJournalEntry, type JournalLineInput } from '@/lib/services/accounting';
import { applyLandedCost } from '@/lib/services/landed-cost';
import { getCompanyContext } from '@/lib/services/company';
import { resolveSubledgerLeg } from '@/lib/services/subledger';
import { writeAudit } from '@/lib/services/audit';
import { resolveTaxCode, computeLineTax, supplierInvoiceIncludesInputTax, supplierGrossPayable } from '@/lib/services/tax';
import { resolveLedgerSettlement } from '@/lib/services/ledger-settlement';
import { isBillLedger } from '@/lib/ledger-sections';

/**
 * ExpenseService — shipment and operating costs.
 *
 * Dubai expenses are normally AED and Morocco's are MAD, while the shipments
 * they belong to are costed in USD. Every expense therefore stores the same
 * three-way currency record as a receipt, and shipment net profit is reduced by
 * the USD equivalent captured at the time of posting.
 *
 * An expense is either paid immediately from a cash/bank account, or booked
 * unpaid to be paid later. Unpaid costs still raise shipment landed cost on
 * the day they are recorded. A named supplier or agent is optional.
 */

export type ExpenseInput = {
  companyId: string;
  expenseDate: Date;
  expenseCategoryId: string;
  shipmentId?: string | null;
  purchaseContractId?: string | null;
  containerId?: string | null;
  batchId?: string | null;
  vendorId?: string | null;
  agentId?: string | null;
  /** Owed to this agent rather than paid now — commission, typically. */
  payableToAgentId?: string | null;
  currency: string;
  amount: string | number;
  rateToUsd: string | number;
  rateLocalPerUsd: string | number;
  cashBankAccountId?: string | null;
  /** Settled at once against this ledger account instead of cash or bank. */
  ledgerAccountId?: string | null;
  /** Or against an agent's account: he paid it out of what he holds. */
  ledgerAgentId?: string | null;
  paymentMethod?: PaymentMethod;
  /** Overrides the category default. Direct shipment costs are capitalised
   *  into landed cost; period costs go straight to the profit and loss. */
  capitaliseToLandedCost?: boolean;
  /**
   * How a cost for the whole order is shared between its coffees: equal per
   * coffee (the default and the client's rule), by weight, or by value.
   */
  allocationMethod?: CostAllocationMethod | null;
  /** Shipment cost or company overhead. Defaults to the category's own kind. */
  kind?: 'SHIPMENT' | 'GENERAL';
  /** Named tax code only. Omitted or empty means no tax — never the company default. */
  taxCodeId?: string | null;
  /** A roasting bill or charge (roasting.ts): part of that batch's cost, never a cost on its own. */
  roastingBatchId?: string | null;
  /** A blend's expense (blending.ts): part of that blend's cost, never a cost on its own. */
  blendBatchId?: string | null;
  reference?: string | null;
  description?: string | null;
  /** The supplier's invoice date, when the cost belongs to another month (a rent bill). Left alone on edit when not given. */
  billDate?: Date | null;
};

function computeExpenseAmounts(input: ExpenseInput & { localCurrency: string }) {
  const currency = input.currency.toUpperCase();
  const amount = toMoney(input.amount);

  if (amount.lessThanOrEqualTo(0)) throw new BusinessRuleError('The expense amount must be greater than zero.');

  const rateToUsd = dec(input.rateToUsd);
  if (currency === 'USD' && !rateToUsd.equals(1)) {
    throw new BusinessRuleError('The USD exchange rate must be exactly 1.');
  }
  if (rateToUsd.lessThanOrEqualTo(0)) throw new BusinessRuleError(`An exchange rate is required for ${currency}.`);
  /*
   * One is not a rate for any currency but the dollar. The entry form falls
   * back to 1 when no rate is on file — so that it looks wrong — and Pakistan's
   * shipment costs were saved that way, every rupee counted as a dollar.
   */
  if (currency !== 'USD' && rateToUsd.equals(1)) {
    throw new BusinessRuleError(`Enter the ${currency} rate: how many ${currency} make 1 USD. 1 is not the rate for ${currency}.`);
  }

  const amountUsd = convertToUsd(amount, rateToUsd, currency);
  // A voucher already in the company's own currency uses its own rate locally.
  const rateLocalPerUsd =
    currency === input.localCurrency.toUpperCase() ? rateToUsd : dec(input.rateLocalPerUsd);
  const amountLocal =
    currency === input.localCurrency.toUpperCase()
      ? amount
      : convertFromUsd(amountUsd, rateLocalPerUsd, input.localCurrency);

  return { currency, amount, rateToUsd, amountUsd, rateLocalPerUsd, amountLocal };
}

async function validateReferences(tx: Tx, input: ExpenseInput) {
  /*
   * Paid now from cash or bank, owed to a supplier, owed to an agent — or
   * simply not paid yet, with nobody named.
   *
   * That last shape is the ordinary one for a shipment cost: the charge is
   * known before anyone has decided whose bill it is. It is booked to Accrued
   * Expenses, an account with no supplier sub-ledger, so no supplier's
   * statement carries a balance it should not and the payables control still
   * agrees with the statements. What is not allowed is two of these at once.
   */
  const settledLedger = input.ledgerAccountId || input.ledgerAgentId;
  const settlements = [input.cashBankAccountId, settledLedger, input.vendorId, input.payableToAgentId].filter(Boolean);

  if (settlements.length > 1) {
    throw new BusinessRuleError(
      'A cost is settled one way only — paid from cash/bank, settled ledger to ledger, owed to a supplier, or owed to an agent. Record the payment separately.',
    );
  }

  // Settled at once against another account in the books: no drawer moves.
  if (settledLedger) {
    await resolveLedgerSettlement(tx, input.companyId, input, input.currency);
  } else if (input.paymentMethod === 'LEDGER_TRANSFER' && input.cashBankAccountId) {
    throw new BusinessRuleError('Choose the ledger account on the other side.');
  }

  if (input.payableToAgentId) {
    const agent = await tx.agent.findFirst({
      where: { id: input.payableToAgentId, companyId: input.companyId },
      select: { id: true, agentName: true, status: true },
    });
    if (!agent) throw new NotFoundError('Agent');
    if (agent.status !== 'ACTIVE') {
      throw new BusinessRuleError(`${agent.agentName} is inactive, so nothing can be booked as owed to them.`);
    }
  }

  const category = await tx.expenseCategory.findFirst({
    where: { id: input.expenseCategoryId, companyId: input.companyId },
    select: { id: true, name: true, glAccountId: true, status: true, capitaliseByDefault: true, kind: true },
  });
  if (!category) throw new NotFoundError('Expense category');
  if (category.status !== 'ACTIVE') throw new BusinessRuleError(`${category.name} is an inactive expense category.`);
  // Roasting charges go to Roasting Work in Progress, which only a roasting batch may move; blending expenses the same.
  if (category.glAccountId && !input.roastingBatchId && !input.blendBatchId) {
    const gl = await tx.account.findUnique({ where: { id: category.glAccountId }, select: { systemKey: true } });
    if (gl?.systemKey === ACCOUNT_KEYS.ROASTING_WIP) {
      throw new BusinessRuleError(`${category.name} are entered on a roasting batch (Inventory → Roasting), where they become part of the roasted coffee's cost.`);
    }
    if (gl?.systemKey === ACCOUNT_KEYS.BLENDING_WIP) {
      throw new BusinessRuleError(`${category.name} are entered on a blend (Inventory → Blend Calculation), where they become part of the blend's cost.`);
    }
  }

  if (input.cashBankAccountId) {
    const account = await tx.cashBankAccount.findFirst({
      where: { id: input.cashBankAccountId, companyId: input.companyId },
      select: { currency: true, name: true, status: true },
    });
    if (!account) throw new NotFoundError('Cash/bank account');
    if (account.status !== 'ACTIVE') throw new BusinessRuleError(`${account.name} is inactive and cannot be used.`);
    if (account.currency.toUpperCase() !== input.currency.toUpperCase()) {
      throw new BusinessRuleError(
        `${account.name} is a ${account.currency} account, so it cannot pay a ${input.currency} expense.`,
      );
    }
  }

  if (input.shipmentId) {
    const shipment = await tx.shipment.findFirst({
      where: { id: input.shipmentId, companyId: input.companyId },
      select: { id: true, purchaseContractId: true },
    });
    if (!shipment) throw new NotFoundError('Shipment');
    input.purchaseContractId = input.purchaseContractId || shipment.purchaseContractId;
  }

  if (input.agentId) {
    const agent = await tx.agent.findFirst({
      where: { id: input.agentId, companyId: input.companyId },
      select: { id: true },
    });
    if (!agent) throw new NotFoundError('Agent');
  }

  /**
   * Naming a shipment is itself the statement that this belongs to a job —
   * a bank charge on one consignment's remittance is a shipment expense even
   * though bank charges are usually overheads. So the shipment wins over the
   * category's own default, and only an explicit `kind` overrides both.
   */
  const kind = input.kind ?? (input.shipmentId ? 'SHIPMENT' : category.kind);

  if ((input.containerId || input.batchId) && !input.shipmentId) {
    throw new BusinessRuleError('A container or batch can only be named on a shipment expense.');
  }
  if (kind === 'GENERAL' && (input.containerId || input.batchId)) {
    throw new BusinessRuleError('A general company expense does not belong to a container or a batch.');
  }

  /*
   * A container or batch may sit on a sister shipment of the same order.
   *
   * One order now holds one shipment per container, so the container a cost
   * belongs to is often not on the shipment the form happened to be opened
   * from. The order is the boundary that matters: a container from another
   * order is refused, one from the same order is accepted and the expense is
   * filed under the shipment that actually carries it.
   */
  if (input.containerId) {
    const container = await tx.container.findFirst({
      where: { id: input.containerId, companyId: input.companyId },
      select: { id: true, shipmentId: true, purchaseContractId: true, containerNumber: true },
    });
    if (!container) throw new NotFoundError('Container');
    if (container.purchaseContractId !== input.purchaseContractId) {
      throw new BusinessRuleError(`${container.containerNumber} does not belong to this order.`);
    }
    if (container.shipmentId) input.shipmentId = container.shipmentId;
  }

  if (input.batchId) {
    const batch = await tx.batch.findFirst({
      where: { id: input.batchId, companyId: input.companyId },
      select: { id: true, shipmentId: true, purchaseContractId: true, containerId: true, batchNumber: true },
    });
    if (!batch) throw new NotFoundError('Batch');
    if (batch.purchaseContractId !== input.purchaseContractId) {
      throw new BusinessRuleError(`${batch.batchNumber} does not belong to this order.`);
    }
    input.shipmentId = batch.shipmentId;
    if (input.containerId && batch.containerId && batch.containerId !== input.containerId) {
      throw new BusinessRuleError(`${batch.batchNumber} is not in that container.`);
    }
    if (!input.containerId && batch.containerId) {
      input.containerId = batch.containerId;
    }
  }

  // A shipment cost has to say which shipment. Without that it cannot reach a
  // job cost report, a landed cost or a profitability figure — it would be an
  // overhead wearing a shipment category's name.
  if (kind === 'SHIPMENT' && !input.shipmentId) {
    throw new BusinessRuleError(
      `${category.name} is a shipment cost, so it has to name the shipment it belongs to. If this is a running cost of the business rather than one consignment, record it as a general company expense instead.`,
    );
  }

  // And the reverse: a general expense that names a shipment would quietly
  // appear on that shipment's cost report while being treated as an overhead.
  if (kind === 'GENERAL' && input.shipmentId) {
    throw new BusinessRuleError(
      'A general company expense does not belong to a shipment. Either clear the shipment, or record it as a shipment expense.',
    );
  }

  const capitalise = kind === 'SHIPMENT' && (input.capitaliseToLandedCost ?? category.capitaliseByDefault);
  if (capitalise && !input.shipmentId) {
    throw new BusinessRuleError(
      `${category.name} is a direct shipment cost, so it must be linked to a job/shipment for its landed cost to be allocated. Either choose a shipment or record it as a period expense.`,
    );
  }

  return { category, capitalise, kind };
}

/**
 * Recoverable tax on a bill.
 *
 * The amount typed is what left cash unless the user named a tax code; the
 * resolver returns no tax for an unnamed code, and that rule lives there for
 * every document rather than being restated here.
 *
 * `amount` stays net of any named tax. A capitalised expense flows into the
 * landed cost of a batch, and reclaimable tax is not a cost of that coffee.
 */
async function resolveExpenseTax(
  tx: Tx,
  input: ExpenseInput,
  amounts: { amount: ReturnType<typeof toMoney>; currency: string; rateToUsd: ReturnType<typeof dec> },
) {
  const none = {
    taxCodeId: null as string | null,
    taxRatePct: dec(0),
    taxAmount: toMoney(0),
    taxAmountUsd: toMoney(0),
  };

  const company = await tx.company.findUniqueOrThrow({
    where: { id: input.companyId },
    select: { taxEnabled: true, country: true },
  });
  let vendorCountry: string | null = null;
  if (input.vendorId) {
    const vendor = await tx.vendor.findFirst({
      where: { id: input.vendorId, companyId: input.companyId },
      select: { country: true },
    });
    vendorCountry = vendor?.country ?? null;
  }
  // A named foreign supplier does not charge the company's VAT/TVA.
  const taxOnInvoice = !input.vendorId || supplierInvoiceIncludesInputTax(vendorCountry, company.country);
  if (!taxOnInvoice) return none;

  const code = await resolveTaxCode(tx, {
    companyId: input.companyId,
    taxEnabled: company.taxEnabled,
    taxCodeId: input.taxCodeId,
    appliesTo: 'PURCHASE',
  });
  if (!code.id) return none;
  const computed = computeLineTax({
    netAmount: amounts.amount,
    ratePct: code.ratePct,
    rateToUsd: amounts.rateToUsd,
    currency: amounts.currency,
  });
  return {
    taxCodeId: code.id,
    taxRatePct: code.ratePct,
    taxAmount: computed.taxAmount,
    taxAmountUsd: computed.taxAmountUsd,
  };
}

export async function createExpense(input: ExpenseInput, userId: string) {
  return transaction((tx) => createExpenseIn(tx, input, userId));
}

/**
 * The body of `createExpense`, for a caller already inside a transaction.
 *
 * Splitting one payment across several categories writes several expenses that
 * must all land or none of them; nesting `transaction()` would open a second
 * connection rather than joining the first, so the caller passes its own `tx`
 * in here instead.
 */
export async function createExpenseIn(tx: Tx, input: ExpenseInput, userId: string) {
  {
    const company = await getCompanyContext(tx, input.companyId);
    const { category, capitalise, kind } = await validateReferences(tx, input);
    const amounts = computeExpenseAmounts({ ...input, localCurrency: company.localCurrency });
    const tax = await resolveExpenseTax(tx, input, amounts);

    const expenseNumber = await nextReference(tx, {
      companyId: input.companyId,
      docType: DOC_TYPES.EXPENSE,
    });

    const expense = await tx.expense.create({
      data: {
        companyId: input.companyId,
        expenseNumber,
        expenseDate: input.expenseDate,
        expenseCategoryId: input.expenseCategoryId,
        shipmentId: input.shipmentId ?? null,
        purchaseContractId: input.purchaseContractId ?? null,
        containerId: input.containerId ?? null,
        batchId: input.batchId ?? null,
        vendorId: input.vendorId ?? null,
        payableToAgentId: input.payableToAgentId ?? null,
        agentId: input.agentId ?? null,
        currency: amounts.currency,
        amount: amounts.amount,
        rateToUsd: amounts.rateToUsd,
        amountUsd: amounts.amountUsd,
        rateLocalPerUsd: amounts.rateLocalPerUsd,
        amountLocal: amounts.amountLocal,
        cashBankAccountId: input.cashBankAccountId ?? null,
        ledgerAccountId: input.ledgerAgentId ? null : (input.ledgerAccountId ?? null),
        ledgerAgentId: input.ledgerAgentId ?? null,
        paymentMethod:
          input.ledgerAccountId || input.ledgerAgentId ? 'LEDGER_TRANSFER' : (input.paymentMethod ?? 'BANK_TRANSFER'),
        capitaliseToLandedCost: capitalise,
        allocationMethod: input.allocationMethod ?? 'BY_WEIGHT',
        kind,
        taxCodeId: tax.taxCodeId,
        taxRatePct: tax.taxRatePct,
        taxAmount: tax.taxAmount,
        taxAmountUsd: tax.taxAmountUsd,
        reference: input.reference ?? null,
        description: input.description ?? null,
        billDate: input.billDate ?? null,
        roastingBatchId: input.roastingBatchId ?? null,
        blendBatchId: input.blendBatchId ?? null,
        status: 'DRAFT',
        createdById: userId,
      },
    });

    await writeAudit(tx, {
      companyId: input.companyId,
      userId,
      action: 'EXPENSE_CREATED',
      entityType: 'Expense',
      entityId: expense.id,
      after: {
        expenseNumber,
        category: category.name,
        amount: amounts.amount,
        currency: amounts.currency,
        capitalised: capitalise,
      },
    });

    return expense;
  }
}

export async function updateExpense(id: string, input: ExpenseInput, userId: string) {
  return transaction(async (tx) => {
    const existing = await tx.expense.findFirst({
      where: { id, companyId: input.companyId },
    });
    if (!existing) throw new NotFoundError('Expense');
    if (existing.status !== 'DRAFT' && existing.status !== 'POSTED') {
      throw new BusinessRuleError('This expense has been deleted, so it can no longer be edited.');
    }
    await assertNotProductionCharge(tx, input.companyId, id);

    /*
     * A posted cost can be corrected in place.
     *
     * The old posting is taken back out of the books first — the landed cost
     * off the batches, the journal mirrored — and the new values are then
     * posted under the same number. The voucher keeps its identity, which is
     * what somebody holding the paper expects, and the ledger keeps both
     * entries so the correction is visible to an auditor. The alternative,
     * which is what this used to force, was to delete the cost and type it
     * again as a new number, and the client has been doing exactly that.
     */
    /*
     * Fixing the wording is not re-posting the cost.
     *
     * Correcting a posted cost takes the old posting out of the books and
     * writes a new one, which is right when a figure changed and wasteful
     * when it did not: the commonest correction by far is a memo or a
     * reference, and putting the whole shipment's landed cost through two
     * full cycles for a typo is how a save came to take twenty seconds and
     * be rolled back on the client.
     *
     * So the posting is only rewritten when something the posting depends on
     * has actually moved. Everything compared here is a value the journal or
     * the landed cost is computed from.
     */
    const ledgerFields = (source: {
      expenseDate: Date;
      expenseCategoryId: string;
      shipmentId: string | null;
      containerId: string | null;
      batchId: string | null;
      vendorId: string | null;
      payableToAgentId: string | null;
      agentId: string | null;
      currency: string;
      amount: unknown;
      rateToUsd: unknown;
      rateLocalPerUsd: unknown;
      taxCodeId: string | null;
      cashBankAccountId: string | null;
      ledgerAccountId: string | null;
      ledgerAgentId: string | null;
      capitaliseToLandedCost: boolean;
      allocationMethod: string | null;
      paymentMethod: string | null;
    }) =>
      [
        source.expenseDate.toISOString().slice(0, 10),
        source.expenseCategoryId,
        // The order behind the shipment is derived from it, not typed, so
        // comparing it would call every re-save a change.
        source.shipmentId ?? '',
        source.containerId ?? '',
        source.batchId ?? '',
        source.vendorId ?? '',
        source.payableToAgentId ?? '',
        source.agentId ?? '',
        source.currency.toUpperCase(),
        dec(source.amount as never).toFixed(4),
        dec(source.rateToUsd as never).toFixed(8),
        dec(source.rateLocalPerUsd as never).toFixed(8),
        source.taxCodeId ?? '',
        source.cashBankAccountId ?? '',
        source.ledgerAccountId ?? '',
        source.ledgerAgentId ?? '',
        String(source.capitaliseToLandedCost),
        // A different sharing puts the cost on different coffee. This reads
        // what is stored, so it keeps saying PER_ITEM for the costs booked
        // before the share moved to the container.
        source.allocationMethod ?? 'PER_ITEM',
        source.paymentMethod ?? '',
      ].join('|');

    const wasPosted = existing.status === 'POSTED';
    const repost =
      wasPosted &&
      ledgerFields(existing) !==
        ledgerFields({
          expenseDate: input.expenseDate,
          expenseCategoryId: input.expenseCategoryId,
          shipmentId: input.shipmentId ?? null,
          containerId: input.containerId ?? null,
          batchId: input.batchId ?? null,
          vendorId: input.vendorId ?? null,
          payableToAgentId: input.payableToAgentId ?? null,
          agentId: input.agentId ?? null,
          currency: input.currency,
          amount: input.amount,
          rateToUsd: input.rateToUsd,
          rateLocalPerUsd: input.rateLocalPerUsd,
          taxCodeId: input.taxCodeId ?? null,
          cashBankAccountId: input.cashBankAccountId ?? null,
          ledgerAccountId: input.ledgerAccountId ?? null,
          ledgerAgentId: input.ledgerAgentId ?? null,
          capitaliseToLandedCost: Boolean(input.capitaliseToLandedCost),
          allocationMethod: input.allocationMethod ?? 'BY_WEIGHT',
          paymentMethod: input.paymentMethod ?? null,
        });

    if (wasPosted && !repost) {
      // Only the words changed, so only the words are written.
      const reworded = await tx.expense.update({
        where: { id },
        data: {
          reference: input.reference ?? null,
          description: input.description ?? null,
          ...(input.billDate !== undefined ? { billDate: input.billDate } : {}),
        },
      });

      await writeAudit(tx, {
        companyId: input.companyId,
        userId,
        action: 'EXPENSE_UPDATED',
        entityType: 'Expense',
        entityId: id,
        before: { description: existing.description, reference: existing.reference },
        after: { description: reworded.description, reference: reworded.reference, posting: 'unchanged' },
      });

      return reworded;
    }

    if (wasPosted) {
      /*
       * A cost already paid by a supplier payment can still be corrected
       * (client, 21 Dec: every shipment expense editable). The payment stays
       * against it, so the cost stays owed to the same supplier, in the same
       * currency, and not below what has been paid; within that, the amount,
       * date, category, shipment, rate and wording all change.
       */
      const settled = await tx.paymentAllocation.findMany({
        where: { expenseId: id, payment: { status: 'POSTED' } },
        select: { amount: true, payment: { select: { paymentNumber: true } } },
      });
      if (settled.length > 0) {
        const paid = settled.reduce((t, a) => t.plus(dec(a.amount)), dec(0));
        const vouchers = [...new Set(settled.map((a) => a.payment.paymentNumber))].join(', ');
        const stillOwed = !input.cashBankAccountId && !input.ledgerAccountId && !input.ledgerAgentId;
        if (!stillOwed || (input.vendorId ?? null) !== existing.vendorId || (input.payableToAgentId ?? null) !== existing.payableToAgentId) {
          throw new BusinessRuleError(
            `This cost has been paid by ${vouchers}, so it stays owed to the same supplier and is not paid a second way. Everything else can be corrected; to change who is paid, delete that payment first.`,
          );
        }
        if (input.currency.toUpperCase() !== existing.currency) {
          throw new BusinessRuleError(`This cost has been paid in ${existing.currency} by ${vouchers}, so its currency cannot change. Delete that payment first.`);
        }
        const company = await getCompanyContext(tx, input.companyId);
        const corrected = computeExpenseAmounts({ ...input, localCurrency: company.localCurrency });
        const correctedTax = await resolveExpenseTax(tx, input, corrected);
        const gross = dec(corrected.amount).plus(dec(correctedTax.taxAmount));
        if (gross.lessThan(paid.minus('0.005'))) {
          throw new BusinessRuleError(
            `${existing.currency} ${paid.toFixed(2)} has already been paid on this cost by ${vouchers}, which is more than the corrected ${existing.currency} ${gross.toFixed(2)}. Correct or delete that payment first.`,
          );
        }
      }
      await unwindPostedExpense(tx, {
        companyId: input.companyId,
        expenseId: id,
        userId,
        reason: `Correction of ${existing.expenseNumber}`,
        asOf: new Date(),
      });
    }

    const company = await getCompanyContext(tx, input.companyId);
    const { capitalise, kind } = await validateReferences(tx, input);
    const amounts = computeExpenseAmounts({ ...input, localCurrency: company.localCurrency });
    const tax = await resolveExpenseTax(tx, input, amounts);

    const expense = await tx.expense.update({
      where: { id },
      data: {
        expenseDate: input.expenseDate,
        expenseCategoryId: input.expenseCategoryId,
        shipmentId: input.shipmentId ?? null,
        purchaseContractId: input.purchaseContractId ?? null,
        containerId: input.containerId ?? null,
        batchId: input.batchId ?? null,
        vendorId: input.vendorId ?? null,
        payableToAgentId: input.payableToAgentId ?? null,
        agentId: input.agentId ?? null,
        currency: amounts.currency,
        amount: amounts.amount,
        rateToUsd: amounts.rateToUsd,
        amountUsd: amounts.amountUsd,
        rateLocalPerUsd: amounts.rateLocalPerUsd,
        amountLocal: amounts.amountLocal,
        cashBankAccountId: input.cashBankAccountId ?? null,
        ledgerAccountId: input.ledgerAgentId ? null : (input.ledgerAccountId ?? null),
        ledgerAgentId: input.ledgerAgentId ?? null,
        paymentMethod:
          input.ledgerAccountId || input.ledgerAgentId ? 'LEDGER_TRANSFER' : (input.paymentMethod ?? 'BANK_TRANSFER'),
        capitaliseToLandedCost: capitalise,
        allocationMethod: input.allocationMethod ?? 'BY_WEIGHT',
        kind,
        taxCodeId: tax.taxCodeId,
        taxRatePct: tax.taxRatePct,
        taxAmount: tax.taxAmount,
        taxAmountUsd: tax.taxAmountUsd,
        reference: input.reference ?? null,
        description: input.description ?? null,
        ...(input.billDate !== undefined ? { billDate: input.billDate } : {}),
        // Its posting has just been taken back out, so it is a draft again
        // for as long as it takes to write the new one.
        ...(wasPosted ? { status: 'DRAFT' as const, reversedAt: null, reversalReason: null } : {}),
      },
    });

    // Back onto the books at the new figures, under the same number.
    const result = wasPosted
      ? await postExpenseIn(tx, { id, companyId: input.companyId, userId })
      : expense;

    await writeAudit(tx, {
      companyId: input.companyId,
      userId,
      action: 'EXPENSE_UPDATED',
      entityType: 'Expense',
      entityId: id,
      before: { amount: existing.amount, currency: existing.currency, status: existing.status },
      after: { amount: expense.amount, currency: expense.currency, status: result.status },
    });

    return result;
  });
}

export async function postExpense(params: { id: string; companyId: string; userId: string }) {
  return transaction((tx) => postExpenseIn(tx, params));
}

/** The body of `postExpense`, for a caller already inside a transaction. */
export async function postExpenseIn(tx: Tx, params: { id: string; companyId: string; userId: string }) {
  {
    const locked = await tx.$queryRaw<Array<{ id: string; status: string }>>`
      SELECT "id", "status"::text FROM expenses
      WHERE "id" = ${params.id} AND "companyId" = ${params.companyId}
      FOR UPDATE
    `;
    if (locked.length === 0) throw new NotFoundError('Expense');
    if (locked[0].status !== 'DRAFT') {
      throw new BusinessRuleError(`This expense is already ${locked[0].status.toLowerCase()} and cannot be posted again.`);
    }

    const expense = await tx.expense.findUniqueOrThrow({
      where: { id: params.id },
      include: {
        expenseCategory: true,
        cashBankAccount: true,
        ledgerAccount: { select: { name: true, agentId: true, type: true, systemKey: true } },
        shipment: { select: { purchaseContract: { select: { contractReference: true } } } },
        vendor: true,
        payableToAgent: { select: { agentName: true } },
      },
    });
    const company = await getCompanyContext(tx, params.companyId);

    // ---------------------------------------------------------------------
    // The credit side: paid from cash/bank, or owed to a supplier.
    // ---------------------------------------------------------------------
    // A local bill (cash, or a supplier in the same tax jurisdiction) is paid
    // gross of tax. A foreign supplier is paid the net — their invoice does
    // not carry the buyer's VAT/TVA.
    const payable = supplierGrossPayable({
      netAmount: expense.amount,
      taxAmount: expense.taxAmount,
      netAmountUsd: expense.amountUsd,
      taxAmountUsd: expense.taxAmountUsd,
      vendorCountry: expense.vendor?.country,
      companyCountry: company.country,
    });
    const grossAmount = expense.vendorId
      ? payable.amount
      : toMoney(dec(expense.amount).plus(expense.taxAmount));
    const grossAmountUsd = expense.vendorId
      ? payable.amountUsd
      : toMoney(dec(expense.amountUsd).plus(expense.taxAmountUsd));

    /*
     * An agent's account may not give up more than he holds — except for his
     * own commission charged to his own account. That is not money taken out
     * of what he holds for someone else: it is what FID owes him, adjusted
     * against what he owes FID, and whatever is left over is simply owed to
     * him (his account goes into credit, shown as "FID owes him"). Refusing it
     * left the client's 3-container commission as two unposted drafts (4 Dec).
     */
    const ownCommission = Boolean(expense.ledgerAgentId && expense.agentId && expense.agentId === expense.ledgerAgentId);
    const ledgerSide =
      !expense.cashBankAccountId && (expense.ledgerAccountId || expense.ledgerAgentId)
        ? await resolveLedgerSettlement(
            tx,
            params.companyId,
            expense,
            expense.currency,
            ownCommission
              ? undefined
              : {
                  amount: grossAmount,
                  rateToUsd: expense.rateToUsd,
                  localCurrency: company.localCurrency,
                },
          )
        : null;

    const creditLine: JournalLineInput = expense.cashBankAccountId
      ? {
          cashBankAccountId: expense.cashBankAccountId,
          direction: 'CREDIT',
          currency: expense.currency,
          amount: grossAmount,
          rateToUsd: expense.rateToUsd,
          description: `Paid from ${expense.cashBankAccount?.name ?? 'cash/bank'}`,
          shipmentId: expense.shipmentId,
        }
      : ledgerSide
      ? {
          // Settled at once against another account: that account is
          // credited, and no cash or bank account moves.
          ...ledgerSide.line,
          direction: 'CREDIT' as const,
          currency: expense.currency,
          amount: grossAmount,
          rateToUsd: expense.rateToUsd,
          // On the biller's own ledger, what the line needs to say is which shipment it was for.
          description:
            expense.ledgerAccount && isBillLedger(expense.ledgerAccount)
              ? [expense.shipment?.purchaseContract?.contractReference ?? 'General expense', expense.reference?.trim()].filter(Boolean).join(' · ')
              : `Settled ledger to ledger through ${ledgerSide.name}`,
          shipmentId: expense.shipmentId,
        }
      : expense.payableToAgent
      ? {
          // A cost of the shipment now; money out of the bank later, when the
          // agent is actually paid and the settlement clears this balance.
          accountKey: ACCOUNT_KEYS.AGENT_COMMISSION_PAYABLE,
          direction: 'CREDIT' as const,
          currency: expense.currency,
          amount: grossAmount,
          rateToUsd: expense.rateToUsd,
          description: `Owed to ${expense.payableToAgent.agentName}`,
          agentId: expense.payableToAgentId,
          shipmentId: expense.shipmentId,
        }
      : expense.vendor
      ? (() => {
          const ap = resolveSubledgerLeg({
            partyCurrency: expense.vendor.primaryCurrency,
            voucherCurrency: expense.currency,
            voucherAmount: grossAmount,
            voucherRateToUsd: expense.rateToUsd,
            voucherAmountUsd: grossAmountUsd,
            localCurrency: company.localCurrency,
            rateLocalPerUsd: expense.rateLocalPerUsd,
            partyLabel: expense.vendor.vendorName,
          });
          return {
            accountKey: ACCOUNT_KEYS.ACCOUNTS_PAYABLE,
            direction: 'CREDIT' as const,
            currency: ap.currency,
            amount: ap.amount,
            rateToUsd: ap.rateToUsd,
            description: `Payable to ${expense.vendor.vendorName}`,
            vendorId: expense.vendorId,
            shipmentId: expense.shipmentId,
          };
        })()
      : {
          // Booked before anyone decided whose bill it is. Cleared later by a
          // payment from cash or bank that names no supplier.
          accountKey: ACCOUNT_KEYS.ACCRUED_EXPENSES,
          direction: 'CREDIT' as const,
          currency: expense.currency,
          amount: grossAmount,
          rateToUsd: expense.rateToUsd,
          description: 'Accrued — not yet paid',
          shipmentId: expense.shipmentId,
        };

    // ---------------------------------------------------------------------
    // The debit side.
    //
    // A direct shipment cost is capitalised into the landed cost of the coffee
    // rather than expensed: it raises the value of stock still on hand, and the
    // share belonging to coffee already sold is trued up straight into cost of
    // goods sold so the ledger keeps agreeing with the profitability report.
    // ---------------------------------------------------------------------
    const debitLines: JournalLineInput[] = [];

    if (dec(expense.taxAmount).greaterThan(0) && (!expense.vendorId || payable.taxOnSupplierInvoice)) {
      debitLines.push({
        accountKey: ACCOUNT_KEYS.VAT_INPUT,
        direction: 'DEBIT',
        currency: expense.currency,
        amount: expense.taxAmount,
        rateToUsd: expense.rateToUsd,
        description: `Input tax on ${expense.expenseNumber}`,
      });
    }

    if (expense.capitaliseToLandedCost && expense.shipmentId) {
      const landed = await applyLandedCost(tx, {
        companyId: params.companyId,
        shipmentId: expense.shipmentId,
        amountUsd: expense.amountUsd,
        reference: expense.expenseNumber,
        containerId: expense.containerId,
        batchId: expense.batchId,
        method: expense.allocationMethod,
      });
      // What went on each batch, so taking the cost back takes exactly that.
      await tx.expenseBatchShare.createMany({
        data: landed.allocations
          .filter((a) => !a.allocatedUsd.isZero())
          .map((a) => ({ expenseId: expense.id, batchId: a.batchId, amountUsd: a.allocatedUsd })),
      });

      // The engine has already split the cost three ways by kilograms. Any
      // rounding residue between the three shares and the voucher stays with
      // the coffee on the shelf, so the entry always sums to what was paid.
      const shelfUsd = toMoney(
        dec(expense.amountUsd).minus(landed.totalTrueUpUsd).minus(landed.totalInTransitUsd),
      );

      if (shelfUsd.greaterThan(0)) {
        debitLines.push({
          accountKey: ACCOUNT_KEYS.INVENTORY,
          direction: 'DEBIT',
          currency: 'USD',
          amount: shelfUsd,
          rateToUsd: 1,
          description: `${expense.expenseCategory.name} capitalised into landed cost`,
          shipmentId: expense.shipmentId,
          purchaseContractId: expense.purchaseContractId,
        });
      }

      if (landed.totalInTransitUsd.greaterThan(0)) {
        debitLines.push({
          accountKey: ACCOUNT_KEYS.INVENTORY_IN_TRANSIT,
          direction: 'DEBIT',
          currency: 'USD',
          amount: landed.totalInTransitUsd,
          rateToUsd: 1,
          description: `${expense.expenseCategory.name} on coffee still in transit`,
          shipmentId: expense.shipmentId,
          purchaseContractId: expense.purchaseContractId,
        });
      }

      if (landed.totalTrueUpUsd.greaterThan(0)) {
        debitLines.push({
          accountKey: ACCOUNT_KEYS.COST_OF_GOODS_SOLD,
          direction: 'DEBIT',
          currency: 'USD',
          amount: landed.totalTrueUpUsd,
          rateToUsd: 1,
          description: `${expense.expenseCategory.name} on coffee already sold`,
          shipmentId: expense.shipmentId,
          purchaseContractId: expense.purchaseContractId,
        });
      }
    } else {
      debitLines.push({
        ...(expense.expenseCategory.glAccountId
          ? { accountId: expense.expenseCategory.glAccountId }
          : { accountKey: ACCOUNT_KEYS.EXPENSE_DEFAULT }),
        direction: 'DEBIT',
        currency: expense.currency,
        amount: expense.amount,
        rateToUsd: expense.rateToUsd,
        description: `${expense.expenseCategory.name} — ${expense.expenseNumber}`,
        shipmentId: expense.shipmentId,
        purchaseContractId: expense.purchaseContractId,
        vendorId: expense.vendorId,
      });
    }

    await postJournalEntry(tx, {
      companyId: params.companyId,
      entryDate: expense.expenseDate,
      description: `Expense ${expense.expenseNumber} — ${expense.expenseCategory.name}`,
      sourceType: 'EXPENSE',
      sourceId: expense.id,
      createdById: params.userId,
      localCurrency: company.localCurrency,
      rateLocalPerUsd: expense.rateLocalPerUsd,
      lines: [...debitLines, creditLine],
    });

    const posted = await tx.expense.update({
      where: { id: expense.id },
      data: { status: 'POSTED', postedAt: new Date() },
    });

    await writeAudit(tx, {
      companyId: params.companyId,
      userId: params.userId,
      action: 'EXPENSE_POSTED',
      entityType: 'Expense',
      entityId: expense.id,
      before: { status: 'DRAFT' },
      after: { status: 'POSTED', amount: expense.amount, currency: expense.currency, amountUsd: expense.amountUsd },
    });

    return posted;
  }
}

/**
 * Take a posted expense back out of the books.
 *
 * The capitalisation is unwound before the journal is mirrored, so the batch
 * landed costs and the ledger move back together rather than one at a time.
 * Used both when a cost is deleted and when a posted one is edited — the
 * difference is what happens next, not what is undone.
 */
async function unwindPostedExpense(
  tx: Tx,
  params: { companyId: string; expenseId: string; userId: string; reason: string; asOf: Date },
) {
  const expense = await tx.expense.findUniqueOrThrow({ where: { id: params.expenseId } });
  /** Where the capitalised cost sits today — on the shelf, at sea, sold. */
  let now: { INVENTORY: Decimal; INVENTORY_IN_TRANSIT: Decimal; COST_OF_GOODS_SOLD: Decimal } | null = null;

  if (expense.capitaliseToLandedCost && expense.shipmentId) {
    /*
     * Off exactly as it went on. A cost spread since this record existed
     * comes back from the batches that carry it, in the amounts they carry;
     * recomputing the split would use today's containers and prices, and a
     * container added or a price corrected since would be charged for a cost
     * it never took. Older costs have no record and unwind as before.
     */
    const shares = await tx.expenseBatchShare.findMany({
      where: { expenseId: expense.id },
      select: { batchId: true, amountUsd: true },
    });
    const landed = await applyLandedCost(tx, {
      companyId: params.companyId,
      shipmentId: expense.shipmentId,
      amountUsd: dec(expense.amountUsd).negated(),
      reference: `${expense.expenseNumber} ${params.reason}`,
      containerId: expense.containerId,
      batchId: expense.batchId,
      method: expense.allocationMethod,
      ...(shares.length
        ? { splits: shares.map((share) => ({ batchId: share.batchId, amountUsd: dec(share.amountUsd).negated() })) }
        : {}),
    });
    await tx.expenseBatchShare.deleteMany({ where: { expenseId: expense.id } });
    const sold = landed.totalTrueUpUsd.negated();
    const atSea = landed.totalInTransitUsd.negated();
    now = {
      COST_OF_GOODS_SOLD: sold,
      INVENTORY_IN_TRANSIT: atSea,
      INVENTORY: toMoney(dec(expense.amountUsd).minus(sold).minus(atSea)),
    };
  }

  // Where the posting put the cost, read before it is mirrored.
  const posting = now
    ? await tx.journalEntry.findFirst({
        where: {
          companyId: params.companyId,
          sourceType: 'EXPENSE',
          sourceId: params.expenseId,
          status: 'POSTED',
          isReversal: false,
          reversedBy: { is: null },
        },
        orderBy: { sourceSeq: 'desc' },
        select: { lines: { select: { debitUsd: true, creditUsd: true, account: { select: { systemKey: true } } } } },
      })
    : null;

  await reverseJournalEntry(tx, {
    companyId: params.companyId,
    sourceType: 'EXPENSE',
    sourceId: params.expenseId,
    createdById: params.userId,
    entryDate: params.asOf,
    reason: params.reason,
  });

  /*
   * The mirror takes the cost back from where it was posted. If coffee has
   * been received or sold since, the goods receipt and the sale have moved
   * part of that cost on — into stock, into cost of sales — and the mirror
   * would leave it there with nothing behind it: stock worth more in the
   * ledger than on the shelf. So the difference is moved from where the
   * cost was posted to where it is now, once, and the three accounts end
   * exactly where the batches say.
   */
  if (now && posting) {
    const keys = ['INVENTORY', 'INVENTORY_IN_TRANSIT', 'COST_OF_GOODS_SOLD'] as const;
    const lines: JournalLineInput[] = [];
    for (const key of keys) {
      const postedThere = posting.lines
        .filter((l) => l.account.systemKey === key)
        .reduce((t, l) => t.plus(dec(l.debitUsd)).minus(dec(l.creditUsd)), dec(0));
      const difference = toMoney(postedThere.minus(now[key]));
      if (difference.isZero()) continue;
      lines.push({
        accountKey: ACCOUNT_KEYS[key],
        direction: difference.greaterThan(0) ? 'DEBIT' : 'CREDIT',
        currency: 'USD',
        amount: difference.abs(),
        rateToUsd: 1,
        description: `${expense.expenseNumber} taken back from where the cost sits now`,
        shipmentId: expense.shipmentId,
        purchaseContractId: expense.purchaseContractId,
      });
    }
    if (lines.length >= 2) {
      const company = await getCompanyContext(tx, params.companyId);
      await postJournalEntry(tx, {
        companyId: params.companyId,
        entryDate: params.asOf,
        description: `${expense.expenseNumber}: cost taken back from stock and sales as they stand`,
        // Its own source, so a later correction of the cost never mistakes
        // this for the cost's posting.
        sourceType: 'LANDED_COST',
        sourceId: expense.id,
        createdById: params.userId,
        localCurrency: company.localCurrency,
        rateLocalPerUsd: expense.rateLocalPerUsd,
        lines,
      });
    }
  }

  return expense;
}

/** A roasting bill or a blend's expense is part of that batch's cost: it changes only through the batch. */
async function assertNotProductionCharge(tx: Tx, companyId: string, expenseId: string) {
  const row = await tx.expense.findFirst({
    where: { id: expenseId, companyId },
    select: { roastingBatch: { select: { roastingNumber: true } }, blendBatch: { select: { name: true } } },
  });
  if (row?.blendBatch) {
    throw new BusinessRuleError(`This is an expense of the blend ${row.blendBatch.name}. It is part of the blend's cost, so change it from the blend (Inventory → Blend Calculation), not here.`);
  }
  if (row?.roastingBatch) {
    throw new BusinessRuleError(
      `This is a charge of roasting batch ${row.roastingBatch.roastingNumber}. It is part of the roasted coffee's cost, so change it from the roasting batch (undo the completion), not here.`,
    );
  }
}

export async function reverseExpense(params: { id: string; companyId: string; userId: string; reason: string }) {
  return transaction(async (tx) => {
    await assertNotProductionCharge(tx, params.companyId, params.id);
    return reverseExpenseIn(tx, params);
  });
}

/** The body of `reverseExpense`, for a caller already inside a transaction (a roasting batch undone, a blend corrected). */
export async function reverseExpenseIn(tx: Tx, params: { id: string; companyId: string; userId: string; reason: string; /** The day the reversal is posted on. Today when not given. */ asOf?: Date }) {
  {
    const locked = await tx.$queryRaw<Array<{ id: string; status: string }>>`
      SELECT "id", "status"::text FROM expenses
      WHERE "id" = ${params.id} AND "companyId" = ${params.companyId}
      FOR UPDATE
    `;
    if (locked.length === 0) throw new NotFoundError('Expense');
    if (locked[0].status !== 'POSTED') throw new BusinessRuleError('Only a posted expense can be reversed.');

    const reversalDate = new Date();
    await unwindPostedExpense(tx, {
      companyId: params.companyId,
      expenseId: params.id,
      userId: params.userId,
      reason: params.reason,
      asOf: params.asOf ?? reversalDate,
    });

    const reversed = await tx.expense.update({
      where: { id: params.id },
      data: { status: 'REVERSED', reversedAt: reversalDate, reversalReason: params.reason },
    });

    await writeAudit(tx, {
      companyId: params.companyId,
      userId: params.userId,
      action: 'EXPENSE_REVERSED',
      entityType: 'Expense',
      entityId: params.id,
      before: { status: 'POSTED' },
      after: { status: 'REVERSED', reason: params.reason },
    });

    return reversed;
  }
}

export async function deleteDraftExpense(params: { id: string; companyId: string; userId: string }) {
  return transaction(async (tx) => {
    const expense = await tx.expense.findFirst({
      where: { id: params.id, companyId: params.companyId },
    });
    if (!expense) throw new NotFoundError('Expense');
    if (expense.status !== 'DRAFT') {
      throw new BusinessRuleError('Only draft expenses can be deleted. Posted expenses must be reversed.');
    }
    await assertNotProductionCharge(tx, params.companyId, params.id);
    await writeAudit(tx, {
      companyId: params.companyId,
      userId: params.userId,
      action: 'EXPENSE_DELETED',
      entityType: 'Expense',
      entityId: expense.id,
      before: { expenseNumber: expense.expenseNumber, amount: expense.amount },
    });
    await tx.expense.delete({ where: { id: params.id } });
  });
}

/*
 * The client's rule of 5 Dec: a shipment cost is carried by every kilogram
 * alike, so the share of it on the coffee sold is the share of the KG sold.
 * An order-wide capitalised cost shared any other way is taken off the
 * batches exactly as it went on and posted again by weight, under the same
 * number; amount, date, payment and accounts are untouched, and the ledger
 * keeps both entries. A cost charged to one container or batch stays there.
 */
export async function reshareExpenseByWeight(params: { companyId: string; expenseId: string; userId: string }) {
  return transaction(async (tx) => {
    const existing = await tx.expense.findFirst({ where: { id: params.expenseId, companyId: params.companyId } });
    if (!existing) throw new NotFoundError('Expense');
    if (existing.status !== 'POSTED' || !existing.capitaliseToLandedCost || !existing.shipmentId || existing.containerId || existing.batchId) {
      return { changed: false as const };
    }
    if (existing.allocationMethod === 'BY_WEIGHT') return { changed: false as const };
    await unwindPostedExpense(tx, {
      companyId: params.companyId,
      expenseId: existing.id,
      userId: params.userId,
      reason: `Shared by weight — ${existing.expenseNumber}`,
      asOf: new Date(),
    });
    await tx.expense.update({
      where: { id: existing.id },
      data: { allocationMethod: 'BY_WEIGHT', status: 'DRAFT', reversedAt: null, reversalReason: null },
    });
    await postExpenseIn(tx, { id: existing.id, companyId: params.companyId, userId: params.userId });
    await writeAudit(tx, {
      companyId: params.companyId,
      userId: params.userId,
      action: 'EXPENSE_RESHARED_BY_WEIGHT',
      entityType: 'Expense',
      entityId: existing.id,
      before: { allocationMethod: existing.allocationMethod ?? 'PER_ITEM' },
      after: { allocationMethod: 'BY_WEIGHT' },
    });
    return { changed: true as const };
  });
}
