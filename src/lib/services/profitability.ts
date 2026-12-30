import type { CoffeeForm } from '@prisma/client';
import { getOverheadByShipment } from '@/lib/services/overhead-allocation';
import { salesProgress, type SalesProgress } from '@/lib/shipment-progress';
import { getLostKgByOrder } from '@/lib/services/kg-loss';
import { prisma } from '@/lib/db';
import { getReportUsdRate, reportUsd } from '@/lib/services/management-fx';
import { getProfitAndLoss } from '@/lib/services/reports';
import { LIVE_ENTRY_SQL } from '@/lib/services/journal-visibility';
import { Decimal, type DecimalInput, dec, toMoney, toQuantity, toUnitCost, percentage } from '@/lib/money';

/**
 * ProfitabilityService.
 *
 * Every figure is computed from posted transactions. There is no stored "net
 * profit" column anywhere in the schema and no screen lets a user type one.
 *
 *   Allocated Landed Cost = sold KG x the batch's current landed cost per KG
 *   Gross Profit          = Sales Revenue − Allocated Landed Cost
 *   Net Profit            = Gross Profit  − Other (period) job costs
 *   Profit per KG         = Net Profit / sold KG
 *
 * Two things this deliberately does NOT do:
 *
 *   - It never counts unsold coffee as revenue. A job that is half sold shows
 *     the margin on the half that sold; the rest stays on the balance sheet as
 *     inventory.
 *   - It never double-counts freight. Contract freight and capitalised direct
 *     costs are already inside the batch's landed cost, so they reach the
 *     profit figure through cost of goods sold and are not deducted again.
 *     Only genuinely period costs — bank charges, commission, storage — appear
 *     as "other costs".
 */

export type ShipmentProfitability = {
  shipmentId: string;
  shipmentNumber: string;
  /** Containers on this shipment record (one record can carry several). */
  containers: number;
  jobNumber: string;
  contractId: string;
  contractNumber: string;
  contractReference: string;
  /** The order's own USD/MAD rate, locked or not. Report dollars are at the shared rate instead. */
  rateLocalPerUsd: Decimal;
  status: string;
  itemName: string;
  vendorName: string;
  customerNames: string[];
  purchaseQuantityKg: Decimal;
  receivedQuantityKg: Decimal;
  soldQuantityKg: Decimal;
  remainingQuantityKg: Decimal;
  bags: number;
  goodsCostUsd: Decimal;
  capitalisedCostUsd: Decimal;
  totalLandedCostUsd: Decimal;
  landedCostPerKgUsd: Decimal;
  /** Landed cost of the coffee that has actually been sold. */
  allocatedLandedCostUsd: Decimal;
  salesRevenueUsd: Decimal;
  /** Sales value over the kilograms sold — what a kilogram actually fetched. */
  averageSellingPriceUsd: Decimal;
  /** What is left on the shelf, at the batch's landed cost — the same basis the valuation and the balance sheet use. */
  onHandQuantityKg: Decimal;
  closingStockValueUsd: Decimal;
  grossProfitUsd: Decimal;
  /** Period costs booked to the job but not capitalised into stock. */
  otherCostsUsd: Decimal;
  netProfitUsd: Decimal;
  profitPerKgUsd: Decimal;
  grossMarginPct: Decimal;
  netMarginPct: Decimal;
  /**
   * This shipment's share of company overheads, when management has chosen to
   * allocate them. It is a management figure only: it is not in the ledger,
   * not in the company profit and loss, and not in `netProfitUsd`.
   */
  allocatedOverheadUsd: Decimal;
  /** Net profit after that management share — the "fully absorbed" view. */
  profitAfterOverheadUsd: Decimal;
  /** The same share in the company's currency, as the allocation stated it. */
  allocatedOverheadLocal: Decimal;
  /** Purchase USD converted at the contract rate, plus local costs. */
  goodsCostLocal: Decimal;
  /** Direct shipment costs in the company's currency, at the contract rate — the same rate COGS uses. */
  capitalisedCostLocal: Decimal;
  totalLandedCostLocal: Decimal;
  landedCostPerKgLocal: Decimal;
  allocatedLandedCostLocal: Decimal;
  salesRevenueLocal: Decimal;
  averageSellingPriceLocal: Decimal;
  closingStockValueLocal: Decimal;
  otherCostsLocal: Decimal;
  grossProfitLocal: Decimal;
  netProfitLocal: Decimal;
  profitPerKgLocal: Decimal;
  /**
   * Landed cost of the coffee sold, split in two (client, 3 Dec): the
   * supplier's price of the KG sold, and the shipment expenses those KG carry.
   * The two add up to allocatedLandedCost — the expenses are counted once.
   */
  soldPurchaseCostUsd: Decimal;
  soldPurchaseCostLocal: Decimal;
  soldExpenseUsd: Decimal;
  soldExpenseLocal: Decimal;
  /** The shipment expenses still carried by coffee not sold (in stock or still to arrive). */
  remainingExpenseUsd: Decimal;
  remainingExpenseLocal: Decimal;
  /** KG written off as lost (kg-loss.ts): out of stock, never sold. */
  lostQuantityKg: Decimal;
  /** Their landed cost — the KG Loss Expense of this shipment, counted once, outside cost of sales. */
  kgLossUsd: Decimal;
  kgLossLocal: Decimal;
  /**
   * Everything deducted between gross and net profit: the costs not added to
   * the coffee, and the shipment loss. The loss is in here, once.
   */
  totalExpensesUsd: Decimal;
  totalExpensesLocal: Decimal;
  /** Of that, the shipment expenses the lost KG carried — so sold + lost + still in stock = 100% of the expenses. */
  lostExpenseUsd: Decimal;
  lostExpenseLocal: Decimal;
  /** KG sent to the roaster (roasting.ts): they left this shipment as roasted coffee, neither sold nor lost. */
  roastedQuantityKg: Decimal;
  /** Their landed cost, carried into the roasted coffee's cost. */
  roastedCostUsd: Decimal;
  roastedCostLocal: Decimal;
  /** Of that, the shipment expenses those KG carried into the roasted coffee. */
  roastedExpenseUsd: Decimal;
  roastedExpenseLocal: Decimal;
  /** KG given to customers as samples (samples.ts): out of this shipment, never sold. */
  sampledQuantityKg: Decimal;
  /** The shipment expenses those KG carried: gone with them into Sampling Expense. */
  sampledExpenseLocal: Decimal;
};

type RawRow = {
  shipmentId: string;
  shipmentNumber: string;
  containers: number;
  jobNumber: string;
  contractId: string;
  contractNumber: string;
  contractReference: string;
  rateLocalPerUsd: string;
  status: string;
  itemName: string;
  vendorName: string;
  customerNames: string | null;
  orderedKg: string;
  receivedKg: string;
  soldKg: string;
  bags: string;
  goodsCostUsd: string;
  capitalisedCostUsd: string;
  allocatedLandedCostUsd: string;
  salesRevenueUsd: string;
  otherCostsUsd: string;
  goodsCostLocal: string;
  capitalisedCostLocal: string;
  salesRevenueLocal: string;
  otherCostsLocal: string;
  soldGoodsUsd: string;
};

/**
 * Where a shipment's KG went — sold, lost, roasted, on the shelf — and what
 * each carried, from the one batch costing (landed-cost.ts) every other screen
 * reads. A container's expenses follow its KG wherever they go, so sold +
 * lost + roasted + in stock is 100% of them.
 */
type KgSplit = {
  soldLocal: Decimal;
  soldExpenseLocal: Decimal;
  lostKg: Decimal;
  lostLocal: Decimal;
  lostUsd: Decimal;
  lostExpenseLocal: Decimal;
  lostExpenseUsd: Decimal;
  roastedKg: Decimal;
  roastedLocal: Decimal;
  roastedUsd: Decimal;
  roastedExpenseLocal: Decimal;
  roastedExpenseUsd: Decimal;
  sampledKg: Decimal;
  sampledExpenseLocal: Decimal;
  sampledExpenseUsd: Decimal;
  onHandKg: Decimal;
  onHandLocal: Decimal;
  onHandUsd: Decimal;
};
const noKg = (): KgSplit => ({
  soldLocal: dec(0), soldExpenseLocal: dec(0),
  lostKg: dec(0), lostLocal: dec(0), lostUsd: dec(0), lostExpenseLocal: dec(0), lostExpenseUsd: dec(0),
  roastedKg: dec(0), roastedLocal: dec(0), roastedUsd: dec(0), roastedExpenseLocal: dec(0), roastedExpenseUsd: dec(0),
  sampledKg: dec(0), sampledExpenseLocal: dec(0), sampledExpenseUsd: dec(0),
  onHandKg: dec(0), onHandLocal: dec(0), onHandUsd: dec(0),
});

