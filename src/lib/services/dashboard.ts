import { prisma } from '@/lib/db';
import { getShipmentCountsByOrder } from '@/lib/services/shipment-counts';
import { VISIBLE_DOCUMENT_STATUSES } from '@/lib/constants';
import { Decimal, dec, toMoney, toQuantity } from '@/lib/money';
import { getFinancialPosition } from '@/lib/services/reports';
import { getCompanyProfitSummary, getMonthlyProfitability } from '@/lib/services/profitability';
import { getConsolidatedPoRate } from '@/lib/services/management-fx';
import { getCustomerReceivablesSummary } from '@/lib/services/receivables';
import { getInventoryValuation } from '@/lib/services/stock';
import { getReceivables, getPayables, summariseAgeing } from '@/lib/services/receivables';
import { SHIPMENT_STATUSES_IN_TRANSIT } from '@/lib/constants';
import { getAgentSummaries, agentRelationship } from '@/lib/services/agent-account';
import { getCompanyDay } from '@/lib/services/company';

/**
 * Dashboard aggregation.
 *
 * Everything on the dashboard is a live query. The point of the screen is to
 * answer the practical questions — how much cash, how much stock, who owes me,
 * what is my profit — in one look, so the figures are grouped the way a person
 * would ask for them rather than the way the ledger stores them.
 */

export type DashboardData = Awaited<ReturnType<typeof getDashboard>>;

/**
 * The last dozen documents of any kind, newest first.
 *
 * A trader opening the dashboard wants to see that this morning's work landed,
 * without hunting through five separate lists — so invoices, receipts, payments,
 * expenses, goods receipts and transfers are gathered into one stream.
 */
export async function getRecentActivity(companyId: string, limit = 6) {
  return prisma.$queryRaw<
    Array<{ date: Date; kind: string; reference: string; party: string; amount: string; currency: string; status: string; href: string }>
  >`
    SELECT si."invoiceDate" AS date, 'Invoice' AS kind, si."invoiceNumber" AS reference,
           c."customerName" AS party, si."totalAmount"::text AS amount, si."currency",
           si."status"::text AS status, '/sales/' || si."id" AS href
      FROM sales_invoices si JOIN customers c ON c."id" = si."customerId"
     WHERE si."companyId" = ${companyId} AND si."status" IN ('DRAFT', 'POSTED')
    UNION ALL
    SELECT r."receiptDate", 'Receipt', r."receiptNumber", c."customerName",
           r."amount"::text, r."currency", r."status"::text, '/finance/receipts/' || r."id"
      FROM receipts r JOIN customers c ON c."id" = r."customerId"
     WHERE r."companyId" = ${companyId} AND r."status" IN ('DRAFT', 'POSTED')
    UNION ALL
    SELECT p."paymentDate", 'Payment', p."paymentNumber", COALESCE(v."vendorName", 'Unpaid expenses'),
           p."amount"::text, p."currency", p."status"::text, '/finance/payments/' || p."id"
      FROM payments p LEFT JOIN vendors v ON v."id" = p."vendorId"
     WHERE p."companyId" = ${companyId} AND p."status" IN ('DRAFT', 'POSTED')
    UNION ALL
    SELECT e."expenseDate", 'Expense', e."expenseNumber", ec."name",
           e."amount"::text, e."currency", e."status"::text, '/finance/expenses/' || e."id"
      FROM expenses e JOIN expense_categories ec ON ec."id" = e."expenseCategoryId"
     WHERE e."companyId" = ${companyId} AND e."status" IN ('DRAFT', 'POSTED')
    UNION ALL
    SELECT gr."receiptDate", 'Goods Receipt', gr."grnNumber", w."name",
           COALESCE((SELECT SUM(grl."quantityKg") FROM goods_receipt_lines grl
                      WHERE grl."goodsReceiptId" = gr."id"), 0)::text,
           'KG', gr."status"::text, '/goods-receipts'
      FROM goods_receipts gr JOIN warehouses w ON w."id" = gr."warehouseId"
     WHERE gr."companyId" = ${companyId}
    ORDER BY date DESC
    LIMIT ${limit}`;
}

/**
 * Batches running low, so somebody can chase a replacement before a customer
 * asks for coffee that is not there.
 */
