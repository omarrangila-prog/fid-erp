import type { CoffeeForm } from '@prisma/client';
import type { Tx } from '@/lib/db';
import { prisma, transaction } from '@/lib/db';
import { type Decimal, dec, sum, toMoney, toQuantity, toUnitCost } from '@/lib/money';
import { ACCOUNT_KEYS, DOC_TYPES } from '@/lib/constants';
import { BusinessRuleError, NotFoundError } from '@/lib/errors';
import { nextReference } from '@/lib/services/numbering';
import { postJournalEntry, reverseJournalEntry, type JournalLineInput } from '@/lib/services/accounting';
import { getCompanyContext } from '@/lib/services/company';
import { computeWarehouseBalance, lockBatch, recordMovement } from '@/lib/services/inventory';
import { getBatchCostings, getBatchCostingIndex } from '@/lib/services/landed-cost';
import { ensureChartOfAccounts } from '@/lib/services/chart-of-accounts';
import { createExpenseIn, postExpenseIn, reverseExpenseIn } from '@/lib/services/expense';
import { writeAudit } from '@/lib/services/audit';
import { assertPeriodOpen } from '@/lib/services/period';
import type { ItemProfitReport } from '@/lib/services/item-profitability';

/**
 * Coffee roasting and batch costing (client spec "Coffee Roasting & Batch
 * Costing", 13 Dec).
 *
 * Green coffee from one batch goes to the roaster. The whole input leaves
 * green stock at that batch's landed cost per KG and sits in Roasting Work in
 * Progress. When the roasted coffee comes back:
 *
 *   loss %            = weight loss / batch quantity × 100
 *   roasted KG        = batch quantity − weight loss
 *   total cost        = batch quantity × green landed cost per KG
 *                       + roasting bill + other direct charges
 *   roasted cost / KG = total cost / roasted KG
 *
 * The roasted coffee becomes a batch of its own — a separate roasted item,
 * linked to the green batch and order it came from — carrying that whole
 * cost, and Work in Progress is cleared. The normal weight loss is inside the
 * roasted cost and never expensed again; a loss beyond normal, when the user
 * records one, is taken out at the green cost and expensed on its own
 * (Abnormal Roasting Loss). Cost of sales follows only when the roasted
 * coffee is sold, at the batch's own cost.
 *
 * The roasting bill and each charge is an expense of its own (a document the
 * vendor's balance, the payment and the attachment hang on): paid from cash or
 * bank, or owed to the roaster as a payable. Each debits Work in Progress, so
 * it is counted once, in the roasted coffee.
 */

const REFERENCE_TYPE = 'ROASTING';
/** The expense category roasting charges are filed under. Its account is Roasting Work in Progress. */
export const ROASTING_CHARGE_CATEGORY_CODE = 'ROASTCHG';

export type RoastingChargeInput = {
  /** What the charge is: "Roasting bill", "Packing", "Transport to roaster"… */
  description: string;
  /** The bill's total. Not needed where `ratePerKg` is given. */
  amount?: string | number | Decimal | null;
  /**
   * The roaster's price per KG of green coffee sent. The bill is this × the
   * batch quantity (never the roasted KG), worked out here, whatever total
   * came with it.
   */
  ratePerKg?: string | number | Decimal | null;
  currency: string;
  /** Units of the currency per 1 USD. */
  rateToUsd: string | number | Decimal;
  /** The company's currency per 1 USD, for a bill in a third currency. */
  rateLocalPerUsd?: string | number | Decimal | null;
  /** Paid now from this cash/bank account… */
  cashBankAccountId?: string | null;
  /** …or owed to this vendor (a payable). Neither: accrued, not yet paid. */
  vendorId?: string | null;
  reference?: string | null;
};

async function ensureRoastingAccounts(tx: Tx, companyId: string) {
  const keys = [ACCOUNT_KEYS.ROASTING_WIP, ACCOUNT_KEYS.ABNORMAL_ROASTING_LOSS];
  const found = await tx.account.findMany({ where: { companyId, systemKey: { in: keys } }, select: { id: true, systemKey: true } });
  if (found.length < keys.length) await ensureChartOfAccounts(tx, companyId);
  const accounts = await tx.account.findMany({ where: { companyId, systemKey: { in: keys } }, select: { id: true, systemKey: true } });
  const wip = accounts.find((a) => a.systemKey === ACCOUNT_KEYS.ROASTING_WIP);
  if (!wip || !accounts.some((a) => a.systemKey === ACCOUNT_KEYS.ABNORMAL_ROASTING_LOSS)) {
    throw new BusinessRuleError(
      'The roasting accounts could not be opened: account code 1260 (Roasting Work in Progress) or 6914 (Abnormal Roasting Loss) is already used by another account.',
    );
  }
  return { wipAccountId: wip.id };
}

/** The category roasting charges are filed under, opened on first use. */
async function ensureRoastingCategory(tx: Tx, companyId: string, wipAccountId: string) {
  const existing = await tx.expenseCategory.findFirst({
    where: { companyId, code: ROASTING_CHARGE_CATEGORY_CODE },
    select: { id: true, glAccountId: true, status: true },
  });
  if (existing) {
    if (existing.glAccountId !== wipAccountId || existing.status !== 'ACTIVE') {
      await tx.expenseCategory.update({ where: { id: existing.id }, data: { glAccountId: wipAccountId, status: 'ACTIVE', kind: 'GENERAL', capitaliseByDefault: false } });
    }
    return existing.id;
  }
  const created = await tx.expenseCategory.create({
    data: {
      companyId,
      code: ROASTING_CHARGE_CATEGORY_CODE,
      name: 'Roasting charges',
      description: 'Roasting bills and direct production charges. Part of the roasted coffee cost, through Roasting Work in Progress.',
      glAccountId: wipAccountId,
      kind: 'GENERAL',
      capitaliseByDefault: false,
    },
    select: { id: true },
  });
  return created.id;
}

/** The roasted item for a green item: reused when it exists, opened from the green item's own details when not. */
async function roastedItemFor(tx: Tx, companyId: string, greenItemId: string) {
  const existing = await tx.coffeeItem.findFirst({
    where: { companyId, greenItemId, form: 'ROASTED', status: 'ACTIVE' },
    orderBy: { createdAt: 'asc' },
    select: { id: true },
  });
  if (existing) return existing.id;
  const green = await tx.coffeeItem.findUniqueOrThrow({ where: { id: greenItemId } });
  let itemCode = `${green.itemCode}-R`;
  for (let n = 2; await tx.coffeeItem.findFirst({ where: { companyId, itemCode }, select: { id: true } }); n += 1) {
    itemCode = `${green.itemCode}-R${n}`;
  }
  const created = await tx.coffeeItem.create({
    data: {
      companyId,
      itemCode,
      itemName: `${green.itemName} — Roasted`,
      coffeeType: green.coffeeType,
      originCountry: green.originCountry,
      region: green.region,
      farmEstate: green.farmEstate,
      grade: green.grade,
      screenSize: green.screenSize,
      variety: green.variety,
      process: green.process,
      cropYear: green.cropYear,
      packagingType: green.packagingType,
      bagWeightKg: green.bagWeightKg,
      defaultUnit: green.defaultUnit,
      form: 'ROASTED',
      greenItemId: green.id,
      description: `Roasted from ${green.itemName} (${green.itemCode}).`,
    },
    select: { id: true },
  });
  return created.id;
}

/** The roasting bill: the price per KG × the green KG sent, to the four places every amount is kept at. */
export const roastingBillAmount = (ratePerKg: string | number | Decimal, inputKg: Decimal) => toMoney(inputKg.times(dec(ratePerKg)));

const money = (v: Decimal, currency: string) => `${currency} ${v.toFixed(2)}`;

// ---------------------------------------------------------------------------
// Send to the roaster
// ---------------------------------------------------------------------------

