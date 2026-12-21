import type { Metadata } from 'next';
import { notFound, redirect } from 'next/navigation';
import { requirePageAccess } from '@/lib/auth/guards';
import { PERMISSIONS } from '@/lib/constants';
import { prisma } from '@/lib/db';
import { toDateInputValue } from '@/lib/format';
import { PageHeader } from '@/components/shared/page-header';
import { SettlementEditForm } from '@/app/(app)/agents/settlements/[id]/edit/settlement-edit-form';

export const metadata: Metadata = { title: 'Edit agent settlement' };
export const dynamic = 'force-dynamic';

const KIND = { COLLECTION: 'Collections handed over', COMMISSION: 'Commission paid', COMMISSION_OFFSET: 'Commission set off against collections' } as const;

/** Correct a posted agent settlement (client, 21 Dec: everything editable). */
export default async function EditAgentSettlementPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await requirePageAccess(PERMISSIONS.ACCOUNTING_POST);
  const companyId = user.activeCompany.id;
  const s = await prisma.agentSettlement.findFirst({ where: { id, companyId }, include: { agent: { select: { id: true, agentName: true } } } });
  if (!s) notFound();
  if (s.status !== 'POSTED') redirect(`/agents/${s.agentId}`);
  const accounts = await prisma.cashBankAccount.findMany({
    where: { companyId, OR: [{ status: 'ACTIVE' }, ...(s.cashBankAccountId ? [{ id: s.cashBankAccountId }] : [])] },
    orderBy: [{ accountType: 'asc' }, { name: 'asc' }],
    select: { id: true, name: true, currency: true },
  });
  return (
    <div className="space-y-6">
      <PageHeader
        title={`Edit ${s.settlementNumber}`}
        description={`${KIND[s.direction as keyof typeof KIND] ?? s.direction} — ${s.agent.agentName}. Saving takes the settlement back out of the books and posts it again as corrected, under the same number.`}
        breadcrumbs={[{ label: 'Agents', href: '/agents' }, { label: s.agent.agentName, href: `/agents/${s.agent.id}` }, { label: s.settlementNumber }, { label: 'Edit' }]}
      />
      <SettlementEditForm
        id={s.id}
        backHref={`/agents/${s.agent.id}`}
        movesMoney={s.direction !== 'COMMISSION_OFFSET'}
        localCurrency={user.activeCompany.localCurrency}
        accounts={accounts}
        initial={{
          settlementDate: toDateInputValue(s.settlementDate),
          cashBankAccountId: s.cashBankAccountId ?? '',
          currency: s.currency,
          amount: s.amount.toString(),
          rateToUsd: s.rateToUsd.toString(),
          rateLocalPerUsd: s.rateLocalPerUsd.toString(),
          reference: s.reference ?? '',
          notes: s.notes ?? '',
        }}
      />
    </div>
  );
}
