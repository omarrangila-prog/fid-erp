'use client';

import * as React from 'react';
import { MasterSelect } from '@/components/shared/master-select';
import { customerCreateSpec, vendorCreateSpec } from '@/components/shared/master-specs';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Plus, Trash2, Info, PackageOpen } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input, Select, Textarea, MoneyInput, QuantityInput } from '@/components/ui/input';
import { Field, FieldGroup } from '@/components/ui/field';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Combobox } from '@/components/ui/combobox';
import { Callout } from '@/components/ui/feedback';
import { dec, tryDec, toMoney, sum, Decimal } from '@/lib/money';
import { formatMoney, formatQuantityKg, todayInputValue } from '@/lib/format';
import { saveCreditNoteAction, updateCreditNoteAction } from '@/server/actions/compliance-actions';
import { useSaveAndOpen } from '@/lib/use-save-and-open';
import { transactionCurrencies, sellsInLocalCurrencyOnly } from '@/lib/company-currencies';

export type CreditParty = { id: string; name: string; currency: string };
export type CreditDocument = {
  id: string;
  number: string;
  partyId: string;
  currency: string;
  totalLabel: string;
  headroomLabel: string;
};
export type CreditStock = {
  batchId: string;
  batchNumber: string;
  itemName: string;
  lotNumber: string | null;
  containerNumber: string | null;
  soldKg: string;
  landedUnitCostUsd: string;
  /** What it last sold for, so a return defaults to undoing that sale. */
  lastUnitPriceKg: string | null;
  lastWarehouseId: string | null;
  lastCustomerId: string | null;
};
export type CreditTaxCode = { id: string; code: string; name: string; ratePct: string };

type ReturnScope = 'CONTAINER' | 'LOT' | 'BATCH';

/** A note being corrected: its figures as saved. */
export type CreditNoteInitial = {
  id: string;
  status: string;
  partyId: string;
  documentId: string | null;
  creditDate: string;
  currency: string;
  rateToUsd: string;
  rateLocalPerUsd: string;
  reason: string;
  reference: string;
  notes: string;
  lines: Array<Omit<LineState, 'key'>>;
};

type LineState = {
  key: string;
  description: string;
  mode: 'VALUE' | 'STOCK';
  batchId: string | null;
  warehouseId: string;
  quantityKg: string;
  unitPrice: string;
  amount: string;
  taxCodeId: string;
};

const newLine = (taxCodeId: string): LineState => ({
  key: Math.random().toString(36).slice(2),
  description: '',
  mode: 'VALUE',
  batchId: null,
  warehouseId: '',
  quantityKg: '',
  unitPrice: '',
  amount: '',
  taxCodeId,
});

/**
 * Raising a credit note.
 *
 * The form asks, per line, whether coffee is physically coming back or whether
 * this is a pure allowance. That distinction is the one that matters: a value
 * credit only moves money, while a stock credit also puts kilograms back in a
 * warehouse and takes the cost of them back out of cost of sales.
 */
