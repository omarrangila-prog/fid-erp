'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { CheckCircle2, Pencil, Plus, Trash2, Undo2, XCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input, Select, Textarea } from '@/components/ui/input';
import { Field } from '@/components/ui/field';
import { Combobox, type ComboOption } from '@/components/ui/combobox';
import { MasterSelect } from '@/components/shared/master-select';
import { roasterCreateSpec } from '@/components/shared/master-specs';
import { useClientKey } from '@/lib/use-client-key';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/confirm';
import { cancelRoastingAction, completeRoastingAction, deleteRoastingAction, editRoastingCompletionAction, undoRoastingCompletionAction } from '@/server/actions/roasting-actions';

const validKg = (v: string, allowZero = false) => /^\d+(\.\d{1,3})?$/.test(v.trim()) && (allowZero || Number(v) > 0);
const validAmount = (v: string) => /^\d+(\.\d{1,4})?$/.test(v.trim()) && Number(v) > 0;
const validRate = (v: string) => /^\d+(\.\d{1,8})?$/.test(v.trim()) && Number(v) > 0;
const fmtKg = (v: number) => `${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 3 })} KG`;
const fmtMoney = (v: number, currency: string) => `${currency} ${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// Whole grams × ten-thousandths of the currency, as the server's decimals work it out.
const billOf = (kg: string, ratePerKg: string) => (Math.round(Number(kg) * 1000) * Math.round(Number(ratePerKg) * 10000)) / 1e7;

type Charge = { key: number; description: string; perKg: string; amount: string; currency: string; rate: string; paid: 'UNPAID' | 'PAID'; vendorId: string | null; cashBankAccountId: string | null; reference: string };

/** A completion as it was saved, to correct it. */
export type CompletionInitial = {
  date: string;
  lossKg: string;
  abnormalKg: string;
  notes: string;
  charges: Array<Omit<Charge, 'key'>>;
};

/**
 * Completing a roasting batch: the day it came back, the actual weight loss
 * and the roasting bill (and any other direct charge), paid or owed. The bill
 * is the roaster's price per KG × the green KG sent. The preview is the
 * specification's arithmetic; the server works it out again in decimals.
 */
export function CompleteRoastingForm({
  id,
  inputKg,
  greenCostLocal,
  greenCostPerKgLocal,
  today,
  sentDate,
  localCurrency,
  orderRate,
  vendors,
  defaultVendorId,
  cashAccounts,
  canCreateRoaster,
  initial,
}: {
  canCreateRoaster: boolean;
  /** Correcting a completion: its saved figures, and what to do once saved. */
  initial?: CompletionInitial;
  id: string;
  inputKg: string;
  greenCostLocal: string | null;
  greenCostPerKgLocal: string | null;
  today: string;
  sentDate: string;
  localCurrency: string;
  orderRate: string;
  vendors: ComboOption[];
  defaultVendorId: string | null;
  cashAccounts: Array<ComboOption & { currency: string }>;
}) {
  const router = useRouter();
  const clientKey = useClientKey();
  // Empty until it is entered: the day the coffee came back is rarely the day it is typed in.
  const [date, setDate] = React.useState(initial?.date ?? '');
  const [roasterId, setRoasterId] = React.useState<string | null>(defaultVendorId);
  const [lossKg, setLossKg] = React.useState(initial?.lossKg ?? '');
  const [abnormalKg, setAbnormalKg] = React.useState(initial?.abnormalKg ?? '');
  const [notes, setNotes] = React.useState(initial?.notes ?? '');
  const nextKey = React.useRef(Math.max(1, initial?.charges.length ?? 0));
  const blank = (key: number, description: string): Charge => ({
    key,
    description,
    perKg: '',
    amount: '',
    // Pakistan's roasters bill in rupees.
    currency: localCurrency === 'PKR' ? 'PKR' : 'USD',
    rate: orderRate,
    paid: 'UNPAID',
    vendorId: defaultVendorId,
    cashBankAccountId: null,
    reference: '',
  });
  const [charges, setCharges] = React.useState<Charge[]>(() =>
    initial && initial.charges.length > 0 ? initial.charges.map((c, key) => ({ ...c, key })) : [blank(0, 'Roasting bill')],
  );
  const [pending, startTransition] = React.useTransition();
  const input = Number(inputKg);

  const set = (key: number, patch: Partial<Charge>) => setCharges((all) => all.map((c) => (c.key === key ? { ...c, ...patch } : c)));
  // The first charge is the roasting bill: from its rate per KG when one is given.
  const bill = charges[0];
  const rated = (c: Charge) => c === bill && c.perKg.trim() !== '';
  const amountOf = (c: Charge) => (rated(c) ? (validAmount(c.perKg) ? billOf(inputKg, c.perKg).toFixed(4) : '') : c.amount.trim());
  const filled = charges.filter((c) => rated(c) || c.amount.trim() !== '');
  const lossOk = validKg(lossKg, true);
  const abnormalOk = abnormalKg.trim() === '' || validKg(abnormalKg, true);
  const totalLoss = (lossOk ? Number(lossKg) : 0) + (abnormalOk && abnormalKg.trim() ? Number(abnormalKg) : 0);
  const errors: string[] = [];
  if (!date) errors.push('Enter the date the roasted coffee came back.');
  else if (date < sentDate) errors.push(`The receipt date cannot be before the dispatch date (${sentDate}).`);
  if (!roasterId) errors.push('Choose the roaster: the bill is posted under their name.');
  if (lossKg.trim() !== '' && !lossOk) errors.push('Enter the weight loss in KG (0 or more, up to three decimals).');
  if (!abnormalOk) errors.push('Enter the abnormal loss in KG (0 or more), or leave it empty.');
  if (lossOk && totalLoss >= input) errors.push(`The weight loss must be less than the batch quantity (${fmtKg(input)}).`);
  for (const c of filled) {
    if (!c.description.trim()) errors.push('Say what each charge is.');
    if (!validAmount(amountOf(c))) errors.push(`${c.description || 'Charge'}: enter the ${rated(c) ? 'rate per KG' : 'amount'} as a number.`);
    if (c.currency !== localCurrency && !validRate(c.rate)) errors.push(`${c.description || 'Charge'}: enter the ${localCurrency} per USD rate.`);
    if (c.paid === 'PAID' && !c.cashBankAccountId) errors.push(`${c.description || 'Charge'}: choose the cash or bank account it was paid from.`);
    if (c.paid === 'PAID') {
      const account = cashAccounts.find((a) => a.value === c.cashBankAccountId);
      if (account && account.currency !== c.currency) errors.push(`${c.description || 'Charge'}: ${account.label} is a ${account.currency} account; the bill is in ${c.currency}.`);
    }
  }
  if (filled.length === 0) errors.push('Enter the roasting rate per KG, or the bill amount.');

  // Preview, in the company's currency.
  const rateNum = (c: Charge) => (c.currency === localCurrency ? 1 : Number(c.rate));
  const chargesLocal = filled.reduce((t, c) => t + (validAmount(amountOf(c)) ? Number(amountOf(c)) * rateNum(c) : 0), 0);
  const output = input - totalLoss;
  const abnormal = abnormalOk && abnormalKg.trim() ? Number(abnormalKg) : 0;
  const total = greenCostLocal !== null && greenCostPerKgLocal !== null ? Number(greenCostLocal) - abnormal * Number(greenCostPerKgLocal) + chargesLocal : null;

  const submit = () => {
    if (!lossOk || errors.length > 0) return;
    startTransition(async () => {
      const result = await (initial ? editRoastingCompletionAction : completeRoastingAction)({
        id,
        completedDate: date,
        lossKg: lossKg.trim(),
        abnormalLossKg: abnormalKg.trim() || null,
        notes: notes.trim() || null,
        vendorId: roasterId,
        clientKey: clientKey(),
        charges: filled.map((c) => ({
          description: c.description.trim(),
          amount: rated(c) ? null : c.amount.trim(),
          ratePerKg: rated(c) ? c.perKg.trim() : null,
          currency: c.currency,
          // Units of the currency per USD: 1 for a dollar bill, the rate for one in the company's currency.
          rateToUsd: c.currency === 'USD' ? '1' : c.rate.trim(),
          rateLocalPerUsd: c.currency === 'USD' ? c.rate.trim() : null,
          cashBankAccountId: c.paid === 'PAID' ? c.cashBankAccountId : null,
          vendorId: c.paid === 'UNPAID' ? (c === bill ? roasterId : c.vendorId) : null,
          reference: c.reference.trim() || null,
        })),
      });
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      toast.success(result.data.message);
      if (initial) router.push(`/roasting/${id}`);
      router.refresh();
    });
  };

  const currencies = [...new Set([localCurrency, 'USD'])];

  return (
    <Card data-testid="roasting-complete">
      <CardHeader>
        <CardTitle>{initial ? 'Correct the completion' : 'Receive the roasted coffee'}</CardTitle>
        <CardDescription>
          Enter the day it came back, the actual weight loss and the roasting bill: the roaster&rsquo;s rate × the green KG sent. The roasted coffee comes into stock as its own batch at the full cost: green coffee + bill + charges. A loss beyond normal can be entered apart and is
          expensed on its own.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Dispatch date" htmlFor="rc-sent">
            <Input id="rc-sent" type="date" value={sentDate} readOnly />
          </Field>
          <Field label="Receipt date" htmlFor="rc-date" required hint="The day the roasted coffee actually came back.">
            <Input id="rc-date" type="date" value={date} min={sentDate} max={today} onChange={(e) => setDate(e.target.value)} />
          </Field>
          <Field label="Roaster" htmlFor="rc-roaster" required>
            <MasterSelect
              id="rc-roaster"
              options={vendors}
              value={roasterId}
              onChange={setRoasterId}
              placeholder="Choose the roaster…"
              create={canCreateRoaster ? roasterCreateSpec(localCurrency, localCurrency) : undefined}
            />
          </Field>
          <Field label="Green coffee sent" htmlFor="rc-input">
            <Input id="rc-input" value={fmtKg(input)} readOnly />
          </Field>
          <Field label="Roast loss (KG)" htmlFor="rc-loss" required>
            <Input id="rc-loss" inputMode="decimal" value={lossKg} onChange={(e) => setLossKg(e.target.value)} placeholder="36" data-testid="rc-loss" />
          </Field>
          <Field label="Abnormal loss (KG)" htmlFor="rc-abnormal" hint="Only a reviewed loss beyond normal.">
            <Input id="rc-abnormal" inputMode="decimal" value={abnormalKg} onChange={(e) => setAbnormalKg(e.target.value)} placeholder="0" />
          </Field>
        </div>

        <div className="space-y-3">
          {charges.map((c, index) => (
            <div key={c.key} className="grid gap-3 rounded-md border border-line p-3 sm:grid-cols-12" data-testid="rc-charge">
              <Field label={index === 0 ? 'Charge' : 'Other direct charge'} htmlFor={`rc-desc-${c.key}`} className={index === 0 ? 'sm:col-span-2' : 'sm:col-span-3'}>
                <Input id={`rc-desc-${c.key}`} value={c.description} onChange={(e) => set(c.key, { description: e.target.value })} />
              </Field>
              {index === 0 ? (
                <Field label="Rate per KG" htmlFor="rc-per-kg" className="sm:col-span-2" hint="On the green KG sent">
                  <Input id="rc-per-kg" inputMode="decimal" value={c.perKg} onChange={(e) => set(c.key, { perKg: e.target.value })} placeholder="930" data-testid="rc-per-kg" />
                </Field>
              ) : null}
              <Field label={index === 0 ? 'Total bill' : 'Amount'} htmlFor={`rc-amount-${c.key}`} className="sm:col-span-2" hint={index === 0 && !rated(c) ? 'Or a rate per KG' : undefined}>
                <Input
                  id={`rc-amount-${c.key}`}
                  inputMode="decimal"
                  value={rated(c) ? (validAmount(amountOf(c)) ? Number(amountOf(c)).toFixed(2) : '') : c.amount}
                  readOnly={rated(c)}
                  onChange={(e) => set(c.key, { amount: e.target.value })}
                  placeholder="100"
                  data-testid="rc-amount"
                />
              </Field>
              <Field label="Currency" htmlFor={`rc-cur-${c.key}`} className="sm:col-span-2">
                <Select id={`rc-cur-${c.key}`} value={c.currency} onChange={(e) => set(c.key, { currency: e.target.value, cashBankAccountId: null })}>
                  {currencies.map((cur) => (
                    <option key={cur} value={cur}>
                      {cur}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label={`${localCurrency} per USD`} htmlFor={`rc-rate-${c.key}`} className="sm:col-span-2" hint="The order's recorded rate">
                <Input id={`rc-rate-${c.key}`} inputMode="decimal" value={c.rate} onChange={(e) => set(c.key, { rate: e.target.value })} disabled={localCurrency === 'USD'} />
              </Field>
              <Field label="Payment" htmlFor={`rc-paid-${c.key}`} className="sm:col-span-2">
                <Select id={`rc-paid-${c.key}`} value={c.paid} onChange={(e) => set(c.key, { paid: e.target.value as Charge['paid'] })} data-testid="rc-paid">
                  <option value="UNPAID">Unpaid</option>
                  <option value="PAID">Paid now</option>
                </Select>
              </Field>
              <Field label={c.paid === 'PAID' ? 'Paid from' : 'Owed to (vendor)'} htmlFor={`rc-party-${c.key}`} className="sm:col-span-4">
                {c.paid === 'PAID' ? (
                  <Combobox
                    id={`rc-party-${c.key}`}
                    options={cashAccounts.filter((a) => a.currency === c.currency)}
                    value={c.cashBankAccountId}
                    onChange={(v) => set(c.key, { cashBankAccountId: v })}
                    placeholder="Cash / bank…"
                  />
                ) : index === 0 ? (
                  <Input id={`rc-party-${c.key}`} value={vendors.find((v) => v.value === roasterId)?.label ?? (roasterId ? 'The roaster above' : 'Choose the roaster above')} readOnly />
                ) : (
                  <Combobox id={`rc-party-${c.key}`} options={vendors} value={c.vendorId} onChange={(v) => set(c.key, { vendorId: v })} placeholder="Roaster…" />
                )}
              </Field>
              <Field label="Bill reference" htmlFor={`rc-ref-${c.key}`} className="sm:col-span-3">
                <Input id={`rc-ref-${c.key}`} value={c.reference} onChange={(e) => set(c.key, { reference: e.target.value })} placeholder="Roaster's bill number" />
              </Field>
              {index > 0 ? (
                <div className="flex items-end sm:col-span-1">
                  <Button type="button" variant="ghost" size="icon" aria-label="Remove charge" onClick={() => setCharges((all) => all.filter((x) => x.key !== c.key))}>
                    <Trash2 />
                  </Button>
                </div>
              ) : null}
            </div>
          ))}
          <Button type="button" variant="outline" size="sm" onClick={() => {
            const key = nextKey.current++;
            setCharges((all) => [...all, blank(key, '')]);
          }}>
            <Plus />
            Add a direct production charge
          </Button>
        </div>

        <Field label="Notes" htmlFor="rc-notes">
          <Textarea id="rc-notes" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={500} />
        </Field>

        {lossOk && totalLoss < input ? (
          <dl className="grid gap-2 rounded-md bg-forest-50 p-3 text-sm sm:grid-cols-4" data-testid="rc-preview">
            <div>
              <dt className="text-xs text-ink-muted">Roast loss</dt>
              <dd className="tnum font-semibold">{((totalLoss / input) * 100).toFixed(2)}%</dd>
            </div>
            <div>
              <dt className="text-xs text-ink-muted">Roasted coffee</dt>
              <dd className="tnum font-semibold">{fmtKg(output)}</dd>
            </div>
            {total !== null ? (
              <>
                <div>
                  <dt className="text-xs text-ink-muted">Total roasted cost</dt>
                  <dd className="tnum font-semibold">{fmtMoney(total, localCurrency)}</dd>
                </div>
                <div>
                  <dt className="text-xs text-ink-muted">Roasted cost / KG</dt>
                  <dd className="tnum font-semibold">{fmtMoney(total / output, localCurrency)}</dd>
                </div>
              </>
            ) : null}
          </dl>
        ) : null}

        {errors.length > 0 && (lossKg.trim() !== '' || filled.length > 0) ? (
          <ul className="list-disc pl-5 text-sm text-red-700">
            {[...new Set(errors)].map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        ) : null}

        <div className="flex justify-end">
          <Button type="button" onClick={submit} disabled={!lossOk || errors.length > 0 || pending} loading={pending} data-testid="rc-submit">
            <CheckCircle2 />
            {initial ? 'Save correction' : 'Receive and post the bill'}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

export function RoastingActions({ id, status, roastingNumber }: { id: string; status: 'IN_ROASTING' | 'COMPLETED' | 'CANCELLED'; roastingNumber: string }) {
  const router = useRouter();
  const [open, setOpen] = React.useState<'cancel' | 'undo' | null>(null);
  if (status === 'CANCELLED') return <RoastingDeleteButton id={id} status={status} roastingNumber={roastingNumber} afterDelete="/roasting" />;
  const editLink = (
    <Button asChild variant="outline">
      <Link href={`/roasting/${id}/edit`} data-testid="roasting-edit">
        <Pencil />
        {status === 'COMPLETED' ? 'Edit completion' : 'Edit'}
      </Link>
    </Button>
  );
  const run = async (reason: string) => {
    const result = open === 'cancel' ? await cancelRoastingAction(id, reason) : await undoRoastingCompletionAction(id, reason);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    toast.success(result.data.message);
    setOpen(null);
    router.refresh();
  };
  return (
    <>
      {editLink}
      {status === 'IN_ROASTING' ? (
        <>
          <Button type="button" variant="outline" onClick={() => setOpen('cancel')} data-testid="roasting-cancel">
            <XCircle />
            Cancel roasting
          </Button>
          <RoastingDeleteButton id={id} status={status} roastingNumber={roastingNumber} afterDelete="/roasting" />
        </>
      ) : (
        <Button type="button" variant="outline" onClick={() => setOpen('undo')} data-testid="roasting-undo">
          <Undo2 />
          Undo completion
        </Button>
      )}
      <ConfirmDialog
        open={open !== null}
        onOpenChange={(next) => setOpen(next ? open : null)}
        title={open === 'cancel' ? `Cancel ${roastingNumber}?` : `Undo the completion of ${roastingNumber}?`}
        description={
          open === 'cancel'
            ? 'The green coffee comes back to stock and the entry is reversed.'
            : 'The roasted coffee leaves stock, the roasting bill and charges are reversed, and the batch is back at the roaster to be completed again. Only while none of the roasted coffee has been sold or moved, and no charge has been paid by a payment voucher.'
        }
        confirmLabel={open === 'cancel' ? 'Cancel roasting' : 'Undo completion'}
        variant="danger"
        requireReason
        onConfirm={run}
      />
    </>
  );
}

/**
 * Delete a roasting that never went ahead: one at the roaster is cancelled
 * first (green coffee back in stock), then the entry is gone from every list.
 * A completed one has to have its completion undone first.
 */
export function RoastingDeleteButton({
  id,
  status,
  roastingNumber,
  afterDelete,
  compact = false,
}: {
  id: string;
  status: 'IN_ROASTING' | 'COMPLETED' | 'CANCELLED';
  roastingNumber: string;
  /** Where to go once it is gone; the list just refreshes when omitted. */
  afterDelete?: string;
  compact?: boolean;
}) {
  const router = useRouter();
  const [open, setOpen] = React.useState(false);
  if (status === 'COMPLETED') return null;
  const run = async (reason: string) => {
    const result = await deleteRoastingAction(id, reason);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    toast.success(result.data.message);
    setOpen(false);
    if (afterDelete) router.push(afterDelete);
    else router.refresh();
  };
  return (
    <>
      <Button type="button" variant="danger" size={compact ? 'sm' : 'md'} onClick={() => setOpen(true)} data-testid="roasting-delete">
        <Trash2 />
        Delete
      </Button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={`Delete ${roastingNumber}?`}
        description={
          status === 'IN_ROASTING'
            ? 'The green coffee comes back to stock, and the roasting and its entry are removed — it will not show anywhere.'
            : 'The roasting and its cancelled entry are removed — it will not show anywhere. The green coffee is already back in stock.'
        }
        confirmLabel="Delete"
        variant="danger"
        requireReason
        onConfirm={run}
      />
    </>
  );
}