async function kgSplitByShipment(companyId: string, shipmentId?: string): Promise<Map<string, KgSplit>> {
  const batches = await prisma.$queryRaw<Array<{ batchId: string; shipmentId: string; perKgUsd: string; sold: string; lost: string; roasted: string; sampled: string; onHand: string }>>`
    SELECT b."id" AS "batchId", b."shipmentId", b."landedUnitCostUsd"::text AS "perKgUsd", b."soldQuantityKg"::text AS sold,
           COALESCE((SELECT SUM(kl."quantityKg") FROM kg_losses kl WHERE kl."batchId" = b."id" AND kl."status" = 'POSTED'), 0)::text AS lost,
           COALESCE((SELECT SUM(rb."inputKg") FROM roasting_batches rb WHERE rb."greenBatchId" = b."id" AND rb."status" <> 'CANCELLED'), 0)::text AS roasted,
           COALESCE((SELECT SUM(si."quantityKg") FROM sample_issues si WHERE si."batchId" = b."id" AND si."status" = 'POSTED'), 0)::text AS sampled,
           COALESCE((SELECT SUM(ib."onHandKg") FROM inventory_balances ib WHERE ib."batchId" = b."id"), 0)::text AS "onHand"
      FROM batches b
     WHERE b."companyId" = ${companyId} AND b."shipmentId" IS NOT NULL
       AND (${shipmentId ?? null}::text IS NULL OR b."shipmentId" = ${shipmentId ?? null})`;
  const out = new Map<string, KgSplit>();
  if (batches.length === 0) return out;
  // Loaded here, not at the top: the costing service reads profitability in turn.
  const { getBatchCostingIndex } = await import('@/lib/services/landed-cost');
  const costing = await getBatchCostingIndex({ companyId, batchIds: batches.map((b) => b.batchId) });
  for (const b of batches) {
    const c = costing.get(b.batchId);
    const s = out.get(b.shipmentId) ?? noKg();
    out.set(b.shipmentId, s);
    s.lostKg = s.lostKg.plus(b.lost);
    s.roastedKg = s.roastedKg.plus(b.roasted);
    s.sampledKg = s.sampledKg.plus(b.sampled);
    s.onHandKg = s.onHandKg.plus(b.onHand);
    if (!c || !c.orderedKg.greaterThan(0)) continue;
    const feeLocal = c.allocatedExpenseLocal.dividedBy(c.orderedKg);
    const feeUsd = c.allocatedExpenseUsd.dividedBy(c.orderedKg);
    s.soldLocal = s.soldLocal.plus(dec(b.sold).times(c.landedPerKgLocal));
    s.soldExpenseLocal = s.soldExpenseLocal.plus(dec(b.sold).times(feeLocal));
    // A KG lost is worth the shipment's average landed cost (shipment-loss.ts).
    s.lostLocal = s.lostLocal.plus(dec(b.lost).times(c.lossPerKgLocal));
    s.lostUsd = s.lostUsd.plus(dec(b.lost).times(b.perKgUsd));
    s.lostExpenseLocal = s.lostExpenseLocal.plus(dec(b.lost).times(feeLocal));
    s.lostExpenseUsd = s.lostExpenseUsd.plus(dec(b.lost).times(feeUsd));
    s.roastedLocal = s.roastedLocal.plus(dec(b.roasted).times(c.landedPerKgLocal));
    s.roastedUsd = s.roastedUsd.plus(dec(b.roasted).times(b.perKgUsd));
    s.roastedExpenseLocal = s.roastedExpenseLocal.plus(dec(b.roasted).times(feeLocal));
    s.roastedExpenseUsd = s.roastedExpenseUsd.plus(dec(b.roasted).times(feeUsd));
    // Samples given away (samples.ts): the shipment expenses those KG carried went with them.
    s.sampledExpenseLocal = s.sampledExpenseLocal.plus(dec(b.sampled).times(feeLocal));
    s.sampledExpenseUsd = s.sampledExpenseUsd.plus(dec(b.sampled).times(feeUsd));
    s.onHandLocal = s.onHandLocal.plus(dec(b.onHand).times(c.landedPerKgLocal));
    s.onHandUsd = s.onHandUsd.plus(dec(b.onHand).times(b.perKgUsd));
  }
  return out;
}

/**
 * `usdRate`: Morocco and Pakistan state every dollar figure of a shipment as
 * its local figure ÷ the shared PO rate (management-fx.ts), the one rate every
 * report uses, so a shipment reads the same here, on the P&L and in the
 * exports. Only the purchase keeps its own dollars: that is what the supplier
 * was paid. The order's own rate stays on the row (`rateLocalPerUsd`). With no
 * shared rate (Dubai) the dollars are the transactions' own.
 */
function shape(row: RawRow, kg: KgSplit, usdRate: Decimal | null): ShipmentProfitability {
  const purchaseQuantityKg = toQuantity(row.orderedKg);
  const soldQuantityKg = toQuantity(row.soldKg);
  const usdOf = (stored: DecimalInput, local: DecimalInput) => (usdRate ? toMoney(dec(local).dividedBy(usdRate)) : toMoney(stored));
  const goodsCostLocal = toMoney(row.goodsCostLocal);
  const capitalisedCostLocal = toMoney(row.capitalisedCostLocal);
  const totalLandedCostLocal = toMoney(goodsCostLocal.plus(capitalisedCostLocal));
  const allocatedLandedCostLocal = toMoney(kg.soldLocal);
  const salesRevenueLocal = toMoney(row.salesRevenueLocal);
  const otherCostsLocal = toMoney(row.otherCostsLocal);
  const grossProfitLocal = toMoney(salesRevenueLocal.minus(allocatedLandedCostLocal));
  const lostQuantityKg = toQuantity(kg.lostKg);
  const kgLossLocal = toMoney(kg.lostLocal);
  // Net = Sales − COGS − other shipment costs − shipment loss, each cost once.
  const totalExpensesLocal = toMoney(otherCostsLocal.plus(kgLossLocal));
  const netProfitLocal = toMoney(grossProfitLocal.minus(totalExpensesLocal));

  const goodsCostUsd = toMoney(row.goodsCostUsd);
  const capitalisedCostUsd = usdOf(row.capitalisedCostUsd, capitalisedCostLocal);
  const totalLandedCostUsd = usdOf(goodsCostUsd.plus(capitalisedCostUsd), totalLandedCostLocal);
  const allocatedLandedCostUsd = usdOf(row.allocatedLandedCostUsd, allocatedLandedCostLocal);
  const salesRevenueUsd = usdOf(row.salesRevenueUsd, salesRevenueLocal);
  const otherCostsUsd = usdOf(row.otherCostsUsd, otherCostsLocal);
  const kgLossUsd = usdOf(kg.lostUsd, kgLossLocal);
  // Each total converted from its own local total, so no view is a cent of rounding from another.
  const grossProfitUsd = usdOf(salesRevenueUsd.minus(allocatedLandedCostUsd), grossProfitLocal);
  const totalExpensesUsd = usdOf(otherCostsUsd.plus(kgLossUsd), totalExpensesLocal);
  const netProfitUsd = usdOf(grossProfitUsd.minus(totalExpensesUsd), netProfitLocal);
  const onHandQuantityKg = toQuantity(kg.onHandKg);
  const closingStockValueLocal = toMoney(kg.onHandLocal);
  const closingStockValueUsd = usdOf(kg.onHandUsd, closingStockValueLocal);

  const soldExpenseLocal = toMoney(kg.soldExpenseLocal);
  const soldPurchaseCostLocal = toMoney(allocatedLandedCostLocal.minus(soldExpenseLocal));
  const soldPurchaseCostUsd = usdOf(row.soldGoodsUsd, soldPurchaseCostLocal);
  const soldExpenseUsd = toMoney(allocatedLandedCostUsd.minus(soldPurchaseCostUsd));
  // The shipment expenses the lost KG carried: gone with them, not still on the shelf.
  const lostExpenseLocal = toMoney(kg.lostExpenseLocal);
  const lostExpenseUsd = usdOf(kg.lostExpenseUsd, lostExpenseLocal);
  // The KG roasted, the same way: their goods and the expenses they carried into the roasted coffee.
  const roastedQuantityKg = toQuantity(kg.roastedKg);
  const roastedCostLocal = toMoney(kg.roastedLocal);
  const roastedCostUsd = usdOf(kg.roastedUsd, roastedCostLocal);
  const roastedExpenseLocal = toMoney(kg.roastedExpenseLocal);
  const roastedExpenseUsd = usdOf(kg.roastedExpenseUsd, roastedExpenseLocal);
  const sampledQuantityKg = toQuantity(kg.sampledKg);
  const sampledExpenseLocal = toMoney(kg.sampledExpenseLocal);
  const sampledExpenseUsd = usdOf(kg.sampledExpenseUsd, sampledExpenseLocal);

  return {
    soldPurchaseCostUsd,
    soldPurchaseCostLocal,
    soldExpenseUsd,
    soldExpenseLocal,
    remainingExpenseUsd: toMoney(capitalisedCostUsd.minus(soldExpenseUsd).minus(lostExpenseUsd).minus(roastedExpenseUsd).minus(sampledExpenseUsd)),
    remainingExpenseLocal: toMoney(capitalisedCostLocal.minus(soldExpenseLocal).minus(lostExpenseLocal).minus(roastedExpenseLocal).minus(sampledExpenseLocal)),
    sampledQuantityKg,
    sampledExpenseLocal,
    roastedQuantityKg,
    roastedCostUsd,
    roastedCostLocal,
    roastedExpenseUsd,
    roastedExpenseLocal,
    lostQuantityKg,
    kgLossUsd,
    kgLossLocal,
    totalExpensesUsd,
    totalExpensesLocal,
    lostExpenseUsd,
    lostExpenseLocal,
    shipmentId: row.shipmentId,
    shipmentNumber: row.shipmentNumber,
    containers: Number(row.containers),
    jobNumber: row.jobNumber,
    contractId: row.contractId,
    contractNumber: row.contractNumber,
    contractReference: row.contractReference,
    rateLocalPerUsd: dec(row.rateLocalPerUsd),
    status: row.status,
    itemName: row.itemName,
    vendorName: row.vendorName,
    customerNames: row.customerNames ? row.customerNames.split(', ') : [],
    purchaseQuantityKg,
    receivedQuantityKg: toQuantity(row.receivedKg),
    soldQuantityKg,
    remainingQuantityKg: toQuantity(purchaseQuantityKg.minus(soldQuantityKg).minus(lostQuantityKg).minus(roastedQuantityKg).minus(sampledQuantityKg)),
    bags: Number(row.bags),
    goodsCostUsd,
    capitalisedCostUsd,
    totalLandedCostUsd,
    landedCostPerKgUsd: purchaseQuantityKg.greaterThan(0)
      ? toUnitCost(totalLandedCostUsd.dividedBy(purchaseQuantityKg))
      : new Decimal(0),
    allocatedLandedCostUsd,
    salesRevenueUsd,
    averageSellingPriceUsd: soldQuantityKg.greaterThan(0)
      ? toUnitCost(salesRevenueUsd.dividedBy(soldQuantityKg))
      : new Decimal(0),
    onHandQuantityKg,
    closingStockValueUsd,
    grossProfitUsd,
    otherCostsUsd,
    netProfitUsd,
    profitPerKgUsd: soldQuantityKg.greaterThan(0)
      ? toUnitCost(netProfitUsd.dividedBy(soldQuantityKg))
      : new Decimal(0),
    allocatedOverheadUsd: new Decimal(0),
    profitAfterOverheadUsd: netProfitUsd,
    allocatedOverheadLocal: new Decimal(0),
    /*
     * In the company's own currency. The coffee's dollar cost never moves when
     * the rate paid for those dollars is confirmed — only its dirham cost does
     * — so a margin in dollars stayed put while the shipment's dirham profit
     * fell, and could show a healthy margin on a shipment that had become a
     * loss. For a company keeping its books in dollars the two are one figure.
     */
    grossMarginPct: percentage(grossProfitLocal, salesRevenueLocal),
    netMarginPct: percentage(netProfitLocal, salesRevenueLocal),
    goodsCostLocal,
    capitalisedCostLocal,
    totalLandedCostLocal,
    landedCostPerKgLocal: purchaseQuantityKg.greaterThan(0)
      ? toUnitCost(totalLandedCostLocal.dividedBy(purchaseQuantityKg))
      : new Decimal(0),
    allocatedLandedCostLocal,
    salesRevenueLocal,
    averageSellingPriceLocal: soldQuantityKg.greaterThan(0)
      ? toUnitCost(salesRevenueLocal.dividedBy(soldQuantityKg))
      : new Decimal(0),
    closingStockValueLocal,
    otherCostsLocal,
    grossProfitLocal,
    netProfitLocal,
    profitPerKgLocal: soldQuantityKg.greaterThan(0)
      ? toUnitCost(netProfitLocal.dividedBy(soldQuantityKg))
      : new Decimal(0),
  };
}

