import type { Tx } from '@/lib/db';
import { ownShipmentId } from '@/lib/services/company-scope';
import { transaction } from '@/lib/db';
import { Decimal, dec, toMoney, convertToUsd, convertFromUsd, sum } from '@/lib/money';
import { ACCOUNT_KEYS, DOC_TYPES, ROUND_OFF_LIMIT, TIP_LIMIT } from '@/lib/constants';
import { BusinessRuleError, NotFoundError } from '@/lib/errors';
import { nextReference } from '@/lib/services/numbering';
import { postJournalEntry, reverseJournalEntry } from '@/lib/services/accounting';
import { getCompanyContext } from '@/lib/services/company';
import { customerCurrencyProblem } from '@/lib/company-currencies';
import { resolveSubledgerLeg } from '@/lib/services/subledger';
import type { PaymentMethod } from '@prisma/client';
import { writeAudit } from '@/lib/services/audit';
import { resolveLedgerSettlement } from '@/lib/services/ledger-settlement';
import { isInvoiceOutstanding } from '@/lib/invoice-payment';
import { ensureChartOfAccounts } from '@/lib/services/chart-of-accounts';

/**
 * ReceiptService — money in from customers.
 *
 * This is where the multi-currency rules bite hardest. A Dubai customer owes
 * USD but settles in AED. The receipt permanently records all three views:
 *
 *   amount        AED 100,000.0000   what actually landed in the bank
 *   rateToUsd     3.67800000         the rate agreed on the day
 *   amountUsd     USD  27,188.6895   what the customer's ledger is credited
 *
 * Because the rate lives on the voucher, editing the default rate table
 * tomorrow cannot restate this receipt — the historical ledger is immutable.
 */

export type SettlementShortfall = 'KEEP_OUTSTANDING' | 'ROUND_OFF' | 'OTHER_ADJUSTMENT';

/** What happens to money received beyond the invoices a receipt pays. */
export type ReceiptOverpayment = 'ADVANCE' | 'TIP';

export type ReceiptAllocationInput = {
  salesInvoiceId: string;
  /** Amount in the invoice's own currency. */
  amount: string | number;
  /**
   * What to do with the rest of the invoice when the money falls short of it.
   * Keeping it outstanding is the default and posts nothing extra; the other
   * two write the difference off so the invoice clears exactly.
   */
  shortfall?: SettlementShortfall;
  /** Required above ROUND_OFF_LIMIT, and always for an other adjustment. */
  writeOffReason?: string | null;
};

export type ChequeDetailsInput = {
  chequeNumber: string;
  chequeDate: Date;
  /** Known for a cheque we are holding; often not for one an agent took. */
  bankName?: string | null;
  beneficiary?: string | null;
  agentId?: string | null;
  receivedDate?: Date | null;
  notes?: string | null;
};

export type ReceiptInput = {
  companyId: string;
  receiptDate: Date;
  customerId: string;
  currency: string;
  amount: string | number;
  rateToUsd?: string | number;
  /**
   * The USD value the parties agreed for this specific receipt. Dubai customers
   * settle USD invoices in AED at a rate negotiated per payment, so the user may
   * enter the USD equivalent directly instead of a rate; the rate is then
   * derived from it and stored on the voucher.
   */
  usdEquivalent?: string | number | null;
  rateLocalPerUsd: string | number;
  paymentMethod?: PaymentMethod;
  /** Required for cash and bank transfers; optional until a cheque is deposited. */
  cashBankAccountId?: string | null;
  /** The account on the other side, when the receipt is settled ledger to ledger. */
  ledgerAccountId?: string | null;
  /** Or an agent's account, instead of a ledger account. */
  ledgerAgentId?: string | null;
  /** The collection agent, when the customer paid him rather than the company. */
  agentId?: string | null;
  cheque?: ChequeDetailsInput | null;
  shipmentId?: string | null;
  reference?: string | null;
  description?: string | null;
  allocations?: ReceiptAllocationInput[];
  /**
   * The user's explicit choice to keep money not applied to an invoice on the
   * customer's account as an advance. Without it, a receipt must be applied
   * in full: the difference is never turned into an advance on its own.
   */
  keepRemainderAsAdvance?: boolean;
  /**
   * What the money over and above the invoices is. An advance held for the
   * customer unless the user says they told us to keep it, in which case it
   * is the company's income.
   */
  overpayment?: ReceiptOverpayment;
  /** Required above TIP_LIMIT before an overpayment may be taken as income. */
  tipReason?: string | null;
};

/** Outstanding on one invoice, in the invoice currency and in USD. */
export async function getInvoiceOutstanding(
  tx: Tx,
  invoiceId: string,
): Promise<{ amount: Decimal; amountUsd: Decimal; currency: string }> {
  const invoice = await tx.salesInvoice.findUniqueOrThrow({
    where: { id: invoiceId },
    select: { totalAmount: true, totalAmountUsd: true, currency: true },
  });

  const rows = await tx.$queryRaw<Array<{ amount: string | null; amountUsd: string | null }>>`
    -- Applied, plus any shortfall written off: both cleared the receivable.
    SELECT COALESCE(SUM(ra."amount" + ra."writeOffAmount"), 0)::text AS amount,
           COALESCE(SUM(ra."amountUsd" + ra."writeOffAmountUsd"), 0)::text AS "amountUsd"
    FROM receipt_allocations ra
    JOIN receipts r ON r."id" = ra."receiptId"
    WHERE ra."salesInvoiceId" = ${invoiceId} AND r."status" = 'POSTED'
      AND NOT EXISTS (
        SELECT 1 FROM cheques ch
        WHERE ch."receiptId" = r."id" AND ch.status IN ('BOUNCED', 'CANCELLED')
      )
  `;

  const credits = await tx.$queryRaw<Array<{ amount: string | null; amountUsd: string | null }>>`
    SELECT COALESCE(SUM(cn."totalAmount"), 0)::text AS amount,
           COALESCE(SUM(cn."totalAmountUsd"), 0)::text AS "amountUsd"
    FROM credit_notes cn
    WHERE cn."salesInvoiceId" = ${invoiceId} AND cn."status" = 'POSTED'
  `;

  const settled = dec(rows[0]?.amount ?? 0).plus(credits[0]?.amount ?? 0);
  const settledUsd = dec(rows[0]?.amountUsd ?? 0).plus(credits[0]?.amountUsd ?? 0);

  return {
    amount: toMoney(dec(invoice.totalAmount).minus(settled)),
    amountUsd: toMoney(dec(invoice.totalAmountUsd).minus(settledUsd)),
    currency: invoice.currency,
  };
}

