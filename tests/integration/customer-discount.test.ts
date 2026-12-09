import { beforeAll, describe, expect, it } from 'vitest';
import { prisma, resetDatabase, getContext, createMasters, getCashAccount, utcDate, receiveEverything } from '../helpers';
import { createPurchaseContract, postPurchaseContract } from '@/lib/services/purchase';
import { createSalesInvoice, postSalesInvoice } from '@/lib/services/sales';
import { createReceipt, postReceipt, reverseReceipt, getInvoiceOutstanding } from '@/lib/services/receipt';
import { getReceivables } from '@/lib/services/receivables';
import { getProfitAndLoss } from '@/lib/services/reports';
import { ACCOUNT_KEYS } from '@/lib/constants';
import { dec, toMoney } from '@/lib/money';

/**
 * The client's example (9 Dec): an invoice of MAD 601,200, the customer pays
 * MAD 600,000 and the MAD 1,200 left is given as a discount. The discount is
 * its own voucher — no money — clears the invoice, lands on Customer
 * Discounts in the P&L and on the customer's ledger, and never touches cash.
 */

let ctx: Awaited<ReturnType<typeof getContext>>;
let masters: Awaited<ReturnType<typeof createMasters>>;
let companyId: string;
let batchId: string;

async function balanceOf(systemKey: string) {
  const rows = await prisma.$queryRaw<Array<{ local: string; usd: string }>>`
    SELECT COALESCE(SUM(jl."debitLocal" - jl."creditLocal"), 0)::text AS local,
           COALESCE(SUM(jl."debitUsd" - jl."creditUsd"), 0)::text AS usd
    FROM journal_lines jl
    JOIN journal_entries je ON je."id" = jl."journalEntryId"
    JOIN accounts a ON a."id" = jl."accountId"
    WHERE je."companyId" = ${companyId} AND je."status" = 'POSTED' AND a."systemKey" = ${systemKey}`;
  return { local: toMoney(rows[0]?.local ?? 0), usd: toMoney(rows[0]?.usd ?? 0) };
}

async function cashBalance() {
  const rows = await prisma.$queryRaw<Array<{ local: string }>>`
    SELECT COALESCE(SUM(jl."debitLocal" - jl."creditLocal"), 0)::text AS local
    FROM journal_lines jl JOIN journal_entries je ON je."id" = jl."journalEntryId"
    WHERE je."companyId" = ${companyId} AND je."status" = 'POSTED' AND jl."cashBankAccountId" IS NOT NULL`;
  return toMoney(rows[0]?.local ?? 0);
}

