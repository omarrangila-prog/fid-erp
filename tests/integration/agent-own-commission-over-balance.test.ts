import { beforeAll, describe, expect, it } from 'vitest';
import { prisma, resetDatabase, getContext, createMasters, utcDate } from '../helpers';
import { createPurchaseContract, postPurchaseContract } from '@/lib/services/purchase';
import { createGoodsReceipt, postGoodsReceipt } from '@/lib/services/goods-receipt';
import { createSalesInvoice, postSalesInvoice } from '@/lib/services/sales';
import { createReceipt, postReceipt } from '@/lib/services/receipt';
import { createExpense, postExpense } from '@/lib/services/expense';
import { getAgentLedger } from '@/lib/services/agent-account';

/**
 * The client's 4 Dec entry: Radouan's 3-container commission (MAD 46,420.80),
 * paid by adjusting it against his account while he owed FID only
 * MAD 45,286.10. Posting refused it, and it sat as two unposted drafts.
 *
 * His own commission charged to his own account may now go past what he
 * owes: the rest is simply owed to him. Any other cost taken from his account
 * is still held to what he owes.
 */
let companyId: string;
let userId: string;
let agentId: string;
let shipmentId: string;
let categoryId: string;

const expense = (amount: string, ownAgent: boolean, description: string) =>
  createExpense(
    {
      companyId, expenseDate: utcDate('2026-09-01'), expenseCategoryId: categoryId, kind: 'SHIPMENT', shipmentId,
      currency: 'MAD', amount, rateToUsd: '10', rateLocalPerUsd: '10',
      ...(ownAgent ? { agentId } : {}),
      paymentMethod: 'LEDGER_TRANSFER', ledgerAgentId: agentId, capitaliseToLandedCost: true, description,
    } as never,
    userId,
  );

beforeAll(async () => {
  await resetDatabase();
  const ctx = await getContext();
  companyId = ctx.morocco.id;
  userId = ctx.admin.id;
  const masters = await createMasters(companyId, { currency: 'MAD' });
  agentId = (await prisma.agent.create({ data: { companyId, agentCode: 'AG-OVR', agentName: 'RADOUAN MOHAMMED' } })).id;
  const contract = await createPurchaseContract(
    {
      companyId, contractDate: utcDate('2026-08-01'), vendorId: masters.vendor.id, currency: 'USD', rateToUsd: '1', rateLocalPerUsd: '10',
      freightAmount: '0', contractReference: 'ICUL/FID/OVR/1',
      lines: [{ itemId: masters.item.id, quantity: '10000', unit: 'KG', unitPrice: '2.00', bagWeightKg: '60', lotNumber: 'OVR-LOT' }],
    },
    userId,
  );
  await postPurchaseContract({ id: contract.id, companyId, userId });
  const batch = await prisma.batch.findFirstOrThrow({ where: { purchaseContractId: contract.id } });
  shipmentId = batch.shipmentId!;
  const grn = await createGoodsReceipt(
    { companyId, purchaseContractId: contract.id, warehouseId: masters.warehouses[0].id, receiptDate: utcDate('2026-08-10'), receivedById: userId, lines: [{ batchId: batch.id, quantityKg: '10000' }] },
    userId,
  );
  await postGoodsReceipt({ id: grn.id, companyId, userId });
  const invoice = await createSalesInvoice(
    {
      companyId, invoiceDate: utcDate('2026-08-18'), customerId: masters.customer.id, currency: 'MAD', rateToUsd: '10', rateLocalPerUsd: '10',
      lines: [{ batchId: batch.id, warehouseId: masters.warehouses[0].id, quantity: '2000', unit: 'KG' as const, unitPrice: '25.00' }],
    },
    userId,
  );
  await postSalesInvoice({ id: invoice.id, companyId, userId });
  // He collects MAD 45,000 of the customer's money: he owes FID 45,000.
  const receipt = await createReceipt(
    {
      companyId, receiptDate: utcDate('2026-08-20'), customerId: masters.customer.id, currency: 'MAD', amount: '45000',
      rateToUsd: '10', rateLocalPerUsd: '10', paymentMethod: 'AGENT_COLLECTION', agentId,
      allocations: [{ salesInvoiceId: invoice.id, amount: '45000' }],
    },
    userId,
  );
  await postReceipt({ id: receipt.id, companyId, userId });
  categoryId = (await prisma.expenseCategory.findFirstOrThrow({ where: { companyId, kind: 'SHIPMENT', status: 'ACTIVE' }, orderBy: { code: 'asc' } })).id;
}, 300_000);

describe('his own commission, adjusted against his account', () => {
  it('another cost may not take more from his account than he owes', async () => {
    const e = await expense('46420.80', false, 'Port charges paid from his account');
    await expect(postExpense({ id: e.id, companyId, userId })).rejects.toThrow(/owes FID .* across his accounts/);
  }, 300_000);

  it('his commission larger than what he owes posts, and the rest is owed to him', async () => {
    const e = await expense('46420.80', true, '3 container commission');
    await postExpense({ id: e.id, companyId, userId });
    expect((await prisma.expense.findUniqueOrThrow({ where: { id: e.id } })).status).toBe('POSTED');
    const { summary } = await getAgentLedger({ companyId, agentId });
    // 45,000 he owed − 46,420.80 commission = FID owes him 1,420.80.
    expect(Number(summary.netLocal)).toBeCloseTo(-1_420.8, 2);
  }, 300_000);
});