async function buildAllocations(
  tx: Tx,
  params: {
    companyId: string;
    customerId: string;
    receiptAmount: Decimal;
    receiptCurrency: string;
    receiptRateToUsd: Decimal;
    allocations: ReceiptAllocationInput[];
    keepRemainderAsAdvance?: boolean;
    overpayment?: ReceiptOverpayment;
    tipReason?: string | null;
  },
) {
  const rows: Array<{
    salesInvoiceId: string;
    amount: Decimal;
    amountUsd: Decimal;
    currency: string;
    shortfall: SettlementShortfall;
    writeOffAmount: Decimal;
    writeOffAmountUsd: Decimal;
    writeOffReason: string | null;
  }> = [];

  for (const alloc of params.allocations) {
    const invoice = await tx.salesInvoice.findFirst({
      where: { id: alloc.salesInvoiceId, companyId: params.companyId },
      select: { id: true, invoiceNumber: true, customerId: true, status: true, currency: true, rateToUsd: true },
    });
    if (!invoice) throw new NotFoundError('Sales invoice in allocation');
    if (invoice.customerId !== params.customerId) {
      throw new BusinessRuleError(`Invoice ${invoice.invoiceNumber} belongs to a different customer.`);
    }
    if (invoice.status !== 'POSTED') {
      throw new BusinessRuleError(`Invoice ${invoice.invoiceNumber} is not posted and cannot be settled.`);
    }

    const amount = toMoney(alloc.amount);
    if (amount.lessThanOrEqualTo(0)) {
      throw new BusinessRuleError(`Allocation to ${invoice.invoiceNumber} must be greater than zero.`);
    }

    const outstanding = await getInvoiceOutstanding(tx, invoice.id);
    if (amount.greaterThan(outstanding.amount)) {
      throw new BusinessRuleError(
        `Allocation of ${invoice.currency} ${amount.toFixed(2)} exceeds the ${outstanding.amount.toFixed(2)} still outstanding on ${invoice.invoiceNumber}.`,
      );
    }

    // The allocation is converted to USD at the INVOICE's rate so that settling
    // an invoice in full always clears exactly its USD value, leaving no
    // phantom residue caused by a different rate on the receipt.
    const amountUsd = convertToUsd(amount, invoice.rateToUsd, invoice.currency);

    /*
     * The few dirhams between the invoice and the money.
     *
     * A customer settling 112,928 with 112,920 leaves eight dirhams. Keeping
     * them outstanding is the default and the honest answer; the client can
     * instead write them off, and then the invoice clears exactly and the
     * giveaway lands on the profit and loss rather than sitting as a debt
     * nobody will collect. Measured against what was still owed before this
     * receipt, in the invoice's own currency.
     */
    const shortfall = alloc.shortfall ?? 'KEEP_OUTSTANDING';
    const remainder = toMoney(outstanding.amount.minus(amount));
    let writeOffAmount = dec(0);
    let writeOffReason = alloc.writeOffReason?.trim() || null;

    if (shortfall !== 'KEEP_OUTSTANDING') {
      if (!isInvoiceOutstanding(remainder)) {
        throw new BusinessRuleError(
          `Invoice ${invoice.invoiceNumber} is settled in full by this receipt — there is nothing to write off.`,
        );
      }
      writeOffAmount = remainder;
      if (shortfall === 'ROUND_OFF' && remainder.greaterThan(ROUND_OFF_LIMIT) && !writeOffReason) {
        throw new BusinessRuleError(
          `${invoice.currency} ${remainder.toFixed(2)} is more than a rounding difference on ${invoice.invoiceNumber}. Say why it is being written off, or keep it outstanding.`,
        );
      }
      if (shortfall === 'OTHER_ADJUSTMENT' && !writeOffReason) {
        throw new BusinessRuleError(`Say what the ${invoice.currency} ${remainder.toFixed(2)} written off ${invoice.invoiceNumber} is for.`);
      }
    } else {
      // A reason without a write-off is noise on the record.
      writeOffReason = null;
    }

    rows.push({
      salesInvoiceId: invoice.id,
      amount,
      amountUsd,
      currency: invoice.currency,
      shortfall,
      writeOffAmount,
      writeOffAmountUsd: writeOffAmount.isZero() ? dec(0) : convertToUsd(writeOffAmount, invoice.rateToUsd, invoice.currency),
      writeOffReason,
    });
  }

  // Can the money cover what it is put against? Asked in the receipt's own
  // currency. It used to be asked in USD, so a MAD invoice booked at 9.60 and
  // paid in full in MAD on a day the rate was 9.85 was refused — the same
  // dirhams were "worth less" — and the customer could not be marked paid.
  const settledInVoucher = toMoney(
    sum(
      rows.map((r) =>
        r.currency === params.receiptCurrency
          ? r.amount
          : convertFromUsd(r.amountUsd, params.receiptRateToUsd, params.receiptCurrency),
      ),
    ),
  );
  if (settledInVoucher.greaterThan(params.receiptAmount.plus('0.005'))) {
    throw new BusinessRuleError(
      `Allocations total ${params.receiptCurrency} ${settledInVoucher.toFixed(2)} but the receipt is only ${params.receiptCurrency} ${params.receiptAmount.toFixed(2)}.`,
    );
  }

  /*
   * Money received but not applied to an invoice becomes an advance on the
   * customer's account — but only when the user says so.
   *
   * It used to happen on its own. Record Payment opened on Invoice 15 with
   * both "Amount received" and the allocation at the full MAD 126,000; the
   * allocation was lowered to the MAD 80,000 actually paid and the amount was
   * left alone. The receipt then put MAD 126,000 into Cash in Hand and booked
   * MAD 46,000 as an advance nobody had paid, and the customer's ledger read
   * zero while the invoice still showed MAD 46,000 due. An outstanding balance
   * is not a payment; nothing may be invented to clear it.
   */
  const remainder = toMoney(params.receiptAmount.minus(settledInVoucher));
  const asTip = params.overpayment === 'TIP';
  /*
   * The other direction, and the dangerous one: taking a customer's
   * overpayment as the company's own income. It needs the same deliberate
   * tick as an advance, and above TIP_LIMIT a reason, because an
   * overpayment of any size is far more often a mistake or an advance
   * against the next order than a gift.
   */
  if (asTip && remainder.greaterThan(TIP_LIMIT) && !params.tipReason?.trim()) {
    throw new BusinessRuleError(
      `${params.receiptCurrency} ${remainder.toFixed(2)} is more than a rounding to keep as a tip. Say why the customer is giving it, or hold it on their account as an advance.`,
    );
  }
  if (remainder.greaterThan('0.005') && !params.keepRemainderAsAdvance && !asTip) {
    throw new BusinessRuleError(
      rows.length === 0
        ? `This receipt of ${params.receiptCurrency} ${params.receiptAmount.toFixed(2)} is not applied to any invoice. Apply it to the invoices it pays, or choose to keep it on the customer's account as an advance.`
        : `${params.receiptCurrency} ${params.receiptAmount.toFixed(2)} received but only ${params.receiptCurrency} ${settledInVoucher.toFixed(2)} applied to invoices. Enter the amount actually received, or choose to keep the other ${params.receiptCurrency} ${remainder.toFixed(2)} on the customer's account as an advance.`,
    );
  }

  return rows.map((row) => {
    const { currency, ...rest } = row;
    void currency;
    return rest;
  });
}

