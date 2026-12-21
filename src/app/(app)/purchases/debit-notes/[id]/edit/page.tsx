import type { Metadata } from 'next';
import { CreditNoteEditPage } from '@/components/credit-notes/edit-page';

export const metadata: Metadata = { title: 'Edit Debit Note' };
export const dynamic = 'force-dynamic';

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <CreditNoteEditPage id={id} type="VENDOR" basePath="/purchases/debit-notes" crumbs={[{ label: 'Purchases', href: '/purchases' }, { label: 'Debit Notes', href: '/purchases/debit-notes' }]} />;
}
