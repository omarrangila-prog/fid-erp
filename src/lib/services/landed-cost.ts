import type { Tx } from '@/lib/db';
import type { CostAllocationMethod } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getExpenseSettlements, type ExpensePaymentStatus } from '@/lib/services/expense-settlement';
import { batchLandedLocal, getCapitalisedRates, getOrderFxTransactions, summariseFx } from '@/lib/services/shipment-fx';
import { getOrderLossCosts, keptPerKgLocal } from '@/lib/services/shipment-loss';
import { getShipmentProfitability } from '@/lib/services/profitability';
import { Decimal, dec, toMoney, toRate, toUnitCost, allocateProportionally, sum, toQuantity, convertFromUsd, KG_PER_MT } from '@/lib/money';
import { effectiveLocalRate } from '@/lib/purchase-fx';
import { orderUsd } from '@/lib/management-usd';
import { BusinessRuleError } from '@/lib/errors';
import { lockBatch } from '@/lib/services/inventory';

/**
 * Landed cost engine.
 *
 * The cost of a kilogram of coffee is not what the supplier charged for it. It
 * is the goods value plus every direct cost of getting it to the warehouse:
 * ocean freight, insurance, customs, clearing, port charges, inland transport,
 * documentation, labour, inspection. Those costs arrive weeks after the
 * purchase, so landed cost has to be applied retroactively.
 *
 *   landed cost per KG = (goods value + capitalised costs) / ordered KG
 *
 * Two things happen when a direct cost is capitalised against a job:
 *
 *   1. The cost is spread across the job's batches in proportion to quantity,
 *      raising each batch's landed unit cost. Coffee still in stock is now
 *      carried at the higher value, which is what the Balance Sheet should show.
 *
 *   2. For coffee already sold, the extra cost belongs in cost of goods sold,
 *      not in inventory. That portion is "trued up": moved straight from
 *      inventory to COGS, and written back onto the sales invoice lines that
 *      sold the coffee, so the general ledger and every margin report keep
 *      agreeing with each other.
 *
 * Without step 2 a late freight invoice would inflate the inventory asset for
 * coffee that had already left the warehouse.
 */

export type LandedCostAllocation = {
  batchId: string;
  batchNumber: string;
  allocatedUsd: Decimal;
  /** Portion relating to already-sold coffee, moved to cost of goods sold. */
  trueUpUsd: Decimal;
  /** Portion capitalised into coffee sitting in a warehouse. */
  capitalisedUsd: Decimal;
  /** Portion capitalised into coffee still on the water. */
  inTransitUsd: Decimal;
  newLandedUnitCostUsd: Decimal;
};

export type LandedCostResult = {
  allocations: LandedCostAllocation[];
  totalAllocatedUsd: Decimal;
  totalTrueUpUsd: Decimal;
  /** Into the Inventory account: the share of coffee that has landed. */
  totalCapitalisedUsd: Decimal;
  /** Into Inventory In Transit: the share of coffee not yet received. */
  totalInTransitUsd: Decimal;
  /** True when none of the job's coffee has landed in a warehouse yet. */
  allInTransit: boolean;
};

/**
 * Spreads `amountUsd` across the batches of one job and updates their landed
 * cost. Pass a negative amount to unwind a reversed expense.
 */