export async function getLowStock(companyId: string, thresholdKg = 5000, limit = 5) {
  return prisma.$queryRaw<
    Array<{ itemName: string; warehouseName: string; warehouseCode: string; batchNumber: string; availableKg: string }>
  >`
    SELECT ci."itemName", w."name" AS "warehouseName", w."code" AS "warehouseCode",
           b."batchNumber", ib."onHandKg"::text AS "availableKg"
      FROM inventory_balances ib
      JOIN batches b ON b."id" = ib."batchId"
      JOIN coffee_items ci ON ci."id" = b."itemId"
      JOIN warehouses w ON w."id" = ib."warehouseId"
     WHERE ib."companyId" = ${companyId} AND ib."onHandKg" > 0 AND ib."onHandKg" <= ${thresholdKg}
     ORDER BY ib."onHandKg" ASC
     LIMIT ${limit}`;
}

export async function getDashboard(params: { companyId: string; from?: Date; to?: Date }) {
  const [position, profit, receivables, payables, monthly, shipments, warehouseStock, itemStock, alerts, agents, sales] =
    await Promise.all([
      getFinancialPosition({ companyId: params.companyId }),
      getCompanyProfitSummary({ companyId: params.companyId, from: params.from, to: params.to }),
      getReceivables({ companyId: params.companyId, onlyOutstanding: true, usd: 'report' }),
      getPayables({ companyId: params.companyId, onlyOutstanding: true }),
      getMonthlyProfitability({ companyId: params.companyId, months: 12 }),
      getShipmentCounts(params.companyId),
      getWarehouseStock(params.companyId),
      getTopItemStock(params.companyId),
      prisma.notification.count({ where: { companyId: params.companyId, readAt: null } }),
      // What agents are holding and what they are owed. Before the agent
      // clearing account existed there was nowhere to ask this, because an
      // agent's cheque went straight into the bank.
      getAgentSummaries(params.companyId),
      getSalesSnapshot(params.companyId),
    ]);
  /*
   * The dashboard's own figures come from the same services as the pages
   * they open — never a second formula: Customer Receivables is the Customer
   * Ledger's total, Inventory Value is Stock on Hand's. Every dollar figure on
   * the cards is the company-currency figure ÷ one rate, the average of the
   * purchase orders' rates, which the dashboard names.
   */
  const [fx, customerReceivables, valuation] = await Promise.all([
    getConsolidatedPoRate(params.companyId),
    getCustomerReceivablesSummary(params.companyId),
    getInventoryValuation(params.companyId),
  ]);
  const inventoryValueLocal = toMoney(valuation.reduce((t, l) => t.plus(l.valueLocal), new Decimal(0)));

  const startOfToday = (await getCompanyDay(prisma, params.companyId)).getTime();

  const overdue = receivables.filter((r) => r.dueDate && r.dueDate.getTime() < startOfToday);
  const dueToday = receivables.filter((r) => r.dueDate && r.dueDate.getTime() === startOfToday);
  const dueSoon = receivables.filter(
    (r) =>
      r.dueDate &&
      r.dueDate.getTime() > startOfToday &&
      r.dueDate.getTime() <= startOfToday + 7 * 86_400_000,
  );

  const overdueByCustomer = new Map<string, { customerId: string; customerName: string; amountUsd: Decimal }>();
  for (const row of overdue) {
    const entry = overdueByCustomer.get(row.customerId) ?? {
      customerId: row.customerId,
      customerName: row.customerName,
      amountUsd: new Decimal(0),
    };
    entry.amountUsd = entry.amountUsd.plus(row.outstandingAmountUsd);
    overdueByCustomer.set(row.customerId, entry);
  }

  // The agents' collections and commission as on their own ledgers: an
  // account only counts on its usual side — a collections account in credit
  // is not money "with" the agent, and is on his ledger card instead.
  const agentRows = agents.map((a) => ({ ...a, relationship: agentRelationship(a.summary) }));
  const holding = agentRows.filter((a) => a.relationship.collectionsHeldLocal.greaterThan('0.005'));
  const owed = agentRows.filter((a) => a.relationship.commissionOutstandingLocal.greaterThan('0.005'));
  const agentHoldingLocal = holding.reduce((sum, a) => sum.plus(a.relationship.collectionsHeldLocal), new Decimal(0));
  const agentHoldingUsd = holding.reduce((sum, a) => sum.plus(a.holdingUsd), new Decimal(0));
  const agentCommissionLocal = owed.reduce((sum, a) => sum.plus(a.relationship.commissionOutstandingLocal), new Decimal(0));
  const agentCommissionUsd = owed.reduce((sum, a) => sum.plus(a.commissionUsd), new Decimal(0));

  return {
    fx,
    customerReceivables: {
      totalLocal: customerReceivables.totalOutstandingLocal,
      overdueLocal: customerReceivables.totalOverdueLocal,
      customersWithBalance: customerReceivables.customersWithBalance,
    },
    inventoryValueLocal,
    agents: {
      /** Agents holding collections, for the tile's note. */
      positions: holding.map((a) => ({ agentId: a.agentId, agentName: a.agentName })),
      /** Money customers have paid that has not reached the company. */
      holdingUsd: toMoney(agentHoldingUsd),
      holdingLocal: toMoney(agentHoldingLocal),
      commissionPayableLocal: toMoney(agentCommissionLocal),
      /** Commission already charged to shipments and not yet paid. */
      commissionPayableUsd: toMoney(agentCommissionUsd),
    },
    position,
    profit,
    monthly,
    shipments,
    warehouseStock,
    itemStock,
    unreadAlerts: alerts,
    receivables: {
      totalUsd: toMoney(receivables.reduce((a, r) => a.plus(r.outstandingAmountUsd), new Decimal(0))),
      overdueUsd: toMoney(overdue.reduce((a, r) => a.plus(r.outstandingAmountUsd), new Decimal(0))),
      dueTodayUsd: toMoney(dueToday.reduce((a, r) => a.plus(r.outstandingAmountUsd), new Decimal(0))),
      dueSoonUsd: toMoney(dueSoon.reduce((a, r) => a.plus(r.outstandingAmountUsd), new Decimal(0))),
      overdueCount: overdue.length,
      /** Every customer with something overdue; `topOverdue` lists only the five largest. */
      overdueCustomerCount: overdueByCustomer.size,
      ageing: summariseAgeing(receivables),
      topOverdue: [...overdueByCustomer.values()]
        .sort((a, b) => (b.amountUsd.greaterThan(a.amountUsd) ? 1 : -1))
        .slice(0, 5),
    },
    payables: {
      totalUsd: toMoney(payables.reduce((a, p) => a.plus(p.outstandingAmountUsd), new Decimal(0))),
      ageing: summariseAgeing(payables),
      count: payables.length,
    },
    sales,
  };
}

