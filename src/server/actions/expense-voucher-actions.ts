'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requirePermission } from '@/lib/auth/guards';
import { PERMISSIONS } from '@/lib/constants';
import { calendarDay } from '@/lib/validation/common';
import { onceForKey } from '@/lib/services/idempotency';
import { postExpenseVoucher } from '@/lib/services/expense-voucher';
import { fail, ok, type ActionResult } from '@/server/actions/action-utils';

/*
 * One payment across several shipments (expense-voucher.ts), entered from
 * Journal Entry (JV). It posts expenses and a payment, so it needs both rights.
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

const schema = z.object({
  clientKey: z.string().max(64).optional().nullable(),
  date: day('date'),
  ledgerAccountId: z.string().nullable().optional(),
  cashBankAccountId: z.string().nullable().optional(),
  method: z.enum(['CASH', 'BANK_TRANSFER', 'CHEQUE']),
  cheque: z
    .object({ chequeNumber: z.string().trim().max(40), chequeDate: day('cheque date'), bankName: z.string().trim().max(120), beneficiary: z.string().trim().max(160) })
    .nullable()
    .optional(),
  kind: z.enum(['SHIPMENT', 'GENERAL']),
  reference: z.string().trim().max(60).optional().nullable(),
  memo: z.string().trim().max(500).optional().nullable(),
  lines: z
    .array(
      z.object({
        shipmentId: z.string().optional().nullable(),
        expenseCategoryId: z.string().min(1, 'Choose what each line was paid for.'),
        amount: z
          .string()
          .trim()
          .regex(/^\d+(\.\d{1,2})?$/, 'Enter each amount, up to two decimals.')
          .refine((v) => Number(v) > 0, 'Every line needs an amount greater than zero.'),
        description: z.string().trim().max(600).optional().nullable(),
      }),
    )
    .min(1, 'Add at least one line.')
    .max(30),
});

export async function postExpenseVoucherAction(payload: unknown): Promise<ActionResult<{ paymentId: string | null }>> {
  try {
    const user = await requirePermission(PERMISSIONS.EXPENSES_POST);
    await requirePermission(PERMISSIONS.PAYMENTS_POST);
    const parsed = schema.safeParse(payload);
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Please check the form.', code: 'VALIDATION' };
    const { clientKey, ...input } = parsed.data;
    const once = await onceForKey({ companyId: user.activeCompany.id, userId: user.id, scope: 'EXPENSE_VOUCHER', key: clientKey }, async () => {
      const result = await postExpenseVoucher({ companyId: user.activeCompany.id, ...input }, user.id);
      return { id: result.paymentId ?? result.expenseIds[0] };
    });
    for (const path of ['/finance/expenses', '/finance/payments', '/finance/cash-bank', '/shipments', '/reports/shipment-cost', '/dashboard', '/reports/journal', '/reports/general-ledger', '/ledgers']) {
      revalidatePath(path);
    }
    if (input.ledgerAccountId) {
      return ok({ paymentId: null }, input.cashBankAccountId ? 'Posted: billed on the ledger and paid once.' : 'Posted: the bill is owed on the ledger.');
    }
    return ok({ paymentId: once.id }, 'Posted: one payment, an expense on each line.');
  } catch (error) {
    return fail(error);
  }
}
