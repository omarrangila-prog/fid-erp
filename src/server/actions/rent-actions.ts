'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requirePermission } from '@/lib/auth/guards';
import { PERMISSIONS } from '@/lib/constants';
import { calendarDay } from '@/lib/validation/common';
import { matchVoucherToBill, recordRentBill } from '@/lib/services/rent-bills';
import { fail, ok, type ActionResult } from '@/server/actions/action-utils';

/*
 * Warehouse Rent (rent-bills.ts). Entering a bill posts an expense, so it needs
 * the right to post expenses; matching a payment posts a payment record, so it
 * needs the right to post payments. Both work on the active company only.
 */

const day = (label: string) =>
  z
    .string()
    .trim()
    .transform((v, ctx) => {
      const parsed = calendarDay(v);
      if (!parsed) ctx.addIssue({ code: 'custom', message: `Enter a valid ${label}.` });
      return parsed as Date;
    });

const billSchema = z.object({
  vendorId: z.string().optional().nullable(),
  ledgerAccountId: z.string().optional().nullable(),
  rentMonth: z.string().trim().regex(/^\d{4}-\d{2}$/, 'Choose the month the rent is for.'),
  billDate: day('bill date'),
  reference: z.string().trim().max(80).optional().nullable(),
  amount: z
    .string()
    .trim()
    .regex(/^\d+(\.\d{1,2})?$/, 'Enter the rent amount, up to two decimals.')
    .refine((v) => Number(v) > 0, 'The rent must be more than zero.'),
  taxCodeId: z.string().optional().nullable(),
  description: z.string().trim().max(500).optional().nullable(),
}).refine((b) => b.vendorId || b.ledgerAccountId, 'Choose who billed it.');

const matchSchema = z.object({
  expenseId: z.string().min(1),
  journalEntryId: z.string().min(1, 'Choose the payment.'),
  amount: z
    .string()
    .trim()
    .regex(/^(\d+(\.\d{1,2})?)?$/, 'Enter an amount, up to two decimals.')
    .optional()
    .nullable(),
});

function refresh() {
  for (const path of ['/purchases/rent', '/finance/unpaid-expenses', '/finance/expenses', '/finance/payments', '/finance/payables', '/ledgers/vendors', '/reports', '/dashboard']) {
    revalidatePath(path);
  }
}

function message(error: z.ZodError) {
  return error.issues[0]?.message ?? 'Please check the form.';
}

export async function recordRentBillAction(payload: unknown): Promise<ActionResult<{ id: string }>> {
  try {
    const user = await requirePermission(PERMISSIONS.EXPENSES_POST);
    const parsed = billSchema.safeParse(payload);
    if (!parsed.success) return { ok: false, error: message(parsed.error), code: 'VALIDATION' };
    const bill = await recordRentBill({ companyId: user.activeCompany.id, ...parsed.data }, user.id);
    refresh();
    return ok({ id: bill.id }, 'Rent bill posted.');
  } catch (error) {
    return fail(error);
  }
}

export async function matchVoucherToBillAction(payload: unknown): Promise<ActionResult<{ id: string }>> {
  try {
    const user = await requirePermission(PERMISSIONS.PAYMENTS_POST);
    const parsed = matchSchema.safeParse(payload);
    if (!parsed.success) return { ok: false, error: message(parsed.error), code: 'VALIDATION' };
    const payment = await matchVoucherToBill({ companyId: user.activeCompany.id, ...parsed.data }, user.id);
    refresh();
    return ok({ id: payment.id }, 'Payment matched to the bill.');
  } catch (error) {
    return fail(error);
  }
}
