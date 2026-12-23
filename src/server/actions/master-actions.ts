'use server';

import { revalidatePath } from 'next/cache';
import { companyToday } from '@/lib/format';
import { z } from 'zod';
import { prisma, transaction } from '@/lib/db';
import { reverseJournalEntry } from '@/lib/services/accounting';
import { requirePermission, assertPermission, requireAnyPermission } from '@/lib/auth/guards';
import { PERMISSIONS, type PermissionCode } from '@/lib/constants';
import { BusinessRuleError, ConflictError, NotFoundError } from '@/lib/errors';
import { customerCurrencyProblem } from '@/lib/company-currencies';
import { writeAudit } from '@/lib/services/audit';
import {
  createCashBankAccount,
  createLedgerAccount,
  updateLedgerAccount,
  deactivateLedgerAccount,
  reactivateLedgerAccount,
  postAccountOpeningBalance,
  postOpeningBalance,
  quickCreateJournalAccount,
} from '@/lib/services/chart-of-accounts';
import { quickCreateExpenseCategory } from '@/lib/services/expense-category';
import { quickCreateAgent } from '@/lib/services/agent';
import { dec } from '@/lib/money';
import { ledgerAccountSchema, ledgerAccountUpdateSchema, ledgerOpeningSchema } from '@/lib/validation/finance';
import {
  formDataToObject,
  fieldErrors,
  requiredText,
  currencyCode,
  optionalText,
} from '@/lib/validation/common';
import {
  customerSchema,
  vendorSchema,
  coffeeItemSchema,
  warehouseSchema,
  agentSchema,
  shippingLineSchema,
  portSchema,
  expenseCategorySchema,
  cashBankAccountSchema,
} from '@/lib/validation/masters';
import { fail, run, type ActionResult } from '@/server/actions/action-utils';
import { resolveMasterCode } from '@/lib/services/master-code';
import { agentScope } from '@/lib/auth/scope';

/**
 * Master data actions.
 *
 * Every one of these follows the same shape: assert the permission, validate
 * with Zod, scope to the caller's active company, check uniqueness within that
 * company, write, audit, revalidate. The company id is always taken from the
 * session and never from the form, so a crafted request cannot write into the
 * other company's books.
 */

export type MasterFormState =
  | { ok: true; id: string; message: string }
  | { ok: false; error: string; errors?: Record<string, string> }
  | null;

type MasterConfig<S extends z.ZodTypeAny> = {
  schema: S;
  viewPermission: PermissionCode;
  createPermission: PermissionCode;
  editPermission: PermissionCode;
  label: string;
  /** Field that must be unique within the company. */
  uniqueField: string;
  path: string;
};

function invalid(error: unknown): MasterFormState {
  if (error instanceof z.ZodError) {
    return { ok: false, error: 'Please correct the highlighted fields.', errors: fieldErrors(error) };
  }
  const response = fail(error);
  return { ok: false, error: response.ok ? 'The action could not be completed.' : response.error };
}

/** Prefixes that read like the record they belong to. */
const CODE_PREFIX: Record<string, string> = {
  customer: 'CUS',
  vendor: 'SUP',
  coffeeItem: 'ITM',
  warehouse: 'WH',
  agent: 'AGT',
  shippingLine: 'SL',
  expenseCategory: 'EXP',
  port: 'PRT',
};

async function nextMasterCode<S extends z.ZodTypeAny>(
  delegate: string,
  config: MasterConfig<S>,
  companyId: string,
): Promise<string> {
  const model = prisma[delegate as 'customer'] as unknown as {
    count: (args: unknown) => Promise<number>;
    findFirst: (args: unknown) => Promise<{ id: string } | null>;
  };

  const used = await model.count({ where: { companyId } });
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const code = `${CODE_PREFIX[delegate] ?? 'REC'}-${String(used + 1 + attempt).padStart(4, '0')}`;
    const clash = await model.findFirst({ where: { companyId, [config.uniqueField]: code }, select: { id: true } });
    if (!clash) return code;
  }
  // Two hundred consecutive collisions is not a naming problem any more.
  return `${CODE_PREFIX[delegate] ?? 'REC'}-${Date.now().toString(36).toUpperCase()}`;
}

async function saveMaster<S extends z.ZodTypeAny>(
  config: MasterConfig<S>,
  delegate: 'customer' | 'vendor' | 'coffeeItem' | 'warehouse' | 'agent' | 'shippingLine' | 'expenseCategory' | 'port',
  id: string | null,
  formData: FormData,
): Promise<MasterFormState> {
  try {
    const user = await requirePermission(config.viewPermission);
    assertPermission(user, id ? config.editPermission : config.createPermission);
    const companyId = user.activeCompany.id;

    const data = config.schema.parse(formDataToObject(formData)) as Record<string, unknown>;

    // Prisma's delegates are structurally identical for these operations, but
    // TypeScript cannot prove it across a union, so this is narrowed once here.
    const model = prisma[delegate] as unknown as {
      findFirst: (args: unknown) => Promise<{ id: string } | null>;
      findUnique: (args: unknown) => Promise<Record<string, unknown> | null>;
      create: (args: unknown) => Promise<{ id: string }>;
      update: (args: unknown) => Promise<{ id: string }>;
    };

    const before = id ? await model.findUnique({ where: { id } }) : null;
    if (id && (!before || before.companyId !== companyId)) throw new NotFoundError(config.label);

    /*
     * The code is issued here when the user has not given one — on create.
     * Edit forms often omit the code field. Treating that as a blank code
     * used to mint CUS-0002 on top of CUS-0001, which either collided or
     * silently renamed a live customer.
     */
    const resolved = resolveMasterCode({
      submitted: data[config.uniqueField],
      existing: before?.[config.uniqueField],
      isCreate: !id,
    });
    data[config.uniqueField] =
      'generate' in resolved ? await nextMasterCode(delegate, config, companyId) : resolved.code;

    const uniqueValue = data[config.uniqueField] as string;

    const duplicate = await model.findFirst({
      where: { companyId, [config.uniqueField]: uniqueValue, ...(id ? { NOT: { id } } : {}) },
      select: { id: true },
    });
    if (duplicate) {
      throw new ConflictError(`${config.label} code "${uniqueValue}" is already in use.`);
    }

    // Agent names are what people pick on a receipt. Two people called the
    // same thing on the list is how the wrong clearing ledger gets posted.
    if (delegate === 'agent') {
      const agentName = String(data.agentName ?? '').trim();
      if (agentName) {
        const nameClash = await model.findFirst({
          where: {
            companyId,
            agentName: { equals: agentName, mode: 'insensitive' },
            ...(id ? { NOT: { id } } : {}),
          },
          select: { id: true },
        });
        if (nameClash) {
          throw new ConflictError(`An agent named "${agentName}" already exists.`);
        }
      }
    }

    /*
     * Linking a customer to the agent who is the same person: the agent must
     * be one of this company's own. An id from the other company would put a
     * Morocco balance on a Dubai page, which is the one thing these two sets
     * of books must never do to each other.
     */
    // Morocco and Pakistan keep every customer in the company's own currency.
    if (delegate === 'customer' && typeof data.primaryCurrency === 'string') {
      const problem = customerCurrencyProblem(
        user.activeCompany.localCurrency,
        data.primaryCurrency,
        (before as { primaryCurrency?: string } | null)?.primaryCurrency,
      );
      if (problem) throw new BusinessRuleError(problem);
    }

    if (delegate === 'customer' && data.agentId) {
      const agent = await prisma.agent.findFirst({
        where: { id: String(data.agentId), companyId },
        select: { id: true },
      });
      if (!agent) throw new NotFoundError('Agent');
    }

    // An agent signing in for himself works on his own customers only, and
    // every customer he adds or edits stays his.
    const ownAgent = delegate === 'customer' ? agentScope(user) : null;
    if (ownAgent) {
      if (before && before.agentId !== ownAgent) throw new NotFoundError(config.label);
      data.agentId = ownAgent;
    }

    const saved = id
      ? await model.update({ where: { id }, data })
      : await model.create({ data: { ...data, companyId } });

    await transaction((tx) =>
      writeAudit(tx, {
        companyId,
        userId: user.id,
        action: id ? `${config.label.toUpperCase().replace(/ /g, '_')}_UPDATED` : `${config.label.toUpperCase().replace(/ /g, '_')}_CREATED`,
        entityType: config.label.replace(/ /g, ''),
        entityId: saved.id,
        before: before ?? undefined,
        after: data,
      }),
    );

    revalidatePath(config.path);
    revalidatePath(`${config.path}/${saved.id}`);
    if (delegate === 'customer') {
      revalidatePath('/sales');
      revalidatePath('/sales/new');
      revalidatePath('/ledgers/customers');
      revalidatePath('/agents');
      if (data.agentId) revalidatePath(`/agents/${String(data.agentId)}`);
    }
    if (delegate === 'vendor') {
      revalidatePath('/purchases');
      revalidatePath('/purchases/new');
      revalidatePath('/ledgers/vendors');
    }
    if (delegate === 'agent') {
      revalidatePath('/finance/receipts/new');
      revalidatePath('/finance/expenses/new');
    }
    if (delegate === 'expenseCategory') {
      revalidatePath('/finance/expenses/new');
    }

    return { ok: true, id: saved.id, message: `${config.label} saved.` };
  } catch (error) {
    return invalid(error);
  }
}