async function getShipmentCounts(companyId: string) {
  // Shipments are purchase orders, containers are containers (shipment-counts.ts).
  const counts = await getShipmentCountsByOrder(companyId);

  // What is on the water, one line per order: its earliest ETA and its containers.
  const inTransit = await prisma.shipment.findMany({
    where: {
      companyId,
      purchaseContract: { status: 'POSTED' },
      status: { in: SHIPMENT_STATUSES_IN_TRANSIT as never },
      etaDate: { not: null, gte: new Date(Date.now() - 86_400_000) },
    },
    select: {
      id: true,
      purchaseContractId: true,
      etaDate: true,
      status: true,
      quantityKg: true,
      containers: true,
      purchaseContract: { select: { contractReference: true } },
      item: { select: { itemName: true } },
      vendor: { select: { vendorName: true } },
    },
    orderBy: [{ etaDate: 'asc' }, { createdAt: 'asc' }],
  });
  const upcomingByOrder = new Map<string, (typeof inTransit)[number] & { containerTotal: number; kgTotal: ReturnType<typeof toQuantity> }>();
  for (const s of inTransit) {
    const o = upcomingByOrder.get(s.purchaseContractId);
    if (o) {
      o.containerTotal += s.containers;
      o.kgTotal = toQuantity(o.kgTotal.plus(s.quantityKg));
    } else upcomingByOrder.set(s.purchaseContractId, { ...s, containerTotal: s.containers, kgTotal: toQuantity(s.quantityKg) });
  }

  return {
    containersByStatus: counts.containersByStatus,
    shipmentCount: counts.shipments,
    activeCount: counts.activeShipments,
    activeContainers: counts.activeContainers,
    totalContainers: counts.containers,
    upcoming: [...upcomingByOrder.values()].slice(0, 8).map((s) => ({
      id: s.id,
      reference: s.purchaseContract.contractReference,
      etaDate: s.etaDate,
      status: s.status,
      quantityKg: s.kgTotal,
      containers: s.containerTotal,
      itemName: s.item.itemName,
      vendorName: s.vendor.vendorName,
    })),
  };
}

