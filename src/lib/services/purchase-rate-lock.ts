import type { Tx } from '@/lib/db';
import { dec, toMoney, type Decimal } from '@/lib/money';
import { BusinessRuleError } from '@/lib/errors';
import { effectiveLocalRate } from '@/lib/purchase-fx';

/**
 * A purchase order's USD/local rate once the supplier has been paid.
 *
 * The client's rule (30 Nov): the rate on a purchase order stays editable
 * until the supplier payment is finalized, and every change moves the
 * shipment's costing. Once the supplier is paid, the rate those dollars were
 * settled at is locked against the order; after a part payment, the paid
 * part keeps its rate and only the unpaid part can still be corrected.
 *
 * How it is kept:
 *
 *   Each posted supplier payment records, on its allocation to the order, the
 *   order's rate for the unpaid part at the moment it was posted. Posting a
 *   payment therefore never moves a cost.
 *
 *   The order's own rate — the one every costing reads — is every dollar at
 *   its rate, weighted: the paid dollars at their locked rates, the unpaid
 *   dollars at the rate still open to correction. USD 50,000 paid at 10.30
 *   and USD 50,000 unpaid at 10.60 cost the coffee at 10.45.
 *
 *   Correcting the rate on the order corrects the unpaid part only. Paid in
 *   full, there is nothing left to correct and the rate is refused. Taking a
 *   payment back unlocks its dollars: they stay at the value they were
 *   costed at — nothing moves by itself — and become correctable again.
 *
 * An order in the company's own currency has no exchange rate at stake and
 * is never locked.
 */

export type RateLockPortion = {
  allocationId: string;
  paymentId: string;
  paymentNumber: string;
  paymentDate: Date;
  usd: Decimal;
  /** The order's rate these dollars are locked at. */
  rate: Decimal;
  /** What the payment itself was made at, for comparison only. */
  paidRate: Decimal | null;
  /** Posted before locking existed: locked at the order's present rate when the order is next corrected. */
  pending: boolean;
};

export type PurchaseRateLock = {
  /** False for an order in the company's own currency. */
  applies: boolean;
  totalUsd: Decimal;
  /** The order's rate: what costs its coffee. */
  orderRate: Decimal;
  portions: RateLockPortion[];
  paidUsd: Decimal;
  /** The paid dollars in local money, each at its locked rate. */
  paidLocal: Decimal;
  unpaidUsd: Decimal;
  /** The rate of the unpaid part — the one that can still be corrected. */
  unpaidRate: Decimal;
  fullyPaid: boolean;
};

/** Below this an order counts as paid in full, as everywhere else in the books. */
const PAID_TOLERANCE_USD = dec('0.005');
/** A rate shown to six places and sent back untouched is not a correction. */
const RATE_TOLERANCE = dec('0.000001');

type ContractRates = {
  currency: string;
  totalValueUsd: Decimal | string | number;
  rateLocalPerUsd: Decimal | string | number;
  actualRateLocalPerUsd?: Decimal | string | number | null;
};

export type LockRow = {
  allocationId: string;
  paymentId: string;
  paymentNumber: string;
  paymentDate: Date;
  usd: string;
  locked: string | null;
  paidRate: string | null;
};

export async function getPurchaseRateLock(db: Tx, contractId: string): Promise<PurchaseRateLock> {
  const contract = await db.purchaseContract.findUniqueOrThrow({
    where: { id: contractId },
    select: {
      currency: true,
      totalValueUsd: true,
      rateLocalPerUsd: true,
      actualRateLocalPerUsd: true,
      company: { select: { localCurrency: true } },
    },
  });
  // Paid means a posted payment whose cheque has not bounced or been cancelled.
  const rows = await db.$queryRaw<LockRow[]>`
    SELECT pa."id" AS "allocationId", p."id" AS "paymentId", p."paymentNumber", p."paymentDate",
           pa."amountUsd"::text AS usd, pa."lockedRateLocalPerUsd"::text AS locked,
           p."rateLocalPerUsd"::text AS "paidRate"
      FROM payment_allocations pa
      JOIN payments p ON p."id" = pa."paymentId"
     WHERE pa."purchaseContractId" = ${contractId}
       AND p."status" = 'POSTED'
       AND pa."amountUsd" > 0
       AND NOT EXISTS (SELECT 1 FROM cheques ch WHERE ch."paymentId" = p."id" AND ch.status IN ('BOUNCED', 'CANCELLED'))
     ORDER BY p."paymentDate", p."paymentNumber"`;
  return rateLockFrom(contract, contract.company.localCurrency, rows);
}