// ---------------------------------------------------------------------------
// Customers
// ---------------------------------------------------------------------------

const CUSTOMER: MasterConfig<typeof customerSchema> = {
  schema: customerSchema,
  viewPermission: PERMISSIONS.CUSTOMERS_VIEW,
  createPermission: PERMISSIONS.CUSTOMERS_CREATE,
  editPermission: PERMISSIONS.CUSTOMERS_EDIT,
  label: 'Customer',
  uniqueField: 'customerCode',
  path: '/customers',
};

/**
 * Create a customer without leaving the invoice.
 *
 * A new customer walks in and buys something; making the user abandon a
 * half-filled invoice, go to the customer master, come back and start again is
 * the friction the client asked to be rid of. This takes only what an invoice
 * actually needs — a name and a currency — and issues the code itself, because
 * inventing a unique code is not a decision anybody wants to make mid-sale.
 */
export async function quickCreateCustomerAction(
  payload: string,
): Promise<ActionResult<{ id: string; name: string; currency: string; paymentTermDays: number }>> {
  return run(async () => {
    const user = await requirePermission(PERMISSIONS.CUSTOMERS_CREATE);
    const companyId = user.activeCompany.id;

    const input = z
      .object({
        customerName: requiredText('Customer name'),
        primaryCurrency: currencyCode,
        country: optionalText(100),
        phone: optionalText(40),
        paymentTermDays: z.coerce.number().int().min(0).max(365).default(0),
      })
      .parse(JSON.parse(payload) as unknown);
    const currencyProblem = customerCurrencyProblem(user.activeCompany.localCurrency, input.primaryCurrency);
    if (currencyProblem) throw new BusinessRuleError(currencyProblem);

    const existing = await prisma.customer.findFirst({
      where: { companyId, customerName: { equals: input.customerName, mode: 'insensitive' } },
      select: { id: true, customerName: true },
    });
    if (existing) {
      throw new ConflictError(`${existing.customerName} is already on the customer list.`);
    }

    // A code of the system's own, in the same shape as the rest.
    const count = await prisma.customer.count({ where: { companyId } });
    let customerCode = `CUS-${String(count + 1).padStart(4, '0')}`;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const clash = await prisma.customer.findFirst({
        where: { companyId, customerCode },
        select: { id: true },
      });
      if (!clash) break;
      customerCode = `CUS-${String(count + 2 + attempt).padStart(4, '0')}`;
    }

    const customer = await prisma.customer.create({
      data: {
        companyId,
        customerCode,
        // Added by an agent for himself: his customer from the start.
        ...(agentScope(user) ? { agentId: agentScope(user) } : {}),
        customerName: input.customerName,
        primaryCurrency: input.primaryCurrency.toUpperCase(),
        country: input.country ?? null,
        phone: input.phone ?? null,
        paymentTermDays: input.paymentTermDays,
      },
      select: { id: true, customerName: true, primaryCurrency: true, paymentTermDays: true },
    });

    await transaction((tx) =>
      writeAudit(tx, {
        companyId,
        userId: user.id,
        action: 'CUSTOMER_CREATED',
        entityType: 'Customer',
        entityId: customer.id,
        after: {
          customerCode,
          customerName: customer.customerName,
          primaryCurrency: customer.primaryCurrency,
        },
      }),
    );

    revalidatePath('/customers');
    revalidatePath('/sales');
    revalidatePath('/sales/new');
    revalidatePath('/ledgers/customers');

    return {
      id: customer.id,
      name: customer.customerName,
      currency: customer.primaryCurrency,
      paymentTermDays: customer.paymentTermDays,
    };
  });
}

export async function saveCustomerAction(id: string | null, _prev: MasterFormState, formData: FormData) {
  return saveMaster(CUSTOMER, 'customer', id, formData);
}

// ---------------------------------------------------------------------------
// Suppliers
// ---------------------------------------------------------------------------

const VENDOR: MasterConfig<typeof vendorSchema> = {
  schema: vendorSchema,
  viewPermission: PERMISSIONS.VENDORS_VIEW,
  createPermission: PERMISSIONS.VENDORS_CREATE,
  editPermission: PERMISSIONS.VENDORS_EDIT,
  label: 'Supplier',
  uniqueField: 'vendorCode',
  path: '/vendors',
};

