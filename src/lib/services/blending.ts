import type { Tx } from '@/lib/db';
import { prisma, transaction } from '@/lib/db';
import { type Decimal, dec, sum, toMoney, toQuantity } from '@/lib/money';
import { ACCOUNT_KEYS, DOC_TYPES } from '@/lib/constants';
import { BusinessRuleError, NotFoundError } from '@/lib/errors';
import { MAX_BLEND_COFFEES, blendCost, blendExpenseAmount, blendKg } from '@/lib/calc/blend';
import { nextReference } from '@/lib/services/numbering';
import { postJournalEntry, reverseJournalEntry, type JournalLineInput } from '@/lib/services/accounting';
import { getCompanyContext } from '@/lib/services/company';
import { computeWarehouseBalance, lockBatch, recordMovement, refreshBatchCache, refreshWarehouseBalance } from '@/lib/services/inventory';
import { getBatchCostingIndex } from '@/lib/services/landed-cost';
import { ensureChartOfAccounts } from '@/lib/services/chart-of-accounts';
import { createExpenseIn, postExpenseIn, reverseExpenseIn } from '@/lib/services/expense';
import { writeAudit } from '@/lib/services/audit';
import { assertPeriodOpen } from '@/lib/services/period';

/**
 * Blend calculation (client, 30 Dec): roasted coffees mixed into a batch of
 * its own — 5 KG of powder, 70% Ethiopia and 30% Vietnam — costed and sold
 * apart from the coffees it is made of.
 *
 *   KG of each coffee = blend KG × its share
 *   coffee cost       = Σ KG × that coffee's ROASTED cost per KG, never green
 *   blend cost        = coffee cost + blending expense
 *   blend cost / KG   = blend cost ÷ KG that came out
 *
 * One step: each roasted coffee leaves stock at its cost, the expense is
 * entered (paid from cash or bank, or still owed), and the blend comes into
 * stock carrying them all. Nothing reaches the profit and loss until the
 * blend is sold, at its own cost, so nothing is counted twice.
 *
 * The expense passes through Blending Work in Progress, which every blend
 * leaves at nil. KG lost while blending or grinding stay in the cost of the
 * KG that came out.
 */

const REFERENCE_TYPE = 'BLENDING';
/** The expense category blending expenses are filed under. Its account is Blending Work in Progress. */
export const BLENDING_CHARGE_CATEGORY_CODE = 'BLENDCHG';

export type BlendGrind = 'POWDER' | 'BEANS';

export type BlendChargeInput = {
  /** What it is: "Blending expense", "Grinding", "Packing"… */
  description: string;
  /** Per KG blended: the amount is worked out here. */
  ratePerKg?: string | number | Decimal | null;
  /** The whole amount, where there is no rate. In the company's currency. */
  amount?: string | number | Decimal | null;
  /** Paid from this cash/bank account… */
  cashBankAccountId?: string | null;
  /** …or owed to this vendor. Neither: not paid yet. */
  vendorId?: string | null;
  reference?: string | null;
};

export type BlendInput = {
  companyId: string;
  userId: string;
  name: string;
  grind: BlendGrind;
  blendDate: Date;
  /** Where the blend is kept. */
  warehouseId: string;
  /** Roasted KG that go in. */
  totalKg: string | number | Decimal;
  /** KG lost in blending or grinding. Usually nil. */
  lossKg?: string | number | Decimal | null;
  coffees: Array<{ batchId: string; warehouseId: string; sharePct: string | number | Decimal }>;
  charges: BlendChargeInput[];
  notes?: string | null;
};

async function ensureBlendingAccount(tx: Tx, companyId: string) {
  const find = () => tx.account.findFirst({ where: { companyId, systemKey: ACCOUNT_KEYS.BLENDING_WIP }, select: { id: true } });
  let account = await find();
  if (!account) {
    await ensureChartOfAccounts(tx, companyId);
    account = await find();
  }
  if (!account) throw new BusinessRuleError('The blending account could not be opened: account code 1261 (Blending Work in Progress) is already used by another account.');
  return account.id;
}

/** The category blending expenses are filed under, opened on first use. */
async function ensureBlendingCategory(tx: Tx, companyId: string, glAccountId: string) {
  const existing = await tx.expenseCategory.findFirst({ where: { companyId, code: BLENDING_CHARGE_CATEGORY_CODE }, select: { id: true, glAccountId: true, status: true } });
  if (existing) {
    if (existing.glAccountId !== glAccountId || existing.status !== 'ACTIVE') {
      await tx.expenseCategory.update({ where: { id: existing.id }, data: { glAccountId, status: 'ACTIVE', kind: 'GENERAL', capitaliseByDefault: false } });
    }
    return existing.id;
  }
  const created = await tx.expenseCategory.create({
    data: {
      companyId,
      code: BLENDING_CHARGE_CATEGORY_CODE,
      name: 'Blending expenses',
      description: 'Blending, grinding and packing. Part of the blend’s cost, through Blending Work in Progress.',
      glAccountId,
      kind: 'GENERAL',
      capitaliseByDefault: false,
    },
    select: { id: true },
  });
  return created.id;
}

