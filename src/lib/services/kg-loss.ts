import type { KgLossReason } from '@prisma/client';
import type { Tx } from '@/lib/db';
import { prisma, transaction } from '@/lib/db';
import { type Decimal, dec, toMoney, toQuantity } from '@/lib/money';
import { ACCOUNT_KEYS, DOC_TYPES } from '@/lib/constants';
import { BusinessRuleError, NotFoundError } from '@/lib/errors';
import { nextReference } from '@/lib/services/numbering';
import { postJournalEntry, reverseJournalEntry } from '@/lib/services/accounting';
import { getCompanyContext } from '@/lib/services/company';
import { computeWarehouseBalance, lockBatch, recordMovement } from '@/lib/services/inventory';
import { getBatchCostings } from '@/lib/services/landed-cost';
import { getClosedUntil } from '@/lib/services/period';
import { ensureChartOfAccounts } from '@/lib/services/chart-of-accounts';
import { writeAudit } from '@/lib/services/audit';

/**
 * KG loss — coffee weight lost in transit or in store (client, 10 Dec).
 *
 * Coffee dries: moisture leaves it in a hot container and in the warehouse,
 * so a shipment received at 41,040 KG and sold to 40,956.92 KG can have
 * 83.08 KG that no longer exist. Recorded here, those KG leave stock — no
 * sale, no revenue, no customer — and their landed cost (purchase plus the
 * shipment costs capitalised on them, at the shipment's average cost per KG:
 * shipment-loss.ts) moves from Inventory to KG Loss Expense in one entry.
 *
 * The expense is kept equal to the lost KG at the shipment's current average
 * cost by the stock / cost-of-sales restatement (inventory-split.ts), so a
 * shipment cost posted later reaches the lost KG too, and each dirham of the
 * coffee is counted once: in stock, in cost of sales, or here.
 *
 * One record per batch and warehouse. Corrected or reversed, never deleted:
 * the stock movement and the journal entry are mirrored, in one transaction.
 */

export const KG_LOSS_REASONS = ['MOISTURE_LOSS', 'DRYING', 'TRANSPORTATION_LOSS', 'HANDLING_LOSS', 'OTHER'] as const;

export type KgLossLineInput = {
  batchId: string;
  warehouseId: string;
  quantityKg: string | number | Decimal;
  reason?: KgLossReason;
  remarks?: string | null;
};

const REFERENCE_TYPE = 'KG_LOSS';

async function ensureKgLossAccount(tx: Tx, companyId: string) {
  const found = await tx.account.findFirst({ where: { companyId, systemKey: ACCOUNT_KEYS.KG_LOSS_EXPENSE }, select: { id: true } });
  if (found) return;
  await ensureChartOfAccounts(tx, companyId);
  const created = await tx.account.findFirst({ where: { companyId, systemKey: ACCOUNT_KEYS.KG_LOSS_EXPENSE }, select: { id: true } });
  if (!created) {
    throw new BusinessRuleError('The KG Loss Expense account could not be opened: account code 6913 is already used by another account.');
  }
}

/** What a KG lost from the batch is worth now: the shipment's average landed cost (shipment-loss.ts), and the batch's dollars. */
async function costPerKg(companyId: string, batchId: string) {
  const [costing] = await getBatchCostings({ companyId, batchIds: [batchId] });
  if (!costing) throw new NotFoundError('Batch');
  return { local: dec(costing.lossPerKgLocal), usd: dec(costing.landedPerKgUsd), localCurrency: costing.localCurrency };
}