/**
 * Add a supplier from inside a voucher.
 *
 * A cost owed to somebody has to name them, or the payable sits against nobody
 * and can never be aged, stated or settled. When the bill in hand is from a
 * supplier who is not yet on the list, the name and the currency their ledger
 * is kept in are enough; the rest of the record can be filled in later.
 */
export async function quickCreateVendorAction(
  payload: string,
): Promise<ActionResult<{ id: string; name: string; code: string; currency: string }>> {
  return run(async () => {
    const user = await requirePermission(PERMISSIONS.VENDORS_CREATE);
    const companyId = user.activeCompany.id;

    const input = z
      .object({
        vendorName: requiredText('Supplier name'),
        primaryCurrency: currencyCode,
        country: optionalText(100),
        phone: optionalText(40),
        /** Opened from a Roaster picker. */
        isRoaster: z.literal('true').optional(),
      })
      .parse(JSON.parse(payload) as unknown);

    const existing = await prisma.vendor.findFirst({
      where: { companyId, vendorName: { equals: input.vendorName, mode: 'insensitive' } },
      select: { id: true, vendorName: true, vendorCode: true, primaryCurrency: true, status: true },
    });
    if (existing && input.isRoaster && existing.status === 'ACTIVE') {
      // Already known as a supplier: the same record takes the roaster role, so one company keeps one ledger.
      await prisma.vendor.update({ where: { id: existing.id }, data: { isRoaster: true } });
      revalidatePath('/vendors');
      revalidatePath('/roasting', 'layout');
      return { id: existing.id, name: existing.vendorName, code: existing.vendorCode, currency: existing.primaryCurrency };
    }
    if (existing) {
      throw new ConflictError(`${existing.vendorName} is already on the supplier list.`);
    }

    const count = await prisma.vendor.count({ where: { companyId } });
    let vendorCode = `SUP-${String(count + 1).padStart(4, '0')}`;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const clash = await prisma.vendor.findFirst({
        where: { companyId, vendorCode },
        select: { id: true },
      });
      if (!clash) break;
      vendorCode = `SUP-${String(count + 2 + attempt).padStart(4, '0')}`;
    }

    const vendor = await prisma.vendor.create({
      data: {
        companyId,
        vendorCode,
        vendorName: input.vendorName,
        primaryCurrency: input.primaryCurrency.toUpperCase(),
        country: input.country ?? null,
        phone: input.phone ?? null,
        isRoaster: Boolean(input.isRoaster),
      },
      select: { id: true, vendorName: true, vendorCode: true, primaryCurrency: true },
    });

    await transaction((tx) =>
      writeAudit(tx, {
        companyId,
        userId: user.id,
        action: 'VENDOR_CREATED',
        entityType: 'Vendor',
        entityId: vendor.id,
        after: {
          vendorCode,
          vendorName: vendor.vendorName,
          primaryCurrency: vendor.primaryCurrency,
        },
      }),
    );

    revalidatePath('/vendors');
    revalidatePath('/roasting', 'layout');
    revalidatePath('/finance/expenses');
    revalidatePath('/finance/expenses/new');
    revalidatePath('/finance/payments');
    revalidatePath('/ledgers/vendors');

    return {
      id: vendor.id,
      name: vendor.vendorName,
      code: vendor.vendorCode,
      currency: vendor.primaryCurrency,
    };
  });
}

/** The same record with the roaster role: a company already on the supplier list takes it on. */
export async function quickCreateRoasterAction(payload: string) {
  return quickCreateVendorAction(JSON.stringify({ ...(JSON.parse(payload) as Record<string, unknown>), isRoaster: 'true' }));
}

export async function saveVendorAction(id: string | null, _prev: MasterFormState, formData: FormData) {
  return saveMaster(VENDOR, 'vendor', id, formData);
}

// ---------------------------------------------------------------------------
// Coffee items
// ---------------------------------------------------------------------------

const ITEM: MasterConfig<typeof coffeeItemSchema> = {
  schema: coffeeItemSchema,
  viewPermission: PERMISSIONS.ITEMS_VIEW,
  createPermission: PERMISSIONS.ITEMS_CREATE,
  editPermission: PERMISSIONS.ITEMS_EDIT,
  label: 'Coffee item',
  uniqueField: 'itemCode',
  path: '/items',
};

export async function saveCoffeeItemAction(id: string | null, _prev: MasterFormState, formData: FormData) {
  return saveMaster(ITEM, 'coffeeItem', id, formData);
}

/** Hide an item from new orders without deleting the history that already used it. */
export async function deactivateCoffeeItemAction(id: string): Promise<MasterFormState> {
  try {
    const user = await requirePermission(PERMISSIONS.ITEMS_DELETE);
    const companyId = user.activeCompany.id;
    const item = await prisma.coffeeItem.findFirst({ where: { id, companyId } });
    if (!item) throw new NotFoundError('Coffee item');

    await prisma.coffeeItem.update({ where: { id }, data: { status: 'INACTIVE' } });
    await transaction((tx) =>
      writeAudit(tx, {
        companyId,
        userId: user.id,
        action: 'COFFEE_ITEM_DEACTIVATED',
        entityType: 'CoffeeItem',
        entityId: id,
        before: { status: item.status },
        after: { status: 'INACTIVE' },
      }),
    );
    revalidatePath('/items');
    revalidatePath(`/items/${id}`);
    return { ok: true, id, message: `${item.itemName} is now inactive.` };
  } catch (error) {
    return invalid(error);
  }
}

// ---------------------------------------------------------------------------
// Warehouses, agents, shipping lines, expense categories
// ---------------------------------------------------------------------------

const WAREHOUSE: MasterConfig<typeof warehouseSchema> = {
  schema: warehouseSchema,
  viewPermission: PERMISSIONS.WAREHOUSES_VIEW,
  createPermission: PERMISSIONS.WAREHOUSES_MANAGE,
  editPermission: PERMISSIONS.WAREHOUSES_MANAGE,
  label: 'Warehouse',
  uniqueField: 'code',
  path: '/warehouses',
};

export async function saveWarehouseAction(id: string | null, _prev: MasterFormState, formData: FormData) {
  return saveMaster(WAREHOUSE, 'warehouse', id, formData);
}

const AGENT: MasterConfig<typeof agentSchema> = {
  schema: agentSchema,
  viewPermission: PERMISSIONS.AGENTS_VIEW,
  createPermission: PERMISSIONS.AGENTS_MANAGE,
  editPermission: PERMISSIONS.AGENTS_MANAGE,
  label: 'Agent',
  uniqueField: 'agentCode',
  path: '/agents',
};

export async function saveAgentAction(id: string | null, _prev: MasterFormState, formData: FormData) {
  return saveMaster(AGENT, 'agent', id, formData);
}

/**
 * Create an agent without leaving the receipt.
 *
 * Collection has to name who is holding the money. Sending the user to the
 * master list, inventing a code, then coming back to start the voucher again
 * is the friction this removes. The name is enough; the code is issued here.
 */