export async function getShipmentProfitability(params: {
  companyId: string;
  shipmentId?: string;
  from?: Date;
  to?: Date;
}): Promise<ShipmentProfitability[]> {
  const rows = await prisma.$queryRaw<RawRow[]>`
    SELECT
      s."id" AS "shipmentId", s."shipmentNumber", s."jobNumber", s."status"::text AS status, s."containers",
      pc."id" AS "contractId", pc."contractNumber", pc."contractReference",
      COALESCE(pc."actualRateLocalPerUsd", pc."rateLocalPerUsd")::text AS "rateLocalPerUsd",
      ci."itemName", v."vendorName",
      -- Who bought this shipment's coffee: by the lines sold from its batches,
      -- not by an invoice header, which may name another shipment or none.
      (SELECT string_agg(DISTINCT c2."customerName", ', ')
         FROM sales_invoice_lines sil2
         JOIN sales_invoices si2 ON si2."id" = sil2."salesInvoiceId"
         JOIN batches b8 ON b8."id" = sil2."batchId"
         JOIN customers c2 ON c2."id" = si2."customerId"
        WHERE b8."shipmentId" = s."id" AND si2."status" = 'POSTED') AS "customerNames",
      COALESCE((SELECT SUM(b."orderedQuantityKg")  FROM batches b WHERE b."shipmentId" = s."id"), 0)::text AS "orderedKg",
      COALESCE((SELECT SUM(b."receivedQuantityKg") FROM batches b WHERE b."shipmentId" = s."id"), 0)::text AS "receivedKg",
      COALESCE((SELECT SUM(b."soldQuantityKg")     FROM batches b WHERE b."shipmentId" = s."id"), 0)::text AS "soldKg",
      COALESCE((SELECT SUM(b."orderedBags")        FROM batches b WHERE b."shipmentId" = s."id"), 0)::text AS bags,
      COALESCE((SELECT SUM(b."purchaseCostUsd")    FROM batches b WHERE b."shipmentId" = s."id"), 0)::text AS "goodsCostUsd",
      COALESCE((SELECT SUM(b."capitalisedCostUsd") FROM batches b WHERE b."shipmentId" = s."id"), 0)::text AS "capitalisedCostUsd",
      -- Landed cost of what actually sold, at each batch's current landed rate.
      COALESCE((SELECT SUM(b."soldQuantityKg" * b."landedUnitCostUsd")
                  FROM batches b WHERE b."shipmentId" = s."id"), 0)::text AS "allocatedLandedCostUsd",
      -- The supplier's price of the KG sold — the coffee part of the cost of sales.
      COALESCE((SELECT SUM(b."soldQuantityKg" * b."purchaseCostUsd" / NULLIF(b."orderedQuantityKg", 0))
                  FROM batches b WHERE b."shipmentId" = s."id"), 0)::text AS "soldGoodsUsd",
      /*
       * Revenue follows the coffee, not the invoice header.
       *
       * One invoice routinely sells from two shipments of the same order, and
       * its header can name only one of them. Attributing revenue by the
       * header while cost of sales follows each line's batch left shipments
       * showing a cost with no sale against it, and the shipment results
       * stopped adding up to the company's. Both now walk the same path:
       * line to batch to shipment.
       */
      (COALESCE((SELECT SUM(sil."lineTotalUsd")
                   FROM sales_invoice_lines sil
                   JOIN sales_invoices si ON si."id" = sil."salesInvoiceId"
                   JOIN batches b4 ON b4."id" = sil."batchId"
                  WHERE b4."shipmentId" = s."id" AND si."status" = 'POSTED'), 0)
       - COALESCE((SELECT SUM(cnl."lineTotalUsd")
                     FROM credit_note_lines cnl
                     JOIN credit_notes cn ON cn."id" = cnl."creditNoteId"
                     JOIN batches b3 ON b3."id" = cnl."batchId"
                    WHERE b3."shipmentId" = s."id" AND cn."status" = 'POSTED' AND cn."type" = 'CUSTOMER'), 0)
       -- A credit for an allowance names no coffee, so it is shared over the
       -- shipments of the invoice it credits, in proportion to what each sold
       -- on that invoice. Without this the allowance would leave the shipment
       -- results while staying in the company's.
       - COALESCE((SELECT SUM(cnl."lineTotalUsd" * (SELECT COALESCE(SUM(sil2."lineTotalUsd"), 0) FROM sales_invoice_lines sil2
                            JOIN batches b7 ON b7."id" = sil2."batchId"
                           WHERE sil2."salesInvoiceId" = cn."salesInvoiceId" AND b7."shipmentId" = s."id")
                         / NULLIF((SELECT SUM(sil3."lineTotalUsd") FROM sales_invoice_lines sil3
                                    WHERE sil3."salesInvoiceId" = cn."salesInvoiceId"), 0))
                     FROM credit_note_lines cnl
                     JOIN credit_notes cn ON cn."id" = cnl."creditNoteId"
                    WHERE cnl."batchId" IS NULL AND cn."status" = 'POSTED' AND cn."type" = 'CUSTOMER'
                      AND cn."companyId" = s."companyId" AND cn."salesInvoiceId" IS NOT NULL), 0)
      )::text AS "salesRevenueUsd",
      -- Only period costs. Capitalised costs already sit inside landed cost.
      COALESCE((SELECT SUM(e."amountUsd") FROM expenses e
                 WHERE e."shipmentId" = s."id" AND e."status" = 'POSTED'
                   AND e."capitaliseToLandedCost" = false), 0)::text AS "otherCostsUsd",
      COALESCE((SELECT SUM(b."purchaseCostUsd" * COALESCE(pc."actualRateLocalPerUsd", pc."rateLocalPerUsd"))
                  FROM batches b WHERE b."shipmentId" = s."id"), 0)::text AS "goodsCostLocal",
      /*
       * The coffee at the purchase's own rate; the costs capitalised onto it
       * at the rates those costs were entered at (their weighted rate across
       * the order, cr.rate), never both at the purchase rate. What sold and
       * what is left carry the same blend, so landed = sold + on hand in
       * dirhams as well as in dollars.
       */
      COALESCE((SELECT SUM(b."capitalisedCostUsd") * COALESCE(cr."rate", COALESCE(pc."actualRateLocalPerUsd", pc."rateLocalPerUsd"))
                  FROM batches b WHERE b."shipmentId" = s."id"), 0)::text AS "capitalisedCostLocal",
      -- The same path in the company's own currency, at each invoice's rate.
      -- An invoice already in that currency counts at its own amount, as its
      -- journal did: to dollars at one rate and back at another moved it.
      (COALESCE((SELECT SUM(CASE WHEN si."currency" = co."localCurrency" THEN sil."lineTotal" ELSE sil."lineTotalUsd" * si."rateLocalPerUsd" END)
                   FROM sales_invoice_lines sil
                   JOIN sales_invoices si ON si."id" = sil."salesInvoiceId"
                   JOIN batches b5 ON b5."id" = sil."batchId"
                  WHERE b5."shipmentId" = s."id" AND si."status" = 'POSTED'), 0)
       - COALESCE((SELECT SUM(CASE WHEN cn."currency" = co."localCurrency" THEN cnl."lineTotal" ELSE cnl."lineTotalUsd" * cn."rateLocalPerUsd" END)
                     FROM credit_note_lines cnl
                     JOIN credit_notes cn ON cn."id" = cnl."creditNoteId"
                     JOIN batches b6 ON b6."id" = cnl."batchId"
                    WHERE b6."shipmentId" = s."id" AND cn."status" = 'POSTED' AND cn."type" = 'CUSTOMER'), 0)
       - COALESCE((SELECT SUM(CASE WHEN cn."currency" = co."localCurrency" THEN cnl."lineTotal" ELSE cnl."lineTotalUsd" * cn."rateLocalPerUsd" END * (SELECT COALESCE(SUM(sil2."lineTotalUsd"), 0) FROM sales_invoice_lines sil2
                            JOIN batches b7 ON b7."id" = sil2."batchId"
                           WHERE sil2."salesInvoiceId" = cn."salesInvoiceId" AND b7."shipmentId" = s."id")
                         / NULLIF((SELECT SUM(sil3."lineTotalUsd") FROM sales_invoice_lines sil3
                                    WHERE sil3."salesInvoiceId" = cn."salesInvoiceId"), 0))
                     FROM credit_note_lines cnl
                     JOIN credit_notes cn ON cn."id" = cnl."creditNoteId"
                    WHERE cnl."batchId" IS NULL AND cn."status" = 'POSTED' AND cn."type" = 'CUSTOMER'
                      AND cn."companyId" = s."companyId" AND cn."salesInvoiceId" IS NOT NULL), 0)
      )::text AS "salesRevenueLocal",
      COALESCE((SELECT SUM(e."amountLocal") FROM expenses e
                 WHERE e."shipmentId" = s."id" AND e."status" = 'POSTED'
                   AND e."capitaliseToLandedCost" = false), 0)::text AS "otherCostsLocal"
    FROM shipments s
    JOIN coffee_items ci ON ci."id" = s."itemId"
    JOIN vendors v ON v."id" = s."vendorId"
    JOIN purchase_contracts pc ON pc."id" = s."purchaseContractId"
    JOIN companies co ON co."id" = s."companyId"
    -- The weighted rate of the costs capitalised onto the order.
    LEFT JOIN LATERAL (
      SELECT SUM(e2."amountLocal") / NULLIF(SUM(e2."amountUsd"), 0) AS rate
      FROM expenses e2
      JOIN shipments s2 ON s2."id" = e2."shipmentId"
      WHERE s2."purchaseContractId" = pc."id" AND e2."status" = 'POSTED' AND e2."capitaliseToLandedCost" = true
    ) cr ON true
    WHERE s."companyId" = ${params.companyId}
      AND pc."status" = 'POSTED'
      AND (${params.shipmentId ?? null}::text IS NULL OR s."id" = ${params.shipmentId ?? null})
      AND (${params.from ?? null}::date IS NULL OR pc."contractDate" >= ${params.from ?? null}::date)
      AND (${params.to ?? null}::date IS NULL OR pc."contractDate" <= ${params.to ?? null}::date)
    ORDER BY s."shipmentNumber" DESC
  `;

  /*
   * The management overhead share, attached beside the accounting figures.
   *
   * The statutory result is untouched: these amounts live in their own table
   * and never reach a journal. They answer "what did this shipment cost once
   * its share of the office is counted?", which the accounts alone cannot.
   */
  const overheads = await getOverheadByShipment({ companyId: params.companyId, from: params.from, to: params.to });
  const usdRate = await getReportUsdRate(params.companyId);
  const kgSplit = await kgSplitByShipment(params.companyId, params.shipmentId);
  return rows.map((row) => {
    const shaped = shape(row, kgSplit.get(row.shipmentId) ?? noKg(), usdRate);
    const overhead = overheads.get(row.shipmentId);
    const allocatedOverheadUsd = reportUsd(toMoney(overhead?.local ?? 0), toMoney(overhead?.usd ?? 0), usdRate);
    return {
      ...shaped,
      allocatedOverheadUsd,
      allocatedOverheadLocal: toMoney(overhead?.local ?? new Decimal(0)),
      profitAfterOverheadUsd: toMoney(shaped.netProfitUsd.minus(allocatedOverheadUsd)),
    };
  });
}

