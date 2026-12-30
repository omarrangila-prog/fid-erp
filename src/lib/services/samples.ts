import type { CoffeeForm } from '@prisma/client';
import type { Tx } from '@/lib/db';
import { prisma, transaction } from '@/lib/db';
import { type Decimal, dec, toMoney, toQuantity } from '@/lib/money';
import { ACCOUNT_KEYS, DOC_TYPES } from '@/lib/constants';
import { BusinessRuleError, NotFoundError } from '@/lib/errors';
import { nextReference } from '@/lib/services/numbering';
import { postJournalEntry, reverseJournalEntry, type JournalLineInput } from '@/lib/services/accounting';
import { getCompanyContext } from '@/lib/services/company';
import { computeWarehouseBalance, lockBatch, recordMovement } from '@/lib/services/inventory';
import { getBatchCostings, getBatchCostingIndex } from '@/lib/services/landed-cost';
import { ensureChartOfAccounts } from '@/lib/services/chart-of-accounts';
import { getClosedUntil } from '@/lib/services/period';
import { writeAudit } from '@/lib/services/audit';

/**
 * Sampling Expense (client, 17 Dec).
 *
 * Coffee given to a customer as a sample. The KG leave one batch in one
 * warehouse, green or roasted, at that batch's landed cost per KG — the same
 * cost an invoice line from it would carry to cost of sales — and that full
 * cost is charged to Sampling Expense, a line of its own on the profit and
 * loss. Whatever the customer paid for the sample (nothing, when it is free)
 * comes in on the same entry and is kept apart, as Received from Customers
 * for Samples, so the full cost of sampling stays visible:
 *
 *   Dr Sampling Expense                       kg × cost per KG
 *   Cr Inventory                              kg × cost per KG
 *   Dr Cash / Bank                            amount received
 *   Cr Received from Customers for Samples    amount received
 *
 * The expense follows the batch's cost afterwards, as cost of sales does: a
 * shipment cost posted later reaches the sampled KG too (inventory-split.ts).
 * Reversed, never deleted: the KG go back and the entry is mirrored.
 */

const REFERENCE_TYPE = 'SAMPLE';

export type SampleInput = {
  companyId: string;
  userId: string;
  customerId: string;
  warehouseId: string;
  batchId: string;
  sampleDate: Date;
  quantityKg: string | number | Decimal;
  /** What the customer paid, in the company's currency. Zero when free. */
  receivedAmount?: string | number | Decimal | null;
  /** Where that money went. Needed when anything was received. */
  cashBankAccountId?: string | null;
  notes?: string | null;
  /** Correcting a sample: the one being corrected, which keeps its number. */
  existingId?: string | null;
};

async function ensureSampleAccounts(tx: Tx, companyId: string) {
  const keys = [ACCOUNT_KEYS.SAMPLING_EXPENSE, ACCOUNT_KEYS.SAMPLE_RECEIPTS];
  const count = () => tx.account.count({ where: { companyId, systemKey: { in: keys } } });
  if ((await count()) < keys.length) await ensureChartOfAccounts(tx, companyId);
  if ((await count()) < keys.length) {
    throw new BusinessRuleError('The sampling accounts could not be opened: account code 6915 or 6916 is already used by another account.');
  }
}