export async function quickCreateAgentAction(
  payload: string,
): Promise<ActionResult<{ id: string; agentName: string; agentCode: string; phone: string | null }>> {
  return run(async () => {
    const user = await requireAnyPermission([
      PERMISSIONS.RECEIPTS_CREATE,
      PERMISSIONS.EXPENSES_CREATE,
      PERMISSIONS.AGENTS_MANAGE,
    ]);

    const input = z
      .object({
        agentName: requiredText('Agent name'),
        phone: optionalText(40),
        notes: optionalText(1000),
      })
      .parse(JSON.parse(payload) as unknown);

    const created = await quickCreateAgent({
      companyId: user.activeCompany.id,
      userId: user.id,
      agentName: input.agentName,
      phone: input.phone,
      notes: input.notes,
    });

    revalidatePath('/agents');
    revalidatePath('/finance/receipts/new');
    revalidatePath('/finance/expenses/new');
    revalidatePath('/ledgers/agents');

    return created;
  });
}

const SHIPPING_LINE: MasterConfig<typeof shippingLineSchema> = {
  schema: shippingLineSchema,
  viewPermission: PERMISSIONS.SHIPPING_LINES_VIEW,
  createPermission: PERMISSIONS.SHIPPING_LINES_MANAGE,
  editPermission: PERMISSIONS.SHIPPING_LINES_MANAGE,
  label: 'Shipping line',
  uniqueField: 'code',
  path: '/shipping-lines',
};

export async function saveShippingLineAction(id: string | null, _prev: MasterFormState, formData: FormData) {
  return saveMaster(SHIPPING_LINE, 'shippingLine', id, formData);
}

const PORT: MasterConfig<typeof portSchema> = {
  schema: portSchema,
  viewPermission: PERMISSIONS.PORTS_VIEW,
  createPermission: PERMISSIONS.PORTS_MANAGE,
  editPermission: PERMISSIONS.PORTS_MANAGE,
  label: 'Port',
  uniqueField: 'code',
  path: '/ports',
};

export async function savePortAction(id: string | null, _prev: MasterFormState, formData: FormData) {
  return saveMaster(PORT, 'port', id, formData);
}

const EXPENSE_CATEGORY: MasterConfig<typeof expenseCategorySchema> = {
  schema: expenseCategorySchema,
  viewPermission: PERMISSIONS.EXPENSE_CATEGORIES_VIEW,
  createPermission: PERMISSIONS.EXPENSE_CATEGORIES_MANAGE,
  editPermission: PERMISSIONS.EXPENSE_CATEGORIES_MANAGE,
  label: 'Expense category',
  uniqueField: 'code',
  path: '/expense-categories',
};


// ---------------------------------------------------------------------------
// Quick creates for the remaining masters a voucher can need
//
// Each one asks for the least that makes the record correct, checks the
// permission that governs the full master screen, and hands back exactly what
// the caller needs to put the new row into its dropdown and select it.
// ---------------------------------------------------------------------------

/**
 * Add a warehouse from inside a sale or a stock transfer.
 *
 * Stock is held per warehouse, so a movement to a place that is not on the
 * list cannot be recorded at all. The name is enough; location and port are
 * description, not accounting.
 */
export async function quickCreateWarehouseAction(
  payload: string,
): Promise<ActionResult<{ id: string; name: string; code: string }>> {
  return run(async () => {
    const user = await requirePermission(PERMISSIONS.WAREHOUSES_MANAGE);
    const companyId = user.activeCompany.id;

    const input = z
      .object({ name: requiredText('Warehouse name'), location: optionalText(200), country: optionalText(100) })
      .parse(JSON.parse(payload) as unknown);

    const existing = await prisma.warehouse.findFirst({
      where: { companyId, name: { equals: input.name, mode: 'insensitive' } },
      select: { id: true, name: true },
    });
    if (existing) throw new ConflictError(`${existing.name} is already on the warehouse list.`);

    const count = await prisma.warehouse.count({ where: { companyId } });
    let code = `WH-${String(count + 1).padStart(4, '0')}`;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const clash = await prisma.warehouse.findFirst({ where: { companyId, code }, select: { id: true } });
      if (!clash) break;
      code = `WH-${String(count + 2 + attempt).padStart(4, '0')}`;
    }

    const warehouse = await prisma.warehouse.create({
      data: { companyId, code, name: input.name, location: input.location ?? null, country: input.country ?? null },
      select: { id: true, name: true, code: true },
    });

    await transaction((tx) =>
      writeAudit(tx, {
        companyId,
        userId: user.id,
        action: 'WAREHOUSE_CREATED',
        entityType: 'Warehouse',
        entityId: warehouse.id,
        after: { code, name: warehouse.name },
      }),
    );

    revalidatePath('/warehouses');
    revalidatePath('/inventory');
    return warehouse;
  });
}

/**
 * Add a coffee from inside a purchase contract.
 *
 * Origin and type are asked for because they are what distinguishes one
 * coffee from another on a contract; everything else on the item record —
 * screen size, moisture, density — can be filled in later without changing
 * what the contract means.
 */
export async function quickCreateCoffeeItemAction(
  payload: string,
): Promise<ActionResult<{ id: string; name: string; code: string; originCountry: string }>> {
  return run(async () => {
    const user = await requirePermission(PERMISSIONS.ITEMS_CREATE);
    const companyId = user.activeCompany.id;

    const input = z
      .object({
        itemName: requiredText('Item name'),
        coffeeType: z.enum(['ARABICA', 'ROBUSTA', 'BLEND']).default('ROBUSTA'),
        originCountry: requiredText('Origin country', 100),
        screenSize: optionalText(60),
      })
      .parse(JSON.parse(payload) as unknown);

    const existing = await prisma.coffeeItem.findFirst({
      where: { companyId, itemName: { equals: input.itemName, mode: 'insensitive' } },
      select: { id: true, itemName: true },
    });
    if (existing) throw new ConflictError(`${existing.itemName} is already on the item list.`);

    const count = await prisma.coffeeItem.count({ where: { companyId } });
    let itemCode = `ITM-${String(count + 1).padStart(4, '0')}`;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const clash = await prisma.coffeeItem.findFirst({ where: { companyId, itemCode }, select: { id: true } });
      if (!clash) break;
      itemCode = `ITM-${String(count + 2 + attempt).padStart(4, '0')}`;
    }

    const item = await prisma.coffeeItem.create({
      data: {
        companyId,
        itemCode,
        itemName: input.itemName,
        coffeeType: input.coffeeType,
        originCountry: input.originCountry,
        screenSize: input.screenSize ?? null,
      },
      select: { id: true, itemName: true, itemCode: true, originCountry: true },
    });

    await transaction((tx) =>
      writeAudit(tx, {
        companyId,
        userId: user.id,
        action: 'ITEM_CREATED',
        entityType: 'CoffeeItem',
        entityId: item.id,
        after: { itemCode, itemName: item.itemName, originCountry: item.originCountry },
      }),
    );

    revalidatePath('/items');
    revalidatePath('/purchases/new');
    return { id: item.id, name: item.itemName, code: item.itemCode, originCountry: item.originCountry };
  });
}

