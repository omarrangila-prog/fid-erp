import { z } from 'zod';
import {
  currencyCode,
  cuid,
  dateString,
  decimalString,
  optionalCuid,
  optionalDateString,
  optionalDecimalString,
  optionalText,
  requiredText,
  requiredChoice,
} from '@/lib/validation/common';

/** Receipt, payment, expense and cheque schemas. */

/*
 * The bank is optional here and required below only where it is knowable.
 *
 * A cheque the company is holding has been looked at, so its bank is on the
 * paper. One the customer handed to an agent may reach us as a number and a
 * date and nothing more, and refusing to record it for want of a bank name
 * would mean recording no cheque at all.
 */
const chequeDetails = z.object({
  chequeNumber: requiredText('Cheque number', 40),
  chequeDate: dateString('Cheque date'),
  bankName: optionalText(120),
  beneficiary: optionalText(160),
  agentId: optionalCuid,
  notes: optionalText(400),
});

export const receiptSchema = z
  .object({
    /** Issued once when the form opens; a second submit with it returns the first document. */
    clientKey: z.string().regex(/^[A-Za-z0-9-]{8,64}$/).optional(),
    receiptDate: dateString('Receipt date'),
    customerId: cuid,
    currency: currencyCode,
    amount: decimalString('Amount'),
    /** Either a rate or an explicit USD value must be supplied for a non-USD receipt. */
    rateToUsd: optionalDecimalString('Exchange rate'),
    usdEquivalent: optionalDecimalString('USD equivalent'),
    rateLocalPerUsd: decimalString('Local exchange rate'),
    paymentMethod: z.enum(['CASH', 'BANK_TRANSFER', 'CHEQUE', 'AGENT_COLLECTION', 'LEDGER_TRANSFER', 'DISCOUNT']),
    cashBankAccountId: optionalCuid,
    /** The account on the other side, when settled ledger to ledger. */
    ledgerAccountId: optionalCuid,
    /** Or an agent's account. */
    ledgerAgentId: optionalCuid,
    /** Who collected it, when the customer paid an agent rather than the company. */
    agentId: optionalCuid,
    cheque: chequeDetails.nullish(),
    shipmentId: optionalCuid,
    reference: optionalText(120),
    description: optionalText(600),
    allocations: z
      .array(
        z.object({
          salesInvoiceId: cuid,
          amount: decimalString('Allocation'),
          /**
           * What to do with the rest of this invoice when the money falls
           * short of it. Keeping it outstanding is the default and posts
           * nothing extra; the other two write the difference off.
           */
          shortfall: z.enum(['KEEP_OUTSTANDING', 'ROUND_OFF', 'OTHER_ADJUSTMENT']).default('KEEP_OUTSTANDING'),
          /** Required above ROUND_OFF_LIMIT, and always for an other adjustment. */
          writeOffReason: optionalText(300),
        }),
      )
      .default([]),
    /** Ticked by the user: keep what is not applied to an invoice as an advance. */
    keepRemainderAsAdvance: z.boolean().optional(),
    /**
     * What the money over and above the invoices is: held for the customer,
     * or a tip they told us to keep. An advance unless the user says
     * otherwise — money arriving unasked is not the company's income.
     */
    overpayment: z.enum(['ADVANCE', 'TIP']).default('ADVANCE'),
    /** Required above TIP_LIMIT before an overpayment may be taken as income. */
    tipReason: optionalText(300),
  })
  .refine(
    (v) => v.currency === 'USD' || Number(v.rateToUsd) > 0 || Number(v.usdEquivalent) > 0,
    { message: 'Enter either an exchange rate or the USD equivalent.', path: ['rateToUsd'] },
  )
  .refine(
    (v) =>
      v.paymentMethod === 'CHEQUE' ||
      v.paymentMethod === 'AGENT_COLLECTION' ||
      v.paymentMethod === 'LEDGER_TRANSFER' ||
      v.paymentMethod === 'DISCOUNT' ||
      Boolean(v.cashBankAccountId),
    {
      message: 'Choose the cash or bank account the money was received into.',
      path: ['cashBankAccountId'],
    },
  )
  .refine((v) => v.paymentMethod !== 'LEDGER_TRANSFER' || Boolean(v.ledgerAccountId || v.ledgerAgentId), {
    message: 'Choose the ledger account on the other side.',
    path: ['ledgerAccountId'],
  })
  .refine((v) => v.paymentMethod !== 'AGENT_COLLECTION' || Boolean(v.agentId), {
    message: 'Choose the agent who collected this money.',
    path: ['agentId'],
  })
  .refine((v) => v.paymentMethod !== 'CHEQUE' || !v.cheque || Boolean(v.cheque.bankName?.trim()), {
    message: 'Enter the bank this cheque is drawn on.',
    path: ['cheque', 'bankName'],
  });

