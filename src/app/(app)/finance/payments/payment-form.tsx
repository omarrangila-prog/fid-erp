'use client';

import { transactionCurrencies, sellsInLocalCurrencyOnly, CURRENCY_NAMES } from '@/lib/company-currencies';
import * as React from 'react';
import { MasterSelect } from '@/components/shared/master-select';
import { vendorCreateSpec, cashBankCreateSpec } from '@/components/shared/master-specs';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { HandCoins } from 'lucide-react';
import { focusFirstError } from '@/lib/focus-first-error';
import { FormError } from '@/components/shared/form-error';
import { Button } from '@/components/ui/button';
import { Input, MoneyInput, Select, Textarea } from '@/components/ui/input';
import { Field } from '@/components/ui/field';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { type ComboOption } from '@/components/ui/combobox';
import { Callout, EmptyState } from '@/components/ui/feedback';
import { dec, tryDec, sum, convertToUsd } from '@/lib/money';
import { formatMoney, formatDate, todayInputValue } from '@/lib/format';
import { savePaymentAction, postPaymentAction } from '@/server/actions/finance-actions';
import { useSaveAndOpen } from '@/lib/use-save-and-open';
import { accountsFor } from '@/lib/cash-account-choice';
import { useClientKey } from '@/lib/use-client-key';
import { LedgerAccountField } from '@/components/shared/ledger-account-field';
import { ledgerTargetPayload, ledgerTargetValue } from '@/lib/ledger-target';
import type { LedgerSettlementOption } from '@/lib/services/ledger-settlement';

export type OpenContract = {
  /** A contract is the coffee; an expense is a cost the supplier billed. */
  kind: 'CONTRACT' | 'EXPENSE';
  id: string;
  /** What to call this on screen: the client's own reference, or the cost. */
  label: string;
  contractDate: string;
  currency: string;
  outstanding: string;
  /** Null for a cost booked without a supplier — it is settled from the cost itself. */
  vendorId: string | null;
  /** The document's own local-per-USD rate: an order's rate, a cost's rate. */
  rateLocalPerUsd?: string;
};

export type PaymentInitial = {
  id: string;
  status: string;
  paymentNumber: string;
  paymentDate: string;
  vendorId: string | null;
  currency: string;
  amount: string;
  rateToUsd: string;
  rateLocalPerUsd: string;
  paymentMethod: string;
  cashBankAccountId: string | null;
  ledgerAccountId?: string | null;
  ledgerAgentId?: string | null;
  reference: string;
  description: string;
  allocations: Array<{ id: string; amount: string }>;
  cheque: { chequeNumber: string; chequeDate: string; bankName: string } | null;
};

/**
 * Supplier payment. The mirror of a receipt: money out, allocated against
 * purchase contracts rather than sales invoices.
 */
