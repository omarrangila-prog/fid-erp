'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input, Select, Textarea } from '@/components/ui/input';
import { Field } from '@/components/ui/field';
import { Card, CardContent } from '@/components/ui/card';
import { recordRentBillAction } from '@/server/actions/rent-actions';

const validAmount = (v: string) => /^\d+(\.\d{1,2})?$/.test(v.trim()) && Number(v) > 0;

/** One month's rent bill from a supplier: no shipment, no container. */
export function RentBillForm({
  vendors,
  taxCodes,
  currency,
  today,
  vendorId: initialVendor,
}: {
  vendors: Array<{ id: string; name: string }>;
  taxCodes: Array<{ id: string; label: string }>;
  currency: string;
  today: string;
  vendorId: string;
}) {
  const router = useRouter();
  const [pending, startTransition] = React.useTransition();
  const [vendorId, setVendorId] = React.useState(initialVendor);
  const [rentMonth, setRentMonth] = React.useState(today.slice(0, 7));
  const [billDate, setBillDate] = React.useState(today);
  const [reference, setReference] = React.useState('');
  const [amount, setAmount] = React.useState('');
  const [taxCodeId, setTaxCodeId] = React.useState('');
  const [notes, setNotes] = React.useState('');
  const [saved, setSaved] = React.useState(false);

  const ready = Boolean(vendorId && rentMonth && billDate && validAmount(amount) && !saved);

  const submit = () => {
    if (!ready) return;
    startTransition(async () => {
      const result = await recordRentBillAction({
        vendorId,
        rentMonth,
        billDate,
        reference: reference.trim() || null,
        amount: amount.trim(),
        taxCodeId: taxCodeId || null,
        description: notes.trim() || null,
      });
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      setSaved(true);
      toast.success(result.message ?? 'Rent bill posted.');
      router.push(`/purchases/rent?vendor=${vendorId}`);
    });
  };

  return (
    <Card>
      <CardContent className="space-y-4 pt-6">
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Supplier" htmlFor="rent-vendor" required className="sm:col-span-3" hint={vendors.length === 0 ? 'Add the supplier under Purchases → Suppliers first.' : undefined}>
            <Select id="rent-vendor" value={vendorId} onChange={(e) => setVendorId(e.target.value)} data-testid="rent-vendor">
              <option value="">Choose the supplier…</option>
              {vendors.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Rent month" htmlFor="rent-month" required hint="The rent is charged to this month's profit and loss.">
            <Input id="rent-month" type="month" value={rentMonth} onChange={(e) => setRentMonth(e.target.value)} data-testid="rent-month" />
          </Field>
          <Field label="Bill date" htmlFor="rent-bill-date" required hint="The date on the supplier's invoice.">
            <Input id="rent-bill-date" type="date" value={billDate} onChange={(e) => setBillDate(e.target.value)} data-testid="rent-bill-date" />
          </Field>
          <Field label="Invoice reference" htmlFor="rent-reference">
            <Input id="rent-reference" value={reference} onChange={(e) => setReference(e.target.value)} maxLength={80} data-testid="rent-reference" />
          </Field>
          <Field label={`Rent amount (${currency})`} htmlFor="rent-amount" required hint={taxCodes.length ? 'Before tax, when a tax code is chosen.' : undefined}>
            <Input id="rent-amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} data-testid="rent-amount" />
          </Field>
          {taxCodes.length ? (
            <Field label="Tax" htmlFor="rent-tax" hint="Recoverable tax goes to the tax account, not to rent.">
              <Select id="rent-tax" value={taxCodeId} onChange={(e) => setTaxCodeId(e.target.value)}>
                <option value="">No tax</option>
                {taxCodes.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label}
                  </option>
                ))}
              </Select>
            </Field>
          ) : null}
        </div>
        <Field label="Notes" htmlFor="rent-notes">
          <Textarea id="rent-notes" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={500} />
        </Field>
        <p className="text-xs text-ink-muted">
          Posting charges Rent Expense for the month and puts the bill on the supplier&apos;s account. No cash or bank moves until it is paid.
        </p>
        <div className="flex justify-end">
          <Button onClick={submit} disabled={!ready || pending} data-testid="rent-save">
            {pending ? 'Posting…' : 'Post Rent Bill'}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
