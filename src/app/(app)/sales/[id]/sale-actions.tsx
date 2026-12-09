'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { toast } from 'sonner';
import { CheckCircle2, Trash2, Pencil, Banknote, MoreHorizontal, Percent } from 'lucide-react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm';
import { postSalesInvoiceAction, deleteSalesInvoiceAction } from '@/server/actions/trading-actions';

export function canCancelSalesInvoice(
  status: string,
  perms: { canDelete: boolean; canReverse: boolean; canEdit?: boolean; canApprove?: boolean },
): boolean {
  // Deleting a draft takes Delete: Edit is a separate tick, as on the server.
  if (status === 'DRAFT') return perms.canDelete;
  if (status === 'POSTED' || status === 'REVERSED') {
    return perms.canDelete || perms.canReverse || Boolean(perms.canApprove);
  }
  return false;
}

export function SaleActions({
  id,
  status,
  outstanding,
  canApprove,
  canEdit,
  canDelete,
  canReverse,
  canReceipt,
  canDiscount = false,
}: {
  id: string;
  status: string;
  outstanding: boolean;
  canApprove: boolean;
  canEdit: boolean;
  canDelete: boolean;
  canReverse: boolean;
  canReceipt: boolean;
  /** May give a customer discount (the credit-note permission). */
  canDiscount?: boolean;
}) {
  const router = useRouter();
  const [confirm, setConfirm] = React.useState<'post' | null>(null);
  const [busy, setBusy] = React.useState(false);

  async function run(fn: () => Promise<{ ok: boolean; error?: string }>, success: string) {
    setBusy(true);
    try {
      const result = await fn();
      if (result.ok) {
        toast.success(success);
        router.refresh();
      } else {
        toast.error(result.error ?? 'The action could not be completed.');
      }
    } finally {
      setBusy(false);
    }
  }

  const canCancel = canCancelSalesInvoice(status, { canDelete, canReverse, canEdit, canApprove });

  return (
    <>
      {status === 'DRAFT' || status === 'POSTED' ? (
        canEdit ? (
          <Button variant="outline" asChild>
            <Link href={`/sales/${id}/edit`}>
              <Pencil />
              Edit Invoice
            </Link>
          </Button>
        ) : null
      ) : null}

      {status === 'DRAFT' && canApprove ? (
        <Button variant="accent" onClick={() => setConfirm('post')} loading={busy}>
          <CheckCircle2 />
          Post invoice
        </Button>
      ) : null}

      {canCancel ? (
        <InvoiceDeleteButton
          id={id}
          status={status}
          disabled={busy}
          onDeleted={() => {
            toast.success(
              status === 'POSTED'
                ? 'Invoice deleted. Stock, the customer balance and the ledger are back as they were.'
                : status === 'REVERSED'
                  ? 'Already deleted. Nothing further to do.'
                  : 'Invoice deleted.',
            );
            router.push('/sales');
          }}
        />
      ) : null}

      {status === 'POSTED' && canReceipt && outstanding ? (
        <Button asChild>
          <Link href={`/finance/receipts/new?invoice=${id}`}>
            <Banknote />
            Receive Payment
          </Link>
        </Button>
      ) : null}

      {status === 'POSTED' && canReceipt && canDiscount && outstanding ? (
        <Button asChild variant="outline" data-testid="give-discount">
          <Link href={`/finance/receipts/new?invoice=${id}&method=DISCOUNT`}>
            <Percent />
            Give Customer Discount
          </Link>
        </Button>
      ) : null}

      <ConfirmDialog
        open={confirm === 'post'}
        onOpenChange={(open) => !open && setConfirm(null)}
        title="Post this invoice?"
        description="Stock is relieved from the named batch and warehouse, cost of goods sold is recorded at the batch's landed cost, and the customer receivable is raised. All of it happens together or not at all."
        confirmLabel="Post invoice"
        variant="accent"
        onConfirm={() => run(() => postSalesInvoiceAction(id), 'Invoice posted.')}
      />
    </>
  );
}

/**
 * Actions menu on each sales row: Edit and Delete invoice.
 * The table is wide; this keeps delete on a single dropdown that stays in view.
 */