export const paymentSchema = z
  .object({
    /** Issued once when the form opens; a second submit with it returns the first document. */
    clientKey: z.string().regex(/^[A-Za-z0-9-]{8,64}$/).optional(),
    paymentDate: dateString('Payment date'),
    /** Blank when the payment settles costs that were booked without a supplier. */
    vendorId: optionalCuid,
    currency: currencyCode,
    amount: decimalString('Amount'),
    rateToUsd: decimalString('Exchange rate'),
    rateLocalPerUsd: decimalString('Local exchange rate'),
    paymentMethod: z.enum(['CASH', 'BANK_TRANSFER', 'CHEQUE', 'LEDGER_TRANSFER']),
    cashBankAccountId: optionalCuid,
    /** The account on the other side, when settled ledger to ledger. */
    ledgerAccountId: optionalCuid,
    /** Or an agent's account. */
    ledgerAgentId: optionalCuid,
    cheque: chequeDetails.nullish(),
    shipmentId: optionalCuid,
    reference: optionalText(60),
    description: optionalText(600),
    // A payment settles a purchase contract or a cost billed by the same
    // supplier. One or the other, never both on a line.
    allocations: z
      .array(
        z
          .object({
            purchaseContractId: optionalCuid,
            expenseId: optionalCuid,
            amount: decimalString('Allocation'),
          })
          .refine((a) => Boolean(a.purchaseContractId) !== Boolean(a.expenseId), {
            message: 'Each allocation settles one document.',
            path: ['purchaseContractId'],
          }),
      )
      .default([]),
    /** Ticked by the user: leave what is not put against a cost as an advance. */
    keepRemainderAsAdvance: z.boolean().optional(),
  })
  .refine((v) => v.paymentMethod === 'CHEQUE' || v.paymentMethod === 'LEDGER_TRANSFER' || Boolean(v.cashBankAccountId), {
    message: 'Choose the cash or bank account the money was paid from.',
    path: ['cashBankAccountId'],
  })
  .refine((v) => v.paymentMethod !== 'LEDGER_TRANSFER' || Boolean(v.ledgerAccountId || v.ledgerAgentId), {
    message: 'Choose the ledger account on the other side.',
    path: ['ledgerAccountId'],
  })
  // A cheque the company writes is drawn on a bank the company knows.
  .refine((v) => v.paymentMethod !== 'CHEQUE' || !v.cheque || Boolean(v.cheque.bankName?.trim()), {
    message: 'Enter the bank this cheque is drawn on.',
    path: ['cheque', 'bankName'],
  })
  // Without a supplier there is nothing for money to sit against, so every
  // dirham has to be put against a cost.
  .refine((v) => Boolean(v.vendorId) || v.allocations.length > 0, {
    message: 'Choose a supplier, or put the payment against the cost it settles.',
    path: ['vendorId'],
  });

export const expenseSchema = z.object({
  /** Issued once when the form opens; a second submit with it returns the first document. */
  clientKey: z.string().regex(/^[A-Za-z0-9-]{8,64}$/).optional(),
  expenseDate: dateString('Expense date'),
  expenseCategoryId: cuid,
  shipmentId: optionalCuid,
  purchaseContractId: optionalCuid,
  containerId: optionalCuid,
  batchId: optionalCuid,
  vendorId: optionalCuid,
  agentId: optionalCuid,
  /** Owed to this agent rather than paid now — commission, typically. */
  payableToAgentId: optionalCuid,
  currency: currencyCode,
  amount: decimalString('Amount'),
  rateToUsd: decimalString('Exchange rate'),
  rateLocalPerUsd: decimalString('Local exchange rate'),
  paymentMethod: z.enum(['CASH', 'BANK_TRANSFER', 'CHEQUE', 'LEDGER_TRANSFER']),
  cashBankAccountId: optionalCuid,
  /** Settled at once against this ledger account instead of cash or bank. */
  ledgerAccountId: optionalCuid,
  /** Or against an agent's account. */
  ledgerAgentId: optionalCuid,
  capitaliseToLandedCost: z.coerce.boolean().optional(),
  /** How a cost for the whole order is shared between its coffees. */
  allocationMethod: z.enum(['PER_ITEM', 'PER_CONTAINER', 'BY_WEIGHT', 'BY_VALUE']).optional(),
  kind: z.enum(['SHIPMENT', 'GENERAL']),
  taxCodeId: optionalCuid,
  reference: optionalText(60),
  description: optionalText(600),
});