export async function sendToRoaster(params: {
  companyId: string;
  userId: string;
  greenBatchId: string;
  warehouseId: string;
  inputKg: string | number | Decimal;
  sentDate: Date;
  vendorId?: string | null;
  notes?: string | null;
}) {
  const inputKg = toQuantity(params.inputKg);
  if (!inputKg.greaterThan(0)) throw new BusinessRuleError('The batch quantity sent to the roaster must be more than zero.');

  return transaction(async (tx) => {
    const batch = await tx.batch.findFirst({
      where: { id: params.greenBatchId, companyId: params.companyId },
      select: { id: true, batchNumber: true, itemId: true, purchaseContractId: true, shipmentId: true, containerId: true, status: true, item: { select: { form: true, itemName: true } } },
    });
    if (!batch) throw new NotFoundError('Batch');
    if (batch.item.form !== 'GREEN' || !batch.purchaseContractId) {
      throw new BusinessRuleError(`Batch ${batch.batchNumber} is roasted coffee. Only green coffee is sent to the roaster.`);
    }
    if (batch.status !== 'ACTIVE') throw new BusinessRuleError(`Batch ${batch.batchNumber} is closed.`);
    const warehouse = await tx.warehouse.findFirst({ where: { id: params.warehouseId, companyId: params.companyId }, select: { id: true, name: true } });
    if (!warehouse) throw new NotFoundError('Warehouse');
    if (params.vendorId) {
      const vendor = await tx.vendor.findFirst({ where: { id: params.vendorId, companyId: params.companyId }, select: { id: true } });
      if (!vendor) throw new NotFoundError('Roaster (vendor)');
    }

    await lockBatch(tx, params.companyId, batch.id);
    // Never more than is there, whatever the company's negative-stock setting.
    const balance = await computeWarehouseBalance(tx, batch.id, warehouse.id);
    if (inputKg.greaterThan(balance.availableKg)) {
      throw new BusinessRuleError(
        `Batch ${batch.batchNumber} has only ${balance.availableKg.toFixed(2)} KG available in ${warehouse.name}; ${inputKg.toFixed(2)} KG cannot be sent to the roaster.`,
      );
    }

    await ensureRoastingAccounts(tx, params.companyId);
    const [costing] = await getBatchCostings({ companyId: params.companyId, batchIds: [batch.id] });
    if (!costing) throw new NotFoundError('Batch costing');
    const perKgLocal = dec(costing.landedPerKgLocal);
    const perKgUsd = dec(costing.landedPerKgUsd);
    const greenCostLocal = toMoney(inputKg.times(perKgLocal));
    const greenCostUsd = toMoney(inputKg.times(perKgUsd));

    const roastingNumber = await nextReference(tx, { companyId: params.companyId, docType: DOC_TYPES.ROASTING });
    const row = await tx.roastingBatch.create({
      data: {
        companyId: params.companyId,
        roastingNumber,
        status: 'IN_ROASTING',
        sentDate: params.sentDate,
        greenBatchId: batch.id,
        greenItemId: batch.itemId,
        warehouseId: warehouse.id,
        purchaseContractId: batch.purchaseContractId,
        vendorId: params.vendorId || null,
        inputKg,
        greenCostPerKgLocal: perKgLocal,
        greenCostPerKgUsd: perKgUsd,
        greenCostLocal,
        greenCostUsd,
        notes: params.notes?.trim() || null,
        createdById: params.userId,
      },
    });

    await recordMovement(tx, {
      companyId: params.companyId,
      batchId: batch.id,
      itemId: batch.itemId,
      warehouseId: warehouse.id,
      containerId: batch.containerId,
      shipmentId: batch.shipmentId,
      transactionType: 'ADJUSTMENT_OUT',
      quantityKg: inputKg.negated(),
      unitCost: perKgUsd,
      referenceType: REFERENCE_TYPE,
      referenceId: row.id,
      transactionDate: params.sentDate,
      notes: `${roastingNumber} — sent to the roaster`,
      createdById: params.userId,
    });

    if (greenCostLocal.greaterThan(0)) {
      const company = await getCompanyContext(tx, params.companyId);
      const rate = greenCostUsd.greaterThan(0) ? greenCostLocal.dividedBy(greenCostUsd) : dec(1);
      const common = {
        currency: company.localCurrency,
        amount: greenCostLocal,
        rateToUsd: company.localCurrency === 'USD' ? 1 : rate,
        bookedLocal: greenCostLocal,
        bookedUsd: greenCostUsd,
        shipmentId: batch.shipmentId,
        purchaseContractId: batch.purchaseContractId,
        batchId: batch.id,
        itemId: batch.itemId,
      };
      await postJournalEntry(tx, {
        companyId: params.companyId,
        entryDate: params.sentDate,
        description: `Roasting ${roastingNumber} — ${inputKg.toFixed(2)} KG of batch ${batch.batchNumber} sent to the roaster`,
        sourceType: 'ROASTING',
        sourceId: row.id,
        createdById: params.userId,
        localCurrency: company.localCurrency,
        rateLocalPerUsd: company.localCurrency === 'USD' ? 1 : rate,
        lines: [
          { ...common, accountKey: ACCOUNT_KEYS.ROASTING_WIP, direction: 'DEBIT', description: `${inputKg.toFixed(2)} KG green coffee at the roaster — ${roastingNumber}` },
          { ...common, accountKey: ACCOUNT_KEYS.INVENTORY, direction: 'CREDIT', description: `Batch ${batch.batchNumber} out of stock to the roaster` },
        ],
      });
    }

    await writeAudit(tx, {
      companyId: params.companyId,
      userId: params.userId,
      action: 'ROASTING_SENT',
      entityType: 'RoastingBatch',
      entityId: row.id,
      after: { roastingNumber, batch: batch.batchNumber, inputKg: inputKg.toString(), greenCostPerKgLocal: perKgLocal.toString(), greenCostLocal: greenCostLocal.toString() },
    });
    return row;
  }, 60_000);
}

// ---------------------------------------------------------------------------
// Complete: the roasted coffee comes back
// ---------------------------------------------------------------------------

/** The figures of a completion, worked out before anything is written (also what the form previews). */
export function roastingFigures(params: {
  inputKg: Decimal;
  lossKg: Decimal;
  abnormalLossKg: Decimal;
  greenCostPerKgLocal: Decimal;
  greenCostPerKgUsd: Decimal;
  /** The whole input at the green cost, as it left stock. */
  greenCostLocal: Decimal;
  greenCostUsd: Decimal;
  chargesLocal: Decimal;
  chargesUsd: Decimal;
}) {
  const { inputKg, lossKg, abnormalLossKg } = params;
  if (lossKg.isNegative()) throw new BusinessRuleError('The weight loss cannot be negative.');
  if (abnormalLossKg.isNegative()) throw new BusinessRuleError('The abnormal loss cannot be negative.');
  const totalLoss = lossKg.plus(abnormalLossKg);
  if (totalLoss.greaterThanOrEqualTo(inputKg)) {
    throw new BusinessRuleError(`The weight loss (${totalLoss.toFixed(2)} KG) must be less than the batch quantity (${inputKg.toFixed(2)} KG).`);
  }
  const outputKg = toQuantity(inputKg.minus(totalLoss));
  const lossPct = inputKg.greaterThan(0) ? totalLoss.dividedBy(inputKg).times(100) : dec(0);
  // The KG lost beyond normal leave at the green cost, as an expense of their own.
  const abnormalLossLocal = toMoney(abnormalLossKg.times(params.greenCostPerKgLocal));
  const abnormalLossUsd = toMoney(abnormalLossKg.times(params.greenCostPerKgUsd));
  // What stays in the roasted coffee: the green cost less the abnormal loss, to the cent of what left stock.
  const keptGreenLocal = toMoney(params.greenCostLocal.minus(abnormalLossLocal));
  const keptGreenUsd = toMoney(params.greenCostUsd.minus(abnormalLossUsd));
  const roastedCostLocal = toMoney(keptGreenLocal.plus(params.chargesLocal));
  const roastedCostUsd = toMoney(keptGreenUsd.plus(params.chargesUsd));
  return {
    outputKg,
    lossPct,
    abnormalLossLocal,
    abnormalLossUsd,
    roastedCostLocal,
    roastedCostUsd,
    roastedCostPerKgLocal: toUnitCost(roastedCostLocal.dividedBy(outputKg)),
    roastedCostPerKgUsd: toUnitCost(roastedCostUsd.dividedBy(outputKg)),
  };
}

