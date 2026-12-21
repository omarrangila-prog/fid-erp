'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Field } from '@/components/ui/field';
import { Input, MoneyInput, Select, Textarea } from '@/components/ui/input';
import { editAgentSettlementAction } from '@/server/actions/finance-actions';

type Values = {
  settlementDate: string;
  cashBankAccountId: string;
  currency: string;
  amount: string;
  rateToUsd: string;
  rateLocalPerUsd: string;
  reference: string;
  notes: string;
};

export function SettlementEditForm({
  id,
  backHref,
  movesMoney,
  localCurrency,
  accounts,
  initial,
}: {
  id: string;
  backHref: string;
  movesMoney: boolean;
  localCurrency: string;
  accounts: Array<{ id: string; name: string; currency: string }>;
  initial: Values;
}) {
  const router = useRouter();
  const [v, setV] = React.useState(initial);
  const [error, setError] = React.useState<string | null>(null);
  const [pending, startTransition] = React.useTransition();
  const set = (key: keyof Values) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setV((p) => ({ ...p, [key]: e.target.value }));
  const chooseAccount = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const account = accounts.find((a) => a.id === e.target.value);
    setV((p) => ({ ...p, cashBankAccountId: e.target.value, currency: account?.currency ?? p.currency, rateToUsd: account?.currency === 'USD' ? '1' : p.rateToUsd }));
  };
  const save = () =>
    startTransition(async () => {
      setError(null);
      const result = await editAgentSettlementAction(id, v);
      if (!result?.ok) {
        setError(result?.error ?? 'Could not save.');
        return;
      }
      toast.success(result.message);
      router.push(backHref);
    });
  return (
    <Card>
      <CardContent className="space-y-4 pt-6">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Date" required>
            <Input type="date" value={v.settlementDate} onChange={set('settlementDate')} />
          </Field>
          {movesMoney ? (
            <Field label="Cash or bank account" required>
              <Select value={v.cashBankAccountId} onChange={chooseAccount}>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name} · {a.currency}
                  </option>
                ))}
              </Select>
            </Field>
          ) : null}
          <Field label="Amount" required>
            <MoneyInput currency={v.currency} value={v.amount} onChange={set('amount')} data-testid="settlement-amount" />
          </Field>
          {v.currency !== 'USD' ? (
            <Field label={`Rate (${v.currency} per USD)`} required>
              <Input value={v.rateToUsd} onChange={set('rateToUsd')} inputMode="decimal" />
            </Field>
          ) : null}
          {v.currency !== localCurrency && localCurrency !== 'USD' ? (
            <Field label={`Rate (${localCurrency} per USD)`} required>
              <Input value={v.rateLocalPerUsd} onChange={set('rateLocalPerUsd')} inputMode="decimal" />
            </Field>
          ) : null}
          <Field label="Reference">
            <Input value={v.reference} onChange={set('reference')} />
          </Field>
          <Field label="Notes" className="sm:col-span-2">
            <Textarea rows={2} value={v.notes} onChange={set('notes')} />
          </Field>
        </div>
        {error ? <p className="text-xs font-medium text-red-600">{error}</p> : null}
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={() => router.push(backHref)} disabled={pending}>
            Cancel
          </Button>
          <Button onClick={save} loading={pending} disabled={!v.settlementDate || !v.amount || (movesMoney && !v.cashBankAccountId)} data-testid="settlement-save">
            Save correction
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
