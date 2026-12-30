import type { Metadata } from 'next';
import { requirePageAccess, can } from '@/lib/auth/guards';
import { PERMISSIONS } from '@/lib/constants';
import { companyToday, toDateInputValue } from '@/lib/format';
import { PageHeader } from '@/components/shared/page-header';
import { JournalForm } from '@/app/(app)/accounting/journal/new/journal-form';
import { SimpleEntryForm } from '@/app/(app)/accounting/journal/new/simple-entry';
import { GeneralEntryTabs } from '@/app/(app)/accounting/journal/new/general-entry-tabs';
import { loadJournalFormOptions } from '@/app/(app)/accounting/journal/load-journal-options';
import { ExpenseVoucherForm } from '@/app/(app)/accounting/journal/new/expense-voucher-form';
import { loadExpenseFormOptions } from '@/app/(app)/finance/expenses/load-expense-form';
import { getBillLedgers } from '@/lib/services/ledger-settlement';
import { getOwedOnRentLedgers } from '@/lib/services/rent-bills';

export const metadata: Metadata = { title: 'Journal Entry (JV)' };
export const dynamic = 'force-dynamic';

export default async function NewJournalEntryPage({ searchParams }: { searchParams: Promise<{ pay?: string; amount?: string }> }) {
  const user = await requirePageAccess(PERMISSIONS.ACCOUNTING_POST);
  const canExpense = can(user, PERMISSIONS.EXPENSES_POST) && can(user, PERMISSIONS.PAYMENTS_POST);
  const local = user.activeCompany.localCurrency;
  const { pay, amount } = await searchParams;
  const [{ rates, entryOptions }, expenseOptions, billLedgers, owedOn] = await Promise.all([
    loadJournalFormOptions(user.activeCompany.id),
    canExpense ? loadExpenseFormOptions(user.activeCompany.id) : Promise.resolve(null),
    canExpense ? getBillLedgers(user.activeCompany.id, local) : Promise.resolve([]),
    can(user, PERMISSIONS.EXPENSES_VIEW) ? getOwedOnRentLedgers(user.activeCompany.id, local) : Promise.resolve({} as Record<string, string>),
  ]);
  const today = toDateInputValue(companyToday(user.activeCompany.timezone));

  return (
    <div className="space-y-6">
      <PageHeader
        title="Journal Entry (JV)"
        description="Choose the kind of entry and the two accounts; the debit and credit are posted for you."
        breadcrumbs={[
          { label: 'Accounting' },
          { label: 'Journal', href: '/reports/journal' },
          { label: 'Journal Entry (JV)' },
        ]}
      />
      <GeneralEntryTabs
        simple={
          <SimpleEntryForm
            options={entryOptions}
            localCurrency={user.activeCompany.localCurrency}
            defaultLocalRate={rates.local}
            ratesByCurrency={rates.byCurrency}
            today={today}
            owedOn={owedOn}
            pay={pay && owedOn[pay] !== undefined ? { account: pay, amount: amount && /^\d+(\.\d{1,2})?$/.test(amount) ? amount : '' } : undefined}
          />
        }
        expense={
          expenseOptions ? (
            <ExpenseVoucherForm
              accounts={expenseOptions.accounts.filter((a) => a.currency === local)}
              ledgers={billLedgers}
              shipments={expenseOptions.shipments}
              categories={expenseOptions.categories.map((c) => ({ value: c.value, label: c.label, kind: c.kind }))}
              currency={local}
              today={today}
            />
          ) : undefined
        }
        advanced={
          <JournalForm
            embedded
            accounts={entryOptions}
            localCurrency={user.activeCompany.localCurrency}
            defaultLocalRate={rates.local}
            ratesByCurrency={rates.byCurrency}
            today={today}
          />
        }
      />
    </div>
  );
}