export async function completeRoasting(params: {
  id: string;
  companyId: string;
  userId: string;
  completedDate: Date;
  /** Actual weight loss, normal: part of the roasted coffee's cost. */
  lossKg: string | number | Decimal;
  /** Loss beyond normal, reviewed: expensed on its own. Usually nil. */
  abnormalLossKg?: string | number | Decimal | null;
  /** Where the roasted coffee is received. Defaults to the warehouse the green coffee left. */
  warehouseId?: string | null;
  /** The roaster, where it was not chosen when the coffee was sent (or is another). */
  vendorId?: string | null;
  /** The roasting bill first, then any other direct production charges. */
  charges: RoastingChargeInput[];
  notes?: string | null;
  /** A correction: the roasted batch of the completion just undone keeps its number. */
  reuseBatchId?: string | null;
}) {
  const lossKg = toQuantity(params.lossKg);
  const abnormalLossKg = toQuantity(params.abnormalLossKg ?? 0);
  if (params.charges.filter((c) => c.ratePerKg != null).length > 1) throw new BusinessRuleError('Only the roasting bill is worked out from a rate per KG.');
  for (const c of params.charges) {
    if (!c.description?.trim()) throw new BusinessRuleError('Say what each charge is.');
    if (c.ratePerKg != null) {
      if (!dec(c.ratePerKg).greaterThan(0)) throw new BusinessRuleError(`${c.description}: the rate per KG must be more than zero.`);
    } else if (!dec(c.amount ?? 0).greaterThan(0)) throw new BusinessRuleError(`${c.description}: the amount must be more than zero.`);
    if (c.cashBankAccountId && c.vendorId) {
      throw new BusinessRuleError(`${c.description}: choose paid (cash or bank) or unpaid (owed to the roaster), not both.`);
    }
  }

  return transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM roasting_batches WHERE "id" = ${params.id} AND "companyId" = ${params.companyId} FOR UPDATE`;
    if (locked.length === 0) throw new NotFoundError('Roasting batch');
    const row = await tx.roastingBatch.findUniqueOrThrow({
      where: { id: params.id },
      include: { greenBatch: { select: { id: true, batchNumber: true, bagWeightKg: true, lot: { select: { lotNumber: true } } } } },
    });
    if (row.status !== 'IN_ROASTING') {
      throw new BusinessRuleError(`Roasting ${row.roastingNumber} is ${row.status === 'COMPLETED' ? 'already completed' : 'cancelled'}.`);
    }
    if (params.completedDate < row.sentDate) {
      throw new BusinessRuleError(`The receipt date cannot be before the coffee was sent to the roaster (${row.sentDate.toISOString().slice(0, 10)}).`);
    }
    const inputKg = dec(row.inputKg);
    // Checked before any charge is booked, so a wrong loss books nothing.
    roastingFigures({
      inputKg,
      lossKg,
      abnormalLossKg,
      greenCostPerKgLocal: dec(row.greenCostPerKgLocal),
      greenCostPerKgUsd: dec(row.greenCostPerKgUsd),
      greenCostLocal: dec(row.greenCostLocal),
      greenCostUsd: dec(row.greenCostUsd),
      chargesLocal: dec(0),
      chargesUsd: dec(0),
    });
    const warehouseId = params.warehouseId || row.warehouseId;
    const warehouse = await tx.warehouse.findFirst({ where: { id: warehouseId, companyId: params.companyId }, select: { id: true } });
    if (!warehouse) throw new NotFoundError('Warehouse');

    const roasterId = params.vendorId || row.vendorId || params.charges.find((c) => c.vendorId)?.vendorId || null;
    const roaster = roasterId ? await tx.vendor.findFirst({ where: { id: roasterId, companyId: params.companyId }, select: { id: true, vendorName: true } }) : null;
    if (roasterId && !roaster) throw new NotFoundError('Roaster');
    const rated = params.charges.find((c) => c.ratePerKg != null);
    if (rated && !roaster) throw new BusinessRuleError('Choose the roaster: the roasting bill is posted under their name.');

    const { wipAccountId } = await ensureRoastingAccounts(tx, params.companyId);
    const categoryId = await ensureRoastingCategory(tx, params.companyId, wipAccountId);
    const company = await getCompanyContext(tx, params.companyId);

    // The bill and the charges: each an expense into Work in Progress.
    let chargesLocal = dec(0);
    let chargesUsd = dec(0);
    for (const charge of params.charges) {
      const currency = charge.currency.toUpperCase();
      const rateToUsd = dec(charge.rateToUsd);
      const expense = await createExpenseIn(
        tx,
        {
          companyId: params.companyId,
          expenseDate: params.completedDate,
          expenseCategoryId: categoryId,
          kind: 'GENERAL',
          capitaliseToLandedCost: false,
          // The roasting bill is the roaster's, owed to them unless it was paid on the spot.
          vendorId: charge.vendorId || (charge === rated && !charge.cashBankAccountId ? roaster!.id : null),
          cashBankAccountId: charge.cashBankAccountId || null,
          paymentMethod: 'BANK_TRANSFER',
          currency,
          amount: (charge.ratePerKg != null ? roastingBillAmount(charge.ratePerKg, inputKg) : dec(charge.amount ?? 0)).toString(),
          rateToUsd: rateToUsd.toString(),
          rateLocalPerUsd: (currency === company.localCurrency.toUpperCase() ? rateToUsd : dec(charge.rateLocalPerUsd ?? rateToUsd)).toString(),
          reference: charge.reference?.trim() || null,
          description: [
            `${charge.description.trim()} — roasting ${row.roastingNumber}`,
            charge.ratePerKg != null ? `${inputKg.toFixed(2)} KG green × ${currency} ${dec(charge.ratePerKg).toFixed(2)}` : null,
            // A bill paid on the spot owes nobody, so its entry carries the roaster's name here.
            charge === rated && charge.cashBankAccountId ? roaster!.vendorName : null,
          ]
            .filter(Boolean)
            .join(' · '),
          roastingBatchId: row.id,
        },
        params.userId,
      );
      await postExpenseIn(tx, { id: expense.id, companyId: params.companyId, userId: params.userId });
      // What Work in Progress actually took, as the ledger booked it.
      const [wip] = await tx.$queryRaw<Array<{ local: string; usd: string }>>`
        SELECT COALESCE(SUM(jl."debitLocal" - jl."creditLocal"), 0)::text AS local, COALESCE(SUM(jl."debitUsd" - jl."creditUsd"), 0)::text AS usd
          FROM journal_lines jl JOIN journal_entries je ON je."id" = jl."journalEntryId"
         WHERE je."companyId" = ${params.companyId} AND je."sourceType" = 'EXPENSE' AND je."sourceId" = ${expense.id}
           AND je."status" = 'POSTED' AND jl."accountId" = ${wipAccountId}`;
      chargesLocal = chargesLocal.plus(dec(wip?.local ?? 0));
      chargesUsd = chargesUsd.plus(dec(wip?.usd ?? 0));
    }
    chargesLocal = toMoney(chargesLocal);
    chargesUsd = toMoney(chargesUsd);

    const figures = roastingFigures({
      inputKg,
      lossKg,
      abnormalLossKg,
      greenCostPerKgLocal: dec(row.greenCostPerKgLocal),
      greenCostPerKgUsd: dec(row.greenCostPerKgUsd),
      greenCostLocal: dec(row.greenCostLocal),
      greenCostUsd: dec(row.greenCostUsd),
      chargesLocal,
      chargesUsd,
    });

    // The roasted coffee: its own item, lot and batch, linked to the green.
    const roastedItemId = await roastedItemFor(tx, params.companyId, row.greenItemId);
    const reuse = params.reuseBatchId
      ? await tx.batch.findFirst({ where: { id: params.reuseBatchId, companyId: params.companyId, status: 'INACTIVE' }, select: { id: true, batchNumber: true, lotId: true } })
      : null;
    const earlier = reuse ? 0 : await tx.batch.count({ where: { companyId: params.companyId, batchNumber: { startsWith: row.roastingNumber } } });
    const batchNumber = reuse ? reuse.batchNumber : earlier === 0 ? row.roastingNumber : `${row.roastingNumber}-${earlier + 1}`;
    const lot = reuse
      ? { id: reuse.lotId }
      : await tx.lot.create({
          data: {
            companyId: params.companyId,
            lotNumber: batchNumber,
            itemId: roastedItemId,
            notes: `Roasted from batch ${row.greenBatch.batchNumber}, lot ${row.greenBatch.lot.lotNumber} — ${row.roastingNumber}.`,
          },
        });
    const batchData = {
      itemId: roastedItemId,
      lotId: lot.id,
      warehouseId: warehouse.id,
      orderedQuantityKg: figures.outputKg,
      bagWeightKg: row.greenBatch.bagWeightKg,
      unitCost: figures.roastedCostPerKgUsd,
      currency: 'USD',
      unitCostUsd: figures.roastedCostPerKgUsd,
      purchaseCostUsd: figures.roastedCostUsd,
      capitalisedCostUsd: 0,
      landedUnitCostUsd: figures.roastedCostPerKgUsd,
      producedCostLocal: figures.roastedCostLocal,
    };
    const roastedBatch = reuse
      ? await tx.batch.update({ where: { id: reuse.id }, data: { ...batchData, status: 'ACTIVE' } })
      : await tx.batch.create({ data: { companyId: params.companyId, batchNumber, ...batchData } });
    await recordMovement(tx, {
      companyId: params.companyId,
      batchId: roastedBatch.id,
      itemId: roastedItemId,
      warehouseId: warehouse.id,
      transactionType: 'ADJUSTMENT_IN',
      quantityKg: figures.outputKg,
      unitCost: figures.roastedCostPerKgUsd,
      referenceType: REFERENCE_TYPE,
      referenceId: row.id,
      transactionDate: params.completedDate,
      notes: `${row.roastingNumber} — roasted coffee received (${figures.outputKg.toFixed(2)} KG from ${inputKg.toFixed(2)} KG green)`,
      createdById: params.userId,
    });

    // Work in Progress cleared: green cost + charges into the roasted stock,
    // less any abnormal loss, which is expensed.
    const wipLocal = toMoney(dec(row.greenCostLocal).plus(chargesLocal));
    const wipUsd = toMoney(dec(row.greenCostUsd).plus(chargesUsd));
    if (wipLocal.greaterThan(0)) {
      const rate = wipUsd.greaterThan(0) ? wipLocal.dividedBy(wipUsd) : dec(1);
      const line = (accountKey: (typeof ACCOUNT_KEYS)[keyof typeof ACCOUNT_KEYS], direction: 'DEBIT' | 'CREDIT', local: Decimal, usd: Decimal, description: string, extra: Partial<JournalLineInput> = {}): JournalLineInput => ({
        accountKey,
        direction,
        currency: company.localCurrency,
        amount: local,
        rateToUsd: company.localCurrency === 'USD' ? 1 : usd.greaterThan(0) ? local.dividedBy(usd) : rate,
        bookedLocal: local,
        bookedUsd: usd,
        description,
        ...extra,
      });
      const lines: JournalLineInput[] = [
        line(ACCOUNT_KEYS.INVENTORY, 'DEBIT', figures.roastedCostLocal, figures.roastedCostUsd, `${figures.outputKg.toFixed(2)} KG roasted coffee, batch ${batchNumber}`, { batchId: roastedBatch.id, itemId: roastedItemId }),
        line(ACCOUNT_KEYS.ROASTING_WIP, 'CREDIT', wipLocal, wipUsd, `Roasting ${row.roastingNumber} completed`, { batchId: row.greenBatchId }),
      ];
      if (figures.abnormalLossLocal.greaterThan(0)) {
        lines.splice(1, 0, line(ACCOUNT_KEYS.ABNORMAL_ROASTING_LOSS, 'DEBIT', figures.abnormalLossLocal, figures.abnormalLossUsd, `${abnormalLossKg.toFixed(2)} KG abnormal roasting loss — ${row.roastingNumber}`, { batchId: row.greenBatchId, purchaseContractId: row.purchaseContractId }));
      }
      // Rounding: the debits equal the credit to the cent.
      const debitLocal = toMoney(sum(lines.filter((l) => l.direction === 'DEBIT').map((l) => dec(l.amount))));
      if (!debitLocal.equals(wipLocal)) {
        throw new BusinessRuleError(`Roasting ${row.roastingNumber}: the roasted value ${money(debitLocal, company.localCurrency)} does not equal Work in Progress ${money(wipLocal, company.localCurrency)}.`);
      }
      await postJournalEntry(tx, {
        companyId: params.companyId,
        entryDate: params.completedDate,
        description: `Roasting ${row.roastingNumber} completed — ${figures.outputKg.toFixed(2)} KG roasted from ${inputKg.toFixed(2)} KG green (loss ${figures.lossPct.toFixed(2)}%)`,
        sourceType: 'ROASTING',
        sourceId: `${row.id}:completion`,
        createdById: params.userId,
        localCurrency: company.localCurrency,
        rateLocalPerUsd: company.localCurrency === 'USD' ? 1 : rate,
        lines,
      });
    }

    const saved = await tx.roastingBatch.update({
      where: { id: row.id },
      data: {
        status: 'COMPLETED',
        completedDate: params.completedDate,
        lossKg,
        abnormalLossKg,
        outputKg: figures.outputKg,
        chargesLocal,
        chargesUsd,
        abnormalLossLocal: figures.abnormalLossLocal,
        abnormalLossUsd: figures.abnormalLossUsd,
        roastedCostLocal: figures.roastedCostLocal,
        roastedCostUsd: figures.roastedCostUsd,
        roastedCostPerKgLocal: figures.roastedCostPerKgLocal,
        roastedCostPerKgUsd: figures.roastedCostPerKgUsd,
        roastedItemId,
        roastedBatchId: roastedBatch.id,
        vendorId: roasterId,
        roastRatePerKg: rated?.ratePerKg != null ? dec(rated.ratePerKg) : null,
        roastRateCurrency: rated ? rated.currency.toUpperCase() : null,
        notes: params.notes?.trim() || row.notes,
      },
    });
    await writeAudit(tx, {
      companyId: params.companyId,
      userId: params.userId,
      action: 'ROASTING_COMPLETED',
      entityType: 'RoastingBatch',
      entityId: row.id,
      after: {
        roastingNumber: row.roastingNumber,
        inputKg: inputKg.toString(),
        lossKg: lossKg.toString(),
        abnormalLossKg: abnormalLossKg.toString(),
        outputKg: figures.outputKg.toString(),
        chargesLocal: chargesLocal.toString(),
        roastedCostLocal: figures.roastedCostLocal.toString(),
        roastedCostPerKgLocal: figures.roastedCostPerKgLocal.toString(),
        roastedBatch: batchNumber,
      },
    });
    return saved;
  }, 120_000);
}

// ---------------------------------------------------------------------------
// Cancel (still at the roaster) and undo a completion
// ---------------------------------------------------------------------------

/** Called off before completion: the green coffee comes back to stock and the entry is mirrored. */
export async function cancelRoasting(params: { id: string; companyId: string; userId: string; reason: string }) {
  const reason = params.reason.trim();
  if (!reason) throw new BusinessRuleError('Say why the roasting is being cancelled.');
  return transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM roasting_batches WHERE "id" = ${params.id} AND "companyId" = ${params.companyId} FOR UPDATE`;
    if (locked.length === 0) throw new NotFoundError('Roasting batch');
    const row = await tx.roastingBatch.findUniqueOrThrow({ where: { id: params.id } });
    if (row.status !== 'IN_ROASTING') {
      throw new BusinessRuleError(
        row.status === 'COMPLETED'
          ? `Roasting ${row.roastingNumber} is completed. Undo the completion first.`
          : `Roasting ${row.roastingNumber} is already cancelled.`,
      );
    }
    const batch = await lockBatch(tx, params.companyId, row.greenBatchId);
    await recordMovement(tx, {
      companyId: params.companyId,
      batchId: row.greenBatchId,
      itemId: batch.itemId,
      warehouseId: row.warehouseId,
      containerId: batch.containerId,
      shipmentId: batch.shipmentId,
      // Back on hand, without counting as coffee received a second time.
      transactionType: 'REVERSAL',
      quantityKg: dec(row.inputKg),
      referenceType: REFERENCE_TYPE,
      referenceId: row.id,
      transactionDate: new Date(),
      notes: `${row.roastingNumber} cancelled — ${reason}`,
      createdById: params.userId,
    });
    const entry = await tx.journalEntry.findFirst({
      where: { companyId: params.companyId, sourceType: 'ROASTING', sourceId: row.id, status: 'POSTED', isReversal: false, reversedBy: { is: null } },
      select: { id: true },
    });
    if (entry) {
      await reverseJournalEntry(tx, { companyId: params.companyId, sourceType: 'ROASTING', sourceId: row.id, entryId: entry.id, createdById: params.userId, entryDate: new Date(), reason });
    }
    const saved = await tx.roastingBatch.update({ where: { id: row.id }, data: { status: 'CANCELLED', cancelledAt: new Date(), cancelReason: reason } });
    await writeAudit(tx, {
      companyId: params.companyId,
      userId: params.userId,
      action: 'ROASTING_CANCELLED',
      entityType: 'RoastingBatch',
      entityId: row.id,
      before: { status: 'IN_ROASTING' },
      after: { status: 'CANCELLED', reason },
    });
    return saved;
  }, 60_000);
}