/**
 * Settling an unpaid cost from the Unpaid Expenses ledger. The user says what
 * happened — cash, a bank, a cheque, or a set-off against a balance the party
 * owes FID — and never which side is debited.
 */
export const settleUnpaidExpenseSchema = z
  .object({
    expenseId: cuid,
    settlementDate: dateString('Settlement date'),
    method: z.enum(['CASH', 'BANK', 'CHEQUE', 'SET_OFF']),
    amount: decimalString('Amount'),
    rateToUsd: decimalString('Exchange rate'),
    rateLocalPerUsd: decimalString('Local exchange rate'),
    cashBankAccountId: optionalCuid,
    cheque: z
      .object({
        chequeNumber: z.string().trim().min(1, 'Enter the cheque number.').max(40),
        chequeDate: dateString('Cheque date'),
        bankName: z.string().trim().min(1, 'Enter the bank the cheque is drawn on.').max(120),
        beneficiary: optionalText(160),
      })
      .nullish(),
    /** A ledger account id, or "agent:<id>" for what an agent holds. */
    setOffAgainst: z.string().trim().max(80).nullish(),
    memo: optionalText(600),
  })
  .refine((v) => v.method === 'SET_OFF' || v.method === 'CHEQUE' || Boolean(v.cashBankAccountId), {
    message: 'Choose the cash or bank account.',
    path: ['cashBankAccountId'],
  })
  .refine((v) => v.method !== 'CHEQUE' || Boolean(v.cheque), {
    message: 'Enter the cheque details.',
    path: ['cheque', 'chequeNumber'],
  })
  .refine((v) => v.method !== 'SET_OFF' || Boolean(v.setOffAgainst), {
    message: 'Choose the balance to set this off against.',
    path: ['setOffAgainst'],
  });

/**
 * One payment spread across several cost categories.
 *
 * Everything that describes the payment — the date, who was paid or is owed,
 * the currency and the rate — is stated once in the header; the lines say what
 * the money was for. Each line becomes an expense in its own right, because in
 * this business two categories on one payment can be treated differently: port
 * charges are capitalised into the coffee, a staff dinner is not, and a single
 * record could not be both.
 */
export const splitExpenseSchema = z.object({
  /** Issued once when the form opens; a second submit with it returns the first document. */
  clientKey: z.string().regex(/^[A-Za-z0-9-]{8,64}$/).optional(),
  expenseDate: dateString('Expense date'),
  kind: z.enum(['SHIPMENT', 'GENERAL']),
  shipmentId: optionalCuid,
  vendorId: optionalCuid,
  agentId: optionalCuid,
  payableToAgentId: optionalCuid,
  currency: currencyCode,
  rateToUsd: decimalString('Exchange rate'),
  rateLocalPerUsd: decimalString('Local exchange rate'),
  paymentMethod: z.enum(['CASH', 'BANK_TRANSFER', 'CHEQUE', 'LEDGER_TRANSFER']),
  cashBankAccountId: optionalCuid,
  /** Settled at once against this ledger account instead of cash or bank. */
  ledgerAccountId: optionalCuid,
  /** Or against an agent's account. */
  ledgerAgentId: optionalCuid,
  reference: optionalText(60),
  lines: z
    .array(
      z.object({
        expenseCategoryId: cuid,
        description: optionalText(600),
        amount: decimalString('Amount'),
        containerId: optionalCuid,
        batchId: optionalCuid,
        taxCodeId: optionalCuid,
      }),
    )
    .min(2, 'A split needs at least two lines. Use the ordinary expense form for a single category.')
    .max(20, 'Twenty lines is the most one payment can be split across.'),
});

/**
 * A loan from one FID company to the other.
 *
 * The rate is the one the person enters — the historical rate the bank used
 * on the day — and the converted amount follows from it. `receivedAmount`
 * says what really landed where the bank credited something else.
 */