export function computeReceiptAmounts(input: {
  amount: string | number;
  currency: string;
  rateToUsd?: string | number;
  usdEquivalent?: string | number | null;
  localCurrency: string;
  rateLocalPerUsd: string | number;
}) {
  const currency = input.currency.toUpperCase();
  const amount = toMoney(input.amount);

  if (amount.lessThanOrEqualTo(0)) {
    throw new BusinessRuleError('The receipt amount must be greater than zero.');
  }

  let rateToUsd: Decimal;
  let amountUsd: Decimal;

  const statedUsd =
    input.usdEquivalent === undefined || input.usdEquivalent === null || input.usdEquivalent === ''
      ? null
      : toMoney(input.usdEquivalent);

  if (currency === 'USD') {
    rateToUsd = new Decimal(1);
    amountUsd = amount;
  } else if (statedUsd && statedUsd.greaterThan(0)) {
    // The user stated the USD value for this payment; derive the rate from it
    // so the voucher records exactly what was agreed.
    amountUsd = statedUsd;
    rateToUsd = dec(amount.dividedBy(amountUsd)).toDecimalPlaces(8, Decimal.ROUND_HALF_UP);
  } else {
    rateToUsd = dec(input.rateToUsd ?? 0);
    if (rateToUsd.lessThanOrEqualTo(0)) {
      throw new BusinessRuleError(
        `Enter either an exchange rate or a USD equivalent for this ${currency} receipt.`,
      );
    }
    amountUsd = convertToUsd(amount, rateToUsd, currency);
  }

  // When the voucher is already in the company's own currency, the local rate
  // must be the voucher's own rate — otherwise the local ledger would show a
  // different figure from the cash that actually moved.
  const effectiveLocalRate = currency === input.localCurrency.toUpperCase() ? rateToUsd : dec(input.rateLocalPerUsd);
  const amountLocal =
    currency === input.localCurrency.toUpperCase()
      ? amount
      : convertFromUsd(amountUsd, effectiveLocalRate, input.localCurrency);

  return { currency, amount, rateToUsd, amountUsd, rateLocalPerUsd: effectiveLocalRate, amountLocal };
}

async function assertAccountCurrencyMatches(tx: Tx, companyId: string, cashBankAccountId: string, currency: string) {
  const account = await tx.cashBankAccount.findFirst({
    where: { id: cashBankAccountId, companyId },
    select: { currency: true, name: true, status: true },
  });
  if (!account) throw new NotFoundError('Cash/bank account');
  if (account.status !== 'ACTIVE') {
    throw new BusinessRuleError(`${account.name} is inactive and cannot be used.`);
  }
  if (account.currency.toUpperCase() !== currency.toUpperCase()) {
    throw new BusinessRuleError(
      `${account.name} is a ${account.currency} account, so it cannot receive a ${currency} amount.`,
    );
  }
  return account;
}

/**
 * Cash and bank transfers must name the account the money landed in. A cheque
 * does not: it is an instrument sitting in the drawer until it is deposited, so
 * the bank account is chosen later, when the cheque is banked.
 */
async function validateSettlement(tx: Tx, input: ReceiptInput) {
  const method = input.paymentMethod ?? 'BANK_TRANSFER';

  if (method === 'CHEQUE') {
    if (!input.cheque?.chequeNumber?.trim()) {
      throw new BusinessRuleError('A cheque number is required for a cheque receipt.');
    }
    if (!input.cheque?.bankName?.trim()) {
      throw new BusinessRuleError('The drawee bank is required for a cheque receipt.');
    }
    return method;
  }

  /*
   * An agent collection names an agent, not an account.
   *
   * The customer has paid; the company has not been paid. The money is with
   * the agent until he hands it over, so there is no cash or bank account to
   * choose — asking for one, and crediting it, would state money the company
   * does not have and would leave nothing anywhere saying who is holding it.
   */
  if (method === 'AGENT_COLLECTION') {
    if (!input.agentId) {
      throw new BusinessRuleError('Choose the agent who collected this money.');
    }
    const agent = await tx.agent.findFirst({
      where: { id: input.agentId, companyId: input.companyId },
      select: { id: true, status: true, agentName: true },
    });
    if (!agent) throw new NotFoundError('Agent');
    if (agent.status !== 'ACTIVE') {
      throw new BusinessRuleError(`${agent.agentName} is inactive and cannot collect on the company's behalf.`);
    }
    return method;
  }

  // A discount allowed: no money, no drawer. Its shape is checked by asDiscount.
  if (method === 'DISCOUNT') return method;

  // Settled against another account in the books: no drawer moves.
  if (method === 'LEDGER_TRANSFER') {
    await resolveLedgerSettlement(tx, input.companyId, input, input.currency);
    return method;
  }

  if (!input.cashBankAccountId) {
    throw new BusinessRuleError('Choose the cash or bank account the money was received into.');
  }
  await assertAccountCurrencyMatches(tx, input.companyId, input.cashBankAccountId, input.currency);
  return method;
}

/**
 * A customer discount (client, 9 Dec): an invoice of 601,200 paid with
 * 600,000, the 1,200 left given as a discount. Recorded as its own voucher
 * — no money, no drawer — on one invoice, for no more than is still owed,
 * at the invoice's own rate so it clears exactly the dollars it booked. The
 * journal debits Customer Discounts and credits the customer's receivable.
 */
async function asDiscount(tx: Tx, input: ReceiptInput): Promise<ReceiptInput> {
  const allocations = input.allocations ?? [];
  if (allocations.length !== 1) {
    throw new BusinessRuleError('A customer discount is given on one invoice at a time. Choose the invoice it is for.');
  }
  const [alloc] = allocations;
  const invoice = await tx.salesInvoice.findFirst({
    where: { id: alloc.salesInvoiceId, companyId: input.companyId },
    select: { invoiceNumber: true, currency: true, rateToUsd: true, rateLocalPerUsd: true },
  });
  if (!invoice) throw new NotFoundError('Sales invoice');
  if (invoice.currency !== input.currency) {
    throw new BusinessRuleError(`${invoice.invoiceNumber} is in ${invoice.currency}; give the discount in ${invoice.currency}.`);
  }
  const amount = toMoney(input.amount);
  if (!toMoney(alloc.amount).equals(amount)) {
    throw new BusinessRuleError('The discount must be applied in full to the invoice it is for.');
  }
  return {
    ...input,
    amount: amount.toString(),
    rateToUsd: invoice.rateToUsd.toString(),
    rateLocalPerUsd: invoice.rateLocalPerUsd.toString(),
    usdEquivalent: null,
    cashBankAccountId: null,
    ledgerAccountId: null,
    ledgerAgentId: null,
    agentId: null,
    cheque: null,
    allocations: [{ salesInvoiceId: alloc.salesInvoiceId, amount: amount.toString(), shortfall: 'KEEP_OUTSTANDING' }],
    keepRemainderAsAdvance: false,
    overpayment: 'ADVANCE',
    tipReason: null,
  };
}

