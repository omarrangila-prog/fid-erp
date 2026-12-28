'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Plus, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input, Select } from '@/components/ui/input';
import { Field } from '@/components/ui/field';
import { Combobox, type ComboOption } from '@/components/ui/combobox';
import { Card, CardContent } from '@/components/ui/card';
import { ledgerForCategories } from '@/lib/ledger-sections';
import { safely } from '@/lib/safely';
import { useClientKey } from '@/lib/use-client-key';
import { postExpenseVoucherAction } from '@/server/actions/expense-voucher-actions';

type Line = { key: number; shipmentId: string | null; categoryId: string; amount: string; description: string };
const validAmount = (v: string) => /^\d+(\.\d{1,2})?$/.test(v.trim()) && Number(v) > 0;
const fmt = (v: number, currency: string) => `${currency} ${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** "Paid from" for a bill that stays owed on its ledger. */
const OWED = 'OWED';

/**
 * One amount out of cash or bank, spread over several shipments (or general
 * costs): the bank shows the one amount, each shipment carries its share. With
 * a ledger chosen, the bill goes on that ledger, paid now or left owed.
 */
export function ExpenseVoucherForm({
  accounts,
  ledgers,
  shipments,
  categories,
  currency,
  today,
}: {
  accounts: Array<{ value: string; label: string; accountType: string }>;
  ledgers: Array<{ value: string; label: string }>;
  shipments: ComboOption[];
  categories: Array<{ value: string; label: string; kind: 'SHIPMENT' | 'GENERAL' }>;
  currency: string;
  today: string;
}) {
  const router = useRouter();
  const clientKey = useClientKey();
  const [pending, startTransition] = React.useTransition();
  const [date, setDate] = React.useState(today);
  const [accountId, setAccountId] = React.useState<string | null>(null);
  // Null until somebody chooses: the lines decide it. A choice made by hand stays, "No ledger" included.
  const [chosenLedger, setChosenLedger] = React.useState<string | null>(null);
  const [cheque, setCheque] = React.useState(false);
  const [chequeNumber, setChequeNumber] = React.useState('');
  const [payee, setPayee] = React.useState('');
  const [kind, setKind] = React.useState<'SHIPMENT' | 'GENERAL'>('SHIPMENT');
  const [reference, setReference] = React.useState('');
  const [memo, setMemo] = React.useState('');
  const next = React.useRef(2);
  const blank = (key: number): Line => ({ key, shipmentId: null, categoryId: '', amount: '', description: '' });
  const [lines, setLines] = React.useState<Line[]>([blank(0), blank(1)]);
  const [saved, setSaved] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const account = accounts.find((a) => a.value === accountId);
  const isBank = account ? account.accountType !== 'CASH' : false;
  const suggested = ledgerForCategories(lines.map((l) => categories.find((c) => c.value === l.categoryId)?.label ?? ''), ledgers);
  const ledgerId = chosenLedger ?? suggested;
  const ledger = ledgers.find((l) => l.value === ledgerId);
  const owed = Boolean(ledger) && accountId === OWED;
  const byCheque = cheque && isBank && !ledger;
  const shown = categories.filter((c) => c.kind === kind);
  const total = lines.reduce((t, l) => t + (validAmount(l.amount) ? Number(l.amount) : 0), 0);
  const ready =
    Boolean(date && (account || owed) && !saved) &&
    (!byCheque || Boolean(chequeNumber.trim() && payee.trim())) &&
    lines.length > 0 &&
    lines.every((l) => l.categoryId && validAmount(l.amount) && (kind === 'GENERAL' || l.shipmentId));

  const update = (key: number, patch: Partial<Line>) => setLines((prev) => prev.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  const submit = () => {
    if (!ready) return;
    setError(null);
    startTransition(async () => {
      const method = byCheque ? 'CHEQUE' : isBank ? 'BANK_TRANSFER' : 'CASH';
      const result = await safely(postExpenseVoucherAction({
        clientKey: clientKey(),
        date,
        ledgerAccountId: ledger?.value ?? null,
        cashBankAccountId: account?.value ?? null,
        method,
        cheque: method === 'CHEQUE' ? { chequeNumber: chequeNumber.trim(), chequeDate: date, bankName: account!.label, beneficiary: payee.trim() } : null,
        kind,
        // A cheque ticked before a ledger was chosen: its number is not lost.
        reference: reference.trim() || (ledger && cheque ? chequeNumber.trim() : '') || null,
        memo: memo.trim() || null,
        lines: lines.map((l) => ({
          shipmentId: kind === 'SHIPMENT' ? l.shipmentId : null,
          expenseCategoryId: l.categoryId,
          amount: l.amount.trim(),
          description: l.description.trim() || null,
        })),
      }));
      if (!result.ok) {
        setError(result.error);
        toast.error(result.error);
        return;
      }
      setSaved(true);
      toast.success(result.message ?? 'Posted.');
      router.push(ledger ? `/reports/general-ledger?account=${ledger.value}` : `/finance/payments/${result.data.paymentId}`);
    });
  };

  return (
    <Card>
      <CardContent className="space-y-4 pt-6" data-testid="expense-voucher">
        <p className="text-sm text-ink-muted">
          One amount paid out once — for example one cheque of {currency} 10,000 that paid transport on two shipments. The bank shows the one amount; each shipment
          gets its own share in its landed cost.
        </p>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="Date" htmlFor="ev-date" required>
            <Input id="ev-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} data-testid="ev-date" />
          </Field>
          <Field label="Ledger (who billed it)" htmlFor="ev-ledger" hint={ledger ? 'Every line goes on this ledger. Choose No ledger to leave it off.' : 'Optional. The bill and its payment show on this ledger.'}>
            <Select
              id="ev-ledger"
              value={ledgerId}
              onChange={(e) => {
                setChosenLedger(e.target.value);
                if (!e.target.value && accountId === OWED) setAccountId(null);
              }}
              data-testid="ev-ledger"
            >
              <option value="">No ledger</option>
              {ledgers.map((l) => (
                <option key={l.value} value={l.value}>
                  {l.label}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Paid from" htmlFor="ev-account" required hint={`Only ${currency} accounts are shown.`}>
            <Combobox
              id="ev-account"
              options={ledger ? [{ value: OWED, label: 'Not paid yet', hint: `stays owed on ${ledger.label}` }, ...accounts] : accounts}
              value={accountId}
              onChange={setAccountId}
              placeholder="Choose cash or bank…"
            />
          </Field>
          <Field label="Reference" htmlFor="ev-reference" hint="Bank advice, cheque or receipt number.">
            <Input id="ev-reference" value={reference} onChange={(e) => setReference(e.target.value)} maxLength={60} data-testid="ev-reference" />
          </Field>
        </div>
        {isBank && ledger ? (
          <p className="text-xs text-ink-muted">Paid by cheque? Put its number in Reference. The bank goes down now, not when the cheque clears.</p>
        ) : null}
        {isBank && !ledger ? (
          <div className="flex flex-wrap items-end gap-3">
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={cheque} onChange={(e) => setCheque(e.target.checked)} data-testid="ev-cheque" />
              Paid by cheque
            </label>
            {cheque ? (
              <>
                <Field label="Cheque number" htmlFor="ev-cheque-number" required>
                  <Input id="ev-cheque-number" value={chequeNumber} onChange={(e) => setChequeNumber(e.target.value)} maxLength={40} />
                </Field>
                <Field label="Made out to" htmlFor="ev-payee" required>
                  <Input id="ev-payee" value={payee} onChange={(e) => setPayee(e.target.value)} maxLength={160} />
                </Field>
              </>
            ) : null}
          </div>
        ) : null}

        <fieldset>
          <legend className="mb-1.5 text-xs font-medium text-ink">What was it for?</legend>
          <div className="flex gap-2">
            {(
              [
                ['SHIPMENT', 'Shipment expense'],
                ['GENERAL', 'General expense'],
              ] as const
            ).map(([value, label]) => (
              <label key={value} className={`flex cursor-pointer items-center gap-2 rounded-lg border-2 px-3 py-2 text-xs ${kind === value ? 'border-forest-500 bg-forest-50/60 font-medium' : 'border-line'}`}>
                <input
                  type="radio"
                  name="ev-kind"
                  value={value}
                  checked={kind === value}
                  onChange={() => {
                    setKind(value);
                    setLines((prev) => prev.map((l) => ({ ...l, categoryId: '', shipmentId: null })));
                  }}
                />
                {label}
              </label>
            ))}
          </div>
        </fieldset>

        <div className="space-y-2">
          {lines.map((l, i) => (
            <div key={l.key} className="grid items-end gap-2 rounded-md border border-line p-3 sm:grid-cols-12" data-testid="ev-line">
              {kind === 'SHIPMENT' ? (
                <Field label={`Shipment ${i + 1}`} htmlFor={`ev-ship-${l.key}`} required className="sm:col-span-4">
                  <Combobox id={`ev-ship-${l.key}`} options={shipments} value={l.shipmentId} onChange={(v) => update(l.key, { shipmentId: v })} placeholder="Choose the shipment…" wrap />
                </Field>
              ) : null}
              <Field label="Paid for" htmlFor={`ev-cat-${l.key}`} required className={kind === 'SHIPMENT' ? 'sm:col-span-3' : 'sm:col-span-5'}>
                <Select id={`ev-cat-${l.key}`} value={l.categoryId} onChange={(e) => update(l.key, { categoryId: e.target.value })} data-testid="ev-category">
                  <option value="">Transport, loading, tips…</option>
                  {shown.map((c) => (
                    <option key={c.value} value={c.value}>
                      {c.label}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label={`Amount (${currency})`} htmlFor={`ev-amt-${l.key}`} required className="sm:col-span-2">
                <Input id={`ev-amt-${l.key}`} inputMode="decimal" value={l.amount} onChange={(e) => update(l.key, { amount: e.target.value })} data-testid="ev-amount" />
              </Field>
              <Field label="Note" htmlFor={`ev-note-${l.key}`} className={kind === 'SHIPMENT' ? 'sm:col-span-2' : 'sm:col-span-4'}>
                <Input id={`ev-note-${l.key}`} value={l.description} onChange={(e) => update(l.key, { description: e.target.value })} maxLength={600} />
              </Field>
              <div className="sm:col-span-1">
                <Button type="button" variant="outline" size="sm" aria-label="Remove line" disabled={lines.length === 1} onClick={() => setLines((prev) => prev.filter((x) => x.key !== l.key))}>
                  <Trash2 />
                </Button>
              </div>
            </div>
          ))}
          <Button type="button" variant="outline" size="sm" onClick={() => setLines((prev) => [...prev, blank(next.current++)])} data-testid="ev-add-line">
            <Plus />
            Add line
          </Button>
        </div>

        <Field label="Memo" htmlFor="ev-memo">
          <Input id="ev-memo" value={memo} onChange={(e) => setMemo(e.target.value)} maxLength={500} />
        </Field>

        {error ? (
          <p role="alert" className="rounded-md bg-red-50 p-3 text-sm font-medium text-red-700" data-testid="ev-error">
            Not posted — nothing was saved. {error}
          </p>
        ) : null}

        <div className="flex items-center justify-between gap-3 rounded-md bg-forest-50 p-3 text-sm">
          <span>
            {owed ? `Owed on ${ledger!.label}` : `Out of ${account?.label ?? 'the account'} once${ledger ? `, on the ${ledger.label} ledger` : ''}`}: <strong className="tnum" data-testid="ev-total">{fmt(total, currency)}</strong>
          </span>
          <Button onClick={submit} disabled={!ready || pending} data-testid="ev-save">
            {pending ? 'Posting…' : owed ? 'Post Bill' : 'Post Expense Payment'}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