/**
 * Direct shipment costs summed by category — freight, clearing, transport —
 * for the shipment costing report the client's requirements set out. Only
 * posted expenses, and each one counted once, under the category it was
 * booked to.
 */
export type ShipmentExpenseCategory = {
  shipmentId: string;
  category: string;
  capitalised: boolean;
  amountUsd: Decimal;
  amountLocal: Decimal;
  count: number;
};

export async function getShipmentExpensesByCategory(params: {
  companyId: string;
  shipmentId?: string;
}): Promise<Map<string, ShipmentExpenseCategory[]>> {
  const rows = await prisma.expense.findMany({
    where: {
      companyId: params.companyId,
      status: 'POSTED',
      shipmentId: params.shipmentId ? params.shipmentId : { not: null },
    },
    select: {
      shipmentId: true,
      amountUsd: true,
      amountLocal: true,
      capitaliseToLandedCost: true,
      expenseCategory: { select: { name: true } },
    },
  });

  const byShipment = new Map<string, ShipmentExpenseCategory[]>();
  for (const row of rows) {
    if (!row.shipmentId) continue;
    const list = byShipment.get(row.shipmentId) ?? [];
    const key = `${row.expenseCategory.name}:${row.capitaliseToLandedCost}`;
    const existing = list.find((l) => `${l.category}:${l.capitalised}` === key);
    if (existing) {
      existing.amountUsd = toMoney(existing.amountUsd.plus(row.amountUsd));
      existing.amountLocal = toMoney(existing.amountLocal.plus(row.amountLocal));
      existing.count += 1;
    } else {
      list.push({
        shipmentId: row.shipmentId,
        category: row.expenseCategory.name,
        capitalised: row.capitaliseToLandedCost,
        amountUsd: toMoney(row.amountUsd),
        amountLocal: toMoney(row.amountLocal),
        count: 1,
      });
    }
    byShipment.set(row.shipmentId, list);
  }
  for (const list of byShipment.values()) list.sort((a, b) => a.category.localeCompare(b.category));
  return byShipment;
}

export async function getShipmentProfitabilityById(
  companyId: string,
  shipmentId: string,
): Promise<ShipmentProfitability | null> {
  const rows = await getShipmentProfitability({ companyId, shipmentId });
  return rows[0] ?? null;
}