/**
 * Add a cash drawer or bank account from inside a voucher.
 *
 * This one is guarded harder than the rest. A cash or bank account is not a
 * label: creating it opens a general ledger account in the 10xx series and a
 * drawer that money will be counted through, so only someone trusted with the
 * cash and bank master may do it — a salesperson recording a receipt may not.
 *
 * The currency is fixed at creation because a drawer holds one currency, and
 * the opening balance is deliberately not asked for here: an opening balance
 * is a journal entry, not a field, and belongs on the master screen where the
 * date it applies from can be stated.
 */
export async function quickCreateCashBankAccountAction(
  payload: string,
): Promise<ActionResult<{ id: string; name: string; code: string; currency: string; accountType: string }>> {
  return run(async () => {
    const user = await requirePermission(PERMISSIONS.CASHBANK_MANAGE);
    const companyId = user.activeCompany.id;

    const input = z
      .object({
        name: requiredText('Account name'),
        accountType: z.enum(['CASH', 'PETTY_CASH', 'BANK']).default('BANK'),
        currency: currencyCode,
        bankName: optionalText(120),
        accountNumber: optionalText(60),
      })
      .parse(JSON.parse(payload) as unknown);

    const existing = await prisma.cashBankAccount.findFirst({
      where: { companyId, name: { equals: input.name, mode: 'insensitive' } },
      select: { id: true, name: true },
    });
    if (existing) throw new ConflictError(`${existing.name} is already on the cash and bank list.`);

    const count = await prisma.cashBankAccount.count({ where: { companyId } });
    let code = `CBA-${String(count + 1).padStart(4, '0')}`;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const clash = await prisma.cashBankAccount.findFirst({ where: { companyId, code }, select: { id: true } });
      if (!clash) break;
      code = `CBA-${String(count + 2 + attempt).padStart(4, '0')}`;
    }

    const created = await createCashBankAccount(
      {
        companyId,
        code,
        name: input.name,
        accountType: input.accountType,
        currency: input.currency.toUpperCase(),
        bankName: input.bankName ?? null,
        accountNumber: input.accountNumber ?? null,
      },
      user.id,
    );

    revalidatePath('/finance/cash-bank');
    revalidatePath('/accounting/chart');

    return {
      id: created.id,
      name: created.name,
      code: created.code,
      currency: created.currency,
      accountType: created.accountType,
    };
  });
}

export async function saveExpenseCategoryAction(id: string | null, _prev: MasterFormState, formData: FormData) {
  /*
   * The chosen account decides where every cost in this category lands on the
   * profit and loss, so it has to be an expense account of this company and
   * nothing else. Without this check a category could be pointed at Accounts
   * Receivable, and each expense posted under it would quietly overstate what
   * customers owe.
   */
  const glAccountId = (formData.get('glAccountId') ?? '').toString().trim();
  if (glAccountId) {
    const user = await requirePermission(EXPENSE_CATEGORY.viewPermission);
    const account = await prisma.account.findFirst({
      where: { id: glAccountId, companyId: user.activeCompany.id, type: 'EXPENSE' },
      select: { id: true },
    });
    if (!account) {
      return {
        ok: false as const,
        error: 'Choose an expense account from the chart of accounts.',
        errors: { glAccountId: 'Choose an expense account from the chart of accounts.' },
      };
    }
  }

  return saveMaster(EXPENSE_CATEGORY, 'expenseCategory', id, formData);
}

/**
 * Create a category without leaving the expense voucher.
 *
 * New kinds of cost show up after the company is already trading. Sending the
 * user to the master list, inventing a code, then coming back to start the
 * voucher again is the friction this removes. The type (shipment or general)
 * is taken from the form they are already filling in.
 */
export async function quickCreateExpenseCategoryAction(
  payload: string,
): Promise<ActionResult<{ id: string; name: string; code: string; kind: 'SHIPMENT' | 'GENERAL'; capitaliseByDefault: boolean }>> {
  return run(async () => {
    const user = await requireAnyPermission([
      PERMISSIONS.EXPENSES_CREATE,
      PERMISSIONS.EXPENSE_CATEGORIES_MANAGE,
    ]);

    const input = z
      .object({
        name: requiredText('Category name'),
        description: optionalText(400),
        kind: z.enum(['SHIPMENT', 'GENERAL']),
      })
      .parse(JSON.parse(payload) as unknown);

    const created = await quickCreateExpenseCategory({
      companyId: user.activeCompany.id,
      userId: user.id,
      name: input.name,
      description: input.description,
      kind: input.kind,
    });

    revalidatePath('/expense-categories');
    revalidatePath('/finance/expenses/new');

    return created;
  });
}

// ---------------------------------------------------------------------------
// Cash and bank accounts — these also create a backing GL account
// ---------------------------------------------------------------------------

export async function saveCashBankAccountAction(
  id: string | null,
  _prev: MasterFormState,
  formData: FormData,
): Promise<MasterFormState> {
  try {
    const user = await requirePermission(PERMISSIONS.CASHBANK_MANAGE);
    const companyId = user.activeCompany.id;
    const data = cashBankAccountSchema.parse(formDataToObject(formData));

    if (id) {
      const existing = await prisma.cashBankAccount.findFirst({ where: { id, companyId } });
      if (!existing) throw new NotFoundError('Cash/bank account');

      // Currency and opening balance are frozen once the account has postings,
      // because changing either would silently restate history.
      const hasPostings = await prisma.journalLine.count({ where: { cashBankAccountId: id } });
      const updated = await prisma.cashBankAccount.update({
        where: { id },
        data: {
          name: data.name,
          accountType: data.accountType,
          bankName: data.bankName,
          accountNumber: data.accountNumber,
          status: data.status,
          ...(hasPostings === 0
            ? { currency: data.currency, openingBalance: data.openingBalance }
            : {}),
        },
      });

      await transaction((tx) =>
        writeAudit(tx, {
          companyId,
          userId: user.id,
          action: 'CASH_BANK_ACCOUNT_UPDATED',
          entityType: 'CashBankAccount',
          entityId: id,
          before: existing,
          after: data,
        }),
      );

      revalidatePath('/finance/cash-bank');
      revalidatePath(`/finance/cash-bank/${id}`);
      return { ok: true, id: updated.id, message: 'Account saved.' };
    }

    let code = data.code;
    if (!code) {
      const used = await prisma.cashBankAccount.count({ where: { companyId } });
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const candidate = `CBA-${String(used + 1 + attempt).padStart(4, '0')}`;
        const clash = await prisma.cashBankAccount.findFirst({
          where: { companyId, code: candidate },
          select: { id: true },
        });
        if (!clash) {
          code = candidate;
          break;
        }
      }
      code ??= `CBA-${Date.now().toString(36).toUpperCase()}`;
    }

    const created = await createCashBankAccount(
      {
        companyId,
        code,
        name: data.name,
        accountType: data.accountType,
        currency: data.currency,
        openingBalance: data.openingBalance,
        bankName: data.bankName,
        accountNumber: data.accountNumber,
      },
      user.id,
    );
    await transaction((tx) =>
      writeAudit(tx, {
        companyId,
        userId: user.id,
        action: 'CASH_BANK_ACCOUNT_CREATED',
        entityType: 'CashBankAccount',
        entityId: created.id,
        after: data,
      }),
    );

    revalidatePath('/finance/cash-bank');
    return { ok: true, id: created.id, message: 'Account created.' };
  } catch (error) {
    return invalid(error);
  }
}