/**
 * Delete a roasting batch that never went ahead (client, 20 Dec): it is gone
 * from every list, the batch history and the journal, and no longer holds on
 * to its green batch, so that batch, its shipment or the roaster can be
 * changed or deleted. One still at the roaster is cancelled first, so its
 * green coffee is back in stock. A completed one is refused: undo the
 * completion first.
 *
 * What it erases always nets to nothing: the green coffee out and back, the
 * roasted coffee in and out after an undone completion, and each journal
 * entry with its reversal. The audit log keeps the record of what was there.
 */
export async function deleteRoasting(params: { id: string; companyId: string; userId: string; reason: string }) {
  const reason = params.reason.trim();
  if (!reason) throw new BusinessRuleError('Say why the roasting is being deleted.');
  return transaction(async (tx) => {
    const found = await tx.roastingBatch.findFirst({ where: { id: params.id, companyId: params.companyId }, select: { status: true, roastingNumber: true } });
    if (!found) throw new NotFoundError('Roasting batch');
    if (found.status === 'COMPLETED') throw new BusinessRuleError(`Roasting ${found.roastingNumber} is completed. Undo the completion first, then delete it.`);
    if (found.status === 'IN_ROASTING') await cancelRoasting(params);
    const row = await tx.roastingBatch.findUniqueOrThrow({ where: { id: params.id } });

    const entries = await tx.journalEntry.findMany({
      where: { companyId: params.companyId, sourceType: 'ROASTING', sourceId: { in: [row.id, `${row.id}:completion`] } },
      select: { id: true, entryNumber: true, entryDate: true, status: true, isReversal: true, reversalOfId: true },
    });
    // Every entry must be taken back by its reversal before the pair can go.
    const reversed = new Set(entries.filter((e) => e.reversalOfId).map((e) => e.reversalOfId));
    const open = entries.filter((e) => e.status === 'POSTED' && !e.isReversal && !reversed.has(e.id));
    if (open.length > 0) throw new BusinessRuleError(`Roasting ${row.roastingNumber} still has posted entries (${open.map((e) => e.entryNumber).join(', ')}).`);
    for (const e of entries) {
      // Erasing an entry in a closed period would change that period.
      if (e.status === 'POSTED') await assertPeriodOpen(tx, params.companyId, e.entryDate);
    }
    const charges = await tx.expense.findMany({ where: { roastingBatchId: row.id }, select: { id: true, expenseNumber: true, status: true } });
    const live = charges.filter((c) => c.status === 'POSTED' || c.status === 'DRAFT');
    if (live.length > 0) throw new BusinessRuleError(`Roasting ${row.roastingNumber} still has charges (${live.map((c) => c.expenseNumber).join(', ')}). Delete them first.`);

    const movements = await tx.inventoryTransaction.findMany({ where: { companyId: params.companyId, referenceType: REFERENCE_TYPE, referenceId: row.id }, select: { id: true, batchId: true, quantityKg: true } });
    const net = new Map<string, Decimal>();
    for (const m of movements) net.set(m.batchId, (net.get(m.batchId) ?? dec(0)).plus(m.quantityKg));
    if ([...net.values()].some((kg) => !kg.isZero())) throw new BusinessRuleError(`Roasting ${row.roastingNumber}'s coffee is not all back in stock, so it cannot be deleted.`);

    await tx.inventoryTransaction.deleteMany({ where: { id: { in: movements.map((m) => m.id) } } });
    // Reversals first: each points at the entry it took back.
    await tx.journalEntry.deleteMany({ where: { id: { in: entries.filter((e) => e.reversalOfId).map((e) => e.id) } } });
    await tx.journalEntry.deleteMany({ where: { id: { in: entries.filter((e) => !e.reversalOfId).map((e) => e.id) } } });
    // Reversed charges stay as reversed expenses, no longer tied to the batch.
    if (charges.length > 0) await tx.expense.updateMany({ where: { id: { in: charges.map((c) => c.id) } }, data: { roastingBatchId: null } });
    await tx.attachment.deleteMany({ where: { companyId: params.companyId, entityType: 'RoastingBatch', entityId: row.id } });
    await tx.roastingBatch.delete({ where: { id: row.id } });
    await writeAudit(tx, {
      companyId: params.companyId,
      userId: params.userId,
      action: 'ROASTING_DELETED',
      entityType: 'RoastingBatch',
      entityId: row.id,
      before: {
        roastingNumber: row.roastingNumber,
        status: row.status,
        greenBatchId: row.greenBatchId,
        warehouseId: row.warehouseId,
        inputKg: row.inputKg.toString(),
        sentDate: row.sentDate.toISOString().slice(0, 10),
        cancelReason: row.cancelReason,
        journalEntries: entries.map((e) => e.entryNumber),
        stockMovements: movements.length,
        charges: charges.map((c) => c.expenseNumber),
      },
      after: { reason },
    });
    return row;
  }, 120_000);
}

