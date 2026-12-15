import type { Metadata } from 'next';
import { requirePageAccess, can } from '@/lib/auth/guards';
import { warehouseScope } from '@/lib/auth/scope';
import { PERMISSIONS } from '@/lib/constants';
import { prisma } from '@/lib/db';
import { getRoastableStock } from '@/lib/services/roasting';
import { companyToday, toDateInputValue } from '@/lib/format';
import { PageHeader } from '@/components/shared/page-header';
import { EmptyState } from '@/components/ui/feedback';
import { SendToRoasterForm } from '@/app/(app)/roasting/new/send-form';

export const metadata: Metadata = { title: 'Send to Roaster' };
export const dynamic = 'force-dynamic';

export default async function NewRoastingPage() {
  const user = await requirePageAccess(PERMISSIONS.INVENTORY_ADJUST);
  const companyId = user.activeCompany.id;
  const showCost = can(user, PERMISSIONS.PURCHASE_COST_VIEW);
  const allowed = warehouseScope(user);
  const [stock, vendors] = await Promise.all([
    getRoastableStock(companyId).then((rows) => (allowed ? rows.filter((r) => allowed.includes(r.warehouseId)) : rows)),
    prisma.vendor.findMany({ where: { companyId, status: 'ACTIVE', isRoaster: true }, orderBy: { vendorName: 'asc' }, select: { id: true, vendorName: true, vendorCode: true } }),
  ]);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Send to Roaster"
        description="Green coffee leaves stock at its landed cost per KG — the whole batch quantity — and waits at the roaster until the roasted coffee comes back."
        breadcrumbs={[{ label: 'Inventory', href: '/inventory' }, { label: 'Coffee Roasting', href: '/roasting' }, { label: 'Send to roaster' }]}
      />
      {stock.length === 0 ? (
        <EmptyState title="No green coffee in stock" description="Only green coffee with KG available in a warehouse can be sent to the roaster." />
      ) : (
        <SendToRoasterForm
          today={toDateInputValue(companyToday(user.activeCompany.timezone))}
          currency={user.activeCompany.localCurrency}
          stock={stock.map((s) => ({
            value: `${s.batchId}:${s.warehouseId}`,
            batchId: s.batchId,
            warehouseId: s.warehouseId,
            label: `${s.batchNumber} · ${s.itemName}`,
            hint: `${s.reference} · ${s.warehouseName} · Lot ${s.lotNumber}`,
            availableKg: s.availableKg.toString(),
            perKgLocal: showCost ? s.perKgLocal.toString() : null,
            perKgUsd: showCost ? s.perKgUsd.toString() : null,
          }))}
          canCreateRoaster={can(user, PERMISSIONS.VENDORS_CREATE)}
          vendors={vendors.map((v) => ({ value: v.id, label: v.vendorName, hint: v.vendorCode }))}
        />
      )}
    </div>
  );
}
