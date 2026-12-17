'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm';
import { deleteSampleAction } from '@/server/actions/sample-actions';

export function SampleDeleteButton({ id, sampleNumber }: { id: string; sampleNumber: string }) {
  const router = useRouter();
  const [open, setOpen] = React.useState(false);
  const run = async (reason: string) => {
    const result = await deleteSampleAction(id, reason);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    toast.success(result.data.message);
    setOpen(false);
    router.refresh();
  };
  return (
    <>
      <Button type="button" variant="outline" onClick={() => setOpen(true)} data-testid="sample-delete">
        <Trash2 />
        Delete
      </Button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={`Delete ${sampleNumber}?`}
        description="The KG go back to the batch and the entry is reversed, including any amount received."
        confirmLabel="Delete sample"
        variant="danger"
        requireReason
        onConfirm={run}
      />
    </>
  );
}
