'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Pencil, Scale, Trash2 } from 'lucide-react';
import { Dialog, DialogContent, DialogFooter, DialogTrigger, DialogClose } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input, Select, Textarea } from '@/components/ui/input';
import { Field } from '@/components/ui/field';
import { newClientKey } from '@/lib/use-client-key';
import { KG_LOSS_REASON_LABELS } from '@/lib/constants';
import { recordKgLossAction, updateKgLossAction, deleteKgLossAction } from '@/server/actions/kg-loss-actions';

type Reason = keyof typeof KG_LOSS_REASON_LABELS;
const REASONS = Object.entries(KG_LOSS_REASON_LABELS) as Array<[Reason, string]>;

/** A batch in a warehouse with coffee still on hand: one line the loss can come from. */
export type KgLossChoice = {
  batchId: string;
  warehouseId: string;
  batchNumber: string;
  itemName: string;
  containerNumber: string | null;
  warehouseName: string;
  availableKg: string;
  /** Landed cost per KG in the company's currency, or null when this person may not see costs. */
  costPerKgLocal: string | null;
};

const fmtKg = (v: number) => `${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 3 })} KG`;
const fmtMoney = (v: number, currency: string) => `${currency} ${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
// A preview only, in whole grams × cost in 1e-8 units; the server values the loss in decimals.
const previewTotal = (kg: string, perKg: string) => (Math.round(Number(kg) * 1000) * Math.round(Number(perKg) * 1e8)) / 1e11;
const validKg = (v: string) => /^\d+(\.\d{1,3})?$/.test(v.trim()) && Number(v) > 0;

export function RecordKgLossButton({
  shipmentId,
  reference,
  companyName,
  currency,
  today,
  choices,
}: {
  shipmentId: string;
  reference: string;
  companyName: string;
  currency: string;
  today: string;
  choices: KgLossChoice[];
}) {
  const router = useRouter();
  const [open, setOpen] = React.useState(false);
  const [qty, setQty] = React.useState<Record<string, string>>({});
  const [lineRemarks, setLineRemarks] = React.useState<Record<string, string>>({});
  const [date, setDate] = React.useState(today);
  const [reason, setReason] = React.useState<Reason>('MOISTURE_LOSS');
  const [remarks, setRemarks] = React.useState('');
  const [pending, startTransition] = React.useTransition();
  // One key per opened dialog: a retry of the same loss is recorded once.
  const submission = React.useRef<string | null>(null);
  const key = (c: KgLossChoice) => `${c.batchId}:${c.warehouseId}`;

  const lines = choices
    .map((c) => ({ c, value: (qty[key(c)] ?? '').trim() }))
    .filter((l) => l.value !== '');
  const errors = lines
    .map(({ c, value }) =>
      !validKg(value)
        ? `Batch ${c.batchNumber}: enter the KG lost (up to three decimals).`
        : Number(value) > Number(c.availableKg)
          ? `Batch ${c.batchNumber}: only ${fmtKg(Number(c.availableKg))} available in ${c.warehouseName}.`
          : null,
    )
    .filter((e): e is string => Boolean(e));
  const totalKg = lines.reduce((t, l) => t + (validKg(l.value) ? Number(l.value) : 0), 0);
  const showCost = choices.some((c) => c.costPerKgLocal !== null);
  const totalAmount = lines.reduce((t, l) => t + (validKg(l.value) && l.c.costPerKgLocal ? previewTotal(l.value, l.c.costPerKgLocal) : 0), 0);

  const reset = () => {
    submission.current = null;
    setQty({});
    setLineRemarks({});
    setDate(today);
    setReason('MOISTURE_LOSS');
    setRemarks('');
  };

  const save = () => {
    if (lines.length === 0 || errors.length > 0 || !date) return;
    submission.current ??= newClientKey();
    const clientKey = submission.current;
    startTransition(async () => {
      const result = await recordKgLossAction({
        clientKey,
        shipmentId,
        lossDate: date,
        reason,
        remarks: remarks.trim() || null,
        lines: lines.map(({ c, value }) => ({
          batchId: c.batchId,
          warehouseId: c.warehouseId,
          quantityKg: value,
          remarks: lineRemarks[key(c)]?.trim() || null,
        })),
      });
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      toast.success(result.data.message);
      setOpen(false);
      reset();
      router.refresh();
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) reset();
      }}
    >
      <DialogTrigger asChild>
        <Button type="button" variant="outline" data-testid="record-kg-loss">
          <Scale />
          Record KG Loss
        </Button>
      </DialogTrigger>
      <DialogContent
        title={`Record KG Loss — ${reference}`}
        description={`${companyName} · weight lost from stock (moisture, drying, handling). Not a sale: revenue and customers are not touched.`}
        className="sm:w-[min(56rem,94vw)]"
      >
        {choices.length === 0 ? (
          <p className="text-sm text-ink-muted" data-testid="kg-loss-nothing">
            Nothing of this shipment is left in stock, so there is no weight that can be recorded as lost.
          </p>
        ) : (
          <div className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Date of loss" htmlFor="kg-loss-date" required>
                <Input id="kg-loss-date" type="date" value={date} max={today} onChange={(e) => setDate(e.target.value)} data-testid="kg-loss-date" />
              </Field>
              <Field label="Reason" htmlFor="kg-loss-reason" required>
                <Select id="kg-loss-reason" value={reason} onChange={(e) => setReason(e.target.value as Reason)} data-testid="kg-loss-reason">
                  {REASONS.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>

            <div className="overflow-x-auto rounded-lg border border-line">
              <table className="w-full min-w-[44rem] text-sm" data-testid="kg-loss-lines">
                <thead className="bg-surface-sunken text-left text-[11px] uppercase tracking-wide text-ink-muted">
                  <tr>
                    <th className="px-3 py-2">Item / batch</th>
                    <th className="px-3 py-2">Container</th>
                    <th className="px-3 py-2">Warehouse</th>
                    <th className="px-3 py-2 text-right">Available</th>
                    <th className="px-3 py-2 text-right">KG lost</th>
                    {showCost ? <th className="px-3 py-2 text-right">Cost / KG</th> : null}
                    {showCost ? <th className="px-3 py-2 text-right">Total</th> : null}
                    <th className="px-3 py-2">Remarks</th>
                  </tr>
                </thead>
                <tbody>
                  {choices.map((c) => {
                    const k = key(c);
                    const value = qty[k] ?? '';
                    const ok = validKg(value) && Number(value) <= Number(c.availableKg);
                    return (
                      <tr key={k} className="border-t border-line" data-testid={`kg-loss-line-${c.batchNumber}`}>
                        <td className="px-3 py-2">
                          <span className="block font-medium text-ink">{c.batchNumber}</span>
                          <span className="block text-xs text-ink-muted">{c.itemName}</span>
                        </td>
                        <td className="px-3 py-2 text-ink-muted">{c.containerNumber ?? '—'}</td>
                        <td className="px-3 py-2 text-ink-muted">{c.warehouseName}</td>
                        <td className="tnum px-3 py-2 text-right">
                          <button
                            type="button"
                            className="underline decoration-dotted underline-offset-2 hover:text-forest-700"
                            title="Use all of it"
                            onClick={() => setQty((q) => ({ ...q, [k]: String(Number(c.availableKg)) }))}
                          >
                            {fmtKg(Number(c.availableKg))}
                          </button>
                        </td>
                        <td className="px-3 py-2 text-right">
                          <Input
                            inputMode="decimal"
                            className="h-8 w-28 text-right"
                            placeholder="0.000"
                            value={value}
                            onChange={(e) => setQty((q) => ({ ...q, [k]: e.target.value }))}
                            aria-label={`KG lost from batch ${c.batchNumber}`}
                            data-testid={`kg-loss-qty-${c.batchNumber}`}
                          />
                        </td>
                        {showCost ? <td className="tnum px-3 py-2 text-right text-ink-muted">{c.costPerKgLocal ? fmtMoney(Number(c.costPerKgLocal), currency) : '—'}</td> : null}
                        {showCost ? (
                          <td className="tnum px-3 py-2 text-right">{ok && c.costPerKgLocal ? fmtMoney(previewTotal(value, c.costPerKgLocal), currency) : '—'}</td>
                        ) : null}
                        <td className="px-3 py-2">
                          <Input
                            className="h-8 w-40"
                            value={lineRemarks[k] ?? ''}
                            onChange={(e) => setLineRemarks((r) => ({ ...r, [k]: e.target.value }))}
                            aria-label={`Remarks for batch ${c.batchNumber}`}
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot className="border-t border-line-strong font-semibold">
                  <tr>
                    <td className="px-3 py-2" colSpan={4}>
                      Total
                    </td>
                    <td className="tnum px-3 py-2 text-right" data-testid="kg-loss-total-kg">
                      {fmtKg(totalKg)}
                    </td>
                    {showCost ? <td /> : null}
                    {showCost ? (
                      <td className="tnum px-3 py-2 text-right" data-testid="kg-loss-total-amount">
                        {fmtMoney(totalAmount, currency)}
                      </td>
                    ) : null}
                    <td />
                  </tr>
                </tfoot>
              </table>
            </div>

            <Field label="Remarks" htmlFor="kg-loss-remarks" hint="Applies to every line without its own remarks.">
              <Textarea id="kg-loss-remarks" rows={2} value={remarks} onChange={(e) => setRemarks(e.target.value)} data-testid="kg-loss-remarks" />
            </Field>

            {errors.length ? (
              <ul className="space-y-0.5 text-xs text-red-600" role="alert">
                {errors.map((e) => (
                  <li key={e}>{e}</li>
                ))}
              </ul>
            ) : null}
            <p className="text-xs text-ink-subtle">
              Each line is valued at the shipment&rsquo;s average landed cost per KG — purchase plus the shipment costs added to the coffee — and posted Dr KG Loss Expense / Cr
              Inventory. The KG leave stock; sold KG, revenue and invoices stay as they are.
            </p>
          </div>
        )}
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline">
              Cancel
            </Button>
          </DialogClose>
          {choices.length ? (
            <Button type="button" onClick={save} disabled={pending || lines.length === 0 || errors.length > 0 || !date} data-testid="kg-loss-save">
              {pending ? 'Recording…' : 'Record KG Loss'}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Edit and Delete beside one KG loss record. */
export function KgLossRowActions({
  id,
  lossNumber,
  batchNumber,
  quantityKg,
  maxKg,
  lossDate,
  reason,
  remarks,
  today,
}: {
  id: string;
  lossNumber: string;
  batchNumber: string;
  quantityKg: string;
  /** What this record may grow to: its own KG plus what is still available. */
  maxKg: string;
  lossDate: string;
  reason: Reason;
  remarks: string | null;
  today: string;
}) {
  const router = useRouter();
  const [editOpen, setEditOpen] = React.useState(false);
  const [deleteOpen, setDeleteOpen] = React.useState(false);
  const [qty, setQty] = React.useState(String(Number(quantityKg)));
  const [date, setDate] = React.useState(lossDate);
  const [why, setWhy] = React.useState<Reason>(reason);
  const [note, setNote] = React.useState(remarks ?? '');
  const [deleteReason, setDeleteReason] = React.useState('');
  const [pending, startTransition] = React.useTransition();
  const qtyError = !validKg(qty) ? 'Enter the KG lost (up to three decimals).' : Number(qty) > Number(maxKg) ? `At most ${fmtKg(Number(maxKg))}.` : null;

  const saveEdit = () => {
    if (qtyError) return;
    startTransition(async () => {
      const result = await updateKgLossAction({ id, quantityKg: qty.trim(), lossDate: date, reason: why, remarks: note.trim() || null });
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      toast.success(result.data.message);
      setEditOpen(false);
      router.refresh();
    });
  };
  const confirmDelete = () => {
    if (!deleteReason.trim()) return;
    startTransition(async () => {
      const result = await deleteKgLossAction(id, deleteReason.trim());
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      toast.success(result.data.message);
      setDeleteOpen(false);
      router.refresh();
    });
  };

  return (
    <div className="flex justify-end gap-1">
      <Dialog open={editOpen} onOpenChange={setEditOpen}>
        <DialogTrigger asChild>
          <Button type="button" size="sm" variant="ghost" className="h-7 px-2" aria-label={`Edit ${lossNumber}`} data-testid={`kg-loss-edit-${lossNumber}`}>
            <Pencil className="size-3.5" />
          </Button>
        </DialogTrigger>
        <DialogContent title={`Edit ${lossNumber}`} description={`Batch ${batchNumber}. The old loss is undone and the corrected one posted, stock and books together.`}>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="KG lost" htmlFor={`kgl-q-${id}`} required error={qtyError ?? undefined} hint={`Up to ${fmtKg(Number(maxKg))}`}>
              <Input id={`kgl-q-${id}`} inputMode="decimal" value={qty} onChange={(e) => setQty(e.target.value)} data-testid="kg-loss-edit-qty" />
            </Field>
            <Field label="Date of loss" htmlFor={`kgl-d-${id}`} required>
              <Input id={`kgl-d-${id}`} type="date" value={date} max={today} onChange={(e) => setDate(e.target.value)} />
            </Field>
            <Field label="Reason" htmlFor={`kgl-r-${id}`} required>
              <Select id={`kgl-r-${id}`} value={why} onChange={(e) => setWhy(e.target.value as Reason)}>
                {REASONS.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Remarks" htmlFor={`kgl-m-${id}`}>
              <Input id={`kgl-m-${id}`} value={note} onChange={(e) => setNote(e.target.value)} />
            </Field>
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline">
                Cancel
              </Button>
            </DialogClose>
            <Button type="button" onClick={saveEdit} disabled={pending || Boolean(qtyError) || !date} data-testid="kg-loss-edit-save">
              {pending ? 'Saving…' : 'Save correction'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <DialogTrigger asChild>
          <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-red-600" aria-label={`Delete ${lossNumber}`} data-testid={`kg-loss-delete-${lossNumber}`}>
            <Trash2 className="size-3.5" />
          </Button>
        </DialogTrigger>
        <DialogContent title={`Delete ${lossNumber}`} description={`The ${fmtKg(Number(quantityKg))} go back into stock and the KG Loss Expense entry is reversed. The record stays, marked deleted.`}>
          <Field label="Why is it being deleted?" htmlFor={`kgl-x-${id}`} required>
            <Input id={`kgl-x-${id}`} value={deleteReason} onChange={(e) => setDeleteReason(e.target.value)} data-testid="kg-loss-delete-reason" />
          </Field>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline">
                Keep it
              </Button>
            </DialogClose>
            <Button type="button" variant="danger" onClick={confirmDelete} disabled={pending || !deleteReason.trim()} data-testid="kg-loss-delete-confirm">
              {pending ? 'Deleting…' : 'Delete KG loss'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