/** Takes the KG out of stock and posts Dr KG Loss Expense / Cr Inventory. */
async function applyLoss(
  tx: Tx,
  params: {
    companyId: string;
    userId: string;
    lossId: string;
    lossNumber: string;
    batchId: string;
    warehouseId: string;
    quantityKg: Decimal;
    lossDate: Date;
    reasonLabel: string;
  },
) {
  const batch = await lockBatch(tx, params.companyId, params.batchId);
  const balance = await computeWarehouseBalance(tx, params.batchId, params.warehouseId);
  // Never below zero, whatever the company's negative-stock setting: a loss
  // cannot be larger than what is there.
  if (params.quantityKg.greaterThan(balance.availableKg)) {
    const warehouse = await tx.warehouse.findUnique({ where: { id: params.warehouseId }, select: { name: true } });
    throw new BusinessRuleError(
      `Batch ${batch.batchNumber} has only ${balance.availableKg.toFixed(2)} KG available in ${warehouse?.name ?? 'that warehouse'}; ${params.quantityKg.toFixed(2)} KG cannot be lost from it.`,
    );
  }
  const cost = await costPerKg(params.companyId, params.batchId);
  const amountLocal = toMoney(params.quantityKg.times(cost.local));
  const amountUsd = toMoney(params.quantityKg.times(cost.usd));

  await recordMovement(tx, {
    companyId: params.companyId,
    batchId: params.batchId,
    itemId: batch.itemId,
    warehouseId: params.warehouseId,
    containerId: batch.containerId,
    shipmentId: batch.shipmentId,
    transactionType: 'ADJUSTMENT_OUT',
    quantityKg: params.quantityKg.negated(),
    unitCost: cost.usd,
    referenceType: REFERENCE_TYPE,
    referenceId: params.lossId,
    transactionDate: params.lossDate,
    notes: `${params.lossNumber} — ${params.reasonLabel}`,
    createdById: params.userId,
  });

  if (amountLocal.greaterThan(0)) {
    const company = await getCompanyContext(tx, params.companyId);
    const contract = await tx.batch.findUniqueOrThrow({ where: { id: params.batchId }, select: { purchaseContractId: true, itemId: true } });
    const rate = amountUsd.greaterThan(0) ? amountLocal.dividedBy(amountUsd) : dec(1);
    const common = {
      currency: company.localCurrency,
      amount: amountLocal,
      rateToUsd: company.localCurrency === 'USD' ? 1 : rate,
      bookedLocal: amountLocal,
      bookedUsd: amountUsd,
      shipmentId: batch.shipmentId,
      purchaseContractId: contract.purchaseContractId,
      batchId: params.batchId,
      itemId: contract.itemId,
    };
    await postJournalEntry(tx, {
      companyId: params.companyId,
      entryDate: params.lossDate,
      description: `KG loss ${params.lossNumber} — ${params.quantityKg.toFixed(2)} KG of batch ${batch.batchNumber} (${params.reasonLabel})`,
      sourceType: 'KG_LOSS',
      sourceId: params.lossId,
      createdById: params.userId,
      localCurrency: company.localCurrency,
      rateLocalPerUsd: company.localCurrency === 'USD' ? 1 : rate,
      lines: [
        { ...common, accountKey: ACCOUNT_KEYS.KG_LOSS_EXPENSE, direction: 'DEBIT', description: `${params.quantityKg.toFixed(2)} KG lost from batch ${batch.batchNumber} — ${params.reasonLabel}` },
        { ...common, accountKey: ACCOUNT_KEYS.INVENTORY, direction: 'CREDIT', description: `KG loss ${params.lossNumber} out of stock` },
      ],
    });
  }
  return { costPerKgLocal: cost.local, costPerKgUsd: cost.usd, amountLocal, amountUsd };
}

/**
 * Puts the KG back and mirrors the entry: the loss as if it had not been
 * posted. Dated the day of the loss itself, so a report for that period drops
 * it too — dated today, the period kept a loss the shipment no longer had
 * until a later period took it off. Only a closed period sends it to today.
 */
async function undoLoss(tx: Tx, params: { companyId: string; userId: string; loss: { id: string; lossNumber: string; batchId: string; warehouseId: string; quantityKg: Decimal; lossDate: Date }; reason: string }) {
  const closedUntil = await getClosedUntil(tx, params.companyId);
  const undoDate = closedUntil && params.loss.lossDate.getTime() <= closedUntil.getTime() ? new Date() : params.loss.lossDate;
  const batch = await lockBatch(tx, params.companyId, params.loss.batchId);
  await recordMovement(tx, {
    companyId: params.companyId,
    batchId: params.loss.batchId,
    itemId: batch.itemId,
    warehouseId: params.loss.warehouseId,
    containerId: batch.containerId,
    shipmentId: batch.shipmentId,
    // Back on hand, without counting as coffee received a second time.
    transactionType: 'REVERSAL',
    quantityKg: dec(params.loss.quantityKg),
    referenceType: REFERENCE_TYPE,
    referenceId: params.loss.id,
    transactionDate: undoDate,
    notes: `${params.loss.lossNumber} undone — ${params.reason}`,
    createdById: params.userId,
  });
  const entry = await tx.journalEntry.findFirst({
    where: { companyId: params.companyId, sourceType: 'KG_LOSS', sourceId: params.loss.id, status: 'POSTED', isReversal: false, reversedBy: { is: null } },
    select: { id: true },
  });
  if (entry) {
    await reverseJournalEntry(tx, {
      companyId: params.companyId,
      sourceType: 'KG_LOSS',
      sourceId: params.loss.id,
      entryId: entry.id,
      createdById: params.userId,
      entryDate: undoDate,
      reason: params.reason,
    });
  }
}

