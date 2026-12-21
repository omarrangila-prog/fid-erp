'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requirePermission } from '@/lib/auth/guards';
import { assertWarehousesInScope } from '@/lib/auth/scope';
import { prisma } from '@/lib/db';
import { PERMISSIONS } from '@/lib/constants';
import { calendarDay } from '@/lib/validation/common';
import { ValidationError } from '@/lib/errors';
import { editSample, recordSample, reverseSample } from '@/lib/services/samples';
import { onceForKey } from '@/lib/services/idempotency';
import { scheduleInventorySplit } from '@/server/inventory-split-hook';
import { fail, ok, type ActionResult } from '@/server/actions/action-utils';

/*
 * Sampling Expense (samples.ts). A sample takes coffee out of stock and posts
 * to the books, so it needs the right to raise sales; deleting one needs the
 * right to delete sales. Both work only on the active company's records.
 */

const recordSchema = z.object({
  clientKey: z.string().max(64).optional().nullable(),
  customerId: z.string().min(1, 'Choose the customer.'),
  warehouseId: z.string().min(1, 'Choose the warehouse.'),
  batchId: z.string().min(1, 'Choose the batch.'),
  sampleDate: z
    .string()
    .trim()
    .transform((v, ctx) => {
      const parsed = calendarDay(v);
      if (!parsed) ctx.addIssue({ code: 'custom', message: 'Enter a valid date.' });
      return parsed as Date;
    }),
  quantityKg: z
    .string()
    .trim()
    .regex(/^\d+(\.\d{1,3})?$/, 'Enter the sample in KG, up to three decimals.')
    .refine((v) => Number(v) > 0, 'The sample must be more than zero KG.'),
  receivedAmount: z
    .string()
    .trim()
    .regex(/^\d+(\.\d{1,2})?$/, 'Enter what the customer paid, or 0 for a free sample.'),
  cashBankAccountId: z.string().optional().nullable(),
  notes: z.string().trim().max(500).optional().nullable(),
});

function refresh() {
  for (const path of ['/sales/samples', '/inventory', '/dashboard', '/reports', '/shipments', '/journal', '/sales/new']) {
    revalidatePath(path, path === '/shipments' || path === '/reports' || path === '/sales/samples' ? 'layout' : 'page');
  }
}

export async function recordSampleAction(input: z.input<typeof recordSchema>): Promise<ActionResult<{ id: string; message: string }>> {
  try {
    const user = await requirePermission(PERMISSIONS.SALES_CREATE);
    const parsed = recordSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? 'Check the sample details.');
    const data = parsed.data;
    assertWarehousesInScope(user, [data.warehouseId]);
    // Once per opened form: a double click or a retry never takes the KG out twice.
    const { id: existingId, created } = await onceForKey({ companyId: user.activeCompany.id, userId: user.id, scope: 'SAMPLE', key: data.clientKey }, async () =>
      recordSample({
        companyId: user.activeCompany.id,
        userId: user.id,
        customerId: data.customerId,
        warehouseId: data.warehouseId,
        batchId: data.batchId,
        sampleDate: data.sampleDate,
        quantityKg: data.quantityKg,
        receivedAmount: data.receivedAmount,
        cashBankAccountId: data.cashBankAccountId || null,
        notes: data.notes,
      }),
    );
    refresh();
    if (!created) return ok({ id: existingId, message: 'Already recorded — this sample is in the records once.' });
    scheduleInventorySplit(user, 'sample');
    return ok({ id: created.id, message: `${created.sampleNumber} posted: ${Number(created.quantityKg).toFixed(2)} KG out of stock, cost charged to Sampling Expense.` });
  } catch (error) {
    return fail(error);
  }
}

/** Correct a sample: taken back and posted again as corrected, under the same number. */
export async function editSampleAction(id: string, input: z.input<typeof recordSchema>): Promise<ActionResult<{ id: string; message: string }>> {
  try {
    const user = await requirePermission(PERMISSIONS.SALES_EDIT);
    const parsed = recordSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? 'Check the sample details.');
    const data = parsed.data;
    const before = await prisma.sampleIssue.findFirst({ where: { id, companyId: user.activeCompany.id }, select: { warehouseId: true } });
    assertWarehousesInScope(user, before ? [before.warehouseId, data.warehouseId] : [data.warehouseId]);
    const saved = await editSample({
      id,
      companyId: user.activeCompany.id,
      userId: user.id,
      customerId: data.customerId,
      warehouseId: data.warehouseId,
      batchId: data.batchId,
      sampleDate: data.sampleDate,
      quantityKg: data.quantityKg,
      receivedAmount: data.receivedAmount,
      cashBankAccountId: data.cashBankAccountId || null,
      notes: data.notes,
    });
    scheduleInventorySplit(user, 'sample-edit');
    refresh();
    return ok({ id: saved.id, message: `${saved.sampleNumber} corrected: ${Number(saved.quantityKg).toFixed(2)} KG, entry posted again.` });
  } catch (error) {
    return fail(error);
  }
}

export async function deleteSampleAction(id: string, why: string): Promise<ActionResult<{ message: string }>> {
  try {
    const user = await requirePermission(PERMISSIONS.SALES_DELETE);
    const sample = await prisma.sampleIssue.findFirst({ where: { id, companyId: user.activeCompany.id }, select: { warehouseId: true } });
    if (sample) assertWarehousesInScope(user, [sample.warehouseId]);
    const saved = await reverseSample({ id, companyId: user.activeCompany.id, userId: user.id, reason: why });
    scheduleInventorySplit(user, 'sample-delete');
    refresh();
    return ok({ message: `${saved.sampleNumber} deleted: ${Number(saved.quantityKg).toFixed(2)} KG back in stock and the entry reversed.` });
  } catch (error) {
    return fail(error);
  }
}
