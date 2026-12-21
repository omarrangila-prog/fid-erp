import type { Tx } from '@/lib/db';
import { transaction } from '@/lib/db';
import { dec, toMoney, toQuantity, toUnitCost, type Decimal } from '@/lib/money';
import { ACCOUNT_KEYS, type AccountKey } from '@/lib/constants';
import { BusinessRuleError, NotFoundError } from '@/lib/errors';
import { postJournalEntry, reverseJournalEntry } from '@/lib/services/accounting';
import { getCompanyContext } from '@/lib/services/company';
import { writeAudit } from '@/lib/services/audit';
import { effectiveLocalRate } from '@/lib/purchase-fx';
import { lockBatch, recordMovement } from '@/lib/services/inventory';
import { documentSoldKg, refreshRoastedCosts, restateSoldCost } from '@/lib/services/landed-cost';
import { supplierGrossPayable } from '@/lib/services/tax';
import { correctedOrderRate, getPurchaseRateLock, lockPaidPortions } from '@/lib/services/purchase-rate-lock';
import {
  addContainerToOrder,
  applyServerTaxRates,
  assertReferenceIsFree,
  assertTraceabilityNumbersAreFree,
  computePurchaseTotals,
  editContainer,
  resolveDueDate,
  type PurchaseContractInput,
  type PurchaseLineInput,
} from '@/lib/services/purchase';

/**
 * Correct an approved purchase order where it stands.
 *
 * The client asked for every field of a purchase order to be editable, and an
 * approved order used to offer only "reverse it and enter it again" — which is
 * refused the moment any coffee has been received, so a wrong price on an
 * order already half sold could not be put right at all.
 *
 * What changes, and how the books follow:
 *
 *   Reference, supplier number, origin, terms, ports, dates, notes
 *       written in place.
 *
 *   Supplier, date, currency, rates, prices, freight, charges, tax
 *       the order's own posting is taken back and posted again at the new
 *       values, dated on the (corrected) order date, so the supplier's ledger
 *       reads as if it had been entered right. Taken-back pairs are hidden
 *       from every ledger and report; the audit log keeps both.
 *
 *   Price on coffee already received or sold
 *       the difference follows the coffee: the share still on the shelf goes
 *       to stock, the share already sold goes to cost of sales and onto the
 *       invoices that sold it — exactly what a late landed cost does. The
 *       share still at sea stays in transit. Stock value, cost per kilo and
 *       every profit figure move with it.
 *
 *   Coffee, kilograms, lot, batch, container
 *       changed on a container that has not been received. Once received,
 *       those are what the warehouse counted, and they are corrected through
 *       the receipt; the message says so.
 *
 *   Adding a container, removing one
 *       added as a new container of the order; removed only when nothing has
 *       happened to it — no receipt, no cost, no sale.
 *
 * Refused, with the reason: changing the supplier or the currency after the
 * supplier has been paid or credited against this order (the payments were
 * made to that supplier, in that currency), and lowering the order below what
 * has already been paid.
 */

export type ApprovedOrderLine = PurchaseLineInput & { id?: string | null };

export type EditApprovedOrderInput = Omit<PurchaseContractInput, 'lines'> & {
  contractId: string;
  userId: string;
  reason?: string | null;
  lines: ApprovedOrderLine[];
};

type BatchRow = {
  id: string;
  shipmentId: string;
  purchaseContractLineId: string | null;
  lotId: string;
  itemId: string;
  orderedQuantityKg: Decimal;
  receivedQuantityKg: Decimal;
  soldQuantityKg: Decimal;
  allocatedQuantityKg: Decimal;
  purchaseCostUsd: Decimal;
  capitalisedCostUsd: Decimal;
};

const same = (a: string | null | undefined, b: string | null | undefined) => (a?.trim() || null) === (b?.trim() || null);