export async function applyLandedCost(
  tx: Tx,
  params: {
    companyId: string;
    shipmentId: string;
    amountUsd: Decimal | string | number;
    reference: string;
    /** Spread across this container's batches only. */
    containerId?: string | null;
    /** Put the whole amount on this one batch. */
    batchId?: string | null;
    /** How a cost for the whole order is shared between its coffees. */
    method?: CostAllocationMethod;
    /**
     * Exactly these amounts on exactly these batches — how a recorded cost is
     * taken back. Given, it replaces the method and the batch search.
     */
    splits?: Array<{ batchId: string; amountUsd: Decimal }>;
  },
): Promise<LandedCostResult> {
  const amountUsd = toMoney(params.amountUsd);

  /*
   * A common cost belongs to the whole order.
   *
   * One purchase order now holds one shipment per container, so "the
   * shipment" a clearing invoice is booked against is one of several that
   * sailed under the same contract. The client's costing rule is that local
   * charges belong to the job as a whole and are divided between its
   * item/container lines — and the job, to them, is the order. So unless a
   * container or a batch is named, the cost is spread across every line of
   * every shipment on the order, not only the one it happened to be filed
   * under. Name the container and it stays on that container.
   */
  const anchor = await tx.shipment.findFirst({
    where: { id: params.shipmentId, companyId: params.companyId },
    select: { purchaseContractId: true },
  });
  if (!anchor) throw new BusinessRuleError('That shipment does not exist in this company.');

  // A named container or batch is specific enough on its own; the order is
  // the boundary either way, so a container from another order cannot be hit.
  const batches = await tx.batch.findMany({
    where: params.splits
      ? { companyId: params.companyId, id: { in: params.splits.map((s) => s.batchId) } }
      : {
          companyId: params.companyId,
          purchaseContractId: anchor.purchaseContractId,
          status: 'ACTIVE',
          ...(params.batchId ? { id: params.batchId } : {}),
          ...(params.containerId && !params.batchId ? { containerId: params.containerId } : {}),
        },
    select: {
      id: true,
      batchNumber: true,
      orderedQuantityKg: true,
      receivedQuantityKg: true,
      soldQuantityKg: true,
      purchaseCostUsd: true,
      capitalisedCostUsd: true,
    },
    orderBy: { batchNumber: 'asc' },
  });

  if (batches.length === 0) {
    if (params.batchId) {
      throw new BusinessRuleError('That batch is not on this shipment, so the cost cannot be capitalised against it.');
    }
    if (params.containerId) {
      throw new BusinessRuleError(
        'This container has no coffee batches on this shipment, so the cost cannot be capitalised against it.',
      );
    }
    throw new BusinessRuleError(
      'This job has no coffee batches, so a direct shipment cost cannot be capitalised against it.',
    );
  }

  for (const id of [...batches.map((b) => b.id)].sort()) {
    await lockBatch(tx, params.companyId, id);
  }

  const locked = await tx.batch.findMany({
    where: { id: { in: batches.map((b) => b.id) } },
    select: {
      id: true,
      batchNumber: true,
      containerId: true,
      shipmentId: true,
      itemId: true,
      orderedQuantityKg: true,
      receivedQuantityKg: true,
      soldQuantityKg: true,
      purchaseCostUsd: true,
      capitalisedCostUsd: true,
      purchaseContractId: true,
      purchaseContractLineId: true,
    },
    orderBy: { batchNumber: 'asc' },
  });

  const totalOrdered = sum(locked.map((b) => dec(b.orderedQuantityKg)));
  if (totalOrdered.lessThanOrEqualTo(0)) {
    throw new BusinessRuleError('This job has no ordered quantity to spread the cost over.');
  }

  /*
   * A shared shipment cost is divided between the lines, not between the
   * kilograms.
   *
   * The client's own costing splits the common charges equally across the
   * coffees on the order — two coffees, half each — and only then divides
   * each coffee's share by the kilograms in it. Two containers of the same
   * coffee are one line for this purpose: the coffee takes its half and the
   * two boxes share it by weight. Spreading by weight across the order
   * instead quietly charged the heavier coffee more for work that was done
   * once per consignment, and the client said no to that.
   */
  const split: Decimal[] = locked.map(() => dec(0));
  const method = params.method ?? 'PER_ITEM';

  if (params.splits) {
    // A recorded cost coming back off: exactly what it put on each batch.
    const recorded = new Map(params.splits.map((s) => [s.batchId, toMoney(s.amountUsd)]));
    locked.forEach((batch, index) => {
      split[index] = recorded.get(batch.id) ?? dec(0);
    });
  } else if (method === 'BY_WEIGHT' || method === 'BY_VALUE') {
    /*
     * The two other ways the client may choose, cost by cost: in proportion
     * to kilograms across every container, or to what each container's
     * coffee cost. Value falls back to weight when the order carries no price.
     */
    const values = locked.map((b) => dec(b.purchaseCostUsd));
    const byValue = method === 'BY_VALUE' && sum(values).greaterThan(0);
    const weights = byValue ? values : locked.map((b) => dec(b.orderedQuantityKg));
    allocateProportionally(amountUsd, weights).forEach((share, index) => {
      split[index] = share;
    });
  } else if (method === 'PER_CONTAINER') {
    /*
     * An equal share per container, whatever is in it.
     *
     * Unloading a box, inspecting it, paying for it to sit on the quay: the
     * work is done once per container, so each container bears one share. A
     * coffee's own total is then the sum of its containers' shares — three
     * containers of one coffee carry three shares, not the same share as a
     * coffee that arrived in one. A batch with no container of its own (an
     * older consignment entered before containers were recorded) counts as
     * one unit, so nothing is silently left uncosted.
     */
    // A box not yet numbered is still one box: coffees the order put in the
    // same container share its one share.
    const lineIds = locked.map((b) => b.purchaseContractLineId).filter((id): id is string => Boolean(id));
    const slotOf = new Map(
      (lineIds.length ? await tx.purchaseContractLine.findMany({ where: { id: { in: lineIds } }, select: { id: true, containerSlot: true } }) : []).map((l) => [l.id, l.containerSlot]),
    );
    const unitOf = (b: { id: string; containerId: string | null; purchaseContractId: string | null; purchaseContractLineId: string | null }) => {
      const slot = b.purchaseContractLineId ? slotOf.get(b.purchaseContractLineId) : null;
      return b.containerId ?? (slot != null ? `slot:${b.purchaseContractId}:${slot}` : `batch:${b.id}`);
    };
    const units: string[] = [];
    for (const batch of locked) {
      const unit = unitOf(batch);
      if (!units.includes(unit)) units.push(unit);
    }

    const perUnit = allocateProportionally(amountUsd, units.map(() => dec(1)));

    units.forEach((unit, unitIndex) => {
      // More than one batch can share a container; they split its share by
      // weight, falling back to an equal split when no weight is recorded.
      const members = locked
        .map((batch, index) => ({ batch, index }))
        .filter(({ batch }) => unitOf(batch) === unit);
      const weights = members.map(({ batch }) => dec(batch.orderedQuantityKg));
      const basis = sum(weights).greaterThan(0) ? weights : members.map(() => dec(1));
      const withinUnit = allocateProportionally(perUnit[unitIndex], basis);
      members.forEach(({ index }, memberIndex) => {
        split[index] = withinUnit[memberIndex];
      });
    });
  } else {
    const lineKeyOf = (b: { itemId: string }) => b.itemId;
    const lineKeys: string[] = [];
    for (const batch of locked) {
      const key = lineKeyOf(batch);
      if (!lineKeys.includes(key)) lineKeys.push(key);
    }

    // Equal shares between the lines, to the cent, with any remainder landing
    // on the first — allocateProportionally already distributes that way.
    const perLine = allocateProportionally(amountUsd, lineKeys.map(() => dec(1)));

    lineKeys.forEach((key, lineIndex) => {
      const members = locked
        .map((batch, index) => ({ batch, index }))
        .filter(({ batch }) => lineKeyOf(batch) === key);
      const withinLine = allocateProportionally(
        perLine[lineIndex],
        members.map(({ batch }) => dec(batch.orderedQuantityKg)),
      );
      members.forEach(({ index }, memberIndex) => {
        split[index] = withinLine[memberIndex];
      });
    });
  }
  const allocations: LandedCostAllocation[] = [];

  for (let i = 0; i < locked.length; i += 1) {
    const batch = locked[i];
    const allocatedUsd = split[i];
    if (allocatedUsd.isZero()) continue;

    const orderedKg = dec(batch.orderedQuantityKg);
    const receivedKg = dec(batch.receivedQuantityKg);
    /*
     * How much of this batch has been sold *by a document that can carry the
     * cost*.
     *
     * The true-up is written onto the sales invoice lines that sold the
     * coffee, so it can only be as large as those lines. Taking the quantity
     * from the batch's own cache instead let the general ledger move more
     * into cost of sales than any invoice absorbed, and the difference sat in
     * COGS with nothing behind it — the ledger and the margin reports then
     * disagreed for ever. Whatever the documents cannot carry stays in
     * inventory, where the coffee still is.
     */
    const soldKg = Decimal.min(await documentSoldKg(tx, params.companyId, batch.id), dec(batch.soldQuantityKg));

    // Three destinations, in proportion to kilograms: what has been sold goes
    // to cost of sales, what is still on the water stays in transit, and the
    // rest is the coffee on the shelf. A cost booked while only some
    // containers have landed must not value the shelf at what the whole
    // shipment cost — the receipt of the remaining containers moves their
    // share across when they arrive.
    const trueUpUsd = toMoney(allocatedUsd.times(soldKg).dividedBy(orderedKg));
    const inTransitKg = Decimal.max(orderedKg.minus(receivedKg), 0);
    const inTransitUsd = toMoney(allocatedUsd.times(inTransitKg).dividedBy(orderedKg));
    const capitalisedUsd = toMoney(allocatedUsd.minus(trueUpUsd).minus(inTransitUsd));

    const newCapitalisedTotal = toMoney(dec(batch.capitalisedCostUsd).plus(allocatedUsd));
    const newLandedUnitCostUsd = toUnitCost(
      dec(batch.purchaseCostUsd).plus(newCapitalisedTotal).dividedBy(orderedKg),
    );

    await tx.batch.update({
      where: { id: batch.id },
      data: {
        capitalisedCostUsd: newCapitalisedTotal,
        landedUnitCostUsd: newLandedUnitCostUsd,
      },
    });

    allocations.push({
      batchId: batch.id,
      batchNumber: batch.batchNumber,
      allocatedUsd,
      trueUpUsd,
      capitalisedUsd,
      inTransitUsd,
      newLandedUnitCostUsd,
    });

    if (!trueUpUsd.isZero()) {
      await restateSoldCost(tx, {
        companyId: params.companyId,
        batchId: batch.id,
        trueUpUsd,
      });
    }
  }

  await refreshRoastedCosts(tx, allocations.map((a) => a.batchId));

  return {
    allocations,
    totalAllocatedUsd: toMoney(sum(allocations.map((a) => a.allocatedUsd))),
    totalTrueUpUsd: toMoney(sum(allocations.map((a) => a.trueUpUsd))),
    totalCapitalisedUsd: toMoney(sum(allocations.map((a) => a.capitalisedUsd))),
    totalInTransitUsd: toMoney(sum(allocations.map((a) => a.inTransitUsd))),
    allInTransit: batches.every((b) => dec(b.receivedQuantityKg).lessThanOrEqualTo(0)),
  };
}

/**
 * The net quantity of a batch sold by posted documents: invoices less credit
 * notes. This is the only quantity whose cost can be restated, because the
 * restatement is written onto those documents.
 */