export const intercompanyLoanSchema = z
  .object({
    transferDate: dateString('Loan date'),
    fromCompanyId: cuid,
    fromAccountId: cuid,
    toCompanyId: cuid,
    toAccountId: cuid,
    amount: decimalString('Amount'),
    exchangeRate: decimalString('Exchange rate'),
    receivedAmount: optionalDecimalString('Converted amount'),
    /** Where each side carries the debt; blank means the built-in loan account. */
    fromLoanAccountId: optionalCuid,
    toLoanAccountId: optionalCuid,
    reference: optionalText(60),
    description: optionalText(300),
  })
  .refine((v) => v.fromCompanyId !== v.toCompanyId, {
    message: 'A company cannot lend to itself.',
    path: ['toCompanyId'],
  });

/**
 * A loan with anybody — a director, a friend, the other company.
 *
 * The counterparty is a name rather than a party record, because a lender is
 * not a customer or a supplier and forcing them into one of those would put
 * loans into the sales or purchase ledgers. A ledger is opened in their name
 * the first time they lend.
 */
export const loanSchema = z
  .object({
    /** Issued once when the form opens; a second submit with it returns the first document. */
    clientKey: z.string().regex(/^[A-Za-z0-9-]{8,64}$/).optional(),
    loanDate: dateString('Loan date'),
    direction: z.enum(['RECEIVED', 'GIVEN', 'REPAID', 'RECOVERED']),
    counterpartyName: optionalText(120),
    loanAccountId: optionalCuid,
    /** The loan is with one of the company's agents: their own loan account is used. */
    agentId: optionalCuid,
    cashBankAccountId: cuid,
    currency: currencyCode,
    amount: decimalString('Amount'),
    exchangeRate: optionalDecimalString('Exchange rate'),
    bankAmount: optionalDecimalString('Amount received'),
    reference: optionalText(60),
    description: optionalText(300),
  })
  .refine((v) => Boolean(v.counterpartyName?.trim()) || Boolean(v.loanAccountId) || Boolean(v.agentId), {
    message: 'Say who the loan is with.',
    path: ['counterpartyName'],
  });

export const chequeStatusSchema = z.object({
  toStatus: z.enum(['RECEIVED', 'DEPOSITED', 'CLEARED', 'BOUNCED', 'CANCELLED']),
  cashBankAccountId: optionalCuid,
  effectiveDate: optionalDateString,
  reason: optionalText(400),
  notes: optionalText(400),
});

export const journalVoucherSchema = z.object({
  /**
   * Issued once by the form when it opens. A second submit of the same form
   * — a double click, a retry after a slow network — carries the same key
   * and returns the entry already posted rather than posting it again.
   */
  clientKey: z.string().regex(/^[A-Za-z0-9-]{8,64}$/).optional(),
  entryDate: dateString('Entry date'),
  description: requiredText('Memo', 300),
  /** The client's own reference: a bank advice, a file number. Optional. */
  reference: optionalText(80),
  rateLocalPerUsd: decimalString('Local exchange rate'),
  lines: z
    .array(
      z.object({
        accountId: cuid,
        direction: z.enum(['DEBIT', 'CREDIT']),
        currency: currencyCode,
        amount: decimalString('Amount'),
        rateToUsd: decimalString('Exchange rate'),
        description: optionalText(300),
        customerId: optionalCuid,
        vendorId: optionalCuid,
        /** The agent the line belongs to: it then shows on that agent's ledger. */
        agentId: optionalCuid,
        shipmentId: optionalCuid,
      }),
    )
    .min(2, 'A journal voucher needs at least two lines.'),
});

/**
 * Bank to supplier, written from the journal entry screen and posted as the
 * supplier payment it is: against the order or bill it settles, or as an
 * advance when there is none.
 */
export const supplierEntrySchema = z.object({
  clientKey: z.string().regex(/^[A-Za-z0-9-]{8,64}$/),
  entryDate: dateString('Entry date'),
  description: requiredText('Memo', 300),
  reference: optionalText(80),
  vendorId: cuid,
  bankAccountId: cuid,
  bankCurrency: currencyCode,
  bankAmount: decimalString('Bank amount'),
  supplierCurrency: currencyCode,
  supplierAmount: decimalString('Supplier amount'),
  rateToUsd: decimalString('Exchange rate'),
  rateLocalPerUsd: decimalString('Local exchange rate'),
  settles: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('DOCUMENT'), purchaseContractId: optionalCuid, expenseId: optionalCuid }),
    z.object({ kind: z.literal('ADVANCE') }),
  ]),
});