export async function recordSample(input: SampleInput) {
  const quantityKg = toQuantity(input.quantityKg);
  if (!quantityKg.greaterThan(0)) throw new BusinessRuleError('The sample quantity must be more than zero.');
  const received = toMoney(input.receivedAmount ?? 0);
  if (received.isNegative()) throw new BusinessRuleError('The amount received cannot be negative. Enter zero for a free sample.');

  return transaction(async (tx) => {
    const company = await getCompanyContext(tx, input.companyId);
    const local = company.localCurrency;
    const customer = await tx.customer.findFirst({ where: { id: input.customerId, companyId: input.companyId }, select: { id: true, customerName: true } });
    if (!customer) throw new NotFoundError('Customer');
    const warehouse = await tx.warehouse.findFirst({ where: { id: input.warehouseId, companyId: input.companyId }, select: { id: true, name: true } });
    if (!warehouse) throw new NotFoundError('Warehouse');
    const batch = await tx.batch.findFirst({
      where: { id: input.batchId, companyId: input.companyId },
      select: { id: true, batchNumber: true, itemId: true, purchaseContractId: true, shipmentId: true, containerId: true, status: true },
    });
    if (!batch) throw new NotFoundError('Batch');
    if (batch.status !== 'ACTIVE') throw new BusinessRuleError(`Batch ${batch.batchNumber} is closed.`);

    let cashBankAccountId: string | null = null;
    if (received.greaterThan(0)) {
      if (!input.cashBankAccountId) throw new BusinessRuleError('Choose the cash or bank account the customer paid into.');
      const account = await tx.cashBankAccount.findFirst({
        where: { id: input.cashBankAccountId, companyId: input.companyId },
        select: { id: true, name: true, currency: true, status: true },
      });
      if (!account) throw new NotFoundError('Cash/bank account');
      if (account.status !== 'ACTIVE') throw new BusinessRuleError(`${account.name} is inactive and cannot be used.`);
      if (account.currency.toUpperCase() !== local.toUpperCase()) {
        throw new BusinessRuleError(`${account.name} is a ${account.currency} account; the amount received for a sample is in ${local}.`);
      }
      cashBankAccountId = account.id;
    }

    await lockBatch(tx, input.companyId, batch.id);
    // Never more than is there, whatever the company's negative-stock setting.
    const balance = await computeWarehouseBalance(tx, batch.id, warehouse.id);
    if (quantityKg.greaterThan(balance.availableKg)) {
      throw new BusinessRuleError(
        `Batch ${batch.batchNumber} has only ${balance.availableKg.toFixed(2)} KG available in ${warehouse.name}; a sample of ${quantityKg.toFixed(2)} KG cannot be taken from it.`,
      );
    }

    await ensureSampleAccounts(tx, input.companyId);
    const [costing] = await getBatchCostings({ companyId: input.companyId, batchIds: [batch.id] });
    if (!costing) throw new NotFoundError('Batch costing');
    const costPerKgLocal = dec(costing.landedPerKgLocal);
    const costPerKgUsd = dec(costing.landedPerKgUsd);
    const costLocal = toMoney(quantityKg.times(costPerKgLocal));
    const costUsd = toMoney(quantityKg.times(costPerKgUsd));
    // The batch's own rate, for the dollars of both halves of the entry.
    const rate = local === 'USD' ? dec(1) : costUsd.greaterThan(0) ? costLocal.dividedBy(costUsd) : dec(1);
    const receivedUsd = local === 'USD' ? received : toMoney(received.dividedBy(rate));

    // A correction keeps the sample's number; a new sample takes the next one.
    const existing = input.existingId ? await tx.sampleIssue.findFirst({ where: { id: input.existingId, companyId: input.companyId }, select: { id: true, sampleNumber: true } }) : null;
    if (input.existingId && !existing) throw new NotFoundError('Sample');
    const sampleNumber = existing?.sampleNumber ?? (await nextReference(tx, { companyId: input.companyId, docType: DOC_TYPES.SAMPLE }));
    const fields = {
      status: 'POSTED' as const,
      sampleDate: input.sampleDate,
      customerId: customer.id,
      warehouseId: warehouse.id,
      batchId: batch.id,
      itemId: batch.itemId,
      purchaseContractId: batch.purchaseContractId,
      quantityKg,
      costPerKgLocal,
      costPerKgUsd,
      costLocal,
      costUsd,
      receivedAmount: received,
      receivedUsd,
      cashBankAccountId,
      notes: input.notes?.trim() || null,
    };
    const row = existing
      ? await tx.sampleIssue.update({ where: { id: existing.id }, data: { ...fields, reversedAt: null, reversalReason: null } })
      : await tx.sampleIssue.create({ data: { companyId: input.companyId, sampleNumber, ...fields, createdById: input.userId } });

    await recordMovement(tx, {
      companyId: input.companyId,
      batchId: batch.id,
      itemId: batch.itemId,
      warehouseId: warehouse.id,
      containerId: batch.containerId,
      shipmentId: batch.shipmentId,
      transactionType: 'ADJUSTMENT_OUT',
      quantityKg: quantityKg.negated(),
      unitCost: costPerKgUsd,
      referenceType: REFERENCE_TYPE,
      referenceId: row.id,
      transactionDate: input.sampleDate,
      notes: `${sampleNumber} — sample to ${customer.customerName}`,
      createdById: input.userId,
    });

    const lines: JournalLineInput[] = [];
    if (costLocal.greaterThan(0)) {
      const common = {
        currency: local,
        amount: costLocal,
        rateToUsd: rate,
        bookedLocal: costLocal,
        bookedUsd: costUsd,
        shipmentId: batch.shipmentId,
        purchaseContractId: batch.purchaseContractId,
        batchId: batch.id,
        itemId: batch.itemId,
      };
      lines.push(
        { ...common, accountKey: ACCOUNT_KEYS.SAMPLING_EXPENSE, direction: 'DEBIT', description: `${quantityKg.toFixed(2)} KG sample to ${customer.customerName} — batch ${batch.batchNumber}` },
        { ...common, accountKey: ACCOUNT_KEYS.INVENTORY, direction: 'CREDIT', description: `Sample ${sampleNumber} out of stock` },
      );
    }
    if (received.greaterThan(0) && cashBankAccountId) {
      const common = { currency: local, amount: received, rateToUsd: rate, bookedLocal: received, bookedUsd: receivedUsd };
      lines.push(
        { ...common, cashBankAccountId, direction: 'DEBIT', description: `Received from ${customer.customerName} for sample ${sampleNumber}` },
        { ...common, accountKey: ACCOUNT_KEYS.SAMPLE_RECEIPTS, direction: 'CREDIT', description: `Paid by ${customer.customerName} for sample ${sampleNumber}` },
      );
    }
    if (lines.length) {
      await postJournalEntry(tx, {
        companyId: input.companyId,
        entryDate: input.sampleDate,
        description: `Sample ${sampleNumber} — ${quantityKg.toFixed(2)} KG of batch ${batch.batchNumber} to ${customer.customerName}`,
        sourceType: 'SAMPLE',
        sourceId: row.id,
        createdById: input.userId,
        localCurrency: local,
        rateLocalPerUsd: rate,
        lines,
      });
    }

    await writeAudit(tx, {
      companyId: input.companyId,
      userId: input.userId,
      action: 'SAMPLE_RECORDED',
      entityType: 'SampleIssue',
      entityId: row.id,
      after: { sampleNumber, customer: customer.customerName, batch: batch.batchNumber, quantityKg: quantityKg.toString(), costLocal: costLocal.toString(), received: received.toString() },
    });
    return row;
  }, 60_000);
}

