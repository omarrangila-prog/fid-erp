'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm';
import { deleteBlendAction } from '@/server/actions/blending-actions';

/** Delete a blend: its roasted coffee goes back to stock and it shows nowhere. */
export function BlendDeleteButton({ id, name }: { id: string; name: string }) {
  const router = useRouter();
  const [open, setOpen] = React.useState(false);
  const run = async (reason: string) => {
    const result = await deleteBlendAction(id, reason);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    toast.success(result.data.message);
    setOpen(false);
    router.push('/blending');
  };
  return (
    <>
      <Button type="button" variant="danger" onClick={() => setOpen(true)} data-testid="blend-delete">
        <Trash2 />
        Delete
      </Button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={`Delete ${name}?`}
        description="The roasted coffees go back to stock at their own cost, the blending expense is taken back, and the blend will not show anywhere. Only while none of it has been sold or moved."
        confirmLabel="Delete"
        variant="danger"
        requireReason
        onConfirm={run}
      />
    </>
  );
}
