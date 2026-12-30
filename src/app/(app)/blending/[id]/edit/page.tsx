import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { requirePageAccess } from '@/lib/auth/guards';
import { PERMISSIONS } from '@/lib/constants';
import { getBlend } from '@/lib/services/blending';
import { formatQuantityKg } from '@/lib/format';
import { PageHeader } from '@/components/shared/page-header';
import { Callout } from '@/components/ui/feedback';
import { BlendForm } from '@/app/(app)/blending/blend-form';
import { blendInitial, loadBlendForm } from '@/app/(app)/blending/form-data';

export const metadata: Metadata = { title: 'Edit blend' };
export const dynamic = 'force-dynamic';

export default async function EditBlendPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await requirePageAccess(PERMISSIONS.INVENTORY_ADJUST);
  const blend = await getBlend(user.activeCompany.id, id);
  if (!blend) notFound();
  const form = await loadBlendForm(user, blend);
  const gone = blend.outputKg.minus(blend.onHandKg);
  return (
    <div className="space-y-6">
      <PageHeader
        title={`Edit ${blend.name}`}
        description="Everything can be corrected. The roasted coffee goes back to stock and the blend is made again with these figures, under the same batch."
        breadcrumbs={[{ label: 'Blend Calculation', href: '/blending' }, { label: blend.name, href: `/blending/${id}` }, { label: 'Edit' }]}
      />
      {gone.greaterThan(0) ? (
        <Callout tone="warning" title={`${formatQuantityKg(gone)} of this blend has been sold or moved`}>
          Its cost is already in those documents, so the blend cannot be changed. Delete the invoice or movement first.
        </Callout>
      ) : (
        <BlendForm {...form} initial={blendInitial(blend, form.stock)} editId={id} />
      )}
    </div>
  );
}