/**
 * Correct a roasting still at the roaster (client, 21 Dec: everything
 * editable): the batch, warehouse, KG, date, roaster and notes. The green
 * coffee goes back on the shelf and leaves again as corrected, with the
 * entry taken back and posted again under the same roasting number.
 */
export async function editRoastingDispatch(params: {
  id: string;
  companyId: string;
  userId: string;
  greenBatchId: string;
  warehouseId: string;
  inputKg: string | number | Decimal;
  sentDate: Date;
  vendorId?: string | null;
  notes?: string | null;
  reason?: string | null;
}) {
  const inputKg = toQuantity(params.inputKg);
  if (!inputKg.greaterThan(0)) throw new BusinessRuleError('The batch quantity sent to the roaster must be more than zero.');
  const reason = params.reason?.trim() || 'Corrected';
  return transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM roasting_batches WHERE "id" = ${params.id} AND "companyId" = ${params.companyId} FOR UPDATE`;
    if (locked.length === 0) throw new NotFoundError('Roasting batch');
    const row = await tx.roastingBatch.findUniqueOrThrow({ where: { id: params.id } });
    if (row.status !== 'IN_ROASTING') {
      throw new BusinessRuleError(
        row.status === 'COMPLETED'
          ? `Roasting ${row.roastingNumber} is completed: correct its completion, or undo the completion to change what was sent.`
          : `Roasting ${row.roastingNumber} is cancelled.`,
      );
    }

    // The coffee back where it came from, and the entry taken back.
    const old = await lockBatch(tx, params.companyId, row.greenBatchId);
    await recordMovement(tx, {
      companyId: params.companyId,
      batchId: row.greenBatchId,
      itemId: old.itemId,
      warehouseId: row.warehouseId,
      containerId: old.containerId,
      shipmentId: old.shipmentId,
      transactionType: 'REVERSAL',
      quantityKg: dec(row.inputKg),
      referenceType: REFERENCE_TYPE,
      referenceId: row.id,
      transactionDate: row.sentDate,
      notes: `${row.roastingNumber} corrected — ${reason}`,
      createdById: params.userId,
    });
    const entry = await tx.journalEntry.findFirst({
      where: { companyId: params.companyId, sourceType: 'ROASTING', sourceId: row.id, status: 'POSTED', isReversal: false, reversedBy: { is: null } },
      select: { id: true, entryDate: true },
    });
    if (entry) {
      await reverseJournalEntry(tx, { companyId: params.companyId, sourceType: 'ROASTING', sourceId: row.id, entryId: entry.id, createdById: params.userId, entryDate: entry.entryDate, reason });
    }

    // Sent again, as corrected.
    const batch = await tx.batch.findFirst({
      where: { id: params.greenBatchId, companyId: params.companyId },
      select: { id: true, batchNumber: true, itemId: true, purchaseContractId: true, shipmentId: true, containerId: true, status: true, item: { select: { form: true } } },
    });
    if (!batch) throw new NotFoundError('Batch');
    if (batch.item.form !== 'GREEN' || !batch.purchaseContractId) throw new BusinessRuleError(`Batch ${batch.batchNumber} is roasted coffee. Only green coffee is sent to the roaster.`);
    if (batch.status !== 'ACTIVE') throw new BusinessRuleError(`Batch ${batch.batchNumber} is closed.`);
    const warehouse = await tx.warehouse.findFirst({ where: { id: params.warehouseId, companyId: params.companyId }, select: { id: true, name: true } });
    if (!warehouse) throw new NotFoundError('Warehouse');
    if (params.vendorId) {
      const vendor = await tx.vendor.findFirst({ where: { id: params.vendorId, companyId: params.companyId }, select: { id: true } });
      if (!vendor) throw new NotFoundError('Roaster (vendor)');
    }
    await lockBatch(tx, params.companyId, batch.id);
    const balance = await computeWarehouseBalance(tx, batch.id, warehouse.id);
    if (inputKg.greaterThan(balance.availableKg)) {
      throw new BusinessRuleError(`Batch ${batch.batchNumber} has only ${balance.availableKg.toFixed(2)} KG available in ${warehouse.name}; ${inputKg.toFixed(2)} KG cannot be sent to the roaster.`);
    }
    const [costing] = await getBatchCostings({ companyId: params.companyId, batchIds: [batch.id] });
    if (!costing) throw new NotFoundError('Batch costing');
    const perKgLocal = dec(costing.landedPerKgLocal);
    const perKgUsd = dec(costing.landedPerKgUsd);
    const greenCostLocal = toMoney(inputKg.times(perKgLocal));
    const greenCostUsd = toMoney(inputKg.times(perKgUsd));
    const saved = await tx.roastingBatch.update({
      where: { id: row.id },
      data: {
        sentDate: params.sentDate,
        greenBatchId: batch.id,
        greenItemId: batch.itemId,
        warehouseId: warehouse.id,
        purchaseContractId: batch.purchaseContractId,
        vendorId: params.vendorId || null,
        inputKg,
        greenCostPerKgLocal: perKgLocal,
        greenCostPerKgUsd: perKgUsd,
        greenCostLocal,
        greenCostUsd,
        notes: params.notes?.trim() || null,
      },
    });
    await recordMovement(tx, {
      companyId: params.companyId,
      batchId: batch.id,
      itemId: batch.itemId,
      warehouseId: warehouse.id,
      containerId: batch.containerId,
      shipmentId: batch.shipmentId,
      transactionType: 'ADJUSTMENT_OUT',
      quantityKg: inputKg.negated(),
      unitCost: perKgUsd,
      referenceType: REFERENCE_TYPE,
      referenceId: row.id,
      transactionDate: params.sentDate,
      notes: `${row.roastingNumber} — sent to the roaster (corrected)`,
      createdById: params.userId,
    });
    if (greenCostLocal.greaterThan(0)) {
      const company = await getCompanyContext(tx, params.companyId);
      const rate = greenCostUsd.greaterThan(0) ? greenCostLocal.dividedBy(greenCostUsd) : dec(1);
      const common = {
        currency: company.localCurrency,
        amount: greenCostLocal,
        rateToUsd: company.localCurrency === 'USD' ? 1 : rate,
        bookedLocal: greenCostLocal,
        bookedUsd: greenCostUsd,
        shipmentId: batch.shipmentId,
        purchaseContractId: batch.purchaseContractId,
        batchId: batch.id,
        itemId: batch.itemId,
      };
      await postJournalEntry(tx, {
        companyId: params.companyId,
        entryDate: params.sentDate,
        description: `Roasting ${row.roastingNumber} — ${inputKg.toFixed(2)} KG of batch ${batch.batchNumber} sent to the roaster`,
        sourceType: 'ROASTING',
        sourceId: row.id,
        createdById: params.userId,
        localCurrency: company.localCurrency,
        rateLocalPerUsd: company.localCurrency === 'USD' ? 1 : rate,
        lines: [
          { ...common, accountKey: ACCOUNT_KEYS.ROASTING_WIP, direction: 'DEBIT', description: `${inputKg.toFixed(2)} KG green coffee at the roaster — ${row.roastingNumber}` },
          { ...common, accountKey: ACCOUNT_KEYS.INVENTORY, direction: 'CREDIT', description: `Batch ${batch.batchNumber} out of stock to the roaster` },
        ],
      });
    }
    await writeAudit(tx, {
      companyId: params.companyId,
      userId: params.userId,
      action: 'ROASTING_EDITED',
      entityType: 'RoastingBatch',
      entityId: row.id,
      before: { batch: old.batchNumber, warehouseId: row.warehouseId, inputKg: row.inputKg.toString(), sentDate: row.sentDate.toISOString().slice(0, 10), vendorId: row.vendorId },
      after: { batch: batch.batchNumber, warehouseId: warehouse.id, inputKg: inputKg.toString(), sentDate: params.sentDate.toISOString().slice(0, 10), vendorId: params.vendorId || null, reason },
    });
    return saved;
  }, 120_000);
}

/**
 * Correct a completed roasting: the date, loss, roaster and bill. The
 * completion is undone and done again with the corrected figures, the
 * roasted batch keeping its number. Only while the roasted coffee is
 * untouched (the undo's own rule): once some of it is sold or moved, its
 * cost is in those documents.
 */
export async function editRoastingCompletion(params: Parameters<typeof completeRoasting>[0] & { reason?: string | null }) {
  const reason = params.reason?.trim() || 'Completion corrected';
  return transaction(async (tx) => {
    const row = await tx.roastingBatch.findFirst({ where: { id: params.id, companyId: params.companyId }, select: { status: true, roastingNumber: true, roastedBatchId: true } });
    if (!row) throw new NotFoundError('Roasting batch');
    if (row.status !== 'COMPLETED') throw new BusinessRuleError(`Roasting ${row.roastingNumber} is not completed.`);
    await undoRoastingCompletion({ id: params.id, companyId: params.companyId, userId: params.userId, reason });
    return completeRoasting({ ...params, reuseBatchId: row.roastedBatchId });
  }, 180_000);
}

/**
 * A completion entered wrongly: the roasted coffee comes out of stock, the
 * charges and the completion entry are mirrored, and the batch is back at the
 * roaster to be completed again. Only while the roasted coffee is untouched —
 * nothing sold, moved, reserved or lost — and no charge has been paid through
 * a payment voucher.
 */
export async function undoRoastingCompletion(params: { id: string; companyId: string; userId: string; reason: string }) {
  const reason = params.reason.trim();
  if (!reason) throw new BusinessRuleError('Say why the completion is being undone.');
  return transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM roasting_batches WHERE "id" = ${params.id} AND "companyId" = ${params.companyId} FOR UPDATE`;
    if (locked.length === 0) throw new NotFoundError('Roasting batch');
    const row = await tx.roastingBatch.findUniqueOrThrow({ where: { id: params.id }, include: { charges: { where: { status: 'POSTED' }, select: { id: true, expenseNumber: true } } } });
    if (row.status !== 'COMPLETED' || !row.roastedBatchId) throw new BusinessRuleError(`Roasting ${row.roastingNumber} is not completed.`);

    const roasted = await lockBatch(tx, params.companyId, row.roastedBatchId);
    const movements = await tx.inventoryTransaction.findMany({ where: { batchId: row.roastedBatchId }, select: { referenceType: true, referenceId: true } });
    const others = movements.filter((m) => !(m.referenceType === REFERENCE_TYPE && m.referenceId === row.id));
    if (others.length > 0) {
      throw new BusinessRuleError(`The roasted coffee of ${row.roastingNumber} (batch ${roasted.batchNumber}) has already been sold, moved, blended or reserved, so the completion cannot be undone.`);
    }
    const paid = await tx.paymentAllocation.findFirst({
      where: { expenseId: { in: row.charges.map((c) => c.id) }, payment: { status: { in: ['DRAFT', 'POSTED'] } } },
      select: { expense: { select: { expenseNumber: true } } },
    });
    if (paid) {
      throw new BusinessRuleError(`Charge ${paid.expense?.expenseNumber ?? ''} of ${row.roastingNumber} has been paid by a payment voucher. Reverse the payment first.`);
    }

    // Roasted coffee out of stock, from the warehouse it was received into.
    const back = await tx.batch.findUniqueOrThrow({ where: { id: row.roastedBatchId }, select: { warehouseId: true, itemId: true } });
    const warehouseId = back.warehouseId ?? row.warehouseId;
    const balance = await computeWarehouseBalance(tx, row.roastedBatchId, warehouseId);
    if (balance.onHandKg.greaterThan(0)) {
      await recordMovement(tx, {
        companyId: params.companyId,
        batchId: row.roastedBatchId,
        itemId: back.itemId,
        warehouseId,
        transactionType: 'REVERSAL',
        quantityKg: balance.onHandKg.negated(),
        referenceType: REFERENCE_TYPE,
        referenceId: row.id,
        transactionDate: new Date(),
        notes: `${row.roastingNumber} completion undone — ${reason}`,
        createdById: params.userId,
      });
    }
    await tx.batch.update({
      where: { id: row.roastedBatchId },
      data: { status: 'INACTIVE', purchaseCostUsd: 0, landedUnitCostUsd: 0, unitCost: 0, unitCostUsd: 0, producedCostLocal: 0 },
    });

    const completion = await tx.journalEntry.findFirst({
      where: { companyId: params.companyId, sourceType: 'ROASTING', sourceId: `${row.id}:completion`, status: 'POSTED', isReversal: false, reversedBy: { is: null } },
      select: { id: true },
    });
    if (completion) {
      await reverseJournalEntry(tx, { companyId: params.companyId, sourceType: 'ROASTING', sourceId: `${row.id}:completion`, entryId: completion.id, createdById: params.userId, entryDate: new Date(), reason });
    }
    for (const charge of row.charges) {
      await reverseExpenseIn(tx, { id: charge.id, companyId: params.companyId, userId: params.userId, reason: `${row.roastingNumber} completion undone — ${reason}` });
    }

    const saved = await tx.roastingBatch.update({
      where: { id: row.id },
      data: {
        status: 'IN_ROASTING',
        completedDate: null,
        lossKg: null,
        abnormalLossKg: 0,
        outputKg: null,
        chargesLocal: 0,
        chargesUsd: 0,
        abnormalLossLocal: 0,
        abnormalLossUsd: 0,
        roastedCostLocal: null,
        roastedCostUsd: null,
        roastedCostPerKgLocal: null,
        roastedCostPerKgUsd: null,
        roastRatePerKg: null,
        roastRateCurrency: null,
        roastedBatchId: null,
      },
    });
    await writeAudit(tx, {
      companyId: params.companyId,
      userId: params.userId,
      action: 'ROASTING_COMPLETION_UNDONE',
      entityType: 'RoastingBatch',
      entityId: row.id,
      before: { status: 'COMPLETED', outputKg: row.outputKg?.toString(), roastedCostLocal: row.roastedCostLocal?.toString(), roastedBatch: roasted.batchNumber },
      after: { status: 'IN_ROASTING', reason },
    });
    return saved;
  }, 120_000);
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export type RoastingRow = {
  id: string;
  roastingNumber: string;
  status: 'IN_ROASTING' | 'COMPLETED' | 'CANCELLED';
  sentDate: Date;
  completedDate: Date | null;
  greenBatchId: string;
  greenBatchNumber: string;
  greenLotNumber: string;
  greenItemName: string;
  orderReference: string;
  purchaseContractId: string | null;
  /** The source shipment, for the link back. */
  shipmentId: string | null;
  warehouseName: string;
  vendorId: string | null;
  vendorName: string | null;
  /** The roaster's price per green KG, in its own currency, where the bill was worked out from one. */
  roastRatePerKg: Decimal | null;
  roastRateCurrency: string | null;
  createdAt: Date;
  inputKg: Decimal;
  lossKg: Decimal | null;
  abnormalLossKg: Decimal;
  outputKg: Decimal | null;
  lossPct: Decimal | null;
  greenCostPerKgLocal: Decimal;
  greenCostPerKgUsd: Decimal;
  greenCostLocal: Decimal;
  greenCostUsd: Decimal;
  chargesLocal: Decimal;
  chargesUsd: Decimal;
  abnormalLossLocal: Decimal;
  roastedCostLocal: Decimal | null;
  roastedCostUsd: Decimal | null;
  roastedCostPerKgLocal: Decimal | null;
  roastedCostPerKgUsd: Decimal | null;
  roastedItemName: string | null;
  roastedBatchId: string | null;
  roastedBatchNumber: string | null;
  /** The roasted coffee: sold so far, and left in stock now. */
  roastedSoldKg: Decimal;
  roastedOnHandKg: Decimal;
  notes: string | null;
  cancelReason: string | null;
  createdBy: string;
};