const reasonLabel = (r: string) => r.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase());

/** Records one or more losses on one shipment's order, together or not at all. */
export async function recordKgLosses(params: {
  companyId: string;
  userId: string;
  shipmentId: string;
  lossDate: Date;
  reason: KgLossReason;
  remarks?: string | null;
  lines: KgLossLineInput[];
}) {
  if (params.lines.length === 0) throw new BusinessRuleError('Add at least one batch with the KG lost.');
  const seen = new Set<string>();
  for (const line of params.lines) {
    const key = `${line.batchId}:${line.warehouseId}`;
    if (seen.has(key)) throw new BusinessRuleError('The same batch and warehouse is listed twice. Put the KG on one line.');
    seen.add(key);
  }
  return transaction(async (tx) => {
    const shipment = await tx.shipment.findFirst({ where: { id: params.shipmentId, companyId: params.companyId }, select: { id: true, purchaseContractId: true } });
    if (!shipment) throw new NotFoundError('Shipment');
    await ensureKgLossAccount(tx, params.companyId);

    const created = [];
    for (const line of params.lines) {
      const quantityKg = toQuantity(line.quantityKg);
      if (!quantityKg.greaterThan(0)) throw new BusinessRuleError('The KG lost must be more than zero.');
      const batch = await tx.batch.findFirst({
        where: { id: line.batchId, companyId: params.companyId },
        select: { id: true, batchNumber: true, purchaseContractId: true, shipmentId: true, itemId: true, containerId: true },
      });
      if (!batch) throw new NotFoundError('Batch');
      // Any container of the same order: the shipment page shows the order whole.
      if (batch.purchaseContractId !== shipment.purchaseContractId) {
        throw new BusinessRuleError(`Batch ${batch.batchNumber} is not on this shipment.`);
      }
      const warehouse = await tx.warehouse.findFirst({ where: { id: line.warehouseId, companyId: params.companyId }, select: { id: true } });
      if (!warehouse) throw new NotFoundError('Warehouse');

      const reason = line.reason ?? params.reason;
      const remarks = (line.remarks ?? params.remarks)?.trim() || null;
      const lossNumber = await nextReference(tx, { companyId: params.companyId, docType: DOC_TYPES.KG_LOSS });
      const row = await tx.kgLoss.create({
        data: {
          companyId: params.companyId,
          lossNumber,
          shipmentId: batch.shipmentId!,
          purchaseContractId: shipment.purchaseContractId,
          batchId: batch.id,
          warehouseId: line.warehouseId,
          itemId: batch.itemId,
          containerId: batch.containerId,
          lossDate: params.lossDate,
          quantityKg,
          costPerKgLocal: 0,
          amountLocal: 0,
          costPerKgUsd: 0,
          amountUsd: 0,
          reason,
          remarks,
          createdById: params.userId,
        },
      });
      const value = await applyLoss(tx, {
        companyId: params.companyId,
        userId: params.userId,
        lossId: row.id,
        lossNumber,
        batchId: batch.id,
        warehouseId: line.warehouseId,
        quantityKg,
        lossDate: params.lossDate,
        reasonLabel: reasonLabel(reason),
      });
      const saved = await tx.kgLoss.update({ where: { id: row.id }, data: value });
      await writeAudit(tx, {
        companyId: params.companyId,
        userId: params.userId,
        action: 'KG_LOSS_RECORDED',
        entityType: 'KgLoss',
        entityId: row.id,
        after: { lossNumber, batch: batch.batchNumber, quantityKg: quantityKg.toString(), amountLocal: value.amountLocal.toString(), reason, remarks },
      });
      created.push(saved);
    }
    return created;
  }, 60_000);
}