export async function documentSoldKg(tx: Tx, companyId: string, batchId: string): Promise<Decimal> {
  const [invoiced, credited] = await Promise.all([
    tx.salesInvoiceLine.aggregate({
      where: { batchId, salesInvoice: { companyId, status: 'POSTED' } },
      _sum: { quantityKg: true },
    }),
    tx.creditNoteLine.aggregate({
      where: { batchId, creditNote: { companyId, status: 'POSTED', type: 'CUSTOMER' } },
      _sum: { quantityKg: true },
    }),
  ]);
  return Decimal.max(dec(invoiced._sum.quantityKg ?? 0).minus(dec(credited._sum.quantityKg ?? 0)), 0);
}

/**
 * Pushes a batch's true-up into the documents that sold the coffee.
 *
 * The general ledger gets the true-up as one journal line, but every margin
 * figure in the system is read from the cost stored on the sales invoice line
 * — profit by customer, by item, by container, and the company summary that
 * the P&L is cross-checked against. Leaving those at the cost frozen at
 * posting time makes a late freight invoice raise cost of goods sold in the
 * ledger while gross profit in the reports stays where it was.
 *
 * The share is spread over what actually stayed sold: invoice lines add to the
 * basis, returns on a customer credit note take away from it, which is the
 * same net quantity the true-up itself was calculated from. Restating the
 * credit note too keeps a return valued at the same rate as the sale it
 * reverses.
 *
 * Costs move, prices do not. Nothing the customer sees is touched.
 */
export async function restateSoldCost(
  tx: Tx,
  params: { companyId: string; batchId: string; trueUpUsd: Decimal },
): Promise<void> {
  const [invoiceLines, creditLines] = await Promise.all([
    tx.salesInvoiceLine.findMany({
      where: { batchId: params.batchId, salesInvoice: { companyId: params.companyId, status: 'POSTED' } },
      select: { id: true, salesInvoiceId: true, quantityKg: true, costTotalUsd: true },
      orderBy: { id: 'asc' },
    }),
    tx.creditNoteLine.findMany({
      where: {
        batchId: params.batchId,
        creditNote: { companyId: params.companyId, status: 'POSTED', type: 'CUSTOMER' },
      },
      select: { id: true, creditNoteId: true, quantityKg: true, costTotalUsd: true },
      orderBy: { id: 'asc' },
    }),
  ]);

  if (invoiceLines.length === 0) return;

  const weights = [
    ...invoiceLines.map((line) => dec(line.quantityKg)),
    ...creditLines.map((line) => dec(line.quantityKg).negated()),
  ];

  // The net sold quantity is what the true-up was derived from. If it has gone
  // to nothing there is no sale left to carry the cost, so leave the documents
  // alone rather than inventing a rate.
  if (sum(weights).lessThanOrEqualTo(0)) return;

  const shares = allocateProportionally(params.trueUpUsd, weights);
  const invoiceTotals = new Map<string, Decimal>();
  const creditTotals = new Map<string, Decimal>();

  /*
   * Every line at once, and every document at once.
   *
   * These used to run a statement per invoice line and then a read and a
   * write per invoice. A cost spread over eight sold lines was twenty-four
   * round trips, and with the database on another continent that alone is
   * most of a transaction's life. Restating a cost is arithmetic the database
   * can do in one pass, so it does.
   */
  const lineCosts: Array<[string, string, string | null]> = [];
  for (let i = 0; i < invoiceLines.length; i += 1) {
    const line = invoiceLines[i];
    const share = shares[i];
    if (share.isZero()) continue;

    const quantityKg = dec(line.quantityKg);
    const costTotalUsd = toMoney(dec(line.costTotalUsd).plus(share));
    lineCosts.push([
      line.id,
      costTotalUsd.toString(),
      quantityKg.greaterThan(0) ? toUnitCost(costTotalUsd.dividedBy(quantityKg)).toString() : null,
    ]);

    invoiceTotals.set(
      line.salesInvoiceId,
      (invoiceTotals.get(line.salesInvoiceId) ?? new Decimal(0)).plus(share),
    );
  }

  const creditCosts: Array<[string, string]> = [];
  for (let i = 0; i < creditLines.length; i += 1) {
    const line = creditLines[i];
    // The weight was negated so the basis nets out; the credit note's own cost
    // still moves in the same direction as the sale it reverses.
    const share = shares[invoiceLines.length + i].negated();
    if (share.isZero()) continue;

    creditCosts.push([line.id, toMoney(dec(line.costTotalUsd).plus(share)).toString()]);
    creditTotals.set(line.creditNoteId, (creditTotals.get(line.creditNoteId) ?? new Decimal(0)).plus(share));
  }

  if (lineCosts.length > 0) {
    const values = lineCosts
      .map((_, i) => `($${i * 3 + 1}, $${i * 3 + 2}::numeric, $${i * 3 + 3}::numeric)`)
      .join(', ');
    await tx.$executeRawUnsafe(
      `UPDATE "sales_invoice_lines" AS l
         SET "costTotalUsd" = v.cost,
             "unitCostUsd" = COALESCE(v.unit, l."unitCostUsd")
       FROM (VALUES ${values}) AS v(id, cost, unit)
       WHERE l."id" = v.id`,
      ...lineCosts.flat(),
    );
  }

  if (creditCosts.length > 0) {
    const values = creditCosts.map((_, i) => `($${i * 2 + 1}, $${i * 2 + 2}::numeric)`).join(', ');
    await tx.$executeRawUnsafe(
      `UPDATE "credit_note_lines" AS l
         SET "costTotalUsd" = v.cost
       FROM (VALUES ${values}) AS v(id, cost)
       WHERE l."id" = v.id`,
      ...creditCosts.flat(),
    );
  }

  // The document totals move by the difference, added by the database to
  // whatever is there now — so no read is needed to write them.
  if (invoiceTotals.size > 0) {
    const deltas = [...invoiceTotals.entries()].map(([id, delta]) => [id, toMoney(delta).toString()]);
    const values = deltas.map((_, i) => `($${i * 2 + 1}, $${i * 2 + 2}::numeric)`).join(', ');
    await tx.$executeRawUnsafe(
      `UPDATE "sales_invoices" AS i
         SET "costOfGoodsUsd" = i."costOfGoodsUsd" + v.delta, "updatedAt" = now()
       FROM (VALUES ${values}) AS v(id, delta)
       WHERE i."id" = v.id`,
      ...deltas.flat(),
    );
  }

  if (creditTotals.size > 0) {
    const deltas = [...creditTotals.entries()].map(([id, delta]) => [id, toMoney(delta).toString()]);
    const values = deltas.map((_, i) => `($${i * 2 + 1}, $${i * 2 + 2}::numeric)`).join(', ');
    await tx.$executeRawUnsafe(
      `UPDATE "credit_notes" AS c
         SET "costOfGoodsUsd" = c."costOfGoodsUsd" + v.delta, "updatedAt" = now()
       FROM (VALUES ${values}) AS v(id, delta)
       WHERE c."id" = v.id`,
      ...deltas.flat(),
    );
  }
}