/** Company-wide totals, used by the dashboard cards and the P&L cross-check. */
export async function getCompanyProfitSummary(params: { companyId: string; from?: Date; to?: Date }) {
  const rows = await prisma.$queryRaw<
    Array<{
      revenue: string;
      cogs: string;
      expenses: string;
      soldKg: string;
      revenueLocal: string;
      cogsLocal: string;
      expensesLocal: string;
    }>
  >`
    SELECT
      -- The same figures in the company's currency, each document at its own
      -- rate: the invoice's for sales and their cost, the expense's for costs.
      -- An invoice in the company's own currency counts at its own amount.
      (COALESCE((SELECT SUM(CASE WHEN si."currency" = (SELECT c."localCurrency" FROM companies c WHERE c."id" = si."companyId")
                                 THEN si."subtotal" ELSE si."subtotalUsd" * si."rateLocalPerUsd" END) FROM sales_invoices si
                 WHERE si."companyId" = ${params.companyId} AND si."status" = 'POSTED'
                   AND (${params.from ?? null}::date IS NULL OR si."invoiceDate" >= ${params.from ?? null}::date)
                   AND (${params.to ?? null}::date IS NULL OR si."invoiceDate" <= ${params.to ?? null}::date)), 0)
      - COALESCE((SELECT SUM(CASE WHEN cn."currency" = (SELECT c."localCurrency" FROM companies c WHERE c."id" = cn."companyId")
                                   THEN cn."subtotalAmount" ELSE cn."subtotalAmountUsd" * cn."rateLocalPerUsd" END) FROM credit_notes cn
                 WHERE cn."companyId" = ${params.companyId} AND cn."status" = 'POSTED' AND cn."type" = 'CUSTOMER'
                   AND (${params.from ?? null}::date IS NULL OR cn."creditDate" >= ${params.from ?? null}::date)
                   AND (${params.to ?? null}::date IS NULL OR cn."creditDate" <= ${params.to ?? null}::date)), 0))::text AS "revenueLocal",
      (COALESCE((SELECT SUM(si."costOfGoodsUsd" * si."rateLocalPerUsd") FROM sales_invoices si
                 WHERE si."companyId" = ${params.companyId} AND si."status" = 'POSTED'
                   AND (${params.from ?? null}::date IS NULL OR si."invoiceDate" >= ${params.from ?? null}::date)
                   AND (${params.to ?? null}::date IS NULL OR si."invoiceDate" <= ${params.to ?? null}::date)), 0)
      - COALESCE((SELECT SUM(cn."costOfGoodsUsd" * cn."rateLocalPerUsd") FROM credit_notes cn
                 WHERE cn."companyId" = ${params.companyId} AND cn."status" = 'POSTED' AND cn."type" = 'CUSTOMER'
                   AND (${params.from ?? null}::date IS NULL OR cn."creditDate" >= ${params.from ?? null}::date)
                   AND (${params.to ?? null}::date IS NULL OR cn."creditDate" <= ${params.to ?? null}::date)), 0))::text AS "cogsLocal",
      COALESCE((SELECT SUM(e."amountLocal") FROM expenses e
                 WHERE e."companyId" = ${params.companyId} AND e."status" = 'POSTED'
                   AND e."capitaliseToLandedCost" = false
                   AND (${params.from ?? null}::date IS NULL OR e."expenseDate" >= ${params.from ?? null}::date)
                   AND (${params.to ?? null}::date IS NULL OR e."expenseDate" <= ${params.to ?? null}::date)), 0)::text AS "expensesLocal",
      (COALESCE((SELECT SUM(si."subtotalUsd") FROM sales_invoices si
                 WHERE si."companyId" = ${params.companyId} AND si."status" = 'POSTED'
                   AND (${params.from ?? null}::date IS NULL OR si."invoiceDate" >= ${params.from ?? null}::date)
                   AND (${params.to ?? null}::date IS NULL OR si."invoiceDate" <= ${params.to ?? null}::date)), 0)
      - COALESCE((SELECT SUM(cn."subtotalAmountUsd") FROM credit_notes cn
                 WHERE cn."companyId" = ${params.companyId} AND cn."status" = 'POSTED' AND cn."type" = 'CUSTOMER'
                   AND (${params.from ?? null}::date IS NULL OR cn."creditDate" >= ${params.from ?? null}::date)
                   AND (${params.to ?? null}::date IS NULL OR cn."creditDate" <= ${params.to ?? null}::date)), 0))::text AS revenue,
      (COALESCE((SELECT SUM(si."costOfGoodsUsd") FROM sales_invoices si
                 WHERE si."companyId" = ${params.companyId} AND si."status" = 'POSTED'
                   AND (${params.from ?? null}::date IS NULL OR si."invoiceDate" >= ${params.from ?? null}::date)
                   AND (${params.to ?? null}::date IS NULL OR si."invoiceDate" <= ${params.to ?? null}::date)), 0)
      - COALESCE((SELECT SUM(cn."costOfGoodsUsd") FROM credit_notes cn
                 WHERE cn."companyId" = ${params.companyId} AND cn."status" = 'POSTED' AND cn."type" = 'CUSTOMER'
                   AND (${params.from ?? null}::date IS NULL OR cn."creditDate" >= ${params.from ?? null}::date)
                   AND (${params.to ?? null}::date IS NULL OR cn."creditDate" <= ${params.to ?? null}::date)), 0))::text AS cogs,
      COALESCE((SELECT SUM(e."amountUsd") FROM expenses e
                 WHERE e."companyId" = ${params.companyId} AND e."status" = 'POSTED'
                   AND e."capitaliseToLandedCost" = false
                   AND (${params.from ?? null}::date IS NULL OR e."expenseDate" >= ${params.from ?? null}::date)
                   AND (${params.to ?? null}::date IS NULL OR e."expenseDate" <= ${params.to ?? null}::date)), 0)::text AS expenses,
      (COALESCE((SELECT SUM(sil."quantityKg") FROM sales_invoice_lines sil
                  JOIN sales_invoices si ON si."id" = sil."salesInvoiceId"
                 WHERE si."companyId" = ${params.companyId} AND si."status" = 'POSTED'
                   AND (${params.from ?? null}::date IS NULL OR si."invoiceDate" >= ${params.from ?? null}::date)
                   AND (${params.to ?? null}::date IS NULL OR si."invoiceDate" <= ${params.to ?? null}::date)), 0)
       - COALESCE((SELECT SUM(cnl."quantityKg") FROM credit_note_lines cnl
                    JOIN credit_notes cn ON cn."id" = cnl."creditNoteId"
                   WHERE cn."companyId" = ${params.companyId} AND cn."status" = 'POSTED' AND cn."type" = 'CUSTOMER'
                     AND (${params.from ?? null}::date IS NULL OR cn."creditDate" >= ${params.from ?? null}::date)
                     AND (${params.to ?? null}::date IS NULL OR cn."creditDate" <= ${params.to ?? null}::date)), 0))::text AS "soldKg"
  `;

  const soldKg = toQuantity(rows[0]?.soldKg ?? 0);
  const revenueLocal = toMoney(rows[0]?.revenueLocal ?? 0);

  // Net profit is the books' own: the Profit and Loss statement for the same
  // dates. Expense vouchers alone leave out the costs entered as journal
  // entries (fuel, bank charges, permits…), exchange differences, and value
  // cost of sales at the invoice's rate where the ledger holds the cost at
  // its own — so a figure built from them disagreed with the statement it
  // links to. Revenue and the sales' cost still come from the invoices, which
  // the reconciliation monitor checks against the ledger.
  const pnl = await getProfitAndLoss({
    companyId: params.companyId,
    from: params.from ?? new Date(Date.UTC(1970, 0, 1)),
    to: params.to ?? new Date(Date.UTC(9999, 11, 31)),
  });
  const netProfitLocal = toMoney(pnl.totals.netProfitLocal);
  // Gross Profit as the P&L states it: sales less the landed cost of the
  // coffee sold — its purchase cost and its shipment fees (client, 9 Dec).
  const statementGrossLocal = toMoney(dec(pnl.totals.grossProfitLocal));
  // Dollars: local ÷ the shared PO rate for Morocco and Pakistan, so every
  // view states one profit; Dubai's are the books' own.
  const usdRate = await getReportUsdRate(params.companyId);
  /** The dollars the books hold the cost of sales in: what the ledger check compares. */
  const bookedCogsUsd = toMoney(rows[0]?.cogs ?? 0);
  const netProfit = reportUsd(netProfitLocal, toMoney(pnl.totals.netProfitUsd), usdRate);
  const statementGrossUsd = reportUsd(statementGrossLocal, toMoney(dec(pnl.totals.grossProfitUsd)), usdRate);
  const revenue = reportUsd(revenueLocal, toMoney(rows[0]?.revenue ?? 0), usdRate);
  const grossProfit = usdRate ? statementGrossUsd : toMoney(revenue.minus(bookedCogsUsd));
  const cogs = toMoney(revenue.minus(grossProfit));
  /** Everything between gross and net profit: operating expenses and other items. */
  const expenses = toMoney(grossProfit.minus(netProfit));

  return {
    revenueUsd: revenue,
    revenueLocal,
    netProfitLocal,
    cogsUsd: cogs,
    bookedCogsUsd,
    expensesUsd: expenses,
    grossProfitUsd: grossProfit,
    netProfitUsd: netProfit,
    soldKg,
    profitPerKgUsd: soldKg.greaterThan(0) ? toUnitCost(netProfit.dividedBy(soldKg)) : new Decimal(0),
    grossMarginPct: percentage(grossProfit, revenue),
    netMarginPct: percentage(netProfit, revenue),
    /** Net profit over sales in the company's own currency — what the dashboard's MAD figure is a margin of. */
    netMarginLocalPct: percentage(netProfitLocal, revenueLocal),
    /** The P&L's Gross Profit: sales less Cost of Goods Sold (the coffee). */
    statementGrossProfitLocal: statementGrossLocal,
    statementGrossProfitUsd: statementGrossUsd,
    statementGrossMarginLocalPct: percentage(statementGrossLocal, revenueLocal),
  };
}

type BreakdownRow = { key: string; label: string; sublabel: string | null; revenue: string; cogs: string; qty: string };

/**
 * Morocco and Pakistan: the same breakdown from the cost of sales lines, whose
 * dollars are local ÷ the shared PO rate, so a customer, coffee, batch or
 * container adds up to the shipments and the P&L. Null for Dubai, which keeps
 * the dollars its invoices were posted in.
 */
async function sharedRateBreakdown(
  params: { companyId: string; from?: Date; to?: Date },
  kind: 'customer' | 'product' | 'batch' | 'container',
): Promise<BreakdownRow[] | null> {
  const usdRate = await getReportUsdRate(params.companyId);
  if (!usdRate) return null;
  // Credits come off the customer they were given to; the other views list what each sale was.
  const lines = (await getCogsReport(params)).filter((l) => kind === 'customer' || l.source === 'INVOICE');
  const [customers, batches] = await Promise.all([
    prisma.customer.findMany({ where: { id: { in: [...new Set(lines.map((l) => l.customerId))] } }, select: { id: true, country: true } }),
    prisma.batch.findMany({
      where: { id: { in: [...new Set(lines.map((l) => l.batchId).filter((id): id is string => !!id))] } },
      select: { id: true, batchNumber: true, lot: { select: { lotNumber: true } }, item: { select: { id: true, itemName: true, originCountry: true } }, container: { select: { id: true, containerNumber: true, containerType: true } } },
    }),
  ]);
  const countryOf = new Map(customers.map((c) => [c.id, c.country]));
  const batchOf = new Map(batches.map((b) => [b.id, b]));
  const out = new Map<string, { label: string; sublabel: string | null; revenue: Decimal; cogs: Decimal; qty: Decimal }>();
  const add = (key: string, label: string, sublabel: string | null, revenueLocal: Decimal, cogsLocal: Decimal, qty: Decimal) => {
    const row = out.get(key) ?? { label, sublabel, revenue: dec(0), cogs: dec(0), qty: dec(0) };
    row.revenue = row.revenue.plus(revenueLocal);
    row.cogs = row.cogs.plus(cogsLocal);
    row.qty = row.qty.plus(qty);
    out.set(key, row);
  };
  for (const l of lines) {
    const b = l.batchId ? batchOf.get(l.batchId) : undefined;
    if (kind === 'customer') add(l.customerId, l.customerName, countryOf.get(l.customerId) ?? null, l.revenueLocal, l.cogsLocal, l.quantityKg);
    else if (!b) continue;
    else if (kind === 'product') add(b.item.id, b.item.itemName, b.item.originCountry, l.revenueLocal, l.cogsLocal, l.quantityKg);
    else if (kind === 'batch') add(b.id, b.batchNumber, b.lot.lotNumber, l.revenueLocal, l.cogsLocal, l.quantityKg);
    else if (b.container) add(b.container.id, b.container.containerNumber, b.container.containerType, l.revenueLocal, l.cogsLocal, l.quantityKg);
  }
  if (kind === 'customer') {
    // Price-only credits name no coffee, so they are not cost of sales lines.
    const allowances = await prisma.$queryRaw<Array<{ customerId: string; value: string }>>`
      SELECT cn."customerId", SUM(CASE WHEN cn."currency" = co."localCurrency" THEN cnl."lineTotal" ELSE cnl."lineTotalUsd" * cn."rateLocalPerUsd" END)::text AS value
        FROM credit_note_lines cnl
        JOIN credit_notes cn ON cn."id" = cnl."creditNoteId"
        JOIN companies co ON co."id" = cn."companyId"
       WHERE cn."companyId" = ${params.companyId} AND cn."status" = 'POSTED' AND cn."type" = 'CUSTOMER'
         AND NOT (cnl."quantityKg" > 0 OR cnl."costTotalUsd" > 0)
         AND (${params.from ?? null}::date IS NULL OR cn."creditDate" >= ${params.from ?? null}::date)
         AND (${params.to ?? null}::date IS NULL OR cn."creditDate" <= ${params.to ?? null}::date)
       GROUP BY cn."customerId"`;
    for (const a of allowances) {
      const row = out.get(a.customerId);
      if (row) row.revenue = row.revenue.minus(a.value);
    }
  }
  return [...out.entries()]
    .sort(([, a], [, b]) => b.revenue.comparedTo(a.revenue))
    .map(([key, v]) => ({
      key,
      label: v.label,
      sublabel: v.sublabel,
      revenue: v.revenue.dividedBy(usdRate).toString(),
      cogs: v.cogs.dividedBy(usdRate).toString(),
      qty: v.qty.toString(),
    }));
}

