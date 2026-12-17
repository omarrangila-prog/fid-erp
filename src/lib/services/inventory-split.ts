import { Prisma } from '@prisma/client';
import { prisma, transaction } from '@/lib/db';
import { Decimal, dec, sum, toMoney } from '@/lib/money';
import { postJournalEntry } from '@/lib/services/accounting';
import { writeAudit } from '@/lib/services/audit';
import { ACCOUNT_KEYS } from '@/lib/constants';
import { getShipmentProfitability } from '@/lib/services/profitability';
import { getBatchCostingIndex } from '@/lib/services/landed-cost';
import { getInventoryValuation } from '@/lib/services/stock';
import { getLostKgByBatch } from '@/lib/services/kg-loss';
import { getOrderLossCosts } from '@/lib/services/shipment-loss';
import { getRoastingCosting } from '@/lib/services/roasting';
import { getSamplingCosting } from '@/lib/services/samples';

/** Roasted coffee has no order: its cost of sales is kept under this key. */
const ROASTED = 'roasted';

/**
 * Keep the ledger's line between stock and cost of sales where the costing
 * puts it.
 *
 * The ledger and the costing always agree on what the coffee cost; they can
 * disagree on how much of it has been sold. A shipment cost posted after part
 * of a shipment had sold sends the sold share to cost of sales at that moment,
 * by the KG sold then and in dollars; the costing measures each container in
 * dirhams by what is sold now, at the order's current rate. Each such posting
 * leaves a small difference, and over months they add up (MAD 167,578.90 by
 * 20 Oct 2026, corrected as FID-MA-JV-000366).
 *
 * After every posting that moves cost, this compares the two and — when they
 * differ — posts one dirham-only restatement, a line pair per order tagged to
 * its shipment. Inventory in Transit is part of the same comparison: a goods
 * receipt can move more out of transit than the order had there, and until
 * that is put back the totals never agree and nothing could be restated. It never posts when the ledger and the costing disagree on the
 * total (that is not a split, and needs a person), and it re-reads the ledger
 * under a lock before writing, so two runs at once post once.
 */
export type InventorySplit = {
  glInventory: Decimal;
  glCogs: Decimal;
  /** Inventory in Transit: coffee bought and not yet received. */
  glTransit: Decimal;
  /** KG Loss Expense: coffee weight lost (moisture, drying), at its landed cost. */
  glLoss: Decimal;
  /** The lost KG at the batches' landed cost now. */
  costingLoss: Decimal;
  costingStock: Decimal;
  costingCogs: Decimal;
  costingTransit: Decimal;
  /** Ledger (stock + cost of sales + transit + KG loss) less the costing's: must be nil. */
  totalGap: Decimal;
  /** Costing stock less ledger stock: what goes from cost of sales back to stock. */
  difference: Decimal;
  corrections: Array<{ contractId: string; reference: string; amount: Decimal }>;
  /**
   * In transit, order by order: the ledger's Inventory in Transit less what
   * the costing still has on the way. A receipt moves each container's value
   * out of transit in dollars at the order's rate, while the dirham costs
   * capitalised on it sit there at their own amounts; on an order whose costs
   * were paid at a different rate the receipt moves more (or less) than is
   * there, and transit is left in credit after everything has arrived.
   */
  transitCorrections: Array<{ contractId: string; reference: string; amount: Decimal }>;
  /**
   * KG loss, order by order: the ledger's KG Loss Expense less the lost KG at
   * the landed cost now. A shipment cost posted after the loss raises the
   * landed cost of the KG lost as well; this moves that share from stock.
   */
  lossCorrections: Array<{ contractId: string; reference: string; amount: Decimal }>;
  /** Roasting Work in Progress: green coffee at the roaster (roasting.ts). */
  glWip: Decimal;
  costingWip: Decimal;
  /** Abnormal Roasting Loss: KG lost beyond normal at the green cost. */
  glAbnormal: Decimal;
  costingAbnormal: Decimal;
  /** Ledger less costing for each: a later cost on the green order reaches the coffee at the roaster too. */
  wipCorrection: Decimal;
  abnormalCorrection: Decimal;
  /** Sampling Expense (samples.ts): the sampled KG at their batch's landed cost now; ledger less costing. */
  glSampling: Decimal;
  costingSampling: Decimal;
  samplingCorrection: Decimal;
  /** What no order can take: ledger lines with nothing to place them by. */
  unattributed: Decimal;
  /** In-transit lines with no order on them: cannot be placed, so nothing is posted. */
  transitUnplaced: Decimal;
};