/** Landed cost summary for one job — or every job on an order — for the shipment costing screen. */
export async function getJobCostSummary(tx: Tx, companyId: string, shipmentId: string | string[]) {
  const ids = Array.isArray(shipmentId) ? shipmentId : [shipmentId];
  const rows = await tx.$queryRaw<
    Array<{
      goodsUsd: string;
      capitalisedUsd: string;
      orderedKg: string;
      receivedKg: string;
      soldKg: string;
      bags: string;
    }>
  >`
    SELECT
      COALESCE(SUM(b."purchaseCostUsd"), 0)::text    AS "goodsUsd",
      COALESCE(SUM(b."capitalisedCostUsd"), 0)::text AS "capitalisedUsd",
      COALESCE(SUM(b."orderedQuantityKg"), 0)::text  AS "orderedKg",
      COALESCE(SUM(b."receivedQuantityKg"), 0)::text AS "receivedKg",
      COALESCE(SUM(b."soldQuantityKg"), 0)::text     AS "soldKg",
      COALESCE(SUM(b."orderedBags"), 0)::text        AS bags
    FROM batches b
    WHERE b."companyId" = ${companyId} AND b."shipmentId" = ANY(${ids}) AND b."status" = 'ACTIVE'
  `;

  const row = rows[0];
  const goodsUsd = toMoney(row?.goodsUsd ?? 0);
  const capitalisedUsd = toMoney(row?.capitalisedUsd ?? 0);
  const totalLandedUsd = toMoney(goodsUsd.plus(capitalisedUsd));
  const orderedKg = dec(row?.orderedKg ?? 0);
  const bags = Number(row?.bags ?? 0);

  return {
    goodsUsd,
    capitalisedUsd,
    totalLandedUsd,
    orderedKg,
    receivedKg: dec(row?.receivedKg ?? 0),
    soldKg: dec(row?.soldKg ?? 0),
    bags,
    landedCostPerKgUsd: orderedKg.greaterThan(0) ? toUnitCost(totalLandedUsd.dividedBy(orderedKg)) : new Decimal(0),
    landedCostPerBagUsd: bags > 0 ? toMoney(totalLandedUsd.dividedBy(bags)) : new Decimal(0),
  };
}

export type ShipmentCostLine = {
  expenseId: string;
  expenseNumber: string;
  expenseDate: Date;
  category: string;
  description: string | null;
  reference: string | null;
  amountUsd: Decimal;
  amount: Decimal;
  amountLocal: Decimal;
  currency: string;
  rateToUsd: Decimal;
  taxAmount: Decimal;
  capitalised: boolean;
  paid: boolean;
  payment: ExpensePaymentStatus;
  paidFrom: string | null;
  containerNumber: string | null;
  batchNumber: string | null;
};

export type ShipmentPurchaseLine = {
  batchId: string;
  batchNumber: string;
  purchaseCostUsd: Decimal;
  quantityKg: Decimal;
};