export async function editApprovedPurchase(input: EditApprovedOrderInput) {
  return transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ status: string }>>`
      SELECT "status"::text FROM purchase_contracts
      WHERE "id" = ${input.contractId} AND "companyId" = ${input.companyId}
      FOR UPDATE`;
    if (locked.length === 0) throw new NotFoundError('Purchase contract');
    if (locked[0].status !== 'POSTED') {
      throw new BusinessRuleError('Only an approved order is corrected here. A draft is edited directly.');
    }

    const before = await tx.purchaseContract.findUniqueOrThrow({
      where: { id: input.contractId },
      include: {
        vendor: { select: { vendorName: true, country: true } },
        lines: { orderBy: { lineNumber: 'asc' } },
        shipments: { select: { id: true, purchaseContractLineId: true } },
      },
    });
    const company = await getCompanyContext(tx, input.companyId);
    const companyRow = await tx.company.findUniqueOrThrow({ where: { id: input.companyId }, select: { country: true } });

    const vendor = await tx.vendor.findFirst({
      where: { id: input.vendorId, companyId: input.companyId },
      select: { id: true, vendorName: true, country: true, paymentTermDays: true },
    });
    if (!vendor) throw new NotFoundError('Supplier');
    for (const line of input.lines) {
      const item = await tx.coffeeItem.findFirst({ where: { id: line.itemId, companyId: input.companyId }, select: { id: true } });
      if (!item) throw new NotFoundError('Coffee item');
    }

    const existingById = new Map(before.lines.map((l) => [l.id, l]));
    for (const line of input.lines) {
      if (line.id && !existingById.has(line.id)) {
        throw new BusinessRuleError('One of the containers does not belong to this order. Reload the page and try again.');
      }
    }

    const reference = input.contractReference?.trim() || before.contractReference;
    await assertReferenceIsFree(tx, input.companyId, reference, before.id);
    // New containers only: a kept container's own numbers are already its own.
    await assertTraceabilityNumbersAreFree(
      tx,
      input.companyId,
      input.lines.filter((l) => !l.id),
      before.id,
    );

    // --- which coffee each row carries -------------------------------------
    const batches: BatchRow[] = await tx.batch.findMany({
      where: { purchaseContractId: before.id, status: 'ACTIVE' },
      select: {
        id: true,
        shipmentId: true,
        purchaseContractLineId: true,
        lotId: true,
        itemId: true,
        orderedQuantityKg: true,
        receivedQuantityKg: true,
        soldQuantityKg: true,
        allocatedQuantityKg: true,
        purchaseCostUsd: true,
        capitalisedCostUsd: true,
      },
      orderBy: { batchNumber: 'asc' },
    }).then((rows) => rows.map((r) => ({ ...r, shipmentId: r.shipmentId! })));
    const lineOfShipment = new Map(before.shipments.map((s) => [s.id, s.purchaseContractLineId]));
    const lineOf = (b: BatchRow) =>
      b.purchaseContractLineId ?? lineOfShipment.get(b.shipmentId) ?? (before.lines.length === 1 ? before.lines[0].id : null);
    const batchesOf = (lineId: string) => batches.filter((b) => lineOf(b) === lineId);
    const hasMoved = (lineId: string) =>
      batchesOf(lineId).some(
        (b) => dec(b.receivedQuantityKg).greaterThan(0) || dec(b.soldQuantityKg).greaterThan(0) || dec(b.allocatedQuantityKg).greaterThan(0),
      );

    // --- what the supplier has already been paid or credited ---------------
    const [paidRow] = await tx.$queryRaw<Array<{ amount: string }>>`
      SELECT COALESCE(SUM(pa."amount"), 0)::text AS amount
      FROM payment_allocations pa
      JOIN payments p ON p."id" = pa."paymentId"
      WHERE pa."purchaseContractId" = ${before.id} AND p."status" = 'POSTED'
        AND NOT EXISTS (SELECT 1 FROM cheques ch WHERE ch."paymentId" = p."id" AND ch.status IN ('BOUNCED', 'CANCELLED'))`;
    const [creditRow] = await tx.$queryRaw<Array<{ amount: string }>>`
      SELECT COALESCE(SUM(cn."totalAmount"), 0)::text AS amount
      FROM credit_notes cn WHERE cn."purchaseContractId" = ${before.id} AND cn."status" = 'POSTED'`;
    const settled = dec(paidRow?.amount ?? 0).plus(dec(creditRow?.amount ?? 0));

    const currency = input.currency.toUpperCase();
    const vendorChanged = vendor.id !== before.vendorId;
    const currencyChanged = currency !== before.currency;
    if (settled.greaterThan(0) && vendorChanged) {
      throw new BusinessRuleError(
        `${before.vendor.vendorName} has already been paid or credited against this order, so it cannot be moved to ${vendor.vendorName}. Take back that payment first, then change the supplier.`,
      );
    }
    if (settled.greaterThan(0) && currencyChanged) {
      throw new BusinessRuleError(
        `This order has already been paid in ${before.currency}, so its currency cannot change. Take back that payment first.`,
      );
    }

    // --- the order as it should be -------------------------------------------
    const normalized: PurchaseContractInput = {
      ...input,
      contractReference: reference,
      currency,
      // The row ids are this function's business; the arithmetic takes rows.
      lines: input.lines.map((line) => {
        const row: PurchaseLineInput & { id?: string | null } = { ...line };
        delete row.id;
        return row;
      }),
    };
    const totals = computePurchaseTotals(await applyServerTaxRates(tx, normalized));

    const newPayable = supplierGrossPayable({
      netAmount: totals.totalValue,
      taxAmount: totals.taxAmount,
      netAmountUsd: totals.totalValueUsd,
      taxAmountUsd: totals.taxAmountUsd,
      vendorCountry: vendor.country,
      companyCountry: companyRow.country,
    });
    if (newPayable.amount.lessThan(settled.minus('0.005'))) {
      throw new BusinessRuleError(
        `${before.currency} ${settled.toFixed(2)} has already been paid on this order, which is more than the corrected ${currency} ${newPayable.amount.toFixed(2)}. Record the refund or credit from the supplier first.`,
      );
    }

    /*
     * --- the rate: the paid part is locked, the unpaid part may be corrected ---
     *
     * The rate on the form is the rate of the part not yet paid. The order's
     * own rate — what costs its coffee — is the paid dollars at the rates they
     * were locked at and the rest at this one. Paid in full, it cannot change.
     */
    const rateLock = await getPurchaseRateLock(tx, before.id);
    const corrected = correctedOrderRate(rateLock, {
      totalUsd: totals.totalValueUsd,
      requestedRate: dec(input.rateLocalPerUsd),
      localCurrency: company.localCurrency,
    });
    await lockPaidPortions(tx, rateLock);
    const localRate = corrected.rate;

    const changes: string[] = [];
    if (rateLock.applies && rateLock.paidUsd.greaterThan(0) && corrected.rateChanged) {
      changes.push(
        `rate of the unpaid USD ${toMoney(totals.totalValueUsd).minus(rateLock.paidUsd).toFixed(2)}: ${rateLock.unpaidRate.toFixed(4)} → ${corrected.unpaidRate.toFixed(4)}; the paid USD ${rateLock.paidUsd.toFixed(2)} stays at its locked rate`,
      );
    }
    const describe = (n: number) => `Container ${n}`;
    /*
     * Whether the order's posting has to be taken back and posted again. A
     * correction to the notes or the port does not touch the books, and must
     * still save on an order whose month has been closed.
     */
    let booksChange =
      vendorChanged ||
      currencyChanged ||
      before.contractDate.getTime() !== input.contractDate.getTime() ||
      !dec(before.rateToUsd).equals(dec(input.rateToUsd)) ||
      !dec(before.rateLocalPerUsd).equals(localRate) ||
      !toMoney(before.totalValue).equals(toMoney(totals.totalValue)) ||
      !toMoney(before.taxAmount).equals(toMoney(totals.taxAmount));

    // --- containers taken off the order --------------------------------------
    const keptIds = new Set(input.lines.map((l) => l.id).filter(Boolean) as string[]);
    for (const line of before.lines.filter((l) => !keptIds.has(l.id))) {
      await removeUntouchedContainer(tx, {
        companyId: input.companyId,
        contractId: before.id,
        line,
        batches: batchesOf(line.id),
        label: describe(line.lineNumber),
      });
      changes.push(`${describe(line.lineNumber)} removed`);
      booksChange = true;
    }

    /*
     * --- which container each coffee is in -----------------------------------
     *
     * A container is a box; the coffees in it are its lines. Each container
     * on the corrected order maps to the shipment of the first kept coffee in
     * it; a kept coffee in another shipment is moved into that one (only while
     * nothing has happened to it), and a coffee added to a container already
     * on the order joins its shipment rather than opening another container.
     */
    const slotted = totals.lines.some((l) => l.containerSlot !== null);
    const shipmentOfSlot = new Map<number, string>();
    if (slotted) {
      for (const [index, line] of input.lines.entries()) {
        const slot = totals.lines[index].containerSlot!;
        const shipmentId = line.id ? batchesOf(line.id)[0]?.shipmentId : undefined;
        if (shipmentId && !shipmentOfSlot.has(slot)) shipmentOfSlot.set(slot, shipmentId);
      }
      // A shipment can only be one container on the corrected order.
      const slotsOfShipment = new Map<string, number>();
      for (const [slot, shipmentId] of shipmentOfSlot) {
        if (slotsOfShipment.has(shipmentId)) shipmentOfSlot.delete(slot);
        else slotsOfShipment.set(shipmentId, slot);
      }
      for (const [index, line] of input.lines.entries()) {
        if (!line.id) continue;
        const slot = totals.lines[index].containerSlot!;
        const own = batchesOf(line.id);
        const from = own[0]?.shipmentId;
        const to = shipmentOfSlot.get(slot);
        if (!from || !to || from === to) {
          if (from && !to) shipmentOfSlot.set(slot, from);
          continue;
        }
        const label = describe(existingById.get(line.id)!.lineNumber);
        if (hasMoved(line.id)) {
          throw new BusinessRuleError(`${label} has already been received, so it cannot be moved into another container.`);
        }
        await moveUntouchedLine(tx, { companyId: input.companyId, contractId: before.id, batches: own, toShipmentId: to, label });
        for (const b of own) b.shipmentId = to;
        changes.push(`${label}: moved into container ${slot}`);
      }
    }

    // --- containers kept: what may change, and the change itself -------------
    const rowOf = new Map<number, string>(); // index in the input → line id
    for (const [index, line] of input.lines.entries()) {
      const computed = totals.lines[index];
      if (!line.id) continue;
      const existing = existingById.get(line.id)!;
      rowOf.set(index, existing.id);
      const label = describe(existing.lineNumber);

      const itemChanged = computed.itemId !== existing.itemId;
      const kgChanged = !toQuantity(computed.quantityKg).equals(toQuantity(existing.quantityKg));
      const identityChanged =
        !same(computed.lotNumber, existing.lotNumber) ||
        !same(computed.batchNumber, existing.batchNumber) ||
        !same(computed.containerNumber, existing.containerNumber);

      if ((itemChanged || identityChanged) && hasMoved(existing.id)) {
        const what = [itemChanged && 'coffee', identityChanged && 'lot, batch or container number'].filter(Boolean).join(', ');
        throw new BusinessRuleError(
          `${label} has already been received, so its ${what} cannot change here — they are what the warehouse counted. Take the receipt back first. Kilograms, prices, rates and every other field can still be corrected.`,
        );
      }
      if (kgChanged && hasMoved(existing.id)) {
        // Received coffee entered at the wrong weight (client, 21 Dec): the
        // stock, the receipt and the books follow the corrected kilograms.
        await correctReceivedKilograms(tx, {
          companyId: input.companyId,
          userId: input.userId,
          contractId: before.id,
          reference,
          rateLocalPerUsd: dec(before.rateLocalPerUsd),
          batches: batchesOf(existing.id),
          lineKg: toQuantity(existing.quantityKg),
          newKg: toQuantity(computed.quantityKg),
          newBags: computed.bags,
          label,
          reason: input.reason ?? null,
        });
        changes.push(`${label}: ${toQuantity(existing.quantityKg).toString()} → ${toQuantity(computed.quantityKg).toString()} KG (received; stock corrected)`);
        booksChange = true;
        continue;
      }

      if (itemChanged) {
        await changeContainerCoffee(tx, { companyId: input.companyId, lineId: existing.id, itemId: computed.itemId, batches: batchesOf(existing.id), label });
        changes.push(`${label}: coffee changed`);
      }
      if (kgChanged || identityChanged) {
        // The container's own correction: kilograms, bags, container, lot and
        // batch, on the one shipment and batch that carry it.
        const shipmentId = batchesOf(existing.id)[0]?.shipmentId;
        if (!shipmentId) throw new BusinessRuleError(`${label} has no coffee record to correct.`);
        await editContainer({
          companyId: input.companyId,
          shipmentId,
          lineId: existing.id,
          userId: input.userId,
          quantityKg: kgChanged ? computed.quantityKg.toString() : null,
          bags: computed.bags,
          containerNumber: identityChanged ? computed.containerNumber : null,
          lotNumber: identityChanged ? computed.lotNumber : null,
          batchNumber: identityChanged ? computed.batchNumber : null,
          reason: input.reason ?? null,
        });
        if (kgChanged) {
          changes.push(`${label}: ${toQuantity(existing.quantityKg).toString()} → ${toQuantity(computed.quantityKg).toString()} KG`);
          booksChange = true;
        }
        if (identityChanged) changes.push(`${label}: lot, batch or container number changed`);
      }
    }

    // --- containers added -----------------------------------------------------
    for (const [index, line] of input.lines.entries()) {
      if (line.id) continue;
      const computed = totals.lines[index];
      // Opened the way any container added to an approved order is; its
      // money is then set from the one calculation below with the rest.
      const slot = computed.containerSlot;
      const intoShipmentId = slot !== null ? shipmentOfSlot.get(slot) ?? null : null;
      const added = await addContainerToOrder({
        companyId: input.companyId,
        contractId: before.id,
        userId: input.userId,
        containerSlot: slot,
        intoShipmentId,
        itemId: computed.itemId,
        quantityKg: computed.quantityKg.toString(),
        unitPriceKg: computed.unitPriceKg.toString(),
        bags: computed.bags,
        containerNumber: computed.containerNumber,
        lotNumber: computed.lotNumber,
        batchNumber: computed.batchNumber,
        reason: input.reason ?? null,
      });
      rowOf.set(index, added.lineId);
      if (slot !== null && !intoShipmentId) shipmentOfSlot.set(slot, added.shipmentId);
      changes.push(intoShipmentId ? `Coffee added to container ${slot}` : `Container ${added.lineNumber} added`);
      booksChange = true;
    }

    // --- every row's money, from the one calculation -------------------------
    for (const [index] of input.lines.entries()) {
      const lineId = rowOf.get(index)!;
      const computed = totals.lines[index];
      await tx.purchaseContractLine.update({
        where: { id: lineId },
        data: {
          itemId: computed.itemId,
          quantity: computed.quantity,
          unit: computed.unit,
          quantityKg: computed.quantityKg,
          bags: computed.bags,
          bagWeightKg: computed.bagWeightKg,
          unitPrice: computed.unitPrice,
          unitPriceKg: computed.unitPriceKg,
          lineSubtotal: computed.lineSubtotal,
          freightAllocated: computed.freightAllocated,
          otherChargesAllocated: computed.otherChargesAllocated,
          lineTotal: computed.lineTotal,
          unitCostKg: computed.unitCostKg,
          taxCodeId: computed.taxCodeId,
          taxRatePct: computed.taxRatePct,
          taxAmount: computed.taxAmount,
          taxAmountUsd: computed.taxAmountUsd,
          notes: computed.notes,
          containerSlot: computed.containerSlot,
          containers: computed.containers,
        },
      });
      // The bag count on a container still at sea is the order's to say; once
      // received, it is what the warehouse counted.
      const own = await tx.batch.findMany({
        where: { purchaseContractId: before.id, status: 'ACTIVE', purchaseContractLineId: lineId },
        select: { id: true, shipmentId: true, receivedQuantityKg: true },
      });
      if (own.length === 1 && own[0].shipmentId && dec(own[0].receivedQuantityKg).isZero()) {
        await tx.batch.update({ where: { id: own[0].id }, data: { orderedBags: computed.bags, bagWeightKg: computed.bagWeightKg } });
        // A container's bags are its coffees' bags added up.
        const boxBags = await tx.batch.aggregate({ where: { shipmentId: own[0].shipmentId, status: 'ACTIVE' }, _sum: { orderedBags: true } });
        await tx.shipment.update({ where: { id: own[0].shipmentId }, data: { bags: boxBags._sum.orderedBags ?? computed.bags } });
      }
    }

    const { dueDate, termDays } = resolveDueDate(input.contractDate, input.dueDate, vendor.paymentTermDays);
    const after = await tx.purchaseContract.update({
      where: { id: before.id },
      data: {
        contractReference: reference,
        supplierContractNo: input.supplierContractNo ?? null,
        contractDate: input.contractDate,
        vendorId: vendor.id,
        origin: input.origin ?? null,
        currency,
        rateToUsd: dec(input.rateToUsd),
        rateLocalPerUsd: localRate,
        // One rate per order: whatever is saved here is the rate. A second rate
        // left from the earlier two-rate model is folded in and cleared.
        actualRateLocalPerUsd: null,
        actualRateSetAt: null,
        actualRateSetById: null,
        actualRateNote: null,
        subtotal: totals.subtotal,
        freightAmount: totals.freightAmount,
        otherCharges: totals.otherCharges,
        totalValue: totals.totalValue,
        totalValueUsd: totals.totalValueUsd,
        taxAmount: totals.taxAmount,
        taxAmountUsd: totals.taxAmountUsd,
        containers: slotted ? totals.totalContainers : (input.containers ?? input.lines.length),
        totalBags: totals.totalBags,
        incoterm: input.incoterm ?? before.incoterm,
        portOfLoading: input.portOfLoading ?? null,
        destination: input.destination ?? null,
        expectedShipmentDate: input.expectedShipmentDate ?? null,
        paymentTermDays: termDays,
        dueDate,
        notes: input.notes ?? null,
      },
      include: { lines: { orderBy: { lineNumber: 'asc' } }, shipments: { select: { id: true } } },
    });

    // Every shipment of the order carries the order's supplier and route.
    await tx.shipment.updateMany({
      where: { purchaseContractId: before.id },
      data: {
        vendorId: vendor.id,
        origin: after.origin,
        destination: after.destination,
        portOfLoading: after.portOfLoading,
        incoterm: after.incoterm,
      },
    });

    // --- the coffee's cost follows the price ---------------------------------
    const moved = await restateBatchCosts(tx, {
      companyId: input.companyId,
      contractId: before.id,
      currency,
      rateToUsd: dec(input.rateToUsd),
      lines: after.lines,
      oldLocalRate: dec(before.rateLocalPerUsd),
      newLocalRate: localRate,
    });

    // --- the books ------------------------------------------------------------
    if (booksChange) await repostOrder(tx, {
      companyId: input.companyId,
      userId: input.userId,
      contract: after,
      vendor,
      companyCountry: companyRow.country,
      localCurrency: company.localCurrency,
      reason: input.reason?.trim() || 'Order corrected',
    });

    if (moved.shelfUsd.isZero() === false || moved.soldUsd.isZero() === false || moved.localMoved) {
      await postCostFollowsCoffee(tx, {
        companyId: input.companyId,
        userId: input.userId,
        contractId: before.id,
        reference,
        localCurrency: company.localCurrency,
        rateLocalPerUsd: localRate,
        byShipment: moved.byShipment,
      });
    }

    // What changed on the order itself, for the audit log.
    const header: Array<[string, unknown, unknown]> = [
      ['reference', before.contractReference, reference],
      ['supplier', before.vendor.vendorName, vendor.vendorName],
      ['date', before.contractDate.toISOString().slice(0, 10), input.contractDate.toISOString().slice(0, 10)],
      ['currency', before.currency, currency],
      ['rate to USD', before.rateToUsd.toString(), dec(input.rateToUsd).toString()],
      // The rate the client saw on the order before, and the one saved now.
      ['USD/local rate', effectiveLocalRate(before).toString(), localRate.toString()],
      ['total', before.totalValue.toString(), totals.totalValue.toString()],
    ];
    for (const [field, was, now] of header) {
      if (String(was) !== String(now)) changes.push(`${field}: ${String(was)} → ${String(now)}`);
    }

    await writeAudit(tx, {
      companyId: input.companyId,
      userId: input.userId,
      action: 'PURCHASE_CONTRACT_EDITED',
      entityType: 'PurchaseContract',
      entityId: before.id,
      before: {
        reference: before.contractReference,
        supplier: before.vendor.vendorName,
        date: before.contractDate,
        currency: before.currency,
        rateToUsd: before.rateToUsd.toString(),
        // The order's USD/MAD rate history, one edit at a time (§3 of 19 Oct).
        rateLocalPerUsd: effectiveLocalRate(before).toString(),
        totalValue: before.totalValue.toString(),
        lines: before.lines.map((l) => ({ line: l.lineNumber, itemId: l.itemId, kg: l.quantityKg.toString(), price: l.unitPrice.toString() })),
      },
      after: {
        reference,
        supplier: vendor.vendorName,
        date: input.contractDate,
        currency,
        rateToUsd: dec(input.rateToUsd).toString(),
        rateLocalPerUsd: localRate.toString(),
        totalValue: totals.totalValue.toString(),
        lines: after.lines.map((l) => ({ line: l.lineNumber, itemId: l.itemId, kg: l.quantityKg.toString(), price: l.unitPrice.toString() })),
        changes,
        reason: input.reason?.trim() || null,
        costMovedToStockUsd: moved.shelfUsd.toString(),
        costMovedToSalesUsd: moved.soldUsd.toString(),
      },
    });

    return { id: before.id, changes };
  });
}

