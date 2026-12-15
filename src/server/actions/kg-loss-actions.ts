'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requirePermission } from '@/lib/auth/guards';
import { assertWarehousesInScope } from '@/lib/auth/scope';
import { prisma } from '@/lib/db';
import { PERMISSIONS } from '@/lib/constants';
import { calendarDay } from '@/lib/validation/common';
import { ValidationError } from '@/lib/errors';
import { KG_LOSS_REASONS, recordKgLosses, reverseKgLoss, updateKgLoss } from '@/lib/services/kg-loss';
import { onceForKey } from '@/lib/services/idempotency';
import { scheduleInventorySplit } from '@/server/inventory-split-hook';
import { fail, ok, type ActionResult } from '@/server/actions/action-utils';

/*
 * KG loss on a shipment (kg-loss.ts). Recording, correcting and deleting all
 * move stock and post to the books, so each needs the stock-adjustment right,
 * checked here on the server, and works only on the active company's records.
 */

const kg = z
  .string()
  .trim()
  .regex(/^\d+(\.\d{1,3})?$/, 'Enter the KG lost, up to three decimals.')
  .refine((v) => Number(v) > 0, 'The KG lost must be more than zero.');
const day = z
  .string()
  .trim()
  .transform((v, ctx) => {
    const parsed = calendarDay(v);
    if (!parsed) ctx.addIssue({ code: 'custom', message: 'Enter a valid date.' });
    return parsed as Date;
  });
const reason = z.enum(KG_LOSS_REASONS);
const remarks = z.string().trim().max(500).optional().nullable();

const recordSchema = z.object({
  clientKey: z.string().max(64).optional().nullable(),
  shipmentId: z.string().min(1),
  lossDate: day,
  reason,
  remarks,
  lines: z
    .array(z.object({ batchId: z.string().min(1), warehouseId: z.string().min(1), quantityKg: kg, reason: reason.optional(), remarks }))
    .min(1, 'Add at least one batch with the KG lost.'),
});

const updateSchema = z.object({ id: z.string().min(1), quantityKg: kg, lossDate: day, reason, remarks });

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? 'Check the KG loss details.');
  return parsed.data;
}

function refresh() {
  // Every report reads the loss, so all of them; a layout path covers everything under it.
  for (const path of ['/shipments', '/inventory', '/dashboard', '/reports', '/profitability', '/journal']) {
    revalidatePath(path, path === '/shipments' || path === '/reports' ? 'layout' : 'page');
  }
}

export async function recordKgLossAction(input: z.input<typeof recordSchema>): Promise<ActionResult<{ message: string }>> {
  try {
    const user = await requirePermission(PERMISSIONS.INVENTORY_ADJUST);
    const data = parse(recordSchema, input);
    assertWarehousesInScope(user, data.lines.map((l) => l.warehouseId));
    // Once per opened form: a double click or a retry never takes the KG out twice.
    const { created: result } = await onceForKey({ companyId: user.activeCompany.id, userId: user.id, scope: 'KG_LOSS', key: data.clientKey }, async () => {
      const rows = await recordKgLosses({
        companyId: user.activeCompany.id,
        userId: user.id,
        shipmentId: data.shipmentId,
        lossDate: data.lossDate,
        reason: data.reason,
        remarks: data.remarks,
        lines: data.lines,
      });
      return { id: rows[0].id, rows };
    });
    if (!result) {
      refresh();
      return ok({ message: 'Already recorded — this KG loss is in the records once.' });
    }
    const created = result.rows;
    scheduleInventorySplit(user, 'kg-loss');
    refresh();
    const totalKg = created.reduce((t, r) => t + Number(r.quantityKg), 0);
    return ok({ message: `KG loss recorded: ${totalKg.toFixed(2)} KG on ${created.length} batch${created.length === 1 ? '' : 'es'} (${created.map((r) => r.lossNumber).join(', ')}).` });
  } catch (error) {
    return fail(error);
  }
}

export async function updateKgLossAction(input: z.input<typeof updateSchema>): Promise<ActionResult<{ message: string }>> {
  try {
    const user = await requirePermission(PERMISSIONS.INVENTORY_ADJUST);
    const data = parse(updateSchema, input);
    const loss = await prisma.kgLoss.findFirst({ where: { id: data.id, companyId: user.activeCompany.id }, select: { warehouseId: true } });
    if (loss) assertWarehousesInScope(user, [loss.warehouseId]);
    const saved = await updateKgLoss({ ...data, companyId: user.activeCompany.id, userId: user.id });
    scheduleInventorySplit(user, 'kg-loss-edit');
    refresh();
    return ok({ message: `${saved.lossNumber} corrected to ${Number(saved.quantityKg).toFixed(2)} KG.` });
  } catch (error) {
    return fail(error);
  }
}

export async function deleteKgLossAction(id: string, why: string): Promise<ActionResult<{ message: string }>> {
  try {
    const user = await requirePermission(PERMISSIONS.INVENTORY_ADJUST);
    const loss = await prisma.kgLoss.findFirst({ where: { id, companyId: user.activeCompany.id }, select: { warehouseId: true } });
    if (loss) assertWarehousesInScope(user, [loss.warehouseId]);
    const saved = await reverseKgLoss({ id, companyId: user.activeCompany.id, userId: user.id, reason: why });
    scheduleInventorySplit(user, 'kg-loss-delete');
    refresh();
    return ok({ message: `${saved.lossNumber} deleted: ${Number(saved.quantityKg).toFixed(2)} KG back in stock and the entry reversed.` });
  } catch (error) {
    return fail(error);
  }
}
