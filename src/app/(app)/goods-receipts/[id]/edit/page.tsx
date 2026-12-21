import type { Metadata } from 'next';
import { notFound, redirect } from 'next/navigation';
import { requirePageAccess } from '@/lib/auth/guards';
import { warehouseScope } from '@/lib/auth/scope';
import { PERMISSIONS } from '@/lib/constants';
import { prisma } from '@/lib/db';
import { toDateInputValue } from '@/lib/format';
import { PageHeader } from '@/components/shared/page-header';
import { GoodsReceiptEditForm } from '@/app/(app)/goods-receipts/[id]/edit/edit-form';

export const metadata: Metadata = { title: 'Edit goods receipt' };
export const dynamic = 'force-dynamic';

/** Correct a goods receipt (client, 21 Dec: everything editable). */
export default async function EditGoodsReceiptPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await requirePageAccess(PERMISSIONS.PURCHASES_EDIT);
  const companyId = user.activeCompany.id;
  const r = await prisma.goodsReceipt.findFirst({ where: { id, companyId }, include: { purchaseContract: { select: { contractReference: true } } } });
  if (!r) notFound();
  if (r.status !== 'POSTED' && r.status !== 'DRAFT') redirect('/goods-receipts');
  const allowed = warehouseScope(user);
  const warehouses = await prisma.warehouse.findMany({
    where: { companyId, OR: [{ status: 'ACTIVE', ...(allowed ? { id: { in: allowed } } : {}) }, { id: r.warehouseId }] },
    orderBy: { name: 'asc' },
    select: { id: true, name: true },
  });
  return (
    <div className="space-y-6">
      <PageHeader
        title={`Edit receipt — ${r.purchaseContract.contractReference}`}
        description="Correct the date, the warehouse, the reference or the notes. A new warehouse moves the coffee this receipt brought in; a new date moves its stock movements and entry. Quantities are corrected on the purchase order."
        breadcrumbs={[{ label: 'Goods Receipts', href: '/goods-receipts' }, { label: r.grnNumber }, { label: 'Edit' }]}
      />
      <GoodsReceiptEditForm
        id={r.id}
        warehouses={warehouses}
        initial={{ receiptDate: toDateInputValue(r.receiptDate), warehouseId: r.warehouseId, reference: r.reference ?? '', notes: r.notes ?? '' }}
      />
    </div>
  );
}
