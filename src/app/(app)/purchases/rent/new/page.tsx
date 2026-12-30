import type { Metadata } from 'next';
import { requirePageAccess } from '@/lib/auth/guards';
import { PERMISSIONS } from '@/lib/constants';
import { prisma } from '@/lib/db';
import { companyToday, toDateInputValue } from '@/lib/format';
import { getTaxSettings, listTaxCodes } from '@/lib/services/tax';
import { PageHeader } from '@/components/shared/page-header';
import { getRentLedgers } from '@/lib/services/rent-bills';
import { RentBillForm } from '@/app/(app)/purchases/rent/new/rent-bill-form';

export const metadata: Metadata = { title: 'New Rent Bill' };
export const dynamic = 'force-dynamic';

export default async function NewRentBillPage({ searchParams }: { searchParams: Promise<{ vendor?: string; ledger?: string; amount?: string }> }) {
  const user = await requirePageAccess(PERMISSIONS.EXPENSES_POST);
  const companyId = user.activeCompany.id;
  const { vendor, ledger, amount } = await searchParams;
  const [ledgers, vendors, tax, codes] = await Promise.all([
    getRentLedgers(companyId, user.activeCompany.localCurrency),
    prisma.vendor.findMany({ where: { companyId, status: 'ACTIVE' }, orderBy: { vendorName: 'asc' }, select: { id: true, vendorName: true } }),
    getTaxSettings(companyId),
    listTaxCodes(companyId, 'PURCHASE'),
  ]);

  return (
    <div className="space-y-6">
      <PageHeader
        title="New Rent Bill"
        description="One month's rent, paid or not. It is an expense of the month it is for, and owed until it is paid."
        breadcrumbs={[{ label: 'Purchases', href: '/purchases' }, { label: 'Warehouse Rent', href: '/purchases/rent' }, { label: 'New' }]}
      />
      <RentBillForm
        ledgers={ledgers}
        vendors={vendors.map((v) => ({ id: v.id, name: v.vendorName }))}
        taxCodes={tax.enabled ? codes.map((c) => ({ id: c.id, label: `${c.name} (${c.ratePct.toString()}%)` })) : []}
        currency={user.activeCompany.localCurrency}
        today={toDateInputValue(companyToday(user.activeCompany.timezone))}
        payee={
          vendor && vendors.some((v) => v.id === vendor)
            ? vendor
            : ledgers.length
              ? `ledger:${(ledgers.find((l) => l.value === ledger) ?? ledgers[0]).value}`
              : ''
        }
        amount={amount && /^\d+(\.\d{1,2})?$/.test(amount) ? amount : ''}
      />
    </div>
  );
}
