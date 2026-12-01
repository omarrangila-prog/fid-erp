import type { Metadata } from 'next';
import { requirePageAccess, can } from '@/lib/auth/guards';
import { PERMISSIONS } from '@/lib/constants';
import { getFormRateDefaults } from '@/lib/services/exchange-rate';
import { prisma, transaction } from '@/lib/db';
import { getExpenseOutstanding } from '@/lib/services/payment';
import { getPayables } from '@/lib/services/receivables';
import { toDateInputValue } from '@/lib/format';
import { PageHeader } from '@/components/shared/page-header';
import { PrerequisiteGate, anyMissing, type Prerequisite } from '@/components/shared/prerequisite-gate';
import { PaymentForm, type OpenContract } from '@/app/(app)/finance/payments/payment-form';
import { getLedgerSettlementAccounts } from '@/lib/services/ledger-settlement';

export const metadata: Metadata = { title: 'New Payment' };
export const dynamic = 'force-dynamic';

export default async function NewPaymentPage({
  searchParams,
}: {
  searchParams: Promise<{ expense?: string }>;
}) {
  const { expense } = await searchParams;
  const user = await requirePageAccess(PERMISSIONS.PAYMENTS_CREATE);
  const companyId = user.activeCompany.id;

  const [vendors, accounts, payables, accrued, ledgerAccounts] = await Promise.all([
    prisma.vendor.findMany({
      where: { companyId, status: 'ACTIVE' },
      orderBy: { vendorName: 'asc' },
      select: { id: true, vendorName: true, vendorCode: true, primaryCurrency: true },
    }),
    prisma.cashBankAccount.findMany({
      where: { companyId, status: 'ACTIVE' },
      orderBy: [{ accountType: 'asc' }, { name: 'asc' }],
      select: { id: true, name: true, code: true, currency: true, accountType: true },
    }),
    getPayables({ companyId, onlyOutstanding: true }),
    // A cost booked to nobody sits in Accrued Expenses rather than on any
    // supplier's account, so it is not in the payables list. When the page
    // is opened to pay one, it is loaded on its own.
    expense
      ? prisma.expense.findFirst({
          where: {
            id: expense,
            companyId,
            status: 'POSTED',
            cashBankAccountId: null,
            ledgerAccountId: null,
            ledgerAgentId: null,
            vendorId: null,
            payableToAgentId: null,
          },
          select: {
            id: true,
            expenseNumber: true,
            expenseDate: true,
            currency: true,
            description: true,
            expenseCategory: { select: { name: true } },
          },
        })
      : Promise.resolve(null),
    getLedgerSettlementAccounts(companyId),
  ]);

  const prerequisites: Prerequisite[] = [
    {
      met: vendors.length > 0 || Boolean(accrued),
      label: 'At least one supplier',
      description: 'Money paid is always paid to somebody.',
      href: '/vendors?new=1',
      actionLabel: 'Add supplier',
    },
    {
      met: accounts.length > 0,
      label: 'A cash or bank account',
      description: 'The payment has to come out of an account you hold.',
      href: '/finance/cash-bank',
      actionLabel: 'Open cash & bank',
    },
  ];

  if (anyMissing(prerequisites)) {
    return (
      <div className="space-y-6">
        <PageHeader
          title="New Payment"
          breadcrumbs={[{ label: 'Finance' }, { label: 'Payments', href: '/finance/payments' }, { label: 'New' }]}
        />
        <PrerequisiteGate
          title="Before you can record a payment"
          description="A payment moves money from one of your accounts to a supplier, so both have to exist first."
          prerequisites={prerequisites}
        />
      </div>
    );
  }

  /*
   * Allocations point at a document, and an opening balance has none — the
   * invoice behind it belongs to whatever kept the books before. A payment to
   * a supplier carrying one is left unapplied, which the reconciliation nets
   * off the sub-ledger, so the two sides still agree.
   */
  const contracts: OpenContract[] = payables
    .filter((p): p is typeof p & { kind: 'CONTRACT' | 'EXPENSE' } => p.kind !== 'OPENING')
    .map((p) => ({
      kind: p.kind,
      id: p.contractId,
      label: p.contractReference || p.contractNumber,
      contractDate: toDateInputValue(p.contractDate),
      currency: p.currency,
      outstanding: p.outstandingAmount.toString(),
      vendorId: p.vendorId,
      rateLocalPerUsd: p.rateLocalPerUsd.toString(),
    }));

  const [rates, accruedOutstanding] = await Promise.all([
    getFormRateDefaults(user.activeCompany.id),
    accrued ? transaction((tx) => getExpenseOutstanding(tx, accrued.id)) : Promise.resolve(null),
  ]);

  if (accrued && accruedOutstanding && accruedOutstanding.amount.greaterThan(0)) {
    contracts.unshift({
      kind: 'EXPENSE',
      id: accrued.id,
      label: accrued.expenseCategory?.name ?? accrued.description ?? 'Cost',
      contractDate: toDateInputValue(accrued.expenseDate),
      currency: accrued.currency,
      outstanding: accruedOutstanding.amount.toString(),
      vendorId: null,
    });
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="New Payment"
        description="Record money paid to a supplier and apply it to their contracts and costs."
        breadcrumbs={[{ label: 'Finance' }, { label: 'Payments', href: '/finance/payments' }, { label: 'New' }]}
      />
      <PaymentForm
        ledgerAccounts={ledgerAccounts}
        vendors={vendors.map((v) => ({
          value: v.id,
          label: v.vendorName,
          hint: v.primaryCurrency,
          keywords: v.vendorCode,
          currency: v.primaryCurrency,
        }))}
        accounts={accounts.map((a) => ({
          value: a.id,
          label: a.name,
          hint: a.currency,
          keywords: `${a.code} ${a.currency}`,
          currency: a.currency,
          accountType: a.accountType,
        }))}
        contracts={contracts}
        localCurrency={user.activeCompany.localCurrency}
        defaultLocalRate={rates.local}
        preselectedExpenseId={expense}
        canPost={can(user, PERMISSIONS.PAYMENTS_POST)}
        canCreateCashBank={can(user, PERMISSIONS.CASHBANK_MANAGE)}
      />
    </div>
  );
}