/** Corrects a loss in place: the old one comes out of stock and the books, the new one goes in. */
export async function updateKgLoss(params: {
  id: string;
  companyId: string;
  userId: string;
  quantityKg: string | number | Decimal;
  lossDate: Date;
  reason: KgLossReason;
  remarks?: string | null;
}) {
  return transaction(async (tx) => {
    const loss = await tx.kgLoss.findFirst({ where: { id: params.id, companyId: params.companyId } });
    if (!loss) throw new NotFoundError('KG loss');
    if (loss.status !== 'POSTED') throw new BusinessRuleError('This KG loss has been deleted and can no longer be edited.');
    const quantityKg = toQuantity(params.quantityKg);
    if (!quantityKg.greaterThan(0)) throw new BusinessRuleError('The KG lost must be more than zero.');

    await undoLoss(tx, { companyId: params.companyId, userId: params.userId, loss: { ...loss, quantityKg: dec(loss.quantityKg) }, reason: `Correction of ${loss.lossNumber}` });
    const value = await applyLoss(tx, {
      companyId: params.companyId,
      userId: params.userId,
      lossId: loss.id,
      lossNumber: loss.lossNumber,
      batchId: loss.batchId,
      warehouseId: loss.warehouseId,
      quantityKg,
      lossDate: params.lossDate,
      reasonLabel: reasonLabel(params.reason),
    });
    const saved = await tx.kgLoss.update({
      where: { id: loss.id },
      data: { quantityKg, lossDate: params.lossDate, reason: params.reason, remarks: params.remarks?.trim() || null, ...value },
    });
    await writeAudit(tx, {
      companyId: params.companyId,
      userId: params.userId,
      action: 'KG_LOSS_EDITED',
      entityType: 'KgLoss',
      entityId: loss.id,
      before: { quantityKg: loss.quantityKg.toString(), lossDate: loss.lossDate.toISOString().slice(0, 10), reason: loss.reason, remarks: loss.remarks, amountLocal: loss.amountLocal.toString() },
      after: { quantityKg: quantityKg.toString(), lossDate: params.lossDate.toISOString().slice(0, 10), reason: params.reason, remarks: saved.remarks, amountLocal: value.amountLocal.toString() },
    });
    return saved;
  }, 60_000);
}

/** Deletes a loss: the KG come back to stock and the entry is mirrored. */
export async function reverseKgLossIn(tx: Tx, params: { id: string; companyId: string; userId: string; reason: string }) {
  const loss = await tx.kgLoss.findFirst({ where: { id: params.id, companyId: params.companyId } });
  if (!loss) throw new NotFoundError('KG loss');
  if (loss.status !== 'POSTED') return loss;
  const reason = params.reason.trim();
  if (!reason) throw new BusinessRuleError('Say why the KG loss is being deleted.');
  await undoLoss(tx, { companyId: params.companyId, userId: params.userId, loss: { ...loss, quantityKg: dec(loss.quantityKg) }, reason });
  const saved = await tx.kgLoss.update({ where: { id: loss.id }, data: { status: 'REVERSED', reversedAt: new Date(), reversalReason: reason } });
  await writeAudit(tx, {
    companyId: params.companyId,
    userId: params.userId,
    action: 'KG_LOSS_REVERSED',
    entityType: 'KgLoss',
    entityId: loss.id,
    before: { status: 'POSTED', quantityKg: loss.quantityKg.toString(), amountLocal: loss.amountLocal.toString() },
    after: { status: 'REVERSED', reason },
  });
  return saved;
}

export async function reverseKgLoss(params: { id: string; companyId: string; userId: string; reason: string }) {
  return transaction((tx) => reverseKgLossIn(tx, params), 60_000);
}

export type KgLossRow = {
  id: string;
  lossNumber: string;
  lossDate: Date;
  shipmentId: string;
  purchaseContractId: string;
  reference: string;
  itemName: string;
  containerNumber: string | null;
  batchId: string;
  batchNumber: string;
  warehouseId: string;
  warehouseName: string;
  quantityKg: Decimal;
  costPerKgLocal: Decimal;
  amountLocal: Decimal;
  costPerKgUsd: Decimal;
  amountUsd: Decimal;
  /** Of the amount, the shipment fees those KG carried; the rest is their purchase cost. */
  feesLocal: Decimal;
  feesUsd: Decimal;
  reason: KgLossReason;
  remarks: string | null;
  status: string;
  reversalReason: string | null;
  createdBy: string;
  createdAt: Date;
};

/**
 * The losses, with what each is worth now. The value follows the
 * shipment's landed cost — a shipment cost posted after the loss reaches the lost KG
 * too — exactly as the ledger is kept, so the list and KG Loss Expense agree.
 */
