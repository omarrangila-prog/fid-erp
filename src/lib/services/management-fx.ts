import { prisma } from '@/lib/db';
import { Decimal, dec, toMoney } from '@/lib/money';
import { effectiveLocalRate } from '@/lib/purchase-fx';

/**
 * The shared PO dollar rate: the one USD rate every report states its figures
 * in — P&L, shipment profitability, dashboard, statements and exports.
 *
 * Every figure is worked out in the company's own currency first and only
 * then shown in dollars, at one rate taken from the purchase orders: the
 * arithmetic mean of the approved orders' current rates, each order once
 * however many lines, containers or shipments it has (client, 15 Dec; it
 * replaces the average weighted by dollars of 30 Nov). Two orders at 10.20
 * and 10.40 give 10.30; a third at 10.50 gives 10.3666…, kept unrounded —
 * only what is displayed is rounded. Report filters never change it.
 *
 * The rate is local currency per USD, so dollars = local ÷ rate. It restates
 * reports only: an order keeps its own rate (locked or not), an invoice the
 * KG-weighted rate of its orders (lib/calc/invoice-rate.ts), and a voucher
 * posts at `postingRate`.
 */
export type PoRateOrder = {
  contractId: string;
  reference: string;
  contractNumber: string;
  contractDate: Date;
  shipments: string[];
  usdValue: Decimal;
  rate: Decimal;
  localValue: Decimal;
};

export type ConsolidatedPoRate = {
  localCurrency: string;
  /** Local currency per USD, unrounded, or null when no approved order carries one. */
  rate: Decimal | null;
  method: 'Arithmetic mean of the approved purchase orders, each counted once';
  orders: PoRateOrder[];
  totalUsd: Decimal;
  totalLocal: Decimal;
  /**
   * The orders' rate weighted by their dollars, four decimals: what a local
   * voucher with no order of its own is booked at (exchange-rate.ts). Never a
   * report rate.
   */
  postingRate: Decimal | null;
  /** Approved orders left out, and why — never silently. */
  excluded: Array<{ reference: string; reason: string }>;
};

export async function getConsolidatedPoRate(companyId: string): Promise<ConsolidatedPoRate> {
  const [company, contracts] = await Promise.all([
    prisma.company.findUniqueOrThrow({ where: { id: companyId }, select: { localCurrency: true } }),
    prisma.purchaseContract.findMany({
      where: { companyId, status: 'POSTED' },
      orderBy: { contractDate: 'asc' },
      select: {
        id: true,
        contractNumber: true,
        contractReference: true,
        contractDate: true,
        totalValueUsd: true,
        rateLocalPerUsd: true,
        actualRateLocalPerUsd: true,
        shipments: { select: { shipmentNumber: true }, orderBy: { createdAt: 'asc' } },
      },
    }),
  ]);

  const orders: PoRateOrder[] = [];
  const excluded: ConsolidatedPoRate['excluded'] = [];
  for (const c of contracts) {
    const rate = effectiveLocalRate(c);
    const usd = dec(c.totalValueUsd);
    if (!rate.greaterThan(0)) {
      excluded.push({ reference: c.contractReference, reason: 'No exchange rate on the order' });
      continue;
    }
    if (!usd.greaterThan(0)) {
      excluded.push({ reference: c.contractReference, reason: 'No purchase value on the order' });
      continue;
    }
    orders.push({
      contractId: c.id,
      reference: c.contractReference,
      contractNumber: c.contractNumber,
      contractDate: c.contractDate,
      shipments: c.shipments.map((s) => s.shipmentNumber),
      usdValue: toMoney(usd),
      rate,
      localValue: toMoney(usd.times(rate)),
    });
  }
  const totalUsd = orders.reduce((t, o) => t.plus(o.usdValue), new Decimal(0));
  const totalLocal = orders.reduce((t, o) => t.plus(o.usdValue.times(o.rate)), new Decimal(0));
  return {
    localCurrency: company.localCurrency,
    rate: orders.length ? orders.reduce((t, o) => t.plus(o.rate), new Decimal(0)).dividedBy(orders.length) : null,
    method: 'Arithmetic mean of the approved purchase orders, each counted once',
    orders,
    totalUsd: toMoney(totalUsd),
    totalLocal: toMoney(totalLocal),
    postingRate: totalUsd.greaterThan(0) ? totalLocal.dividedBy(totalUsd).toDecimalPlaces(4) : null,
    excluded,
  };
}

/** A company-currency figure in USD at the shared rate; null when there is no rate. */
export function atPoRate(local: Decimal, fx: Pick<ConsolidatedPoRate, 'rate'>): Decimal | null {
  return fx.rate && fx.rate.greaterThan(0) ? toMoney(local.dividedBy(fx.rate)) : null;
}

/**
 * The shared rate reports state their dollars at, or null to keep each
 * transaction's own dollars. Morocco and Pakistan: every reported USD figure
 * is its local figure ÷ this rate. Dubai: null.
 */
export async function getReportUsdRate(companyId: string): Promise<Decimal | null> {
  const company = await prisma.company.findUniqueOrThrow({ where: { id: companyId }, select: { localCurrency: true } });
  if (!['MAD', 'PKR'].includes(company.localCurrency.toUpperCase())) return null;
  const fx = await getConsolidatedPoRate(companyId);
  return fx.rate && fx.rate.greaterThan(0) ? fx.rate : null;
}

/** A company figure's dollars: local ÷ the report rate when there is one, else its own dollars. */
export function reportUsd(local: Decimal, ownUsd: Decimal, rate: Decimal | null): Decimal {
  return rate ? toMoney(local.dividedBy(rate)) : ownUsd;
}

/** How a report names the rate it used: "Shared PO rate: 1 USD = 10.3667 MAD — …". */
export function sharedRateNote(rate: Decimal | null, localCurrency: string): string | null {
  return rate
    ? `Shared PO rate: 1 USD = ${rate.toFixed(4)} ${localCurrency}, the average of the purchase orders' rates (each order once). USD = ${localCurrency} ÷ that rate, unrounded.`
    : null;
}