export async function saveLedgerAccountAction(
  id: string | null,
  _prev: MasterFormState,
  formData: FormData,
): Promise<MasterFormState> {
  try {
    const user = await requirePermission(PERMISSIONS.ACCOUNTING_POST);
    const companyId = user.activeCompany.id;
    const raw = formDataToObject(formData);

    if (id) {
      const data = ledgerAccountUpdateSchema.parse(raw);
      const updated = await updateLedgerAccount({
        id,
        companyId,
        code: data.code ?? undefined,
        name: data.name,
        reportGroup: data.reportGroup,
        parentId: data.parentId ?? undefined,
        type: data.type ?? undefined,
      });

      await transaction((tx) =>
        writeAudit(tx, {
          companyId,
          userId: user.id,
          action: 'LEDGER_ACCOUNT_UPDATED',
          entityType: 'Account',
          entityId: updated.id,
          after: data,
        }),
      );

      revalidatePath('/accounting/chart');
      revalidatePath('/reports/general-ledger');
      return { ok: true, id: updated.id, message: 'Account updated.' };
    }

    const data = ledgerAccountSchema.parse(raw);
    const created = await createLedgerAccount({
      companyId,
      code: data.code,
      name: data.name,
      type: data.type,
      reportGroup: data.reportGroup,
    });

    if (data.openingAmount && !dec(data.openingAmount).isZero()) {
      await postAccountOpeningBalance({
        accountId: created.id,
        companyId,
        userId: user.id,
        amount: data.openingAmount,
        asOf: data.openingDate ?? companyToday(user.activeCompany.timezone),
        currency: user.activeCompany.localCurrency,
      });
    }

    await transaction((tx) =>
      writeAudit(tx, {
        companyId,
        userId: user.id,
        action: 'LEDGER_ACCOUNT_CREATED',
        entityType: 'Account',
        entityId: created.id,
        after: data,
      }),
    );

    revalidatePath('/accounting/chart');
    revalidatePath('/reports/general-ledger');
    return { ok: true, id: created.id, message: 'Account added to the chart.' };
  } catch (error) {
    return invalid(error);
  }
}

export async function quickCreateJournalAccountAction(
  payload: string,
): Promise<ActionResult<{ id: string; code: string; name: string; type: string; currency: string | null }>> {
  return run(async () => {
    const user = await requirePermission(PERMISSIONS.ACCOUNTING_POST);
    const input = z
      .object({
        name: requiredText('Account name', 120),
        kind: requiredText('Account type', 40),
        currency: currencyCode,
      })
      .parse(JSON.parse(payload) as unknown);

    const created = await quickCreateJournalAccount({
      companyId: user.activeCompany.id,
      userId: user.id,
      name: input.name,
      kind: input.kind,
      currency: input.currency,
    });

    revalidatePath('/accounting/chart');
    revalidatePath('/accounting/journal/new');
    revalidatePath('/reports/general-ledger');
    revalidatePath('/reports/journal');

    return {
      id: created.id,
      code: created.code,
      name: created.name,
      type: created.type,
      currency: created.currency,
    };
  });
}

export async function deactivateLedgerAccountAction(id: string): Promise<MasterFormState> {
  try {
    const user = await requirePermission(PERMISSIONS.ACCOUNTING_POST);
    const updated = await deactivateLedgerAccount({ id, companyId: user.activeCompany.id });
    await transaction((tx) =>
      writeAudit(tx, {
        companyId: user.activeCompany.id,
        userId: user.id,
        action: 'LEDGER_ACCOUNT_DEACTIVATED',
        entityType: 'Account',
        entityId: updated.id,
        after: { status: 'INACTIVE' },
      }),
    );
    revalidatePath('/accounting/chart');
    revalidatePath('/accounting/journal/new');
    return { ok: true, id: updated.id, message: 'Account deactivated.' };
  } catch (error) {
    return invalid(error);
  }
}

export async function reactivateLedgerAccountAction(id: string): Promise<MasterFormState> {
  try {
    const user = await requirePermission(PERMISSIONS.ACCOUNTING_POST);
    const updated = await reactivateLedgerAccount({ id, companyId: user.activeCompany.id });
    await transaction((tx) =>
      writeAudit(tx, {
        companyId: user.activeCompany.id,
        userId: user.id,
        action: 'LEDGER_ACCOUNT_REACTIVATED',
        entityType: 'Account',
        entityId: updated.id,
        after: { status: 'ACTIVE' },
      }),
    );
    revalidatePath('/accounting/chart');
    return { ok: true, id: updated.id, message: 'Account reactivated.' };
  } catch (error) {
    return invalid(error);
  }
}


/**
 * The balance a customer or supplier was already carrying when the books
 * started here.
 *
 * Posted as a real journal entry against receivables or payables and Opening
 * Balance Equity, never written onto the party record as a number. A figure
 * stored on the master would move the sub-ledger and leave the general ledger
 * behind, and the two would disagree from the first day — which is exactly the
 * kind of drift the reconciliation checks exist to catch.
 *
 * It is allowed once. A second opening balance is a correction, and a
 * correction belongs in a journal voucher where its reason can be read.
 */
