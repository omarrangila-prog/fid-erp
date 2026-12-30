import type { Metadata } from 'next';
import Link from 'next/link';
import { Flame } from 'lucide-react';
import { requirePageAccess } from '@/lib/auth/guards';
import { PERMISSIONS } from '@/lib/constants';
import { getBlend } from '@/lib/services/blending';
import { PageHeader } from '@/components/shared/page-header';
import { EmptyState } from '@/components/ui/feedback';
import { Button } from '@/components/ui/button';
import { BlendForm } from '@/app/(app)/blending/blend-form';
import { blendInitial, loadBlendForm } from '@/app/(app)/blending/form-data';

export const metadata: Metadata = { title: 'New blend' };
export const dynamic = 'force-dynamic';

export default async function NewBlendPage({ searchParams }: { searchParams: Promise<{ from?: string }> }) {
  const { from } = await searchParams;
  const user = await requirePageAccess(PERMISSIONS.INVENTORY_ADJUST);
  const [form, source] = await Promise.all([loadBlendForm(user), from ? getBlend(user.activeCompany.id, from) : null]);
  return (
    <div className="space-y-6">
      <PageHeader
        title={source ? `Make ${source.name} again` : 'New blend'}
        description="Mix roasted coffees by percentage, add the blending expense, and see what one KG of the blend costs."
        breadcrumbs={[{ label: 'Inventory', href: '/inventory' }, { label: 'Blend Calculation', href: '/blending' }, { label: 'New blend' }]}
      />
      {form.stock.length === 0 ? (
        <EmptyState
          icon={Flame}
          title="No roasted coffee in stock"
          description="A blend is made of roasted coffee. Send green coffee to the roaster and receive it back first."
          action={
            <Button asChild>
              <Link href="/roasting">Open Coffee Roasting</Link>
            </Button>
          }
        />
      ) : (
        <BlendForm {...form} initial={source ? blendInitial(source, form.stock, { today: form.today }) : undefined} />
      )}
    </div>
  );
}
