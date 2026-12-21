import type { Metadata } from 'next';
import { requirePageAccess, can } from '@/lib/auth/guards';
import { PERMISSIONS } from '@/lib/constants';
import { companyToday, toDateInputValue } from '@/lib/format';
import { PageHeader } from '@/components/shared/page-header';
import { EmptyState } from '@/components/ui/feedback';
import { SampleForm } from '@/app/(app)/sales/samples/new/sample-form';
import { loadSampleFormData } from '@/app/(app)/sales/samples/form-data';

export const metadata: Metadata = { title: 'New Sample' };
export const dynamic = 'force-dynamic';

export default async function NewSamplePage() {
  const user = await requirePageAccess(PERMISSIONS.SALES_CREATE);
  const { customers, stock, cashAccounts } = await loadSampleFormData(user);

  return (
    <div className="space-y-6">
      <PageHeader
        title="New Sample"
        description="Coffee given to a customer as a sample leaves the batch at its landed cost, charged to Sampling Expense. Anything the customer paid for it is recorded against the same sample."
        breadcrumbs={[{ label: 'Sales', href: '/sales' }, { label: 'Sampling Expense', href: '/sales/samples' }, { label: 'New' }]}
      />
      {stock.length === 0 ? (
        <EmptyState title="No coffee in stock" description="A sample comes out of a batch with KG available in a warehouse." />
      ) : (
        <SampleForm
          today={toDateInputValue(companyToday(user.activeCompany.timezone))}
          currency={user.activeCompany.localCurrency}
          canCreateCustomer={can(user, PERMISSIONS.CUSTOMERS_CREATE)}
          customers={customers}
          cashAccounts={cashAccounts}
          stock={stock}
        />
      )}
    </div>
  );
}