export function PaymentForm({
  vendors,
  accounts,
  ledgerAccounts = [],
  contracts,
  localCurrency,
  defaultLocalRate,
  preselectedExpenseId,
  canCreateCashBank = false,
  canPost = true,
  initial,
}: {
  vendors: Array<ComboOption & { currency: string }>;
  accounts: Array<ComboOption & { currency: string; accountType: 'CASH' | 'PETTY_CASH' | 'BANK' }>;
  /** Accounts a payment may be settled against, ledger to ledger. */
  ledgerAccounts?: LedgerSettlementOption[];
  contracts: OpenContract[];
  localCurrency: string;
  defaultLocalRate: string;
  preselectedExpenseId?: string;
  canPost?: boolean;
  /** Opening a drawer creates a ledger account, so it is its own permission. */
  canCreateCashBank?: boolean;
  /** An existing payment, opened to be corrected under its own number. */
  initial?: PaymentInitial;
}) {
  const router = useRouter();
  const clientKey = useClientKey();
  const { busy, start, opening } = useSaveAndOpen();
  const [error, setError] = React.useState<string | null>(null);
  const [fieldIssues, setFieldIssues] = React.useState<Record<string, string>>({});

  const preselected = contracts.find((c) => c.kind === 'EXPENSE' && c.id === preselectedExpenseId);
  // A cost booked to nobody is paid from the cost itself: no supplier is asked
  // for, and the payment goes against that cost and nothing else.
  const accruedCost = preselected && !preselected.vendorId ? preselected : null;

  const [form, setForm] = React.useState({
    paymentDate: initial?.paymentDate ?? todayInputValue(),
    vendorId: initial?.vendorId ?? preselected?.vendorId ?? null,
    currency: initial?.currency ?? preselected?.currency ?? 'USD',
    amount: initial?.amount ?? preselected?.outstanding ?? '',
    rateToUsd: initial?.rateToUsd ?? (preselected && preselected.currency !== 'USD' ? defaultLocalRate : '1'),
    rateLocalPerUsd: initial?.rateLocalPerUsd ?? defaultLocalRate,
    paymentMethod: initial?.paymentMethod ?? 'BANK_TRANSFER',
    cashBankAccountId: (initial?.cashBankAccountId ?? null) as string | null,
    ledgerAccountId: ledgerTargetValue(initial?.ledgerAccountId, initial?.ledgerAgentId),
    reference: initial?.reference ?? '',
    description: initial?.description ?? '',
    chequeNumber: initial?.cheque?.chequeNumber ?? '',
    chequeDate: initial?.cheque?.chequeDate ?? '',
    bankName: initial?.cheque?.bankName ?? '',
  });

  const [allocations, setAllocations] = React.useState<Record<string, string>>(
    initial
      ? Object.fromEntries(initial.allocations.map((a) => [a.id, a.amount]))
      : preselected
        ? { [preselected.id]: preselected.outstanding }
        : {},
  );

  const vendorContracts = React.useMemo(
    () => (accruedCost ? [accruedCost] : contracts.filter((c) => Boolean(c.vendorId) && c.vendorId === form.vendorId)),
    [contracts, form.vendorId, accruedCost],
  );

  const isForeign = form.currency !== 'USD';
  /*
   * Morocco and Pakistan enter the dollar rate once, on the purchase order. A
   * payment in their own money for a cost in their own money (or in dollars
   * for a dollar bill) asks for no rate: it carries the document's own rate,
   * else the orders' average. Local money paying a dollar bill is a real
   * conversion, and the bank's rate for it is still asked for.
   */
  const appliedDocs = Object.entries(allocations)
    .filter(([, amount]) => amount && Number(amount) > 0)
    .map(([id]) => contracts.find((c) => c.id === id))
    .filter((c): c is OpenContract => Boolean(c));
  const crossCurrency = appliedDocs.some((c) => c.currency !== form.currency);
  const autoRate =
    sellsInLocalCurrencyOnly(localCurrency) && !crossCurrency && (form.currency === localCurrency || form.currency === 'USD');
  const autoLocalRate = initial?.rateLocalPerUsd || appliedDocs[0]?.rateLocalPerUsd || defaultLocalRate;
  const isCheque = form.paymentMethod === 'CHEQUE';
  // Settled against another account in the books: no drawer to choose.
  const isLedger = form.paymentMethod === 'LEDGER_TRANSFER';
  // Cash goes into the drawer without asking; a bank transfer still needs to
  // say which bank.
  const accountChoice = React.useMemo(
    () => accountsFor(accounts, form.paymentMethod, form.currency),
    [accounts, form.paymentMethod, form.currency],
  );
  const cashBankAccountId = accountChoice.automatic ?? form.cashBankAccountId;

  const amountUsd = React.useMemo(() => {
    if (!form.amount) return dec(0);
    try {
      const rate = autoRate && form.currency === localCurrency ? autoLocalRate : form.rateToUsd;
      return isForeign ? convertToUsd(form.amount, rate || '1', form.currency) : dec(form.amount);
    } catch {
      return dec(0);
    }
  }, [form.amount, form.rateToUsd, form.currency, isForeign, autoRate, autoLocalRate, localCurrency]);

  const allocatedTotal = sum(Object.values(allocations).filter(Boolean).map((v) => tryDec(v)));
  /*
   * Money said to be paid but not put against a cost. It is an advance only
   * if the user says it is: otherwise it is the balance still owed, and
   * booking it would take cash out of a drawer it never left.
   */
  const unapplied = tryDec(form.amount).minus(allocatedTotal);
  const [keepRemainderAsAdvance, setKeepRemainderAsAdvance] = React.useState(false);

  function submit(andPost: boolean) {
    setError(null);
    setFieldIssues({});
    if (isLedger && !form.ledgerAccountId) {
      setFieldIssues({ ledgerAccountId: 'Choose the ledger account on the other side.' });
      focusFirstError();
      return;
    }

    const payload = {
      clientKey: clientKey(),
      paymentDate: form.paymentDate,
      vendorId: accruedCost ? '' : (form.vendorId ?? ''),
      currency: form.currency,
      amount: form.amount,
      rateToUsd: !isForeign ? '1' : autoRate ? autoLocalRate : form.rateToUsd,
      rateLocalPerUsd: autoRate ? autoLocalRate : form.currency === localCurrency ? form.rateToUsd || '1' : form.rateLocalPerUsd,
      paymentMethod: form.paymentMethod,
      cashBankAccountId: isLedger ? '' : (cashBankAccountId ?? ''),
      ...ledgerTargetPayload(isLedger ? form.ledgerAccountId : null),
      cheque: isCheque
        ? {
            chequeNumber: form.chequeNumber,
            chequeDate: form.chequeDate || form.paymentDate,
            bankName: form.bankName,
            beneficiary: '',
            agentId: '',
            notes: '',
          }
        : null,
      shipmentId: '',
      reference: form.reference,
      description: form.description,
      allocations: Object.entries(allocations)
        .filter(([, amount]) => amount && Number(amount) > 0)
        .map(([id, amount]) => {
          const row = contracts.find((c) => c.id === id);
          return row?.kind === 'EXPENSE'
            ? { expenseId: id, amount }
            : { purchaseContractId: id, amount };
        }),
      keepRemainderAsAdvance: unapplied.greaterThan('0.005') ? keepRemainderAsAdvance : undefined,
    };

    start(async () => {
      const result = await savePaymentAction(initial?.id ?? null, JSON.stringify(payload));
      if (!result?.ok) {
        setError(result?.error ?? 'The payment could not be saved.');
        setFieldIssues(result && !result.ok ? (result.errors ?? {}) : {});
        focusFirstError();
        return;
      }

      // A posted payment is re-posted by the save itself.
      if (andPost && initial?.status !== 'POSTED') {
        const posted = await postPaymentAction(result.id);
        if (!posted.ok) {
          setError(posted.error);
          opening();
          router.push(`/finance/payments/${result.id}`);
          return;
        }
        toast.success('Payment posted.');
      } else if (initial?.status === 'POSTED') {
        toast.success('Payment corrected. The old posting is out of the books and the new one is on.');
      } else {
        toast.success('Payment saved as a draft.');
      }

      opening();

      router.push(`/finance/payments/${result.id}`);
    });
  }

  if (vendors.length === 0) {
    return <EmptyState icon={HandCoins} title="No suppliers yet" description="Add a supplier before recording a payment." />;
  }

  return (
    <div className="space-y-5">
      <FormError message={error} fieldErrors={fieldIssues} />

      <Card>
        <CardHeader>
          <CardTitle>Payment</CardTitle>
          <CardDescription>Who was paid, how much, and from which account.</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {accruedCost ? (
            <Field label="Settles" hint="Booked without a supplier, so none is asked for here.">
              <Input value={accruedCost.label} readOnly />
            </Field>
          ) : (
            <Field label="Supplier" required error={fieldIssues.vendorId}>
              <MasterSelect
                autoFocus
                options={vendors}
                value={form.vendorId}
                onChange={(value) => {
                  setForm({ ...form, vendorId: value });
                  setAllocations({});
                }}
                placeholder="Choose a supplier…"
                invalid={Boolean(fieldIssues.vendorId)}
                create={vendorCreateSpec(form.currency, localCurrency)}
              />
            </Field>
          )}

          <Field label="Payment date" error={fieldIssues.paymentDate}>
            <Input type="date" value={form.paymentDate} onChange={(e) => setForm({ ...form, paymentDate: e.target.value })} />
          </Field>

          <Field label="Payment method" required>
            <Select
              value={form.paymentMethod}
              onChange={(e) => setForm({ ...form, paymentMethod: e.target.value, cashBankAccountId: null })}
            >
              <option value="BANK_TRANSFER">Bank transfer</option>
              <option value="CASH">Cash</option>
              <option value="CHEQUE">Cheque</option>
              <option value="LEDGER_TRANSFER">Ledger to ledger</option>
            </Select>
          </Field>

          <Field label="Currency paid">
            <Select
              value={form.currency}
              onChange={(e) =>
                setForm({
                  ...form,
                  currency: e.target.value,
                  rateToUsd: e.target.value === 'USD' ? '1' : '',
                  cashBankAccountId: null,
                  ledgerAccountId: null,
                })
              }
            >
              {transactionCurrencies(localCurrency).map((code) => (
                <option key={code} value={code}>
                  {code} — {CURRENCY_NAMES[code] ?? code}
                </option>
              ))}
            </Select>
          </Field>

          <Field label="Amount paid" required error={fieldIssues.amount}>
            <MoneyInput currency={form.currency} value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} />
          </Field>

          {isLedger ? (
            <LedgerAccountField
              id="paymentLedgerAccount"
              label="Settled through"
              options={ledgerAccounts}
              currency={form.currency}
              value={form.ledgerAccountId}
              onChange={(value) => setForm({ ...form, ledgerAccountId: value })}
              error={fieldIssues.ledgerAccountId}
            />
          ) : null}

          {!isCheque && !isLedger ? (
            <Field
              label="Paid from"
              required
              hint={accountChoice.automatic ? 'Cash comes out of Cash in Hand.' : `Only ${form.currency} accounts are shown.`}
              error={fieldIssues.cashBankAccountId}
            >
              <MasterSelect
                options={accountChoice.options}
                value={cashBankAccountId}
                onChange={(value) => setForm({ ...form, cashBankAccountId: value })}
                placeholder="Choose an account…"
                emptyText={`No ${form.currency} account exists`}
                create={
                  canCreateCashBank
                    ? cashBankCreateSpec(form.currency, form.paymentMethod === 'CASH' ? 'CASH' : 'BANK', localCurrency)
                    : undefined
                }
              />
            </Field>
          ) : null}

          {autoRate ? (
            <Field label="USD rate" hint="From the purchase order — nothing to enter.">
              <div className="tnum flex h-10 items-center rounded-lg border border-line bg-paper px-3 text-sm text-ink-muted" data-testid="payment-auto-rate">
                {Number(autoLocalRate).toFixed(4)} {localCurrency} per USD
              </div>
            </Field>
          ) : isForeign ? (
            <>
              <Field
                label={sellsInLocalCurrencyOnly(localCurrency) ? `Bank rate (${form.currency} per 1 USD)` : `Rate (${form.currency} per 1 USD)`}
                hint={sellsInLocalCurrencyOnly(localCurrency) ? 'The rate the bank converted at: what was paid ÷ the dollars settled.' : undefined}
                required
                error={fieldIssues.rateToUsd}
              >
                <Input value={form.rateToUsd} onChange={(e) => setForm({ ...form, rateToUsd: e.target.value })} className="tnum text-right" />
              </Field>
              <Field label="USD equivalent">
                <div className="tnum flex h-10 items-center justify-end rounded-lg border border-line bg-forest-50 px-3 text-sm font-semibold">
                  {formatMoney(amountUsd, 'USD')}
                </div>
              </Field>
            </>
          ) : null}

          {/*
            Only when the voucher is in neither USD nor the company's own
            currency. A MAD payment from a MAD company was asked for the MAD
            rate twice — once as the voucher rate and again here — and the
            second was ignored by the posting, which uses the voucher's own.
          */}
          {form.currency !== localCurrency && !autoRate ? (
            <Field label={`Rate (${localCurrency} per 1 USD)`} required hint="For this company's own reporting.">
              <Input
                value={form.rateLocalPerUsd}
                onChange={(e) => setForm({ ...form, rateLocalPerUsd: e.target.value })}
                className="tnum text-right"
              />
            </Field>
          ) : null}

          <Field label="Reference">
            <Input value={form.reference} onChange={(e) => setForm({ ...form, reference: e.target.value })} />
          </Field>
        </CardContent>
      </Card>

      {isCheque ? (
        <Card>
          <CardHeader>
            <CardTitle>Cheque details</CardTitle>
            <CardDescription>The bank is only reduced when the cheque is presented and cleared.</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-3">
            <Field label="Cheque number" required>
              <Input value={form.chequeNumber} onChange={(e) => setForm({ ...form, chequeNumber: e.target.value })} />
            </Field>
            <Field label="Cheque date" required>
              <Input type="date" value={form.chequeDate} onChange={(e) => setForm({ ...form, chequeDate: e.target.value })} />
            </Field>
            <Field label="Drawn on bank" required>
              <Input value={form.bankName} onChange={(e) => setForm({ ...form, bankName: e.target.value })} />
            </Field>
          </CardContent>
        </Card>
      ) : null}

      {form.vendorId || accruedCost ? (
        <Card>
          <CardHeader>
            <CardTitle>Apply to what is owed</CardTitle>
            <CardDescription>Leave blank to hold the payment on account.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {vendorContracts.length === 0 ? (
              <p className="py-4 text-center text-xs text-ink-subtle">Nothing is outstanding with this supplier.</p>
            ) : (
              vendorContracts.map((contract) => (
                <div key={contract.id} className="flex items-center justify-between gap-3 rounded-lg border border-line p-3">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-ink">{contract.label}</p>
                    <p className="text-xs text-ink-subtle">
                      {contract.kind === 'EXPENSE' ? 'Cost · ' : ''}
                      {formatDate(contract.contractDate)} · {formatMoney(contract.outstanding, contract.currency)} outstanding
                    </p>
                  </div>
                  <div className="w-36 shrink-0">
                    <MoneyInput
                      aria-label={`Amount applied to ${contract.label}`}
                      currency={contract.currency}
                      value={allocations[contract.id] ?? ''}
                      onChange={(e) => setAllocations({ ...allocations, [contract.id]: e.target.value })}
                      placeholder="0.00"
                    />
                  </div>
                </div>
              ))
            )}

            {allocatedTotal.greaterThan(0) ? (
              <p className="text-right text-xs text-ink-muted">
                Applied: <span className="tnum font-semibold text-ink">{allocatedTotal.toString()}</span>
              </p>
            ) : null}

            {unapplied.greaterThan('0.005') ? (
              <div
                className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm"
                role="alert"
                data-testid="payment-unapplied"
              >
                <p className="text-amber-900">
                  <strong>{formatMoney(unapplied, form.currency)}</strong> of this payment is not put against any cost. If
                  that money was not actually paid, lower <em>Amount</em> to what was.
                </p>
                <label className="flex items-center gap-2 text-amber-900">
                  <input
                    type="checkbox"
                    className="size-4 accent-gold-600"
                    checked={keepRemainderAsAdvance}
                    onChange={(e) => setKeepRemainderAsAdvance(e.target.checked)}
                  />
                  It was paid — leave {formatMoney(unapplied, form.currency)} on the supplier&rsquo;s account as an advance
                </label>
              </div>
            ) : null}
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardContent className="pt-5">
          <Field label="Memo" hint="What this payment was for — it follows the payment onto the supplier's ledger and the cash book.">
            <Textarea
              value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
              placeholder="e.g. Part payment on ICUL/FID/002, by bank transfer"
              aria-label="Memo"
            />
          </Field>
        </CardContent>
      </Card>

      <Callout tone="info">
        Posting reduces the supplier&rsquo;s payable in their own currency and decreases the account the money left by
        exactly what was paid. Where the two currencies differ, the exchange difference is recognised at revaluation.
      </Callout>

      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button variant="outline" onClick={() => router.back()} disabled={busy}>
          Cancel
        </Button>
        {/* A posted payment is corrected in one press: the save rewrites the
            posting under the same number. */}
        {initial?.status === 'POSTED' ? (
          <Button variant="accent" onClick={() => submit(true)} loading={busy}>
            Save the correction
          </Button>
        ) : (
          <>
            <Button variant="outline" onClick={() => submit(false)} loading={busy}>
              Save draft
            </Button>
            {canPost ? (
              <Button variant="accent" onClick={() => submit(true)} loading={busy}>
                Save and post
              </Button>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
