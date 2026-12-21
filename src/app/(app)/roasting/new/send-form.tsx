'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Flame } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input, Textarea } from '@/components/ui/input';
import { Field } from '@/components/ui/field';
import { Combobox, type ComboOption } from '@/components/ui/combobox';
import { MasterSelect } from '@/components/shared/master-select';
import { roasterCreateSpec } from '@/components/shared/master-specs';
import { useClientKey } from '@/lib/use-client-key';
import { Card, CardContent } from '@/components/ui/card';
import { editRoastingDispatchAction, sendToRoasterAction } from '@/server/actions/roasting-actions';

export type RoastableChoice = ComboOption & {
  batchId: string;
  warehouseId: string;
  availableKg: string;
  /** Landed cost per KG, or null when this person may not see costs. */
  perKgLocal: string | null;
  perKgUsd: string | null;
};

const fmtKg = (v: number) => `${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 3 })} KG`;
const fmtMoney = (v: number, currency: string) => `${currency} ${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const validKg = (v: string) => /^\d+(\.\d{1,3})?$/.test(v.trim()) && Number(v) > 0;
// A preview only, in whole grams × cost in 1e-8 units; the server works in decimals.
const preview = (kg: string, perKg: string) => (Math.round(Number(kg) * 1000) * Math.round(Number(perKg) * 1e8)) / 1e11;

/** A roasting still at the roaster, as saved, to correct it. */
export type DispatchInitial = { id: string; choice: string; kg: string; date: string; vendorId: string | null; notes: string };

export function SendToRoasterForm({
  stock,
  vendors,
  today,
  currency,
  canCreateRoaster,
  edit,
}: {
  stock: RoastableChoice[];
  vendors: ComboOption[];
  today: string;
  currency: string;
  canCreateRoaster: boolean;
  edit?: DispatchInitial;
}) {
  const router = useRouter();
  const clientKey = useClientKey();
  // The coffee has left for good once saved; the button stays off while the batch opens.
  const [sent, setSent] = React.useState(false);
  const [choice, setChoice] = React.useState<string | null>(edit?.choice ?? (stock.length === 1 ? stock[0].value : null));
  const [kg, setKg] = React.useState(edit?.kg ?? '');
  const [date, setDate] = React.useState(edit?.date ?? today);
  const [vendorId, setVendorId] = React.useState<string | null>(edit?.vendorId ?? null);
  const [notes, setNotes] = React.useState(edit?.notes ?? '');
  const [pending, startTransition] = React.useTransition();
  const picked = stock.find((s) => s.value === choice) ?? null;

  const error = !picked
    ? null
    : kg.trim() === ''
      ? null
      : !validKg(kg)
        ? 'Enter the batch quantity in KG (up to three decimals).'
        : Number(kg) > Number(picked.availableKg)
          ? `Only ${fmtKg(Number(picked.availableKg))} available — the quantity cannot be more than that.`
          : null;

  const submit = () => {
    if (!picked || !validKg(kg) || error || !date || !vendorId || sent) return;
    startTransition(async () => {
      const fields = {
        greenBatchId: picked.batchId,
        warehouseId: picked.warehouseId,
        inputKg: kg.trim(),
        sentDate: date,
        vendorId,
        notes: notes.trim() || null,
        clientKey: clientKey(),
      };
      const result = edit ? await editRoastingDispatchAction({ ...fields, id: edit.id }) : await sendToRoasterAction(fields);
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      setSent(true);
      toast.success(result.data.message);
      router.push(`/roasting/${result.data.id}`);
    });
  };

  return (
    <Card>
      <CardContent className="space-y-4 pt-6">
        <Field label="Green coffee (batch and warehouse)" htmlFor="roast-batch" required hint={picked ? `${picked.hint ?? ''} · ${fmtKg(Number(picked.availableKg))} available` : undefined}>
          <Combobox id="roast-batch" options={stock} value={choice} onChange={setChoice} placeholder="Choose the green coffee batch…" wrap />
        </Field>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Batch quantity (KG)" htmlFor="roast-kg" required error={error ?? undefined}>
            <Input id="roast-kg" inputMode="decimal" value={kg} onChange={(e) => setKg(e.target.value)} placeholder="200" data-testid="roast-kg" />
          </Field>
          <Field label="Dispatch date" htmlFor="roast-date" required hint="The day the coffee actually left, not the day it is entered.">
            <Input id="roast-date" type="date" value={date} max={today} onChange={(e) => setDate(e.target.value)} />
          </Field>
          <Field label="Roaster" htmlFor="roast-vendor" required hint="The roasting company; not the coffee's supplier.">
            <MasterSelect
              id="roast-vendor"
              options={vendors}
              value={vendorId}
              onChange={setVendorId}
              placeholder="Choose the roaster…"
              create={canCreateRoaster ? roasterCreateSpec(currency, currency) : undefined}
            />
          </Field>
        </div>
        <Field label="Notes" htmlFor="roast-notes">
          <Textarea id="roast-notes" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={500} />
        </Field>

        {picked && picked.perKgLocal && validKg(kg) && !error ? (
          <dl className="grid gap-2 rounded-md bg-forest-50 p-3 text-sm sm:grid-cols-3" data-testid="roast-preview">
            <div>
              <dt className="text-xs text-ink-muted">Green landed cost / KG</dt>
              <dd className="tnum font-semibold">
                {fmtMoney(Number(picked.perKgLocal), currency)}
                {currency !== 'USD' && picked.perKgUsd ? <span className="block text-xs font-normal text-ink-subtle">USD {Number(picked.perKgUsd).toFixed(4)}</span> : null}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-ink-muted">Green cost going to the roaster</dt>
              <dd className="tnum font-semibold">{fmtMoney(preview(kg, picked.perKgLocal), currency)}</dd>
            </div>
            <div>
              <dt className="text-xs text-ink-muted">Green left in this warehouse</dt>
              <dd className="tnum font-semibold">{fmtKg(Number(picked.availableKg) - Number(kg))}</dd>
            </div>
          </dl>
        ) : null}

        <div className="flex justify-end">
          <Button type="button" onClick={submit} disabled={!picked || !validKg(kg) || Boolean(error) || !date || !vendorId || pending || sent} loading={pending || sent} data-testid="roast-send">
            <Flame />
            {edit ? 'Save correction' : 'Send to roaster'}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