export async function listRoastings(params: { companyId: string; status?: 'IN_ROASTING' | 'COMPLETED' | 'CANCELLED'; greenBatchId?: string; purchaseContractId?: string; id?: string }): Promise<RoastingRow[]> {
  const rows = await prisma.roastingBatch.findMany({
    where: {
      companyId: params.companyId,
      ...(params.id ? { id: params.id } : {}),
      ...(params.status ? { status: params.status } : {}),
      ...(params.greenBatchId ? { greenBatchId: params.greenBatchId } : {}),
      ...(params.purchaseContractId ? { purchaseContractId: params.purchaseContractId } : {}),
    },
    orderBy: [{ sentDate: 'desc' }, { roastingNumber: 'desc' }],
    include: {
      greenBatch: { select: { batchNumber: true, shipmentId: true, lot: { select: { lotNumber: true } }, purchaseContract: { select: { contractReference: true } } } },
      greenItem: { select: { itemName: true } },
      roastedItem: { select: { itemName: true } },
      roastedBatch: { select: { batchNumber: true, soldQuantityKg: true, availableQuantityKg: true, balances: { select: { onHandKg: true } } } },
      warehouse: { select: { name: true } },
      vendor: { select: { vendorName: true } },
      createdBy: { select: { name: true } },
    },
  });
  return rows.map((r) => {
    const input = dec(r.inputKg);
    const lossKg = r.lossKg == null ? null : dec(r.lossKg);
    return {
      id: r.id,
      roastingNumber: r.roastingNumber,
      status: r.status,
      sentDate: r.sentDate,
      completedDate: r.completedDate,
      greenBatchId: r.greenBatchId,
      greenBatchNumber: r.greenBatch.batchNumber,
      greenLotNumber: r.greenBatch.lot.lotNumber,
      greenItemName: r.greenItem.itemName,
      orderReference: r.greenBatch.purchaseContract?.contractReference ?? '—',
      purchaseContractId: r.purchaseContractId,
      shipmentId: r.greenBatch.shipmentId,
      warehouseName: r.warehouse.name,
      vendorId: r.vendorId,
      vendorName: r.vendor?.vendorName ?? null,
      roastRatePerKg: r.roastRatePerKg == null ? null : dec(r.roastRatePerKg),
      roastRateCurrency: r.roastRateCurrency,
      createdAt: r.createdAt,
      inputKg: input,
      lossKg,
      abnormalLossKg: dec(r.abnormalLossKg),
      outputKg: r.outputKg == null ? null : dec(r.outputKg),
      lossPct: lossKg == null || input.isZero() ? null : lossKg.plus(r.abnormalLossKg).dividedBy(input).times(100),
      greenCostPerKgLocal: dec(r.greenCostPerKgLocal),
      greenCostPerKgUsd: dec(r.greenCostPerKgUsd),
      greenCostLocal: dec(r.greenCostLocal),
      greenCostUsd: dec(r.greenCostUsd),
      chargesLocal: dec(r.chargesLocal),
      chargesUsd: dec(r.chargesUsd),
      abnormalLossLocal: dec(r.abnormalLossLocal),
      roastedCostLocal: r.roastedCostLocal == null ? null : dec(r.roastedCostLocal),
      roastedCostUsd: r.roastedCostUsd == null ? null : dec(r.roastedCostUsd),
      roastedCostPerKgLocal: r.roastedCostPerKgLocal == null ? null : dec(r.roastedCostPerKgLocal),
      roastedCostPerKgUsd: r.roastedCostPerKgUsd == null ? null : dec(r.roastedCostPerKgUsd),
      roastedItemName: r.roastedItem?.itemName ?? null,
      roastedBatchId: r.roastedBatchId,
      roastedBatchNumber: r.roastedBatch?.batchNumber ?? null,
      roastedSoldKg: dec(r.roastedBatch?.soldQuantityKg ?? 0),
      roastedOnHandKg: sum((r.roastedBatch?.balances ?? []).map((b) => dec(b.onHandKg))),
      notes: r.notes,
      cancelReason: r.cancelReason,
      createdBy: r.createdBy.name,
    };
  });
}

