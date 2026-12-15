import { prisma } from '@/lib/db';
import { dec, toMoney, percentage, type Decimal } from '@/lib/money';
import { getCogsReport, getShipmentProfitability } from '@/lib/services/profitability';
import { getRoastedBatchResults } from '@/lib/services/roasting';
import { getReportUsdRate } from '@/lib/services/management-fx';
import { getProfitAndLoss } from '@/lib/services/reports';
import { getCostOfSalesBreakdown } from '@/lib/services/cost-of-sales-breakdown';

/**
 * Profit and loss for one shipment or one customer (client brief §6.8–6.9).
 *
 * Built from the same sources as the company statement and the shipment
 * reports — the invoice lines, the batch costing, the expenses booked to the
 * shipment — never from a formula of its own. Company overheads are not
 * spread over shipments or customers by this report: where management has
 * allocated a share to a shipment it is shown, and the company's operating
 * expenses for the period are shown beside the result as unallocated, so
 * nothing is invented and nothing counted twice.
 */
export type ScopedPair = { local: Decimal; usd: Decimal | null };

export type ScopedPnl = {
  scope: 'shipment' | 'customer';
  label: string;
  /** Shipment P&L covers the shipment's whole life; customer P&L the period. */
  periodNote: string;
  revenue: ScopedPair;
  /** Landed cost of the coffee sold: purchase cost + shipment fees (client, 9 Dec). */
  cogs: ScopedPair;
  grossProfit: ScopedPair;
  /** Of the COGS, the shipment fees on the coffee sold — deducted once, there. */
  shipmentExpenses: ScopedPair;
  /** The fees on the KG lost: inside the Shipment Loss, not in COGS. */
  lostFees?: ScopedPair | null;
  grossMarginPct: Decimal | null;
  /** Period costs booked to the shipment, not capitalised into stock. */
  periodCosts: ScopedPair | null;
  /** Landed cost of the KG written off as lost on the shipment, and how many: the shipment page's figures. */
  kgLoss?: ScopedPair | null;
  lostKg?: Decimal;
  /** periodCosts + kgLoss: the loss is inside, once. */
  totalExpenses?: ScopedPair | null;
  /** Management's overhead share, where one was allocated: shown after the net profit, never in it. */
  allocatedOverhead: ScopedPair | null;
  profitAfterOverhead?: ScopedPair | null;
  /** Gross profit less total expenses — only where they are attributable. */
  netProfit: ScopedPair | null;
  netMarginPct: Decimal | null;
  /**
   * The coffee of this shipment sold roasted, apart from the green coffee
   * above: its sales, its batches' cost (green input + roasting bill), any
   * abnormal loss, and the shipment's whole profit — green net + roasted.
   */
  roasted?: { soldKg: Decimal; revenue: ScopedPair; cogs: ScopedPair; abnormalLoss: ScopedPair | null; profit: ScopedPair; shipmentTotal: ScopedPair } | null;
  /** Why there is no net figure, when there is none. */
  netNote: string | null;
  /** The company's operating expenses in the period, not attributed to this scope. */
  unallocatedCompanyExpensesLocal: Decimal;
  soldKg: Decimal;
  lines: number;
  /** How the USD equivalent is stated. */
  usdBasis: string;
};

const pair = (local: Decimal, usd: Decimal | null): ScopedPair => ({ local: toMoney(local), usd: usd === null ? null : toMoney(usd) });