/** Reverses a sample: the KG go back to the batch and the entry is mirrored, on the sample's own date unless that period is closed. */
export async function reverseSampleIn(tx: Tx, params: { id: string; companyId: string; userId: string; reason: string }) {
  const sample = await tx.sampleIssue.findFirst({ where: { id: params.id, companyId: params.companyId } });
  if (!sample) throw new NotFoundError('Sample');
  if (sample.status !== 'POSTED') return sample;
  const reason = params.reason.trim();
  if (!reason) throw new BusinessRuleError('Say why the sample is being deleted.');
  const closedUntil = await getClosedUntil(tx, params.companyId);
  const undoDate = closedUntil && sample.sampleDate.getTime() <= closedUntil.getTime() ? new Date() : sample.sampleDate;
  const batch = await lockBatch(tx, params.companyId, sample.batchId);
  await recordMovement(tx, {
    companyId: params.companyId,
    batchId: sample.batchId,
    itemId: batch.itemId,
    warehouseId: sample.warehouseId,
    containerId: batch.containerId,
    shipmentId: batch.shipmentId,
    // Back on hand, without counting as coffee received a second time.
    transactionType: 'REVERSAL',
    quantityKg: dec(sample.quantityKg),
    referenceType: REFERENCE_TYPE,
    referenceId: sample.id,
    transactionDate: undoDate,
    notes: `${sample.sampleNumber} undone — ${reason}`,
    createdById: params.userId,
  });
  const entry = await tx.journalEntry.findFirst({
    where: { companyId: params.companyId, sourceType: 'SAMPLE', sourceId: sample.id, status: 'POSTED', isReversal: false, reversedBy: { is: null } },
    select: { id: true },
  });
  if (entry) {
    await reverseJournalEntry(tx, {
      companyId: params.companyId,
      sourceType: 'SAMPLE',
      sourceId: sample.id,
      entryId: entry.id,
      createdById: params.userId,
      entryDate: undoDate,
      reason,
    });
  }
  const saved = await tx.sampleIssue.update({ where: { id: sample.id }, data: { status: 'REVERSED', reversedAt: new Date(), reversalReason: reason } });
  await writeAudit(tx, {
    companyId: params.companyId,
    userId: params.userId,
    action: 'SAMPLE_REVERSED',
    entityType: 'SampleIssue',
    entityId: sample.id,
    before: { status: 'POSTED', quantityKg: sample.quantityKg.toString(), costLocal: sample.costLocal.toString() },
    after: { status: 'REVERSED', reason },
  });
  return saved;
}

export async function reverseSample(params: { id: string; companyId: string; userId: string; reason: string }) {
  return transaction((tx) => reverseSampleIn(tx, params), 60_000);
}

/**
 * Correct a sample (client, 21 Dec: everything editable): customer, date,
 * warehouse, batch, KG, amount received and account. The sample is taken
 * back — KG to the batch, entry mirrored — and posted again as corrected,
 * under the same number.
 */
export async function editSample(input: SampleInput & { id: string; reason?: string | null }) {
  return transaction(async (tx) => {
    const sample = await tx.sampleIssue.findFirst({ where: { id: input.id, companyId: input.companyId }, select: { status: true, sampleNumber: true } });
    if (!sample) throw new NotFoundError('Sample');
    if (sample.status !== 'POSTED') throw new BusinessRuleError(`Sample ${sample.sampleNumber} has been deleted.`);
    await reverseSampleIn(tx, { id: input.id, companyId: input.companyId, userId: input.userId, reason: input.reason?.trim() || 'Corrected' });
    const saved = await recordSample({ ...input, existingId: input.id });
    await writeAudit(tx, { companyId: input.companyId, userId: input.userId, action: 'SAMPLE_EDITED', entityType: 'SampleIssue', entityId: input.id, after: { reason: input.reason?.trim() || null } });
    return saved;
  }, 60_000);
}