/** Customer Discounts, opened on first use for a company set up before it existed. */
async function ensureCustomerDiscountsAccount(tx: Tx, companyId: string) {
  const found = await tx.account.findFirst({ where: { companyId, systemKey: ACCOUNT_KEYS.CUSTOMER_DISCOUNTS }, select: { id: true } });
  if (!found) await ensureChartOfAccounts(tx, companyId);
}

async function lockSalesInvoices(tx: Tx, invoiceIds: string[]) {
  for (const id of [...new Set(invoiceIds)].sort()) {
    await tx.$queryRaw`SELECT "id" FROM sales_invoices WHERE "id" = ${id} FOR UPDATE`;
  }
}

async function cancelLinkedCheque(tx: Tx, params: { receiptId?: string; paymentId?: string; userId: string }) {
  const existing = await tx.cheque.findFirst({
    where: params.receiptId ? { receiptId: params.receiptId } : { paymentId: params.paymentId },
  });
  if (!existing) return;
  if (existing.status === 'CLEARED' || existing.status === 'CANCELLED') return;
  if (existing.status !== 'RECEIVED' && existing.status !== 'DEPOSITED' && existing.status !== 'BOUNCED') return;

  await tx.cheque.update({
    where: { id: existing.id },
    data: { status: 'CANCELLED' },
  });
  await tx.chequeStatusHistory.create({
    data: {
      chequeId: existing.id,
      fromStatus: existing.status,
      toStatus: 'CANCELLED',
      changedById: params.userId,
      notes: 'Cancelled with the reversed voucher — the journal already unwound Cheques on Hand.',
    },
  });
}

async function syncDraftCheque(
  tx: Tx,
  params: {
    companyId: string;
    receiptId: string;
    customerId: string;
    userId: string;
    method: PaymentMethod;
    /** The agent on the receipt, when he is the one who collected. */
    agentId: string | null;
    cheque: ChequeDetailsInput | null | undefined;
    amounts: {
      amount: Decimal;
      currency: string;
      rateToUsd: Decimal;
      amountUsd: Decimal;
      rateLocalPerUsd: Decimal;
      amountLocal: Decimal;
    };
    cashBankAccountId: string | null;
    receiptDate: Date;
  },
) {
  const existing = await tx.cheque.findFirst({ where: { receiptId: params.receiptId } });

  /*
   * A cheque the agent is holding is still a cheque.
   *
   * The customer hands the agent a cheque in the agent's name; it has a
   * number, a date, a bank and a life of its own, and it can bounce. Recording
   * the collection without recording the instrument lost all of that — there
   * was nothing to mark pending, cleared or bounced, and no way to answer
   * "which cheque was that?". The money still sits in agent clearing rather
   * than in cheques on hand, because it is the agent who is holding it.
   */
  const carriesCheque = params.method === 'CHEQUE' || params.method === 'AGENT_COLLECTION';

  if (!carriesCheque) {
    if (existing && existing.status === 'RECEIVED') {
      await tx.cheque.delete({ where: { id: existing.id } });
    }
    return;
  }

  // An agent collection need not be by cheque — he may have taken cash.
  if (!params.cheque) {
    if (existing && existing.status === 'RECEIVED') {
      await tx.cheque.delete({ where: { id: existing.id } });
    } else if (existing && existing.status !== 'CANCELLED') {
      // The paper is with the bank. Saying the money came another way would
      // leave a cheque in hand that the receipt no longer accounts for.
      throw new BusinessRuleError(
        `This receipt's cheque has been ${existing.status.toLowerCase()}, so it cannot be changed to another way of paying. ` +
          `Deal with the cheque from Cheques first.`,
      );
    }
    return;
  }

  const data = {
    chequeNumber: params.cheque.chequeNumber.trim(),
    chequeDate: params.cheque.chequeDate,
    bankName: params.cheque.bankName?.trim() || null,
    amount: params.amounts.amount,
    currency: params.amounts.currency,
    rateToUsd: params.amounts.rateToUsd,
    amountUsd: params.amounts.amountUsd,
    rateLocalPerUsd: params.amounts.rateLocalPerUsd,
    amountLocal: params.amounts.amountLocal,
    beneficiary: params.cheque.beneficiary ?? null,
    customerId: params.customerId,
    // Who is holding the paper. On an agent collection it is the agent on
    // the receipt, which is the one the accounting already debits.
    agentId: params.agentId ?? params.cheque.agentId ?? null,
    // An agent's cheque has no bank of ours behind it yet: the money reaches
    // us when he settles, not when the cheque clears.
    cashBankAccountId: params.method === 'AGENT_COLLECTION' ? null : params.cashBankAccountId,
    receivedDate: params.cheque.receivedDate ?? params.receiptDate,
    notes: params.cheque.notes ?? null,
  };

  if (existing) {
    if (existing.status !== 'RECEIVED') {
      /*
       * A cheque that has been banked or cleared is a fact about the bank,
       * not a field on a form, so it cannot be rewritten. That is no reason
       * to refuse the rest of the correction: fixing the memo on a receipt
       * whose cheque cleared last week changes nothing about the cheque.
       * So this refuses only what is actually being changed.
       */
      const changed = (
        [
          ['cheque number', data.chequeNumber, existing.chequeNumber],
          ['cheque date', data.chequeDate.toISOString().slice(0, 10), existing.chequeDate.toISOString().slice(0, 10)],
          ['bank', data.bankName, existing.bankName],
          ['amount', toMoney(data.amount).toFixed(2), toMoney(existing.amount).toFixed(2)],
          ['currency', data.currency, existing.currency],
          ['beneficiary', data.beneficiary, existing.beneficiary],
        ] as Array<[string, string | null, string | null]>
      )
        .filter(([, next, was]) => (next ?? '') !== (was ?? ''))
        .map(([what]) => what);

      if (changed.length > 0) {
        throw new BusinessRuleError(
          `This receipt's cheque has been ${existing.status.toLowerCase()}, so its ${changed.join(', ')} can no longer be changed. ` +
            `Correct the cheque itself from Cheques, or delete this receipt and record it again.`,
        );
      }
      return;
    }
    await tx.cheque.update({ where: { id: existing.id }, data });
    return;
  }

  await tx.cheque.create({
    data: {
      companyId: params.companyId,
      direction: 'INBOUND',
      receiptId: params.receiptId,
      status: 'RECEIVED',
      createdById: params.userId,
      statusHistory: {
        create: { fromStatus: null, toStatus: 'RECEIVED', changedById: params.userId, notes: 'Cheque received' },
      },
      ...data,
    },
  });
}

