import { notFound, redirect } from 'next/navigation';
import { requirePageAccess, can } from '@/lib/auth/guards';
import { PERMISSIONS } from '@/lib/constants';
import { prisma } from '@/lib/db';
import { dec } from '@/lib/money';
import { toDateInputValue } from '@/lib/format';
import { PageHeader } from '@/components/shared/page-header';
import { CreditNoteForm, type CreditNoteInitial } from '@/components/credit-notes/credit-note-form';
import { loadCreditNoteFormData } from '@/components/credit-notes/data';

/**
 * Correct a credit note (customer) or debit note (supplier) under its own
 * number (client, 21 Dec: everything editable).
 */
export async function CreditNoteEditPage({ id, type, basePath, crumbs }: { id: string; type: 'CUSTOMER' | 'VENDOR'; basePath: string; crumbs: Array<{ label: string; href?: string }> }) {
  const user = await requirePageAccess(PERMISSIONS.CREDIT_NOTES_CREATE);
  const companyId = user.activeCompany.id;
  const note = await prisma.creditNote.findFirst({ where: { id, companyId, type }, include: { lines: { orderBy: { lineNumber: 'asc' } } } });
  if (!note) notFound();
  if (note.status !== 'DRAFT' && note.status !== 'POSTED') redirect(`${basePath}/${id}`);
  const data = await loadCreditNoteFormData(companyId, type);
  const partyId = note.customerId ?? note.vendorId ?? '';
  // A party made inactive since stays choosable on its own note.
  if (!data.parties.some((p) => p.id === partyId)) {
    const party = note.customerId
      ? await prisma.customer.findUnique({ where: { id: note.customerId }, select: { customerName: true, primaryCurrency: true } }).then((c) => c && { name: c.customerName, currency: c.primaryCurrency })
      : await prisma.vendor.findUnique({ where: { id: partyId }, select: { vendorName: true, primaryCurrency: true } }).then((v) => v && { name: v.vendorName, currency: v.primaryCurrency });
    if (party) data.parties.push({ id: partyId, ...party });
  }
  const initial: CreditNoteInitial = {
    id: note.id,
    status: note.status,
    partyId,
    documentId: note.salesInvoiceId ?? note.purchaseContractId ?? null,
    creditDate: toDateInputValue(note.creditDate),
    currency: note.currency,
    rateToUsd: note.rateToUsd.toString(),
    rateLocalPerUsd: note.rateLocalPerUsd.toString(),
    reason: note.reason,
    reference: note.reference ?? '',
    notes: note.notes ?? '',
    lines: note.lines.map((l) => ({
      description: l.description,
      mode: l.batchId ? ('STOCK' as const) : ('VALUE' as const),
      batchId: l.batchId,
      warehouseId: l.warehouseId ?? '',
      quantityKg: dec(l.quantityKg).greaterThan(0) ? l.quantityKg.toString() : '',
      unitPrice: dec(l.unitPrice).greaterThan(0) ? l.unitPrice.toString() : '',
      amount: l.batchId ? '' : l.lineTotal.toString(),
      taxCodeId: l.taxCodeId ?? '',
    })),
  };
  return (
    <div className="space-y-6">
      <PageHeader
        title={`Edit ${type === 'CUSTOMER' ? 'credit' : 'debit'} note — ${data.parties.find((p) => p.id === partyId)?.name ?? ''}`}
        description={
          note.status === 'POSTED'
            ? 'Saving takes the posted note back out of the books (and any coffee it returned out of stock) and posts it again as corrected, under the same number.'
            : 'Correct the draft before it is posted.'
        }
        breadcrumbs={[...crumbs, { label: 'Note', href: `${basePath}/${id}` }, { label: 'Edit' }]}
      />
      <CreditNoteForm type={type} basePath={basePath} canCreateParty={can(user, type === 'CUSTOMER' ? PERMISSIONS.CUSTOMERS_CREATE : PERMISSIONS.VENDORS_CREATE)} initial={initial} {...data} />
    </div>
  );
}