async function unbalanced() {
  const rows = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT je."id" FROM journal_entries je JOIN journal_lines jl ON jl."journalEntryId" = je."id"
    WHERE je."companyId" = ${companyId} AND je."status" = 'POSTED'
    GROUP BY je."id"
    -- Lines may be in different currencies (an exchange line is USD only): balanced in USD and in MAD.
    HAVING ABS(SUM(jl."debitUsd" - jl."creditUsd")) > 0.005
        OR ABS(SUM(jl."debitLocal" - jl."creditLocal")) > 0.005`;
  return rows.length;
}

async function invoice601200() {
  // 6,012 KG at MAD 100.
  const invoice = await createSalesInvoice(
    {
      companyId,
      invoiceDate: utcDate('2026-09-01'),
      customerId: masters.customer.id,
      currency: 'MAD',
      rateToUsd: '10',
      rateLocalPerUsd: '10',
      lines: [{ batchId, warehouseId: masters.warehouses[0].id, quantity: '6012', unit: 'KG', unitPrice: '100' }],
    },
    ctx.admin.id,
  );
  await postSalesInvoice({ id: invoice.id, companyId, userId: ctx.admin.id });
  expect(dec(invoice.totalAmount).toFixed(2)).toBe('601200.00');
  return invoice;
}

async function pay(invoiceId: string, amount: string) {
  const cash = await getCashAccount(companyId, 'MAD');
  const receipt = await createReceipt(
    {
      companyId,
      receiptDate: utcDate('2026-09-10'),
      customerId: masters.customer.id,
      currency: 'MAD',
      amount,
      rateToUsd: '9.85',
      rateLocalPerUsd: '9.85',
      paymentMethod: 'CASH',
      cashBankAccountId: cash.id,
      allocations: [{ salesInvoiceId: invoiceId, amount }],
    },
    ctx.admin.id,
  );
  await postReceipt({ id: receipt.id, companyId, userId: ctx.admin.id });
  return receipt;
}

async function discount(invoiceId: string, amount: string) {
  const receipt = await createReceipt(
    {
      companyId,
      receiptDate: utcDate('2026-09-12'),
      customerId: masters.customer.id,
      currency: 'MAD',
      amount,
      // Typed rates are ignored: a discount clears the invoice at its own rate.
      rateToUsd: '9.85',
      rateLocalPerUsd: '9.85',
      paymentMethod: 'DISCOUNT',
      description: 'Agreed with the customer',
      allocations: [{ salesInvoiceId: invoiceId, amount }],
    },
    ctx.admin.id,
  );
  await postReceipt({ id: receipt.id, companyId, userId: ctx.admin.id });
  return receipt;
}

beforeAll(async () => {
  await resetDatabase();
  ctx = await getContext();
  companyId = ctx.morocco.id;
  masters = await createMasters(companyId, { currency: 'MAD' });
  const contract = await createPurchaseContract(
    {
      companyId,
      contractDate: utcDate('2026-08-01'),
      vendorId: masters.vendor.id,
      currency: 'USD',
      rateToUsd: '1',
      rateLocalPerUsd: '10',
      freightAmount: '0',
      lines: [{ itemId: masters.item.id, quantity: '40000', unit: 'KG', unitPrice: '4.00', bagWeightKg: '60', lotNumber: 'CD-1', batchNumber: 'CD-B1' }],
    },
    ctx.admin.id,
  );
  await postPurchaseContract({ id: contract.id, companyId, userId: ctx.admin.id });
  await receiveEverything({ companyId, purchaseContractId: contract.id, warehouseId: masters.warehouses[0].id, userId: ctx.admin.id, receiptDate: utcDate('2026-08-15') });
  batchId = (await prisma.batch.findFirstOrThrow({ where: { purchaseContractId: contract.id } })).id;
}, 300_000);

describe('MAD 601,200 invoice, MAD 600,000 paid, MAD 1,200 discount', () => {
  it('clears the invoice without touching cash, and lands on Customer Discounts', async () => {
    const invoice = await invoice601200();
    await pay(invoice.id, '600000');
    const cashBefore = await cashBalance();
    const discountsBefore = await balanceOf(ACCOUNT_KEYS.CUSTOMER_DISCOUNTS);

    const voucher = await discount(invoice.id, '1200');

    const row = (await getReceivables({ companyId })).find((r) => r.invoiceId === invoice.id)!;
    expect(row.outstandingAmount.abs().toFixed(2)).toBe('0.00');
    expect(row.outstandingAmountUsd.abs().toFixed(2)).toBe('0.00');
    expect(row.status).toBe('PAID');

    expect((await cashBalance()).minus(cashBefore).toFixed(2)).toBe('0.00');
    const discounts = await balanceOf(ACCOUNT_KEYS.CUSTOMER_DISCOUNTS);
    expect(discounts.local.minus(discountsBefore.local).toFixed(2)).toBe('1200.00');
    // At the invoice's own rate (10), not the typed 9.85: no exchange line.
    expect(discounts.usd.minus(discountsBefore.usd).toFixed(2)).toBe('120.00');
    expect(await unbalanced()).toBe(0);

    // The customer's ledger carries it: a credit to the receivable for this customer.
    const lines = await prisma.journalLine.findMany({
      where: { journalEntry: { sourceType: 'RECEIPT', sourceId: voucher.id, status: 'POSTED' } },
      include: { account: { select: { systemKey: true } } },
    });
    const ar = lines.find((l) => l.account.systemKey === ACCOUNT_KEYS.ACCOUNTS_RECEIVABLE)!;
    expect(ar.customerId).toBe(masters.customer.id);
    expect(dec(ar.creditLocal).toFixed(2)).toBe('1200.00');
    expect(ar.description).toMatch(/^Customer discount on /);
    expect(lines.some((l) => l.cashBankAccountId)).toBe(false);
    expect(lines.some((l) => l.account.systemKey === ACCOUNT_KEYS.FX_GAIN_LOSS)).toBe(false);

    // On the P&L, as its own expense line.
    const pnl = await getProfitAndLoss({ companyId, from: utcDate('2026-01-01'), to: utcDate('2026-12-31') });
    const line = pnl.operatingExpenses.find((l) => l.name === 'Total Customer Discounts');
    expect(line?.amountLocal.toFixed(2)).toBe('1200.00');
  });

  it('refuses a discount larger than what is still owed, and a second one on a settled invoice', async () => {
    const invoice = await invoice601200();
    await pay(invoice.id, '600000');
    await expect(discount(invoice.id, '1200.01')).rejects.toThrow(/exceeds/i);
    await discount(invoice.id, '1200');
    await expect(discount(invoice.id, '1')).rejects.toThrow(/exceeds|outstanding/i);
    const left = await prisma.$transaction((tx) => getInvoiceOutstanding(tx, invoice.id));
    expect(left.amount.abs().toFixed(2)).toBe('0.00');
  });

  it('is undone by deleting the voucher', async () => {
    const invoice = await invoice601200();
    await pay(invoice.id, '600000');
    const before = await balanceOf(ACCOUNT_KEYS.CUSTOMER_DISCOUNTS);
    const voucher = await discount(invoice.id, '1200');
    await reverseReceipt({ id: voucher.id, companyId, userId: ctx.admin.id, reason: 'Given by mistake' });
    const row = (await getReceivables({ companyId })).find((r) => r.invoiceId === invoice.id)!;
    expect(row.outstandingAmount.toFixed(2)).toBe('1200.00');
    expect((await balanceOf(ACCOUNT_KEYS.CUSTOMER_DISCOUNTS)).local.minus(before.local).toFixed(2)).toBe('0.00');
    expect(await unbalanced()).toBe(0);
  });

  it('a payment short by 1,200 can give the rest as a customer discount in one go', async () => {
    const invoice = await invoice601200();
    const before = await balanceOf(ACCOUNT_KEYS.CUSTOMER_DISCOUNTS);
    const cash = await getCashAccount(companyId, 'MAD');
    const receipt = await createReceipt(
      {
        companyId,
        receiptDate: utcDate('2026-09-10'),
        customerId: masters.customer.id,
        currency: 'MAD',
        amount: '600000',
        rateToUsd: '10',
        rateLocalPerUsd: '10',
        paymentMethod: 'CASH',
        cashBankAccountId: cash.id,
        allocations: [{ salesInvoiceId: invoice.id, amount: '600000', shortfall: 'ROUND_OFF', writeOffReason: 'Discount agreed' }],
      },
      ctx.admin.id,
    );
    await postReceipt({ id: receipt.id, companyId, userId: ctx.admin.id });
    const row = (await getReceivables({ companyId })).find((r) => r.invoiceId === invoice.id)!;
    expect(row.status).toBe('PAID');
    expect((await balanceOf(ACCOUNT_KEYS.CUSTOMER_DISCOUNTS)).local.minus(before.local).toFixed(2)).toBe('1200.00');
  });
});