export async function createReceipt(input: ReceiptInput, userId: string) {
  return transaction((tx) => createReceiptIn(tx, input, userId));
}

/**
 * The body of createReceipt, for a caller that is already inside a
 * transaction — a cash sale raises its receipt in the same transaction as
 * the invoice, so the two post together or not at all.
 */
export async function createReceiptIn(tx: Tx, input: ReceiptInput, userId: string) {
  const company = await getCompanyContext(tx, input.companyId);
  const customer = await tx.customer.findFirst({
    where: { id: input.customerId, companyId: input.companyId },
    select: { id: true, customerName: true },
  });
  if (!customer) throw new NotFoundError('Customer');
  const currencyProblem = customerCurrencyProblem(company.localCurrency, input.currency);
  if (currencyProblem) throw new BusinessRuleError(currencyProblem);

  const method = await validateSettlement(tx, input);

  if (method === 'DISCOUNT') input = await asDiscount(tx, input);

  const amounts = computeReceiptAmounts({ ...input, localCurrency: company.localCurrency });
  const allocations = await buildAllocations(tx, {
    companyId: input.companyId,
    customerId: input.customerId,
    receiptAmount: amounts.amount,
    receiptCurrency: amounts.currency,
    receiptRateToUsd: amounts.rateToUsd,
    allocations: input.allocations ?? [],
    keepRemainderAsAdvance: input.keepRemainderAsAdvance,
    overpayment: input.overpayment,
    tipReason: input.tipReason,
  });

  const receiptNumber = await nextReference(tx, {
    companyId: input.companyId,
    docType: DOC_TYPES.RECEIPT,
  });

  const receipt = await tx.receipt.create({
    data: {
      companyId: input.companyId,
      receiptNumber,
      receiptDate: input.receiptDate,
      customerId: input.customerId,
      currency: amounts.currency,
      amount: amounts.amount,
      rateToUsd: amounts.rateToUsd,
      amountUsd: amounts.amountUsd,
      rateLocalPerUsd: amounts.rateLocalPerUsd,
      amountLocal: amounts.amountLocal,
      cashBankAccountId: method === 'LEDGER_TRANSFER' || method === 'DISCOUNT' ? null : (input.cashBankAccountId ?? null),
      ledgerAccountId: method === 'LEDGER_TRANSFER' && !input.ledgerAgentId ? (input.ledgerAccountId ?? null) : null,
      ledgerAgentId: method === 'LEDGER_TRANSFER' ? (input.ledgerAgentId ?? null) : null,
      agentId: input.agentId ?? null,
      paymentMethod: method,
      shipmentId: await ownShipmentId(tx, input.companyId, input.shipmentId),
      reference: input.reference ?? null,
      description: input.description ?? null,
      overpayment: input.overpayment ?? 'ADVANCE',
      tipReason: input.overpayment === 'TIP' ? (input.tipReason?.trim() || null) : null,
      status: 'DRAFT',
      createdById: userId,
      allocations: { create: allocations },
    },
    include: { allocations: true },
  });

  await syncDraftCheque(tx, {
    companyId: input.companyId,
    receiptId: receipt.id,
    customerId: input.customerId,
    userId,
    method,
    agentId: input.agentId ?? null,
    cheque: input.cheque,
    amounts,
    cashBankAccountId: input.cashBankAccountId ?? null,
    receiptDate: input.receiptDate,
  });

  await writeAudit(tx, {
    companyId: input.companyId,
    userId,
    action: 'RECEIPT_CREATED',
    entityType: 'Receipt',
    entityId: receipt.id,
    after: {
      receiptNumber,
      customer: customer.customerName,
      amount: amounts.amount,
      currency: amounts.currency,
      rateToUsd: amounts.rateToUsd,
      amountUsd: amounts.amountUsd,
    },
  });

  return receipt;
}