/** One purchase order's shipment, over its whole life, as Shipment Profitability states it. */
export async function getShipmentPnl(params: { companyId: string; contractId: string; from: Date; to: Date }): Promise<ScopedPnl | null> {
  const rows = (await getShipmentProfitability({ companyId: params.companyId })).filter((r) => r.contractId === params.contractId);
  if (rows.length === 0) return null;
  const sum = (pick: (r: (typeof rows)[number]) => Decimal) => rows.reduce((t, r) => t.plus(pick(r)), dec(0));
  // The shared PO rate, as on every report; Dubai, which has none, the order's own.
  const shared = await getReportUsdRate(params.companyId);
  const rate = shared ?? rows[0].rateLocalPerUsd;
  const usd = (local: Decimal) => (rate.greaterThan(0) ? local.dividedBy(rate) : null);
  const revenue = sum((r) => r.salesRevenueLocal);
  const landed = sum((r) => r.allocatedLandedCostLocal);
  // Of the landed cost of what sold, the shipment expenses (the rest is the coffee).
  const shipping = (await getCostOfSalesBreakdown({ companyId: params.companyId, contractId: params.contractId })).expensesTotal.local;
  const cogs = landed;
  const gross = revenue.minus(cogs);
  const period = sum((r) => r.otherCostsLocal);
  const overhead = sum((r) => r.allocatedOverheadLocal);
  const kgLoss = sum((r) => r.kgLossLocal);
  const lostFees = sum((r) => r.lostExpenseLocal);
  const totalExpenses = period.plus(kgLoss);
  const net = gross.minus(totalExpenses);
  const company = await getProfitAndLoss({ companyId: params.companyId, from: params.from, to: params.to });
  const roasted = await getRoastedBatchResults({ companyId: params.companyId, contractId: params.contractId });
  const roastedSum = (pick: (r: (typeof roasted)[number]) => Decimal) => roasted.reduce((t, r) => t.plus(pick(r)), dec(0));
  const roastedProfit = roastedSum((r) => r.profitLocal);
  const abnormal = roastedSum((r) => r.abnormalLossLocal);
  const local = (v: Decimal) => pair(v, usd(v));
  return {
    scope: 'shipment',
    label: rows[0].contractReference,
    periodNote: 'The shipment over its whole life — every sale of its coffee and every cost booked to it, whatever the date.',
    revenue: pair(revenue, usd(revenue)),
    cogs: pair(cogs, usd(cogs)),
    grossProfit: pair(gross, usd(gross)),
    shipmentExpenses: pair(shipping, usd(shipping)),
    lostFees: lostFees.isZero() ? null : pair(lostFees, usd(lostFees)),
    grossMarginPct: revenue.isZero() ? null : percentage(gross, revenue),
    periodCosts: pair(period, usd(period)),
    kgLoss: kgLoss.isZero() ? null : pair(kgLoss, usd(kgLoss)),
    lostKg: sum((r) => r.lostQuantityKg),
    totalExpenses: pair(totalExpenses, usd(totalExpenses)),
    allocatedOverhead: overhead.isZero() ? null : pair(overhead, usd(overhead)),
    profitAfterOverhead: overhead.isZero() ? null : pair(net.minus(overhead), usd(net.minus(overhead))),
    netProfit: pair(net, usd(net)),
    netMarginPct: revenue.isZero() ? null : percentage(net, revenue),
    roasted: roasted.length
      ? {
          soldKg: roastedSum((r) => r.soldKg),
          revenue: local(roastedSum((r) => r.revenueLocal)),
          cogs: local(roastedSum((r) => r.cogsLocal)),
          abnormalLoss: abnormal.isZero() ? null : local(abnormal),
          profit: local(roastedProfit),
          shipmentTotal: local(net.plus(roastedProfit)),
        }
      : null,
    netNote: overhead.isZero() ? 'No company overhead has been allocated to this shipment; net profit is after its own expenses only.' : null,
    unallocatedCompanyExpensesLocal: toMoney(company.totals.operatingExpensesLocal),
    soldKg: sum((r) => r.soldQuantityKg),
    lines: rows.length,
    usdBasis: shared
      ? `≈ USD at the shared PO rate, ${rate.toFixed(4)}. This order's own rate is ${rows[0].rateLocalPerUsd.toString()}.`
      : `≈ USD at this order's own rate, ${rate.toString()}.`,
  };
}