function shapeBreakdown(rows: BreakdownRow[]) {
  return rows.map((row) => {
    const revenueUsd = toMoney(row.revenue);
    const cogsUsd = toMoney(row.cogs);
    const grossProfitUsd = toMoney(revenueUsd.minus(cogsUsd));
    const quantityKg = toQuantity(row.qty);
    return {
      key: row.key,
      label: row.label,
      sublabel: row.sublabel,
      quantityKg,
      revenueUsd,
      cogsUsd,
      grossProfitUsd,
      grossMarginPct: percentage(grossProfitUsd, revenueUsd),
      profitPerKgUsd: quantityKg.greaterThan(0)
        ? toUnitCost(grossProfitUsd.dividedBy(quantityKg))
        : new Decimal(0),
    };
  });
}

export async function getCustomerProfitability(params: { companyId: string; from?: Date; to?: Date }) {
  const shared = await sharedRateBreakdown(params, 'customer');
  if (shared) return shapeBreakdown(shared);
  const rows = await prisma.$queryRaw<BreakdownRow[]>`
    SELECT c."id" AS key, c."customerName" AS label, c."country" AS sublabel,
           (COALESCE(SUM(sil."lineTotalUsd"), 0)
            - COALESCE((SELECT SUM(cn."subtotalAmountUsd") FROM credit_notes cn
                         WHERE cn."customerId" = c."id" AND cn."status" = 'POSTED' AND cn."type" = 'CUSTOMER'
                           AND (${params.from ?? null}::date IS NULL OR cn."creditDate" >= ${params.from ?? null}::date)
                           AND (${params.to ?? null}::date IS NULL OR cn."creditDate" <= ${params.to ?? null}::date)), 0))::text AS revenue,
           (COALESCE(SUM(sil."costTotalUsd"), 0)
            - COALESCE((SELECT SUM(cn."costOfGoodsUsd") FROM credit_notes cn
                         WHERE cn."customerId" = c."id" AND cn."status" = 'POSTED' AND cn."type" = 'CUSTOMER'
                           AND (${params.from ?? null}::date IS NULL OR cn."creditDate" >= ${params.from ?? null}::date)
                           AND (${params.to ?? null}::date IS NULL OR cn."creditDate" <= ${params.to ?? null}::date)), 0))::text AS cogs,
           (COALESCE(SUM(sil."quantityKg"), 0)
            - COALESCE((SELECT SUM(cnl."quantityKg") FROM credit_note_lines cnl
                         JOIN credit_notes cn ON cn."id" = cnl."creditNoteId"
                        WHERE cn."customerId" = c."id" AND cn."status" = 'POSTED' AND cn."type" = 'CUSTOMER'
                          AND (${params.from ?? null}::date IS NULL OR cn."creditDate" >= ${params.from ?? null}::date)
                          AND (${params.to ?? null}::date IS NULL OR cn."creditDate" <= ${params.to ?? null}::date)), 0))::text AS qty
    FROM sales_invoice_lines sil
    JOIN sales_invoices si ON si."id" = sil."salesInvoiceId"
    JOIN customers c ON c."id" = si."customerId"
    WHERE si."companyId" = ${params.companyId} AND si."status" = 'POSTED'
      AND (${params.from ?? null}::date IS NULL OR si."invoiceDate" >= ${params.from ?? null}::date)
      AND (${params.to ?? null}::date IS NULL OR si."invoiceDate" <= ${params.to ?? null}::date)
    GROUP BY c."id", c."customerName", c."country"
    ORDER BY SUM(sil."lineTotalUsd") DESC
  `;
  return shapeBreakdown(rows);
}

export async function getProductProfitability(params: { companyId: string; from?: Date; to?: Date }) {
  const shared = await sharedRateBreakdown(params, 'product');
  if (shared) return shapeBreakdown(shared);
  const rows = await prisma.$queryRaw<BreakdownRow[]>`
    SELECT ci."id" AS key, ci."itemName" AS label, ci."originCountry" AS sublabel,
           COALESCE(SUM(sil."lineTotalUsd"), 0)::text AS revenue,
           COALESCE(SUM(sil."costTotalUsd"), 0)::text AS cogs,
           COALESCE(SUM(sil."quantityKg"), 0)::text   AS qty
    FROM sales_invoice_lines sil
    JOIN sales_invoices si ON si."id" = sil."salesInvoiceId"
    JOIN coffee_items ci ON ci."id" = sil."itemId"
    WHERE si."companyId" = ${params.companyId} AND si."status" = 'POSTED'
      AND (${params.from ?? null}::date IS NULL OR si."invoiceDate" >= ${params.from ?? null}::date)
      AND (${params.to ?? null}::date IS NULL OR si."invoiceDate" <= ${params.to ?? null}::date)
    GROUP BY ci."id", ci."itemName", ci."originCountry"
    ORDER BY SUM(sil."lineTotalUsd") DESC
  `;
  return shapeBreakdown(rows);
}

export async function getBatchProfitability(params: { companyId: string; from?: Date; to?: Date }) {
  const shared = await sharedRateBreakdown(params, 'batch');
  if (shared) return shapeBreakdown(shared);
  const rows = await prisma.$queryRaw<BreakdownRow[]>`
    SELECT b."id" AS key, b."batchNumber" AS label, l."lotNumber" AS sublabel,
           COALESCE(SUM(sil."lineTotalUsd"), 0)::text AS revenue,
           COALESCE(SUM(sil."costTotalUsd"), 0)::text AS cogs,
           COALESCE(SUM(sil."quantityKg"), 0)::text   AS qty
    FROM sales_invoice_lines sil
    JOIN sales_invoices si ON si."id" = sil."salesInvoiceId"
    JOIN batches b ON b."id" = sil."batchId"
    JOIN lots l ON l."id" = b."lotId"
    WHERE si."companyId" = ${params.companyId} AND si."status" = 'POSTED'
      AND (${params.from ?? null}::date IS NULL OR si."invoiceDate" >= ${params.from ?? null}::date)
      AND (${params.to ?? null}::date IS NULL OR si."invoiceDate" <= ${params.to ?? null}::date)
    GROUP BY b."id", b."batchNumber", l."lotNumber"
    ORDER BY SUM(sil."lineTotalUsd") DESC
  `;
  return shapeBreakdown(rows);
}

export async function getContainerProfitability(params: { companyId: string; from?: Date; to?: Date }) {
  const shared = await sharedRateBreakdown(params, 'container');
  if (shared) return shapeBreakdown(shared);
  const rows = await prisma.$queryRaw<BreakdownRow[]>`
    SELECT ct."id" AS key, ct."containerNumber" AS label, ct."containerType"::text AS sublabel,
           COALESCE(SUM(sil."lineTotalUsd"), 0)::text AS revenue,
           COALESCE(SUM(sil."costTotalUsd"), 0)::text AS cogs,
           COALESCE(SUM(sil."quantityKg"), 0)::text   AS qty
    FROM sales_invoice_lines sil
    JOIN sales_invoices si ON si."id" = sil."salesInvoiceId"
    JOIN containers ct ON ct."id" = sil."containerId"
    WHERE si."companyId" = ${params.companyId} AND si."status" = 'POSTED'
      AND (${params.from ?? null}::date IS NULL OR si."invoiceDate" >= ${params.from ?? null}::date)
      AND (${params.to ?? null}::date IS NULL OR si."invoiceDate" <= ${params.to ?? null}::date)
    GROUP BY ct."id", ct."containerNumber", ct."containerType"
    ORDER BY SUM(sil."lineTotalUsd") DESC
  `;
  return shapeBreakdown(rows);
}

