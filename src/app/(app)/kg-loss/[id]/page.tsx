import { notFound, redirect } from 'next/navigation';
import { requirePageAccess } from '@/lib/auth/guards';
import { PERMISSIONS } from '@/lib/constants';
import { prisma } from '@/lib/db';

export const dynamic = 'force-dynamic';

/** A KG loss lives on its shipment: the journal's link to one opens it there. */
export default async function KgLossPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await requirePageAccess(PERMISSIONS.SHIPMENTS_VIEW);
  const loss = await prisma.kgLoss.findFirst({ where: { id, companyId: user.activeCompany.id }, select: { shipmentId: true } });
  if (!loss) notFound();
  redirect(`/shipments/${loss.shipmentId}#kg-loss`);
}