export async function updateReceipt(id: string, input: ReceiptInput, userId: string) {
  return transaction(async (tx) => {
    const existing = await tx.receipt.findFirst({ where: { id, companyId: input.companyId } });
    if (!existing) throw new NotFoundError('Receipt');
    if (existing.status !== 'DRAFT' && existing.status !== 'POSTED') {
      throw new BusinessRuleError('This receipt has been deleted, so it can no longer be edited.');
    }
    const currencyProblem = customerCurrencyProblem(
      (await getCompanyContext(tx, input.companyId)).localCurrency,
      input.currency,
      existing.currency,
    );
    if (currencyProblem) throw new BusinessRuleError(currencyProblem);

    /*
     * A posted receipt is corrected in place, like a cost and like an invoice.
     *
     * The old posting comes back out of the books first — the journal
     * mirrored, the cheque cancelled, the invoices it settled outstanding
     * again — and the new figures go back on under the same receipt number.
     * The paper in somebody's hand still matches the system, and the ledger
     * keeps both entries so an auditor can see what was changed.
     */
    const wasPosted = existing.status === 'POSTED';
    if (wasPosted) {
      await reverseJournalEntry(tx, {
        companyId: input.companyId,
        sourceType: 'RECEIPT',
        sourceId: id,
        createdById: userId,
        entryDate: new Date(),
        reason: `Correction of ${existing.receiptNumber}`,
      });
      /*
       * The cheque is left where it is. A correction is not a cancellation:
       * cancelling the paper and writing it again is what happens when a
       * receipt is deleted, and doing it here left a corrected receipt
       * pointing at a cancelled cheque — which the receivables sub-ledger
       * stopped counting while the journal still did, so the two disagreed
       * by the amount of the cheque.
       *
       * Rewriting the instrument is handled below, where a cheque that has
       * already been banked refuses only the fields that would change.
       */
      await tx.receipt.update({ where: { id }, data: { status: 'DRAFT' } });
    }

    const company = await getCompanyContext(tx, input.companyId);
    const method = await validateSettlement(tx, input);
    if (method === 'DISCOUNT') input = await asDiscount(tx, input);

    const amounts = computeReceiptAmounts({ ...input, localCurrency: company.localCurrency });
    const allocations = await buildAllocations(tx, {
      companyId: input.companyId,
      customerId: input.customerId,
      receiptAmount: amounts.amount,
      receiptCurrency: amounts.currency,
      receiptRateToUsd: amounts.rateToUsd,
      allocations: input.allocations ?? [],
      keepRemainderAsAdvance: input.keepRemainderAsAdvance,
      overpayment: input.overpayment,
      tipReason: input.tipReason,
    });

    await tx.receiptAllocation.deleteMany({ where: { receiptId: id } });

    const receipt = await tx.receipt.update({
      where: { id },
      data: {
        receiptDate: input.receiptDate,
        customerId: input.customerId,
        currency: amounts.currency,
        amount: amounts.amount,
        rateToUsd: amounts.rateToUsd,
        amountUsd: amounts.amountUsd,
        rateLocalPerUsd: amounts.rateLocalPerUsd,
        amountLocal: amounts.amountLocal,
        cashBankAccountId: method === 'LEDGER_TRANSFER' || method === 'DISCOUNT' ? null : (input.cashBankAccountId ?? null),
        ledgerAccountId: method === 'LEDGER_TRANSFER' && !input.ledgerAgentId ? (input.ledgerAccountId ?? null) : null,
        ledgerAgentId: method === 'LEDGER_TRANSFER' ? (input.ledgerAgentId ?? null) : null,
        agentId: input.agentId ?? null,
        paymentMethod: method,
        shipmentId: await ownShipmentId(tx, input.companyId, input.shipmentId),
        reference: input.reference ?? null,
        description: input.description ?? null,
        overpayment: input.overpayment ?? 'ADVANCE',
        tipReason: input.overpayment === 'TIP' ? (input.tipReason?.trim() || null) : null,
        allocations: { create: allocations },
      },
      include: { allocations: true },
    });

    await syncDraftCheque(tx, {
      companyId: input.companyId,
      receiptId: id,
      customerId: input.customerId,
      userId,
      method,
      agentId: input.agentId ?? null,
      cheque: input.cheque,
      amounts,
      cashBankAccountId: input.cashBankAccountId ?? null,
      receiptDate: input.receiptDate,
    });

    await writeAudit(tx, {
      companyId: input.companyId,
      userId,
      action: 'RECEIPT_UPDATED',
      entityType: 'Receipt',
      entityId: id,
      before: { amount: existing.amount, currency: existing.currency, rateToUsd: existing.rateToUsd, status: existing.status },
      after: { amount: receipt.amount, currency: receipt.currency, rateToUsd: receipt.rateToUsd },
    });

    if (!wasPosted) return receipt;

    await postReceiptIn(tx, { id, companyId: input.companyId, userId });
    // The receipt was posted before it was corrected, and it is the same
    // receipt: the day it first reached the books is the day it belongs to.
    return tx.receipt.update({
      where: { id },
      data: { postedAt: existing.postedAt },
      include: { allocations: true },
    });
  });
}

export async function postReceipt(params: { id: string; companyId: string; userId: string }) {
  return transaction((tx) => postReceiptIn(tx, params));
}