/** The name the blend is sold under. Powder says so, so the two never look alike on an invoice. */
export const blendItemName = (name: string, grind: BlendGrind) => (grind === 'POWDER' && !/powder/i.test(name) ? `${name} — Powder` : name);

/**
 * The coffee item a blend is sold as: one per name, reused by every later
 * batch of it. A blend renamed takes its item's name with it, when the item
 * is nobody else's.
 */
async function blendItemFor(tx: Tx, companyId: string, itemName: string, coffees: Array<{ originCountry: string; bagWeightKg: Decimal | string }>, edited?: { id: string; blendItemId: string | null }) {
  const existing = await tx.coffeeItem.findFirst({
    where: { companyId, form: 'BLEND', status: 'ACTIVE', itemName: { equals: itemName, mode: 'insensitive' } },
    orderBy: { createdAt: 'asc' },
    select: { id: true },
  });
  if (existing) return existing.id;
  const originCountry = [...new Set(coffees.map((c) => c.originCountry))].join(', ');
  if (edited?.blendItemId) {
    const otherBlends = await tx.blendBatch.count({ where: { blendItemId: edited.blendItemId, id: { not: edited.id } } });
    const sold = await tx.salesInvoiceLine.count({ where: { itemId: edited.blendItemId } });
    if (otherBlends === 0 && sold === 0) {
      await tx.coffeeItem.update({ where: { id: edited.blendItemId }, data: { itemName, originCountry } });
      return edited.blendItemId;
    }
  }
  let n = (await tx.coffeeItem.count({ where: { companyId, form: 'BLEND' } })) + 1;
  const codeOf = (k: number) => `BLEND-${String(k).padStart(4, '0')}`;
  while (await tx.coffeeItem.findFirst({ where: { companyId, itemCode: codeOf(n) }, select: { id: true } })) n += 1;
  const created = await tx.coffeeItem.create({
    data: {
      companyId,
      itemCode: codeOf(n),
      itemName,
      coffeeType: 'BLEND',
      originCountry,
      bagWeightKg: coffees[0].bagWeightKg,
      form: 'BLEND',
      description: 'A blend of roasted coffees (Blend Calculation).',
    },
    select: { id: true },
  });
  return created.id;
}

/** A blend item nothing uses any more, its blend deleted, leaves with it. */
async function dropUnusedBlendItem(tx: Tx, itemId: string | null) {
  if (!itemId) return;
  const item = await tx.coffeeItem.findFirst({
    where: { id: itemId, form: 'BLEND' },
    select: {
      _count: {
        select: {
          contractLines: true, shipments: true, lots: true, batches: true, invoiceLines: true, inventoryTxns: true, journalLines: true, balances: true,
          receiptLines: true, transferLines: true, creditNoteLines: true, sampleIssues: true, blendBatches: true, blendComponents: true,
        },
      },
    },
  });
  if (!item) return;
  const { journalLines, ...held } = item._count;
  if (Object.values(held).some((n) => n > 0)) return;
  // An entry of the past still names it: kept, but no longer offered.
  if (journalLines > 0) await tx.coffeeItem.update({ where: { id: itemId }, data: { status: 'INACTIVE' } });
  else await tx.coffeeItem.delete({ where: { id: itemId } });
}

/** Everything the form asked for, checked before anything is written. */
function checkInput(input: BlendInput) {
  const name = input.name.trim().replace(/\s+/g, ' ');
  if (!name) throw new BusinessRuleError('Give the blend a name.');
  const totalKg = toQuantity(input.totalKg);
  const lossKg = toQuantity(input.lossKg ?? 0);
  if (!totalKg.greaterThan(0)) throw new BusinessRuleError('Enter how many KG are being blended.');
  if (lossKg.isNegative()) throw new BusinessRuleError('The loss cannot be negative.');
  if (lossKg.greaterThanOrEqualTo(totalKg)) throw new BusinessRuleError(`The loss (${lossKg.toFixed(2)} KG) must be less than the blend (${totalKg.toFixed(2)} KG).`);
  if (input.coffees.length === 0) throw new BusinessRuleError('Choose the roasted coffee the blend is made of.');
  if (input.coffees.length > MAX_BLEND_COFFEES) throw new BusinessRuleError(`A blend takes up to ${MAX_BLEND_COFFEES} coffees.`);
  if (new Set(input.coffees.map((c) => `${c.batchId}:${c.warehouseId}`)).size < input.coffees.length) {
    throw new BusinessRuleError('The same roasted coffee is in the blend twice. Put its whole share on one line.');
  }
  const shares = input.coffees.map((c) => dec(c.sharePct));
  if (shares.some((s) => !s.greaterThan(0))) throw new BusinessRuleError('Each coffee’s share must be more than zero.');
  const whole = sum(shares);
  if (!whole.equals(100)) throw new BusinessRuleError(`The shares add up to ${whole.toFixed(2)}%. They must make 100%.`);
  const kg = blendKg(totalKg, shares);
  if (kg.some((k) => !k.greaterThan(0))) throw new BusinessRuleError('One of the coffees comes to 0 KG. Raise its share or the blend’s KG.');
  if (input.charges.filter((c) => c.ratePerKg != null).length > 1) throw new BusinessRuleError('Only the blending expense is worked out from a rate per KG.');
  for (const c of input.charges) {
    if (!c.description?.trim()) throw new BusinessRuleError('Say what each expense is.');
    if (!dec(c.ratePerKg ?? c.amount ?? 0).greaterThan(0)) throw new BusinessRuleError(`${c.description}: the amount must be more than zero.`);
    if (c.cashBankAccountId && c.vendorId) throw new BusinessRuleError(`${c.description}: choose paid (cash or bank) or not paid yet, not both.`);
  }
  return { name, totalKg, lossKg, outputKg: toQuantity(totalKg.minus(lossKg)), shares, kg };
}