/** The costing / profitability sheet for one consignment. */
export async function getShipmentCostSheet(
  companyId: string,
  shipmentId: string,
  options: {
    /**
     * The whole order this shipment record is on — every container, its
     * costs and its sales. What the shipment page shows: the client's
     * shipment is the order's reference, whether the order was entered as one
     * record holding two containers or one record per container.
     */
    wholeOrder?: boolean;
  } = {},
) {
  const anchor = await prisma.shipment.findFirstOrThrow({
    where: { id: shipmentId, companyId },
    select: { purchaseContract: { select: { shipments: { select: { id: true } } } } },
  });
  const shipmentIds = options.wholeOrder ? anchor.purchaseContract.shipments.map((s) => s.id) : [shipmentId];
  const job = await getJobCostSummary(prisma as Tx, companyId, shipmentIds);

  const [company, shipment] = await Promise.all([
    prisma.company.findUniqueOrThrow({
      where: { id: companyId },
      select: { localCurrency: true },
    }),
    prisma.shipment.findFirstOrThrow({
      where: { id: shipmentId, companyId },
      select: {
        purchaseContractId: true,
        purchaseContract: {
          select: {
            rateLocalPerUsd: true,
            actualRateLocalPerUsd: true,
            currency: true,
            contractReference: true,
          },
        },
      },
    }),
  ]);
  // One weighted rate per currency pair for the order this shipment is on.
  const orderFx = (await getOrderFxTransactions(companyId, [shipment.purchaseContractId])).get(shipment.purchaseContractId);

  // The order's USD/MAD rate, as saved on it now. Reading it here means editing
  // the rate moves every figure on this sheet with nothing recalculated by hand.
  const rateLocalPerUsd = effectiveLocalRate(shipment.purchaseContract);
  const localCurrency = company.localCurrency;
  const goodsLocal = convertFromUsd(job.goodsUsd, rateLocalPerUsd, localCurrency);

  const [expenses, purchaseBatches] = await Promise.all([
    prisma.expense.findMany({
      where: { companyId, shipmentId: { in: shipmentIds }, status: 'POSTED', kind: 'SHIPMENT' },
      include: {
        expenseCategory: { select: { name: true } },
        cashBankAccount: { select: { name: true } },
        ledgerAccount: { select: { name: true } },
        ledgerAgent: { select: { agentName: true } },
        container: { select: { containerNumber: true } },
        batch: { select: { batchNumber: true } },
        vendor: { select: { country: true } },
      },
      orderBy: [{ expenseDate: 'asc' }, { expenseNumber: 'asc' }],
    }),
    prisma.batch.findMany({
      where: { companyId, shipmentId: { in: shipmentIds }, status: 'ACTIVE' },
      select: {
        id: true,
        batchNumber: true,
        purchaseCostUsd: true,
        receivedQuantityKg: true,
        orderedQuantityKg: true,
      },
      orderBy: { batchNumber: 'asc' },
    }),
  ]);

  // Paid, partly paid or unpaid: the same answer as the expense list.
  const settlements = await getExpenseSettlements(companyId, expenses);

  const lines: ShipmentCostLine[] = expenses.map((expense) => {
    const settlement = settlements.get(expense.id);
    return {
      expenseId: expense.id,
      expenseNumber: expense.expenseNumber,
      expenseDate: expense.expenseDate,
      category: expense.expenseCategory.name,
      description: expense.description,
      reference: expense.reference,
      amountUsd: toMoney(expense.amountUsd),
      amount: toMoney(expense.amount),
      amountLocal: toMoney(expense.amountLocal),
      currency: expense.currency,
      rateToUsd: dec(expense.rateToUsd),
      taxAmount: toMoney(expense.taxAmount),
      capitalised: expense.capitaliseToLandedCost,
      paid: settlement?.status === 'PAID',
      payment: settlement?.status ?? 'UNPAID',
      paidFrom: settlement?.paidFrom ?? null,
      containerNumber: expense.container?.containerNumber ?? null,
      batchNumber: expense.batch?.batchNumber ?? null,
    };
  });

  const expenseUsd = toMoney(sum(lines.map((line) => line.amountUsd)));
  const expenseLocal = toMoney(sum(lines.map((line) => line.amountLocal)));
  /*
   * The landed cost is the coffee plus the costs added to it — what the
   * batches carry and cost of sales is drawn from. A cost marked as not
   * added to the coffee is still a cost of the shipment, shown on its own,
   * but it does not raise the cost per kilo.
   */
  const capitalised = lines.filter((line) => line.capitalised);
  const capitalisedExpenseUsd = toMoney(sum(capitalised.map((line) => line.amountUsd)));
  const capitalisedExpenseLocal = toMoney(sum(capitalised.map((line) => line.amountLocal)));
  const totalShipmentCostUsd = toMoney(job.goodsUsd.plus(capitalisedExpenseUsd));
  const totalShipmentCostLocal = toMoney(goodsLocal.plus(capitalisedExpenseLocal));
  const receivedKg = toQuantity(job.receivedKg);
  const orderedKg = toQuantity(job.orderedKg);
  const basisKg = receivedKg.greaterThan(0) ? receivedKg : orderedKg;
  const receivedMt = toQuantity(receivedKg.dividedBy(KG_PER_MT));
  const orderedMt = toQuantity(orderedKg.dividedBy(KG_PER_MT));
  const costPerKgUsd = basisKg.greaterThan(0) ? toUnitCost(totalShipmentCostUsd.dividedBy(basisKg)) : new Decimal(0);
  const costPerKgLocal = basisKg.greaterThan(0) ? toUnitCost(totalShipmentCostLocal.dividedBy(basisKg)) : new Decimal(0);
  const costPerMtUsd = toUnitCost(costPerKgUsd.times(KG_PER_MT));
  const costPerMtLocal = toUnitCost(costPerKgLocal.times(KG_PER_MT));

  /*
   * The supplier's price on its own, apart from the landed cost.
   *
   * The client reads these as two different things and asked for them not to
   * be mixed: what the coffee cost to buy, and what it cost to buy and land.
   * The difference is the shipment's own charges.
   */
  const purchasePerKgUsd = basisKg.greaterThan(0) ? toUnitCost(job.goodsUsd.dividedBy(basisKg)) : new Decimal(0);
  const purchasePerKgLocal = toUnitCost(purchasePerKgUsd.times(rateLocalPerUsd));

  /*
   * What is still here, and what it is worth.
   *
   * A shipment stays open while the last few hundred kilos sell, so the cost
   * of the coffee sold and the cost of the coffee still in the warehouse have
   * to be told apart — the whole shipment cost is not cost of sales while
   * stock remains. Valued at this shipment's own weighted landed cost, never
   * a company average.
   */
  /*
   * Each container at its own cost, as Stock on Hand values it.
   *
   * This used to be the whole shipment's average cost per KG times the KG
   * left. Containers carry different costs — their own purchase price, their
   * own share of the job's charges — so once one container sold faster than
   * another the shipment and Stock on Hand gave the same coffee two values.
   * Both now read the one batch costing and the KG on hand in each batch.
   */
  const [remainingCostings, onHandRows] = await Promise.all([
    getBatchCostings(
      options.wholeOrder ? { companyId, purchaseContractId: shipment.purchaseContractId } : { companyId, shipmentId },
    ),
    prisma.inventoryBalance.groupBy({
      by: ['batchId'],
      where: { companyId, batch: { shipmentId: { in: shipmentIds } } },
      _sum: { onHandKg: true },
    }),
  ]);
  const onHandOf = new Map(onHandRows.map((r) => [r.batchId, dec(r._sum.onHandKg ?? 0)]));
  let remainingKgRaw = new Decimal(0);
  let remainingPurchaseUsdRaw = new Decimal(0);
  let remainingPurchaseLocalRaw = new Decimal(0);
  let remainingLandedUsdRaw = new Decimal(0);
  let remainingLandedLocalRaw = new Decimal(0);
  for (const c of remainingCostings) {
    const onHand = onHandOf.get(c.batchId) ?? new Decimal(0);
    if (onHand.isZero()) continue;
    remainingKgRaw = remainingKgRaw.plus(onHand);
    remainingPurchaseUsdRaw = remainingPurchaseUsdRaw.plus(onHand.times(c.purchasePerKgUsd));
    remainingPurchaseLocalRaw = remainingPurchaseLocalRaw.plus(onHand.times(c.purchasePerKgUsd).times(c.rateLocalPerUsd));
    remainingLandedUsdRaw = remainingLandedUsdRaw.plus(onHand.times(c.landedPerKgUsd));
    remainingLandedLocalRaw = remainingLandedLocalRaw.plus(onHand.times(c.landedPerKgLocal));
  }
  const remainingKg = toQuantity(remainingKgRaw);
  const remainingPurchaseUsd = toMoney(remainingPurchaseUsdRaw);
  const remainingPurchaseLocal = toMoney(remainingPurchaseLocalRaw);
  const remainingLandedUsd = toMoney(remainingLandedUsdRaw);
  const remainingLandedLocal = toMoney(remainingLandedLocalRaw);
  // The supplier's price on the coffee still here, so Purchase cost / KG ×
  // remaining KG is the remaining purchase value on the same panel.
  const remainingPurchasePerKgUsd = remainingKg.greaterThan(0) ? toUnitCost(remainingPurchaseUsdRaw.dividedBy(remainingKg)) : null;
  // What a kilo still here cost: the figure Stock on Hand shows as Avg Cost/KG.
  const remainingAvgCostPerKgUsd = remainingKg.greaterThan(0) ? toUnitCost(remainingLandedUsdRaw.dividedBy(remainingKg)) : null;
  const remainingAvgCostPerKgLocal = remainingKg.greaterThan(0) ? toUnitCost(remainingLandedLocalRaw.dividedBy(remainingKg)) : null;

  const purchaseLines: ShipmentPurchaseLine[] = purchaseBatches.map((batch) => ({
    batchId: batch.id,
    batchNumber: batch.batchNumber,
    purchaseCostUsd: toMoney(batch.purchaseCostUsd),
    quantityKg: toQuantity(
      dec(batch.receivedQuantityKg).greaterThan(0) ? batch.receivedQuantityKg : batch.orderedQuantityKg,
    ),
  }));

  /*
   * Sales follow the coffee: every invoice line sold from one of this
   * shipment's batches, whatever the invoice's header names. Reading the
   * header showed a sold-out SCREEN 18 container with almost no sales — one
   * invoice sold from two containers and named neither, another named the
   * wrong one — while its own lines said otherwise. The same figures the
   * shipment P&L uses.
   */
  const pnl = (await getShipmentProfitability({ companyId })).filter((row) => shipmentIds.includes(row.shipmentId));
  const revenueUsd = toMoney(sum(pnl.map((row) => row.salesRevenueUsd)));
  const cogsUsd = toMoney(sum(pnl.map((row) => row.allocatedLandedCostUsd)));
  const revenueLocal = toMoney(sum(pnl.map((row) => row.salesRevenueLocal)));
  const cogsLocal = toMoney(sum(pnl.map((row) => row.allocatedLandedCostLocal)));
  const grossProfitUsd = toMoney(revenueUsd.minus(cogsUsd));
  const soldKg = toQuantity(job.soldKg);

  return {
    localCurrency,
    rateLocalPerUsd,
    contractReference: shipment.purchaseContract.contractReference,
    costFx: summariseFx(orderFx?.costs ?? [], localCurrency),
    goodsUsd: job.goodsUsd,
    goodsLocal,
    capitalisedUsd: job.capitalisedUsd,
    expenseUsd,
    expenseLocal,
    periodExpenseUsd: toMoney(expenseUsd.minus(capitalisedExpenseUsd)),
    periodExpenseLocal: toMoney(expenseLocal.minus(capitalisedExpenseLocal)),
    totalShipmentCostUsd,
    totalShipmentCostLocal,
    orderedKg,
    receivedKg,
    orderedMt,
    receivedMt,
    soldKg,
    remainingKg,
    /** The supplier's price per KG, without the shipment's own charges. */
    purchasePerKgUsd,
    purchasePerKgLocal,
    /** What is left in the warehouse, at this shipment's own landed cost. */
    remainingPurchaseUsd,
    remainingPurchaseLocal,
    remainingLandedUsd,
    remainingLandedLocal,
    /** Remaining inventory value ÷ remaining KG — the same as Stock on Hand's Avg Cost/KG. */
    remainingAvgCostPerKgUsd,
    remainingAvgCostPerKgLocal,
    remainingPurchasePerKgUsd,
    costPerKgUsd,
    costPerKgLocal,
    costPerMtUsd,
    costPerMtLocal,
    revenueUsd,
    cogsUsd,
    revenueLocal,
    cogsLocal,
    grossProfitLocal: toMoney(revenueLocal.minus(cogsLocal)),
    grossProfitUsd,
    profitPerKgUsd: soldKg.greaterThan(0) ? toUnitCost(grossProfitUsd.dividedBy(soldKg)) : new Decimal(0),
    // Gross margin in the company's currency, where a confirmed rate moves the cost.
    profitPct: revenueLocal.greaterThan(0) ? revenueLocal.minus(cogsLocal).dividedBy(revenueLocal).times(100) : new Decimal(0),
    purchaseLines,
    lines,
  };
}