export async function postPartyOpeningAction(
  party: 'CUSTOMER' | 'VENDOR',
  id: string,
  _prev: MasterFormState,
  formData: FormData,
): Promise<MasterFormState> {
  try {
    const user = await requirePermission(PERMISSIONS.ACCOUNTING_POST);
    const companyId = user.activeCompany.id;
    const data = ledgerOpeningSchema.parse(formDataToObject(formData));

    const record =
      party === 'CUSTOMER'
        ? await prisma.customer.findFirst({
            where: { id, companyId },
            select: { id: true, customerName: true, primaryCurrency: true },
          })
        : await prisma.vendor.findFirst({
            where: { id, companyId },
            select: { id: true, vendorName: true, primaryCurrency: true },
          });
    if (!record) throw new NotFoundError(party === 'CUSTOMER' ? 'Customer' : 'Supplier');
    const name = 'customerName' in record ? record.customerName : record.vendorName;

    // Posting again corrects the opening (client, 21 Dec: everything editable):
    // the one already posted is taken back and the new figure posted in its place.
    const already = await prisma.journalEntry.findFirst({
      where: { companyId, sourceType: 'OPENING_BALANCE', sourceId: id, status: 'POSTED', isReversal: false, reversedBy: { is: null } },
      select: { id: true, entryNumber: true, entryDate: true },
    });

    await transaction(async (tx) => {
      if (already) {
        await reverseJournalEntry(tx, {
          companyId,
          sourceType: 'OPENING_BALANCE',
          sourceId: id,
          entryId: already.id,
          createdById: user.id,
          entryDate: already.entryDate,
          reason: 'Opening balance corrected',
        });
      }
      await postOpeningBalance(tx, {
        companyId,
        party: { type: party, id, name },
        currency: data.currency,
        amount: data.amount,
        rateToUsd: data.rateToUsd,
        rateLocalPerUsd: data.rateLocalPerUsd,
        asOf: data.asOf,
        userId: user.id,
      });
      await writeAudit(tx, {
        companyId,
        userId: user.id,
        action: already ? 'PARTY_OPENING_CORRECTED' : 'PARTY_OPENING_POSTED',
        entityType: party === 'CUSTOMER' ? 'Customer' : 'Vendor',
        entityId: id,
        after: { name, amount: data.amount, currency: data.currency, asOf: data.asOf.toISOString() },
      });
    }, 30_000);

    revalidatePath(party === 'CUSTOMER' ? '/customers' : '/vendors');
    revalidatePath(party === 'CUSTOMER' ? '/ledgers/customers' : '/ledgers/vendors');
    revalidatePath('/reports/trial-balance');
    revalidatePath(party === 'CUSTOMER' ? '/finance/receivables' : '/finance/payables');

    return { ok: true, id, message: already ? `Opening balance for ${name} corrected (${already.entryNumber} replaced).` : `Opening balance posted for ${name}.` };
  } catch (error) {
    return invalid(error);
  }
}

export async function postLedgerOpeningAction(
  id: string,
  _prev: MasterFormState,
  formData: FormData,
): Promise<MasterFormState> {
  try {
    const user = await requirePermission(PERMISSIONS.ACCOUNTING_POST);
    const data = ledgerOpeningSchema.parse(formDataToObject(formData));
    const result = await postAccountOpeningBalance({
      accountId: id,
      companyId: user.activeCompany.id,
      userId: user.id,
      amount: data.amount,
      asOf: data.asOf,
      currency: data.currency,
      rateToUsd: data.rateToUsd,
      rateLocalPerUsd: data.rateLocalPerUsd,
    });

    await transaction((tx) =>
      writeAudit(tx, {
        companyId: user.activeCompany.id,
        userId: user.id,
        action: 'LEDGER_OPENING_POSTED',
        entityType: 'Account',
        entityId: id,
        after: { amount: data.amount, currency: data.currency, kind: result.kind },
      }),
    );

    revalidatePath('/accounting/chart');
    revalidatePath('/reports/general-ledger');
    revalidatePath('/reports/trial-balance');
    revalidatePath('/finance/cash-bank');
    return { ok: true, id, message: 'Opening balance posted.' };
  } catch (error) {
    return invalid(error);
  }
}

// ---------------------------------------------------------------------------
// Status toggle, shared by every master
// ---------------------------------------------------------------------------

const STATUS_TARGETS = {
  customer: { permission: PERMISSIONS.CUSTOMERS_EDIT, path: '/customers', label: 'Customer' },
  vendor: { permission: PERMISSIONS.VENDORS_EDIT, path: '/vendors', label: 'Supplier' },
  coffeeItem: { permission: PERMISSIONS.ITEMS_EDIT, path: '/items', label: 'Coffee item' },
  warehouse: { permission: PERMISSIONS.WAREHOUSES_MANAGE, path: '/warehouses', label: 'Warehouse' },
  agent: { permission: PERMISSIONS.AGENTS_MANAGE, path: '/agents', label: 'Agent' },
  shippingLine: { permission: PERMISSIONS.SHIPPING_LINES_MANAGE, path: '/shipping-lines', label: 'Shipping line' },
  expenseCategory: {
    permission: PERMISSIONS.EXPENSE_CATEGORIES_MANAGE,
    path: '/expense-categories',
    label: 'Expense category',
  },
  cashBankAccount: { permission: PERMISSIONS.CASHBANK_MANAGE, path: '/finance/cash-bank', label: 'Account' },
  port: { permission: PERMISSIONS.PORTS_MANAGE, path: '/ports', label: 'Port' },
} as const;

/**
 * Remove a cash or bank account that was never used.
 *
 * A drawer with history cannot be deleted and should not be: its postings are
 * what the cash book and the ledger are made of, and removing it would leave
 * journal lines pointing at nothing. Those are deactivated instead, which
 * takes them out of every picker while the history stays readable.
 *
 * An account opened by mistake — wrong currency, wrong name, a duplicate —
 * has no history at all, and for that one deleting is the honest answer. Its
 * general ledger account goes with it, since opening the drawer is what
 * created it, unless something else has since posted to it.
 */
export async function deleteCashBankAccountAction(id: string): Promise<ActionResult<{ deleted: boolean }>> {
  return run(async () => {
    const user = await requirePermission(PERMISSIONS.CASHBANK_MANAGE);
    const companyId = user.activeCompany.id;

    const account = await prisma.cashBankAccount.findFirst({
      where: { id, companyId },
      select: { id: true, name: true, glAccountId: true, openingBalance: true },
    });
    if (!account) throw new NotFoundError('Cash/bank account');

    // Everything that could point at this drawer. Any one of them means it has
    // been used, and used accounts are deactivated rather than removed.
    const [lines, expenses, payments, receipts, cheques, reconciliations] = await Promise.all([
      prisma.journalLine.count({ where: { cashBankAccountId: id } }),
      prisma.expense.count({ where: { cashBankAccountId: id } }),
      prisma.payment.count({ where: { cashBankAccountId: id } }),
      prisma.receipt.count({ where: { cashBankAccountId: id } }),
      prisma.cheque.count({ where: { cashBankAccountId: id } }),
      prisma.bankReconciliation.count({ where: { cashBankAccountId: id } }),
    ]);
    const used = lines + expenses + payments + receipts + cheques + reconciliations;

    if (used > 0 || !dec(account.openingBalance).isZero()) {
      throw new ConflictError(
        `${account.name} has been used, so it cannot be deleted — money has moved through it and the ledger still refers to it. Set it to Inactive instead: it disappears from every list while the history stays readable.`,
      );
    }

    await transaction(async (tx) => {
      await tx.cashBankAccount.delete({ where: { id } });

      // The ledger account exists because this drawer was opened. It goes too,
      // unless something has posted to it or another drawer shares it.
      const [glLines, siblings] = await Promise.all([
        tx.journalLine.count({ where: { accountId: account.glAccountId } }),
        tx.cashBankAccount.count({ where: { glAccountId: account.glAccountId } }),
      ]);
      if (glLines === 0 && siblings === 0) {
        await tx.account.deleteMany({ where: { id: account.glAccountId, companyId } });
      }

      await writeAudit(tx, {
        companyId,
        userId: user.id,
        action: 'CASH_BANK_ACCOUNT_DELETED',
        entityType: 'CashBankAccount',
        entityId: id,
        before: { name: account.name },
      });
    });

    revalidatePath('/finance/cash-bank');
    revalidatePath('/accounting/chart');
    return { deleted: true };
  });
}