export function CreditNoteForm({
  type,
  parties,
  documents,
  stock,
  warehouses,
  taxCodes,
  taxLabel,
  taxEnabled,
  localCurrency,
  defaultRateLocalPerUsd,
  basePath,
  canCreateParty = false,
  initial,
}: {
  type: 'CUSTOMER' | 'VENDOR';
  parties: CreditParty[];
  documents: CreditDocument[];
  stock: CreditStock[];
  warehouses: Array<{ id: string; name: string }>;
  taxCodes: CreditTaxCode[];
  taxLabel: string;
  taxEnabled: boolean;
  localCurrency: string;
  defaultRateLocalPerUsd: string;
  basePath: string;
  canCreateParty?: boolean;
  initial?: CreditNoteInitial;
}) {
  const router = useRouter();
  const { busy, start, opening } = useSaveAndOpen();
  const [error, setError] = React.useState<string | null>(null);

  const defaultTaxCode = taxCodes[0]?.id ?? '';
  const [partyOptions, setPartyOptions] = React.useState(parties);
  const [partyId, setPartyId] = React.useState<string | null>(initial?.partyId ?? parties[0]?.id ?? null);
  const [documentId, setDocumentId] = React.useState<string | null>(initial?.documentId ?? null);
  const [creditDate, setCreditDate] = React.useState(initial?.creditDate ?? todayInputValue());
  const [currency, setCurrency] = React.useState(initial?.currency ?? parties[0]?.currency ?? 'USD');
  const [rateToUsd, setRateToUsd] = React.useState(initial?.rateToUsd ?? '1');
  const [rateLocalPerUsd, setRateLocalPerUsd] = React.useState(initial?.rateLocalPerUsd ?? defaultRateLocalPerUsd);
  const autoRate = sellsInLocalCurrencyOnly(localCurrency) && currency === localCurrency;
  const [reason, setReason] = React.useState(initial?.reason ?? '');
  const [reference, setReference] = React.useState(initial?.reference ?? '');
  const [notes, setNotes] = React.useState(initial?.notes ?? '');
  const [lines, setLines] = React.useState<LineState[]>(
    initial?.lines.length ? initial.lines.map((l) => ({ ...l, key: Math.random().toString(36).slice(2) })) : [newLine(defaultTaxCode)],
  );

  const [returnScope, setReturnScope] = React.useState<ReturnScope>('CONTAINER');
  const [returnTarget, setReturnTarget] = React.useState<string | null>(null);

  const partyDocuments = documents.filter((d) => d.partyId === partyId);

  /**
   * The reference each batch would be grouped under for the chosen scope.
   * A batch with no container cannot be returned "by container", so it is
   * simply absent from that list rather than shown and then refused.
   */
  const groupKey = React.useCallback(
    (item: CreditStock) =>
      returnScope === 'CONTAINER' ? item.containerNumber : returnScope === 'LOT' ? item.lotNumber : item.batchNumber,
    [returnScope],
  );

  const returnOptions = React.useMemo(() => {
    const groups = new Map<string, { kg: Decimal; batches: number; items: Set<string> }>();
    for (const item of stock) {
      const key = groupKey(item);
      if (!key) continue;
      const entry = groups.get(key) ?? { kg: new Decimal(0), batches: 0, items: new Set<string>() };
      entry.kg = entry.kg.plus(item.soldKg);
      entry.batches += 1;
      entry.items.add(item.itemName);
      groups.set(key, entry);
    }
    return [...groups.entries()].map(([key, entry]) => ({
      value: key,
      label: key,
      hint: `${formatQuantityKg(entry.kg)} sold · ${entry.batches} batch${entry.batches === 1 ? '' : 'es'}`,
      keywords: [...entry.items].join(' '),
    }));
  }, [stock, groupKey]);

  const matchingBatches = React.useMemo(
    () => (returnTarget ? stock.filter((item) => groupKey(item) === returnTarget) : []),
    [stock, groupKey, returnTarget],
  );
  const matchingKg = sum(matchingBatches.map((item) => dec(item.soldKg)));
  const matchingUnpriced = matchingBatches.filter((item) => !item.lastUnitPriceKg).length;

  /**
   * Turns the chosen consignment into lines, one per batch, at the quantity
   * sold and the price it was sold at. Anything already on the form stays: a
   * partial return plus a whole container is a normal thing to raise.
   */
  function addWholeReturn() {
    if (matchingBatches.length === 0) return;

    const added: LineState[] = matchingBatches.map((item) => ({
      key: Math.random().toString(36).slice(2),
      description: `Returned — ${item.batchNumber}${item.containerNumber ? ` · ${item.containerNumber}` : ''}`,
      mode: 'STOCK',
      batchId: item.batchId,
      warehouseId: item.lastWarehouseId ?? warehouses[0]?.id ?? '',
      quantityKg: dec(item.soldKg).toFixed(3),
      unitPrice: item.lastUnitPriceKg ? dec(item.lastUnitPriceKg).toFixed(4) : '',
      amount: '',
      taxCodeId: defaultTaxCode,
    }));

    // Drop the untouched starter line rather than leaving an empty row above
    // the ones just added.
    setLines((current) => {
      const meaningful = current.filter(
        (line) => line.description || line.batchId || line.amount || line.quantityKg,
      );
      return [...meaningful, ...added];
    });

    // The customer is almost always the one who bought it.
    const buyer = matchingBatches.find((item) => item.lastCustomerId)?.lastCustomerId ?? null;
    if (buyer && buyer !== partyId && parties.some((entry) => entry.id === buyer)) {
      choosePartyId(buyer);
    }

    setReturnTarget(null);
  }

  const partyChoices = partyOptions.map((p) => ({ value: p.id, label: p.name, hint: p.currency }));

  /**
   * A party added from inside the note. Both quick creates hand back the same
   * three things the note needs — who they are and the currency their account
   * is kept in — so one handler serves the customer and the supplier side.
   */
  function acceptNewParty(created: { id: string; name: string; currency: string }) {
    setPartyOptions((prev) => [...prev, { id: created.id, name: created.name, currency: created.currency }]);
    setPartyId(created.id);
    setDocumentId(null);
    setCurrency(created.currency);
    if (created.currency === 'USD') setRateToUsd('1');
  }

  function choosePartyId(next: string | null) {
    setPartyId(next);
    setDocumentId(null);
    const chosen = partyOptions.find((p) => p.id === next);
    if (chosen) {
      setCurrency(chosen.currency);
      if (chosen.currency === 'USD') setRateToUsd('1');
    }
  }

  function setLine(key: string, patch: Partial<LineState>) {
    setLines((prev) => prev.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  }

  const rateFor = (id: string) => tryDec(taxCodes.find((c) => c.id === id)?.ratePct ?? 0);

  const computed = lines.map((line) => {
    const net =
      line.mode === 'STOCK'
        ? toMoney(tryDec(line.quantityKg).times(tryDec(line.unitPrice)))
        : toMoney(tryDec(line.amount));
    const rate = taxEnabled ? rateFor(line.taxCodeId) : new Decimal(0);
    const tax = rate.isZero() ? new Decimal(0) : toMoney(net.times(rate).dividedBy(100));
    const source = line.batchId ? stock.find((s) => s.batchId === line.batchId) : null;
    const overReturn = Boolean(source && tryDec(line.quantityKg).greaterThan(tryDec(source.soldKg)));
    return { line, net, tax, total: toMoney(net.plus(tax)), source, overReturn };
  });

  const subtotal = toMoney(sum(computed.map((c) => c.net)));
  const taxTotal = toMoney(sum(computed.map((c) => c.tax)));
  const grandTotal = toMoney(subtotal.plus(taxTotal));

  const chosenDocument = documents.find((d) => d.id === documentId) ?? null;
  const hasOverReturn = computed.some((c) => c.overReturn);

  function submit() {
    setError(null);

    if (!partyId) {
      setError(type === 'CUSTOMER' ? 'Choose the customer this credit belongs to.' : 'Choose the supplier.');
      return;
    }
    if (!reason.trim()) {
      setError('State why the credit is being raised. It appears on the document and in the audit trail.');
      return;
    }
    if (hasOverReturn) {
      setError('One or more lines return more coffee than the batch has ever sold.');
      return;
    }

    const payload = {
      type,
      creditDate,
      customerId: type === 'CUSTOMER' ? partyId : '',
      vendorId: type === 'VENDOR' ? partyId : '',
      salesInvoiceId: type === 'CUSTOMER' ? (documentId ?? '') : '',
      purchaseContractId: type === 'VENDOR' ? (documentId ?? '') : '',
      currency,
      // Morocco and Pakistan: a note in their own money carries the purchase orders' rate, never typed.
      rateToUsd: autoRate ? rateLocalPerUsd : rateToUsd,
      rateLocalPerUsd,
      reason,
      reference,
      notes,
      lines: computed
        .filter((c) => c.net.greaterThan(0))
        .map((c) => ({
          description: c.line.description || reason,
          batchId: c.line.mode === 'STOCK' ? (c.line.batchId ?? '') : '',
          warehouseId: c.line.mode === 'STOCK' ? c.line.warehouseId : '',
          quantityKg: c.line.mode === 'STOCK' ? c.line.quantityKg : '',
          unitPrice: c.line.mode === 'STOCK' ? c.line.unitPrice : '',
          amount: c.line.mode === 'VALUE' ? c.line.amount : '',
          taxCodeId: taxEnabled ? c.line.taxCodeId : '',
        })),
    };

    if (payload.lines.length === 0) {
      setError('Add at least one line with a value.');
      return;
    }

    start(async () => {
      const result = initial
        ? await updateCreditNoteAction(initial.id, JSON.stringify(payload))
        : await saveCreditNoteAction(JSON.stringify(payload));
      if (!result?.ok) {
        setError(result?.error ?? 'The note could not be saved.');
        return;
      }

      /*
       * Saving writes a draft. Posting is a separate action on the document
       * itself, so a note can be reviewed before it moves the ledger or stock.
       */
      toast.success(initial ? (result.message ?? 'Corrected.') : 'Credit note saved as a draft.');
      opening();
      router.push(`${basePath}/${result.id}`);
    });
  }

  const partyLabel = type === 'CUSTOMER' ? 'Customer' : 'Supplier';
  const documentLabel = type === 'CUSTOMER' ? 'Against invoice' : 'Against contract';

  return (
    <div className="space-y-6">
      {error ? (
        <Callout tone="danger" title="This could not be saved">
          {error}
        </Callout>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>Who and why</CardTitle>
          <CardDescription>
            Linking the note to a document caps it at what that document still has left to credit.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <FieldGroup>
            <Field label={partyLabel} required>
              {type === 'CUSTOMER' ? (
                <MasterSelect
                  autoFocus
                  options={partyChoices}
                  value={partyId}
                  onChange={choosePartyId}
                  placeholder={`Choose a ${partyLabel.toLowerCase()}…`}
                  create={canCreateParty ? customerCreateSpec(currency, localCurrency) : undefined}
                  onCreated={acceptNewParty}
                />
              ) : (
                <MasterSelect
                  autoFocus
                  options={partyChoices}
                  value={partyId}
                  onChange={choosePartyId}
                  placeholder={`Choose a ${partyLabel.toLowerCase()}…`}
                  create={canCreateParty ? vendorCreateSpec(currency, localCurrency) : undefined}
                  onCreated={acceptNewParty}
                />
              )}
            </Field>
            <Field label="Credit date" required>
              <Input type="date" value={creditDate} onChange={(e) => setCreditDate(e.target.value)} />
            </Field>
          </FieldGroup>

          <FieldGroup>
            <Field
              label={documentLabel}
              hint={
                chosenDocument
                  ? `${chosenDocument.headroomLabel} still available to credit`
                  : 'Optional. Leave blank for a standalone credit.'
              }
            >
              <Combobox
                options={partyDocuments.map((d) => ({
                  value: d.id,
                  label: d.number,
                  hint: `${d.totalLabel} · ${d.headroomLabel} left`,
                }))}
                value={documentId}
                onChange={setDocumentId}
                placeholder="None"
              />
            </Field>
            <Field label="Your reference" hint="A supplier credit number, an email, a claim reference.">
              <Input value={reference} onChange={(e) => setReference(e.target.value)} maxLength={60} />
            </Field>
          </FieldGroup>

          <Field label="Reason" required hint="Short-shipment, quality claim, price adjustment, goods returned.">
            <Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={400} />
          </Field>

          <FieldGroup className="sm:grid-cols-3">
            <Field label="Currency" required>
              <Select
                value={currency}
                onChange={(e) => {
                  setCurrency(e.target.value);
                  if (e.target.value === 'USD') setRateToUsd('1');
                }}
              >
                {transactionCurrencies(localCurrency, currency).map((code) => (
                  <option key={code} value={code}>
                    {code}
                  </option>
                ))}
              </Select>
            </Field>
            {autoRate ? (
              <Field label="USD rate" hint="The purchase orders’ average rate.">
                <div className="tnum flex h-10 items-center rounded-lg border border-line bg-paper px-3 text-sm text-ink-muted">
                  {Number(rateLocalPerUsd).toFixed(4)} {localCurrency} per USD
                </div>
              </Field>
            ) : (
              <>
                <Field label="Rate to USD" required hint={`Units of ${currency} per 1 USD.`}>
                  <Input
                    value={rateToUsd}
                    onChange={(e) => setRateToUsd(e.target.value)}
                    inputMode="decimal"
                    disabled={currency === 'USD'}
                  />
                </Field>
                <Field label={`Rate to ${localCurrency}`} required hint={`Units of ${localCurrency} per 1 USD.`}>
                  <Input value={rateLocalPerUsd} onChange={(e) => setRateLocalPerUsd(e.target.value)} inputMode="decimal" />
                </Field>
              </>
            )}
          </FieldGroup>
        </CardContent>
      </Card>

      {type === 'CUSTOMER' && stock.length > 0 ? (
        <Card className="border-forest-200 bg-forest-50/40">
          <CardHeader>
            <CardTitle>Return a whole batch, lot or container</CardTitle>
            <CardDescription>
              Coffee usually comes back by the container, not the batch. Choose one and every batch in it is added at
              the quantity sold and the price it was sold at — then adjust any line that differs.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <FieldGroup className="sm:grid-cols-3">
              <Field label="Return by">
                <Select
                  value={returnScope}
                  onChange={(event) => {
                    setReturnScope(event.target.value as ReturnScope);
                    setReturnTarget(null);
                  }}
                >
                  <option value="CONTAINER">Whole container</option>
                  <option value="LOT">Whole lot</option>
                  <option value="BATCH">One batch</option>
                </Select>
              </Field>

              <Field label="Which one" className="sm:col-span-2">
                <Combobox
                  options={returnOptions}
                  value={returnTarget}
                  onChange={setReturnTarget}
                  placeholder={
                    returnScope === 'CONTAINER'
                      ? 'Choose a container…'
                      : returnScope === 'LOT'
                        ? 'Choose a lot…'
                        : 'Choose a batch…'
                  }
                  emptyText="Nothing sold under that reference yet"
                />
              </Field>
            </FieldGroup>

            <div className="flex flex-wrap items-center gap-2">
              <Button variant="outline" onClick={addWholeReturn} disabled={!returnTarget}>
                <PackageOpen />
                Add {matchingBatches.length || ''} line{matchingBatches.length === 1 ? '' : 's'}
              </Button>
              {returnTarget ? (
                <p className="text-xs text-ink-muted">
                  {formatQuantityKg(matchingKg)} across {matchingBatches.length} batch
                  {matchingBatches.length === 1 ? '' : 'es'}
                  {matchingUnpriced > 0
                    ? ` · ${matchingUnpriced} without a recorded sale price — enter those by hand`
                    : ''}
                </p>
              ) : null}
            </div>
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>Lines</CardTitle>
          <CardDescription>
            A value line moves money only. A stock line also puts coffee back in a warehouse and takes its cost back
            out of cost of sales.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {computed.map(({ line, net, tax, total, source, overReturn }, index) => (
            <div key={line.key} className="rounded-lg border border-grid bg-canvas p-3 sm:p-4">
              <div className="mb-3 flex items-center justify-between">
                <span className="text-xs font-semibold text-ink-muted">Line {index + 1}</span>
                {lines.length > 1 ? (
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={`Remove line ${index + 1}`}
                    onClick={() => setLines((prev) => prev.filter((l) => l.key !== line.key))}
                  >
                    <Trash2 className="text-red-500" />
                  </Button>
                ) : null}
              </div>

              <div className="space-y-3">
                <FieldGroup>
                  <Field label="Description" required>
                    <Input
                      value={line.description}
                      onChange={(e) => setLine(line.key, { description: e.target.value })}
                      placeholder="Quality allowance on lot 24-118"
                      maxLength={300}
                    />
                  </Field>
                  <Field label="What is being credited">
                    <Select
                      value={line.mode}
                      onChange={(e) =>
                        setLine(line.key, { mode: e.target.value as LineState['mode'], batchId: null })
                      }
                    >
                      <option value="VALUE">Value only — no coffee moves</option>
                      <option value="STOCK">Coffee comes back into a warehouse</option>
                    </Select>
                  </Field>
                </FieldGroup>

                {line.mode === 'STOCK' ? (
                  <FieldGroup className="sm:grid-cols-4">
                    <Field label="Batch" required className="sm:col-span-2">
                      <Combobox
                        options={stock.map((s) => ({
                          value: s.batchId,
                          label: `${s.batchNumber} · ${s.itemName}`,
                          hint: `${formatQuantityKg(s.soldKg)} sold${s.containerNumber ? ` · ${s.containerNumber}` : ''}${s.lotNumber ? ` · Lot ${s.lotNumber}` : ''}`,
                          keywords: `${s.itemName} ${s.lotNumber ?? ''} ${s.containerNumber ?? ''}`,
                        }))}
                        value={line.batchId}
                        onChange={(value) => {
                          const source = stock.find((s) => s.batchId === value);
                          setLine(line.key, {
                            batchId: value,
                            warehouseId: source?.lastWarehouseId ?? line.warehouseId,
                          });
                        }}
                        placeholder="Choose the batch being returned…"
                        aria-label={`Batch on line ${index + 1}`}
                      />
                    </Field>
                    <Field label="Back into" required>
                      <Select
                        value={line.warehouseId}
                        onChange={(e) => setLine(line.key, { warehouseId: e.target.value })}
                        aria-label={`Warehouse on line ${index + 1}`}
                      >
                        <option value="">Choose…</option>
                        {warehouses.map((w) => (
                          <option key={w.id} value={w.id}>
                            {w.name}
                          </option>
                        ))}
                      </Select>
                    </Field>
                    <Field label="Quantity (KG)" required error={overReturn ? 'More than was ever sold' : undefined}>
                      <QuantityInput
                        value={line.quantityKg}
                        onChange={(e) => setLine(line.key, { quantityKg: e.target.value })}
                        aria-label={`Quantity on line ${index + 1}`}
                      />
                    </Field>
                  </FieldGroup>
                ) : null}

                <FieldGroup className={taxEnabled ? 'sm:grid-cols-3' : 'sm:grid-cols-2'}>
                  {line.mode === 'STOCK' ? (
                    <Field label="Price per KG" required>
                      <MoneyInput
                        value={line.unitPrice}
                        onChange={(e) => setLine(line.key, { unitPrice: e.target.value })}
                        aria-label={`Price on line ${index + 1}`}
                      />
                    </Field>
                  ) : (
                    <Field label={`Amount (${currency})`} required>
                      <MoneyInput
                        value={line.amount}
                        onChange={(e) => setLine(line.key, { amount: e.target.value })}
                        aria-label={`Amount on line ${index + 1}`}
                      />
                    </Field>
                  )}

                  {taxEnabled ? (
                    <Field label={taxLabel}>
                      <Select
                        value={line.taxCodeId}
                        onChange={(e) => setLine(line.key, { taxCodeId: e.target.value })}
                        aria-label={`${taxLabel} code on line ${index + 1}`}
                      >
                        {taxCodes.map((code) => (
                          <option key={code.id} value={code.id}>
                            {code.code} — {code.name}
                          </option>
                        ))}
                      </Select>
                    </Field>
                  ) : null}

                  <Field label="Line total">
                    <output className="flex h-9 items-center rounded-md border border-line bg-surface px-3 text-sm font-medium tabular-nums">
                      {formatMoney(total, currency)}
                    </output>
                  </Field>
                </FieldGroup>

                {taxEnabled && tax.greaterThan(0) ? (
                  <p className="text-xs text-ink-subtle">
                    {formatMoney(net, currency)} net + {formatMoney(tax, currency)} {taxLabel}
                  </p>
                ) : null}
                {source ? (
                  <p className="text-xs text-ink-subtle">
                    Coffee returns at its landed cost of USD {dec(source.landedUnitCostUsd).toFixed(4)}/KG, which comes
                    back out of cost of sales.
                  </p>
                ) : null}
              </div>
            </div>
          ))}

          <Button variant="outline" onClick={() => setLines((prev) => [...prev, newLine(defaultTaxCode)])}>
            <Plus />
            Add line
          </Button>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Summary</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <dl className="space-y-1.5 text-sm">
            <div className="flex justify-between">
              <dt className="text-ink-muted">Net</dt>
              <dd className="tabular-nums">{formatMoney(subtotal, currency)}</dd>
            </div>
            {taxEnabled ? (
              <div className="flex justify-between">
                <dt className="text-ink-muted">{taxLabel}</dt>
                <dd className="tabular-nums">{formatMoney(taxTotal, currency)}</dd>
              </div>
            ) : null}
            <div className="flex justify-between border-t border-line pt-1.5 text-base font-semibold">
              <dt>Total credit</dt>
              <dd className="tabular-nums">{formatMoney(grandTotal, currency)}</dd>
            </div>
          </dl>

          {chosenDocument ? (
            <p className="flex items-start gap-1.5 text-xs text-ink-subtle">
              <Info className="mt-0.5 size-3.5 shrink-0" />
              {chosenDocument.number} has {chosenDocument.headroomLabel} left to credit. A note above that will be
              refused.
            </p>
          ) : null}

          <div className="flex flex-wrap gap-2 pt-1">
            <Button onClick={submit} loading={busy} data-testid="credit-note-save">
              {initial?.status === 'POSTED' ? 'Save correction' : 'Save as draft'}
            </Button>
            <Button variant="ghost" onClick={() => router.push(basePath)}>
              Cancel
            </Button>
          </div>
          <p className="text-xs text-ink-subtle">
            {initial?.status === 'POSTED'
              ? 'The posted note is taken back and posted again as corrected, under the same number.'
              : 'Saving does not post anything. You review the draft and post it as a separate step.'}
          </p>

          <Field label="Memo" className="pt-2">
            <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} maxLength={1000} />
          </Field>
        </CardContent>
      </Card>
    </div>
  );
}