/** The body of postReceipt, for a caller already inside a transaction. */
export async function postReceiptIn(tx: Tx, params: { id: string; companyId: string; userId: string }) {
  const locked = await tx.$queryRaw<Array<{ id: string; status: string }>>`
    SELECT "id", "status"::text FROM receipts
    WHERE "id" = ${params.id} AND "companyId" = ${params.companyId}
    FOR UPDATE
  `;
  if (locked.length === 0) throw new NotFoundError('Receipt');
  if (locked[0].status !== 'DRAFT') {
    throw new BusinessRuleError(`This receipt is already ${locked[0].status.toLowerCase()} and cannot be posted again.`);
  }

  const receipt = await tx.receipt.findUniqueOrThrow({
    where: { id: params.id },
    include: {
      customer: true,
      cashBankAccount: true,
      ledgerAccount: { select: { name: true, agentId: true } },
      agent: { select: { agentName: true } },
      allocations: { include: { salesInvoice: true } },
    },
  });

  // A cheque is held, not banked; an agent collection is held by the agent.
  // Neither names an account, and neither should.
  const needsAccount =
    receipt.paymentMethod !== 'CHEQUE' &&
    receipt.paymentMethod !== 'AGENT_COLLECTION' &&
    receipt.paymentMethod !== 'LEDGER_TRANSFER' &&
    receipt.paymentMethod !== 'DISCOUNT';
  if (needsAccount && !receipt.cashBankAccountId) {
    throw new BusinessRuleError('This receipt has no cash or bank account and cannot be posted.');
  }
  // Debiting the other side: an agent's account may take any amount here.
  const ledgerSide =
    receipt.paymentMethod === 'LEDGER_TRANSFER'
      ? await resolveLedgerSettlement(tx, params.companyId, receipt, receipt.currency)
      : null;
  if (receipt.paymentMethod === 'AGENT_COLLECTION' && !receipt.agentId) {
    throw new BusinessRuleError('This receipt was collected by an agent, but no agent is named on it.');
  }
  const company = await getCompanyContext(tx, params.companyId);
  if (receipt.paymentMethod === 'DISCOUNT' || receipt.allocations.some((a) => a.shortfall === 'ROUND_OFF')) {
    await ensureCustomerDiscountsAccount(tx, params.companyId);
  }

  await lockSalesInvoices(tx, receipt.allocations.map((alloc) => alloc.salesInvoiceId));

  // Re-validate allocations under the lock: an invoice may have been settled
  // by another receipt while this one sat in draft.
  for (const alloc of receipt.allocations) {
    const outstanding = await getInvoiceOutstanding(tx, alloc.salesInvoiceId);
    if (dec(alloc.amount).greaterThan(outstanding.amount)) {
      throw new BusinessRuleError(
        `Invoice ${alloc.salesInvoice.invoiceNumber} now has only ${outstanding.currency} ${outstanding.amount.toFixed(2)} outstanding, which is less than the ${dec(alloc.amount).toFixed(2)} allocated here.`,
      );
    }
  }

  // Each invoice is cleared at the value it was booked at — in USD and in the
  // company's own currency — so settling an invoice in full always clears it
  // exactly, whatever today's rate says the money is worth. The difference
  // between that and the money line is a realised exchange gain or loss,
  // which the posting engine books on its own.
  //
  // This replaces a split done in USD, which for a MAD customer paying a MAD
  // invoice on a day the rate had moved credited part of the dirhams to
  // "Customer Advances" and left the rest of the invoice showing as owed.
  // The customer's ledger is kept in one currency — theirs — so the line is
  // stated in that currency at the invoice's own rate, exactly as the invoice
  // was when it was raised. Same rule as the accrual, same rule everywhere.
  const localCode = company.localCurrency.toUpperCase();
  const settlementLines = receipt.allocations.map((allocation) => {
    const invoice = allocation.salesInvoice;
    const bookedUsd = toMoney(allocation.amountUsd);
    const bookedLocal =
      invoice.currency === localCode
        ? toMoney(allocation.amount)
        : convertFromUsd(bookedUsd, invoice.rateLocalPerUsd, localCode);
    const leg = resolveSubledgerLeg({
      partyCurrency: receipt.customer.primaryCurrency,
      voucherCurrency: invoice.currency,
      voucherAmount: toMoney(allocation.amount),
      voucherRateToUsd: invoice.rateToUsd,
      voucherAmountUsd: bookedUsd,
      localCurrency: company.localCurrency,
      rateLocalPerUsd: invoice.rateLocalPerUsd,
      partyLabel: receipt.customer.customerName,
    });
    return {
      accountKey: ACCOUNT_KEYS.ACCOUNTS_RECEIVABLE,
      direction: 'CREDIT' as const,
      currency: leg.currency,
      amount: leg.amount,
      rateToUsd: leg.rateToUsd,
      bookedUsd,
      bookedLocal,
      description: receipt.paymentMethod === 'DISCOUNT' ? `Customer discount on ${invoice.invoiceNumber}` : `Settles ${invoice.invoiceNumber}`,
      customerId: receipt.customerId,
      salesInvoiceId: invoice.id,
      shipmentId: receipt.shipmentId,
    };
  });

  // Money that has not been put against an invoice is not a settlement — it
  // is an advance the company owes the customer until it is allocated. Left
  // on Accounts Receivable it would show as a negative debtor, which is both
  // wrong on the balance sheet and invisible as a liability. Measured in the
  // receipt's own currency: dirhams received less dirhams applied.
  const settledInVoucher = toMoney(
    sum(
      receipt.allocations.map((allocation) =>
        allocation.salesInvoice.currency === receipt.currency
          ? dec(allocation.amount)
          : convertFromUsd(allocation.amountUsd, receipt.rateToUsd, receipt.currency),
      ),
    ),
  );
  const unallocated = toMoney(dec(receipt.amount).minus(settledInVoucher));
  const hasAdvance = unallocated.greaterThan('0.005');
  // The customer paid over the invoice and told us to keep it: income, not a
  // liability. The money itself is already in the cash or bank leg either
  // way — all that differs is what the other side of it is called.
  const isTip = receipt.overpayment === 'TIP';

  const advanceLines = hasAdvance
    ? (() => {
        const advance = resolveSubledgerLeg({
          partyCurrency: receipt.customer.primaryCurrency,
          voucherCurrency: receipt.currency,
          voucherAmount: unallocated,
          voucherRateToUsd: receipt.rateToUsd,
          voucherAmountUsd: convertToUsd(unallocated, receipt.rateToUsd, receipt.currency),
          localCurrency: company.localCurrency,
          rateLocalPerUsd: receipt.rateLocalPerUsd,
          partyLabel: receipt.customer.customerName,
        });
        if (isTip) {
          const wording = `Tip from ${receipt.customer.customerName}`;
          return [
            {
              // Not a customer leg: a tip is not owed back, so it must not
              // land on the customer's sub-ledger and read as a balance.
              accountKey: ACCOUNT_KEYS.TIPS_RECEIVED,
              direction: 'CREDIT' as const,
              currency: receipt.currency,
              amount: unallocated,
              rateToUsd: receipt.rateToUsd,
              description: receipt.tipReason ? `${wording} — ${receipt.tipReason}` : wording,
              shipmentId: receipt.shipmentId,
            },
          ];
        }
        return [
          {
            accountKey: ACCOUNT_KEYS.CUSTOMER_ADVANCES,
            direction: 'CREDIT' as const,
            currency: advance.currency,
            amount: advance.amount,
            rateToUsd: advance.rateToUsd,
            description: `Advance from ${receipt.customer.customerName}, not yet applied to an invoice`,
            customerId: receipt.customerId,
            shipmentId: receipt.shipmentId,
          },
        ];
      })()
    : [];

  /*
   * A shortfall the user chose to write off.
   *
   * Two legs in this same entry: the receivable is credited for the rest of
   * the invoice, so it clears exactly, and the write-off is debited to
   * Discounts, Tips & Round-Off Allowed or Settlement Adjustments. One entry, so
   * the books balance whatever happens, and reversing the receipt undoes the
   * write-off with it.
   */
  const writeOffs = receipt.allocations.filter(
    (allocation) => allocation.shortfall !== 'KEEP_OUTSTANDING' && dec(allocation.writeOffAmount).greaterThan('0.005'),
  );
  const writeOffLines = writeOffs.flatMap((allocation) => {
    const invoice = allocation.salesInvoice;
    const amount = toMoney(allocation.writeOffAmount);
    const amountUsd = toMoney(allocation.writeOffAmountUsd);
    const bookedLocal =
      invoice.currency === localCode ? amount : convertFromUsd(amountUsd, invoice.rateLocalPerUsd, localCode);
    const leg = resolveSubledgerLeg({
      partyCurrency: receipt.customer.primaryCurrency,
      voucherCurrency: invoice.currency,
      voucherAmount: amount,
      voucherRateToUsd: invoice.rateToUsd,
      voucherAmountUsd: amountUsd,
      localCurrency: company.localCurrency,
      rateLocalPerUsd: invoice.rateLocalPerUsd,
      partyLabel: receipt.customer.customerName,
    });
    const wording =
      allocation.shortfall === 'ROUND_OFF'
        ? `Customer discount on ${invoice.invoiceNumber}`
        : `Adjustment on ${invoice.invoiceNumber}`;
    const description = allocation.writeOffReason ? `${wording} — ${allocation.writeOffReason}` : wording;
    return [
      {
        accountKey:
          allocation.shortfall === 'ROUND_OFF' ? ACCOUNT_KEYS.CUSTOMER_DISCOUNTS : ACCOUNT_KEYS.SETTLEMENT_ADJUSTMENT,
        direction: 'DEBIT' as const,
        currency: invoice.currency,
        amount,
        rateToUsd: invoice.rateToUsd,
        bookedUsd: amountUsd,
        bookedLocal,
        description,
        customerId: receipt.customerId,
        salesInvoiceId: invoice.id,
        shipmentId: receipt.shipmentId,
      },
      {
        accountKey: ACCOUNT_KEYS.ACCOUNTS_RECEIVABLE,
        direction: 'CREDIT' as const,
        currency: leg.currency,
        amount: leg.amount,
        rateToUsd: leg.rateToUsd,
        bookedUsd: amountUsd,
        bookedLocal,
        description:
          allocation.shortfall === 'ROUND_OFF' ? `Customer discount on ${invoice.invoiceNumber}` : `Clears the rest of ${invoice.invoiceNumber}`,
        customerId: receipt.customerId,
        salesInvoiceId: invoice.id,
        shipmentId: receipt.shipmentId,
      },
    ];
  });

  const creditLines = [...settlementLines, ...advanceLines];

  await postJournalEntry(tx, {
    companyId: params.companyId,
    entryDate: receipt.receiptDate,
    description: `Receipt ${receipt.receiptNumber} — ${receipt.customer.customerName}`,
    sourceType: 'RECEIPT',
    sourceId: receipt.id,
    createdById: params.userId,
    localCurrency: company.localCurrency,
    rateLocalPerUsd: receipt.rateLocalPerUsd,
    lines: [
      receipt.paymentMethod === 'DISCOUNT'
        ? {
            // No money: what the customer did not pay is the company's discount.
            accountKey: ACCOUNT_KEYS.CUSTOMER_DISCOUNTS,
            direction: 'DEBIT' as const,
            currency: receipt.currency,
            amount: receipt.amount,
            rateToUsd: receipt.rateToUsd,
            description: `Discount allowed to ${receipt.customer.customerName}${receipt.allocations[0] ? ` on ${receipt.allocations[0].salesInvoice.invoiceNumber}` : ''}${receipt.description ? ` — ${receipt.description}` : ''}`,
            customerId: receipt.customerId,
            salesInvoiceId: receipt.allocations[0]?.salesInvoiceId,
            shipmentId: receipt.shipmentId,
          }
        : receipt.paymentMethod === 'AGENT_COLLECTION'
        ? {
            // Not cash, not bank, and not a cheque the company is holding —
            // the agent is holding it. An asset owed by him until he pays.
            accountKey: ACCOUNT_KEYS.AGENT_CLEARING,
            direction: 'DEBIT' as const,
            currency: receipt.currency,
            amount: receipt.amount,
            rateToUsd: receipt.rateToUsd,
            description: `Collected by ${receipt.agent?.agentName ?? 'agent'}, not yet handed over`,
            customerId: receipt.customerId,
            agentId: receipt.agentId,
            shipmentId: receipt.shipmentId,
          }
        : receipt.paymentMethod === 'LEDGER_TRANSFER'
        ? {
            // Settled against another account: that account is debited, and
            // no cash or bank account moves.
            ...ledgerSide!.line,
            direction: 'DEBIT' as const,
            currency: receipt.currency,
            amount: receipt.amount,
            rateToUsd: receipt.rateToUsd,
            description: `Settled ledger to ledger through ${ledgerSide!.name}`,
            customerId: receipt.customerId,
            shipmentId: receipt.shipmentId,
          }
        : receipt.paymentMethod === 'CHEQUE'
        ? {
            accountKey: ACCOUNT_KEYS.CHEQUES_ON_HAND,
            direction: 'DEBIT' as const,
            currency: receipt.currency,
            amount: receipt.amount,
            rateToUsd: receipt.rateToUsd,
            description: 'Cheque received, not yet cleared',
            customerId: receipt.customerId,
            shipmentId: receipt.shipmentId,
          }
        : {
            cashBankAccountId: receipt.cashBankAccountId!,
            direction: 'DEBIT' as const,
            currency: receipt.currency,
            amount: receipt.amount,
            rateToUsd: receipt.rateToUsd,
            description: `Received into ${receipt.cashBankAccount?.name ?? 'cash/bank'}`,
            customerId: receipt.customerId,
            shipmentId: receipt.shipmentId,
          },
      ...creditLines,
      ...writeOffLines,
    ],
  });

  const posted = await tx.receipt.update({
    where: { id: receipt.id },
    data: { status: 'POSTED', postedAt: new Date() },
  });

  await writeAudit(tx, {
    companyId: params.companyId,
    userId: params.userId,
    action: 'RECEIPT_POSTED',
    entityType: 'Receipt',
    entityId: receipt.id,
    before: { status: 'DRAFT' },
    after: {
      status: 'POSTED',
      amount: receipt.amount,
      currency: receipt.currency,
      rateToUsd: receipt.rateToUsd,
      amountUsd: receipt.amountUsd,
      // Who wrote off what, and why: the audit log keeps it whatever the
      // invoice looks like afterwards.
      writeOffs: writeOffs.map((allocation) => ({
        invoiceNumber: allocation.salesInvoice.invoiceNumber,
        kind: allocation.shortfall,
        amount: allocation.writeOffAmount.toString(),
        currency: allocation.salesInvoice.currency,
        reason: allocation.writeOffReason,
      })),
    },
  });

  return posted;
}