export type ShipmentListCosting = {
  shipmentId: string;
  goodsUsd: Decimal;
  goodsLocal: Decimal;
  expenseUsd: Decimal;
  expenseLocal: Decimal;
  totalLandedUsd: Decimal;
  totalLandedLocal: Decimal;
  receivedKg: Decimal;
  soldKg: Decimal;
  remainingKg: Decimal;
  costPerKgUsd: Decimal;
  costPerKgLocal: Decimal;
  costPerMtUsd: Decimal;
  costPerMtLocal: Decimal;
  receivedMt: Decimal;
  localCurrency: string;
};

/** One costing row per shipment for the list — original currencies preserved. */
export async function getShipmentCostingIndex(companyId: string): Promise<Map<string, ShipmentListCosting>> {
  const company = await prisma.company.findUniqueOrThrow({
    where: { id: companyId },
    select: { localCurrency: true },
  });

  const rows = await prisma.$queryRaw<
    Array<{
      shipmentId: string;
      goodsUsd: string;
      receivedKg: string;
      orderedKg: string;
      soldKg: string;
      expenseUsd: string;
      expenseLocal: string;
      rateLocalPerUsd: string;
    }>
  >`
    SELECT s."id" AS "shipmentId",
           COALESCE((SELECT SUM(b."purchaseCostUsd") FROM batches b
                     WHERE b."shipmentId" = s."id" AND b."status" = 'ACTIVE'), 0)::text AS "goodsUsd",
           COALESCE((SELECT SUM(b."receivedQuantityKg") FROM batches b
                     WHERE b."shipmentId" = s."id" AND b."status" = 'ACTIVE'), 0)::text AS "receivedKg",
           COALESCE((SELECT SUM(b."orderedQuantityKg") FROM batches b
                     WHERE b."shipmentId" = s."id" AND b."status" = 'ACTIVE'), 0)::text AS "orderedKg",
           COALESCE((SELECT SUM(b."soldQuantityKg") FROM batches b
                     WHERE b."shipmentId" = s."id" AND b."status" = 'ACTIVE'), 0)::text AS "soldKg",
           -- Only the costs added to the coffee: the landed cost and the cost
           -- per kilo are what the stock is valued at, and a cost kept out of
           -- stock must not raise them.
           COALESCE((SELECT SUM(e."amountUsd") FROM expenses e
                     WHERE e."shipmentId" = s."id" AND e."status" = 'POSTED' AND e."kind" = 'SHIPMENT'
                       AND e."capitaliseToLandedCost" = true), 0)::text AS "expenseUsd",
           COALESCE((SELECT SUM(e."amountLocal") FROM expenses e
                     WHERE e."shipmentId" = s."id" AND e."status" = 'POSTED' AND e."kind" = 'SHIPMENT'
                       AND e."capitaliseToLandedCost" = true), 0)::text AS "expenseLocal",
           COALESCE(pc."actualRateLocalPerUsd", pc."rateLocalPerUsd")::text AS "rateLocalPerUsd",
           (pc."actualRateLocalPerUsd" IS NOT NULL)::bool AS "rateIsActual"
    FROM shipments s
    JOIN purchase_contracts pc ON pc."id" = s."purchaseContractId"
    WHERE s."companyId" = ${companyId}
  `;

  const index = new Map<string, ShipmentListCosting>();
  for (const row of rows) {
    const goodsUsd = toMoney(row.goodsUsd);
    const expenseLocal = toMoney(row.expenseLocal);
    const rateLocalPerUsd = dec(row.rateLocalPerUsd);
    // Morocco and Pakistan: the shipment's costs in dollars at its own order's rate.
    const expenseUsd = toMoney(orderUsd({ localCurrency: company.localCurrency, rateLocalPerUsd, local: expenseLocal, stored: row.expenseUsd }));
    const goodsLocal = convertFromUsd(goodsUsd, rateLocalPerUsd, company.localCurrency);
    const receivedKg = toQuantity(row.receivedKg);
    const orderedKg = toQuantity(row.orderedKg);
    const soldKg = toQuantity(row.soldKg);
    const totalLandedUsd = toMoney(goodsUsd.plus(expenseUsd));
    const totalLandedLocal = toMoney(goodsLocal.plus(expenseLocal));
    const basisKg = receivedKg.greaterThan(0) ? receivedKg : orderedKg;
    const costPerKgUsd = basisKg.greaterThan(0) ? toUnitCost(totalLandedUsd.dividedBy(basisKg)) : new Decimal(0);
    const costPerKgLocal = basisKg.greaterThan(0) ? toUnitCost(totalLandedLocal.dividedBy(basisKg)) : new Decimal(0);
    index.set(row.shipmentId, {
      shipmentId: row.shipmentId,
      goodsUsd,
      goodsLocal,
      expenseUsd,
      expenseLocal,
      totalLandedUsd,
      totalLandedLocal,
      receivedKg,
      soldKg,
      remainingKg: toQuantity(receivedKg.minus(soldKg)),
      costPerKgUsd,
      costPerKgLocal,
      costPerMtUsd: toUnitCost(costPerKgUsd.times(KG_PER_MT)),
      costPerMtLocal: toUnitCost(costPerKgLocal.times(KG_PER_MT)),
      receivedMt: toQuantity(receivedKg.dividedBy(KG_PER_MT)),
      localCurrency: company.localCurrency,
    });
  }
  return index;
}

// ---------------------------------------------------------------------------
// One costing, read the same way by every screen
// ---------------------------------------------------------------------------

export type BatchCosting = {
  batchId: string;
  batchNumber: string;
  itemId: string;
  itemName: string;
  /** Null for roasted coffee, which came from the roaster rather than a shipment. */
  shipmentId: string | null;
  jobNumber: string;
  /** The ICUL/FID reference the coffee was bought under; for roasted coffee, its roasting number. */
  reference: string;
  containerId: string | null;
  containerNumber: string | null;
  warehouseId: string | null;
  warehouseName: string | null;
  orderedKg: Decimal;
  receivedKg: Decimal;
  availableKg: Decimal;
  /** What the supplier charged for this container, in USD. Never averaged. */
  purchaseUsd: Decimal;
  purchasePerKgUsd: Decimal;
  /** This line's share of the job's common local charges. */
  allocatedExpenseUsd: Decimal;
  allocatedExpenseLocal: Decimal;
  landedUsd: Decimal;
  landedLocal: Decimal;
  landedPerKgUsd: Decimal;
  landedPerKgLocal: Decimal;
  /** What a KG lost from this batch is worth: the order's average landed cost (shipment-loss.ts). */
  lossPerKgLocal: Decimal;
  /** What that average took off `landedPerKgLocal`, per KG not lost. */
  lossSpreadPerKgLocal: Decimal;
  /** Available KG at this batch's own landed cost — not a company average. */
  stockValueUsd: Decimal;
  stockValueLocal: Decimal;
  /** What the coffee still here cost to buy, before the shipment's charges. */
  remainingPurchaseUsd: Decimal;
  remainingPurchaseLocal: Decimal;
  localCurrency: string;
  rateLocalPerUsd: Decimal;
  /** The roasting batch that made this coffee, when it is roasted. */
  roastingBatchId: string | null;
  /** The blend that made this coffee, when it is a blend. */
  blendBatchId: string | null;
};

