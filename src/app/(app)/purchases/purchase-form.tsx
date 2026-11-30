'use client';

import * as React from 'react';
import { MasterSelect } from '@/components/shared/master-select';
import { vendorCreateSpec, coffeeItemCreateSpec } from '@/components/shared/master-specs';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Plus, Trash2, AlertCircle, Copy } from 'lucide-react';
import { focusFirstError, describeErrorCount } from '@/lib/focus-first-error';
import { Button } from '@/components/ui/button';
import { Input, Textarea, Select, MoneyInput, QuantityInput } from '@/components/ui/input';
import { Field, FormSection } from '@/components/ui/field';
import { Card, CardContent } from '@/components/ui/card';
import { type ComboOption } from '@/components/ui/combobox';
import { Callout } from '@/components/ui/feedback';
import { ConfirmDialog } from '@/components/ui/confirm';
import { INCOTERM_LABELS } from '@/lib/constants';
import { savePurchaseContractAction, postPurchaseContractAction } from '@/server/actions/trading-actions';
import { computePurchaseTotalsClient, splitLineIntoContainers, type LineDraft } from '@/app/(app)/purchases/purchase-math';
import { useSaveAndOpen } from '@/lib/use-save-and-open';
import { todayInputValue, formatMoney } from '@/lib/format';
import { CURRENCY_NAMES, transactionCurrencies } from '@/lib/company-currencies';

/**
 * Purchase contract entry.
 *
 * One contract can carry several containers, each with its own lot and batch —
 * which is how the specification's worked example reads, and how coffee
 * actually arrives. Totals, freight allocation and the resulting landed cost
 * per kilogram are previewed live using the same arithmetic the server runs, so
 * what the buyer sees before approving is what gets posted.
 */

/** A coffee option carries the bag weight so the form can convert bag entry. */
export type ItemOption = ComboOption & { bagWeightKg: string; defaultUnit: string };

/** Line drafts supplied by the server have no client-only key yet. */
export type LineDefaults = Omit<LineDraft, 'key' | 'notes'> & { notes?: string };

export type PurchaseFormDefaults = {
  id?: string;
  contractReference?: string;
  supplierContractNo?: string;
  contractDate?: string;
  vendorId?: string;
  origin?: string;
  currency?: string;
  rateToUsd?: string;
  rateLocalPerUsd?: string;
  freightAmount?: string;
  otherCharges?: string;
  incoterm?: string;
  portOfLoading?: string;
  destination?: string;
  containers?: string;
  dueDate?: string;
  notes?: string;
  lines?: LineDefaults[];
};

const emptyLine = (bagWeightKg = '60', containerSlot = 1, containerNumber = ''): LineDraft => ({
  key: crypto.randomUUID(),
  itemId: '',
  lotNumber: '',
  batchNumber: '',
  containerNumber,
  containerSlot,
  quantity: '',
  unit: 'KG',
  unitPrice: '',
  bags: '',
  bagWeightKg,
  notes: '',
});