/** Stock per warehouse — the "where is it?" answer. */
export async function getWarehouseStock(companyId: string) {
  const rows = await prisma.$queryRaw<
    Array<{ warehouseId: string; code: string; name: string; onHandKg: string; availableKg: string; bags: string; valueUsd: string }>
  >`
    SELECT w."id" AS "warehouseId", w."code", w."name",
           COALESCE(SUM(ib."onHandKg"), 0)::text    AS "onHandKg",
           COALESCE(SUM(ib."availableKg"), 0)::text AS "availableKg",
           -- Bags follow the KG at each batch's bag weight, never a separate
           -- count that can fall below zero while coffee is still there.
           COALESCE(SUM(ib."onHandKg" / NULLIF(b."bagWeightKg", 0)), 0)::text AS bags,
           COALESCE(SUM(ib."onHandKg" * b."landedUnitCostUsd"), 0)::text AS "valueUsd"
    FROM warehouses w
    LEFT JOIN inventory_balances ib ON ib."warehouseId" = w."id"
    LEFT JOIN batches b ON b."id" = ib."batchId"
    WHERE w."companyId" = ${companyId} AND w."status" = 'ACTIVE'
    GROUP BY w."id", w."code", w."name"
    ORDER BY w."name"
  `;

  return rows.map((r) => ({
    warehouseId: r.warehouseId,
    code: r.code,
    name: r.name,
    onHandKg: toQuantity(r.onHandKg),
    availableKg: toQuantity(r.availableKg),
    bags: Number(dec(r.bags).toDecimalPlaces(2)),
    valueUsd: toMoney(r.valueUsd),
  }));
}

/** Posted sales split the way the brief asks to see them: today, month, cash, credit. */
async function getSalesSnapshot(companyId: string) {
  // The company's day and month, closed at both ends: an invoice dated
  // tomorrow is not today's sale, nor one dated next month this month's.
  const startOfToday = await getCompanyDay(prisma, companyId);
  const startOfTomorrow = new Date(startOfToday.getTime() + 86_400_000);
  const startOfMonth = new Date(Date.UTC(startOfToday.getUTCFullYear(), startOfToday.getUTCMonth(), 1));
  const startOfNextMonth = new Date(Date.UTC(startOfToday.getUTCFullYear(), startOfToday.getUTCMonth() + 1, 1));

  // In the company's own currency too: Morocco's invoices are dirham
  // invoices, and calling them dollars on the card was simply wrong.
  const rows = await prisma.$queryRaw<
    Array<{ paymentType: string; todayUsd: string; monthUsd: string; todayLocal: string; monthLocal: string; todayCount: number; monthCount: number }>
  >`
    SELECT si."paymentType"::text AS "paymentType",
           COALESCE(SUM(si."totalAmountUsd") FILTER (WHERE si."invoiceDate" >= ${startOfToday} AND si."invoiceDate" < ${startOfTomorrow}), 0)::text AS "todayUsd",
           COALESCE(SUM(si."totalAmountUsd"), 0)::text AS "monthUsd",
           COALESCE(SUM(CASE WHEN si."currency" = c."localCurrency" THEN si."totalAmount" ELSE si."totalAmountUsd" * si."rateLocalPerUsd" END)
                    FILTER (WHERE si."invoiceDate" >= ${startOfToday} AND si."invoiceDate" < ${startOfTomorrow}), 0)::text AS "todayLocal",
           COALESCE(SUM(CASE WHEN si."currency" = c."localCurrency" THEN si."totalAmount" ELSE si."totalAmountUsd" * si."rateLocalPerUsd" END), 0)::text AS "monthLocal",
           COUNT(*) FILTER (WHERE si."invoiceDate" >= ${startOfToday} AND si."invoiceDate" < ${startOfTomorrow})::int AS "todayCount",
           COUNT(*)::int AS "monthCount"
      FROM sales_invoices si
      JOIN companies c ON c."id" = si."companyId"
     WHERE si."companyId" = ${companyId}
       AND si."status" = 'POSTED'
       AND si."invoiceDate" >= ${startOfMonth}
       AND si."invoiceDate" < ${startOfNextMonth}
     GROUP BY si."paymentType"
  `;

  const cash = rows.find((row) => row.paymentType === 'CASH');
  const credit = rows.find((row) => row.paymentType === 'CREDIT');
  const todayUsd = toMoney(dec(cash?.todayUsd ?? 0).plus(credit?.todayUsd ?? 0));
  const monthUsd = toMoney(dec(cash?.monthUsd ?? 0).plus(credit?.monthUsd ?? 0));

  return {
    todayUsd,
    monthUsd,
    cashUsd: toMoney(cash?.monthUsd ?? 0),
    creditUsd: toMoney(credit?.monthUsd ?? 0),
    todayLocal: toMoney(dec(cash?.todayLocal ?? 0).plus(credit?.todayLocal ?? 0)),
    monthLocal: toMoney(dec(cash?.monthLocal ?? 0).plus(credit?.monthLocal ?? 0)),
    cashLocal: toMoney(cash?.monthLocal ?? 0),
    creditLocal: toMoney(credit?.monthLocal ?? 0),
    todayCount: (cash?.todayCount ?? 0) + (credit?.todayCount ?? 0),
    monthCount: (cash?.monthCount ?? 0) + (credit?.monthCount ?? 0),
  };
}