const TOLERANCE = dec('0.05');

/** Sampling Expense as the samples and this restatement wrote it; a journal voucher to the account is left alone. */
async function samplingLedger(companyId: string): Promise<Decimal> {
  const [row] = await prisma.$queryRaw<Array<{ local: string }>>`
    SELECT COALESCE(SUM(jl."debitLocal" - jl."creditLocal"), 0)::text AS local
      FROM journal_lines jl JOIN journal_entries je ON je."id" = jl."journalEntryId" JOIN accounts a ON a."id" = jl."accountId"
     WHERE je."companyId" = ${companyId} AND je."status" = 'POSTED' AND a."systemKey" = ${ACCOUNT_KEYS.SAMPLING_EXPENSE}
       AND je."sourceType" IN ('SAMPLE', 'INVENTORY_ADJUSTMENT')`;
  return dec(row?.local ?? 0);
}

async function ledgerOf(companyId: string, key: string): Promise<Decimal> {
  const [row] = await prisma.$queryRaw<Array<{ local: string }>>`
    SELECT COALESCE(SUM(jl."debitLocal" - jl."creditLocal"), 0)::text AS local
      FROM journal_lines jl JOIN journal_entries je ON je."id" = jl."journalEntryId" JOIN accounts a ON a."id" = jl."accountId"
     WHERE je."companyId" = ${companyId} AND je."status" = 'POSTED' AND a."systemKey" = ${key}`;
  return dec(row?.local ?? 0);
}