/**
 * What would be left pointing at nothing if this record were removed.
 *
 * A master that has never been used is a mistake somebody made typing —
 * a duplicate supplier, a warehouse that was never built — and deleting it
 * is the honest answer. One that has been used is part of what the documents
 * mean: removing it would leave an invoice whose customer is a blank. Those
 * are deactivated instead, which takes them out of every picker and leaves
 * the history readable.
 */
const MASTER_USES: Record<
  keyof typeof STATUS_TARGETS,
  (companyId: string, id: string) => Promise<Array<{ what: string; count: number }>>
> = {
  customer: async (companyId, id) => [
    { what: 'invoices', count: await prisma.salesInvoice.count({ where: { companyId, customerId: id } }) },
    { what: 'receipts', count: await prisma.receipt.count({ where: { companyId, customerId: id } }) },
    { what: 'postings', count: await prisma.journalLine.count({ where: { customerId: id } }) },
  ],
  vendor: async (companyId, id) => [
    { what: 'purchase orders', count: await prisma.purchaseContract.count({ where: { companyId, vendorId: id } }) },
    { what: 'payments', count: await prisma.payment.count({ where: { companyId, vendorId: id } }) },
    { what: 'costs', count: await prisma.expense.count({ where: { companyId, vendorId: id } }) },
    { what: 'postings', count: await prisma.journalLine.count({ where: { vendorId: id } }) },
  ],
  coffeeItem: async (companyId, id) => [
    { what: 'purchase order lines', count: await prisma.purchaseContractLine.count({ where: { itemId: id } }) },
    { what: 'batches', count: await prisma.batch.count({ where: { companyId, itemId: id } }) },
  ],
  warehouse: async (companyId, id) => [
    { what: 'stock balances', count: await prisma.inventoryBalance.count({ where: { companyId, warehouseId: id } }) },
    { what: 'stock movements', count: await prisma.inventoryTransaction.count({ where: { companyId, warehouseId: id } }) },
    { what: 'goods receipts', count: await prisma.goodsReceipt.count({ where: { companyId, warehouseId: id } }) },
  ],
  agent: async (companyId, id) => [
    { what: 'postings', count: await prisma.journalLine.count({ where: { agentId: id } }) },
    { what: 'receipts', count: await prisma.receipt.count({ where: { companyId, agentId: id } }) },
    { what: 'settlements', count: await prisma.agentSettlement.count({ where: { companyId, agentId: id } }) },
    { what: 'accounts in their name', count: await prisma.account.count({ where: { companyId, agentId: id } }) },
  ],
  shippingLine: async (companyId, id) => [
    { what: 'shipments', count: await prisma.shipment.count({ where: { companyId, shippingLineId: id } }) },
  ],
  expenseCategory: async (companyId, id) => [
    { what: 'costs', count: await prisma.expense.count({ where: { companyId, expenseCategoryId: id } }) },
  ],
  cashBankAccount: async (companyId, id) => [
    { what: 'postings', count: await prisma.journalLine.count({ where: { cashBankAccountId: id } }) },
  ],
  // A port is named on documents as text, so removing one leaves nothing
  // pointing at a blank; it is a list of places, and the list can be edited.
  port: async () => [],
};

/**
 * Delete a master record that has never been used.
 *
 * The client asked that everything be deletable, and everything that can be
 * deleted without leaving a document pointing at a blank now is. Where it
 * cannot, the answer says what is in the way and in how many places, rather
 * than refusing without explanation.
 */
export type MasterDeleteTarget = keyof typeof STATUS_TARGETS;

export async function deleteMasterAction(
  target: MasterDeleteTarget,
  id: string,
): Promise<ActionResult<undefined>> {
  try {
    const config = STATUS_TARGETS[target];
    const user = await requirePermission(config.permission);
    const companyId = user.activeCompany.id;

    const model = prisma[target] as unknown as {
      findFirst: (args: unknown) => Promise<Record<string, unknown> | null>;
      delete: (args: unknown) => Promise<unknown>;
    };
    const existing = await model.findFirst({ where: { id, companyId } });
    if (!existing) throw new NotFoundError(config.label);

    const uses = (await MASTER_USES[target](companyId, id)).filter((use) => use.count > 0);
    if (uses.length > 0) {
      const what = uses.map((use) => `${use.count} ${use.what}`).join(', ');
      throw new ConflictError(
        `This ${config.label.toLowerCase()} is used by ${what}, so deleting it would leave them pointing at nothing. ` +
          `Set it to Inactive instead: it disappears from every list while the history stays readable.`,
      );
    }

    await transaction(async (tx) => {
      await writeAudit(tx, {
        companyId,
        userId: user.id,
        action: `${config.label.toUpperCase().replace(/ /g, '_')}_DELETED`,
        entityType: config.label.replace(/ /g, ''),
        entityId: id,
        before: existing,
      });
    });
    await model.delete({ where: { id } });

    revalidatePath(config.path);
    return { ok: true, data: undefined };
  } catch (error) {
    return fail(error);
  }
}

export async function toggleMasterStatusAction(
  target: keyof typeof STATUS_TARGETS,
  id: string,
  status: 'ACTIVE' | 'INACTIVE',
): Promise<ActionResult<undefined>> {
  try {
    const config = STATUS_TARGETS[target];
    const user = await requirePermission(config.permission);
    const companyId = user.activeCompany.id;

    const model = prisma[target] as unknown as {
      findFirst: (args: unknown) => Promise<{ id: string } | null>;
      update: (args: unknown) => Promise<unknown>;
    };

    const scoped = target === 'customer' && agentScope(user) ? { agentId: agentScope(user) } : {};
    const existing = await model.findFirst({ where: { id, companyId, ...scoped }, select: { id: true } });
    if (!existing) throw new NotFoundError(config.label);

    await model.update({ where: { id }, data: { status } });

    await transaction((tx) =>
      writeAudit(tx, {
        companyId,
        userId: user.id,
        action: status === 'ACTIVE' ? 'MASTER_REACTIVATED' : 'MASTER_DEACTIVATED',
        entityType: config.label.replace(/ /g, ''),
        entityId: id,
        after: { status },
      }),
    );

    revalidatePath(config.path);
    return { ok: true, data: undefined };
  } catch (error) {
    return fail(error);
  }
}