/**
 * Each batch's cost at the corrected price, and where the difference went.
 *
 * The share of the difference is split by kilograms in the same three places
 * a late landed cost goes: what is sold, what is still at sea, and the rest on
 * the shelf. The sold share is written onto the invoices that sold it, so
 * every margin report moves with the ledger.
 */
async function restateBatchCosts(
  tx: Tx,
  params: {
    companyId: string;
    contractId: string;
    currency: string;
    rateToUsd: Decimal;
    lines: Array<{ id: string; unitCostKg: Decimal }>;
    /** The order's local rate before and after this correction. */
    oldLocalRate: Decimal;
    newLocalRate: Decimal;
  },
) {
  const unitCostOf = new Map(params.lines.map((l) => [l.id, dec(l.unitCostKg)]));
  const shipments = await tx.shipment.findMany({
    where: { purchaseContractId: params.contractId },
    select: { id: true, purchaseContractLineId: true },
  });
  const lineOfShipment = new Map(shipments.map((s) => [s.id, s.purchaseContractLineId]));
  const batches = await tx.batch.findMany({
    where: { purchaseContractId: params.contractId, status: 'ACTIVE' },
    select: {
      id: true,
      shipmentId: true,
      purchaseContractLineId: true,
      orderedQuantityKg: true,
      receivedQuantityKg: true,
      soldQuantityKg: true,
      purchaseCostUsd: true,
      capitalisedCostUsd: true,
    },
    orderBy: { id: 'asc' },
  }).then((rows) => rows.map((r) => ({ ...r, shipmentId: r.shipmentId! })));

  let shelfUsd = dec(0);
  let soldUsd = dec(0);
  const byShipment = new Map<string, { shelfUsd: Decimal; soldUsd: Decimal; shelfLocal: Decimal; soldLocal: Decimal }>();
  const rowOf = (shipmentId: string) => {
    const row = byShipment.get(shipmentId) ?? { shelfUsd: dec(0), soldUsd: dec(0), shelfLocal: dec(0), soldLocal: dec(0) };
    byShipment.set(shipmentId, row);
    return row;
  };
  const rateMove = dec(params.newLocalRate).minus(dec(params.oldLocalRate));

  for (const batch of batches) {
    const lineId = batch.purchaseContractLineId ?? lineOfShipment.get(batch.shipmentId) ?? (params.lines.length === 1 ? params.lines[0].id : null);
    const unitCost = lineId ? unitCostOf.get(lineId) : undefined;
    if (!unitCost) continue;

    await lockBatch(tx, params.companyId, batch.id);
    const unitCostUsd = toUnitCost(params.currency === 'USD' ? unitCost : unitCost.dividedBy(params.rateToUsd));
    const orderedKg = dec(batch.orderedQuantityKg);
    const purchaseCostUsd = toMoney(orderedKg.times(unitCostUsd));
    const deltaUsd = toMoney(purchaseCostUsd.minus(dec(batch.purchaseCostUsd)));
    const landedUnitCostUsd = orderedKg.greaterThan(0)
      ? toUnitCost(purchaseCostUsd.plus(dec(batch.capitalisedCostUsd)).dividedBy(orderedKg))
      : unitCostUsd;

    await tx.batch.update({
      where: { id: batch.id },
      data: { unitCost, currency: params.currency, unitCostUsd, purchaseCostUsd, landedUnitCostUsd },
    });
    if (orderedKg.lessThanOrEqualTo(0)) continue;

    const soldKg = Decimal_min(await documentSoldKg(tx, params.companyId, batch.id), dec(batch.soldQuantityKg));

    /*
     * A new local rate on coffee that has already left transit.
     *
     * The re-posted order puts the whole order into transit at the new rate,
     * but the goods receipt took the received coffee out at the old one. In
     * dollars the two still cancel; in dirhams they do not, and the
     * difference sat in Inventory in Transit for coffee long since in the
     * warehouse — MAD 177,928.80 on an order of USD 254,184 moved from 9.60
     * to 10.30. The dirhams follow the coffee: the share still on the shelf
     * to stock, the share sold to cost of sales. Valued on the dollars the
     * coffee left transit at, before this correction; any change in those
     * dollars is moved below at the new rate.
     */
    if (!rateMove.isZero()) {
      const receivedKg = Decimal_min(dec(batch.receivedQuantityKg), orderedKg);
      const leftUsd = dec(batch.purchaseCostUsd).times(receivedKg).dividedBy(orderedKg);
      const soldLocal = toMoney(dec(batch.purchaseCostUsd).times(Decimal_min(soldKg, receivedKg)).dividedBy(orderedKg).times(rateMove));
      const shelfLocal = toMoney(leftUsd.times(rateMove).minus(soldLocal));
      const row = rowOf(batch.shipmentId);
      row.shelfLocal = row.shelfLocal.plus(shelfLocal);
      row.soldLocal = row.soldLocal.plus(soldLocal);
    }
    if (deltaUsd.isZero()) continue;

    const atSeaKg = Decimal_max(orderedKg.minus(dec(batch.receivedQuantityKg)), dec(0));
    const soldShare = toMoney(deltaUsd.times(soldKg).dividedBy(orderedKg));
    const atSeaShare = toMoney(deltaUsd.times(atSeaKg).dividedBy(orderedKg));
    const shelfShare = toMoney(deltaUsd.minus(soldShare).minus(atSeaShare));

    if (!soldShare.isZero()) {
      await restateSoldCost(tx, { companyId: params.companyId, batchId: batch.id, trueUpUsd: soldShare });
    }
    shelfUsd = shelfUsd.plus(shelfShare);
    soldUsd = soldUsd.plus(soldShare);
    const row = rowOf(batch.shipmentId);
    row.shelfUsd = row.shelfUsd.plus(shelfShare);
    row.soldUsd = row.soldUsd.plus(soldShare);
  }

  // Roasted coffee made from these batches carries their new price too.
  await refreshRoastedCosts(tx, batches.map((b) => b.id));

  const localMoved = [...byShipment.values()].some((r) => !r.shelfLocal.isZero() || !r.soldLocal.isZero());
  return { shelfUsd: toMoney(shelfUsd), soldUsd: toMoney(soldUsd), localMoved, byShipment };
}

