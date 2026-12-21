'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import Link from 'next/link';
import { CheckCircle2, Pencil, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm';
import { postCreditNoteAction, reverseCreditNoteAction } from '@/server/actions/compliance-actions';

export function CreditNoteActions({
  id,
  label,
  status,
  returnsStock,
  basePath,
}: {
  id: string;
  label: string;
  status: string;
  returnsStock: boolean;
  basePath: string;
}) {
  const router = useRouter();
  const [posting, setPosting] = React.useState(false);
  const [confirmPost, setConfirmPost] = React.useState(false);
  const [confirmReverse, setConfirmReverse] = React.useState(false);

  return (
    <>
      {status === 'DRAFT' || status === 'POSTED' ? (
        <Button asChild size="sm" variant="outline">
          <Link href={`${basePath}/${id}/edit`} data-testid="credit-note-edit">
            <Pencil />
            Edit
          </Link>
        </Button>
      ) : null}
      {status === 'DRAFT' ? (
        <Button size="sm" variant="accent" loading={posting} onClick={() => setConfirmPost(true)}>
          <CheckCircle2 />
          Post
        </Button>
      ) : null}
      {status === 'POSTED' ? (
        <Button size="sm" variant="outline" onClick={() => setConfirmReverse(true)}>
          <Trash2 />
          Delete
        </Button>
      ) : null}

      <ConfirmDialog
        open={confirmPost}
        onOpenChange={setConfirmPost}
        title={`Post ${label}?`}
        description={
          returnsStock
            ? 'The party ledger is credited, the coffee comes back into the warehouse at its landed cost, and the same cost is taken back out of cost of sales.'
            : 'The party ledger is credited and the amount is recorded against returns rather than netted into revenue.'
        }
        confirmLabel="Post"
        onConfirm={async () => {
          setPosting(true);
          try {
            const result = await postCreditNoteAction(id);
            if (result.ok) {
              toast.success(`${label} posted.`);
              router.refresh();
            } else {
              throw new Error(result.error);
            }
          } finally {
            setPosting(false);
          }
        }}
      />

      <ConfirmDialog
        open={confirmReverse}
        onOpenChange={setConfirmReverse}
        title={`Delete ${label}?`}
        description={
          returnsStock
            ? 'The note is taken back out of the books and the coffee it brought back is taken out of the warehouse again. If it has since been sold on, the deletion will be refused.'
            : 'The note is taken back out of the books and disappears from every list and total.'
        }
        confirmLabel="Delete"
        variant="danger"
        requireReason
        reasonLabel="Why is this being deleted?"
        onConfirm={async (reason) => {
          const result = await reverseCreditNoteAction(id, reason ?? '');
          if (result.ok) {
            toast.success(`${label} deleted.`);
            router.push(basePath);
            router.refresh();
          } else {
            throw new Error(result.error);
          }
        }}
      />
    </>
  );
}