export async function computeInventorySplit(companyId: string): Promise<InventorySplit> {
  const [glInventory, glCogs, glTransit, glLoss, glWip, glAbnormal, valuation, pnl, lostByBatch, roasting, glSampling, costingSampling] = await Promise.all([
    ledgerOf(companyId, 'INVENTORY'),
    ledgerOf(companyId, 'COST_OF_GOODS_SOLD'),
    ledgerOf(companyId, 'INVENTORY_IN_TRANSIT'),
    ledgerOf(companyId, ACCOUNT_KEYS.KG_LOSS_EXPENSE),
    ledgerOf(companyId, ACCOUNT_KEYS.ROASTING_WIP),
    ledgerOf(companyId, ACCOUNT_KEYS.ABNORMAL_ROASTING_LOSS),
    getInventoryValuation(companyId),
    getShipmentProfitability({ companyId }),
    getLostKgByBatch(companyId),
    getRoastingCosting(companyId),
    samplingLedger(companyId),
    getSamplingCosting(companyId),
  ]);
  // Roasted coffee sold: no order, so outside the shipment costing; at each roasted batch's cost now.
  const roastedSold = await prisma.batch.findMany({
    where: { companyId, purchaseContractId: null, soldQuantityKg: { not: 0 } },
    select: { id: true, soldQuantityKg: true },
  });
  const roastedCosting = roastedSold.length ? await getBatchCostingIndex({ companyId, batchIds: roastedSold.map((b) => b.id) }) : new Map();
  const costingRoastedCogs = sum(roastedSold.map((b) => dec(b.soldQuantityKg).times(roastedCosting.get(b.id)?.landedPerKgLocal ?? 0)));
  // The lost KG at the order's average landed cost now (shipment-loss.ts), by order.
  const lossCosting = lostByBatch.size ? await getBatchCostingIndex({ companyId, batchIds: [...lostByBatch.keys()] }) : new Map();
  const costingLossByOrder = new Map<string, Decimal>();
  const orderOfBatch = new Map<string, string>(
    (lostByBatch.size ? await prisma.batch.findMany({ where: { id: { in: [...lostByBatch.keys()] } }, select: { id: true, purchaseContractId: true } }) : [])
      .filter((b): b is { id: string; purchaseContractId: string } => !!b.purchaseContractId)
      .map((b) => [b.id, b.purchaseContractId]),
  );
  for (const [batchId, kg] of lostByBatch) {
    const contractId = orderOfBatch.get(batchId);
    if (!contractId) continue;
    const value = kg.times(lossCosting.get(batchId)?.lossPerKgLocal ?? 0);
    costingLossByOrder.set(contractId, (costingLossByOrder.get(contractId) ?? dec(0)).plus(value));
  }
  const costingLoss = sum([...costingLossByOrder.values()]);
  const costingStock = sum(valuation.map((l) => l.valueLocal));
  const costingCogs = sum(pnl.map((r) => r.allocatedLandedCostLocal)).plus(costingRoastedCogs);
  // What the costing still has on the way, order by order: the KG not yet
  // received at their landed cost. (Not "landed cost less shelf less sold":
  // coffee written off at a stock count is neither, and is not on the way.)
  const lossSpread = await getOrderLossCosts(companyId, [...costingLossByOrder.keys()]);
  const costingTransitByOrder = new Map<string, Decimal>();
  for (const r of pnl) {
    const unreceived = Decimal.max(dec(r.purchaseQuantityKg).minus(r.receivedQuantityKg), 0);
    const onTheWay = unreceived.times(dec(r.landedCostPerKgLocal).minus(lossSpread.get(r.contractId)?.spreadPerKgLocal ?? 0));
    costingTransitByOrder.set(r.contractId, (costingTransitByOrder.get(r.contractId) ?? dec(0)).plus(onTheWay));
  }
  const costingTransit = sum([...costingTransitByOrder.values()]);
  const totalGap = toMoney(
    glInventory
      .plus(glCogs)
      .plus(glTransit)
      .plus(glLoss)
      .plus(glWip)
      .plus(glAbnormal)
      .plus(glSampling)
      .minus(costingStock.plus(costingCogs).plus(costingTransit).plus(costingLoss).plus(roasting.wipLocal).plus(roasting.abnormalLocal).plus(costingSampling)),
  );
  const wipCorrection = toMoney(glWip.minus(roasting.wipLocal));
  const abnormalCorrection = toMoney(glAbnormal.minus(roasting.abnormalLocal));
  const samplingCorrection = toMoney(glSampling.minus(costingSampling));
  const difference = toMoney(costingStock.minus(glInventory));

  // Each invoice's cost, shared over the orders its lines came from.
  const lines = await prisma.$queryRaw<Array<{ invoiceId: string; batchId: string; contractId: string; kg: string }>>`
    SELECT si."id" AS "invoiceId", sil."batchId", COALESCE(b."purchaseContractId", ${ROASTED}) AS "contractId", sil."quantityKg"::text AS kg
      FROM sales_invoice_lines sil JOIN sales_invoices si ON si."id" = sil."salesInvoiceId" JOIN batches b ON b."id" = sil."batchId"
     WHERE si."companyId" = ${companyId} AND si."status" = 'POSTED'`;
  const costing = lines.length ? await getBatchCostingIndex({ companyId, batchIds: [...new Set(lines.map((l) => l.batchId))] }) : new Map();
  const shareOf = new Map<string, Map<string, Decimal>>();
  for (const l of lines) {
    const value = dec(l.kg).times(costing.get(l.batchId)?.landedPerKgLocal ?? 0);
    const m = shareOf.get(l.invoiceId) ?? new Map<string, Decimal>();
    m.set(l.contractId, (m.get(l.contractId) ?? dec(0)).plus(value));
    shareOf.set(l.invoiceId, m);
  }

  // The ledger's cost of sales, order by order: tagged lines by their shipment,
  // the rest through the invoice they belong to.
  const glByOrder = new Map<string, Decimal>();
  const addTo = (contractId: string, v: Decimal) => glByOrder.set(contractId, (glByOrder.get(contractId) ?? dec(0)).plus(v));
  let unplaced = dec(0);
  const entries = await prisma.$queryRaw<Array<{ sourceId: string; contractId: string | null; net: string }>>`
    SELECT je."sourceId", COALESCE(s."purchaseContractId", jl."purchaseContractId") AS "contractId", SUM(jl."debitLocal" - jl."creditLocal")::text AS net
      FROM journal_lines jl JOIN journal_entries je ON je."id" = jl."journalEntryId" JOIN accounts a ON a."id" = jl."accountId"
      LEFT JOIN shipments s ON s."id" = jl."shipmentId"
     WHERE je."companyId" = ${companyId} AND je."status" = 'POSTED' AND a."systemKey" = 'COST_OF_GOODS_SOLD'
     GROUP BY 1, 2`;
  for (const e of entries) {
    const net = dec(e.net);
    if (net.isZero()) continue;
    if (e.contractId) {
      addTo(e.contractId, net);
      continue;
    }
    const invoiceId = e.sourceId.startsWith('sale-later-cost:') ? e.sourceId.split(':')[1] : e.sourceId;
    const parts = shareOf.get(invoiceId);
    const whole = parts ? sum([...parts.values()]) : dec(0);
    if (parts && whole.greaterThan(0)) for (const [cid, v] of parts) addTo(cid, net.times(v).dividedBy(whole));
    else unplaced = unplaced.plus(net);
  }
  const costingByOrder = new Map<string, Decimal>();
  for (const r of pnl) costingByOrder.set(r.contractId, (costingByOrder.get(r.contractId) ?? dec(0)).plus(r.allocatedLandedCostLocal));
  if (!costingRoastedCogs.isZero()) costingByOrder.set(ROASTED, costingRoastedCogs);
  const reference = new Map(pnl.map((r) => [r.contractId, r.contractReference]));
  reference.set(ROASTED, 'roasted coffee');

  const corrections = [...new Set([...glByOrder.keys(), ...costingByOrder.keys()])]
    .map((cid) => ({ contractId: cid, reference: reference.get(cid) ?? cid, amount: toMoney((glByOrder.get(cid) ?? dec(0)).minus(costingByOrder.get(cid) ?? dec(0))) }))
    .filter((c) => !c.amount.abs().lessThan('0.01'));

  // In transit by order, from the lines tagged to it.
  const transitRows = await prisma.$queryRaw<Array<{ contractId: string | null; net: string }>>`
    SELECT COALESCE(s."purchaseContractId", jl."purchaseContractId", b."purchaseContractId") AS "contractId",
           SUM(jl."debitLocal" - jl."creditLocal")::text AS net
      FROM journal_lines jl JOIN journal_entries je ON je."id" = jl."journalEntryId" JOIN accounts a ON a."id" = jl."accountId"
      LEFT JOIN shipments s ON s."id" = jl."shipmentId"
      LEFT JOIN batches b ON b."id" = jl."batchId"
     WHERE je."companyId" = ${companyId} AND je."status" = 'POSTED' AND a."systemKey" = 'INVENTORY_IN_TRANSIT'
     GROUP BY 1`;
  const glTransitByOrder = new Map<string, Decimal>();
  let transitUnplaced = dec(0);
  for (const r of transitRows) {
    if (r.contractId) glTransitByOrder.set(r.contractId, dec(r.net));
    else transitUnplaced = transitUnplaced.plus(r.net);
  }
  const transitCorrections = [...new Set([...glTransitByOrder.keys(), ...costingTransitByOrder.keys()])]
    .map((cid) => ({
      contractId: cid,
      reference: reference.get(cid) ?? cid,
      amount: toMoney((glTransitByOrder.get(cid) ?? dec(0)).minus(costingTransitByOrder.get(cid) ?? dec(0))),
    }))
    .filter((c) => !c.amount.abs().lessThan('0.01'));

  // KG Loss Expense by order, from the lines tagged to it.
  const lossRows = await prisma.$queryRaw<Array<{ contractId: string | null; net: string }>>`
    SELECT COALESCE(jl."purchaseContractId", s."purchaseContractId", b."purchaseContractId") AS "contractId",
           SUM(jl."debitLocal" - jl."creditLocal")::text AS net
      FROM journal_lines jl JOIN journal_entries je ON je."id" = jl."journalEntryId" JOIN accounts a ON a."id" = jl."accountId"
      LEFT JOIN shipments s ON s."id" = jl."shipmentId"
      LEFT JOIN batches b ON b."id" = jl."batchId"
     WHERE je."companyId" = ${companyId} AND je."status" = 'POSTED' AND a."systemKey" = ${ACCOUNT_KEYS.KG_LOSS_EXPENSE}
     GROUP BY 1`;
  const glLossByOrder = new Map<string, Decimal>();
  for (const r of lossRows) if (r.contractId) glLossByOrder.set(r.contractId, dec(r.net));
  const lossCorrections = [...new Set([...glLossByOrder.keys(), ...costingLossByOrder.keys()])]
    .map((cid) => ({
      contractId: cid,
      reference: reference.get(cid) ?? cid,
      amount: toMoney((glLossByOrder.get(cid) ?? dec(0)).minus(costingLossByOrder.get(cid) ?? dec(0))),
    }))
    .filter((c) => !c.amount.abs().lessThan('0.01'));

  // Moving transit to the shelf changes the shelf too: what is left for the
  // stock / cost-of-sales pairs is the rest.
  const unattributed = toMoney(
    difference
      .minus(sum(corrections.map((c) => c.amount)))
      .minus(sum(transitCorrections.map((c) => c.amount)))
      .minus(sum(lossCorrections.map((c) => c.amount)))
      .minus(wipCorrection)
      .minus(abnormalCorrection)
      .minus(samplingCorrection),
  );
  return {
    glInventory,
    glCogs,
    glTransit,
    glLoss,
    costingLoss: toMoney(costingLoss),
    costingStock,
    costingCogs,
    costingTransit: toMoney(costingTransit),
    totalGap,
    difference,
    corrections,
    transitCorrections,
    lossCorrections,
    unattributed: unattributed.abs().lessThan('0.01') ? dec(0) : unattributed,
    transitUnplaced: toMoney(transitUnplaced),
    glWip,
    costingWip: roasting.wipLocal,
    glAbnormal,
    costingAbnormal: roasting.abnormalLocal,
    wipCorrection: wipCorrection.abs().lessThan('0.01') ? dec(0) : wipCorrection,
    abnormalCorrection: abnormalCorrection.abs().lessThan('0.01') ? dec(0) : abnormalCorrection,
    glSampling,
    costingSampling,
    samplingCorrection: samplingCorrection.abs().lessThan('0.01') ? dec(0) : samplingCorrection,
  };
}