/**
 * Correct the kilograms of a container that has already been received.
 *
 * The client entered more coffee on a shipment than was loaded, received it,
 * and could not put it right anywhere. Here the order's kilograms, the
 * batch, the goods receipt and the warehouse stock all take the corrected
 * figure together:
 *
 *   - the difference leaves (or joins) the warehouse stock as a correction
 *     of the receipt, so "received" reads the corrected weight;
 *   - the purchase cost of those kilograms leaves (or joins) stock against
 *     goods in transit, which the re-posted order has just lowered (or
 *     raised) by the same amount, so the supplier is owed the corrected
 *     total and in transit ends at nothing;
 *   - the order's costs, now spread over fewer (or more) kilograms, change
 *     the cost of each one: the share on coffee already sold goes to cost of
 *     sales and onto the invoices that sold it.
 *
 * Refused when there is not that much coffee left to take out (it has been
 * sold, moved on or set aside), when the container was received as several
 * batches, or when it would fall below what has already been sold.
 */
async function correctReceivedKilograms(
  tx: Tx,
  params: {
    companyId: string;
    userId: string;
    contractId: string;
    reference: string;
    rateLocalPerUsd: Decimal;
    batches: BatchRow[];
    lineKg: Decimal;
    newKg: Decimal;
    newBags: number;
    label: string;
    reason: string | null;
  },
) {
  if (params.batches.length !== 1) {
    throw new BusinessRuleError(`${params.label} was received as several batches, so its kilograms cannot be corrected here. Take the receipt back first.`);
  }
  if (params.newKg.lessThanOrEqualTo(0)) throw new BusinessRuleError(`${params.label}: the quantity must be more than zero.`);
  const locked = await lockBatch(tx, params.companyId, params.batches[0].id);
  const batch = await tx.batch.findUniqueOrThrow({
    where: { id: locked.id },
    select: {
      id: true, batchNumber: true, itemId: true, containerId: true, shipmentId: true, orderedQuantityKg: true, receivedQuantityKg: true,
      soldQuantityKg: true, purchaseCostUsd: true, capitalisedCostUsd: true, unitCostUsd: true, landedUnitCostUsd: true, bagWeightKg: true,
    },
  });
  const orderedKg = dec(batch.orderedQuantityKg);
  const receivedKg = dec(batch.receivedQuantityKg);
  const soldKg = dec(batch.soldQuantityKg);
  const newKg = params.newKg;
  // Fully received, the warehouse takes the whole correction; part received,
  // only what would now be more than the whole order.
  const newReceivedKg = receivedKg.greaterThanOrEqualTo(orderedKg) ? newKg : Decimal_min(receivedKg, newKg);
  const stockDelta = toQuantity(newReceivedKg.minus(receivedKg));
  if (newKg.lessThan(soldKg)) {
    throw new BusinessRuleError(`${params.label}: ${soldKg.toFixed(3)} KG of batch ${batch.batchNumber} has already been sold, so it cannot be less than that.`);
  }

  // --- the warehouse stock ------------------------------------------------------
  const receiptLines = await tx.goodsReceiptLine.findMany({
    where: { batchId: batch.id, goodsReceipt: { status: 'POSTED' } },
    select: { id: true, quantityKg: true, bags: true, goodsReceipt: { select: { id: true, grnNumber: true, warehouseId: true, receiptDate: true } } },
    orderBy: { goodsReceipt: { receiptDate: 'desc' } },
  });
  const perBagKg = dec(batch.bagWeightKg).greaterThan(0) ? dec(batch.bagWeightKg) : null;
  const bagsFor = (kg: Decimal) => (perBagKg ? Number(kg.dividedBy(perBagKg).toDecimalPlaces(0)) : 0);
  if (!stockDelta.isZero()) {
    const receipt = receiptLines[0];
    if (!receipt) throw new BusinessRuleError(`${params.label} has no goods receipt to correct.`);
    const note = `${params.reference}: ${params.label} corrected ${orderedKg.toString()} → ${newKg.toString()} KG${params.reason?.trim() ? ` — ${params.reason.trim()}` : ''}`;
    const move = async (warehouseId: string, kg: Decimal) =>
      recordMovement(tx, {
        companyId: params.companyId,
        batchId: batch.id,
        itemId: batch.itemId,
        warehouseId,
        containerId: batch.containerId,
        shipmentId: batch.shipmentId,
        // A correction of what was received, so "received" reads the new weight.
        transactionType: 'RECEIPT',
        quantityKg: kg,
        bags: bagsFor(kg),
        unitCost: batch.landedUnitCostUsd,
        referenceType: 'GOODS_RECEIPT',
        referenceId: receipt.goodsReceipt.id,
        transactionDate: new Date(),
        notes: note,
        createdById: params.userId,
      });
    if (stockDelta.greaterThan(0)) {
      await move(receipt.goodsReceipt.warehouseId, stockDelta);
    } else {
      // Out of the receiving warehouse first, then wherever the rest is.
      const balances = await tx.inventoryBalance.findMany({ where: { batchId: batch.id, availableKg: { gt: 0 } }, select: { warehouseId: true, availableKg: true } });
      balances.sort((a, b) => (a.warehouseId === receipt.goodsReceipt.warehouseId ? -1 : b.warehouseId === receipt.goodsReceipt.warehouseId ? 1 : dec(b.availableKg).comparedTo(dec(a.availableKg))));
      const available = balances.reduce((t, b) => t.plus(dec(b.availableKg)), dec(0));
      let left = stockDelta.negated();
      if (available.lessThan(left)) {
        throw new BusinessRuleError(
          `${params.label}: only ${available.toFixed(3)} KG of batch ${batch.batchNumber} is still in stock, so ${left.toFixed(3)} KG cannot be taken off. The rest has been sold, moved or set aside — correct those first.`,
        );
      }
      for (const b of balances) {
        if (left.isZero()) break;
        const take = Decimal_min(left, dec(b.availableKg));
        await move(b.warehouseId, take.negated());
        left = left.minus(take);
      }
    }
    await tx.goodsReceiptLine.update({
      where: { id: receipt.id },
      data: { quantityKg: toQuantity(dec(receipt.quantityKg).plus(stockDelta)), bags: Math.max(0, receipt.bags + bagsFor(stockDelta)) },
    });
  }

  // --- the batch, the container, the shipment ----------------------------------
  const unitCostUsd = dec(batch.unitCostUsd);
  await tx.batch.update({
    where: { id: batch.id },
    data: {
      orderedQuantityKg: newKg,
      orderedBags: params.newBags,
      inTransitQuantityKg: Decimal_max(newKg.minus(newReceivedKg), dec(0)),
      // At the price as it stood: a price corrected in the same save moves after.
      purchaseCostUsd: toMoney(newKg.times(unitCostUsd)),
      landedUnitCostUsd: toUnitCost(toMoney(newKg.times(unitCostUsd)).plus(dec(batch.capitalisedCostUsd)).dividedBy(newKg)),
    },
  });
  if (batch.shipmentId) {
    const box = await tx.batch.findMany({ where: { shipmentId: batch.shipmentId, status: 'ACTIVE' }, select: { orderedQuantityKg: true, orderedBags: true } });
    const boxKg = toQuantity(box.reduce((t, r) => t.plus(dec(r.orderedQuantityKg)), dec(0)));
    const boxBags = box.reduce((t, r) => t + r.orderedBags, 0);
    await tx.shipment.update({ where: { id: batch.shipmentId }, data: { quantityKg: boxKg, bags: boxBags } });
    if (batch.containerId) await tx.container.update({ where: { id: batch.containerId }, data: { netWeightKg: boxKg, bags: boxBags } });
  }

  // --- the books ------------------------------------------------------------------
  // The purchase cost of the kilograms taken off (or added) leaves stock
  // against transit; the order's costs re-spread over the new weight move the
  // sold share between stock and cost of sales.
  const movedUsd = toMoney(stockDelta.abs().times(unitCostUsd));
  const capitalised = dec(batch.capitalisedCostUsd);
  const soldShareUsd = soldKg.greaterThan(0) && capitalised.greaterThan(0)
    ? toMoney(soldKg.times(capitalised.dividedBy(newKg).minus(capitalised.dividedBy(orderedKg))))
    : dec(0);
  const lines: Parameters<typeof postJournalEntry>[1]['lines'] = [];
  const tag = { purchaseContractId: params.contractId, shipmentId: batch.shipmentId, batchId: batch.id, itemId: batch.itemId };
  const add = (accountKey: AccountKey, signedUsd: Decimal, description: string) => {
    if (signedUsd.isZero()) return;
    lines.push({ accountKey, direction: signedUsd.isPositive() ? 'DEBIT' : 'CREDIT', currency: 'USD', amount: signedUsd.abs(), rateToUsd: '1', description, ...tag });
  };
  const sign = stockDelta.isNegative() ? -1 : 1;
  add(ACCOUNT_KEYS.INVENTORY, movedUsd.times(sign), sign < 0 ? 'Kilograms entered in excess taken out of stock' : 'Kilograms missing from the receipt added to stock');
  add(ACCOUNT_KEYS.INVENTORY_IN_TRANSIT, movedUsd.times(-sign), 'Order corrected to the same weight');
  add(ACCOUNT_KEYS.COST_OF_GOODS_SOLD, soldShareUsd, 'Order costs re-spread over the corrected weight: coffee already sold');
  add(ACCOUNT_KEYS.INVENTORY, soldShareUsd.negated(), 'Order costs re-spread over the corrected weight');
  if (lines.length > 0) {
    const company = await getCompanyContext(tx, params.companyId);
    await postJournalEntry(tx, {
      companyId: params.companyId,
      entryDate: new Date(),
      description: `${params.reference}: ${params.label} corrected ${orderedKg.toString()} → ${newKg.toString()} KG — stock and cost follow`,
      sourceType: 'INVENTORY_ADJUSTMENT',
      sourceId: `received-kg:${batch.id}:${Date.now()}`,
      createdById: params.userId,
      localCurrency: company.localCurrency,
      rateLocalPerUsd: params.rateLocalPerUsd,
      lines,
    });
  }
  if (!soldShareUsd.isZero()) await restateSoldCost(tx, { companyId: params.companyId, batchId: batch.id, trueUpUsd: soldShareUsd });

  await writeAudit(tx, {
    companyId: params.companyId,
    userId: params.userId,
    action: 'RECEIVED_KG_CORRECTED',
    entityType: 'Batch',
    entityId: batch.id,
    before: { orderedKg: orderedKg.toString(), receivedKg: receivedKg.toString(), batch: batch.batchNumber },
    after: { orderedKg: newKg.toString(), receivedKg: newReceivedKg.toString(), stockMovedKg: stockDelta.toString(), costMovedUsd: movedUsd.toString(), soldShareUsd: soldShareUsd.toString(), reason: params.reason },
  });
}