/** The arithmetic, apart from the database. */
export function rateLockFrom(contract: ContractRates, localCurrency: string, rows: LockRow[]): PurchaseRateLock {
  const orderRate = effectiveLocalRate(contract);
  const totalUsd = toMoney(contract.totalValueUsd);
  const applies = contract.currency.toUpperCase() !== localCurrency.toUpperCase();

  const locked = rows.filter((r) => r.locked !== null);
  const lockedUsd = locked.reduce((t, r) => t.plus(dec(r.usd)), dec(0));
  const lockedLocal = locked.reduce((t, r) => t.plus(dec(r.usd).times(dec(r.locked!))), dec(0));
  // Whatever is not locked — unpaid, or paid before locking existed — is at
  // the rate that keeps the order's rate what it is.
  const floatingUsd = totalUsd.minus(lockedUsd);
  let unpaidRate = orderRate;
  if (lockedUsd.greaterThan(0) && floatingUsd.greaterThan(PAID_TOLERANCE_USD)) {
    const derived = orderRate.times(totalUsd).minus(lockedLocal).dividedBy(floatingUsd).toDecimalPlaces(8);
    if (derived.greaterThan(0)) unpaidRate = derived;
  }

  const portions: RateLockPortion[] = rows.map((r) => ({
    allocationId: r.allocationId,
    paymentId: r.paymentId,
    paymentNumber: r.paymentNumber,
    paymentDate: r.paymentDate,
    usd: toMoney(r.usd),
    rate: r.locked !== null ? dec(r.locked) : unpaidRate,
    paidRate: r.paidRate !== null && dec(r.paidRate).greaterThan(1) ? dec(r.paidRate) : null,
    pending: r.locked === null,
  }));
  const paidUsd = portions.reduce((t, p) => t.plus(p.usd), dec(0));
  const paidLocal = portions.reduce((t, p) => t.plus(p.usd.times(p.rate)), dec(0));
  const unpaidUsd = totalUsd.minus(paidUsd).greaterThan(0) ? totalUsd.minus(paidUsd) : dec(0);

  return {
    applies,
    totalUsd,
    orderRate,
    portions,
    paidUsd: toMoney(paidUsd),
    paidLocal,
    unpaidUsd: toMoney(unpaidUsd),
    unpaidRate,
    fullyPaid: applies && paidUsd.greaterThan(0) && unpaidUsd.lessThanOrEqualTo(PAID_TOLERANCE_USD),
  };
}

/**
 * The order's rate after a correction, given the rate the user asked for the
 * unpaid part and the order's (possibly corrected) dollar value.
 *
 * Refused when the rate changes on an order already paid in full.
 */
export function correctedOrderRate(
  lock: PurchaseRateLock,
  params: { totalUsd: Decimal; requestedRate: Decimal; localCurrency: string },
): { rate: Decimal; unpaidRate: Decimal; rateChanged: boolean } {
  const requested = params.requestedRate;
  if (!lock.applies || lock.paidUsd.isZero()) {
    return { rate: requested, unpaidRate: requested, rateChanged: !requested.equals(lock.orderRate) };
  }
  const rateChanged = requested.minus(lock.unpaidRate).abs().greaterThan(RATE_TOLERANCE);
  const totalUsd = toMoney(params.totalUsd);
  const unpaidUsd = totalUsd.minus(lock.paidUsd);
  if (rateChanged && unpaidUsd.lessThanOrEqualTo(PAID_TOLERANCE_USD)) {
    throw new BusinessRuleError(
      `This order has been paid in full, so its rate is locked at ${lock.orderRate.toFixed(4)} ${params.localCurrency} per USD — the rate it stood at when the supplier was paid. To change it, take back the supplier payment first.`,
    );
  }
  const unpaidRate = rateChanged ? requested : lock.unpaidRate;
  // Nothing changed: the order keeps its rate to the last decimal.
  if (!rateChanged && totalUsd.equals(lock.totalUsd)) return { rate: lock.orderRate, unpaidRate, rateChanged };
  if (unpaidUsd.lessThanOrEqualTo(0)) {
    // The corrected order is no larger than what was paid: the paid rates alone.
    return { rate: lock.paidLocal.dividedBy(lock.paidUsd).toDecimalPlaces(8), unpaidRate, rateChanged };
  }
  const rate = lock.paidLocal.plus(unpaidUsd.times(unpaidRate)).dividedBy(totalUsd).toDecimalPlaces(8);
  return { rate, unpaidRate, rateChanged };
}

/**
 * Lock every paid part of the order that is not locked yet, at the rate its
 * dollars stand at now; `keep` gives a payment's own earlier lock back to it
 * (a posted payment being corrected in place).
 */
export async function lockPaidPortions(tx: Tx, lock: PurchaseRateLock, keep?: Map<string, Decimal>) {
  if (!lock.applies) return;
  for (const portion of lock.portions) {
    if (!portion.pending) continue;
    await tx.paymentAllocation.update({
      where: { id: portion.allocationId },
      data: { lockedRateLocalPerUsd: keep?.get(portion.paymentId) ?? portion.rate },
    });
  }
}
