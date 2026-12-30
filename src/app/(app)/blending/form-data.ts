import type { SessionUser } from '@/lib/auth/session';
import { can } from '@/lib/auth/guards';
import { warehouseScope, warehouseScopeWhere } from '@/lib/auth/scope';
import { PERMISSIONS } from '@/lib/constants';
import { prisma } from '@/lib/db';
import { companyToday, formatMoney, formatQuantityKg, toDateInputValue } from '@/lib/format';
import { getBlend, getBlendableStock } from '@/lib/services/blending';
import type { BlendInitial, BlendStock } from '@/app/(app)/blending/blend-form';

type Blend = NonNullable<Awaited<ReturnType<typeof getBlend>>>;

/**
 * What the blend form chooses from. While a blend is being corrected its own
 * coffee goes back on the shelf first, so it counts as available here.
 */
export async function loadBlendForm(user: SessionUser, editing?: Blend) {
  const companyId = user.activeCompany.id;
  const currency = user.activeCompany.localCurrency;
  const showCost = can(user, PERMISSIONS.PURCHASE_COST_VIEW);
  const allowed = warehouseScope(user);
  const [stock, warehouses, cashAccounts, vendors] = await Promise.all([
    getBlendableStock(companyId).then((rows) => (allowed ? rows.filter((r) => allowed.includes(r.warehouseId)) : rows)),
    prisma.warehouse.findMany({ where: { companyId, status: 'ACTIVE', ...warehouseScopeWhere(user) }, orderBy: { name: 'asc' }, select: { id: true, name: true } }),
    prisma.cashBankAccount.findMany({ where: { companyId, status: 'ACTIVE', currency }, orderBy: [{ accountType: 'asc' }, { name: 'asc' }], select: { id: true, name: true } }),
    prisma.vendor.findMany({ where: { companyId, status: 'ACTIVE' }, orderBy: { vendorName: 'asc' }, select: { id: true, vendorName: true } }),
  ]);
  for (const c of editing?.coffees ?? []) {
    const own = stock.find((s) => s.batchId === c.batchId && s.warehouseId === c.warehouseId);
    if (own) own.availableKg = own.availableKg.plus(c.quantityKg);
    else {
      stock.push({
        batchId: c.batchId, warehouseId: c.warehouseId, batchNumber: c.batchNumber, itemName: c.itemName, originCountry: '', roastedOn: null,
        warehouseName: c.warehouseName, availableKg: c.quantityKg, perKgLocal: c.costPerKgLocal,
      });
    }
  }
  return {
    currency,
    showCost,
    today: toDateInputValue(companyToday(user.activeCompany.timezone)),
    warehouses,
    cashAccounts,
    vendors: vendors.map((v) => ({ value: v.id, label: v.vendorName })),
    stock: stock.map((s): BlendStock => ({
      value: `${s.batchId}:${s.warehouseId}`,
      batchId: s.batchId,
      warehouseId: s.warehouseId,
      itemName: s.itemName,
      label: s.itemName,
      hint: [`${formatQuantityKg(s.availableKg)} left`, showCost ? `${formatMoney(s.perKgLocal, currency)} per KG` : null, s.warehouseName, s.batchNumber].filter(Boolean).join(' · '),
      availableKg: s.availableKg.toString(),
      perKg: showCost ? s.perKgLocal.toString() : null,
      roastedOn: s.roastedOn ? toDateInputValue(s.roastedOn) : null,
    })),
  };
}

/** A saved blend as the form reads it: to correct it, or to make the same recipe again. */
export function blendInitial(b: Blend, stock: BlendStock[], again?: { today: string }): BlendInitial {
  return {
    name: b.name,
    grind: b.grind,
    date: again ? again.today : toDateInputValue(b.blendDate),
    warehouseId: b.warehouseId,
    totalKg: b.inputKg.toString(),
    lossKg: b.lossKg.isZero() ? '' : b.lossKg.toString(),
    notes: again ? '' : (b.notes ?? ''),
    coffees: b.coffees.map((c) => {
      const exact = `${c.batchId}:${c.warehouseId}`;
      // Made again after that roast ran out: the same coffee from a later roast.
      const choice = stock.some((s) => s.value === exact) ? exact : (stock.find((s) => s.itemName === c.itemName)?.value ?? null);
      return { choice, share: c.sharePct.toString() };
    }),
    charges: b.charges.map((c, i) => {
      const rated = i === 0 && b.ratePerKg !== null;
      return {
        // The expense's own words, without the blend's name it was filed with.
        description: (c.description ?? 'Blending expense').split(' — ')[0],
        perKg: rated,
        value: rated ? b.ratePerKg!.toString() : c.amount.toString(),
        paidFrom: c.cashBankAccountId ?? '',
        vendorId: c.vendorId,
        reference: again ? '' : (c.reference ?? ''),
      };
    }),
  };
}