export async function getRoasting(companyId: string, id: string) {
  const [row] = await listRoastings({ companyId, id });
  if (!row) return null;
  const charges = await prisma.expense.findMany({
    where: { companyId, roastingBatchId: id },
    orderBy: { createdAt: 'asc' },
    select: {
      id: true,
      expenseNumber: true,
      expenseDate: true,
      description: true,
      reference: true,
      currency: true,
      amount: true,
      rateToUsd: true,
      amountLocal: true,
      amountUsd: true,
      status: true,
      cashBankAccount: { select: { name: true } },
      vendor: { select: { id: true, vendorName: true } },
    },
  });
  const journal = await prisma.journalEntry.findMany({
    where: { companyId, sourceType: 'ROASTING', sourceId: { in: [id, `${id}:completion`] } },
    orderBy: { createdAt: 'asc' },
    select: { id: true, entryNumber: true, entryDate: true, description: true, isReversal: true },
  });
  const history = await prisma.auditLog.findMany({
    where: { companyId, entityType: 'RoastingBatch', entityId: id },
    orderBy: { createdAt: 'asc' },
    select: { id: true, action: true, createdAt: true, after: true, user: { select: { name: true } } },
  });
  return { ...row, charges, journal, history };
}

/**
 * Green stock that can go to the roaster: green batches with KG available,
 * per warehouse, at their landed cost per KG now.
 */
export async function getRoastableStock(companyId: string) {
  const balances = await prisma.inventoryBalance.findMany({
    where: { companyId, availableKg: { gt: 0 }, batch: { status: 'ACTIVE', purchaseContractId: { not: null }, item: { form: 'GREEN' } } },
    include: {
      batch: { select: { id: true, batchNumber: true, item: { select: { itemName: true } }, lot: { select: { lotNumber: true } }, purchaseContract: { select: { contractReference: true } } } },
      warehouse: { select: { id: true, name: true } },
    },
    orderBy: [{ batch: { batchNumber: 'asc' } }],
  });
  const costing = balances.length ? await getBatchCostingIndex({ companyId, batchIds: [...new Set(balances.map((b) => b.batchId))] }) : new Map();
  return balances.map((b) => ({
    batchId: b.batchId,
    warehouseId: b.warehouseId,
    batchNumber: b.batch.batchNumber,
    itemName: b.batch.item.itemName,
    lotNumber: b.batch.lot.lotNumber,
    reference: b.batch.purchaseContract?.contractReference ?? '—',
    warehouseName: b.warehouse.name,
    availableKg: dec(b.availableKg),
    perKgLocal: dec(costing.get(b.batchId)?.landedPerKgLocal ?? 0),
    perKgUsd: dec(costing.get(b.batchId)?.landedPerKgUsd ?? 0),
  }));
}

/**
 * The roasting figures the costing keeps in step with the ledger
 * (inventory-split.ts): green coffee at the roaster, and the KG lost beyond
 * normal, each at the green batch's landed cost now.
 */
export async function getRoastingCosting(companyId: string) {
  const rows = await prisma.roastingBatch.findMany({
    where: { companyId, status: { in: ['IN_ROASTING', 'COMPLETED'] } },
    select: { status: true, greenBatchId: true, inputKg: true, abnormalLossKg: true },
  });
  if (rows.length === 0) return { wipLocal: dec(0), abnormalLocal: dec(0) };
  const costing = await getBatchCostingIndex({ companyId, batchIds: [...new Set(rows.map((r) => r.greenBatchId))] });
  let wipLocal = dec(0);
  let abnormalLocal = dec(0);
  for (const r of rows) {
    const perKg = dec(costing.get(r.greenBatchId)?.landedPerKgLocal ?? 0);
    if (r.status === 'IN_ROASTING') wipLocal = wipLocal.plus(dec(r.inputKg).times(perKg));
    else abnormalLocal = abnormalLocal.plus(dec(r.abnormalLossKg).times(perKg));
  }
  return { wipLocal: toMoney(wipLocal), abnormalLocal: toMoney(abnormalLocal) };
}


export type ProductGrossProfit = { kg: Decimal; revenueLocal: Decimal; cogsLocal: Decimal; grossProfitLocal: Decimal };

/**
 * Sales, cost of sales and gross profit of green coffee and of roasted
 * coffee, apart (client spec: "show green coffee sales/COGS separately from
 * roasted coffee sales/COGS"). Line by line from the documents, each priced at
 * its own batch's cost: the roasted coffee at its roasting batch's cost, which
 * already holds the normal loss and the roasting charges — and a blend
 * (blending.ts) at its own, which holds its roasted coffees.
 */
export async function getGreenRoastedGrossProfit(params: { companyId: string; from?: Date; to?: Date }) {
  const { getCogsReport } = await import('@/lib/services/profitability');
  const lines = await getCogsReport(params);
  const empty = (): ProductGrossProfit => ({ kg: dec(0), revenueLocal: dec(0), cogsLocal: dec(0), grossProfitLocal: dec(0) });
  const out = { GREEN: empty(), ROASTED: empty(), BLEND: empty() };
  for (const l of lines) {
    const t = out[l.itemForm];
    t.kg = t.kg.plus(l.quantityKg);
    t.revenueLocal = t.revenueLocal.plus(l.revenueLocal);
    t.cogsLocal = t.cogsLocal.plus(l.cogsLocal);
  }
  for (const t of Object.values(out)) {
    t.revenueLocal = toMoney(t.revenueLocal);
    t.cogsLocal = toMoney(t.cogsLocal);
    t.grossProfitLocal = toMoney(t.revenueLocal.minus(t.cogsLocal));
  }
  return { green: out.GREEN, roasted: out.ROASTED, blended: out.BLEND };
}