async function getTopItemStock(companyId: string) {
  const rows = await prisma.$queryRaw<
    Array<{ itemId: string; itemName: string; originCountry: string; availableKg: string; valueUsd: string }>
  >`
    SELECT ci."id" AS "itemId", ci."itemName", ci."originCountry",
           COALESCE(SUM(b."availableQuantityKg"), 0)::text AS "availableKg",
           COALESCE(SUM(b."availableQuantityKg" * b."landedUnitCostUsd"), 0)::text AS "valueUsd"
    FROM coffee_items ci
    LEFT JOIN batches b ON b."itemId" = ci."id" AND b."status" = 'ACTIVE'
    WHERE ci."companyId" = ${companyId}
    GROUP BY ci."id", ci."itemName", ci."originCountry"
    HAVING COALESCE(SUM(b."availableQuantityKg"), 0) > 0
    ORDER BY SUM(b."availableQuantityKg") DESC
    LIMIT 8
  `;

  return rows.map((r) => ({
    itemId: r.itemId,
    itemName: r.itemName,
    originCountry: r.originCountry,
    availableKg: toQuantity(r.availableKg),
    valueUsd: toMoney(r.valueUsd),
  }));
}

export { dec };

/**
 * The last documents a specific person entered.
 *
 * Scoped to the user, not the company: a data-entry operator wants to check
 * their own work, and showing them everybody's is both noisier and, for two
 * people sharing a screen, a small privacy problem.
 */
export async function getMyRecentEntries(companyId: string, userId: string, limit = 12) {
  const [purchases, sales, receipts, expenses] = await Promise.all([
    prisma.purchaseContract.findMany({
      where: { companyId, createdById: userId, status: { in: [...VISIBLE_DOCUMENT_STATUSES] } },
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: { id: true, contractNumber: true, contractReference: true, status: true, createdAt: true, vendor: { select: { vendorName: true } } },
    }),
    prisma.salesInvoice.findMany({
      where: { companyId, createdById: userId, status: { in: [...VISIBLE_DOCUMENT_STATUSES] } },
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: { id: true, invoiceNumber: true, status: true, createdAt: true, customer: { select: { customerName: true } } },
    }),
    prisma.receipt.findMany({
      where: { companyId, createdById: userId, status: { in: [...VISIBLE_DOCUMENT_STATUSES] } },
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: { id: true, receiptNumber: true, status: true, createdAt: true, customer: { select: { customerName: true } } },
    }),
    prisma.expense.findMany({
      where: { companyId, createdById: userId, status: { in: [...VISIBLE_DOCUMENT_STATUSES] } },
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: { id: true, expenseNumber: true, status: true, createdAt: true, description: true },
    }),
  ]);

  const entries = [
    ...purchases.map((row) => ({
      id: `po-${row.id}`,
      href: `/purchases/${row.id}`,
      reference: row.contractReference,
      description: row.vendor.vendorName,
      at: row.createdAt,
      status: row.status as string,
    })),
    ...sales.map((row) => ({
      id: `si-${row.id}`,
      href: `/sales/${row.id}`,
      reference: 'Sales invoice',
      description: row.customer.customerName,
      at: row.createdAt,
      status: row.status as string,
    })),
    ...receipts.map((row) => ({
      id: `rv-${row.id}`,
      href: `/finance/receipts/${row.id}`,
      reference: 'Receipt',
      description: `Received from ${row.customer.customerName}`,
      at: row.createdAt,
      status: row.status as string,
    })),
    ...expenses.map((row) => ({
      id: `ev-${row.id}`,
      href: `/finance/expenses/${row.id}`,
      reference: 'Expense',
      description: row.description ?? 'Expense',
      at: row.createdAt,
      status: row.status as string,
    })),
  ];

  return entries.sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, limit);
}