export type SampleRow = {
  id: string;
  sampleNumber: string;
  sampleDate: Date;
  status: string;
  customerId: string;
  customerName: string;
  warehouseName: string;
  batchId: string;
  batchNumber: string;
  itemName: string;
  itemForm: CoffeeForm;
  quantityKg: Decimal;
  costPerKgLocal: Decimal;
  costLocal: Decimal;
  receivedAmount: Decimal;
  cashBankAccountName: string | null;
  notes: string | null;
  reversalReason: string | null;
  createdBy: string;
  createdAt: Date;
};

/**
 * The samples, each at what it costs now: the batch's landed cost per KG
 * today, as the ledger keeps Sampling Expense (inventory-split.ts), so the
 * list and the profit and loss agree.
 */
export async function listSamples(params: { companyId: string; from?: Date; to?: Date; id?: string }): Promise<SampleRow[]> {
  const rows = await prisma.sampleIssue.findMany({
    where: {
      companyId: params.companyId,
      ...(params.id ? { id: params.id } : {}),
      ...(params.from || params.to ? { sampleDate: { ...(params.from ? { gte: params.from } : {}), ...(params.to ? { lte: params.to } : {}) } } : {}),
    },
    orderBy: [{ sampleDate: 'desc' }, { createdAt: 'desc' }],
    include: {
      customer: { select: { customerName: true } },
      warehouse: { select: { name: true } },
      batch: { select: { batchNumber: true } },
      item: { select: { itemName: true, form: true } },
      cashBankAccount: { select: { name: true } },
      createdBy: { select: { name: true } },
    },
  });
  const costing = rows.length ? await getBatchCostingIndex({ companyId: params.companyId, batchIds: [...new Set(rows.map((r) => r.batchId))] }) : new Map();
  return rows.map((r) => {
    const perKg = r.status === 'POSTED' && costing.get(r.batchId) ? dec(costing.get(r.batchId)!.landedPerKgLocal) : dec(r.costPerKgLocal);
    return {
      id: r.id,
      sampleNumber: r.sampleNumber,
      sampleDate: r.sampleDate,
      status: r.status,
      customerId: r.customerId,
      customerName: r.customer.customerName,
      warehouseName: r.warehouse.name,
      batchId: r.batchId,
      batchNumber: r.batch.batchNumber,
      itemName: r.item.itemName,
      itemForm: r.item.form,
      quantityKg: dec(r.quantityKg),
      costPerKgLocal: perKg,
      costLocal: r.status === 'POSTED' ? toMoney(dec(r.quantityKg).times(perKg)) : dec(r.costLocal),
      receivedAmount: dec(r.receivedAmount),
      cashBankAccountName: r.cashBankAccount?.name ?? null,
      notes: r.notes,
      reversalReason: r.reversalReason,
      createdBy: r.createdBy.name,
      createdAt: r.createdAt,
    };
  });
}

/** Sampling Expense as the costing has it now: every posted sample's KG at its batch's landed cost today. */
export async function getSamplingCosting(companyId: string): Promise<Decimal> {
  const rows = await prisma.sampleIssue.findMany({ where: { companyId, status: 'POSTED' }, select: { batchId: true, quantityKg: true } });
  if (rows.length === 0) return dec(0);
  const costing = await getBatchCostingIndex({ companyId, batchIds: [...new Set(rows.map((r) => r.batchId))] });
  return toMoney(rows.reduce((t, r) => t.plus(dec(r.quantityKg).times(costing.get(r.batchId)?.landedPerKgLocal ?? 0)), dec(0)));
}

/** KG given away as samples from each order's green coffee: they left the shipment, never sold. */
export async function getSampledKgByOrder(companyId: string): Promise<Map<string, Decimal>> {
  const rows = await prisma.sampleIssue.groupBy({ by: ['purchaseContractId'], where: { companyId, status: 'POSTED' }, _sum: { quantityKg: true } });
  return new Map(rows.filter((r) => r.purchaseContractId).map((r) => [r.purchaseContractId as string, dec(r._sum.quantityKg ?? 0)]));
}

export async function getSampledKgForShipments(companyId: string, shipmentIds: string[]): Promise<Decimal> {
  if (shipmentIds.length === 0) return dec(0);
  const r = await prisma.sampleIssue.aggregate({ where: { companyId, status: 'POSTED', batch: { shipmentId: { in: shipmentIds } } }, _sum: { quantityKg: true } });
  return dec(r._sum.quantityKg ?? 0);
}