export const revaluationSchema = z.object({
  asOf: dateString('Revaluation date'),
  rates: z.record(z.string(), z.string()),
});

export const cashBankTransferSchema = z
  .object({
    transferDate: dateString('Transfer date'),
    fromAccountId: cuid,
    toAccountId: cuid,
    amount: decimalString('Amount'),
    /** What landed, when the two accounts are in different currencies. */
    receivedAmount: optionalDecimalString('Amount received'),
    reference: optionalText(60),
    description: optionalText(300),
  })
  .refine((value) => value.fromAccountId !== value.toAccountId, {
    message: 'Choose two different accounts.',
    path: ['toAccountId'],
  });

export type ReceiptFormInput = z.infer<typeof receiptSchema>;
export type PaymentFormInput = z.infer<typeof paymentSchema>;
export type ExpenseFormInput = z.infer<typeof expenseSchema>;

/**
 * Money handed over by a collection agent, or commission paid to one.
 *
 * The account is required in both directions and is the only place cash or
 * bank moves in this whole arrangement: the collection itself never touched
 * an account, which is the point of the agent clearing ledger.
 */
export const agentSettlementSchema = z.object({
  /** Issued once when the form opens; a second submit with it returns the first document. */
  clientKey: z.string().regex(/^[A-Za-z0-9-]{8,64}$/).optional(),
  agentId: requiredChoice('Agent'),
  settlementDate: dateString('Date'),
  /**
   * COMMISSION_OFFSET: his commission settled against the customer money he
   * holds — a ledger settlement with no cash or bank, so no account.
   */
  direction: z.enum(['COLLECTION', 'COMMISSION', 'COMMISSION_OFFSET']),
  cashBankAccountId: optionalCuid,
  currency: currencyCode,
  amount: decimalString('Amount'),
  rateToUsd: decimalString('Exchange rate'),
  rateLocalPerUsd: decimalString('Local exchange rate'),
  reference: optionalText(60),
  notes: optionalText(400),
  /**
   * When he hands over more than he was holding, what the extra is. Left
   * unsaid, the excess is refused rather than guessed at.
   */
  excess: z.enum(['LOAN']).nullish(),
}).refine((v) => v.direction === 'COMMISSION_OFFSET' || Boolean(v.cashBankAccountId), {
  message: 'Choose the cash or bank account.',
  path: ['cashBankAccountId'],
});

/** Settling what he owes the company against what the company owes him. */
export const agentOffsetSchema = z.object({
  clientKey: z.string().regex(/^[A-Za-z0-9-]{8,64}$/).optional(),
  agentId: requiredChoice('Agent'),
  date: dateString('Date'),
  amount: decimalString('Amount'),
  reason: requiredText('Reason', 400),
});

export const ledgerAccountSchema = z.object({
  code: requiredText('Account code', 20),
  name: requiredText('Account name', 120),
  type: z.enum(['ASSET', 'LIABILITY', 'EQUITY', 'INCOME', 'EXPENSE']),
  reportGroup: optionalText(40),
  openingAmount: optionalDecimalString('Opening balance', { allowNegative: true }),
  openingDate: optionalDateString,
});

export const ledgerAccountUpdateSchema = z.object({
  code: optionalText(20),
  name: requiredText('Account name', 120),
  reportGroup: optionalText(40),
  /** The heading it sits under; NONE puts it back at the top level. */
  parentId: optionalText(40),
  /** Only an account with nothing posted to it may change type. */
  type: optionalText(20),
});

export const ledgerOpeningSchema = z.object({
  amount: decimalString('Opening balance'),
  asOf: dateString('Opening date'),
  currency: currencyCode,
  rateToUsd: decimalString('Exchange rate'),
  rateLocalPerUsd: decimalString('Local exchange rate'),
});

/**
 * A management allocation of overheads. The dates bound the general expenses
 * being shared; the shipments carry the shares.
 */
export const allocateOverheadsSchema = z.object({
  from: dateString('From date'),
  to: dateString('To date'),
  basis: z.enum(['QUANTITY', 'SALES_VALUE', 'PERCENTAGE', 'EQUAL']),
  shipments: z
    .array(z.object({ shipmentId: cuid, percentage: optionalDecimalString('Percentage') }))
    .min(1, 'Choose at least one shipment.'),
  notes: optionalText(300),
});
