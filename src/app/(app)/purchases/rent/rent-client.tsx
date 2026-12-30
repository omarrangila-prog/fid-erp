'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input, Select } from '@/components/ui/input';
import { Field } from '@/components/ui/field';
import { Dialog, DialogContent, DialogFooter } from '@/components/ui/dialog';
import { matchVoucherToBillAction } from '@/server/actions/rent-actions';

/** Chooses whose rent is shown: the ledger of whoever bills it, or a supplier. */
export function PayeePicker({ ledgers, vendors, value }: { ledgers: Array<{ value: string; label: string }>; vendors: Array<{ id: string; name: string }>; value: string }) {
  const router = useRouter();
  return (
    <Select
      aria-label="Whose rent"
      value={value}
      onChange={(e) => router.push(e.target.value.startsWith('ledger:') ? `/purchases/rent?ledger=${e.target.value.slice(7)}` : `/purchases/rent?vendor=${e.target.value}`)}
      data-testid="rent-supplier"
      className="max-w-xs"
    >
      {ledgers.map((l) => (
        <option key={l.value} value={`ledger:${l.value}`}>
          {l.label}
        </option>
      ))}
      <option value="all">All suppliers</option>
      {vendors.map((v) => (
        <option key={v.id} value={v.id}>
          {v.name}
        </option>
      ))}
    </Select>
  );
}

export type VoucherChoice = { id: string; label: string; available: string };

/**
 * Says which bill a bank payment already made by journal voucher paid. Nothing
 * moves in cash or bank: the voucher was the payment.
 */
export function MatchPaymentButton({
  expenseId,
  billLabel,
  outstanding,
  currency,
  vouchers,
}: {
  expenseId: string;
  billLabel: string;
  outstanding: string;
  currency: string;
  vouchers: VoucherChoice[];
}) {
  const router = useRouter();
  const [open, setOpen] = React.useState(false);
  const [voucherId, setVoucherId] = React.useState('');
  const [amount, setAmount] = React.useState('');
  const [pending, startTransition] = React.useTransition();
  const picked = vouchers.find((v) => v.id === voucherId);

  const choose = (id: string) => {
    setVoucherId(id);
    const v = vouchers.find((x) => x.id === id);
    if (v) setAmount(String(Math.min(Number(v.available), Number(outstanding)).toFixed(2)));
  };

  const submit = () => {
    startTransition(async () => {
      const result = await matchVoucherToBillAction({ expenseId, journalEntryId: voucherId, amount: amount.trim() || null });
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      toast.success(result.message ?? 'Payment matched to the bill.');
      setOpen(false);
      router.refresh();
    });
  };

  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)} disabled={vouchers.length === 0} data-testid="rent-match" title={vouchers.length === 0 ? 'No bank payment by journal voucher is waiting to be matched.' : undefined}>
        Match Payment
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent title="Match an existing payment" description={billLabel}>
          <div className="space-y-4" data-testid="rent-match-dialog">
            <p className="text-sm text-ink-muted">
              For money already paid from the bank by a journal voucher. The voucher stays the only bank movement; this only records which bill it paid. Still owed on this bill: {currency} {Number(outstanding).toLocaleString('en-US', { minimumFractionDigits: 2 })}.
            </p>
            <Field label="Payment (journal voucher)" htmlFor="rent-voucher" required>
              <Select id="rent-voucher" value={voucherId} onChange={(e) => choose(e.target.value)} data-testid="rent-voucher">
                <option value="">Choose the payment…</option>
                {vouchers.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.label}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label={`Amount to match (${currency})`} htmlFor="rent-match-amount" required hint={picked ? `Not yet matched on this voucher: ${currency} ${Number(picked.available).toLocaleString('en-US', { minimumFractionDigits: 2 })}` : undefined}>
              <Input id="rent-match-amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} data-testid="rent-match-amount" />
            </Field>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button onClick={submit} disabled={!voucherId || !amount || pending} data-testid="rent-match-save">
              {pending ? 'Matching…' : 'Match Payment'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