/**
 * Green, roasted and blended coffee apart — stock, sales, cost and gross profit — from
 * the Stock on Hand report's own rows, so they always add up to its totals.
 * Null for a company that has never roasted: it has nothing to tell apart.
 */
export async function getGreenRoastedSplit(companyId: string, report?: ItemProfitReport) {
  const batches = await prisma.roastingBatch.findMany({
    where: { companyId, status: { in: ['IN_ROASTING', 'COMPLETED'] } },
    select: { status: true, inputKg: true },
  });
  if (batches.length === 0) return null;
  const { getItemProfitability } = await import('@/lib/services/item-profitability');
  const [items, madeItems, blends] = await Promise.all([
    report ? report.items : getItemProfitability({ companyId }).then((r) => r.items),
    prisma.coffeeItem.findMany({ where: { companyId, form: { not: 'GREEN' } }, select: { id: true, form: true } }),
    prisma.blendBatch.count({ where: { companyId } }),
  ]);
  const formOf = new Map(madeItems.map((i) => [i.id, i.form]));
  const side = (form: CoffeeForm) => {
    const mine = items.filter((i) => (formOf.get(i.itemId) ?? 'GREEN') === form);
    return {
      stockKg: sum(mine.map((i) => i.onHandKg)),
      stockValueLocal: toMoney(sum(mine.map((i) => i.stockValue.local))),
      soldKg: sum(mine.map((i) => i.soldKg)),
      revenueLocal: toMoney(sum(mine.map((i) => i.revenue.local))),
      cogsLocal: toMoney(sum(mine.map((i) => i.cogs.local))),
      profitLocal: toMoney(sum(mine.map((i) => i.grossProfit.local))),
    };
  };
  return { green: side('GREEN'), roasted: side('ROASTED'), blended: blends > 0 ? side('BLEND') : undefined, atRoasterKg: sum(batches.filter((b) => b.status === 'IN_ROASTING').map((b) => dec(b.inputKg))) };
}

/**
 * Green KG sent to the roaster, per purchase order (or per shipment): out of
 * the order's stock as roasted coffee, so its sales progress counts them as
 * cleared, never as sold. A cancelled roasting gave the coffee back.
 */
export async function getRoastedKgByOrder(companyId: string): Promise<Map<string, Decimal>> {
  const rows = await prisma.roastingBatch.groupBy({
    by: ['purchaseContractId'],
    where: { companyId, status: { in: ['IN_ROASTING', 'COMPLETED'] } },
    _sum: { inputKg: true },
  });
  return new Map(rows.filter((r) => r.purchaseContractId).map((r) => [r.purchaseContractId as string, dec(r._sum.inputKg ?? 0)]));
}

export async function getRoastedKgForShipments(companyId: string, shipmentIds: string[]): Promise<Decimal> {
  if (shipmentIds.length === 0) return dec(0);
  const r = await prisma.roastingBatch.aggregate({
    where: { companyId, status: { in: ['IN_ROASTING', 'COMPLETED'] }, greenBatch: { shipmentId: { in: shipmentIds } } },
    _sum: { inputKg: true },
  });
  return dec(r._sum.inputKg ?? 0);
}

/** One roasted batch under the shipment its green coffee came from: what it sold, cost and made. */
export type RoastedBatchResult = {
  roastingId: string;
  roastingNumber: string;
  contractId: string | null;
  reference: string;
  roastedBatchId: string;
  batchNumber: string;
  itemName: string;
  inputKg: Decimal;
  outputKg: Decimal;
  soldKg: Decimal;
  onHandKg: Decimal;
  /** KG that went on into blends (blending.ts), each costed and sold as itself. */
  blendedKg: Decimal;
  costPerKgLocal: Decimal;
  revenueLocal: Decimal;
  revenueUsd: Decimal;
  cogsLocal: Decimal;
  cogsUsd: Decimal;
  grossProfitLocal: Decimal;
  grossProfitUsd: Decimal;
  /** A loss beyond normal, expensed on its own when the coffee came back. Usually nil. */
  abnormalLossLocal: Decimal;
  abnormalLossUsd: Decimal;
  /** Gross profit less any abnormal loss. */
  profitLocal: Decimal;
  profitUsd: Decimal;
  marginPct: Decimal | null;
};

/**
 * Every roasted batch's sales, cost and profit, tied to the purchase order
 * its green coffee came from. The sales are the same invoice lines, at the
 * same batch cost, as every other profit report (`getCogsReport`).
 *
 * The green coffee a batch was made of left the order's stock at cost and is
 * inside the batch's cost here, so green profit + roasted profit is the
 * shipment's whole profit with nothing counted twice. With dates: the sales,
 * and the abnormal losses, of the period.
 */
export async function getRoastedBatchResults(params: { companyId: string; contractId?: string; from?: Date; to?: Date }): Promise<RoastedBatchResult[]> {
  const rows = await prisma.roastingBatch.findMany({
    where: { companyId: params.companyId, status: 'COMPLETED', roastedBatchId: { not: null }, ...(params.contractId ? { purchaseContractId: params.contractId } : {}) },
    orderBy: [{ completedDate: 'asc' }, { roastingNumber: 'asc' }],
    select: {
      id: true, roastingNumber: true, purchaseContractId: true, completedDate: true, greenBatchId: true, inputKg: true, outputKg: true, abnormalLossKg: true, roastedBatchId: true,
      roastedItem: { select: { itemName: true } },
      roastedBatch: { select: { batchNumber: true, balances: { select: { onHandKg: true } } } },
      greenBatch: { select: { purchaseContract: { select: { contractReference: true } } } },
    },
  });
  if (rows.length === 0) return [];
  const [{ getCogsReport }, { getReportUsdRate, reportUsd }] = await Promise.all([import('@/lib/services/profitability'), import('@/lib/services/management-fx')]);
  const { getBlendedKgByBatch } = await import('@/lib/services/blending');
  const [lines, blended, usdRate, costing] = await Promise.all([
    getCogsReport({ companyId: params.companyId, from: params.from, to: params.to }),
    getBlendedKgByBatch(params.companyId, rows.map((r) => r.roastedBatchId!)),
    getReportUsdRate(params.companyId),
    getBatchCostingIndex({ companyId: params.companyId, batchIds: [...new Set(rows.flatMap((r) => [r.roastedBatchId!, r.greenBatchId]))] }),
  ]);
  return rows.map((r) => {
    const mine = lines.filter((l) => l.batchId === r.roastedBatchId);
    const total = (pick: (l: (typeof mine)[number]) => Decimal) => toMoney(sum(mine.map(pick)));
    const revenueLocal = total((l) => l.revenueLocal);
    const cogsLocal = total((l) => l.cogsLocal);
    const grossProfitLocal = toMoney(revenueLocal.minus(cogsLocal));
    const revenueUsd = reportUsd(revenueLocal, total((l) => l.revenueUsd), usdRate);
    const cogsUsd = reportUsd(cogsLocal, total((l) => l.cogsUsd), usdRate);
    const inPeriod = (!params.from || r.completedDate! >= params.from) && (!params.to || r.completedDate! <= params.to);
    const green = costing.get(r.greenBatchId);
    const lost = inPeriod ? dec(r.abnormalLossKg) : dec(0);
    const abnormalLossLocal = toMoney(lost.times(green?.landedPerKgLocal ?? 0));
    const abnormalLossUsd = reportUsd(abnormalLossLocal, toMoney(lost.times(green?.landedPerKgUsd ?? 0)), usdRate);
    const grossProfitUsd = reportUsd(grossProfitLocal, toMoney(revenueUsd.minus(cogsUsd)), usdRate);
    return {
      roastingId: r.id,
      roastingNumber: r.roastingNumber,
      contractId: r.purchaseContractId,
      reference: r.greenBatch.purchaseContract?.contractReference ?? '—',
      roastedBatchId: r.roastedBatchId!,
      batchNumber: r.roastedBatch!.batchNumber,
      itemName: r.roastedItem?.itemName ?? '—',
      inputKg: dec(r.inputKg),
      outputKg: dec(r.outputKg ?? 0),
      soldKg: sum(mine.map((l) => l.quantityKg)),
      onHandKg: sum(r.roastedBatch!.balances.map((b) => dec(b.onHandKg))),
      blendedKg: blended.get(r.roastedBatchId!) ?? dec(0),
      costPerKgLocal: dec(costing.get(r.roastedBatchId!)?.landedPerKgLocal ?? 0),
      revenueLocal,
      revenueUsd,
      cogsLocal,
      cogsUsd,
      grossProfitLocal,
      grossProfitUsd,
      abnormalLossLocal,
      abnormalLossUsd,
      profitLocal: toMoney(grossProfitLocal.minus(abnormalLossLocal)),
      profitUsd: reportUsd(grossProfitLocal.minus(abnormalLossLocal), toMoney(grossProfitUsd.minus(abnormalLossUsd)), usdRate),
      marginPct: revenueLocal.isZero() ? null : grossProfitLocal.dividedBy(revenueLocal).times(100),
    };
  });
}