/**
 * The costing of every batch, as one answer.
 *
 * Every screen that shows coffee also wants to show what it cost, and each one
 * working that out for itself is how a shipment page, an item page and a
 * report come to disagree about the same container. So the calculation lives
 * here and the screens read it.
 *
 * Costs are held in USD because the coffee is bought in dollars; the local
 * figures are translated at the rate the purchase contract was struck at, so
 * they are the historical values rather than today's.
 */
export async function getBatchCostings(params: {
  companyId: string;
  batchIds?: string[];
  shipmentId?: string;
  /** Every shipment on one order — the view the client calls "the shipment". */
  purchaseContractId?: string;
  itemId?: string;
}): Promise<BatchCosting[]> {
  const company = await prisma.company.findUniqueOrThrow({
    where: { id: params.companyId },
    select: { localCurrency: true },
  });
  const localCurrency = company.localCurrency;

  const batches = await prisma.batch.findMany({
    where: {
      companyId: params.companyId,
      ...(params.batchIds ? { id: { in: params.batchIds } } : {}),
      ...(params.shipmentId ? { shipmentId: params.shipmentId } : {}),
      ...(params.purchaseContractId ? { purchaseContractId: params.purchaseContractId } : {}),
      ...(params.itemId ? { itemId: params.itemId } : {}),
    },
    select: {
      id: true,
      batchNumber: true,
      itemId: true,
      shipmentId: true,
      containerId: true,
      warehouseId: true,
      orderedQuantityKg: true,
      receivedQuantityKg: true,
      availableQuantityKg: true,
      purchaseCostUsd: true,
      capitalisedCostUsd: true,
      landedUnitCostUsd: true,
      producedCostLocal: true,
      item: { select: { itemName: true } },
      container: { select: { containerNumber: true } },
      warehouse: { select: { name: true } },
      shipment: { select: { jobNumber: true } },
      purchaseContract: {
        select: { contractReference: true, rateLocalPerUsd: true, actualRateLocalPerUsd: true },
      },
      purchaseContractId: true,
    },
    orderBy: { batchNumber: 'asc' },
  });
  // The costs capitalised onto each order, at the rates they were entered at.
  const contractIds = [...new Set(batches.map((b) => b.purchaseContractId).filter((id): id is string => !!id))];
  const capitalisedRates = await getCapitalisedRates(params.companyId, contractIds);
  const lossCosts = await getOrderLossCosts(params.companyId, contractIds);
  const made = batches.filter((b) => !b.purchaseContractId).map((b) => b.id);
  const roasted = await roastedCostings(params.companyId, made);
  const blended = await blendCostings(params.companyId, made.filter((id) => !roasted.has(id)));

  return batches.map((batch): BatchCosting => {
    const orderedKg = toQuantity(batch.orderedQuantityKg);
    const availableKg = toQuantity(batch.availableQuantityKg);
    const made = roasted.get(batch.id) ?? blended.get(batch.id);
    if (!batch.purchaseContract || !batch.purchaseContractId) {
      /*
       * Roasted coffee: no order, no shipment. Its cost is the roasting
       * batch's — the green KG roasted at the green batch's landed cost now,
       * plus the roasting bill and charges, less any abnormal loss expensed
       * on its own — over the KG that came out of the roaster. A blend the
       * same: its roasted coffees at their roasted cost now, plus the
       * blending expense, over the KG that came out.
       */
      const landedUsd = made?.landedUsd ?? toMoney(dec(batch.purchaseCostUsd).plus(batch.capitalisedCostUsd));
      const landedLocal = made?.landedLocal ?? toMoney(dec(batch.producedCostLocal ?? 0));
      const landedPerKgUsd = orderedKg.greaterThan(0) ? toUnitCost(landedUsd.dividedBy(orderedKg)) : dec(batch.landedUnitCostUsd);
      const landedPerKgLocal = orderedKg.greaterThan(0) ? toUnitCost(landedLocal.dividedBy(orderedKg)) : dec(0);
      const rateLocalPerUsd = landedUsd.greaterThan(0) ? toRate(landedLocal.dividedBy(landedUsd)) : dec(1);
      return {
        batchId: batch.id,
        batchNumber: batch.batchNumber,
        itemId: batch.itemId,
        itemName: batch.item.itemName,
        shipmentId: null,
        jobNumber: made?.jobNumber ?? '—',
        reference: made?.number ?? '—',
        containerId: batch.containerId,
        containerNumber: batch.container?.containerNumber ?? null,
        warehouseId: batch.warehouseId,
        warehouseName: batch.warehouse?.name ?? null,
        orderedKg,
        receivedKg: toQuantity(batch.receivedQuantityKg),
        availableKg,
        purchaseUsd: landedUsd,
        purchasePerKgUsd: landedPerKgUsd,
        allocatedExpenseUsd: dec(0),
        allocatedExpenseLocal: dec(0),
        landedUsd,
        landedLocal,
        landedPerKgUsd,
        landedPerKgLocal,
        lossPerKgLocal: landedPerKgLocal,
        lossSpreadPerKgLocal: dec(0),
        stockValueUsd: toMoney(availableKg.times(landedPerKgUsd)),
        stockValueLocal: toMoney(availableKg.times(landedPerKgLocal)),
        remainingPurchaseUsd: toMoney(availableKg.times(landedPerKgUsd)),
        remainingPurchaseLocal: toMoney(availableKg.times(landedPerKgLocal)),
        localCurrency,
        rateLocalPerUsd,
        roastingBatchId: made?.roastingBatchId ?? null,
        blendBatchId: made?.blendBatchId ?? null,
      };
    }
    // The order's USD/MAD rate, as saved on it now. The coffee only:
    // capitalised costs keep their own rates below.
    const rateLocalPerUsd = effectiveLocalRate(batch.purchaseContract);
    const purchaseUsd = toMoney(batch.purchaseCostUsd);
    const allocatedExpenseUsd = toMoney(batch.capitalisedCostUsd);
    const landedUsd = toMoney(purchaseUsd.plus(allocatedExpenseUsd));
    const landedPerKgUsd = orderedKg.greaterThan(0)
      ? toUnitCost(landedUsd.dividedBy(orderedKg))
      : dec(batch.landedUnitCostUsd);

    /*
     * The coffee at the purchase's own rate, the capitalised costs at theirs.
     * Converting both at the purchase rate restated every local bill at a
     * rate it was never entered at.
     */
    const local = batchLandedLocal({
      purchaseUsd,
      capitalisedUsd: allocatedExpenseUsd,
      purchaseRate: rateLocalPerUsd,
      capitalisedRate: capitalisedRates.get(batch.purchaseContractId),
    });
    const loss = lossCosts.get(batch.purchaseContractId);
    const landedPerKgLocal = orderedKg.greaterThan(0) ? keptPerKgLocal(local.landedLocal, orderedKg, loss) : toUnitCost(landedPerKgUsd.times(rateLocalPerUsd));

    return {
      batchId: batch.id,
      batchNumber: batch.batchNumber,
      itemId: batch.itemId,
      itemName: batch.item.itemName,
      shipmentId: batch.shipmentId,
      jobNumber: batch.shipment?.jobNumber ?? '—',
      reference: batch.purchaseContract.contractReference,
      containerId: batch.containerId,
      containerNumber: batch.container?.containerNumber ?? null,
      warehouseId: batch.warehouseId,
      warehouseName: batch.warehouse?.name ?? null,
      orderedKg,
      receivedKg: toQuantity(batch.receivedQuantityKg),
      availableKg,
      purchaseUsd,
      purchasePerKgUsd: orderedKg.greaterThan(0) ? toUnitCost(purchaseUsd.dividedBy(orderedKg)) : dec(0),
      allocatedExpenseUsd,
      allocatedExpenseLocal: local.capitalisedLocal,
      landedUsd,
      landedLocal: local.landedLocal,
      landedPerKgUsd,
      landedPerKgLocal,
      lossPerKgLocal: loss?.averagePerKgLocal ?? landedPerKgLocal,
      lossSpreadPerKgLocal: loss?.spreadPerKgLocal ?? dec(0),
      stockValueUsd: toMoney(availableKg.times(landedPerKgUsd)),
      stockValueLocal: toMoney(availableKg.times(landedPerKgLocal)),
      /*
       * What the coffee still here cost to buy, apart from what it cost to
       * land. The client reads the two separately: the dollars are what the
       * supplier was paid for the stock on the floor, the landed value is
       * what it is worth in the books.
       */
      remainingPurchaseUsd: toMoney(
        availableKg.times(orderedKg.greaterThan(0) ? purchaseUsd.dividedBy(orderedKg) : dec(0)),
      ),
      remainingPurchaseLocal: toMoney(
        availableKg.times(orderedKg.greaterThan(0) ? purchaseUsd.dividedBy(orderedKg) : dec(0)).times(rateLocalPerUsd),
      ),
      localCurrency,
      rateLocalPerUsd,
      roastingBatchId: null,
      blendBatchId: null,
    };
  });
}

