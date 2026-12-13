'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { can, requirePermission } from '@/lib/auth/guards';
import { assertWarehousesInScope } from '@/lib/auth/scope';
import { prisma } from '@/lib/db';
import { PERMISSIONS } from '@/lib/constants';
import { calendarDay } from '@/lib/validation/common';
import { ForbiddenError, ValidationError } from '@/lib/errors';
import { cancelRoasting, completeRoasting, sendToRoaster, undoRoastingCompletion } from '@/lib/services/roasting';
import { scheduleInventorySplit } from '@/server/inventory-split-hook';
import { fail, ok, type ActionResult } from '@/server/actions/action-utils';

/*
 * Coffee roasting (roasting.ts). Every step moves stock and posts to the
 * books, so each needs the stock-adjustment right — and a charge paid or owed
 * needs the right to post expenses — checked here on the server, on the
 * active company's records only.
 */

const kg = (label: string, allowZero = false) =>
  z
    .string()
    .trim()
    .regex(/^\d+(\.\d{1,3})?$/, `Enter the ${label} in KG, up to three decimals.`)
    .refine((v) => allowZero || Number(v) > 0, `The ${label} must be more than zero.`);
const amount = z
  .string()
  .trim()
  .regex(/^\d+(\.\d{1,4})?$/, 'Enter the amount as a number.')
  .refine((v) => Number(v) > 0, 'The amount must be more than zero.');
const rate = z
  .string()
  .trim()
  .regex(/^\d+(\.\d{1,8})?$/, 'Enter the exchange rate as a number.')
  .refine((v) => Number(v) > 0, 'The exchange rate must be more than zero.');
const day = z
  .string()
  .trim()
  .transform((v, ctx) => {
    const parsed = calendarDay(v);
    if (!parsed) ctx.addIssue({ code: 'custom', message: 'Enter a valid date.' });
    return parsed as Date;
  });
const optionalId = z.string().trim().optional().nullable().transform((v) => v || null);

const sendSchema = z.object({
  greenBatchId: z.string().min(1, 'Choose the green coffee batch.'),
  warehouseId: z.string().min(1, 'Choose the warehouse.'),
  inputKg: kg('batch quantity'),
  sentDate: day,
  vendorId: optionalId,
  notes: z.string().trim().max(500).optional().nullable(),
});

const chargeSchema = z.object({
  description: z.string().trim().min(1, 'Say what each charge is.').max(200),
  amount,
  currency: z.string().trim().length(3),
  rateToUsd: rate,
  rateLocalPerUsd: rate.optional().nullable(),
  cashBankAccountId: optionalId,
  vendorId: optionalId,
  reference: z.string().trim().max(100).optional().nullable(),
});

const completeSchema = z.object({
  id: z.string().min(1),
  completedDate: day,
  lossKg: kg('weight loss', true),
  abnormalLossKg: kg('abnormal loss', true).optional().nullable(),
  warehouseId: optionalId,
  charges: z.array(chargeSchema).max(20),
  notes: z.string().trim().max(500).optional().nullable(),
});

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? 'Check the roasting details.');
  return parsed.data;
}

function refresh(id?: string) {
  for (const path of ['/roasting', '/inventory', '/items', '/dashboard', '/reports/profit-loss', '/reports/inventory-valuation', '/shipments', '/journal', '/finance/expenses', '/payables']) {
    revalidatePath(path, path === '/shipments' || path === '/roasting' ? 'layout' : 'page');
  }
  if (id) revalidatePath(`/roasting/${id}`);
}

export async function sendToRoasterAction(input: z.input<typeof sendSchema>): Promise<ActionResult<{ id: string; message: string }>> {
  try {
    const user = await requirePermission(PERMISSIONS.INVENTORY_ADJUST);
    const data = parse(sendSchema, input);
    assertWarehousesInScope(user, [data.warehouseId]);
    const row = await sendToRoaster({ ...data, companyId: user.activeCompany.id, userId: user.id });
    scheduleInventorySplit(user, 'roasting-sent');
    refresh(row.id);
    return ok({ id: row.id, message: `${row.roastingNumber}: ${Number(row.inputKg).toFixed(2)} KG sent to the roaster.` });
  } catch (error) {
    return fail(error);
  }
}

export async function completeRoastingAction(input: z.input<typeof completeSchema>): Promise<ActionResult<{ id: string; message: string }>> {
  try {
    const user = await requirePermission(PERMISSIONS.INVENTORY_ADJUST);
    const data = parse(completeSchema, input);
    if (data.charges.length > 0 && !(can(user, PERMISSIONS.EXPENSES_CREATE) && can(user, PERMISSIONS.EXPENSES_POST))) {
      throw new ForbiddenError('Entering the roasting bill posts an expense, which you do not have permission to do.');
    }
    const row = await prisma.roastingBatch.findFirst({ where: { id: data.id, companyId: user.activeCompany.id }, select: { warehouseId: true } });
    if (row) assertWarehousesInScope(user, [row.warehouseId, data.warehouseId]);
    const saved = await completeRoasting({ ...data, companyId: user.activeCompany.id, userId: user.id });
    scheduleInventorySplit(user, 'roasting-completed');
    refresh(saved.id);
    return ok({
      id: saved.id,
      message: `${saved.roastingNumber} completed: ${Number(saved.outputKg).toFixed(2)} KG roasted coffee in stock at ${Number(saved.roastedCostPerKgLocal).toFixed(2)} per KG.`,
    });
  } catch (error) {
    return fail(error);
  }
}

export async function cancelRoastingAction(id: string, reason: string): Promise<ActionResult<{ message: string }>> {
  try {
    const user = await requirePermission(PERMISSIONS.INVENTORY_ADJUST);
    const row = await prisma.roastingBatch.findFirst({ where: { id, companyId: user.activeCompany.id }, select: { warehouseId: true } });
    if (row) assertWarehousesInScope(user, [row.warehouseId]);
    const saved = await cancelRoasting({ id, companyId: user.activeCompany.id, userId: user.id, reason });
    scheduleInventorySplit(user, 'roasting-cancelled');
    refresh(id);
    return ok({ message: `${saved.roastingNumber} cancelled: ${Number(saved.inputKg).toFixed(2)} KG green coffee back in stock.` });
  } catch (error) {
    return fail(error);
  }
}

export async function undoRoastingCompletionAction(id: string, reason: string): Promise<ActionResult<{ message: string }>> {
  try {
    const user = await requirePermission(PERMISSIONS.INVENTORY_ADJUST);
    if (!can(user, PERMISSIONS.EXPENSES_DELETE)) {
      throw new ForbiddenError('Undoing a completion reverses its roasting bill, which you do not have permission to do.');
    }
    const row = await prisma.roastingBatch.findFirst({ where: { id, companyId: user.activeCompany.id }, select: { warehouseId: true } });
    if (row) assertWarehousesInScope(user, [row.warehouseId]);
    const saved = await undoRoastingCompletion({ id, companyId: user.activeCompany.id, userId: user.id, reason });
    scheduleInventorySplit(user, 'roasting-undone');
    refresh(id);
    return ok({ message: `${saved.roastingNumber}: completion undone. The batch is back at the roaster, to be completed again.` });
  } catch (error) {
    return fail(error);
  }
}