/** Revenue, cost and margin by calendar month — drives the dashboard chart. */
export async function getMonthlyProfitability(params: { companyId: string; months?: number }) {
  const months = params.months ?? 12;
  const rows = await prisma.$queryRaw<
    Array<{ month: string; revenue: string; cogs: string; expenses: string; revenueLocal: string; cogsLocal: string; expensesLocal: string }>
  >`
    WITH period AS (
      SELECT generate_series(
        date_trunc('month', CURRENT_DATE) - (${months - 1} || ' months')::interval,
        date_trunc('month', CURRENT_DATE),
        '1 month'
      )::date AS month
    )
    SELECT to_char(p."month", 'YYYY-MM') AS month,
      (COALESCE((SELECT SUM(si."subtotalUsd") FROM sales_invoices si
                  WHERE si."companyId" = ${params.companyId} AND si."status" = 'POSTED'
                    AND date_trunc('month', si."invoiceDate") = p."month"), 0)
       - COALESCE((SELECT SUM(cn."subtotalAmountUsd") FROM credit_notes cn
                    WHERE cn."companyId" = ${params.companyId} AND cn."status" = 'POSTED' AND cn."type" = 'CUSTOMER'
                      AND date_trunc('month', cn."creditDate") = p."month"), 0))::text AS revenue,
      (COALESCE((SELECT SUM(si."costOfGoodsUsd") FROM sales_invoices si
                  WHERE si."companyId" = ${params.companyId} AND si."status" = 'POSTED'
                    AND date_trunc('month', si."invoiceDate") = p."month"), 0)
       - COALESCE((SELECT SUM(cn."costOfGoodsUsd") FROM credit_notes cn
                    WHERE cn."companyId" = ${params.companyId} AND cn."status" = 'POSTED' AND cn."type" = 'CUSTOMER'
                      AND date_trunc('month', cn."creditDate") = p."month"), 0))::text AS cogs,
      -- What the month's Profit and Loss puts between gross and net profit:
      -- operating expenses and other items, from the ledger — expense
      -- vouchers and costs entered as journal entries alike.
      COALESCE((SELECT SUM(jl."debitUsd" - jl."creditUsd")
                 FROM journal_lines jl
                 JOIN journal_entries je ON je."id" = jl."journalEntryId"
                 JOIN accounts a ON a."id" = jl."accountId"
                WHERE je."companyId" = ${params.companyId} AND ${LIVE_ENTRY_SQL}
                  AND ((a."type" = 'EXPENSE' AND a."reportGroup" IS DISTINCT FROM 'COGS')
                       OR (a."type" = 'INCOME' AND a."reportGroup" = 'OTHER_INCOME'))
                  AND date_trunc('month', je."entryDate") = p."month"), 0)::text AS expenses,
      -- The same month in the company's own currency, from the ledger: for
      -- Morocco and Pakistan the dollars are these ÷ the shared PO rate.
      COALESCE((SELECT SUM(jl."creditLocal" - jl."debitLocal")
                 FROM journal_lines jl
                 JOIN journal_entries je ON je."id" = jl."journalEntryId"
                 JOIN accounts a ON a."id" = jl."accountId"
                WHERE je."companyId" = ${params.companyId} AND ${LIVE_ENTRY_SQL}
                  AND a."type" = 'INCOME' AND a."reportGroup" IS DISTINCT FROM 'OTHER_INCOME'
                  AND date_trunc('month', je."entryDate") = p."month"), 0)::text AS "revenueLocal",
      COALESCE((SELECT SUM(jl."debitLocal" - jl."creditLocal")
                 FROM journal_lines jl
                 JOIN journal_entries je ON je."id" = jl."journalEntryId"
                 JOIN accounts a ON a."id" = jl."accountId"
                WHERE je."companyId" = ${params.companyId} AND ${LIVE_ENTRY_SQL}
                  AND a."type" = 'EXPENSE' AND a."reportGroup" = 'COGS'
                  AND date_trunc('month', je."entryDate") = p."month"), 0)::text AS "cogsLocal",
      COALESCE((SELECT SUM(jl."debitLocal" - jl."creditLocal")
                 FROM journal_lines jl
                 JOIN journal_entries je ON je."id" = jl."journalEntryId"
                 JOIN accounts a ON a."id" = jl."accountId"
                WHERE je."companyId" = ${params.companyId} AND ${LIVE_ENTRY_SQL}
                  AND ((a."type" = 'EXPENSE' AND a."reportGroup" IS DISTINCT FROM 'COGS')
                       OR (a."type" = 'INCOME' AND a."reportGroup" = 'OTHER_INCOME'))
                  AND date_trunc('month', je."entryDate") = p."month"), 0)::text AS "expensesLocal"
    FROM period p
    ORDER BY p."month"
  `;

  const usdRate = await getReportUsdRate(params.companyId);
  const usd = (local: string, own: string) => (usdRate ? toMoney(dec(local).dividedBy(usdRate)) : toMoney(own));
  return rows.map((row) => {
    const revenueUsd = usd(row.revenueLocal, row.revenue);
    const cogsUsd = usd(row.cogsLocal, row.cogs);
    const expensesUsd = usd(row.expensesLocal, row.expenses);
    const grossProfitUsd = toMoney(revenueUsd.minus(cogsUsd));
    return {
      month: row.month,
      revenueUsd,
      cogsUsd,
      expensesUsd,
      grossProfitUsd,
      netProfitUsd: toMoney(grossProfitUsd.minus(expensesUsd)),
    };
  });
}

/** Monthly purchases, for the dashboard's purchases chart. */
export async function getMonthlyPurchases(params: { companyId: string; months?: number }) {
  const months = params.months ?? 12;
  const rows = await prisma.$queryRaw<Array<{ month: string; value: string; qty: string }>>`
    WITH period AS (
      SELECT generate_series(
        date_trunc('month', CURRENT_DATE) - (${months - 1} || ' months')::interval,
        date_trunc('month', CURRENT_DATE),
        '1 month'
      )::date AS month
    )
    SELECT to_char(p."month", 'YYYY-MM') AS month,
      COALESCE((SELECT SUM(pc."totalValueUsd") FROM purchase_contracts pc
                 WHERE pc."companyId" = ${params.companyId} AND pc."status" = 'POSTED'
                   AND date_trunc('month', pc."contractDate") = p."month"), 0)::text AS value,
      COALESCE((SELECT SUM(b."orderedQuantityKg") FROM batches b
                 JOIN purchase_contracts pc2 ON pc2."id" = b."purchaseContractId"
                WHERE pc2."companyId" = ${params.companyId} AND pc2."status" = 'POSTED'
                   AND date_trunc('month', pc2."contractDate") = p."month"), 0)::text AS qty
    FROM period p
    ORDER BY p."month"
  `;
  return rows.map((row) => ({
    month: row.month,
    valueUsd: toMoney(row.value),
    quantityKg: toQuantity(row.qty),
  }));
}

export type CogsLine = {
  invoiceId: string;
  /** The batch the coffee was sold from, whose costing priced it. */
  batchId: string | null;
  invoiceNumber: string;
  invoiceDate: Date;
  customerId: string;
  customerName: string;
  itemName: string;
  batchNumber: string;
  /** The purchase order the sold stock came from — the shipment, for P&L by shipment. */
  contractId: string | null;
  /** The ICUL/FID order the sold stock came from. */
  contractReference: string;
  warehouseName: string | null;
  quantityKg: Decimal;
  revenueUsd: Decimal;
  cogsUsd: Decimal;
  grossProfitUsd: Decimal;
  /**
   * The same in the company's currency. Revenue as invoiced — an invoice in
   * that currency at its own amount — and cost from the one batch costing:
   * the KG at the batch's landed cost, the coffee at its order's USD/MAD
   * rate. Shipment profitability reads the same.
   */
  revenueLocal: Decimal;
  cogsLocal: Decimal;
  grossProfitLocal: Decimal;
  /**
   * The rate this line's dollars are stated at: the shared PO rate every
   * report uses (Morocco and Pakistan), else its order's own.
   */
  rateLocalPerUsd: Decimal | null;
  source: 'INVOICE' | 'CREDIT';
  /** Green coffee as bought, roasted (roasting.ts) or a blend (blending.ts): the Profit and Loss shows each apart. */
  itemForm: CoffeeForm;
};