export async function reverseReceipt(params: { id: string; companyId: string; userId: string; reason: string }) {
  return transaction((tx) => reverseReceiptIn(tx, params));
}

export async function reverseReceiptIn(
  tx: Tx,
  params: { id: string; companyId: string; userId: string; reason: string },
) {
  const locked = await tx.$queryRaw<Array<{ id: string; status: string }>>`
    SELECT "id", "status"::text FROM receipts
    WHERE "id" = ${params.id} AND "companyId" = ${params.companyId}
    FOR UPDATE
  `;
  if (locked.length === 0) throw new NotFoundError('Receipt');
  if (locked[0].status !== 'POSTED') throw new BusinessRuleError('Only a posted receipt can be reversed.');

  const reversalDate = new Date();

  await reverseJournalEntry(tx, {
    companyId: params.companyId,
    sourceType: 'RECEIPT',
    sourceId: params.id,
    createdById: params.userId,
    entryDate: reversalDate,
    reason: params.reason,
  });

  await cancelLinkedCheque(tx, { receiptId: params.id, userId: params.userId });

  const reversed = await tx.receipt.update({
    where: { id: params.id },
    data: { status: 'REVERSED', reversedAt: reversalDate, reversalReason: params.reason },
  });

  await writeAudit(tx, {
    companyId: params.companyId,
    userId: params.userId,
    action: 'RECEIPT_REVERSED',
    entityType: 'Receipt',
    entityId: params.id,
    before: { status: 'POSTED' },
    after: { status: 'REVERSED', reason: params.reason },
  });

  return reversed;
}

export async function deleteDraftReceipt(params: { id: string; companyId: string; userId: string }) {
  return transaction(async (tx) => {
    const receipt = await tx.receipt.findFirst({ where: { id: params.id, companyId: params.companyId } });
    if (!receipt) throw new NotFoundError('Receipt');
    if (receipt.status !== 'DRAFT') {
      throw new BusinessRuleError('Only draft receipts can be deleted. Posted receipts must be reversed.');
    }
    await writeAudit(tx, {
      companyId: params.companyId,
      userId: params.userId,
      action: 'RECEIPT_DELETED',
      entityType: 'Receipt',
      entityId: receipt.id,
      before: { receiptNumber: receipt.receiptNumber, amount: receipt.amount },
    });
    await tx.receipt.delete({ where: { id: params.id } });
  });
}