const Decimal_min = (a: Decimal, b: Decimal) => (a.lessThan(b) ? a : b);
const Decimal_max = (a: Decimal, b: Decimal) => (a.greaterThan(b) ? a : b);

/**
 * Take back the order's own postings and post it once more, as it now reads.
 *
 * Only the order's own entries: its approval and any container corrections
 * against it. The goods receipts, costs and sales that followed are their own
 * documents and stay exactly as they are.
 */
async function repostOrder(
  tx: Tx,
  params: {
    companyId: string;
    userId: string;
    contract: {
      id: string;
      contractReference: string;
      contractDate: Date;
      currency: string;
      rateToUsd: Decimal;
      rateLocalPerUsd: Decimal;
      totalValue: Decimal;
      totalValueUsd: Decimal;
      taxAmount: Decimal;
      taxAmountUsd: Decimal;
      shipments: Array<{ id: string }>;
    };
    vendor: { id: string; vendorName: string; country: string | null };
    companyCountry: string | null;
    localCurrency: string;
    reason: string;
  },
) {
  const { contract } = params;
  const live = await tx.journalEntry.findMany({
    where: {
      companyId: params.companyId,
      sourceType: 'PURCHASE_CONTRACT',
      sourceId: contract.id,
      status: 'POSTED',
      isReversal: false,
      reversedBy: { is: null },
    },
    select: { id: true },
    orderBy: { sourceSeq: 'asc' },
  });
  const today = new Date();
  for (const entry of live) {
    await reverseJournalEntry(tx, {
      companyId: params.companyId,
      sourceType: 'PURCHASE_CONTRACT',
      sourceId: contract.id,
      entryId: entry.id,
      createdById: params.userId,
      entryDate: today,
      reason: params.reason,
    });
  }

  const payable = supplierGrossPayable({
    netAmount: contract.totalValue,
    taxAmount: contract.taxAmount,
    netAmountUsd: contract.totalValueUsd,
    taxAmountUsd: contract.taxAmountUsd,
    vendorCountry: params.vendor.country,
    companyCountry: params.companyCountry,
  });
  const taxOnSupplier = payable.taxOnSupplierInvoice && dec(contract.taxAmount).greaterThan(0);
  const oneShipment = contract.shipments.length === 1 ? { shipmentId: contract.shipments[0].id } : {};

  await postJournalEntry(tx, {
    companyId: params.companyId,
    entryDate: contract.contractDate,
    description: `Purchase order ${contract.contractReference} — ${params.vendor.vendorName}`,
    sourceType: 'PURCHASE_CONTRACT',
    sourceId: contract.id,
    createdById: params.userId,
    localCurrency: params.localCurrency,
    rateLocalPerUsd: contract.rateLocalPerUsd,
    lines: [
      {
        accountKey: ACCOUNT_KEYS.INVENTORY_IN_TRANSIT,
        direction: 'DEBIT',
        currency: contract.currency,
        amount: contract.totalValue,
        rateToUsd: contract.rateToUsd,
        description: 'Coffee purchased, in transit',
        purchaseContractId: contract.id,
        vendorId: params.vendor.id,
        ...oneShipment,
      },
      ...(taxOnSupplier
        ? [
            {
              accountKey: ACCOUNT_KEYS.VAT_INPUT,
              direction: 'DEBIT' as const,
              currency: contract.currency,
              amount: contract.taxAmount,
              rateToUsd: contract.rateToUsd,
              description: `Input tax on ${contract.contractReference}`,
              purchaseContractId: contract.id,
            },
          ]
        : []),
      {
        accountKey: ACCOUNT_KEYS.ACCOUNTS_PAYABLE,
        direction: 'CREDIT',
        currency: contract.currency,
        amount: payable.amount,
        rateToUsd: contract.rateToUsd,
        description: `Payable to ${params.vendor.vendorName}`,
        vendorId: params.vendor.id,
        purchaseContractId: contract.id,
        ...oneShipment,
      },
    ],
  });
}

