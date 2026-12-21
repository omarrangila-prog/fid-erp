import type { Metadata } from 'next';
import { notFound, redirect } from 'next/navigation';
import { requirePageAccess, can } from '@/lib/auth/guards';
import { warehouseScope } from '@/lib/auth/scope';
import { PERMISSIONS } from '@/lib/constants';
import { prisma } from '@/lib/db';
import { dec } from '@/lib/money';
import { getRoastableStock, getRoasting } from '@/lib/services/roasting';
import { getBatchCostings } from '@/lib/services/landed-cost';
import { companyToday, toDateInputValue } from '@/lib/format';
import { PageHeader } from '@/components/shared/page-header';
import { SendToRoasterForm } from '@/app/(app)/roasting/new/send-form';
import { CompleteRoastingForm, type CompletionInitial } from '@/app/(app)/roasting/[id]/roasting-forms';

export const metadata: Metadata = { title: 'Edit roasting' };
export const dynamic = 'force-dynamic';

/**
 * Correct a roasting (client, 21 Dec: everything editable). At the roaster:
 * what was sent. Completed: the completion — date, loss, roaster and bill.
 */
export default async function EditRoastingPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await requirePageAccess(PERMISSIONS.INVENTORY_ADJUST);
  const companyId = user.activeCompany.id;
  const local = user.activeCompany.localCurrency;
  const showCost = can(user, PERMISSIONS.PURCHASE_COST_VIEW);
  const r = await getRoasting(companyId, id);
  if (!r) notFound();
  if (r.status === 'CANCELLED') redirect(`/roasting/${id}`);
  const today = toDateInputValue(companyToday(user.activeCompany.timezone));
  const header = (
    <PageHeader
      title={`Edit ${r.roastingNumber}`}
      description={
        r.status === 'COMPLETED'
          ? 'Correct the completion. It is undone and done again with these figures; the roasted batch keeps its number. Possible while none of the roasted coffee has been sold or moved.'
          : 'Correct what was sent. The green coffee goes back on the shelf and leaves again as corrected, under the same roasting number.'
      }
      breadcrumbs={[{ label: 'Coffee Roasting', href: '/roasting' }, { label: r.roastingNumber, href: `/roasting/${id}` }, { label: 'Edit' }]}
    />
  );
  const vendors = await prisma.vendor.findMany({
    where: { companyId, status: 'ACTIVE', OR: [{ isRoaster: true }, ...(r.vendorId ? [{ id: r.vendorId }] : [])] },
    orderBy: { vendorName: 'asc' },
    select: { id: true, vendorName: true, vendorCode: true },
  });
  const vendorOptions = vendors.map((v) => ({ value: v.id, label: v.vendorName, hint: v.vendorCode }));

  if (r.status === 'IN_ROASTING') {
    const allowed = warehouseScope(user);
    const stock = (await getRoastableStock(companyId)).filter((s) => !allowed || allowed.includes(s.warehouseId));
    // The coffee at the roaster comes back before it leaves again, so it counts as available here.
    const row = await prisma.roastingBatch.findUniqueOrThrow({ where: { id }, select: { greenBatchId: true, warehouseId: true } });
    const own = stock.find((s) => s.batchId === row.greenBatchId && s.warehouseId === row.warehouseId);
    if (own) own.availableKg = own.availableKg.plus(r.inputKg);
    else {
      const [batch, warehouse, [costing]] = await Promise.all([
        prisma.batch.findUniqueOrThrow({ where: { id: row.greenBatchId }, select: { batchNumber: true, item: { select: { itemName: true } }, lot: { select: { lotNumber: true } } } }),
        prisma.warehouse.findUniqueOrThrow({ where: { id: row.warehouseId }, select: { name: true } }),
        getBatchCostings({ companyId, batchIds: [row.greenBatchId] }),
      ]);
      stock.unshift({
        batchId: row.greenBatchId,
        warehouseId: row.warehouseId,
        batchNumber: batch.batchNumber,
        itemName: batch.item.itemName,
        lotNumber: batch.lot.lotNumber,
        reference: r.orderReference,
        warehouseName: warehouse.name,
        availableKg: r.inputKg,
        perKgLocal: dec(costing?.landedPerKgLocal ?? 0),
        perKgUsd: dec(costing?.landedPerKgUsd ?? 0),
      });
    }
    return (
      <div className="space-y-6">
        {header}
        <SendToRoasterForm
          today={today}
          currency={local}
          canCreateRoaster={can(user, PERMISSIONS.VENDORS_CREATE)}
          vendors={vendorOptions}
          edit={{ id, choice: `${row.greenBatchId}:${row.warehouseId}`, kg: r.inputKg.toString(), date: toDateInputValue(r.sentDate), vendorId: r.vendorId, notes: r.notes ?? '' }}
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
        />
      </div>
    );
  }

  // Completed: the completion as saved.
  const [cashAccounts, charges] = await Promise.all([
    prisma.cashBankAccount.findMany({ where: { companyId, status: 'ACTIVE' }, orderBy: [{ accountType: 'asc' }, { name: 'asc' }], select: { id: true, name: true, currency: true } }),
    prisma.expense.findMany({
      where: { companyId, roastingBatchId: id, status: 'POSTED' },
      orderBy: [{ createdAt: 'asc' }, { expenseNumber: 'asc' }],
      select: { description: true, amount: true, currency: true, rateToUsd: true, rateLocalPerUsd: true, cashBankAccountId: true, vendorId: true, reference: true },
    }),
  ]);
  const orderRate = r.greenCostUsd.greaterThan(0) ? r.greenCostLocal.dividedBy(r.greenCostUsd) : dec(1);
  const initial: CompletionInitial = {
    date: r.completedDate ? toDateInputValue(r.completedDate) : '',
    lossKg: r.lossKg?.toString() ?? '',
    abnormalKg: r.abnormalLossKg.isZero() ? '' : r.abnormalLossKg.toString(),
    notes: r.notes ?? '',
    charges: charges.map((c, i) => ({
      // Saved as "<what> — roasting RST-… · …": the form takes only what it is.
      description: (c.description ?? '').split(' — roasting ')[0].trim() || (i === 0 ? 'Roasting bill' : 'Charge'),
      // The bill was worked out from the roaster's rate: shown as that rate again.
      perKg: i === 0 && r.roastRatePerKg ? r.roastRatePerKg.toString() : '',
      amount: i === 0 && r.roastRatePerKg ? '' : dec(c.amount).toString(),
      currency: c.currency,
      rate: (c.currency === 'USD' ? dec(c.rateLocalPerUsd) : dec(c.rateToUsd)).toString(),
      paid: c.cashBankAccountId ? 'PAID' : 'UNPAID',
      vendorId: c.vendorId,
      cashBankAccountId: c.cashBankAccountId,
      reference: c.reference ?? '',
    })),
  };
  return (
    <div className="space-y-6">
      {header}
      <CompleteRoastingForm
        id={r.id}
        initial={initial}
        inputKg={r.inputKg.toString()}
        greenCostLocal={showCost ? r.greenCostLocal.toString() : null}
        greenCostPerKgLocal={showCost ? r.greenCostPerKgLocal.toString() : null}
        canCreateRoaster={can(user, PERMISSIONS.VENDORS_CREATE)}
        today={today}
        sentDate={toDateInputValue(r.sentDate)}
        localCurrency={local}
        orderRate={orderRate.toDecimalPlaces(6).toString()}
        vendors={vendorOptions}
        defaultVendorId={r.vendorId}
        cashAccounts={cashAccounts.map((a) => ({ value: a.id, label: a.name, hint: a.currency, currency: a.currency }))}
      />
    </div>
  );
}