export function InvoiceActionsMenu({
  id,
  status,
  canEdit,
  canDelete,
  canReverse,
  canApprove,
}: {
  id: string;
  status: string;
  canEdit: boolean;
  canDelete: boolean;
  canReverse: boolean;
  canApprove?: boolean;
}) {
  const showEdit = canEdit && (status === 'DRAFT' || status === 'POSTED');
  const canCancel = canCancelSalesInvoice(status, { canDelete, canReverse, canEdit, canApprove });
  if (!showEdit && !canCancel) return null;

  return (
    <div
      className="flex justify-end"
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      <DropdownMenu.Root>
        <DropdownMenu.Trigger asChild>
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label="Invoice actions"
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
            }}
          >
            <MoreHorizontal />
            Actions
          </Button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            data-fid-pop
            align="end"
            sideOffset={4}
            className="animate-in-soft z-[110] min-w-48 rounded-lg border border-line bg-surface p-1 shadow-lg"
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
            }}
          >
            {showEdit ? (
              <DropdownMenu.Item asChild>
                <Link
                  href={`/sales/${id}/edit`}
                  className="flex cursor-pointer items-center gap-2 rounded-md px-3 py-2 text-sm outline-none hover:bg-forest-50 data-[highlighted]:bg-forest-50"
                >
                  <Pencil className="size-4" />
                  Edit invoice
                </Link>
              </DropdownMenu.Item>
            ) : null}
            {canCancel ? <InvoiceDeleteButton id={id} status={status} appearance="menu" /> : null}
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
    </div>
  );
}

/**
 * Delete on every invoice. Drafts are removed. Posted invoices are taken back
 * out of the books and off every list. Already-deleted invoices are removed
 * from the list; journals and stock history stay.
 */
export function InvoiceDeleteButton({
  id,
  status,
  disabled,
  appearance = 'button',
  onDeleted,
}: {
  id: string;
  status: string;
  disabled?: boolean;
  appearance?: 'button' | 'menu';
  onDeleted?: (result: { status: 'DELETED' | 'REVERSED' }) => void;
}) {
  const router = useRouter();
  const [open, setOpen] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const posted = status === 'POSTED';
  const reversed = status === 'REVERSED';

  function openConfirm(event?: React.SyntheticEvent) {
    event?.preventDefault();
    event?.stopPropagation();
    setOpen(true);
  }

  const dialog = (
    <ConfirmDialog
      open={open}
      onOpenChange={setOpen}
      title={posted ? 'Delete this invoice?' : reversed ? 'This invoice is already deleted' : 'Delete this draft?'}
      description={
        posted
          ? 'Stock returns to the warehouse it left and the customer balance and ledger are put back as they were. The invoice disappears from every list and total. The audit log keeps a record of who deleted it and why.'
          : reversed
            ? 'It is already gone from the lists and totals. There is nothing further to do.'
            : 'The stock this draft was holding is released back to the warehouse.'
      }
      confirmLabel={reversed ? 'Close' : posted ? 'Delete invoice' : 'Delete draft'}
      variant="danger"
      requireReason={posted}
      reasonLabel="Why is this invoice being deleted?"
      onConfirm={async (reason) => {
        setBusy(true);
        try {
          const result = await deleteSalesInvoiceAction(id, posted ? reason : undefined);
          if (!result.ok) {
            throw new Error(result.error ?? 'The invoice could not be deleted.');
          }
          if (onDeleted) onDeleted(result.data);
          else {
            toast.success(result.data.status === 'DELETED' ? 'Draft deleted.' : 'Invoice deleted.');
            router.push('/sales');
            router.refresh();
          }
        } finally {
          setBusy(false);
        }
      }}
    />
  );

  if (appearance === 'menu') {
    return (
      <>
        <DropdownMenu.Item
          disabled={disabled || busy}
          className="flex cursor-pointer items-center gap-2 rounded-md px-3 py-2 text-sm text-red-700 outline-none hover:bg-red-50 data-[highlighted]:bg-red-50 data-[disabled]:opacity-50"
          onSelect={(event) => {
            event.preventDefault();
            openConfirm();
          }}
        >
          <Trash2 className="size-4" />
          {posted ? 'Delete invoice' : reversed ? 'Deleted' : 'Delete draft'}
        </DropdownMenu.Item>
        {dialog}
      </>
    );
  }

  return (
    <>
      <Button
        type="button"
        variant="outline"
        disabled={disabled || busy}
        className="border-red-200 text-red-700 hover:border-red-300 hover:bg-red-50 hover:text-red-800"
        onClick={openConfirm}
      >
        <Trash2 />
        {posted ? 'Delete invoice' : reversed ? 'Deleted' : 'Delete draft'}
      </Button>
      {dialog}
    </>
  );
}