export type RestateResult = { posted: false; reason: string; split?: InventorySplit } | { posted: true; entryId: string; split: InventorySplit };

/** Compares and, when the split has drifted, posts the restatement. */
export async function restateInventorySplit(params: { companyId: string; userId: string; trigger: string }): Promise<RestateResult> {
  const company = await prisma.company.findUniqueOrThrow({ where: { id: params.companyId }, select: { id: true, localCurrency: true } });
  const split = await computeInventorySplit(params.companyId);
  if (
    split.difference.abs().lessThan('0.01') &&
    split.transitCorrections.length === 0 &&
    split.lossCorrections.length === 0 &&
    split.wipCorrection.isZero() &&
    split.abnormalCorrection.isZero() &&
    split.samplingCorrection.isZero()
  )
    return { posted: false, reason: 'in step', split };
  if (!split.transitUnplaced.abs().lessThan('0.01')) {
    return { posted: false, reason: `in-transit lines with no order on them (${split.transitUnplaced.toFixed(2)}); left for review`, split };
  }
  if (split.totalGap.abs().greaterThan(TOLERANCE)) {
    return { posted: false, reason: `the ledger and the costing differ on the total by ${split.totalGap.toFixed(2)}; not a split — left for review`, split };
  }

  const contracts = await prisma.purchaseContract.findMany({
    where: { companyId: params.companyId, id: { in: [...split.corrections, ...split.transitCorrections, ...split.lossCorrections].map((c) => c.contractId) } },
    select: { id: true, rateLocalPerUsd: true, actualRateLocalPerUsd: true, shipments: { orderBy: { createdAt: 'asc' }, take: 1, select: { id: true } } },
  });
  const byId = new Map(contracts.map((c) => [c.id, c]));
  type Line = Parameters<typeof postJournalEntry>[1]['lines'][number];
  const pair = (amount: Decimal, label: string, contractId?: string): Line[] => {
    const c = contractId ? byId.get(contractId) : undefined;
    const rate = c ? dec(c.actualRateLocalPerUsd ?? c.rateLocalPerUsd) : dec(1);
    const tag = c ? { purchaseContractId: c.id, shipmentId: c.shipments[0]?.id } : {};
    const up = amount.greaterThan(0);
    const base = { currency: company.localCurrency, amount: amount.abs(), rateToUsd: rate, description: label, localOnly: true, ...tag };
    return [
      { ...base, accountKey: ACCOUNT_KEYS.INVENTORY, direction: up ? 'DEBIT' : 'CREDIT' } as Line,
      { ...base, accountKey: ACCOUNT_KEYS.COST_OF_GOODS_SOLD, direction: up ? 'CREDIT' : 'DEBIT' } as Line,
    ];
  };
  // In transit to the shelf (or back): the ledger's transit above the
  // costing's goes to Inventory, below it comes back from Inventory.
  const transitPair = (amount: Decimal, label: string, contractId: string): Line[] => {
    const c = byId.get(contractId);
    const rate = c ? dec(c.actualRateLocalPerUsd ?? c.rateLocalPerUsd) : dec(1);
    const tag = c ? { purchaseContractId: c.id, shipmentId: c.shipments[0]?.id } : {};
    const toShelf = amount.greaterThan(0);
    const base = { currency: company.localCurrency, amount: amount.abs(), rateToUsd: rate, description: label, localOnly: true, ...tag };
    return [
      { ...base, accountKey: ACCOUNT_KEYS.INVENTORY, direction: toShelf ? 'DEBIT' : 'CREDIT' } as Line,
      { ...base, accountKey: ACCOUNT_KEYS.INVENTORY_IN_TRANSIT, direction: toShelf ? 'CREDIT' : 'DEBIT' } as Line,
    ];
  };
  // KG Loss Expense back to the lost KG at the landed cost now: above it goes back to stock, below it comes from stock.
  const lossPair = (amount: Decimal, label: string, contractId: string): Line[] => {
    const c = byId.get(contractId);
    const rate = c ? dec(c.actualRateLocalPerUsd ?? c.rateLocalPerUsd) : dec(1);
    const tag = c ? { purchaseContractId: c.id, shipmentId: c.shipments[0]?.id } : {};
    const up = amount.greaterThan(0);
    const base = { currency: company.localCurrency, amount: amount.abs(), rateToUsd: rate, description: label, localOnly: true, ...tag };
    return [
      { ...base, accountKey: ACCOUNT_KEYS.INVENTORY, direction: up ? 'DEBIT' : 'CREDIT' } as Line,
      { ...base, accountKey: ACCOUNT_KEYS.KG_LOSS_EXPENSE, direction: up ? 'CREDIT' : 'DEBIT' } as Line,
    ];
  };
  // Roasting Work in Progress and Abnormal Roasting Loss back to the green cost now, against stock.
  const roastingPair = (amount: Decimal, label: string, key: string): Line[] => {
    const up = amount.greaterThan(0);
    const base = { currency: company.localCurrency, amount: amount.abs(), rateToUsd: 1, description: label, localOnly: true };
    return [
      { ...base, accountKey: ACCOUNT_KEYS.INVENTORY, direction: up ? 'DEBIT' : 'CREDIT' } as Line,
      { ...base, accountKey: key, direction: up ? 'CREDIT' : 'DEBIT' } as Line,
    ];
  };
  const lines: Line[] = [
    ...(split.wipCorrection.isZero() ? [] : roastingPair(split.wipCorrection, 'Roasting work in progress restated to the green landed cost', ACCOUNT_KEYS.ROASTING_WIP)),
    ...(split.abnormalCorrection.isZero() ? [] : roastingPair(split.abnormalCorrection, 'Abnormal roasting loss restated to the green landed cost', ACCOUNT_KEYS.ABNORMAL_ROASTING_LOSS)),
    ...(split.samplingCorrection.isZero() ? [] : roastingPair(split.samplingCorrection, 'Sampling expense restated to the batches\u2019 landed cost', ACCOUNT_KEYS.SAMPLING_EXPENSE)),
    ...split.lossCorrections.flatMap((c) => lossPair(c.amount, `KG loss restated to the landed cost — ${c.reference}`, c.contractId)),
    ...split.transitCorrections.flatMap((c) => transitPair(c.amount, `In transit restated to the costing — ${c.reference}`, c.contractId)),
    ...split.corrections.flatMap((c) => pair(c.amount, `Stock / cost of sales restated to the costing — ${c.reference}`, c.contractId)),
    ...(split.unattributed.isZero() ? [] : pair(split.unattributed, 'Stock / cost of sales restated to the costing — no order on the original lines')),
  ];
  if (lines.length === 0) return { posted: false, reason: 'nothing to post', split };

  const entryId = await transaction(async (tx) => {
    // One restatement at a time per company, and only against the ledger it was worked out from.
    await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`inventory-split:${params.companyId}`}))`);
    const [now] = await tx.$queryRaw<Array<{ local: string }>>`
      SELECT COALESCE(SUM(jl."debitLocal" - jl."creditLocal"), 0)::text AS local
        FROM journal_lines jl JOIN journal_entries je ON je."id" = jl."journalEntryId" JOIN accounts a ON a."id" = jl."accountId"
       WHERE je."companyId" = ${params.companyId} AND je."status" = 'POSTED' AND a."systemKey" = 'INVENTORY'`;
    if (!dec(now?.local ?? 0).minus(split.glInventory).abs().lessThan('0.005')) return null;
    const entry = await postJournalEntry(tx, {
      companyId: params.companyId,
      entryDate: new Date(),
      description: `Stock and cost of sales restated to the shipment costing after ${params.trigger}. The total cost of the coffee is unchanged.`,
      sourceType: 'INVENTORY_ADJUSTMENT',
      sourceId: `inventory-split-${new Date().toISOString()}-${params.companyId}`,
      createdById: params.userId,
      localCurrency: company.localCurrency,
      rateLocalPerUsd: 1,
      lines,
    });
    await writeAudit(tx, {
      companyId: params.companyId,
      userId: params.userId,
      action: 'INVENTORY_SPLIT_RESTATED',
      entityType: 'Company',
      entityId: params.companyId,
      before: { ledgerInventory: split.glInventory.toFixed(2), ledgerCogs: split.glCogs.toFixed(2), ledgerTransit: split.glTransit.toFixed(2) },
      after: {
        costingStock: split.costingStock.toFixed(2),
        restated: split.difference.toFixed(2),
        byOrder: split.corrections.map((c) => ({ order: c.reference, amount: c.amount.toFixed(2) })),
        transitByOrder: split.transitCorrections.map((c) => ({ order: c.reference, amount: c.amount.toFixed(2) })),
        unattributed: split.unattributed.toFixed(2),
        trigger: params.trigger,
      },
    });
    return entry.id;
  }, 60_000);
  return entryId ? { posted: true, entryId, split } : { posted: false, reason: 'the ledger moved while this was worked out; the next posting will restate it', split };
}