type Existing = { id: string; blendNumber: string; blendBatchId: string | null; blendItemId: string | null };

/** The blend written to stock and the books: a new one, or one just taken back to be corrected. */
async function writeBlend(tx: Tx, input: BlendInput, existing?: Existing) {
  const { companyId, userId } = input;
  const { name, totalKg, lossKg, outputKg, shares, kg } = checkInput(input);
  const warehouse = await tx.warehouse.findFirst({ where: { id: input.warehouseId, companyId }, select: { id: true, name: true } });
  if (!warehouse) throw new NotFoundError('Warehouse');

  // Locked in one order, so two blends of the same coffees never wait on each other.
  for (const batchId of [...new Set(input.coffees.map((c) => c.batchId))].sort()) await lockBatch(tx, companyId, batchId);
  const batches = await tx.batch.findMany({
    where: { companyId, id: { in: input.coffees.map((c) => c.batchId) } },
    select: {
      id: true, batchNumber: true, itemId: true, status: true, bagWeightKg: true,
      item: { select: { itemName: true, originCountry: true } },
      roastingOutput: { select: { status: true, completedDate: true } },
    },
  });
  const warehouses = new Map((await tx.warehouse.findMany({ where: { companyId, id: { in: input.coffees.map((c) => c.warehouseId) } }, select: { id: true, name: true } })).map((w) => [w.id, w.name]));
  const costing = await getBatchCostingIndex({ companyId, batchIds: batches.map((b) => b.id) });

  const coffees = [];
  for (const [i, line] of input.coffees.entries()) {
    const batch = batches.find((b) => b.id === line.batchId);
    if (!batch) throw new NotFoundError('Roasted coffee');
    const at = warehouses.get(line.warehouseId);
    if (!at) throw new NotFoundError('Warehouse');
    if (batch.roastingOutput?.status !== 'COMPLETED') {
      throw new BusinessRuleError(`${batch.item.itemName} (batch ${batch.batchNumber}) is not roasted coffee. A blend is made of roasted coffee only: roast it first.`);
    }
    if (batch.status !== 'ACTIVE') throw new BusinessRuleError(`Batch ${batch.batchNumber} is closed.`);
    if (batch.roastingOutput.completedDate && input.blendDate < batch.roastingOutput.completedDate) {
      throw new BusinessRuleError(`${batch.item.itemName} came back from the roaster on ${batch.roastingOutput.completedDate.toISOString().slice(0, 10)}. The blend cannot be dated before that.`);
    }
    // Never more than is there, whatever the company's negative-stock setting.
    const balance = await computeWarehouseBalance(tx, batch.id, line.warehouseId);
    if (kg[i].greaterThan(balance.availableKg)) {
      throw new BusinessRuleError(`${batch.item.itemName}: only ${balance.availableKg.toFixed(2)} KG in ${at}, and this blend needs ${kg[i].toFixed(2)} KG.`);
    }
    const cost = costing.get(batch.id);
    if (!cost) throw new NotFoundError('Batch costing');
    const perKgLocal = dec(cost.landedPerKgLocal);
    const perKgUsd = dec(cost.landedPerKgUsd);
    coffees.push({ ...line, batch, sharePct: shares[i], quantityKg: kg[i], perKgLocal, perKgUsd, costLocal: toMoney(kg[i].times(perKgLocal)), costUsd: toMoney(kg[i].times(perKgUsd)) });
  }
  const coffeeCostLocal = toMoney(sum(coffees.map((c) => c.costLocal)));
  const coffeeCostUsd = toMoney(sum(coffees.map((c) => c.costUsd)));

  const company = await getCompanyContext(tx, companyId);
  const localCurrency = company.localCurrency.toUpperCase();
  // The rate the roasted coffee itself is carried at, so a blend has one rate throughout.
  const coffeeRate = localCurrency === 'USD' ? dec(1) : coffeeCostUsd.greaterThan(0) ? coffeeCostLocal.dividedBy(coffeeCostUsd) : dec(1);
  const rated = input.charges.find((c) => c.ratePerKg != null);

  const blendNumber = existing?.blendNumber ?? (await nextReference(tx, { companyId, docType: DOC_TYPES.BLEND }));
  const itemId = await blendItemFor(tx, companyId, blendItemName(name, input.grind), coffees.map((c) => ({ originCountry: c.batch.item.originCountry, bagWeightKg: c.batch.bagWeightKg })), existing);
  const header = {
    name,
    grind: input.grind,
    blendDate: input.blendDate,
    warehouseId: warehouse.id,
    inputKg: totalKg,
    lossKg,
    outputKg,
    coffeeCostLocal,
    coffeeCostUsd,
    ratePerKg: rated ? dec(rated.ratePerKg!) : null,
    blendItemId: itemId,
    notes: input.notes?.trim() || null,
  };
  const row = existing
    ? await tx.blendBatch.update({ where: { id: existing.id }, data: header })
    : await tx.blendBatch.create({ data: { companyId, blendNumber, createdById: userId, ...header } });
  await tx.blendComponent.deleteMany({ where: { blendId: row.id } });
  await tx.blendComponent.createMany({
    data: coffees.map((c, position) => ({
      blendId: row.id,
      position,
      batchId: c.batch.id,
      itemId: c.batch.itemId,
      warehouseId: c.warehouseId,
      sharePct: c.sharePct,
      quantityKg: c.quantityKg,
      costPerKgLocal: c.perKgLocal,
      costPerKgUsd: c.perKgUsd,
      costLocal: c.costLocal,
      costUsd: c.costUsd,
    })),
  });

  // The blending expense, and any other: each an expense into Blending Work in Progress.
  let chargesLocal = dec(0);
  let chargesUsd = dec(0);
  if (input.charges.length > 0) {
    const wipAccountId = await ensureBlendingAccount(tx, companyId);
    const categoryId = await ensureBlendingCategory(tx, companyId, wipAccountId);
    for (const charge of input.charges) {
      const amount = charge.ratePerKg != null ? blendExpenseAmount(dec(charge.ratePerKg), totalKg) : toMoney(charge.amount ?? 0);
      const expense = await createExpenseIn(
        tx,
        {
          companyId,
          expenseDate: input.blendDate,
          expenseCategoryId: categoryId,
          kind: 'GENERAL',
          capitaliseToLandedCost: false,
          vendorId: charge.vendorId || null,
          cashBankAccountId: charge.cashBankAccountId || null,
          paymentMethod: 'BANK_TRANSFER',
          currency: localCurrency,
          amount: amount.toString(),
          rateToUsd: coffeeRate.toDecimalPlaces(8).toString(),
          rateLocalPerUsd: coffeeRate.toDecimalPlaces(8).toString(),
          reference: charge.reference?.trim() || null,
          description: [
            `${charge.description.trim()} — ${name}`,
            charge.ratePerKg != null ? `${totalKg.toFixed(2)} KG × ${localCurrency} ${dec(charge.ratePerKg).toFixed(2)}` : null,
          ]
            .filter(Boolean)
            .join(' · '),
          blendBatchId: row.id,
        },
        userId,
      );
      await postExpenseIn(tx, { id: expense.id, companyId, userId });
      // What Work in Progress actually took, as the ledger booked it.
      const [wip] = await tx.$queryRaw<Array<{ local: string; usd: string }>>`
        SELECT COALESCE(SUM(jl."debitLocal" - jl."creditLocal"), 0)::text AS local, COALESCE(SUM(jl."debitUsd" - jl."creditUsd"), 0)::text AS usd
          FROM journal_lines jl JOIN journal_entries je ON je."id" = jl."journalEntryId"
         WHERE je."companyId" = ${companyId} AND je."sourceType" = 'EXPENSE' AND je."sourceId" = ${expense.id}
           AND je."status" = 'POSTED' AND jl."accountId" = ${wipAccountId}`;
      chargesLocal = chargesLocal.plus(dec(wip?.local ?? 0));
      chargesUsd = chargesUsd.plus(dec(wip?.usd ?? 0));
    }
    chargesLocal = toMoney(chargesLocal);
    chargesUsd = toMoney(chargesUsd);
  }

  const local = blendCost({ coffees: coffees.map((c) => ({ quantityKg: c.quantityKg, perKg: c.perKgLocal })), charges: chargesLocal, outputKg });
  const usd = blendCost({ coffees: coffees.map((c) => ({ quantityKg: c.quantityKg, perKg: c.perKgUsd })), charges: chargesUsd, outputKg });

  // The blend: its own item, lot and batch. A correction keeps its batch and number.
  const batchData = {
    itemId,
    warehouseId: warehouse.id,
    orderedQuantityKg: outputKg,
    bagWeightKg: coffees[0].batch.bagWeightKg,
    unitCost: usd.perKg,
    currency: 'USD',
    unitCostUsd: usd.perKg,
    purchaseCostUsd: usd.total,
    capitalisedCostUsd: 0,
    landedUnitCostUsd: usd.perKg,
    producedCostLocal: local.total,
    status: 'ACTIVE' as const,
  };
  let blendBatchId = existing?.blendBatchId ?? null;
  if (blendBatchId) {
    const batch = await tx.batch.update({ where: { id: blendBatchId }, data: batchData, select: { lotId: true } });
    await tx.lot.update({ where: { id: batch.lotId }, data: { itemId } });
    await tx.inventoryBalance.updateMany({ where: { batchId: blendBatchId }, data: { itemId } });
  } else {
    const lot = await tx.lot.create({ data: { companyId, lotNumber: blendNumber, itemId, notes: `Blend of ${coffees.map((c) => c.batch.item.itemName).join(', ')}.` } });
    blendBatchId = (await tx.batch.create({ data: { companyId, batchNumber: blendNumber, lotId: lot.id, ...batchData }, select: { id: true } })).id;
  }

  for (const c of coffees) {
    await recordMovement(tx, {
      companyId,
      batchId: c.batch.id,
      itemId: c.batch.itemId,
      warehouseId: c.warehouseId,
      transactionType: 'ADJUSTMENT_OUT',
      quantityKg: c.quantityKg.negated(),
      unitCost: c.perKgUsd,
      referenceType: REFERENCE_TYPE,
      referenceId: row.id,
      transactionDate: input.blendDate,
      notes: `${blendNumber} — into the blend ${name}`,
      createdById: userId,
    });
  }
  await recordMovement(tx, {
    companyId,
    batchId: blendBatchId,
    itemId,
    warehouseId: warehouse.id,
    transactionType: 'ADJUSTMENT_IN',
    quantityKg: outputKg,
    unitCost: usd.perKg,
    referenceType: REFERENCE_TYPE,
    referenceId: row.id,
    transactionDate: input.blendDate,
    notes: `${blendNumber} — ${name} blended`,
    createdById: userId,
  });

  if (local.total.greaterThan(0)) {
    const rate = localCurrency === 'USD' ? dec(1) : usd.total.greaterThan(0) ? local.total.dividedBy(usd.total) : dec(1);
    const line = (accountKey: (typeof ACCOUNT_KEYS)[keyof typeof ACCOUNT_KEYS], direction: 'DEBIT' | 'CREDIT', l: Decimal, u: Decimal, description: string, extra: Partial<JournalLineInput> = {}): JournalLineInput => ({
      accountKey,
      direction,
      currency: localCurrency,
      amount: l,
      rateToUsd: localCurrency === 'USD' ? 1 : u.greaterThan(0) ? l.dividedBy(u) : rate,
      bookedLocal: l,
      bookedUsd: u,
      description,
      ...extra,
    });
    await postJournalEntry(tx, {
      companyId,
      entryDate: input.blendDate,
      description: `Blend ${name} — ${outputKg.toFixed(2)} KG from ${coffees.length === 1 ? 'one roasted coffee' : `${coffees.length} roasted coffees`}`,
      sourceType: 'BLENDING',
      sourceId: row.id,
      createdById: userId,
      localCurrency,
      rateLocalPerUsd: rate,
      lines: [
        line(ACCOUNT_KEYS.INVENTORY, 'DEBIT', local.total, usd.total, `${outputKg.toFixed(2)} KG ${name}, batch ${blendNumber}`, { batchId: blendBatchId, itemId }),
        ...coffees
          .filter((c) => c.costLocal.greaterThan(0))
          .map((c) => line(ACCOUNT_KEYS.INVENTORY, 'CREDIT', c.costLocal, c.costUsd, `${c.quantityKg.toFixed(2)} KG ${c.batch.item.itemName} into the blend`, { batchId: c.batch.id, itemId: c.batch.itemId })),
        ...(chargesLocal.greaterThan(0) ? [line(ACCOUNT_KEYS.BLENDING_WIP, 'CREDIT', chargesLocal, chargesUsd, `Blending expense into ${name}`, { batchId: blendBatchId })] : []),
      ],
    });
  }

  const saved = await tx.blendBatch.update({
    where: { id: row.id },
    data: { chargesLocal, chargesUsd, costLocal: local.total, costUsd: usd.total, blendBatchId },
  });
  if (existing && existing.blendItemId !== itemId) await dropUnusedBlendItem(tx, existing.blendItemId);
  await writeAudit(tx, {
    companyId,
    userId,
    action: existing ? 'BLEND_EDITED' : 'BLEND_CREATED',
    entityType: 'BlendBatch',
    entityId: row.id,
    after: {
      blendNumber,
      name,
      grind: input.grind,
      inputKg: totalKg.toString(),
      outputKg: outputKg.toString(),
      coffees: coffees.map((c) => ({ batch: c.batch.batchNumber, sharePct: c.sharePct.toString(), kg: c.quantityKg.toString(), costPerKgLocal: c.perKgLocal.toString() })),
      chargesLocal: chargesLocal.toString(),
      costLocal: local.total.toString(),
      costPerKgLocal: local.perKg.toString(),
    },
  });
  return { ...saved, costPerKgLocal: local.perKg };
}