/**
 * Roasted batches' cost now, from their roasting batches: the green KG that
 * stayed in the roasted coffee at the green batch's landed cost today, plus
 * the roasting bill and charges. A shipment cost posted on the green order
 * after the roasting reaches the roasted coffee too — the same rule the KG
 * loss follows — so the coffee is counted once, wherever it went.
 */
type MadeCosting = { landedLocal: Decimal; landedUsd: Decimal; number: string; roastingBatchId: string | null; blendBatchId: string | null; jobNumber: string };

async function roastedCostings(companyId: string, roastedBatchIds: string[]) {
  const out = new Map<string, MadeCosting>();
  if (roastedBatchIds.length === 0) return out;
  const roastings = await prisma.roastingBatch.findMany({
    where: { companyId, status: 'COMPLETED', roastedBatchId: { in: roastedBatchIds } },
    select: { id: true, roastingNumber: true, roastedBatchId: true, greenBatchId: true, inputKg: true, abnormalLossKg: true, chargesLocal: true, chargesUsd: true },
  });
  if (roastings.length === 0) return out;
  const green = await getBatchCostingIndex({ companyId, batchIds: [...new Set(roastings.map((r) => r.greenBatchId))] });
  for (const r of roastings) {
    const g = green.get(r.greenBatchId);
    if (!g || !r.roastedBatchId) continue;
    const keptKg = dec(r.inputKg).minus(r.abnormalLossKg);
    out.set(r.roastedBatchId, {
      landedLocal: toMoney(keptKg.times(g.landedPerKgLocal).plus(r.chargesLocal)),
      landedUsd: toMoney(keptKg.times(g.landedPerKgUsd).plus(r.chargesUsd)),
      number: r.roastingNumber,
      roastingBatchId: r.id,
      blendBatchId: null,
      jobNumber: g.jobNumber,
    });
  }
  return out;
}

/**
 * Blends' cost now (blending.ts): each roasted coffee's KG at its roasted cost
 * per KG today, plus the blending expense. A cost that reaches the roasted
 * coffee later reaches the blend too, so the coffee is still counted once.
 */
async function blendCostings(companyId: string, blendBatchIds: string[]) {
  const out = new Map<string, MadeCosting>();
  if (blendBatchIds.length === 0) return out;
  const blends = await prisma.blendBatch.findMany({
    where: { companyId, blendBatchId: { in: blendBatchIds } },
    select: { id: true, blendNumber: true, blendBatchId: true, chargesLocal: true, chargesUsd: true, components: { select: { batchId: true, quantityKg: true } } },
  });
  if (blends.length === 0) return out;
  const roasted = await getBatchCostingIndex({ companyId, batchIds: [...new Set(blends.flatMap((b) => b.components.map((c) => c.batchId)))] });
  for (const b of blends) {
    const costOf = (pick: (c: BatchCosting) => Decimal) => sum(b.components.map((c) => toMoney(dec(c.quantityKg).times(roasted.get(c.batchId) ? pick(roasted.get(c.batchId)!) : 0))));
    out.set(b.blendBatchId!, {
      landedLocal: toMoney(costOf((c) => c.landedPerKgLocal).plus(b.chargesLocal)),
      landedUsd: toMoney(costOf((c) => c.landedPerKgUsd).plus(b.chargesUsd)),
      number: b.blendNumber,
      roastingBatchId: null,
      blendBatchId: b.id,
      jobNumber: '—',
    });
  }
  return out;
}

/**
 * Keeps a roasted batch's dollar cost — what a sale of it books to cost of
 * sales — in step with its green batch after a cost lands on the green order.
 * The blends made from it follow.
 */
export async function refreshRoastedCosts(tx: Tx, greenBatchIds: string[]) {
  if (greenBatchIds.length === 0) return;
  const roastings = await tx.roastingBatch.findMany({
    where: { status: 'COMPLETED', greenBatchId: { in: greenBatchIds }, roastedBatchId: { not: null }, outputKg: { gt: 0 } },
    select: { roastedBatchId: true, inputKg: true, abnormalLossKg: true, outputKg: true, chargesUsd: true, greenBatch: { select: { landedUnitCostUsd: true } } },
  });
  for (const r of roastings) {
    const landedUsd = toMoney(dec(r.inputKg).minus(r.abnormalLossKg).times(r.greenBatch.landedUnitCostUsd).plus(r.chargesUsd));
    await tx.batch.update({
      where: { id: r.roastedBatchId! },
      data: { purchaseCostUsd: landedUsd, landedUnitCostUsd: toUnitCost(landedUsd.dividedBy(dec(r.outputKg))) },
    });
  }
  const blends = await tx.blendBatch.findMany({
    where: { blendBatchId: { not: null }, components: { some: { batchId: { in: roastings.map((r) => r.roastedBatchId!) } } } },
    select: { blendBatchId: true, outputKg: true, chargesUsd: true, components: { select: { quantityKg: true, batch: { select: { landedUnitCostUsd: true } } } } },
  });
  for (const b of blends) {
    const landedUsd = toMoney(sum(b.components.map((c) => toMoney(dec(c.quantityKg).times(c.batch.landedUnitCostUsd)))).plus(b.chargesUsd));
    await tx.batch.update({
      where: { id: b.blendBatchId! },
      data: { purchaseCostUsd: landedUsd, landedUnitCostUsd: toUnitCost(landedUsd.dividedBy(dec(b.outputKg))) },
    });
  }
}

/** The same costing, keyed by batch, for a screen that already has the rows. */
export async function getBatchCostingIndex(params: {
  companyId: string;
  batchIds?: string[];
  shipmentId?: string;
}): Promise<Map<string, BatchCosting>> {
  const rows = await getBatchCostings(params);
  return new Map(rows.map((row) => [row.batchId, row]));
}
