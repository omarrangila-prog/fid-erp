'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Coffee, Equal, Plus, Sparkles, Trash2, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Decimal, dec, sum, toMoney } from '@/lib/money';
import { MAX_BLEND_COFFEES, blendCost, blendExpenseAmount, blendKg } from '@/lib/calc/blend';
import { useClientKey } from '@/lib/use-client-key';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Combobox, type ComboOption } from '@/components/ui/combobox';
import { Field } from '@/components/ui/field';
import { Input, Select, Textarea } from '@/components/ui/input';
import { BLEND_EXPENSE_COLOR, beanName, blendColor } from '@/components/blending/blend-colors';
import { BlendBar, BlendDot, BlendJar, type BlendPart } from '@/components/blending/blend-visuals';
import { createBlendAction, editBlendAction } from '@/server/actions/blending-actions';

export type BlendStock = ComboOption & {
  batchId: string;
  warehouseId: string;
  itemName: string;
  availableKg: string;
  /** Roasted cost per KG, or null when this person may not see costs. */
  perKg: string | null;
  roastedOn: string | null;
};

type Row = { key: number; color: number; choice: string | null; share: string };
type Charge = { key: number; description: string; perKg: boolean; value: string; paidFrom: string; vendorId: string | null; reference: string };

/** A recipe to start from: a blend being corrected, or one being made again. */
export type BlendInitial = {
  name: string;
  grind: 'POWDER' | 'BEANS';
  date: string;
  warehouseId: string;
  totalKg: string;
  lossKg: string;
  notes: string;
  coffees: Array<{ choice: string | null; share: string }>;
  charges: Array<Omit<Charge, 'key'>>;
};

const isNumber = (v: string, places: number) => new RegExp(`^\\d+(\\.\\d{1,${places}})?$`).test(v.trim());
const num = (v: string, places: number) => (isNumber(v, places) ? dec(v.trim()) : null);
const fmt = (v: Decimal) => v.toNumber().toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtKg = (v: Decimal) => `${v.toNumber().toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 3 })} KG`;

/**
 * The blend studio: the recipe on the left; on the right the jar it makes and
 * what one KG of it costs, as it is typed. The arithmetic is the server's own
 * (calc/blend.ts), so the figure on the screen is the figure that is posted.
 */
