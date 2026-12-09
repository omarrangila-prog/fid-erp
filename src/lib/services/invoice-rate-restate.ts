import type { Tx } from '@/lib/db';
import { ACCOUNT_KEYS } from '@/lib/constants';
import { BusinessRuleError, NotFoundError } from '@/lib/errors';
import { Decimal, convertToUsd, dec, sum, toMoney, USD_TRANSLATION_TOLERANCE, type DecimalInput } from '@/lib/money';
import { getSystemAccount } from '@/lib/services/accounting';
import { getCompanyContext } from '@/lib/services/company';

/**
 * Restate an invoice in the company's own money at a new USD rate.
 *
 * Only the dollar side moves. The invoice amount, its tax, what was received
 * against it and every local-currency journal figure stay exactly as they are;
 * so does each receipt's own rate. What changes:
 *
 *   - the invoice's rate and its dollar totals, line by line;
 *   - the dollar value of its receivable, sales and tax lines in the ledger;
 *   - each receipt allocation's dollar value, and the receipt's receivable
 *     line, so a paid invoice still clears to zero in dollars;
 *   - the receipt's exchange difference, which absorbs the change: the money
 *     keeps its own rate, the receivable is cleared at the invoice's.
 *
 * The cost of goods lines are left alone — they are stated in dollars at the
 * cost of the coffee and their local value is the stock's.
 *
 * Running it twice with the same rate changes nothing.
 */
export async function restateInvoiceRate(
  tx: Tx,
  params: { companyId: string; invoiceId: string; rate: Decimal },
): Promise<{ oldRate: Decimal; totalUsdBefore: Decimal; totalUsdAfter: Decimal; fxUsdChange: Decimal }> {
  const rate = dec(params.rate);
  if (!rate.greaterThan(0)) throw new BusinessRuleError('The new rate must be greater than zero.');

  const company = await getCompanyContext(tx, params.companyId);
  const invoice = await tx.salesInvoice.findFirst({
    where: { id: params.invoiceId, companyId: params.companyId },
    include: { lines: true, allocations: { include: { receipt: { select: { id: true, status: true } } } } },
  });
  if (!invoice) throw new NotFoundError('Sales invoice');
  const currency = invoice.currency.toUpperCase();
  if (currency !== company.localCurrency.toUpperCase()) {
    throw new BusinessRuleError(`${invoice.invoiceNumber} is not in ${company.localCurrency}; its rate is the one agreed with the customer.`);
  }
  const credits = await tx.creditNote.count({ where: { salesInvoiceId: invoice.id, status: 'POSTED' } });
  if (credits > 0) throw new BusinessRuleError(`${invoice.invoiceNumber} has a posted credit note and is not restated.`);

  const usd = (amount: DecimalInput) => convertToUsd(amount, rate, currency);

  // --- The invoice ---------------------------------------------------------
  for (const line of invoice.lines) {
    await tx.salesInvoiceLine.update({
      where: { id: line.id },
      data: { lineTotalUsd: usd(line.lineTotal), taxAmountUsd: usd(line.taxAmount) },
    });
  }
  const subtotalUsd = toMoney(sum(invoice.lines.map((l) => usd(l.lineTotal))));
  const taxAmountUsd = toMoney(sum(invoice.lines.map((l) => usd(l.taxAmount))));
  const totalAmountUsd = toMoney(subtotalUsd.plus(taxAmountUsd));
  await tx.salesInvoice.update({
    where: { id: invoice.id },
    data: { rateToUsd: rate, rateLocalPerUsd: rate, subtotalUsd, taxAmountUsd, totalAmountUsd },
  });

  const live = { status: 'POSTED' as const, isReversal: false, reversedBy: { is: null } };

  if (invoice.status === 'POSTED') {
    const entries = await tx.journalEntry.findMany({
      where: { companyId: params.companyId, sourceType: 'SALES_INVOICE', sourceId: invoice.id, ...live },
      include: { lines: true },
    });
    if (entries.length !== 1) {
      throw new BusinessRuleError(`${invoice.invoiceNumber} has ${entries.length} live journal entries; expected one.`);
    }
    const [ar, revenue, vat] = await Promise.all([
      getSystemAccount(tx, params.companyId, ACCOUNT_KEYS.ACCOUNTS_RECEIVABLE),
      getSystemAccount(tx, params.companyId, ACCOUNT_KEYS.SALES_REVENUE),
      getSystemAccount(tx, params.companyId, ACCOUNT_KEYS.VAT_OUTPUT),
    ]);
    const target = new Map<string, Decimal>([
      [ar.id, totalAmountUsd],
      [revenue.id, subtotalUsd],
      [vat.id, taxAmountUsd],
    ]);
    for (const line of entries[0].lines) {
      if (line.currency.toUpperCase() !== currency) continue;
      const amount = dec(line.debit).plus(line.credit);
      const newUsd = target.get(line.accountId) ?? usd(amount);
      await setLineUsd(tx, line, newUsd, rate);
    }
    await assertBalancedUsd(tx, entries[0].id, invoice.invoiceNumber);
  }

  // --- What was received against it ---------------------------------------
  const fx = await getSystemAccount(tx, params.companyId, ACCOUNT_KEYS.FX_GAIN_LOSS);
  let fxUsdChange = new Decimal(0);
  for (const allocation of invoice.allocations) {
    if (allocation.receipt.status === 'REVERSED') continue;
    await tx.receiptAllocation.update({
      where: { id: allocation.id },
      data: { amountUsd: usd(allocation.amount), writeOffAmountUsd: usd(allocation.writeOffAmount) },
    });
    if (allocation.receipt.status !== 'POSTED') continue;

    const entries = await tx.journalEntry.findMany({
      where: { companyId: params.companyId, sourceType: 'RECEIPT', sourceId: allocation.receipt.id, ...live },
      include: { lines: true },
    });
    for (const entry of entries) {
      const mine = entry.lines.filter((l) => l.salesInvoiceId === invoice.id);
      if (mine.length === 0) {
        // Older receipts did not tag their receivable line with the invoice.
        // When the receipt settles this invoice alone, its one untagged
        // receivable credit is this invoice's, cleared at the invoice's
        // dollars — exactly as the allocation records.
        const ar = await getSystemAccount(tx, params.companyId, ACCOUNT_KEYS.ACCOUNTS_RECEIVABLE);
        const untagged = entry.lines.filter((l) => l.accountId === ar.id && !l.salesInvoiceId && dec(l.credit).greaterThan(0));
        if (untagged.length === 0) continue;
        const others = await tx.receiptAllocation.count({ where: { receiptId: allocation.receipt.id, NOT: { id: allocation.id } } });
        if (others > 0 || untagged.length > 1 || dec(allocation.writeOffAmount).greaterThan(0) || untagged[0].currency.toUpperCase() !== currency) {
          throw new BusinessRuleError(`Receipt entry ${entry.entryNumber} settles ${invoice.invoiceNumber} without naming it; restate it by hand.`);
        }
        await setLineUsd(tx, untagged[0], usd(allocation.amount), rate);
        fxUsdChange = fxUsdChange.plus(await rebalanceWithFx(tx, entry.id, fx.id));
        continue;
      }
      for (const line of mine) {
        if (line.currency.toUpperCase() !== currency) {
          throw new BusinessRuleError(`Receipt entry ${entry.entryNumber} settles ${invoice.invoiceNumber} in ${line.currency}; restate it by hand.`);
        }
        await setLineUsd(tx, line, usd(dec(line.debit).plus(line.credit)), rate);
      }
      fxUsdChange = fxUsdChange.plus(await rebalanceWithFx(tx, entry.id, fx.id));
    }
  }

  return { oldRate: dec(invoice.rateLocalPerUsd), totalUsdBefore: dec(invoice.totalAmountUsd), totalUsdAfter: totalAmountUsd, fxUsdChange };
}

