import { prisma } from '@/lib/db';
import { getOrderSalesProgress } from '@/lib/services/profitability';

/**
 * How many shipments and containers a company has, in the client's words: a
 * shipment is a purchase order (ICUL/FID reference) — the Shipments list has
 * one row per order — and its containers are the containers on it. One order
 * is held as several shipment records (one per container or per loading), so
 * counting records said "32 shipments" for 9 orders (client, 16 Dec).
 *
 * Active: not sold out yet — coffee still to sell, the "Active / Partially
 * Sold" orders on Profitability. Reversed and draft orders never count.
 */
export type ShipmentCounts = {
  shipments: number;
  containers: number;
  activeShipments: number;
  activeContainers: number;
  /** Containers per shipment status, for the status chart. */
  containersByStatus: Record<string, number>;
};

export async function getShipmentCountsByOrder(companyId: string): Promise<ShipmentCounts> {
  const [records, progress] = await Promise.all([
    prisma.shipment.findMany({
      where: { companyId, purchaseContract: { status: 'POSTED' } },
      select: { purchaseContractId: true, status: true, containers: true },
    }),
    getOrderSalesProgress(companyId),
  ]);
  const byOrder = new Map<string, { containers: number; allClosed: boolean }>();
  const containersByStatus: Record<string, number> = {};
  for (const r of records) {
    const o = byOrder.get(r.purchaseContractId) ?? { containers: 0, allClosed: true };
    o.containers += r.containers;
    o.allClosed = o.allClosed && r.status === 'CLOSED';
    byOrder.set(r.purchaseContractId, o);
    containersByStatus[r.status] = (containersByStatus[r.status] ?? 0) + r.containers;
  }
  let containers = 0;
  let activeShipments = 0;
  let activeContainers = 0;
  for (const [contractId, o] of byOrder) {
    containers += o.containers;
    if (o.allClosed || progress.get(contractId)?.state === 'soldOut') continue;
    activeShipments += 1;
    activeContainers += o.containers;
  }
  return { shipments: byOrder.size, containers, activeShipments, activeContainers, containersByStatus };
}
