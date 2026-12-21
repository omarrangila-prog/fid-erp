'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Pencil } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter } from '@/components/ui/dialog';
import { Input, Textarea } from '@/components/ui/input';
import { Field } from '@/components/ui/field';
import { editChequeDetailsAction } from '@/server/actions/finance-actions';

type Details = { chequeNumber: string; chequeDate: string; bankName: string; beneficiary: string; notes: string };

/** Correct a cheque's own details. The amount and party are corrected on its receipt or payment. */
export function ChequeEditButton({ chequeId, initial }: { chequeId: string; initial: Details }) {
  const router = useRouter();
  const [open, setOpen] = React.useState(false);
  const [v, setV] = React.useState(initial);
  const [error, setError] = React.useState<string | null>(null);
  const [pending, startTransition] = React.useTransition();
  const set = (key: keyof Details) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setV((p) => ({ ...p, [key]: e.target.value }));
  const save = () =>
    startTransition(async () => {
      setError(null);
      const result = await editChequeDetailsAction(chequeId, v);
      if (!result?.ok) {
        setError(result?.error ?? 'Could not save.');
        return;
      }
      toast.success(result.message);
      setOpen(false);
      router.refresh();
    });
  return (
    <>
      <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)} data-testid="cheque-edit">
        <Pencil />
        Edit details
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent title="Correct the cheque" description="The amount and the party come from the receipt or payment, and are corrected there.">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Cheque number" required>
              <Input value={v.chequeNumber} onChange={set('chequeNumber')} />
            </Field>
            <Field label="Cheque date" required>
              <Input type="date" value={v.chequeDate} onChange={set('chequeDate')} />
            </Field>
            <Field label="Drawee bank">
              <Input value={v.bankName} onChange={set('bankName')} />
            </Field>
            <Field label="Beneficiary">
              <Input value={v.beneficiary} onChange={set('beneficiary')} />
            </Field>
            <Field label="Notes" className="sm:col-span-2">
              <Textarea rows={2} value={v.notes} onChange={set('notes')} />
            </Field>
          </div>
          {error ? <p className="text-xs font-medium text-red-600">{error}</p> : null}
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)} disabled={pending}>
              Cancel
            </Button>
            <Button onClick={save} loading={pending} disabled={!v.chequeNumber.trim() || !v.chequeDate}>
              Save correction
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