/** One customer, in the period: what they bought, what it cost, the margin. */
export async function getCustomerPnl(params: { companyId: string; customerId: string; from: Date; to: Date }): Promise<ScopedPnl | null> {
  const customer = await prisma.customer.findFirst({ where: { id: params.customerId, companyId: params.companyId }, select: { customerName: true } });
  if (!customer) return null;
  const lines = (await getCogsReport({ companyId: params.companyId, from: params.from, to: params.to })).filter((l) => l.customerId === params.customerId);
  // Price-only credit notes carry no coffee, so the cost-of-sales lines leave
  // them out; they still reduce what the customer was sold.
  const [priceCredits] = await prisma.$queryRaw<Array<{ local: string | null }>>`
    SELECT SUM(CASE WHEN cn."currency" = co."localCurrency" THEN cnl."lineTotal" ELSE cnl."lineTotalUsd" * cn."rateLocalPerUsd" END)::text AS local
      FROM credit_note_lines cnl
      JOIN credit_notes cn ON cn."id" = cnl."creditNoteId"
      JOIN companies co ON co."id" = cn."companyId"
     WHERE cn."companyId" = ${params.companyId} AND cn."customerId" = ${params.customerId}
       AND cn."status" = 'POSTED' AND cn."type" = 'CUSTOMER'
       AND NOT (cnl."quantityKg" > 0 OR cnl."costTotalUsd" > 0)
       AND cn."creditDate" BETWEEN ${params.from}::date AND ${params.to}::date`;
  const priceCreditLocal = dec(priceCredits?.local ?? 0);
  const revenue = lines.reduce((t, l) => t.plus(l.revenueLocal), dec(0)).minus(priceCreditLocal);
  const landed = lines.reduce((t, l) => t.plus(l.cogsLocal), dec(0));
  // Of that, the shipment expenses that went with the coffee (the rest is the coffee).
  const shippingPart = await getCostOfSalesBreakdown({ companyId: params.companyId, from: params.from, to: params.to, customerId: params.customerId });
  const shipping = shippingPart.expensesTotal.local;
  const cogs = landed;
  const gross = revenue.minus(cogs);
  const net = gross;
  // Dollars at the shared PO rate. Where there is none (Dubai), each line's at
  // the rate of the order its coffee came from; with a price-only credit there
  // is no order to state it at, so no total.
  const shared = await getReportUsdRate(params.companyId);
  const allRated = Boolean(shared) || (lines.every((l) => l.rateLocalPerUsd) && priceCreditLocal.isZero());
  const usdOf = (total: Decimal, pick: (l: (typeof lines)[number]) => Decimal) =>
    shared ? total.dividedBy(shared) : allRated ? lines.reduce((t, l) => t.plus(pick(l).dividedBy(l.rateLocalPerUsd!)), dec(0)) : null;
  const revenueUsd = usdOf(revenue, (l) => l.revenueLocal);
  const cogsUsd = usdOf(cogs, (l) => l.cogsLocal);
  const shippingUsd = shared ? shipping.dividedBy(shared) : allRated ? shippingPart.expensesTotal.usd : null;
  const company = await getProfitAndLoss({ companyId: params.companyId, from: params.from, to: params.to });
  return {
    scope: 'customer',
    label: customer.customerName,
    periodNote: 'Invoices and credit notes dated in the period.',
    revenue: pair(revenue, revenueUsd),
    cogs: pair(cogs, cogsUsd),
    grossProfit: pair(gross, revenueUsd && cogsUsd ? revenueUsd.minus(cogsUsd) : null),
    shipmentExpenses: pair(shipping, shippingUsd),
    grossMarginPct: revenue.isZero() ? null : percentage(gross, revenue),
    periodCosts: null,
    allocatedOverhead: null,
    netProfit: pair(net, revenueUsd && cogsUsd ? revenueUsd.minus(cogsUsd) : null),
    netMarginPct: revenue.isZero() ? null : percentage(net, revenue),
    netNote: 'The shipment fees on what this customer bought are in its Cost of Goods Sold. Company overheads are not allocated to customers.',
    unallocatedCompanyExpensesLocal: toMoney(company.totals.operatingExpensesLocal),
    soldKg: lines.reduce((t, l) => t.plus(l.quantityKg), dec(0)),
    lines: lines.length,
    usdBasis: shared
      ? `≈ USD at the shared PO rate, ${shared.toFixed(4)}.`
      : allRated
      ? '≈ USD with each line at the USD/MAD rate of the order its coffee came from.'
      : 'USD equivalent unavailable: a credit note has no order rate to state it at.',
  };
}