/** Posted cost of goods sold, line by line, for the named report. */
export async function getCogsReport(params: { companyId: string; from?: Date; to?: Date }): Promise<CogsLine[]> {
  const rows = await prisma.$queryRaw<
    Array<{
      invoiceId: string;
      invoiceNumber: string;
      invoiceDate: Date;
      customerId: string;
      customerName: string;
      itemName: string;
      batchNumber: string;
      contractId: string | null;
      contractReference: string | null;
      warehouseName: string | null;
      quantityKg: string;
      revenueUsd: string;
      cogsUsd: string;
      batchId: string | null;
      revenueLocal: string;
      source: string;
      itemForm: string | null;
    }>
  >`
    SELECT * FROM (
      SELECT si."id" AS "invoiceId", si."invoiceNumber", si."invoiceDate",
             c."id" AS "customerId", c."customerName", ci."itemName", b."batchNumber", b."purchaseContractId" AS "contractId",
             (SELECT pc."contractReference" FROM purchase_contracts pc WHERE pc."id" = b."purchaseContractId") AS "contractReference",
             w."name" AS "warehouseName",
             sil."quantityKg"::text AS "quantityKg",
             sil."lineTotalUsd"::text AS "revenueUsd",
             sil."costTotalUsd"::text AS "cogsUsd",
             sil."batchId",
             (CASE WHEN si."currency" = co."localCurrency" THEN sil."lineTotal" ELSE sil."lineTotalUsd" * si."rateLocalPerUsd" END)::text AS "revenueLocal",
             'INVOICE'::text AS source,
             ci."form"::text AS "itemForm"
        FROM sales_invoice_lines sil
        JOIN sales_invoices si ON si."id" = sil."salesInvoiceId"
        JOIN customers c ON c."id" = si."customerId"
        JOIN coffee_items ci ON ci."id" = sil."itemId"
        JOIN batches b ON b."id" = sil."batchId"
        JOIN companies co ON co."id" = si."companyId"
        LEFT JOIN warehouses w ON w."id" = sil."warehouseId"
       WHERE si."companyId" = ${params.companyId} AND si."status" = 'POSTED'
         AND (${params.from ?? null}::date IS NULL OR si."invoiceDate" >= ${params.from ?? null}::date)
         AND (${params.to ?? null}::date IS NULL OR si."invoiceDate" <= ${params.to ?? null}::date)
      UNION ALL
      SELECT cn."id" AS "invoiceId", cn."creditNoteNumber" AS "invoiceNumber", cn."creditDate" AS "invoiceDate",
             c."id" AS "customerId", c."customerName",
             COALESCE(ci."itemName", 'Credit note') AS "itemName",
             COALESCE(b."batchNumber", '—') AS "batchNumber",
             b."purchaseContractId" AS "contractId",
             (SELECT pc."contractReference" FROM purchase_contracts pc WHERE pc."id" = b."purchaseContractId") AS "contractReference",
             w."name" AS "warehouseName",
             (-cnl."quantityKg")::text AS "quantityKg",
             (-cnl."lineTotalUsd")::text AS "revenueUsd",
             (-cnl."costTotalUsd")::text AS "cogsUsd",
             cnl."batchId",
             (-(CASE WHEN cn."currency" = co."localCurrency" THEN cnl."lineTotal" ELSE cnl."lineTotalUsd" * cn."rateLocalPerUsd" END))::text AS "revenueLocal",
             'CREDIT'::text AS source,
             ci."form"::text AS "itemForm"
        FROM credit_note_lines cnl
        JOIN credit_notes cn ON cn."id" = cnl."creditNoteId"
        JOIN customers c ON c."id" = cn."customerId"
        JOIN companies co ON co."id" = cn."companyId"
        LEFT JOIN coffee_items ci ON ci."id" = cnl."itemId"
        LEFT JOIN batches b ON b."id" = cnl."batchId"
        LEFT JOIN warehouses w ON w."id" = cnl."warehouseId"
       WHERE cn."companyId" = ${params.companyId} AND cn."status" = 'POSTED' AND cn."type" = 'CUSTOMER'
         AND (cnl."quantityKg" > 0 OR cnl."costTotalUsd" > 0)
         AND (${params.from ?? null}::date IS NULL OR cn."creditDate" >= ${params.from ?? null}::date)
         AND (${params.to ?? null}::date IS NULL OR cn."creditDate" <= ${params.to ?? null}::date)
    ) lines
    ORDER BY "invoiceDate", "invoiceNumber"
  `;

  // Loaded here, not at the top: the costing service reads profitability in turn.
  const { getBatchCostingIndex } = await import('@/lib/services/landed-cost');
  const batchIds = [...new Set(rows.map((r) => r.batchId).filter((id): id is string => !!id))];
  const costing = batchIds.length ? await getBatchCostingIndex({ companyId: params.companyId, batchIds }) : new Map();

  const usdRate = await getReportUsdRate(params.companyId);

  return rows.map((row) => {
    const revenueLocal = toMoney(row.revenueLocal);
    const revenueUsd = reportUsd(revenueLocal, toMoney(row.revenueUsd), usdRate);
    const batchCosting = row.batchId ? costing.get(row.batchId) : undefined;
    const perKgLocal = batchCosting?.landedPerKgLocal;
    // A credit with no coffee behind it carries no cost in either currency.
    const cogsLocal = perKgLocal ? toMoney(toQuantity(row.quantityKg).times(perKgLocal)) : new Decimal(0);
    const cogsUsd = reportUsd(cogsLocal, toMoney(row.cogsUsd), usdRate);
    return {
      invoiceId: row.invoiceId,
      batchId: row.batchId,
      invoiceNumber: row.invoiceNumber,
      invoiceDate: row.invoiceDate,
      customerId: row.customerId,
      customerName: row.customerName,
      itemName: row.itemName,
      batchNumber: row.batchNumber,
      contractId: row.contractId,
      contractReference: row.contractReference ?? '—',
      warehouseName: row.warehouseName,
      quantityKg: toQuantity(row.quantityKg),
      revenueUsd,
      cogsUsd,
      grossProfitUsd: toMoney(revenueUsd.minus(cogsUsd)),
      revenueLocal,
      cogsLocal,
      grossProfitLocal: toMoney(revenueLocal.minus(cogsLocal)),
      rateLocalPerUsd: usdRate ?? batchCosting?.rateLocalPerUsd ?? null,
      source: row.source === 'CREDIT' ? 'CREDIT' : 'INVOICE',
      itemForm: (row.itemForm as CoffeeForm | null) ?? 'GREEN',
    };
  });
}


/**
 * A shipment's expenses by category, each split between the coffee sold and
 * the coffee not yet sold (client, 3 Dec). Read from the shares each expense
 * was allocated to the containers with — the approved equal-container split,
 * or the one container an expense was charged to — so a container-specific
 * cost follows only its own container's sales. Category amounts are the
 * expenses' own, in the company's currency; total = sold + remaining.
 */
export type ShipmentExpenseSplit = {
  category: string;
  totalLocal: Decimal;
  soldLocal: Decimal;
  remainingLocal: Decimal;
  /** The share carried by KG written off as lost: used up with them, inside KG Loss Expense. */
  lostLocal: Decimal;
  /** The share carried by green KG sent to the roaster: it went on into the roasted coffee's cost. */
  roastedLocal: Decimal;
};

export async function getShipmentExpenseSplit(companyId: string, shipmentIds: string[]): Promise<ShipmentExpenseSplit[]> {
  if (shipmentIds.length === 0) return [];
  const rows = await prisma.$queryRaw<Array<{ category: string; total: string; sold: string; lost: string | null; roasted: string | null }>>`
    SELECT ec."name" AS category,
           SUM(sh."amountUsd" * e."amountLocal" / NULLIF(e."amountUsd", 0))::text AS total,
           SUM(sh."amountUsd" * e."amountLocal" / NULLIF(e."amountUsd", 0)
               * b."soldQuantityKg" / NULLIF(b."orderedQuantityKg", 0))::text AS sold,
           SUM(sh."amountUsd" * e."amountLocal" / NULLIF(e."amountUsd", 0)
               * COALESCE((SELECT SUM(kl."quantityKg") FROM kg_losses kl WHERE kl."batchId" = b."id" AND kl."status" = 'POSTED'), 0)
               / NULLIF(b."orderedQuantityKg", 0))::text AS lost,
           SUM(sh."amountUsd" * e."amountLocal" / NULLIF(e."amountUsd", 0)
               * COALESCE((SELECT SUM(rb."inputKg") FROM roasting_batches rb WHERE rb."greenBatchId" = b."id" AND rb."status" IN ('IN_ROASTING', 'COMPLETED')), 0)
               / NULLIF(b."orderedQuantityKg", 0))::text AS roasted
      FROM expense_batch_shares sh
      JOIN expenses e ON e."id" = sh."expenseId"
      JOIN expense_categories ec ON ec."id" = e."expenseCategoryId"
      JOIN batches b ON b."id" = sh."batchId"
     WHERE e."companyId" = ${companyId} AND b."companyId" = ${companyId}
       AND e."status" = 'POSTED' AND e."capitaliseToLandedCost" = true
       AND b."shipmentId" = ANY(${shipmentIds})
     GROUP BY ec."name"
     ORDER BY SUM(sh."amountUsd" * e."amountLocal" / NULLIF(e."amountUsd", 0)) DESC`;
  return rows.map((r) => {
    const totalLocal = toMoney(r.total ?? 0);
    const soldLocal = toMoney(r.sold ?? 0);
    const lostLocal = toMoney(r.lost ?? 0);
    const roastedLocal = toMoney(r.roasted ?? 0);
    return { category: r.category, totalLocal, soldLocal, lostLocal, roastedLocal, remainingLocal: toMoney(totalLocal.minus(soldLocal).minus(lostLocal).minus(roastedLocal)) };
  });
}

/** Every posted order's sales progress, by purchase order (shipment-progress.ts). */
export async function getOrderSalesProgress(companyId: string): Promise<Map<string, SalesProgress>> {
  const rows = await prisma.batch.groupBy({
    by: ['purchaseContractId'],
    where: { companyId, status: 'ACTIVE', purchaseContract: { status: 'POSTED' } },
    _sum: { orderedQuantityKg: true, receivedQuantityKg: true, soldQuantityKg: true },
  });
  const lost = await getLostKgByOrder(companyId);
  const { getRoastedKgByOrder } = await import('@/lib/services/roasting');
  const roasted = await getRoastedKgByOrder(companyId);
  const { getSampledKgByOrder } = await import('@/lib/services/samples');
  const sampled = await getSampledKgByOrder(companyId);
  return new Map(
    rows
      .filter((r) => r.purchaseContractId)
      .map((r) => [
        r.purchaseContractId as string,
        salesProgress({ orderedKg: r._sum.orderedQuantityKg ?? 0, receivedKg: r._sum.receivedQuantityKg ?? 0, soldKg: r._sum.soldQuantityKg ?? 0, lostKg: lost.get(r.purchaseContractId as string) ?? 0, roastedKg: roasted.get(r.purchaseContractId as string) ?? 0, sampledKg: sampled.get(r.purchaseContractId as string) ?? 0 }),
      ]),
  );
}