/**
 * The price difference on coffee that has left transit.
 *
 * The goods receipt moved the coffee from in transit to stock at the old
 * price, and each sale moved it on to cost of sales. The re-posted order puts
 * the whole corrected value in transit, so the difference on coffee no longer
 * there is moved to where the coffee now is. Posted under its own source so a
 * later correction of the same order, which re-posts only the order's own
 * entries, leaves this one standing — each correction moves only its own
 * difference.
 */
async function postCostFollowsCoffee(
  tx: Tx,
  params: {
    companyId: string;
    userId: string;
    contractId: string;
    reference: string;
    localCurrency: string;
    rateLocalPerUsd: Decimal;
    byShipment: Map<string, { shelfUsd: Decimal; soldUsd: Decimal; shelfLocal: Decimal; soldLocal: Decimal }>;
  },
) {
  type Line = Parameters<typeof postJournalEntry>[1]['lines'][number];
  const lines: Line[] = [];
  const add = (accountKey: string, amount: Decimal, shipmentId: string, description: string) => {
    if (amount.isZero()) return;
    lines.push({
      accountKey,
      direction: amount.greaterThan(0) ? 'DEBIT' : 'CREDIT',
      currency: 'USD',
      amount: amount.abs(),
      rateToUsd: 1,
      description,
      purchaseContractId: params.contractId,
      shipmentId,
    } as Line);
  };
  // Dirhams alone: the rate moved, the dollars did not.
  const addLocal = (accountKey: string, amount: Decimal, shipmentId: string, description: string) => {
    if (amount.isZero()) return;
    lines.push({
      accountKey,
      direction: amount.greaterThan(0) ? 'DEBIT' : 'CREDIT',
      currency: params.localCurrency,
      amount: amount.abs(),
      rateToUsd: params.rateLocalPerUsd,
      description,
      purchaseContractId: params.contractId,
      shipmentId,
      localOnly: true,
    } as Line);
  };
  for (const [shipmentId, row] of params.byShipment) {
    add(ACCOUNT_KEYS.INVENTORY, row.shelfUsd, shipmentId, 'Price correction on coffee in stock');
    add(ACCOUNT_KEYS.COST_OF_GOODS_SOLD, row.soldUsd, shipmentId, 'Price correction on coffee already sold');
    add(ACCOUNT_KEYS.INVENTORY_IN_TRANSIT, row.shelfUsd.plus(row.soldUsd).negated(), shipmentId, 'Price correction moved out of transit');
    addLocal(ACCOUNT_KEYS.INVENTORY, row.shelfLocal, shipmentId, 'Rate correction on coffee in stock');
    addLocal(ACCOUNT_KEYS.COST_OF_GOODS_SOLD, row.soldLocal, shipmentId, 'Rate correction on coffee already sold');
    addLocal(ACCOUNT_KEYS.INVENTORY_IN_TRANSIT, row.shelfLocal.plus(row.soldLocal).negated(), shipmentId, 'Rate correction moved out of transit');
  }
  if (lines.length < 2) return;

  await postJournalEntry(tx, {
    companyId: params.companyId,
    entryDate: new Date(),
    description: `${params.reference}: price or rate corrected on coffee already received`,
    sourceType: 'LANDED_COST',
    sourceId: params.contractId,
    createdById: params.userId,
    localCurrency: params.localCurrency,
    rateLocalPerUsd: params.rateLocalPerUsd,
    lines,
  });
}