export async function createBlend(input: BlendInput) {
  return transaction((tx) => writeBlend(tx, input), 120_000);
}

/**
 * A blend taken back out: its coffees on their shelves again, its expenses
 * reversed. Only while the whole of it is still there — once some is sold,
 * moved or held for an invoice, its cost is in those documents — and no
 * expense of it was paid by a payment voucher.
 */
async function takeBackBlend(tx: Tx, params: { id: string; companyId: string; userId: string; reason: string }) {
  const locked = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM blend_batches WHERE "id" = ${params.id} AND "companyId" = ${params.companyId} FOR UPDATE`;
  if (locked.length === 0) throw new NotFoundError('Blend');
  const row = await tx.blendBatch.findUniqueOrThrow({
    where: { id: params.id },
    include: { components: { orderBy: { position: 'asc' } }, charges: { where: { status: 'POSTED' }, select: { id: true, expenseDate: true } } },
  });
  await assertPeriodOpen(tx, params.companyId, row.blendDate);

  for (const batchId of [...new Set([...row.components.map((c) => c.batchId), ...(row.blendBatchId ? [row.blendBatchId] : [])])].sort()) await lockBatch(tx, params.companyId, batchId);
  if (row.blendBatchId) {
    const others = await tx.inventoryTransaction.groupBy({
      by: ['warehouseId', 'transactionType'],
      where: { batchId: row.blendBatchId, NOT: { referenceType: REFERENCE_TYPE, referenceId: row.id } },
      _sum: { quantityKg: true },
    });
    // A sale deleted since has put its KG back, and leaves nothing here.
    const left = new Map<string, Decimal>();
    for (const o of others) {
      const key = `${o.warehouseId}:${o.transactionType === 'RESERVATION' || o.transactionType === 'RESERVATION_RELEASE' ? 'held' : 'moved'}`;
      left.set(key, (left.get(key) ?? dec(0)).plus(o._sum.quantityKg ?? 0));
    }
    if ([...left.values()].some((kg) => !kg.isZero())) {
      throw new BusinessRuleError(`Some of ${row.name} has already been sold, moved or put on an invoice, so this blend cannot be changed. Delete that invoice or movement first.`);
    }
  }
  const paid = await tx.paymentAllocation.findFirst({
    where: { expenseId: { in: row.charges.map((c) => c.id) }, payment: { status: { in: ['DRAFT', 'POSTED'] } } },
    select: { payment: { select: { paymentNumber: true } } },
  });
  if (paid) throw new BusinessRuleError(`An expense of this blend was paid by payment voucher ${paid.payment.paymentNumber}. Delete that payment first.`);

  const movements = await tx.inventoryTransaction.findMany({
    where: { companyId: params.companyId, referenceType: REFERENCE_TYPE, referenceId: row.id },
    select: { batchId: true, warehouseId: true, itemId: true },
  });
  await tx.inventoryTransaction.deleteMany({ where: { companyId: params.companyId, referenceType: REFERENCE_TYPE, referenceId: row.id } });
  for (const m of movements) {
    if (!m.batchId || !m.warehouseId) continue;
    await refreshWarehouseBalance(tx, { companyId: params.companyId, batchId: m.batchId, warehouseId: m.warehouseId, itemId: m.itemId });
    await refreshBatchCache(tx, m.batchId);
  }

  const entry = await tx.journalEntry.findFirst({
    where: { companyId: params.companyId, sourceType: 'BLENDING', sourceId: row.id, status: 'POSTED', isReversal: false, reversedBy: { is: null } },
    select: { id: true, entryDate: true },
  });
  if (entry) {
    await reverseJournalEntry(tx, { companyId: params.companyId, sourceType: 'BLENDING', sourceId: row.id, entryId: entry.id, createdById: params.userId, entryDate: entry.entryDate, reason: params.reason });
  }
  // At their own date, so the month the blend was made in is left as if it never happened.
  for (const charge of row.charges) {
    await reverseExpenseIn(tx, { id: charge.id, companyId: params.companyId, userId: params.userId, reason: `${row.blendNumber}: ${params.reason}`, asOf: charge.expenseDate });
  }
  return row;
}

/** Correct a blend: taken back and made again under the same number and batch. */
export async function editBlend(input: BlendInput & { id: string; reason?: string | null }) {
  return transaction(async (tx) => {
    const row = await takeBackBlend(tx, { id: input.id, companyId: input.companyId, userId: input.userId, reason: input.reason?.trim() || 'Blend corrected' });
    return writeBlend(tx, input, row);
  }, 180_000);
}

/** Delete a blend: the roasted coffees are back in stock and it shows nowhere. The audit log keeps what it was. */
export async function deleteBlend(params: { id: string; companyId: string; userId: string; reason: string }) {
  const reason = params.reason.trim();
  if (!reason) throw new BusinessRuleError('Say why the blend is being deleted.');
  return transaction(async (tx) => {
    const row = await takeBackBlend(tx, { ...params, reason });
    const entries = await tx.journalEntry.findMany({ where: { companyId: params.companyId, sourceType: 'BLENDING', sourceId: row.id }, select: { id: true, entryNumber: true, reversalOfId: true } });
    // Reversals first: each points at the entry it took back.
    await tx.journalEntry.deleteMany({ where: { id: { in: entries.filter((e) => e.reversalOfId).map((e) => e.id) } } });
    await tx.journalEntry.deleteMany({ where: { id: { in: entries.filter((e) => !e.reversalOfId).map((e) => e.id) } } });
    // Reversed expenses stay as deleted expenses, no longer tied to the blend.
    await tx.expense.updateMany({ where: { blendBatchId: row.id }, data: { blendBatchId: null } });
    await tx.attachment.deleteMany({ where: { companyId: params.companyId, entityType: 'BlendBatch', entityId: row.id } });
    await tx.blendBatch.delete({ where: { id: row.id } });

    if (row.blendBatchId) {
      const batch = await tx.batch.findUniqueOrThrow({
        where: { id: row.blendBatchId },
        select: { lotId: true, _count: { select: { inventoryTxns: true, invoiceLines: true, journalLines: true, creditNoteLines: true, transferLines: true, receiptLines: true, stockCountLines: true, sampleIssues: true, kgLosses: true, expenses: true } } },
      });
      if (Object.values(batch._count).every((n) => n === 0)) {
        await tx.inventoryBalance.deleteMany({ where: { batchId: row.blendBatchId } });
        await tx.batch.delete({ where: { id: row.blendBatchId } });
        await tx.lot.delete({ where: { id: batch.lotId } });
      } else {
        // An invoice deleted earlier still names it: kept closed, at nothing.
        await tx.batch.update({ where: { id: row.blendBatchId }, data: { status: 'INACTIVE', purchaseCostUsd: 0, landedUnitCostUsd: 0, unitCost: 0, unitCostUsd: 0, producedCostLocal: 0 } });
      }
    }
    await dropUnusedBlendItem(tx, row.blendItemId);
    await writeAudit(tx, {
      companyId: params.companyId,
      userId: params.userId,
      action: 'BLEND_DELETED',
      entityType: 'BlendBatch',
      entityId: row.id,
      before: {
        blendNumber: row.blendNumber,
        name: row.name,
        blendDate: row.blendDate.toISOString().slice(0, 10),
        inputKg: row.inputKg.toString(),
        outputKg: row.outputKg.toString(),
        costLocal: row.costLocal.toString(),
        coffees: row.components.map((c) => ({ batchId: c.batchId, sharePct: c.sharePct.toString(), kg: c.quantityKg.toString() })),
        journalEntries: entries.map((e) => e.entryNumber),
      },
      after: { reason },
    });
    return row;
  }, 120_000);
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export type BlendCoffee = {
  batchId: string;
  batchNumber: string;
  roastingId: string | null;
  itemName: string;
  warehouseId: string;
  warehouseName: string;
  sharePct: Decimal;
  quantityKg: Decimal;
  /** This coffee's roasted cost, as every other screen prices it now. */
  costPerKgLocal: Decimal;
  costLocal: Decimal;
};

export type BlendRow = {
  id: string;
  blendNumber: string;
  name: string;
  itemName: string;
  grind: BlendGrind;
  blendDate: Date;
  warehouseId: string;
  warehouseName: string;
  inputKg: Decimal;
  lossKg: Decimal;
  outputKg: Decimal;
  ratePerKg: Decimal | null;
  coffeeCostLocal: Decimal;
  chargesLocal: Decimal;
  costLocal: Decimal;
  costPerKgLocal: Decimal;
  costPerKgUsd: Decimal;
  blendBatchId: string | null;
  coffees: BlendCoffee[];
  soldKg: Decimal;
  onHandKg: Decimal;
  /** Its own sales, at its own cost: the invoice lines every profit report reads. */
  revenueLocal: Decimal;
  cogsLocal: Decimal;
  profitLocal: Decimal;
  notes: string | null;
  createdBy: string;
  createdAt: Date;
};

export async function listBlends(params: { companyId: string; id?: string }): Promise<BlendRow[]> {
  const rows = await prisma.blendBatch.findMany({
    where: { companyId: params.companyId, ...(params.id ? { id: params.id } : {}) },
    orderBy: [{ blendDate: 'desc' }, { blendNumber: 'desc' }],
    include: {
      warehouse: { select: { name: true } },
      blendItem: { select: { itemName: true } },
      blendBatch: { select: { balances: { select: { onHandKg: true } } } },
      createdBy: { select: { name: true } },
      components: {
        orderBy: { position: 'asc' },
        include: { batch: { select: { batchNumber: true, roastingOutput: { select: { id: true } } } }, item: { select: { itemName: true } }, warehouse: { select: { name: true } } },
      },
    },
  });
  if (rows.length === 0) return [];
  const { getCogsReport } = await import('@/lib/services/profitability');
  const [costing, sales] = await Promise.all([
    getBatchCostingIndex({ companyId: params.companyId, batchIds: [...new Set(rows.flatMap((r) => [...(r.blendBatchId ? [r.blendBatchId] : []), ...r.components.map((c) => c.batchId)]))] }),
    getCogsReport({ companyId: params.companyId }),
  ]);
  return rows.map((r) => {
    const mine = sales.filter((l) => l.batchId === r.blendBatchId);
    const revenueLocal = toMoney(sum(mine.map((l) => l.revenueLocal)));
    const cogsLocal = toMoney(sum(mine.map((l) => l.cogsLocal)));
    const cost = r.blendBatchId ? costing.get(r.blendBatchId) : undefined;
    const coffees = r.components.map((c) => {
      const perKg = dec(costing.get(c.batchId)?.landedPerKgLocal ?? c.costPerKgLocal);
      return {
        batchId: c.batchId,
        batchNumber: c.batch.batchNumber,
        roastingId: c.batch.roastingOutput?.id ?? null,
        itemName: c.item.itemName,
        warehouseId: c.warehouseId,
        warehouseName: c.warehouse.name,
        sharePct: dec(c.sharePct),
        quantityKg: dec(c.quantityKg),
        costPerKgLocal: perKg,
        costLocal: toMoney(dec(c.quantityKg).times(perKg)),
      };
    });
    return {
      id: r.id,
      blendNumber: r.blendNumber,
      name: r.name,
      itemName: r.blendItem?.itemName ?? r.name,
      grind: r.grind,
      blendDate: r.blendDate,
      warehouseId: r.warehouseId,
      warehouseName: r.warehouse.name,
      inputKg: dec(r.inputKg),
      lossKg: dec(r.lossKg),
      outputKg: dec(r.outputKg),
      ratePerKg: r.ratePerKg == null ? null : dec(r.ratePerKg),
      coffeeCostLocal: toMoney(sum(coffees.map((c) => c.costLocal))),
      chargesLocal: dec(r.chargesLocal),
      costLocal: cost ? dec(cost.landedLocal) : dec(r.costLocal),
      costPerKgLocal: cost ? dec(cost.landedPerKgLocal) : dec(0),
      costPerKgUsd: cost ? dec(cost.landedPerKgUsd) : dec(0),
      blendBatchId: r.blendBatchId,
      coffees,
      soldKg: sum(mine.map((l) => l.quantityKg)),
      onHandKg: sum((r.blendBatch?.balances ?? []).map((b) => dec(b.onHandKg))),
      revenueLocal,
      cogsLocal,
      profitLocal: toMoney(revenueLocal.minus(cogsLocal)),
      notes: r.notes,
      createdBy: r.createdBy.name,
      createdAt: r.createdAt,
    };
  });
}

export async function getBlend(companyId: string, id: string) {
  const [row] = await listBlends({ companyId, id });
  if (!row) return null;
  const [charges, journal, history, invoices] = await Promise.all([
    prisma.expense.findMany({
      where: { companyId, blendBatchId: id, status: 'POSTED' },
      orderBy: { createdAt: 'asc' },
      select: { id: true, expenseDate: true, description: true, reference: true, currency: true, amount: true, cashBankAccountId: true, vendorId: true, cashBankAccount: { select: { name: true } }, vendor: { select: { vendorName: true } } },
    }),
    prisma.journalEntry.findMany({
      where: { companyId, sourceType: 'BLENDING', sourceId: id, isReversal: false, reversedBy: { is: null } },
      orderBy: { createdAt: 'asc' },
      select: { id: true, entryNumber: true, entryDate: true, description: true },
    }),
    prisma.auditLog.findMany({ where: { companyId, entityType: 'BlendBatch', entityId: id }, orderBy: { createdAt: 'asc' }, select: { id: true, action: true, createdAt: true, user: { select: { name: true } } } }),
    row.blendBatchId
      ? prisma.salesInvoiceLine.findMany({
          where: { batchId: row.blendBatchId, salesInvoice: { companyId, status: { in: ['DRAFT', 'POSTED'] } } },
          orderBy: { salesInvoice: { invoiceDate: 'asc' } },
          select: { id: true, quantityKg: true, lineTotal: true, salesInvoice: { select: { id: true, invoiceNumber: true, invoiceDate: true, status: true, currency: true, customer: { select: { customerName: true } } } } },
        })
      : Promise.resolve([]),
  ]);
  return { ...row, charges, journal, history, invoices };
}

/** Roasted coffee that can go into a blend: each batch in each warehouse, at its roasted cost per KG now. */
export async function getBlendableStock(companyId: string) {
  const balances = await prisma.inventoryBalance.findMany({
    where: { companyId, availableKg: { gt: 0 }, batch: { status: 'ACTIVE', roastingOutput: { is: { status: 'COMPLETED' } } } },
    include: {
      batch: { select: { batchNumber: true, item: { select: { itemName: true, originCountry: true } }, roastingOutput: { select: { completedDate: true } } } },
      warehouse: { select: { name: true } },
    },
    orderBy: [{ batch: { item: { itemName: 'asc' } } }, { batch: { batchNumber: 'asc' } }],
  });
  const costing = balances.length ? await getBatchCostingIndex({ companyId, batchIds: [...new Set(balances.map((b) => b.batchId))] }) : new Map();
  return balances.map((b) => ({
    batchId: b.batchId,
    warehouseId: b.warehouseId,
    batchNumber: b.batch.batchNumber,
    itemName: b.batch.item.itemName,
    originCountry: b.batch.item.originCountry,
    roastedOn: b.batch.roastingOutput?.completedDate ?? null,
    warehouseName: b.warehouse.name,
    availableKg: dec(b.availableKg),
    perKgLocal: dec(costing.get(b.batchId)?.landedPerKgLocal ?? 0),
  }));
}

/** Roasted KG that went into blends, per roasted batch. */
export async function getBlendedKgByBatch(companyId: string, batchIds?: string[]): Promise<Map<string, Decimal>> {
  const rows = await prisma.blendComponent.groupBy({
    by: ['batchId'],
    where: { blend: { companyId }, ...(batchIds ? { batchId: { in: batchIds } } : {}) },
    _sum: { quantityKg: true },
  });
  return new Map(rows.map((r) => [r.batchId, dec(r._sum.quantityKg ?? 0)]));
}
