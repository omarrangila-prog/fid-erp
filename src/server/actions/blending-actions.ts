'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { can, requirePermission } from '@/lib/auth/guards';
import { assertWarehousesInScope } from '@/lib/auth/scope';
import { prisma } from '@/lib/db';
import { PERMISSIONS } from '@/lib/constants';
import { MAX_BLEND_COFFEES } from '@/lib/calc/blend';
import { calendarDay } from '@/lib/validation/common';
import { ForbiddenError, ValidationError } from '@/lib/errors';
import { createBlend, deleteBlend, editBlend } from '@/lib/services/blending';
import { scheduleInventorySplit } from '@/server/inventory-split-hook';
import { onceForKey } from '@/lib/services/idempotency';
import { fail, ok, type ActionResult } from '@/server/actions/action-utils';

/*
 * Blend calculation (blending.ts). A blend moves stock and posts to the books,
 * so it needs the stock-adjustment right — and its expense the right to post
 * expenses — checked here on the server, on the active company's records only.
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
const optionalId = z.string().trim().optional().nullable().transform((v) => v || null);

const blendSchema = z.object({
  name: z.string().trim().min(1, 'Give the blend a name.').max(80, 'Keep the name under 80 letters.'),
  grind: z.enum(['POWDER', 'BEANS']),
  blendDate: z
    .string()
    .trim()
    .transform((v, ctx) => {
      const parsed = calendarDay(v);
      if (!parsed) ctx.addIssue({ code: 'custom', message: 'Enter a valid date.' });
      return parsed as Date;
    }),
  warehouseId: z.string().min(1, 'Choose where the blend is kept.'),
  totalKg: kg('blend quantity'),
  lossKg: kg('loss', true).optional().nullable(),
  coffees: z
    .array(
      z.object({
        batchId: z.string().min(1, 'Choose the roasted coffee.'),
        warehouseId: z.string().min(1, 'Choose the roasted coffee.'),
        sharePct: z.string().trim().regex(/^\d+(\.\d{1,2})?$/, 'Enter each share as a percentage, up to two decimals.'),
      }),
    )
    .min(1, 'Choose the roasted coffee the blend is made of.')
    .max(MAX_BLEND_COFFEES),
  charges: z
    .array(
      z.object({
        description: z.string().trim().min(1, 'Say what each expense is.').max(200),
        ratePerKg: amount.optional().nullable(),
        amount: amount.optional().nullable(),
        cashBankAccountId: optionalId,
        vendorId: optionalId,
        reference: z.string().trim().max(100).optional().nullable(),
      }),
    )
    .max(10),
  notes: z.string().trim().max(500).optional().nullable(),
  /** Issued once per opened form, so a retry of the same Save is the same blend. */
  clientKey: z.string().max(64).optional().nullable(),
});
const editSchema = blendSchema.extend({ id: z.string().min(1) });

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? 'Check the blend.');
  return parsed.data;
}

function refresh() {
  for (const path of ['/blending', '/roasting', '/inventory', '/items', '/dashboard', '/reports', '/shipments', '/journal', '/sales/new', '/ledgers/vendors', '/finance/expenses', '/payables']) {
    revalidatePath(path, ['/blending', '/roasting', '/reports', '/shipments'].includes(path) ? 'layout' : 'page');
  }
}

type User = Awaited<ReturnType<typeof requirePermission>>;

/** A blend already made: its warehouses are this person's too. */
async function assertBlendInScope(user: User, id: string) {
  const row = await prisma.blendBatch.findFirst({ where: { id, companyId: user.activeCompany.id }, select: { warehouseId: true, components: { select: { warehouseId: true } } } });
  if (row) assertWarehousesInScope(user, [row.warehouseId, ...row.components.map((c) => c.warehouseId)]);
}

function assertMayPostExpense(user: User, charges: unknown[]) {
  if (charges.length > 0 && !(can(user, PERMISSIONS.EXPENSES_CREATE) && can(user, PERMISSIONS.EXPENSES_POST))) {
    throw new ForbiddenError('Entering the blending expense posts an expense, which you do not have permission to do.');
  }
}

const made = (name: string, outputKg: unknown, perKg: { toFixed: (n: number) => string }, currency: string) => `${name}: ${Number(outputKg).toFixed(2)} KG in stock at ${currency} ${perKg.toFixed(2)} per KG.`;

export async function createBlendAction(input: z.input<typeof blendSchema>): Promise<ActionResult<{ id: string; message: string }>> {
  try {
    const user = await requirePermission(PERMISSIONS.INVENTORY_ADJUST);
    const data = parse(blendSchema, input);
    assertMayPostExpense(user, data.charges);
    assertWarehousesInScope(user, [data.warehouseId, ...data.coffees.map((c) => c.warehouseId)]);
    const once = await onceForKey({ companyId: user.activeCompany.id, userId: user.id, scope: 'BLEND_CREATE', key: data.clientKey }, () =>
      createBlend({ ...data, companyId: user.activeCompany.id, userId: user.id }),
    );
    if (!once.replayed) scheduleInventorySplit(user, 'blend-made');
    refresh();
    const row = once.created;
    return ok({ id: once.id, message: row ? made(row.name, row.outputKg, row.costPerKgLocal, user.activeCompany.localCurrency) : 'This blend is already saved.' });
  } catch (error) {
    return fail(error);
  }
}

/** Correct a blend: everything in it, while none of it has been sold or moved. */
export async function editBlendAction(input: z.input<typeof editSchema>): Promise<ActionResult<{ id: string; message: string }>> {
  try {
    const user = await requirePermission(PERMISSIONS.INVENTORY_ADJUST);
    const data = parse(editSchema, input);
    assertMayPostExpense(user, data.charges);
    await assertBlendInScope(user, data.id);
    assertWarehousesInScope(user, [data.warehouseId, ...data.coffees.map((c) => c.warehouseId)]);
    const row = await editBlend({ ...data, companyId: user.activeCompany.id, userId: user.id });
    scheduleInventorySplit(user, 'blend-edited');
    refresh();
    return ok({ id: row.id, message: made(row.name, row.outputKg, row.costPerKgLocal, user.activeCompany.localCurrency) });
  } catch (error) {
    return fail(error);
  }
}

export async function deleteBlendAction(id: string, reason: string): Promise<ActionResult<{ message: string }>> {
  try {
    const user = await requirePermission(PERMISSIONS.INVENTORY_ADJUST);
    const charges = await prisma.expense.count({ where: { blendBatchId: id, companyId: user.activeCompany.id, status: 'POSTED' } });
    if (charges > 0 && !can(user, PERMISSIONS.EXPENSES_DELETE)) {
      throw new ForbiddenError('Deleting this blend takes back its expense, which you do not have permission to do.');
    }
    await assertBlendInScope(user, id);
    const row = await deleteBlend({ id, companyId: user.activeCompany.id, userId: user.id, reason });
    scheduleInventorySplit(user, 'blend-deleted');
    refresh();
    return ok({ message: `${row.name} deleted: ${Number(row.inputKg).toFixed(2)} KG of roasted coffee is back in stock.` });
  } catch (error) {
    return fail(error);
  }
}