export async function listKgLosses(params: {
  companyId: string;
  purchaseContractId?: string;
  from?: Date;
  to?: Date;
  includeReversed?: boolean;
}): Promise<KgLossRow[]> {
  const rows = await prisma.kgLoss.findMany({
    where: {
      companyId: params.companyId,
      ...(params.purchaseContractId ? { purchaseContractId: params.purchaseContractId } : {}),
      ...(params.includeReversed ? {} : { status: 'POSTED' }),
      ...(params.from || params.to ? { lossDate: { ...(params.from ? { gte: params.from } : {}), ...(params.to ? { lte: params.to } : {}) } } : {}),
    },
    orderBy: [{ lossDate: 'desc' }, { lossNumber: 'desc' }],
    include: {
      batch: { select: { batchNumber: true, item: { select: { itemName: true } }, container: { select: { containerNumber: true } }, purchaseContract: { select: { contractReference: true } } } },
      warehouse: { select: { name: true } },
      createdBy: { select: { name: true } },
    },
  });
  const costings = rows.length ? await getBatchCostings({ companyId: params.companyId, batchIds: [...new Set(rows.map((r) => r.batchId))] }) : [];
  const byBatch = new Map(costings.map((c) => [c.batchId, c]));
  return rows.map((r) => {
    const c = byBatch.get(r.batchId);
    const live = r.status === 'POSTED' && c;
    const costPerKgLocal = live ? dec(c.lossPerKgLocal) : dec(r.costPerKgLocal);
    const costPerKgUsd = live ? dec(c.landedPerKgUsd) : dec(r.costPerKgUsd);
    const feeShare = (fees: Decimal) => (live && c.orderedKg.greaterThan(0) ? toMoney(dec(r.quantityKg).times(fees).dividedBy(c.orderedKg)) : dec(0));
    return {
      id: r.id,
      lossNumber: r.lossNumber,
      lossDate: r.lossDate,
      shipmentId: r.shipmentId,
      purchaseContractId: r.purchaseContractId,
      reference: r.batch.purchaseContract?.contractReference ?? '—',
      itemName: r.batch.item.itemName,
      containerNumber: r.batch.container?.containerNumber ?? null,
      batchId: r.batchId,
      batchNumber: r.batch.batchNumber,
      warehouseId: r.warehouseId,
      warehouseName: r.warehouse.name,
      quantityKg: dec(r.quantityKg),
      costPerKgLocal,
      amountLocal: toMoney(dec(r.quantityKg).times(costPerKgLocal)),
      costPerKgUsd,
      amountUsd: toMoney(dec(r.quantityKg).times(costPerKgUsd)),
      feesLocal: feeShare(c?.allocatedExpenseLocal ?? dec(0)),
      feesUsd: feeShare(c?.allocatedExpenseUsd ?? dec(0)),
      reason: r.reason,
      remarks: r.remarks,
      status: r.status,
      reversalReason: r.reversalReason,
      createdBy: r.createdBy.name,
      createdAt: r.createdAt,
    };
  });
}

export type ShipmentLossTotal = { contractId: string; reference: string; quantityKg: Decimal; amountLocal: Decimal; amountUsd: Decimal; feesLocal: Decimal; feesUsd: Decimal };

/** The same losses, one total per shipment (its purchase order): what the P&L by shipment and the statements show. */
export function shipmentLossTotals(rows: KgLossRow[]): Map<string, ShipmentLossTotal> {
  const out = new Map<string, ShipmentLossTotal>();
  for (const r of rows) {
    const t = out.get(r.purchaseContractId) ?? { contractId: r.purchaseContractId, reference: r.reference, quantityKg: dec(0), amountLocal: dec(0), amountUsd: dec(0), feesLocal: dec(0), feesUsd: dec(0) };
    t.quantityKg = t.quantityKg.plus(r.quantityKg);
    t.amountLocal = t.amountLocal.plus(r.amountLocal);
    t.amountUsd = t.amountUsd.plus(r.amountUsd);
    t.feesLocal = t.feesLocal.plus(r.feesLocal);
    t.feesUsd = t.feesUsd.plus(r.feesUsd);
    out.set(r.purchaseContractId, t);
  }
  return out;
}

/** KG lost per order (posted losses only), for the sales progress and the stock figures. */
export async function getLostKgByOrder(companyId: string, purchaseContractIds?: string[]): Promise<Map<string, Decimal>> {
  const rows = await prisma.kgLoss.groupBy({
    by: ['purchaseContractId'],
    where: { companyId, status: 'POSTED', ...(purchaseContractIds ? { purchaseContractId: { in: purchaseContractIds } } : {}) },
    _sum: { quantityKg: true },
  });
  return new Map(rows.map((r) => [r.purchaseContractId, dec(r._sum.quantityKg ?? 0)]));
}

/** KG lost per batch (posted losses only): the costing's third place for coffee, beside stock and sold. */
export async function getLostKgByBatch(companyId: string): Promise<Map<string, Decimal>> {
  const rows = await prisma.kgLoss.groupBy({ by: ['batchId'], where: { companyId, status: 'POSTED' }, _sum: { quantityKg: true } });
  return new Map(rows.map((r) => [r.batchId, dec(r._sum.quantityKg ?? 0)]));
}

