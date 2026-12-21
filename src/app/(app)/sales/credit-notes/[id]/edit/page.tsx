import type { Metadata } from 'next';
import { CreditNoteEditPage } from '@/components/credit-notes/edit-page';

export const metadata: Metadata = { title: 'Edit Credit Note' };
export const dynamic = 'force-dynamic';

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <CreditNoteEditPage id={id} type="CUSTOMER" basePath="/sales/credit-notes" crumbs={[{ label: 'Sales', href: '/sales' }, { label: 'Credit Notes', href: '/sales/credit-notes' }]} />;
}