export function BlendForm({
  stock,
  warehouses,
  cashAccounts,
  vendors,
  today,
  currency,
  showCost,
  initial,
  editId,
}: {
  stock: BlendStock[];
  warehouses: Array<{ id: string; name: string }>;
  /** In the company's own currency. */
  cashAccounts: Array<{ id: string; name: string }>;
  vendors: ComboOption[];
  today: string;
  currency: string;
  showCost: boolean;
  initial?: BlendInitial;
  /** Correcting this blend rather than making a new one. */
  editId?: string;
}) {
  const router = useRouter();
  const clientKey = useClientKey();
  const [name, setName] = React.useState(initial?.name ?? '');
  const [grind, setGrind] = React.useState<'POWDER' | 'BEANS'>(initial?.grind ?? 'POWDER');
  const [date, setDate] = React.useState(initial?.date ?? today);
  const [warehouseId, setWarehouseId] = React.useState(initial?.warehouseId ?? (warehouses.length === 1 ? warehouses[0].id : ''));
  const [totalKg, setTotalKg] = React.useState(initial?.totalKg ?? '');
  const [lossKg, setLossKg] = React.useState(initial?.lossKg ?? '');
  const [notes, setNotes] = React.useState(initial?.notes ?? '');
  const [rows, setRows] = React.useState<Row[]>(() =>
    initial ? initial.coffees.map((c, i) => ({ key: i, color: i, ...c })) : [{ key: 0, color: 0, choice: null, share: '70' }, { key: 1, color: 1, choice: null, share: '30' }],
  );
  const [charges, setCharges] = React.useState<Charge[]>(() =>
    initial && initial.charges.length > 0
      ? initial.charges.map((c, key) => ({ key, ...c }))
      : [{ key: 0, description: 'Blending expense', perKg: true, value: '', paidFrom: '', vendorId: null, reference: '' }],
  );
  const nextKey = React.useRef(100);
  const [tried, setTried] = React.useState(false);
  const [saved, setSaved] = React.useState(false);
  const [pending, startTransition] = React.useTransition();

  // --- The recipe -------------------------------------------------------------
  const share = (r: Row) => num(r.share, 2) ?? dec(0);
  const given = sum(rows.map(share));
  const setRow = (key: number, patch: Partial<Row>) => setRows((all) => all.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const setShare = (key: number, value: string) =>
    setRows((all) => {
      const v = num(value, 2);
      // Two coffees: one's share is what the other leaves.
      const pair = all.length === 2 && v && v.lessThanOrEqualTo(100);
      return all.map((r) => (r.key === key ? { ...r, share: value } : pair ? { ...r, share: dec(100).minus(v).toString() } : r));
    });
  const even = () =>
    setRows((all) => {
      const each = dec(100).dividedBy(all.length).toDecimalPlaces(2, Decimal.ROUND_DOWN);
      return all.map((r, i) => ({ ...r, share: (i === all.length - 1 ? dec(100).minus(each.times(all.length - 1)) : each).toString() }));
    });
  const addCoffee = () =>
    setRows((all) => {
      const color = [0, 1, 2, 3, 4, 5].find((c) => !all.some((r) => r.color === c)) ?? 0;
      const left = dec(100).minus(sum(all.map(share)));
      return [...all, { key: nextKey.current++, color, choice: null, share: left.greaterThan(0) ? left.toString() : '' }];
    });
  const removeCoffee = (key: number) =>
    setRows((all) => {
      const left = all.filter((r) => r.key !== key);
      return left.length === 1 ? [{ ...left[0], share: '100' }] : left;
    });

  const total = num(totalKg, 3);
  const loss = lossKg.trim() === '' ? dec(0) : num(lossKg, 3);
  const output = total && loss ? total.minus(loss) : null;
  const picked = rows.map((r) => stock.find((s) => s.value === r.choice) ?? null);
  const kg = total && given.equals(100) ? blendKg(total, rows.map(share)) : rows.map((r) => (total ? total.times(share(r)).dividedBy(100) : dec(0)));
  /** The most this recipe can make from what is on the shelves. */
  const most = rows.every((r, i) => picked[i] && share(r).greaterThan(0))
    ? rows.reduce<Decimal | null>((m, r, i) => {
        const can = dec(picked[i]!.availableKg).times(100).dividedBy(share(r));
        return m && m.lessThan(can) ? m : can;
      }, null)?.toDecimalPlaces(3, Decimal.ROUND_DOWN) ?? null
    : null;

  // --- The expense --------------------------------------------------------------
  const setCharge = (key: number, patch: Partial<Charge>) => setCharges((all) => all.map((c) => (c.key === key ? { ...c, ...patch } : c)));
  const filled = charges.filter((c) => c.value.trim() !== '');
  const amountOf = (c: Charge) => {
    const v = num(c.value, 4);
    if (!v) return dec(0);
    return c.perKg ? (total ? blendExpenseAmount(v, total) : dec(0)) : toMoney(v);
  };
  const expense = toMoney(sum(filled.map(amountOf)));

  const cost = showCost && output?.greaterThan(0) && picked.some(Boolean) ? blendCost({ coffees: rows.map((_, i) => ({ quantityKg: kg[i], perKg: dec(picked[i]?.perKg ?? 0) })), charges: expense, outputKg: output }) : null;

  // --- What still has to be put right --------------------------------------------
  const errors: string[] = [];
  if (!name.trim()) errors.push('Give the blend a name.');
  if (!total?.greaterThan(0)) errors.push('Enter how many KG you are blending.');
  if (!loss) errors.push('Enter the loss in KG, or leave it empty.');
  else if (total && loss.greaterThanOrEqualTo(total)) errors.push('The loss must be less than the blend.');
  if (rows.some((r) => !r.choice)) errors.push('Choose the roasted coffee on every line.');
  if (new Set(rows.map((r) => r.choice)).size < rows.length && rows.every((r) => r.choice)) errors.push('The same roasted coffee is on two lines. Put its whole share on one.');
  if (rows.some((r) => !share(r).greaterThan(0))) errors.push('Give every coffee a share.');
  else if (!given.equals(100)) errors.push(`The shares make ${given.toString()}%. They must make 100%.`);
  rows.forEach((r, i) => {
    const s = picked[i];
    if (!s) return;
    if (total && kg[i].greaterThan(s.availableKg)) errors.push(`${beanName(s.itemName)}: ${fmtKg(kg[i])} needed, ${fmtKg(dec(s.availableKg))} in stock.`);
    if (s.roastedOn && date && date < s.roastedOn) errors.push(`${beanName(s.itemName)} was roasted on ${s.roastedOn}: the blend cannot be dated before that.`);
  });
  if (!date) errors.push('Enter the date.');
  if (!warehouseId) errors.push('Choose the warehouse the blend is kept in.');
  for (const c of filled) {
    if (!num(c.value, 4)?.greaterThan(0)) errors.push(`${c.description || 'Expense'}: enter the amount as a number.`);
    if (!c.description.trim()) errors.push('Say what each expense is.');
  }

  const submit = () => {
    setTried(true);
    if (errors.length > 0) {
      toast.error(errors[0]);
      return;
    }
    startTransition(async () => {
      const fields = {
        name: name.trim(),
        grind,
        blendDate: date,
        warehouseId,
        totalKg: totalKg.trim(),
        lossKg: lossKg.trim() || null,
        coffees: rows.map((r, i) => ({ batchId: picked[i]!.batchId, warehouseId: picked[i]!.warehouseId, sharePct: r.share.trim() })),
        charges: filled.map((c) => ({
          description: c.description.trim(),
          ratePerKg: c.perKg ? c.value.trim() : null,
          amount: c.perKg ? null : c.value.trim(),
          cashBankAccountId: c.paidFrom || null,
          vendorId: c.paidFrom ? null : c.vendorId,
          reference: c.reference.trim() || null,
        })),
        notes: notes.trim() || null,
      };
      const result = editId ? await editBlendAction({ ...fields, id: editId }) : await createBlendAction({ ...fields, clientKey: clientKey() });
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      setSaved(true);
      toast.success(result.data.message);
      router.push(`/blending/${result.data.id}`);
    });
  };

  // --- What the studio panel draws --------------------------------------------------
  const labelOf = (i: number) => (picked[i] ? beanName(picked[i]!.itemName) : `Coffee ${i + 1}`);
  const jar: BlendPart[] = rows.map((r, i) => ({ key: String(r.key), label: labelOf(i), value: share(r).toNumber(), color: blendColor(r.color) })).filter((p) => p.value > 0);
  const perOutput = (v: Decimal) => (output?.greaterThan(0) ? v.dividedBy(output) : dec(0));
  const lines = cost
    ? [
        ...rows.map((r, i) => ({ key: String(r.key), label: labelOf(i), color: blendColor(r.color), whole: cost.coffeeCosts[i], sub: `${fmtKg(kg[i])} × ${fmt(dec(picked[i]?.perKg ?? 0))}` })),
        ...(expense.greaterThan(0) ? [{ key: 'expense', label: 'Blending expense', color: BLEND_EXPENSE_COLOR, whole: expense, sub: filled.length === 1 && filled[0].perKg ? `${fmtKg(total!)} × ${fmt(num(filled[0].value, 4) ?? dec(0))}` : 'Everything entered on the left' }] : []),
      ]
    : [];

  return (
    <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(20rem,25rem)]">
      <div className="space-y-5">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">The blend</CardTitle>
            <CardDescription>The name it is sold under, and how much is being made.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_auto]">
              <Field label="Blend name" htmlFor="blend-name" required>
                <Input id="blend-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="House Blend 70/30" maxLength={80} autoFocus={!initial} data-testid="blend-name" />
              </Field>
              <Field label="Made as" htmlFor="blend-grind">
                <div id="blend-grind" role="radiogroup" aria-label="Made as" className="flex h-11 rounded-lg border border-line-strong bg-surface-sunken p-1 sm:h-10">
                  {(['POWDER', 'BEANS'] as const).map((g) => (
                    <button
                      key={g}
                      type="button"
                      role="radio"
                      aria-checked={grind === g}
                      onClick={() => setGrind(g)}
                      className={cn('rounded-md px-4 text-sm font-medium transition-colors', grind === g ? 'bg-surface text-ink shadow-card' : 'text-ink-muted hover:text-ink')}
                    >
                      {g === 'POWDER' ? 'Powder' : 'Whole beans'}
                    </button>
                  ))}
                </div>
              </Field>
            </div>
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
              <Field
                label="Roasted coffee (KG)"
                htmlFor="blend-kg"
                required
                hint={
                  most ? (
                    <button type="button" className="text-left text-forest-700 underline-offset-2 hover:underline" onClick={() => setTotalKg(most.toString())}>
                      Up to {fmtKg(most)} in stock
                    </button>
                  ) : undefined
                }
              >
                <Input id="blend-kg" inputMode="decimal" value={totalKg} onChange={(e) => setTotalKg(e.target.value)} placeholder="5" className="tnum" data-testid="blend-kg" />
              </Field>
              <Field label="Lost in blending (KG)" htmlFor="blend-loss" hint="If any. Its cost stays in the blend.">
                <Input id="blend-loss" inputMode="decimal" value={lossKg} onChange={(e) => setLossKg(e.target.value)} placeholder="0" className="tnum" data-testid="blend-loss" />
              </Field>
              <Field label="Date" htmlFor="blend-date" required>
                <Input id="blend-date" type="date" value={date} max={today} onChange={(e) => setDate(e.target.value)} />
              </Field>
              <Field label="Kept in" htmlFor="blend-warehouse" required>
                <Select id="blend-warehouse" value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)} data-testid="blend-warehouse">
                  <option value="">Choose the warehouse…</option>
                  {warehouses.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="sm:flex-row sm:items-start sm:justify-between">
            <div className="space-y-1">
              <CardTitle className="text-base">Roasted coffees</CardTitle>
              <CardDescription>Only roasted coffee, each at its own roasted cost per KG. The green cost is never used here.</CardDescription>
            </div>
            <div className="flex items-center gap-3">
              <span
                className={cn('tnum rounded-full px-3 py-1 text-xs font-semibold', given.equals(100) ? 'bg-emerald-50 text-emerald-700' : 'bg-orange-50 text-orange-700')}
                data-testid="blend-total-share"
                aria-live="polite"
              >
                {given.equals(100) ? '100%' : given.lessThan(100) ? `${given.toString()}%, ${dec(100).minus(given).toString()}% left` : `${given.toString()}%, ${given.minus(100).toString()}% too much`}
              </span>
              {rows.length > 1 ? (
                <Button type="button" variant="ghost" size="sm" onClick={even}>
                  <Equal />
                  Equal shares
                </Button>
              ) : null}
            </div>
          </CardHeader>
          <CardContent className="space-y-3">
            {rows.map((r, i) => {
              const s = picked[i];
              const short = s && total ? kg[i].greaterThan(s.availableKg) : false;
              return (
                <div key={r.key} className="rounded-xl border border-line p-3 transition-colors focus-within:border-forest-300 sm:p-4" data-testid="blend-coffee">
                  <div className="flex items-center gap-3">
                    <BlendDot color={blendColor(r.color)} className="size-3.5" />
                    <div className="min-w-0 flex-1">
                      <Combobox
                        id={`blend-coffee-${r.key}`}
                        aria-label={`Roasted coffee ${i + 1}`}
                        options={stock.filter((o) => o.value === r.choice || !rows.some((x) => x.choice === o.value))}
                        value={r.choice}
                        onChange={(v) => {
                          setRow(r.key, { choice: v });
                          // Kept where its coffee is, unless another warehouse is chosen.
                          if (!warehouseId) setWarehouseId(stock.find((o) => o.value === v)?.warehouseId ?? '');
                        }}
                        placeholder="Choose a roasted coffee…"
                        emptyText="No other roasted coffee in stock"
                        wrap
                      />
                    </div>
                    {rows.length > 1 ? (
                      <Button type="button" variant="ghost" size="icon" aria-label={`Remove ${labelOf(i)}`} onClick={() => removeCoffee(r.key)}>
                        <X />
                      </Button>
                    ) : null}
                  </div>
                  <div className="mt-3 flex items-center gap-4 pl-6">
                    <input
                      type="range"
                      min={0}
                      max={100}
                      step={1}
                      value={Math.min(100, share(r).toNumber())}
                      onChange={(e) => setShare(r.key, e.target.value)}
                      aria-label={`Share of ${labelOf(i)}`}
                      className="blend-slider"
                      style={{ '--c': blendColor(r.color), '--v': `${Math.min(100, share(r).toNumber())}%` } as React.CSSProperties}
                    />
                    <div className="relative w-24 shrink-0">
                      <Input inputMode="decimal" value={r.share} onChange={(e) => setShare(r.key, e.target.value)} aria-label={`Share of ${labelOf(i)}, percent`} className="tnum pr-7 text-right font-semibold" data-testid="blend-share" />
                      <span aria-hidden className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-sm text-ink-subtle">
                        %
                      </span>
                    </div>
                  </div>
                  <dl className="tnum mt-2 flex flex-wrap gap-x-6 gap-y-1 pl-6 text-xs text-ink-muted">
                    <div className="flex gap-1.5">
                      <dt>Goes in</dt>
                      <dd className={cn('font-semibold', short ? 'text-red-600' : 'text-ink')}>{fmtKg(kg[i])}</dd>
                    </div>
                    {s ? (
                      <div className="flex gap-1.5">
                        <dt>In stock</dt>
                        <dd className="font-semibold text-ink">{fmtKg(dec(s.availableKg))}</dd>
                      </div>
                    ) : null}
                    {s?.perKg ? (
                      <div className="flex gap-1.5">
                        <dt>Roasted cost per KG</dt>
                        <dd className="font-semibold text-ink">
                          {currency} {fmt(dec(s.perKg))}
                        </dd>
                      </div>
                    ) : null}
                  </dl>
                </div>
              );
            })}
            {rows.length < MAX_BLEND_COFFEES ? (
              <Button type="button" variant="outline" size="sm" onClick={addCoffee} data-testid="blend-add">
                <Plus />
                Add a coffee
              </Button>
            ) : null}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Blending expense</CardTitle>
            <CardDescription>What it costs to blend and grind, per KG. It goes into the cost of the blend, not straight into the profit and loss.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {charges.map((c, i) => (
              <div key={c.key} className="grid gap-3 sm:grid-cols-12" data-testid="blend-charge">
                {i > 0 ? (
                  <Field label="Expense" htmlFor={`bc-desc-${c.key}`} className="sm:col-span-4">
                    <Input id={`bc-desc-${c.key}`} value={c.description} onChange={(e) => setCharge(c.key, { description: e.target.value })} placeholder="Packing bags" />
                  </Field>
                ) : null}
                <Field label={c.perKg ? `Expense per KG (${currency})` : `Total amount (${currency})`} htmlFor={`bc-value-${c.key}`} className={i > 0 ? 'sm:col-span-2' : 'sm:col-span-4'} hint={c.perKg && amountOf(c).greaterThan(0) ? `${currency} ${fmt(amountOf(c))} in all` : undefined}>
                  <Input id={`bc-value-${c.key}`} inputMode="decimal" value={c.value} onChange={(e) => setCharge(c.key, { value: e.target.value })} placeholder={c.perKg ? '50' : '0'} className="tnum" data-testid="blend-expense" />
                </Field>
                <Field label="Paid from" htmlFor={`bc-paid-${c.key}`} className={i > 0 ? 'sm:col-span-3' : 'sm:col-span-4'}>
                  <Select id={`bc-paid-${c.key}`} value={c.paidFrom} onChange={(e) => setCharge(c.key, { paidFrom: e.target.value })} data-testid="blend-paid">
                    <option value="">Not paid yet</option>
                    {cashAccounts.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))}
                  </Select>
                </Field>
                <div className={cn('flex items-start gap-2', i > 0 ? 'sm:col-span-3' : 'sm:col-span-4')}>
                  <Field label={c.paidFrom ? 'Bill number' : 'Owed to (if a supplier)'} htmlFor={`bc-party-${c.key}`} className="flex-1">
                    {c.paidFrom ? (
                      <Input id={`bc-party-${c.key}`} value={c.reference} onChange={(e) => setCharge(c.key, { reference: e.target.value })} />
                    ) : (
                      <Combobox id={`bc-party-${c.key}`} options={vendors} value={c.vendorId} onChange={(v) => setCharge(c.key, { vendorId: v })} placeholder="Nobody in particular" />
                    )}
                  </Field>
                  {i > 0 ? (
                    <Button type="button" variant="ghost" size="icon" className="mt-[1.4rem]" aria-label="Remove this expense" onClick={() => setCharges((all) => all.filter((x) => x.key !== c.key))}>
                      <Trash2 />
                    </Button>
                  ) : null}
                </div>
              </div>
            ))}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                const key = nextKey.current++;
                setCharges((all) => [...all, { key, description: '', perKg: false, value: '', paidFrom: '', vendorId: null, reference: '' }]);
              }}
            >
              <Plus />
              Add another expense
            </Button>
            <Field label="Notes" htmlFor="blend-notes">
              <Textarea id="blend-notes" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={500} />
            </Field>
          </CardContent>
        </Card>
      </div>

      <aside className="overflow-hidden rounded-2xl bg-forest-950 text-ink-inverse shadow-overlay lg:sticky lg:top-20" data-testid="blend-studio">
        <div className="bg-[radial-gradient(120%_80%_at_50%_0%,rgba(209,154,43,0.22),transparent_62%)] px-5 pb-5 pt-6 sm:px-6">
          <div className="grid grid-cols-[8.5rem_minmax(0,1fr)] items-center gap-5">
            <BlendJar parts={jar} grind={grind} className="w-full" />
            <div className="min-w-0 space-y-3">
              <p className="break-words text-lg font-semibold leading-snug tracking-tight">{name.trim() || 'Your blend'}</p>
              <ul className="space-y-1.5 text-sm">
                {rows.map((r, i) => (
                  <li key={r.key} className="flex items-start gap-2">
                    <BlendDot color={blendColor(r.color)} className="mt-1.5" />
                    <span className="min-w-0 flex-1 break-words text-white/80">{labelOf(i)}</span>
                    <span className="tnum font-semibold">{share(r).toString()}%</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>

          {showCost ? (
            <div className="mt-6 border-t border-white/10 pt-5">
              <p className="text-sm text-white/70">Cost of one KG</p>
              <p className="tnum mt-1 text-[2.1rem] font-semibold leading-none tracking-tight text-gold-200" data-testid="blend-cost-per-kg">
                <span className="mr-1.5 text-base font-medium text-white/60">{currency}</span>
                {cost ? fmt(cost.perKg) : '0.00'}
              </p>
              <BlendBar dark className="mt-4" label="What the cost of one KG is made of" parts={lines.map((l) => ({ key: l.key, label: l.label, color: l.color, value: l.whole.toNumber(), detail: `${currency} ${fmt(perOutput(l.whole))} per KG` }))} />
              {lines.length > 0 ? (
                <table className="tnum mt-4 w-full text-sm">
                  <caption className="sr-only">What the cost of one KG is made of</caption>
                  <tbody>
                    {lines.map((l) => (
                      <tr key={l.key} className="align-top">
                        <td className="py-1.5 pr-3">
                          <span className="flex items-start gap-2">
                            <BlendDot color={l.color} className="mt-1.5" />
                            <span className="min-w-0 break-words">
                              {l.label}
                              <span className="block text-xs text-white/55">{l.sub}</span>
                            </span>
                          </span>
                        </td>
                        <td className="py-1.5 text-right">{fmt(l.whole)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="border-t border-white/15 font-semibold">
                      <td className="pt-2.5">
                        Whole blend
                        <span className="block text-xs font-normal text-white/55">{fmtKg(output!)} comes out</span>
                      </td>
                      <td className="pt-2.5 text-right align-top" data-testid="blend-cost-total">
                        {fmt(cost!.total)}
                      </td>
                    </tr>
                  </tfoot>
                </table>
              ) : (
                <p className="mt-4 text-sm text-white/60">Choose the coffees and the KG, and the cost builds up here.</p>
              )}
            </div>
          ) : output?.greaterThan(0) ? (
            <p className="mt-6 border-t border-white/10 pt-5 text-sm text-white/80">{fmtKg(output)} comes out.</p>
          ) : null}

          {tried && errors.length > 0 ? (
            <ul className="mt-5 space-y-1 rounded-lg bg-white/[0.07] p-3 text-sm text-gold-200" data-testid="blend-errors">
              {[...new Set(errors)].map((e) => (
                <li key={e}>{e}</li>
              ))}
            </ul>
          ) : null}

          <Button type="button" variant="accent" size="lg" className="mt-5 w-full bg-gold-300 text-forest-950 hover:bg-gold-200 active:bg-gold-400" onClick={submit} disabled={saved} loading={pending || saved} data-testid="blend-save">
            {editId ? <Coffee /> : <Sparkles />}
            {editId ? 'Save the correction' : 'Make this blend'}
          </Button>
          <p className="mt-3 text-center text-xs text-white/55">The roasted coffee leaves stock and the blend comes in, ready to sell on its own.</p>
        </div>
      </aside>
    </div>
  );
}