type LineRow = { id: string; debit: DecimalInput; credit: DecimalInput };

async function setLineUsd(tx: Tx, line: LineRow, amountUsd: Decimal, rate: Decimal) {
  const isDebit = dec(line.debit).greaterThan(0);
  await tx.journalLine.update({
    where: { id: line.id },
    data: {
      rateToUsd: rate,
      debitUsd: isDebit ? amountUsd : new Decimal(0),
      creditUsd: isDebit ? new Decimal(0) : amountUsd,
    },
  });
}

async function usdDrift(tx: Tx, entryId: string): Promise<Decimal> {
  const lines = await tx.journalLine.findMany({ where: { journalEntryId: entryId }, select: { debitUsd: true, creditUsd: true } });
  return toMoney(sum(lines.map((l) => dec(l.debitUsd).minus(l.creditUsd))));
}

async function assertBalancedUsd(tx: Tx, entryId: string, label: string) {
  const drift = await usdDrift(tx, entryId);
  if (drift.abs().greaterThan(USD_TRANSLATION_TOLERANCE)) {
    throw new BusinessRuleError(`The journal of ${label} would not balance in USD (off by ${drift.toFixed(4)}).`);
  }
}

/**
 * Put a receipt entry's dollar difference on its exchange line — the USD-only
 * line on FX Gain/Loss the posting engine writes — creating it when the entry
 * had none. Returns the change in that line's debit balance.
 */
async function rebalanceWithFx(tx: Tx, entryId: string, fxAccountId: string): Promise<Decimal> {
  const drift = await usdDrift(tx, entryId);
  if (drift.isZero()) return new Decimal(0);
  const lines = await tx.journalLine.findMany({ where: { journalEntryId: entryId }, orderBy: { lineNumber: 'asc' } });
  const fxLine = lines.find((l) => l.accountId === fxAccountId && l.currency === 'USD' && dec(l.debitLocal).isZero() && dec(l.creditLocal).isZero());
  const current = fxLine ? dec(fxLine.debitUsd).minus(fxLine.creditUsd) : new Decimal(0);
  const next = toMoney(current.minus(drift));
  const debit = next.greaterThan(0) ? next : new Decimal(0);
  const credit = next.lessThan(0) ? next.abs() : new Decimal(0);
  if (fxLine) {
    await tx.journalLine.update({
      where: { id: fxLine.id },
      data: { debit, credit, debitUsd: debit, creditUsd: credit },
    });
  } else {
    await tx.journalLine.create({
      data: {
        journalEntryId: entryId,
        lineNumber: Math.max(...lines.map((l) => l.lineNumber)) + 1,
        accountId: fxAccountId,
        description: 'Exchange difference on settlement',
        currency: 'USD',
        debit,
        credit,
        rateToUsd: new Decimal(1),
        debitUsd: debit,
        creditUsd: credit,
        rateLocalPerUsd: lines[0].rateLocalPerUsd,
        debitLocal: new Decimal(0),
        creditLocal: new Decimal(0),
      },
    });
  }
  return toMoney(next.minus(current));
}