/** A container's coffee, before anything has been received. */
async function changeContainerCoffee(
  tx: Tx,
  params: { companyId: string; lineId: string; itemId: string; batches: BatchRow[]; label: string },
) {
  for (const batch of params.batches) {
    const sharing = await tx.batch.count({ where: { lotId: batch.lotId, NOT: { id: batch.id } } });
    if (sharing > 0) {
      throw new BusinessRuleError(
        `${params.label} shares its lot number with another container. Give it a lot number of its own before changing its coffee.`,
      );
    }
    await tx.lot.update({ where: { id: batch.lotId }, data: { itemId: params.itemId } });
    await tx.batch.update({ where: { id: batch.id }, data: { itemId: params.itemId } });
    await tx.shipment.updateMany({ where: { id: batch.shipmentId, purchaseContractLineId: params.lineId }, data: { itemId: params.itemId } });
  }
}

/**
 * Take a container off the order, when nothing has happened to it.
 *
 * Everything that could depend on it is counted first and named in the
 * refusal: a receipt, a cost, a sale, a stock movement. The order's own
 * postings mention the container's shipment for analysis only, and those are
 * re-posted by the correction anyway, so that mention is cleared.
 */
async function removeUntouchedContainer(
  tx: Tx,
  params: {
    companyId: string;
    contractId: string;
    line: { id: string; lineNumber: number };
    batches: BatchRow[];
    label: string;
  },
) {
  const batchIds = params.batches.map((b) => b.id);
  const shipmentIds = [...new Set(params.batches.map((b) => b.shipmentId))];
  const containers = await tx.batch.findMany({ where: { id: { in: batchIds } }, select: { containerId: true } });
  const containerIds = containers.map((c) => c.containerId).filter(Boolean) as string[];

  const [receipts, receiptLines, movements, invoiceLines, invoices, expenses, transfers, credits, counts, money, allocations] =
    await Promise.all([
      tx.goodsReceipt.count({ where: { shipmentId: { in: shipmentIds } } }),
      tx.goodsReceiptLine.count({ where: { batchId: { in: batchIds } } }),
      tx.inventoryTransaction.count({ where: { OR: [{ batchId: { in: batchIds } }, { shipmentId: { in: shipmentIds } }] } }),
      tx.salesInvoiceLine.count({ where: { OR: [{ batchId: { in: batchIds } }, { shipmentId: { in: shipmentIds } }] } }),
      tx.salesInvoice.count({ where: { shipmentId: { in: shipmentIds } } }),
      tx.expense.count({
        where: {
          OR: [
            { shipmentId: { in: shipmentIds } },
            { batchId: { in: batchIds } },
            ...(containerIds.length ? [{ containerId: { in: containerIds } }] : []),
          ],
        },
      }),
      tx.stockTransferLine.count({ where: { batchId: { in: batchIds } } }),
      tx.creditNoteLine.count({ where: { batchId: { in: batchIds } } }),
      tx.stockCountLine.count({ where: { batchId: { in: batchIds } } }),
      Promise.all([
        tx.receipt.count({ where: { shipmentId: { in: shipmentIds } } }),
        tx.payment.count({ where: { shipmentId: { in: shipmentIds } } }),
      ]).then(([a, b]) => a + b),
      tx.overheadAllocationLine.count({ where: { shipmentId: { in: shipmentIds } } }),
    ]);

  // A cost booked to the whole order is spread onto every container, even one
  // it was not filed under; taking the container away would lose that share.
  const spread =
    params.batches.some((b) => !dec(b.capitalisedCostUsd).isZero()) ||
    (await tx.expenseBatchShare.count({ where: { batchId: { in: batchIds } } })) > 0;

  const blockers = [
    spread && 'shipment costs spread onto it',
    receipts + receiptLines > 0 && 'a goods receipt',
    movements > 0 && 'stock movements',
    invoiceLines + invoices + credits > 0 && 'a sale',
    expenses > 0 && 'a cost booked to it',
    transfers > 0 && 'a stock transfer',
    counts > 0 && 'a stock count',
    money > 0 && 'a receipt or payment',
    allocations > 0 && 'an overhead allocation',
  ].filter(Boolean);
  if (blockers.length > 0) {
    throw new BusinessRuleError(
      `${params.label} cannot be taken off the order because it already has ${blockers.join(', ')}. Take those back first, or keep the container and correct it instead.`,
    );
  }

  // Journal lines that name the shipment or batch for analysis. Only the
  // order's own entries can, at this point, and those are re-posted below.
  const foreign = await tx.journalLine.count({
    where: {
      OR: [{ shipmentId: { in: shipmentIds } }, { batchId: { in: batchIds } }],
      NOT: { journalEntry: { sourceType: 'PURCHASE_CONTRACT', sourceId: params.contractId } },
    },
  });
  if (foreign > 0) {
    throw new BusinessRuleError(`${params.label} is referred to by other entries in the books, so it cannot be taken off the order.`);
  }
  await tx.journalLine.updateMany({
    where: { OR: [{ shipmentId: { in: shipmentIds } }, { batchId: { in: batchIds } }] },
    data: { shipmentId: null, batchId: null },
  });

  await tx.inventoryBalance.deleteMany({ where: { batchId: { in: batchIds } } });
  await tx.batch.deleteMany({ where: { id: { in: batchIds } } });
  for (const containerId of containerIds) {
    const stillUsed = await tx.batch.count({ where: { containerId } });
    if (stillUsed === 0) await tx.container.delete({ where: { id: containerId } });
  }
  // Container rows filed on the shipment without coffee of their own go with
  // it; any that carry another row's coffee are only detached.
  for (const container of await tx.container.findMany({ where: { shipmentId: { in: shipmentIds } }, select: { id: true } })) {
    const stillUsed = await tx.batch.count({ where: { containerId: container.id } });
    if (stillUsed === 0) await tx.container.delete({ where: { id: container.id } });
    else await tx.container.update({ where: { id: container.id }, data: { shipmentId: null } });
  }
  for (const lotId of [...new Set(params.batches.map((b) => b.lotId))]) {
    const stillUsed = await tx.batch.count({ where: { lotId } });
    if (stillUsed === 0) await tx.lot.delete({ where: { id: lotId } });
  }
  // A shipment still carrying another coffee stays — a container with one
  // item less — with its history and its totals restated.
  for (const shipmentId of shipmentIds) {
    const left = await tx.batch.findMany({ where: { shipmentId }, select: { orderedQuantityKg: true, orderedBags: true, purchaseContractLineId: true } });
    if (left.length === 0) {
      await tx.shipmentStatusHistory.deleteMany({ where: { shipmentId } });
      await tx.shipmentDocumentStatusHistory.deleteMany({ where: { shipmentId } });
      await tx.shipment.delete({ where: { id: shipmentId } });
    } else {
      const kept = await tx.shipment.findUniqueOrThrow({ where: { id: shipmentId }, select: { purchaseContractLineId: true } });
      await tx.shipment.update({
        where: { id: shipmentId },
        data: {
          quantityKg: toQuantity(left.reduce((t, b) => t.plus(b.orderedQuantityKg), dec(0))),
          bags: left.reduce((t, b) => t + b.orderedBags, 0),
          ...(kept.purchaseContractLineId === params.line.id ? { purchaseContractLineId: left[0].purchaseContractLineId } : {}),
        },
      });
    }
  }
  await tx.purchaseContractLine.delete({ where: { id: params.line.id } });
}