export function PurchaseForm({
  vendors,
  items,
  localCurrency,
  defaultLocalRate,
  defaults,
  canApprove = true,
  canCreateItem = false,
  ports = [],
  approved = false,
  rateLock = null,
}: {
  vendors: ComboOption[];
  items: ItemOption[];
  localCurrency: string;
  defaultLocalRate: string;
  defaults?: PurchaseFormDefaults;
  /** Hidden for users who may raise a contract but not approve it. */
  canApprove?: boolean;
  canCreateItem?: boolean;
  /** Names from the Ports master, offered as the user types. */
  ports?: string[];
  /** Correcting an approved order: every field, and the books follow. */
  approved?: boolean;
  /** Part or all of the order paid: what is locked, and whether anything is left to correct. */
  rateLock?: { fullyPaid: boolean; text: string } | null;
}) {
  const router = useRouter();
  const { busy, start, opening } = useSaveAndOpen();
  const [error, setError] = React.useState<string | null>(null);
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const [confirmApprove, setConfirmApprove] = React.useState(false);
  const [reason, setReason] = React.useState('');

  // A coffee added from inside the contract joins the list straight away, so
  // the line that needed it can be finished without a detour through Items.
  const [itemOptions, setItemOptions] = React.useState(items);

  const [header, setHeader] = React.useState({
    contractReference: defaults?.contractReference ?? '',
    supplierContractNo: defaults?.supplierContractNo ?? '',
    contractDate: defaults?.contractDate ?? todayInputValue(),
    vendorId: defaults?.vendorId ?? '',
    origin: defaults?.origin ?? '',
    currency: defaults?.currency ?? 'USD',
    rateToUsd: defaults?.rateToUsd ?? '1',
    rateLocalPerUsd: defaults?.rateLocalPerUsd ?? defaultLocalRate,
    freightAmount: defaults?.freightAmount ?? '0',
    otherCharges: defaults?.otherCharges ?? '0',
    incoterm: defaults?.incoterm ?? 'FOB',
    portOfLoading: defaults?.portOfLoading ?? '',
    destination: defaults?.destination ?? '',
    containers: defaults?.containers ?? '',
    dueDate: defaults?.dueDate ?? '',
    notes: defaults?.notes ?? '',
  });

  const [lines, setLines] = React.useState<LineDraft[]>(() =>
    defaults?.lines?.length
      ? defaults.lines.map((line, index) => ({ ...line, containerSlot: line.containerSlot ?? index + 1, notes: line.notes ?? '', key: crypto.randomUUID() }))
      : [emptyLine()],
  );

  function setField<K extends keyof typeof header>(key: K, value: string) {
    setHeader((prev) => {
      // USD needs no conversion; locking the rate avoids a meaningless field.
      if (key === 'currency' && value === 'USD') return { ...prev, currency: value, rateToUsd: '1' };
      return { ...prev, [key]: value };
    });
  }

  function updateLine(key: string, patch: Partial<LineDraft>) {
    setLines((prev) => prev.map((line) => (line.key === key ? { ...line, ...patch } : line)));
  }

  function chooseItem(key: string, itemId: string | null) {
    const item = itemOptions.find((i) => i.value === itemId);
    updateLine(key, {
      itemId: itemId ?? '',
      bagWeightKg: item?.bagWeightKg ?? '60',
      unit: (item?.defaultUnit as LineDraft['unit']) ?? 'KG',
    });
  }

  const totals = React.useMemo(
    () =>
      computePurchaseTotalsClient({
        lines,
        freightAmount: header.freightAmount,
        otherCharges: header.otherCharges,
        rateToUsd: header.rateToUsd,
        currency: header.currency,
      }),
    [lines, header.freightAmount, header.otherCharges, header.rateToUsd, header.currency],
  );

  /*
   * The order's physical containers, in the order they were added. A
   * container is a box; its lines are the coffees in it. Adding a coffee to a
   * container never adds a container.
   */
  const slots = [...new Set(lines.map((l) => l.containerSlot))];
  const nextSlot = () => Math.max(0, ...lines.map((l) => l.containerSlot)) + 1;
  const linesIn = (slot: number) => lines.filter((l) => l.containerSlot === slot);
  const numberOf = (slot: number) => linesIn(slot).find((l) => l.containerNumber.trim())?.containerNumber ?? '';

  function addItemTo(slot: number) {
    setLines((prev) => {
      const mates = prev.filter((l) => l.containerSlot === slot);
      const line = emptyLine(mates.at(-1)?.bagWeightKg ?? '60', slot, mates.find((l) => l.containerNumber)?.containerNumber ?? '');
      // Straight after the container's last coffee, so the box reads as one.
      const at = prev.findLastIndex((l) => l.containerSlot === slot);
      const next = [...prev];
      next.splice(at + 1, 0, line);
      return next;
    });
  }
  function addContainer() {
    setLines((prev) => [...prev, emptyLine(prev.at(-1)?.bagWeightKg ?? '60', nextSlot())]);
  }
  function setContainerNumber(slot: number, value: string) {
    setLines((prev) => prev.map((l) => (l.containerSlot === slot ? { ...l, containerNumber: value } : l)));
  }

  function buildPayload() {
    // Containers numbered 1, 2, 3… in the order shown.
    const renumber = new Map(slots.map((slot, index) => [slot, index + 1]));
    return JSON.stringify({
      ...header,
      containers: slots.length,
      dueDate: header.dueDate || undefined,
      freightAmount: header.freightAmount || '0',
      otherCharges: header.otherCharges || '0',
      ...(approved ? { correctionReason: reason } : {}),
      lines: lines.map((line) => ({
        ...(line.id ? { id: line.id } : {}),
        itemId: line.itemId,
        lotNumber: line.lotNumber,
        batchNumber: line.batchNumber,
        containerNumber: numberOf(line.containerSlot),
        containerSlot: renumber.get(line.containerSlot),
        quantity: line.quantity,
        unit: line.unit,
        unitPrice: line.unitPrice,
        ...(line.bags ? { bags: Number(line.bags) } : {}),
        bagWeightKg: line.bagWeightKg,
        notes: line.notes,
      })),
    });
  }

  function save(thenApprove: boolean) {
    setError(null);
    setErrors({});

    start(async () => {
      const result = await savePurchaseContractAction(defaults?.id ?? null, buildPayload());

      if (!result?.ok) {
        const fieldErrors = result && !result.ok ? (result.errors ?? {}) : {};
        setError(result?.error ?? 'The contract could not be saved.');
        setErrors(fieldErrors);
        // Take them to the first problem rather than leaving them to scroll a
        // five-section form looking for the red one.
        focusFirstError();
        return;
      }

      // No `router.refresh()` after the push.
      //
      // The refresh re-fetches the route the user is leaving, and that request
      // cancels the navigation already in flight — the RSC fetch for the
      // destination comes back ERR_ABORTED and the browser simply stays on the
      // form. The contract had saved; the screen just never moved, which to
      // the person pressing the button is indistinguishable from it not
      // saving at all. It is what the client reported as "the PO was not
      // saving". A push to a different route already fetches that route fresh.
      if (!thenApprove) {
        toast.success(result.message);
        opening();
        router.push(`/purchases/${result.id}`);
        return;
      }

      const posted = await postPurchaseContractAction(result.id);
      if (!posted.ok) {
        toast.error(posted.error);
        opening();
        router.push(`/purchases/${result.id}`);
        return;
      }

      toast.success('Contract approved. The job, lots and batches have been created.');
      opening();
      router.push(`/purchases/${result.id}`);
    });
  }

  const lineError = (index: number, field: string) => errors[`lines.${index}.${field}`];
  const countMessage = describeErrorCount(errors);

  return (
    <div className="space-y-6">
      {error ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-800"
        >
          <AlertCircle className="mt-0.5 size-4 shrink-0" />
          <span>
            {error}
            {countMessage ? <span className="mt-0.5 block font-medium">{countMessage}</span> : null}
          </span>
        </div>
      ) : null}

      <Card>
        <CardContent className="space-y-6 pt-5">
          {/*
            Only what §1 asks for: contract reference, date, supplier, and the
            number of containers if it is known. Everything else — the
            supplier's own reference, origin, when payment is due, the currency
            and its rates, freight, incoterm and ports — is real and still here,
            but it is behind a heading you open rather than four rows you have
            to look past on every purchase.
          */}
          <FormSection title="Purchase order" description="Who we are buying from, and what was agreed.">
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              <Field
                label="Contract reference"
                htmlFor="contractReference"
                error={errors.contractReference}
                hint="The supplier's own reference, if you have it. Left blank, the FID number is used."
              >
                <Input
                  autoFocus
                  id="contractReference"
                  value={header.contractReference}
                  onChange={(e) => setField('contractReference', e.target.value)}
                  placeholder="FID-CTR-1001"
                />
              </Field>


              <Field label="Contract date" htmlFor="contractDate" error={errors.contractDate}>
                <Input
                  id="contractDate"
                  type="date"
                  value={header.contractDate}
                  onChange={(e) => setField('contractDate', e.target.value)}
                />
              </Field>

              <Field label="Supplier" htmlFor="vendorId" required error={errors.vendorId}>
                <MasterSelect
                  id="vendorId"
                  options={vendors}
                  value={header.vendorId || null}
                  onChange={(v) => setField('vendorId', v ?? '')}
                  placeholder="Choose a supplier…"
                  invalid={Boolean(errors.vendorId)}
                  create={vendorCreateSpec(header.currency, localCurrency)}
                />
              </Field>

              {/*
                §1: "Number of Containers, if known". Optional, because at
                contract stage it often is not — and when it is given it stands
                until the loading form records the actual container numbers.
              */}
              <Field
                label="Number of containers"
                htmlFor="containers"
                hint="The physical containers below — not the number of coffees."
              >
                <Input id="containers" className="tnum text-right" value={String(slots.length)} readOnly data-testid="po-container-count" />
              </Field>
            </div>
          </FormSection>

          <FormSection
            title="Supplier reference, origin and payment due"
            description="None of these is needed to save the order. Fill in what you know."
            collapsible
          >
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              <Field label="Supplier contract no." htmlFor="supplierContractNo" hint="The seller's own contract number.">
                <Input
                  id="supplierContractNo"
                  value={header.supplierContractNo}
                  onChange={(e) => setField('supplierContractNo', e.target.value)}
                />
              </Field>
              <Field label="Origin" htmlFor="origin" hint="Where the coffee is shipped from.">
                <Input
                  id="origin"
                  value={header.origin}
                  onChange={(e) => setField('origin', e.target.value)}
                  placeholder="Santos, Brazil"
                />
              </Field>
              {/*
                A date, not a term. Nobody keeps standing payment terms on a
                supplier any more, so this is the only place the ageing can
                learn when the money is actually expected. Left blank, the
                contract is due on its own date.
              */}
              <Field
                label="Payment due"
                htmlFor="dueDate"
                hint="When the supplier expects payment. Blank means on the contract date."
                error={errors.dueDate}
              >
                <Input
                  id="dueDate"
                  type="date"
                  value={header.dueDate}
                  onChange={(e) => setField('dueDate', e.target.value)}
                />
              </Field>
            </div>
          </FormSection>

          <FormSection
            title="Currency and rates"
            description="Morocco buys in USD; these are already set. The rate is stored on the contract and never restated later."
            collapsible
          >
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              <Field label="Contract currency" htmlFor="currency">
                <Select id="currency" value={header.currency} onChange={(e) => setField('currency', e.target.value)}>
                  {transactionCurrencies(localCurrency, header.currency).map((code) => (
                    <option key={code} value={code}>
                      {code} — {CURRENCY_NAMES[code] ?? code}
                    </option>
                  ))}
                </Select>
              </Field>

              <Field
                label="Exchange rate"
                htmlFor="rateToUsd"
                required
                error={errors.rateToUsd}
                hint={header.currency === 'USD' ? 'Fixed at 1 for USD.' : `${header.currency} per 1 USD.`}
              >
                <Input
                  id="rateToUsd"
                  inputMode="decimal"
                  className="tnum text-right"
                  value={header.rateToUsd}
                  disabled={header.currency === 'USD'}
                  onChange={(e) => setField('rateToUsd', e.target.value)}
                />
              </Field>

              <Field
                label={
                  rateLock && !rateLock.fullyPaid
                    ? `Rate for the unpaid part (${localCurrency} per USD)`
                    : `Local rate (${localCurrency} per USD)`
                }
                htmlFor="rateLocalPerUsd"
                required
                error={errors.rateLocalPerUsd}
                hint={rateLock ? rateLock.text : "Used for this company's own reporting."}
              >
                <Input
                  id="rateLocalPerUsd"
                  inputMode="decimal"
                  className="tnum text-right"
                  value={header.rateLocalPerUsd}
                  disabled={rateLock?.fullyPaid}
                  data-testid="po-local-rate"
                  onChange={(e) => setField('rateLocalPerUsd', e.target.value)}
                />
              </Field>
            </div>
          </FormSection>

          <FormSection
            title="Shipping terms"
            description="Incoterm, ports and destination. Add them now if you know them, or leave them for the shipment."
            collapsible
          >
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              <Field label="Incoterm" htmlFor="incoterm">
                <Select id="incoterm" value={header.incoterm} onChange={(e) => setField('incoterm', e.target.value)}>
                  {Object.entries(INCOTERM_LABELS).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </Select>
              </Field>
              {/*
                Free text with the Ports master offered as you type. The ports
                list is kept in Masters so the same place is always spelled
                the same way on the loading sheet; a plain text field with
                suggestions gives it that purpose without turning a note on a
                contract into a foreign key that old contracts would fail.
              */}
              <Field label="Port of loading" htmlFor="portOfLoading">
                <Input
                  id="portOfLoading"
                  list="ports-list"
                  value={header.portOfLoading}
                  onChange={(e) => setField('portOfLoading', e.target.value)}
                  placeholder="Santos"
                />
              </Field>
              <Field label="Destination" htmlFor="destination">
                <Input
                  id="destination"
                  list="ports-list"
                  value={header.destination}
                  onChange={(e) => setField('destination', e.target.value)}
                  placeholder="Jebel Ali"
                />
              </Field>
              <datalist id="ports-list">
                {ports.map((port) => (
                  <option key={port} value={port} />
                ))}
              </datalist>
            </div>
          </FormSection>
        </CardContent>
      </Card>

      {/* --- Containers and the coffees in them ----------------------------- */}
      <Card>
        <CardContent className="space-y-4 pt-5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-ink">Containers</h3>
              <p className="mt-0.5 text-xs text-ink-muted">
                Each container is one physical box. Add every coffee loaded in it with <strong>+ Add Item to This Container</strong>;
                use <strong>+ Add Another Container</strong> only for another box.
              </p>
            </div>
            <Button variant="outline" size="sm" onClick={addContainer} data-testid="po-add-container">
              <Plus />
              Add Another Container
            </Button>
          </div>

          {errors.lines ? <p className="text-xs font-medium text-red-600">{errors.lines}</p> : null}

          <div className="space-y-4">
            {slots.map((slot, slotIndex) => {
              const mates = linesIn(slot);
              const anyLocked = mates.some((l) => l.locked);
              const boxKg = mates.reduce((t, l) => t + (totals.lines[lines.indexOf(l)]?.quantityKg ?? 0), 0);
              return (
                <div key={slot} className="rounded-xl border border-grid bg-forest-50/30 p-4" data-testid="po-container">
                  <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
                    <div className="flex flex-wrap items-end gap-3">
                      <span className="pb-2 text-xs font-semibold uppercase tracking-wider text-ink-subtle">
                        <span>Container {slotIndex + 1}</span>
                        <span className="ml-1 font-normal normal-case tracking-normal" data-testid="po-container-summary">
                          · {mates.length} {mates.length === 1 ? 'item' : 'items'}
                          {boxKg > 0 ? ` · ${boxKg.toLocaleString()} KG` : ''}
                        </span>
                      </span>
                      <Field label="Container number" htmlFor={`container-${slot}`}>
                        <Input
                          id={`container-${slot}`}
                          value={numberOf(slot)}
                          disabled={anyLocked}
                          onChange={(e) => setContainerNumber(slot, e.target.value)}
                          placeholder="MSCU1000001"
                          className="w-44"
                        />
                      </Field>
                    </div>
                    <div className="flex items-center gap-1">
                      {mates.length === 1 && !anyLocked ? (
                        <SplitControl
                          onSplit={(count) =>
                            setLines((prev) => {
                              const first = nextSlot();
                              return prev.flatMap((l) => (l.key === mates[0].key ? splitLineIntoContainers(l, count, first) : [l]));
                            })
                          }
                        />
                      ) : null}
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label="Duplicate container"
                        onClick={() =>
                          setLines((prev) => {
                            const fresh = nextSlot();
                            const copies = mates.map((l) => ({ ...l, key: crypto.randomUUID(), id: undefined, locked: false, batchNumber: '', lotNumber: '', containerNumber: '', containerSlot: fresh }));
                            return [...prev, ...copies];
                          })
                        }
                      >
                        <Copy />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label="Remove container"
                        disabled={slots.length === 1 || anyLocked}
                        onClick={() => setLines((prev) => prev.filter((l) => l.containerSlot !== slot))}
                      >
                        <Trash2 />
                      </Button>
                    </div>
                  </div>

                  <div className="space-y-3">
                    {mates.map((line, itemIndex) => {
                      const math = totals.lines[lines.indexOf(line)];
                      return (
                        <div key={line.key} className="rounded-lg border border-line bg-surface p-3" data-testid="po-item">
                          <div className="mb-2 flex items-center justify-between">
                            <span className="text-[11px] font-semibold uppercase tracking-wider text-ink-subtle">
                              Item {itemIndex + 1}
                              {line.locked ? (
                                <span className="ml-2 rounded-full bg-forest-50 px-2 py-0.5 normal-case tracking-normal text-forest-700">Received</span>
                              ) : null}
                            </span>
                            <div className="flex items-center gap-1">
                              {/* A coffee entered in the wrong box is moved, not retyped. */}
                              {slots.length > 1 && !line.locked ? (
                                <Select
                                  aria-label="Move to container"
                                  className="h-8 w-40 text-xs"
                                  value={String(slot)}
                                  onChange={(e) => updateLine(line.key, { containerSlot: Number(e.target.value), containerNumber: numberOf(Number(e.target.value)) })}
                                >
                                  {slots.map((other, otherIndex) => (
                                    <option key={other} value={other}>
                                      In container {otherIndex + 1}
                                    </option>
                                  ))}
                                </Select>
                              ) : null}
                              <Button
                                variant="ghost"
                                size="icon"
                                aria-label="Remove item"
                                disabled={mates.length === 1 || line.locked}
                                onClick={() => setLines((prev) => prev.filter((l) => l.key !== line.key))}
                              >
                                <Trash2 />
                              </Button>
                            </div>
                          </div>
                      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
                        <Field label="Coffee" required error={lineError(lines.indexOf(line), 'itemId')} className="lg:col-span-2">
                          <MasterSelect
                            options={itemOptions}
                            value={line.itemId || null}
                            disabled={line.locked}
                            onChange={(v) => chooseItem(line.key, v)}
                            placeholder="Choose a coffee…"
                            invalid={Boolean(lineError(lines.indexOf(line), 'itemId'))}
                            create={canCreateItem ? coffeeItemCreateSpec() : undefined}
                            onCreated={(created, option) => {
                              // A new coffee carries the record's own defaults.
                              setItemOptions((prev) => [
                                ...prev,
                                { ...option, bagWeightKg: '60', defaultUnit: 'KG' },
                              ]);
                              chooseItem(line.key, created.id);
                            }}
                          />
                        </Field>

                        {/*
                          Whichever the supplier quoted. Demanding both meant
                          inventing one, and an invented reference looks
                          authoritative while matching nothing on their paperwork.
                        */}



                        <Field label="Quantity" required error={lineError(lines.indexOf(line), 'quantity')}>
                          <QuantityInput
                            unit={line.unit}
                            value={line.quantity}
                            disabled={line.locked}
                            onChange={(e) => updateLine(line.key, { quantity: e.target.value })}
                            placeholder="19200"
                          />
                        </Field>


                        <Field
                          label={
                            header.currency === 'USD'
                              ? `USD Rate / ${line.unit === 'BAG' ? 'bag' : line.unit}`
                              : `Price per ${line.unit === 'BAG' ? 'bag' : line.unit}`
                          }
                          required
                          error={lineError(lines.indexOf(line), 'unitPrice')}
                        >
                          <MoneyInput
                            currency={header.currency}
                            value={line.unitPrice}
                            onChange={(e) => updateLine(line.key, { unitPrice: e.target.value })}
                            placeholder="4.50"
                            aria-label={header.currency === 'USD' ? 'USD Rate per unit' : 'Price per unit'}
                          />
                        </Field>
                        <Field label={header.currency === 'USD' ? 'Total USD' : `Total ${header.currency}`}>
                          <div className="tnum flex h-10 items-center justify-end rounded-lg border border-line bg-surface px-3 text-sm font-semibold">
                            {totals.lines[lines.indexOf(line)]
                              ? formatMoney(totals.lines[lines.indexOf(line)].lineSubtotal, header.currency)
                              : '—'}
                          </div>
                        </Field>


                      </div>

                      {/*
                        Lot, batch, container, unit, bags and bag weight are not
                        §1 fields. Lot and batch in particular are asked for at the
                        goods receipt, which is when the supplier has identified
                        the coffee — putting them on the purchase order invited
                        somebody to invent one. They stay available for a contract
                        that genuinely names them.
                      */}
                      {line.locked ? (
                        <p className="mt-2 text-[11px] text-ink-subtle">
                          Received — its coffee, kilograms and numbers are what the warehouse counted, and are corrected on the
                          goods receipt. The price can still be corrected here; stock and cost of sales follow it.
                        </p>
                      ) : null}
                      <details className="mt-3 rounded-lg border border-line bg-surface-sunken/40 px-3 py-2">
                        <summary className="cursor-pointer text-xs font-medium text-ink-muted">
                          Lot, batch and packing
                        </summary>
                        <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                        <Field
                          label="Lot number"
                          error={lineError(lines.indexOf(line), 'lotNumber')}
                          hint="Only if the supplier has already named it. You are asked again when the coffee arrives."
                        >
                          <Input
                            value={line.lotNumber}
                            disabled={line.locked}
                            onChange={(e) => updateLine(line.key, { lotNumber: e.target.value })}
                            placeholder="Usually blank"
                            aria-invalid={Boolean(lineError(lines.indexOf(line), 'lotNumber'))}
                          />
                        </Field>
                        <Field label="Batch number" error={lineError(lines.indexOf(line), 'batchNumber')}>
                          <Input
                            value={line.batchNumber}
                            disabled={line.locked}
                            onChange={(e) => updateLine(line.key, { batchNumber: e.target.value })}
                            placeholder="Usually blank"
                          />
                        </Field>
                        <Field label="Unit">
                          <Select
                            value={line.unit}
                            disabled={line.locked}
                            onChange={(e) => updateLine(line.key, { unit: e.target.value as LineDraft['unit'] })}
                          >
                            <option value="KG">KG</option>
                            <option value="MT">MT</option>
                            <option value="BAG">Bags</option>
                          </Select>
                        </Field>
                        <Field label="Bags" hint="Left blank, derived from bag weight.">
                          <QuantityInput
                            value={line.bags}
                            onChange={(e) => updateLine(line.key, { bags: e.target.value })}
                            placeholder={math ? String(math.bags) : '320'}
                          />
                        </Field>
                        <Field label="Bag weight (KG)">
                          <QuantityInput
                            unit="KG"
                            value={line.bagWeightKg}
                            onChange={(e) => updateLine(line.key, { bagWeightKg: e.target.value })}
                          />
                        </Field>
                        </div>
                      </details>

                      {math && math.quantityKg > 0 ? (
                        <dl className="mt-3 grid grid-cols-2 gap-3 border-t border-line pt-3 sm:grid-cols-4">
                          <div>
                            <dt className="text-[11px] text-ink-subtle">Quantity</dt>
                            <dd className="tnum text-sm font-medium">{math.quantityKg.toLocaleString()} KG</dd>
                          </div>
                          <div>
                            <dt className="text-[11px] text-ink-subtle">Goods value</dt>
                            <dd className="tnum text-sm font-medium">
                              {header.currency} {math.lineSubtotal.toLocaleString()}
                            </dd>
                          </div>
                          <div>
                            <dt className="text-[11px] text-ink-subtle">Freight + charges</dt>
                            <dd className="tnum text-sm font-medium">
                              {header.currency} {math.allocated.toLocaleString()}
                            </dd>
                          </div>
                          <div>
                            <dt className="text-[11px] text-ink-subtle">Landed cost / KG</dt>
                            <dd className="tnum text-sm font-semibold text-gold-700">
                              {header.currency} {math.unitCostKg}
                            </dd>
                          </div>
                        </dl>
                      ) : null}
                        </div>
                      );
                    })}
                  </div>

                  <Button
                    variant="outline"
                    size="sm"
                    className="mt-3"
                    onClick={() => addItemTo(slot)}
                    data-testid="po-add-item"
                  >
                    <Plus />
                    Add Item to This Container
                  </Button>
                </div>
              );
            })}
          </div>
        </CardContent>
      </Card>

      {/* --- Charges and totals ------------------------------------------- */}
      <Card>
        <CardContent className="space-y-4 pt-5">
          <FormSection
            title="Freight and direct charges"
            description="Spread across the lines by value and folded into the cost per kilogram, so they reach profit through cost of goods sold exactly once."
            collapsible
          >
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <Field label="Freight" htmlFor="freightAmount" error={errors.freightAmount}>
                <MoneyInput
                  id="freightAmount"
                  currency={header.currency}
                  value={header.freightAmount}
                  onChange={(e) => setField('freightAmount', e.target.value)}
                />
              </Field>
              <Field label="Other direct charges" htmlFor="otherCharges" error={errors.otherCharges}>
                <MoneyInput
                  id="otherCharges"
                  currency={header.currency}
                  value={header.otherCharges}
                  onChange={(e) => setField('otherCharges', e.target.value)}
                />
              </Field>
            </div>
          </FormSection>

          <div className="rounded-xl border border-line bg-forest-50/40 p-4">
            <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-6">
              {[
                ['Total quantity', `${totals.totalQuantityKg.toLocaleString()} KG`],
                ['Total bags', totals.totalBags.toLocaleString()],
                ['Containers', String(totals.totalContainers)],
                ['Goods value', `${header.currency} ${totals.subtotal.toLocaleString()}`],
                ['Contract value', `${header.currency} ${totals.totalValue.toLocaleString()}`],
                header.currency === 'USD'
                  ? ['Total USD', `USD ${totals.totalValueUsd.toLocaleString()}`]
                  : ['In USD', `USD ${totals.totalValueUsd.toLocaleString()}`],
              ].map(([label, value]) => (
                <div key={label}>
                  <dt className="text-[11px] text-ink-subtle">{label}</dt>
                  <dd className="tnum mt-0.5 text-sm font-semibold text-ink">{value}</dd>
                </div>
              ))}
            </dl>
          </div>

          <Field label="Memo" htmlFor="notes">
            <Textarea id="notes" value={header.notes} onChange={(e) => setField('notes', e.target.value)} />
          </Field>
          {approved ? (
            <Field
              label="Reason for the correction"
              htmlFor="correctionReason"
              hint="Optional. Kept with the change in the audit log."
            >
              <Input
                id="correctionReason"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="e.g. Supplier's final invoice price"
              />
            </Field>
          ) : null}
        </CardContent>
      </Card>

      {approved ? (
        <Callout tone="info" title="What saving the correction does">
          The order is updated where it stands. The supplier&rsquo;s balance moves to the corrected amount, and a changed
          price follows the coffee: what is still at sea stays in transit, what is on the shelf is revalued, and what has
          already been sold is charged to cost of sales and to the invoices that sold it. Profit and stock value update
          everywhere.
        </Callout>
      ) : (
        <Callout tone="info" title="What saving does">
          The contract appears on the Loading Sheet immediately, the supplier payable is raised and the batches are
          created — but no coffee is in a warehouse yet. Record a purchase receipt when the containers actually arrive.
        </Callout>
      )}

      {/*
        One button, as the specification asks: "click SAVE PO … should
        automatically appear in the Loading Sheet."
        
        Saving and approving were two steps, and a contract left in draft never
        reached the loading sheet — so the sheet the client lives in stayed
        empty while the purchase order sat there looking saved. Saving now does
        both. "Save as draft" remains for a contract that is genuinely not
        agreed yet, but it is the quiet option rather than the obvious one.
      */}
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button variant="outline" onClick={() => router.back()} disabled={busy}>
          Cancel
        </Button>
        {approved ? null : (
          <Button variant="ghost" onClick={() => save(false)} disabled={busy}>
            Save as draft
          </Button>
        )}
        {approved ? (
          <Button variant="accent" onClick={() => setConfirmApprove(true)} loading={busy}>
            {busy ? 'Saving…' : 'Save correction'}
          </Button>
        ) : canApprove ? (
          <Button variant="accent" onClick={() => setConfirmApprove(true)} loading={busy}>
            {busy ? 'Saving…' : 'Save purchase order'}
          </Button>
        ) : (
          <Button variant="accent" onClick={() => save(false)} loading={busy}>
            {busy ? 'Saving…' : 'Save purchase order'}
          </Button>
        )}
      </div>

      <ConfirmDialog
        open={confirmApprove}
        onOpenChange={setConfirmApprove}
        title={approved ? 'Save the correction?' : 'Save this purchase order?'}
        description={
          approved
            ? 'The order, the supplier balance, the stock value and the profit on anything already sold are all updated to match. The change is recorded in the audit log.'
            : 'It appears on the Loading Sheet straight away, the supplier payable is raised and the batches are created. It can be corrected afterwards from Edit.'
        }
        confirmLabel={approved ? 'Save correction' : 'Save purchase order'}
        variant="accent"
        onConfirm={() => save(!approved)}
      />
    </div>
  );
}

/**
 * "Split into 3" — turns one row into three containers of a third each.
 *
 * A small number box and a button rather than a dialog: the person typing
 * the order knows the container count from the supplier's paperwork and
 * wants it done in one motion.
 */
function SplitControl({ onSplit }: { onSplit: (count: number) => void }) {
  const [count, setCount] = React.useState('');
  const n = Number(count);
  const valid = Number.isInteger(n) && n >= 2 && n <= 40;
  return (
    <span className="flex items-center gap-1">
      <Input
        aria-label="Split into containers"
        inputMode="numeric"
        className="tnum h-8 w-14 text-right text-xs"
        placeholder="3"
        value={count}
        onChange={(e) => setCount(e.target.value)}
      />
      <Button
        variant="outline"
        size="sm"
        disabled={!valid}
        onClick={() => {
          onSplit(n);
          setCount('');
        }}
      >
        Split into {valid ? n : '…'}
      </Button>
    </span>
  );
}
