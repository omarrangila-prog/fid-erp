import type { Metadata } from 'next';
import { requirePageAccess, can } from '@/lib/auth/guards';
import { PERMISSIONS } from '@/lib/constants';
import { getFormRateDefaults, getQuietLocalRate } from '@/lib/services/exchange-rate';
import { prisma } from '@/lib/db';
import { getReceivables } from '@/lib/services/receivables';
import { toDateInputValue } from '@/lib/format';
import { PageHeader } from '@/components/shared/page-header';
import { PrerequisiteGate, anyMissing, type Prerequisite } from '@/components/shared/prerequisite-gate';
import { ReceiptForm, type OpenInvoice, type BankOption } from '@/app/(app)/finance/receipts/receipt-form';
import { getLedgerSettlementAccounts } from '@/lib/services/ledger-settlement';
import { agentScope, customerScopeWhere } from '@/lib/auth/scope';
import { isInvoiceOutstanding } from '@/lib/invoice-payment';

export const metadata: Metadata = { title: 'New Receipt' };
export const dynamic = 'force-dynamic';

export default async function NewReceiptPage({
  searchParams,
}: {
  searchParams: Promise<{ invoice?: string; method?: string }>;
}) {
  const { invoice, method } = await searchParams;
  const user = await requirePageAccess(PERMISSIONS.RECEIPTS_CREATE);
  const companyId = user.activeCompany.id;

  const [customers, accounts, receivables, agents, ledgerAccounts] = await Promise.all([
    prisma.customer.findMany({
      where: { companyId, status: 'ACTIVE', ...customerScopeWhere(user) },
      orderBy: { customerName: 'asc' },
      select: { id: true, customerName: true, customerCode: true, primaryCurrency: true },
    }),
    prisma.cashBankAccount.findMany({
      where: { companyId, status: 'ACTIVE' },
      orderBy: [{ accountType: 'asc' }, { name: 'asc' }],
      select: { id: true, name: true, code: true, currency: true, accountType: true },
    }),
    // An agent collects for his own customers' invoices only.
    // Every invoice with money still due — unpaid or part paid — and no other.
    getReceivables({ companyId, onlyOutstanding: true }).then(async (all) => {
      const rows = all.filter((row) => isInvoiceOutstanding(row.outstandingAmount));
      if (!agentScope(user)) return rows;
      const mine = new Set(
        (await prisma.customer.findMany({ where: { companyId, ...customerScopeWhere(user) }, select: { id: true } })).map((c) => c.id),
      );
      return rows.filter((row) => mine.has(row.customerId));
    }),
    // Who can collect a customer payment that has not yet reached FID.
    prisma.agent.findMany({
      where: { companyId, status: 'ACTIVE', ...(agentScope(user) ? { id: agentScope(user)! } : {}) },
      orderBy: { agentName: 'asc' },
      select: { id: true, agentName: true },
    }),
    getLedgerSettlementAccounts(companyId),
  ]);

  const prerequisites: Prerequisite[] = [
    {
      met: customers.length > 0,
      label: 'At least one customer',
      description: 'Money received is always received from somebody.',
      href: '/customers?new=1',
      actionLabel: 'Add customer',
    },
    {
      met: accounts.length > 0,
      label: 'A cash or bank account',
      description: 'The receipt has to land somewhere. One account per currency is the usual arrangement.',
      href: '/finance/cash-bank',
      actionLabel: 'Open cash & bank',
    },
  ];

  if (anyMissing(prerequisites)) {
    return (
      <div className="space-y-6">
        <PageHeader
          title="New Receipt"
          breadcrumbs={[{ label: 'Finance' }, { label: 'Receipts', href: '/finance/receipts' }, { label: 'New' }]}
        />
        <PrerequisiteGate
          title="Before you can record a receipt"
          description="A receipt moves money from a customer into one of your accounts, so both have to exist first."
          prerequisites={prerequisites}
        />
      </div>
    );
  }

  const invoices: OpenInvoice[] = receivables.map((r) => ({
    id: r.invoiceId,
    invoiceNumber: r.invoiceNumber,
    invoiceDate: toDateInputValue(r.invoiceDate),
    currency: r.currency,
    outstanding: r.outstandingAmount.toString(),
    customerId: r.customerId,
  }));

  const bankOptions: BankOption[] = accounts.map((a) => ({
    value: a.id,
    label: a.name,
    hint: `${a.currency} · ${a.accountType.replaceAll('_', ' ').toLowerCase()}`,
    keywords: `${a.code} ${a.currency}`,
    currency: a.currency,
    accountType: a.accountType,
  }));

  const rates = await getFormRateDefaults(user.activeCompany.id);

  const quietLocalRate = await getQuietLocalRate(user.activeCompany.id, rates);
  return (
    <div className="space-y-6">
      <PageHeader
        title="New Receipt"
        description="Record money received from a customer — including collections still sitting with an agent."
        breadcrumbs={[{ label: 'Finance' }, { label: 'Receipts', href: '/finance/receipts' }, { label: 'New' }]}
      />
      <ReceiptForm
        ledgerAccounts={ledgerAccounts}
        customers={customers.map((c) => ({
          value: c.id,
          label: c.customerName,
          hint: c.primaryCurrency,
          keywords: c.customerCode,
          currency: c.primaryCurrency,
        }))}
        accounts={bankOptions}
        invoices={invoices}
        localCurrency={user.activeCompany.localCurrency}
        defaultLocalRate={quietLocalRate}
        ratesByCurrency={{ ...rates.byCurrency, [rates.localCurrency]: quietLocalRate }}
        agents={agents.map((a) => ({ id: a.id, name: a.agentName }))}
        preselectedInvoiceId={invoice}
        preselectedMethod={method}
        canPost={can(user, PERMISSIONS.RECEIPTS_POST)}
        canCreateCashBank={can(user, PERMISSIONS.CASHBANK_MANAGE)}
        canWriteOff={can(user, PERMISSIONS.CREDIT_NOTES_POST)}
      />
    </div>
  );
}