/**
 * Move a coffee that nothing has happened to into another container on the
 * same order: its batch goes to that container's shipment and takes its
 * container number. The container it left keeps its other coffees, or goes
 * away when it carried only this one. Refused once anything has touched it —
 * a receipt, a sale, a cost, a payment — as taking it off the order would be.
 */
async function moveUntouchedLine(
  tx: Tx,
  params: { companyId: string; contractId: string; batches: BatchRow[]; toShipmentId: string; label: string },
) {
  const batchIds = params.batches.map((b) => b.id);
  const fromIds = [...new Set(params.batches.map((b) => b.shipmentId))].filter((id) => id !== params.toShipmentId);
  const containers = await tx.batch.findMany({ where: { id: { in: batchIds } }, select: { containerId: true } });
  const containerIds = containers.map((c) => c.containerId).filter(Boolean) as string[];

  const [receiptLines, movements, invoiceLines, expenses, shares, transfers, credits, counts, money, allocations, foreign] = await Promise.all([
    tx.goodsReceiptLine.count({ where: { batchId: { in: batchIds } } }),
    tx.inventoryTransaction.count({ where: { batchId: { in: batchIds } } }),
    tx.salesInvoiceLine.count({ where: { batchId: { in: batchIds } } }),
    tx.expense.count({ where: { OR: [{ shipmentId: { in: fromIds } }, { batchId: { in: batchIds } }, ...(containerIds.length ? [{ containerId: { in: containerIds } }] : [])] } }),
    tx.expenseBatchShare.count({ where: { batchId: { in: batchIds } } }),
    tx.stockTransferLine.count({ where: { batchId: { in: batchIds } } }),
    tx.creditNoteLine.count({ where: { batchId: { in: batchIds } } }),
    tx.stockCountLine.count({ where: { batchId: { in: batchIds } } }),
    Promise.all([
      tx.receipt.count({ where: { shipmentId: { in: fromIds } } }),
      tx.payment.count({ where: { shipmentId: { in: fromIds } } }),
      tx.goodsReceipt.count({ where: { shipmentId: { in: fromIds } } }),
      tx.salesInvoice.count({ where: { shipmentId: { in: fromIds } } }),
    ]).then((n) => n.reduce((a, b) => a + b, 0)),
    tx.overheadAllocationLine.count({ where: { shipmentId: { in: fromIds } } }),
    tx.journalLine.count({
      where: {
        OR: [{ shipmentId: { in: fromIds } }, { batchId: { in: batchIds } }],
        NOT: { journalEntry: { sourceType: 'PURCHASE_CONTRACT', sourceId: params.contractId } },
      },
    }),
  ]);
  const touched = receiptLines + movements + invoiceLines + expenses + shares + transfers + credits + counts + money + allocations + foreign;
  if (touched > 0) {
    throw new BusinessRuleError(
      `${params.label} already has a receipt, sale, cost or payment against it, so it cannot be moved into another container. Take those back first.`,
    );
  }

  const target = await tx.batch.findFirst({ where: { shipmentId: params.toShipmentId, status: 'ACTIVE', containerId: { not: null } }, select: { containerId: true } });
  await tx.batch.updateMany({ where: { id: { in: batchIds } }, data: { shipmentId: params.toShipmentId, containerId: target?.containerId ?? null } });
  // The order's own entry names the batch; it follows it to its container.
  await tx.journalLine.updateMany({ where: { batchId: { in: batchIds } }, data: { shipmentId: params.toShipmentId } });
  await tx.journalLine.updateMany({ where: { shipmentId: { in: fromIds }, batchId: null }, data: { shipmentId: params.toShipmentId } });

  for (const shipmentId of [...fromIds, params.toShipmentId]) {
    const left = await tx.batch.findMany({ where: { shipmentId, status: 'ACTIVE' }, select: { orderedQuantityKg: true, orderedBags: true, purchaseContractLineId: true } });
    if (left.length === 0) {
      // A container emptied by the move: numbered boxes with nothing in them go too.
      for (const c of await tx.container.findMany({ where: { shipmentId }, select: { id: true } })) {
        if ((await tx.batch.count({ where: { containerId: c.id } })) === 0) await tx.container.delete({ where: { id: c.id } });
        else await tx.container.update({ where: { id: c.id }, data: { shipmentId: params.toShipmentId } });
      }
      await tx.shipmentStatusHistory.deleteMany({ where: { shipmentId } });
      await tx.shipmentDocumentStatusHistory.deleteMany({ where: { shipmentId } });
      await tx.shipment.delete({ where: { id: shipmentId } });
      continue;
    }
    const kg = toQuantity(left.reduce((t, b) => t.plus(b.orderedQuantityKg), dec(0)));
    const bags = left.reduce((t, b) => t + b.orderedBags, 0);
    const own = await tx.shipment.findUniqueOrThrow({ where: { id: shipmentId }, select: { purchaseContractLineId: true } });
    await tx.shipment.update({
      where: { id: shipmentId },
      data: {
        quantityKg: kg,
        bags,
        containers: 1,
        ...(left.some((b) => b.purchaseContractLineId === own.purchaseContractLineId) ? {} : { purchaseContractLineId: left[0].purchaseContractLineId }),
      },
    });
  }
  if (target?.containerId) {
    const box = await tx.batch.findMany({ where: { containerId: target.containerId }, select: { orderedQuantityKg: true, orderedBags: true } });
    await tx.container.update({
      where: { id: target.containerId },
      data: { netWeightKg: toQuantity(box.reduce((t, b) => t.plus(b.orderedQuantityKg), dec(0))), bags: box.reduce((t, b) => t + b.orderedBags, 0) },
    });
  }
  // Any container number the moved coffee carried on its own goes with the box it left.
  for (const containerId of containerIds) {
    if (containerId !== target?.containerId && (await tx.batch.count({ where: { containerId } })) === 0) {
      await tx.container.delete({ where: { id: containerId } });
    }
  }
}
