'use client';

import * as React from 'react';
import { COFFEE_FORM_LABELS } from '@/lib/constants';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Gift } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input, Select, Textarea } from '@/components/ui/input';
import { Field } from '@/components/ui/field';
import { Combobox, type ComboOption } from '@/components/ui/combobox';
import { Card, CardContent } from '@/components/ui/card';
import { useClientKey } from '@/lib/use-client-key';
import { AddCustomer } from '@/app/(app)/sales/add-customer';
import { editSampleAction, recordSampleAction } from '@/server/actions/sample-actions';

export type SampleStockChoice = ComboOption & {
  batchId: string;
  warehouseId: string;
  warehouseName: string;
  form: keyof typeof COFFEE_FORM_LABELS;
  availableKg: string;
  /** Landed cost per KG, or null when this person may not see costs. */
  perKgLocal: string | null;
};

const fmtKg = (v: number) => `${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 3 })} KG`;
const fmtMoney = (v: number, currency: string) => `${currency} ${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const validKg = (v: string) => /^\d+(\.\d{1,3})?$/.test(v.trim()) && Number(v) > 0;
const validAmount = (v: string) => /^\d+(\.\d{1,2})?$/.test(v.trim());
// A preview only; the server works in decimals.
const preview = (kg: string, perKg: string) => (Math.round(Number(kg) * 1000) * Math.round(Number(perKg) * 1e8)) / 1e11;

/** A sample being corrected: its figures as saved. */
export type SampleEdit = {
  id: string;
  customerId: string;
  date: string;
  warehouseId: string;
  form: keyof typeof COFFEE_FORM_LABELS;
  choice: string;
  kg: string;
  received: string;
  accountId: string;
  notes: string;
};

export function SampleForm({
  stock,
  customers: initialCustomers,
  cashAccounts,
  today,
  currency,
  canCreateCustomer,
  edit,
}: {
  stock: SampleStockChoice[];
  customers: ComboOption[];
  cashAccounts: Array<{ id: string; name: string }>;
  today: string;
  currency: string;
  canCreateCustomer: boolean;
  edit?: SampleEdit;
}) {
  const router = useRouter();
  const clientKey = useClientKey();
  const warehouses = React.useMemo(() => [...new Map(stock.map((s) => [s.warehouseId, s.warehouseName])).entries()], [stock]);
  const [customers, setCustomers] = React.useState(initialCustomers);
  const [customerId, setCustomerId] = React.useState<string | null>(edit?.customerId ?? null);
  const [addOpen, setAddOpen] = React.useState(false);
  const [addName, setAddName] = React.useState('');
  const [date, setDate] = React.useState(edit?.date ?? today);
  const [warehouseId, setWarehouseId] = React.useState(edit?.warehouseId ?? (warehouses.length === 1 ? warehouses[0][0] : ''));
  const [form, setForm] = React.useState<keyof typeof COFFEE_FORM_LABELS>(edit?.form ?? 'GREEN');
  const [choice, setChoice] = React.useState<string | null>(edit?.choice ?? null);
  const [kg, setKg] = React.useState(edit?.kg ?? '');
  const [received, setReceived] = React.useState(edit?.received ?? '0');
  const [accountId, setAccountId] = React.useState(edit?.accountId || (cashAccounts.length === 1 ? cashAccounts[0].id : ''));
  const [notes, setNotes] = React.useState(edit?.notes ?? '');
  const [saved, setSaved] = React.useState(false);
  const [pending, startTransition] = React.useTransition();

  const batches = stock.filter((s) => s.warehouseId === warehouseId && s.form === form);
  const picked = batches.find((s) => s.value === choice) ?? null;
  const paid = validAmount(received) && Number(received) > 0;

  const kgError =
    !picked || kg.trim() === ''
      ? null
      : !validKg(kg)
        ? 'Enter the sample in KG (up to three decimals).'
        : Number(kg) > Number(picked.availableKg)
          ? `Only ${fmtKg(Number(picked.availableKg))} available — the sample cannot be more than that.`
          : null;
  const receivedError = received.trim() === '' || validAmount(received) ? null : 'Enter what the customer paid, or 0 for a free sample.';
  const ready = Boolean(customerId && date && picked && validKg(kg) && !kgError && validAmount(received) && (!paid || accountId) && !saved);

  const submit = () => {
    if (!ready || !picked || !customerId) return;
    startTransition(async () => {
      const fields = {
        customerId,
        warehouseId: picked.warehouseId,
        batchId: picked.batchId,
        sampleDate: date,
        quantityKg: kg.trim(),
        receivedAmount: received.trim() || '0',
        cashBankAccountId: paid ? accountId : null,
        notes: notes.trim() || null,
      };
      const result = edit ? await editSampleAction(edit.id, fields) : await recordSampleAction({ ...fields, clientKey: clientKey() });
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      setSaved(true);
      toast.success(result.data.message);
      router.push(`/sales/samples/${result.data.id}`);
    });
  };

  const cost = picked?.perKgLocal && validKg(kg) && !kgError ? preview(kg, picked.perKgLocal) : null;

  return (
    <Card>
      <CardContent className="space-y-4 pt-6">
        <div className="grid gap-3 sm:grid-cols-3">
          <div className="flex items-end gap-2 sm:col-span-2">
            <Field label="Customer" htmlFor="sample-customer" required className="flex-1">
              <Combobox
                autoFocus
                id="sample-customer"
                options={customers}
                value={customerId}
                onChange={setCustomerId}
                placeholder="Choose a customer…"
                createLabel={canCreateCustomer ? '+ Add Customer' : undefined}
                onCreate={
                  canCreateCustomer
                    ? (query) => {
                        setAddName(query ?? '');
                        setAddOpen(true);
                      }
                    : undefined
                }
              />
            </Field>
            {canCreateCustomer ? (
              <Button
                type="button"
                variant="outline"
                className="mb-0.5 shrink-0"
                onClick={() => {
                  setAddName('');
                  setAddOpen(true);
                }}
              >
                Add Customer
              </Button>
            ) : null}
            {canCreateCustomer ? (
              <AddCustomer
                defaultCurrency={currency}
                localCurrency={currency}
                initialName={addName}
                open={addOpen}
                onOpenChange={(next) => {
                  setAddOpen(next);
                  if (!next) setAddName('');
                }}
                onCreated={(customer) => {
                  setCustomers((prev) =>
                    prev.some((c) => c.value === customer.id) ? prev : [...prev, { value: customer.id, label: customer.name, hint: customer.currency }].sort((a, b) => a.label.localeCompare(b.label)),
                  );
                  setCustomerId(customer.id);
                }}
              />
            ) : null}
          </div>
          <Field label="Date" htmlFor="sample-date" required>
            <Input id="sample-date" type="date" value={date} max={today} onChange={(e) => setDate(e.target.value)} />
          </Field>
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Warehouse" htmlFor="sample-warehouse" required>
            <Select
              id="sample-warehouse"
              value={warehouseId}
              onChange={(e) => {
                setWarehouseId(e.target.value);
                setChoice(null);
              }}
            >
              <option value="">Choose the warehouse…</option>
              {warehouses.map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Coffee" htmlFor="sample-form" required>
            <div className="flex gap-2" role="radiogroup" id="sample-form">
              {(['GREEN', 'ROASTED', 'BLEND'] as const).filter((f) => f !== 'BLEND' || form === 'BLEND' || stock.some((s) => s.form === 'BLEND')).map((f) => (
                <Button
                  key={f}
                  type="button"
                  role="radio"
                  aria-checked={form === f}
                  variant={form === f ? 'primary' : 'outline'}
                  onClick={() => {
                    setForm(f);
                    setChoice(null);
                  }}
                >
                  {COFFEE_FORM_LABELS[f]}
                </Button>
              ))}
            </div>
          </Field>
          <Field
            label="Batch"
            htmlFor="sample-batch"
            required
            hint={picked ? `${fmtKg(Number(picked.availableKg))} available` : warehouseId && batches.length === 0 ? `No ${COFFEE_FORM_LABELS[form].toLowerCase()} in this warehouse.` : undefined}
          >
            <Combobox id="sample-batch" options={batches} value={choice} onChange={setChoice} placeholder={warehouseId ? 'Choose the batch…' : 'Choose the warehouse first'} wrap />
          </Field>
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Sample quantity (KG)" htmlFor="sample-kg" required error={kgError ?? undefined}>
            <Input id="sample-kg" inputMode="decimal" value={kg} onChange={(e) => setKg(e.target.value)} placeholder="3" data-testid="sample-kg" />
          </Field>
          <Field label={`Received from the customer (${currency})`} htmlFor="sample-received" required error={receivedError ?? undefined} hint="Enter 0 for a free sample.">
            <Input id="sample-received" inputMode="decimal" value={received} onChange={(e) => setReceived(e.target.value)} data-testid="sample-received" />
          </Field>
          {paid ? (
            <Field label="Received into" htmlFor="sample-account" required hint={cashAccounts.length === 0 ? `No ${currency} cash or bank account is set up.` : undefined}>
              <Select id="sample-account" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
                <option value="">Choose the cash or bank account…</option>
                {cashAccounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </Select>
            </Field>
          ) : null}
        </div>

        <Field label="Notes" htmlFor="sample-notes">
          <Textarea id="sample-notes" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={500} />
        </Field>

        {picked && validKg(kg) && !kgError ? (
          <dl className="grid gap-2 rounded-md bg-forest-50 p-3 text-sm sm:grid-cols-4" data-testid="sample-preview">
            {cost !== null && picked.perKgLocal ? (
              <>
                <div>
                  <dt className="text-xs text-ink-muted">Batch cost / KG</dt>
                  <dd className="tnum font-semibold">{fmtMoney(Number(picked.perKgLocal), currency)}</dd>
                </div>
                <div>
                  <dt className="text-xs text-ink-muted">Sample cost (Sampling Expense)</dt>
                  <dd className="tnum font-semibold" data-testid="sample-cost">
                    {fmtMoney(cost, currency)}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-ink-muted">Net cost after what was received</dt>
                  <dd className="tnum font-semibold">{fmtMoney(cost - (validAmount(received) ? Number(received) : 0), currency)}</dd>
                </div>
              </>
            ) : null}
            <div>
              <dt className="text-xs text-ink-muted">Left in this batch</dt>
              <dd className="tnum font-semibold">{fmtKg(Number(picked.availableKg) - Number(kg))}</dd>
            </div>
          </dl>
        ) : null}

        <div className="flex justify-end">
          <Button type="button" onClick={submit} disabled={!ready || pending} loading={pending || saved} data-testid="sample-post">
            <Gift />
            {edit ? 'Save correction' : 'Post sample'}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
