/**
 * Central catalogue of permissions, roles, statuses and accounting metadata for
 * the FID coffee trading platform.
 *
 * Permission codes are the single source of truth for authorisation. They are
 * seeded into the `permissions` table and referenced by both the server guards
 * and the navigation. Never invent a permission string inline.
 */

export const PERMISSIONS = {
  DASHBOARD_VIEW: 'dashboard.view',

  // --- Masters -------------------------------------------------------------
  CUSTOMERS_VIEW: 'customers.view',
  CUSTOMERS_CREATE: 'customers.create',
  CUSTOMERS_EDIT: 'customers.edit',
  CUSTOMERS_DELETE: 'customers.delete',

  VENDORS_VIEW: 'vendors.view',
  VENDORS_CREATE: 'vendors.create',
  VENDORS_EDIT: 'vendors.edit',
  VENDORS_DELETE: 'vendors.delete',

  AGENTS_VIEW: 'agents.view',
  AGENTS_MANAGE: 'agents.manage',

  ITEMS_VIEW: 'items.view',
  ITEMS_CREATE: 'items.create',
  ITEMS_EDIT: 'items.edit',
  ITEMS_DELETE: 'items.delete',

  WAREHOUSES_VIEW: 'warehouses.view',
  WAREHOUSES_MANAGE: 'warehouses.manage',

  SHIPPING_LINES_VIEW: 'shippinglines.view',
  SHIPPING_LINES_MANAGE: 'shippinglines.manage',

  PORTS_VIEW: 'ports.view',
  PORTS_MANAGE: 'ports.manage',

  EXPENSE_CATEGORIES_VIEW: 'expensecategories.view',
  EXPENSE_CATEGORIES_MANAGE: 'expensecategories.manage',

  // --- Purchasing ----------------------------------------------------------
  PURCHASES_VIEW: 'purchases.view',
  PURCHASES_CREATE: 'purchases.create',
  PURCHASES_EDIT: 'purchases.edit',
  PURCHASES_DELETE: 'purchases.delete',
  /** Approve == post to the ledgers. */
  PURCHASES_APPROVE: 'purchases.approve',
  PURCHASES_REVERSE: 'purchases.reverse',
  /** Gates every display of unit purchase cost and landed cost. */
  PURCHASE_COST_VIEW: 'purchases.cost.view',

  // --- Sales ---------------------------------------------------------------
  SALES_VIEW: 'sales.view',
  SALES_CREATE: 'sales.create',
  SALES_EDIT: 'sales.edit',
  SALES_DELETE: 'sales.delete',
  SALES_APPROVE: 'sales.approve',
  SALES_REVERSE: 'sales.reverse',

  // --- Logistics -----------------------------------------------------------
  SHIPMENTS_VIEW: 'shipments.view',
  SHIPMENTS_UPDATE: 'shipments.update',
  CONTAINERS_MANAGE: 'containers.manage',

  // --- Inventory -----------------------------------------------------------
  INVENTORY_VIEW: 'inventory.view',
  INVENTORY_ADJUST: 'inventory.adjust',
  INVENTORY_TRANSFER: 'inventory.transfer',
  /** Explicit, audited override that permits stock to go negative. */
  INVENTORY_NEGATIVE_OVERRIDE: 'inventory.negative.override',

  // --- Cash cycle ----------------------------------------------------------
  RECEIPTS_VIEW: 'receipts.view',
  RECEIPTS_CREATE: 'receipts.create',
  RECEIPTS_POST: 'receipts.post',
  RECEIPTS_DELETE: 'receipts.delete',

  PAYMENTS_VIEW: 'payments.view',
  PAYMENTS_CREATE: 'payments.create',
  PAYMENTS_POST: 'payments.post',
  PAYMENTS_DELETE: 'payments.delete',

  EXPENSES_VIEW: 'expenses.view',
  EXPENSES_CREATE: 'expenses.create',
  EXPENSES_POST: 'expenses.post',
  EXPENSES_DELETE: 'expenses.delete',

  CHEQUES_VIEW: 'cheques.view',
  CHEQUES_CREATE: 'cheques.create',
  CHEQUES_UPDATE_STATUS: 'cheques.status.update',

  CASHBANK_VIEW: 'cashbank.view',
  CASHBANK_MANAGE: 'cashbank.manage',

  LEDGERS_VIEW: 'ledgers.view',
  RECEIVABLES_VIEW: 'receivables.view',
  PAYABLES_VIEW: 'payables.view',

  // --- Accounting and insight ----------------------------------------------
  ACCOUNTING_VIEW: 'accounting.view',
  ACCOUNTING_POST: 'accounting.post',
  /** Closing a period freezes it for everyone; reopening is equally serious. */
  PERIODS_CLOSE: 'accounting.periods.close',
  /** Gates gross margin, net profit, landed cost and shipment profitability. */
  PROFITS_VIEW: 'profits.view',
  REPORTS_VIEW: 'reports.view',
  REPORTS_EXPORT: 'reports.export',

  ATTACHMENTS_VIEW: 'attachments.view',
  ATTACHMENTS_MANAGE: 'attachments.manage',

  // --- Credits, counts and reconciliation ----------------------------------
  CREDIT_NOTES_VIEW: 'creditnotes.view',
  CREDIT_NOTES_CREATE: 'creditnotes.create',
  CREDIT_NOTES_POST: 'creditnotes.post',
  STOCK_COUNT_VIEW: 'stockcount.view',
  STOCK_COUNT_MANAGE: 'stockcount.manage',
  STOCK_COUNT_POST: 'stockcount.post',
  BANK_RECONCILE: 'bank.reconcile',
  BACKUP_MANAGE: 'backup.manage',

  // --- Administration ------------------------------------------------------
  USERS_MANAGE: 'users.manage',
  ROLES_MANAGE: 'roles.manage',
  COMPANIES_MANAGE: 'companies.manage',
  AUDIT_VIEW: 'audit.view',
  SETTINGS_MANAGE: 'settings.manage',
} as const;

export type PermissionCode = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];

export const PERMISSION_DESCRIPTIONS: Record<PermissionCode, { module: string; description: string }> = {
  [PERMISSIONS.DASHBOARD_VIEW]: { module: 'Dashboard', description: 'View the management dashboard' },

  [PERMISSIONS.CUSTOMERS_VIEW]: { module: 'Masters', description: 'View customers' },
  [PERMISSIONS.CUSTOMERS_CREATE]: { module: 'Masters', description: 'Create customers' },
  [PERMISSIONS.CUSTOMERS_EDIT]: { module: 'Masters', description: 'Edit customers' },
  [PERMISSIONS.CUSTOMERS_DELETE]: { module: 'Masters', description: 'Deactivate customers' },

  [PERMISSIONS.VENDORS_VIEW]: { module: 'Masters', description: 'View suppliers' },
  [PERMISSIONS.VENDORS_CREATE]: { module: 'Masters', description: 'Create suppliers' },
  [PERMISSIONS.VENDORS_EDIT]: { module: 'Masters', description: 'Edit suppliers' },
  [PERMISSIONS.VENDORS_DELETE]: { module: 'Masters', description: 'Deactivate suppliers' },

  [PERMISSIONS.AGENTS_VIEW]: { module: 'Masters', description: 'View clearing and commission agents' },
  [PERMISSIONS.AGENTS_MANAGE]: { module: 'Masters', description: 'Create and edit agents' },

  [PERMISSIONS.ITEMS_VIEW]: { module: 'Masters', description: 'View the coffee item master' },
  [PERMISSIONS.ITEMS_CREATE]: { module: 'Masters', description: 'Create coffee items' },
  [PERMISSIONS.ITEMS_EDIT]: { module: 'Masters', description: 'Edit coffee items' },
  [PERMISSIONS.ITEMS_DELETE]: { module: 'Masters', description: 'Deactivate coffee items' },

  [PERMISSIONS.WAREHOUSES_VIEW]: { module: 'Masters', description: 'View warehouses' },
  [PERMISSIONS.WAREHOUSES_MANAGE]: { module: 'Masters', description: 'Create and edit warehouses' },

  [PERMISSIONS.SHIPPING_LINES_VIEW]: { module: 'Masters', description: 'View shipping lines' },
  [PERMISSIONS.SHIPPING_LINES_MANAGE]: { module: 'Masters', description: 'Create and edit shipping lines' },
  [PERMISSIONS.PORTS_VIEW]: { module: 'Masters', description: 'View ports' },
  [PERMISSIONS.PORTS_MANAGE]: { module: 'Masters', description: 'Create and edit ports' },

  [PERMISSIONS.EXPENSE_CATEGORIES_VIEW]: { module: 'Masters', description: 'View expense categories' },
  [PERMISSIONS.EXPENSE_CATEGORIES_MANAGE]: { module: 'Masters', description: 'Create and edit expense categories' },

  [PERMISSIONS.PURCHASES_VIEW]: { module: 'Purchasing', description: 'View purchase contracts' },
  [PERMISSIONS.PURCHASES_CREATE]: { module: 'Purchasing', description: 'Create draft purchase contracts' },
  [PERMISSIONS.PURCHASES_EDIT]: { module: 'Purchasing', description: 'Edit draft purchase contracts' },
  [PERMISSIONS.PURCHASES_DELETE]: { module: 'Purchasing', description: 'Delete draft purchase contracts' },
  [PERMISSIONS.PURCHASES_APPROVE]: { module: 'Purchasing', description: 'Approve and post purchase contracts' },
  [PERMISSIONS.PURCHASES_REVERSE]: { module: 'Purchasing', description: 'Reverse posted purchase contracts' },
  [PERMISSIONS.PURCHASE_COST_VIEW]: { module: 'Purchasing', description: 'View purchase cost and landed cost figures' },

  [PERMISSIONS.SALES_VIEW]: { module: 'Sales', description: 'View sales invoices' },
  [PERMISSIONS.SALES_CREATE]: { module: 'Sales', description: 'Create draft sales invoices' },
  [PERMISSIONS.SALES_EDIT]: { module: 'Sales', description: 'Edit saved sales invoices' },
  [PERMISSIONS.SALES_DELETE]: { module: 'Sales', description: 'Delete sales invoices' },
  [PERMISSIONS.SALES_APPROVE]: { module: 'Sales', description: 'Approve and post sales invoices' },
  [PERMISSIONS.SALES_REVERSE]: { module: 'Sales', description: 'Reverse posted sales invoices' },

  [PERMISSIONS.SHIPMENTS_VIEW]: { module: 'Logistics', description: 'View shipments and the loading sheet' },
  [PERMISSIONS.SHIPMENTS_UPDATE]: { module: 'Logistics', description: 'Update shipment and document status' },
  [PERMISSIONS.CONTAINERS_MANAGE]: { module: 'Logistics', description: 'Create and edit containers' },

  [PERMISSIONS.INVENTORY_VIEW]: { module: 'Inventory', description: 'View stock and stock movements' },
  [PERMISSIONS.INVENTORY_ADJUST]: { module: 'Inventory', description: 'Post inventory adjustments' },
  [PERMISSIONS.INVENTORY_TRANSFER]: { module: 'Inventory', description: 'Transfer stock between warehouses' },
  [PERMISSIONS.INVENTORY_NEGATIVE_OVERRIDE]: {
    module: 'Inventory',
    description: 'Override the block on negative stock (audited)',
  },

  [PERMISSIONS.RECEIPTS_VIEW]: { module: 'Finance', description: 'View customer receipts' },
  [PERMISSIONS.RECEIPTS_CREATE]: { module: 'Finance', description: 'Create draft receipts' },
  [PERMISSIONS.RECEIPTS_POST]: { module: 'Finance', description: 'Post and reverse receipts' },
  [PERMISSIONS.RECEIPTS_DELETE]: { module: 'Finance', description: 'Delete draft receipts' },

  [PERMISSIONS.PAYMENTS_VIEW]: { module: 'Finance', description: 'View supplier payments' },
  [PERMISSIONS.PAYMENTS_CREATE]: { module: 'Finance', description: 'Create draft payments' },
  [PERMISSIONS.PAYMENTS_POST]: { module: 'Finance', description: 'Post and reverse payments' },
  [PERMISSIONS.PAYMENTS_DELETE]: { module: 'Finance', description: 'Delete draft payments' },

  [PERMISSIONS.EXPENSES_VIEW]: { module: 'Finance', description: 'View expenses and job costs' },
  [PERMISSIONS.EXPENSES_CREATE]: { module: 'Finance', description: 'Create draft expenses' },
  [PERMISSIONS.EXPENSES_POST]: { module: 'Finance', description: 'Post and reverse expenses' },
  [PERMISSIONS.EXPENSES_DELETE]: { module: 'Finance', description: 'Delete draft expenses' },

  [PERMISSIONS.CHEQUES_VIEW]: { module: 'Finance', description: 'View the cheque register' },
  [PERMISSIONS.CHEQUES_CREATE]: { module: 'Finance', description: 'Record cheques' },
  [PERMISSIONS.CHEQUES_UPDATE_STATUS]: {
    module: 'Finance',
    description: 'Deposit, clear, bounce or cancel a cheque',
  },

  [PERMISSIONS.CASHBANK_VIEW]: { module: 'Finance', description: 'View cash and bank positions' },
  [PERMISSIONS.CASHBANK_MANAGE]: { module: 'Finance', description: 'Create and edit cash/bank accounts' },

  [PERMISSIONS.LEDGERS_VIEW]: { module: 'Finance', description: 'View customer and supplier ledgers' },
  [PERMISSIONS.RECEIVABLES_VIEW]: { module: 'Finance', description: 'View receivables and ageing' },
  [PERMISSIONS.PAYABLES_VIEW]: { module: 'Finance', description: 'View payables and ageing' },

  [PERMISSIONS.ACCOUNTING_VIEW]: { module: 'Accounting', description: 'View journals, ledgers and statements' },
  [PERMISSIONS.ACCOUNTING_POST]: { module: 'Accounting', description: 'Post manual journal vouchers' },
  [PERMISSIONS.PERIODS_CLOSE]: { module: 'Accounting', description: 'Close and reopen accounting periods' },

  [PERMISSIONS.PROFITS_VIEW]: { module: 'Management', description: 'View margin, net profit and profitability' },
  [PERMISSIONS.REPORTS_VIEW]: { module: 'Management', description: 'Run reports' },
  [PERMISSIONS.REPORTS_EXPORT]: { module: 'Management', description: 'Export reports and lists' },

  [PERMISSIONS.ATTACHMENTS_VIEW]: { module: 'Documents', description: 'View document attachments' },
  [PERMISSIONS.ATTACHMENTS_MANAGE]: { module: 'Documents', description: 'Upload and remove attachments' },

  [PERMISSIONS.CREDIT_NOTES_VIEW]: { module: 'Credits', description: 'View credit notes' },
  [PERMISSIONS.CREDIT_NOTES_CREATE]: { module: 'Credits', description: 'Raise credit notes' },
  [PERMISSIONS.CREDIT_NOTES_POST]: { module: 'Credits', description: 'Post and reverse credit notes' },
  [PERMISSIONS.STOCK_COUNT_VIEW]: { module: 'Inventory', description: 'View stock counts' },
  [PERMISSIONS.STOCK_COUNT_MANAGE]: { module: 'Inventory', description: 'Start a count and record quantities' },
  [PERMISSIONS.STOCK_COUNT_POST]: { module: 'Inventory', description: 'Post a stock count and its adjustments' },
  [PERMISSIONS.BANK_RECONCILE]: { module: 'Finance', description: 'Reconcile a bank account to a statement' },
  [PERMISSIONS.BACKUP_MANAGE]: { module: 'Administration', description: 'Take backups and view backup history' },

  [PERMISSIONS.USERS_MANAGE]: { module: 'Administration', description: 'Create users and assign roles/companies' },
  [PERMISSIONS.ROLES_MANAGE]: { module: 'Administration', description: 'Create roles and grant permissions' },
  [PERMISSIONS.COMPANIES_MANAGE]: { module: 'Administration', description: 'Create and edit companies' },
  [PERMISSIONS.AUDIT_VIEW]: { module: 'Administration', description: 'View the audit trail' },
  [PERMISSIONS.SETTINGS_MANAGE]: { module: 'Administration', description: 'Change application settings' },
};

export const ALL_PERMISSIONS = Object.values(PERMISSIONS) as PermissionCode[];

const P = PERMISSIONS;

/** Everything a read-only viewer may see, excluding cost and profit. */
const VIEW_ONLY: PermissionCode[] = [
  P.DASHBOARD_VIEW,
  P.CUSTOMERS_VIEW,
  P.VENDORS_VIEW,
  P.AGENTS_VIEW,
  P.ITEMS_VIEW,
  P.WAREHOUSES_VIEW,
  P.SHIPPING_LINES_VIEW,
  P.PORTS_VIEW,
  P.EXPENSE_CATEGORIES_VIEW,
  P.PURCHASES_VIEW,
  P.SALES_VIEW,
  P.SHIPMENTS_VIEW,
  P.INVENTORY_VIEW,
  P.RECEIPTS_VIEW,
  P.PAYMENTS_VIEW,
  P.EXPENSES_VIEW,
  P.CHEQUES_VIEW,
  P.CASHBANK_VIEW,
  P.LEDGERS_VIEW,
  P.RECEIVABLES_VIEW,
  P.PAYABLES_VIEW,
  P.REPORTS_VIEW,
  P.ATTACHMENTS_VIEW,
];

export const SYSTEM_ROLES: Array<{
  code: string;
  name: string;
  description: string;
  permissions: PermissionCode[];
}> = [
  {
    code: 'SUPER_ADMIN',
    name: 'Super Admin',
    description: 'Unrestricted access to every company and every function.',
    permissions: ALL_PERMISSIONS,
  },
  {
    code: 'COMPANY_ADMIN',
    name: 'Company Admin',
    description: 'Full operational and financial control within assigned companies.',
    permissions: ALL_PERMISSIONS.filter((p) => p !== P.COMPANIES_MANAGE),
  },
  {
    code: 'MANAGER',
    name: 'Manager',
    description: 'Approves trading documents and sees full profitability, but does not administer the system.',
    permissions: [
      P.STOCK_COUNT_VIEW,
      P.STOCK_COUNT_POST,
      P.CREDIT_NOTES_VIEW,
      ...VIEW_ONLY,
      P.PURCHASE_COST_VIEW,
      P.PROFITS_VIEW,
      P.ACCOUNTING_VIEW,
      P.REPORTS_EXPORT,
      P.PURCHASES_APPROVE,
      P.SALES_APPROVE,
      P.PURCHASES_REVERSE,
      P.SALES_REVERSE,
      P.SALES_DELETE,
      P.SHIPMENTS_UPDATE,
      P.AUDIT_VIEW,
    ],
  },
  {
    code: 'ACCOUNTS',
    name: 'Accounts',
    description: 'Runs the finance function: receipts, payments, cheques, expenses, ledgers and accounting.',
    permissions: [
      ...VIEW_ONLY,
      P.PERIODS_CLOSE,
      P.CREDIT_NOTES_VIEW,
      P.CREDIT_NOTES_CREATE,
      P.CREDIT_NOTES_POST,
      P.BANK_RECONCILE,
      P.STOCK_COUNT_VIEW,
      P.PURCHASE_COST_VIEW,
      P.RECEIPTS_CREATE,
      P.RECEIPTS_POST,
      P.RECEIPTS_DELETE,
      P.PAYMENTS_CREATE,
      P.PAYMENTS_POST,
      P.PAYMENTS_DELETE,
      P.EXPENSES_CREATE,
      P.EXPENSES_POST,
      P.EXPENSES_DELETE,
      P.CHEQUES_CREATE,
      P.CHEQUES_UPDATE_STATUS,
      P.EXPENSE_CATEGORIES_MANAGE,
      P.CASHBANK_MANAGE,
      P.ACCOUNTING_VIEW,
      P.ACCOUNTING_POST,
      P.PROFITS_VIEW,
      P.REPORTS_EXPORT,
      P.ATTACHMENTS_MANAGE,
    ],
  },
  {
    code: 'SALES',
    name: 'Sales',
    description: 'Sells coffee and manages customers. Cannot see purchase cost or profit.',
    permissions: [
      P.DASHBOARD_VIEW,
      P.CUSTOMERS_VIEW,
      P.CUSTOMERS_CREATE,
      P.CUSTOMERS_EDIT,
      P.ITEMS_VIEW,
      P.WAREHOUSES_VIEW,
      P.SALES_VIEW,
      P.SALES_CREATE,
      P.SALES_EDIT,
      P.SALES_APPROVE,
      P.SALES_DELETE,
      P.SALES_REVERSE,
      P.SHIPMENTS_VIEW,
      P.INVENTORY_VIEW,
      P.RECEIVABLES_VIEW,
      P.RECEIPTS_VIEW,
      P.LEDGERS_VIEW,
      P.REPORTS_VIEW,
      P.REPORTS_EXPORT,
      P.ATTACHMENTS_VIEW,
    ],
  },
  {
    code: 'PURCHASE',
    name: 'Purchase',
    description: 'Raises purchase contracts and manages suppliers and the coffee master.',
    permissions: [
      P.DASHBOARD_VIEW,
      P.VENDORS_VIEW,
      P.VENDORS_CREATE,
      P.VENDORS_EDIT,
      P.AGENTS_VIEW,
      P.ITEMS_VIEW,
      P.ITEMS_CREATE,
      P.ITEMS_EDIT,
      P.WAREHOUSES_VIEW,
      P.PURCHASES_VIEW,
      P.PURCHASES_CREATE,
      P.PURCHASES_EDIT,
      P.PURCHASES_APPROVE,
      P.PURCHASE_COST_VIEW,
      P.SHIPMENTS_VIEW,
      P.INVENTORY_VIEW,
      P.PAYABLES_VIEW,
      P.REPORTS_VIEW,
      P.REPORTS_EXPORT,
      P.ATTACHMENTS_MANAGE,
      P.ATTACHMENTS_VIEW,
    ],
  },
  {
    code: 'WAREHOUSE',
    name: 'Warehouse',
    description: 'Maintains stock accuracy, transfers and adjustments.',
    permissions: [
      P.STOCK_COUNT_VIEW,
      P.STOCK_COUNT_MANAGE,
      P.DASHBOARD_VIEW,
      P.ITEMS_VIEW,
      P.WAREHOUSES_VIEW,
      P.SHIPMENTS_VIEW,
      P.INVENTORY_VIEW,
      P.INVENTORY_ADJUST,
      P.INVENTORY_TRANSFER,
      P.REPORTS_VIEW,
      P.ATTACHMENTS_VIEW,
    ],
  },
  {
    code: 'LOGISTICS',
    name: 'Shipment / Logistics',
    description: 'Drives loading, booking, bills of lading, ETA and clearance.',
    permissions: [
      P.DASHBOARD_VIEW,
      P.CUSTOMERS_VIEW,
      P.VENDORS_VIEW,
      P.AGENTS_VIEW,
      P.ITEMS_VIEW,
      P.WAREHOUSES_VIEW,
      P.SHIPPING_LINES_VIEW,
  P.PORTS_VIEW,
      P.SHIPPING_LINES_MANAGE,
      P.PORTS_MANAGE,
      P.PURCHASES_VIEW,
      P.SALES_VIEW,
      P.SHIPMENTS_VIEW,
      P.SHIPMENTS_UPDATE,
      P.CONTAINERS_MANAGE,
      P.INVENTORY_VIEW,
      P.EXPENSES_VIEW,
      P.EXPENSES_CREATE,
      P.REPORTS_VIEW,
      P.REPORTS_EXPORT,
      P.ATTACHMENTS_MANAGE,
      P.ATTACHMENTS_VIEW,
    ],
  },
  {
    code: 'DATA_ENTRY',
    name: 'Data Entry',
    description:
      'Types documents into the system and nothing else. Can raise every kind of draft, but cannot post one, cannot see cost or margin, and cannot reach anything administrative.',
    permissions: [
      // --- What they need to work ---------------------------------------
      P.DASHBOARD_VIEW,
      P.CUSTOMERS_VIEW,
      P.CUSTOMERS_CREATE,
      P.CUSTOMERS_EDIT,
      P.VENDORS_VIEW,
      P.VENDORS_CREATE,
      P.VENDORS_EDIT,
      P.AGENTS_VIEW,
      P.ITEMS_VIEW,
      P.ITEMS_CREATE,
      P.ITEMS_EDIT,
      P.WAREHOUSES_VIEW,
      P.SHIPPING_LINES_VIEW,
  P.PORTS_VIEW,
      P.EXPENSE_CATEGORIES_VIEW,

      // Every document can be *raised*. None can be approved or posted:
      // that is a second pair of eyes, and it is the whole point of the role.
      P.PURCHASES_VIEW,
      P.PURCHASES_CREATE,
      P.PURCHASES_EDIT,
      P.SALES_VIEW,
      P.SALES_CREATE,
      P.SALES_EDIT,
      P.RECEIPTS_VIEW,
      P.RECEIPTS_CREATE,
      P.PAYMENTS_VIEW,
      P.PAYMENTS_CREATE,
      P.EXPENSES_VIEW,
      P.EXPENSES_CREATE,
      P.CHEQUES_VIEW,
      P.CHEQUES_CREATE,
      P.CREDIT_NOTES_VIEW,
      P.CREDIT_NOTES_CREATE,

      // Enough of the operational picture to enter a document correctly.
      P.SHIPMENTS_VIEW,
      P.SHIPMENTS_UPDATE,
      P.INVENTORY_VIEW,
      P.STOCK_COUNT_VIEW,
      P.STOCK_COUNT_MANAGE,
      P.CASHBANK_VIEW,
      P.RECEIVABLES_VIEW,
      P.PAYABLES_VIEW,
      P.REPORTS_VIEW,
      P.ATTACHMENTS_VIEW,
      P.ATTACHMENTS_MANAGE,

      // --- Deliberately absent ------------------------------------------
      // Every *_APPROVE, *_POST, *_REVERSE and *_DELETE: a person who types a
      // document must not also be the one who commits it to the ledger.
      //
      // PURCHASE_COST_VIEW and PROFITS_VIEW: what the coffee cost and what it
      // earned are the owner's business, and a data-entry operator has no
      // reason to see either.
      //
      // ACCOUNTING_VIEW, ACCOUNTING_POST, PERIODS_CLOSE, BANK_RECONCILE,
      // LEDGERS_VIEW: the books themselves.
      //
      // INVENTORY_ADJUST, INVENTORY_TRANSFER, INVENTORY_NEGATIVE_OVERRIDE:
      // moving or writing off stock without a counted sheet behind it.
      //
      // USERS_MANAGE, ROLES_MANAGE, COMPANIES_MANAGE, SETTINGS_MANAGE,
      // AUDIT_VIEW, BACKUP_MANAGE: administration.
    ],
  },
  {
    code: 'STAFF',
    name: 'Staff',
    description: 'General staff: can view operational data and raise drafts, but cannot post.',
    permissions: [
      P.DASHBOARD_VIEW,
      P.CUSTOMERS_VIEW,
      P.VENDORS_VIEW,
      P.ITEMS_VIEW,
      P.WAREHOUSES_VIEW,
      P.PURCHASES_VIEW,
      P.SALES_VIEW,
      P.SALES_CREATE,
      P.SHIPMENTS_VIEW,
      P.INVENTORY_VIEW,
      P.EXPENSES_VIEW,
      P.EXPENSES_CREATE,
      P.ATTACHMENTS_VIEW,
    ],
  },
  {
    code: 'AGENT',
    name: 'Agent',
    description:
      'An agent signing in for himself: his own customers, invoices and collections, his own ledger and his assigned warehouse. Nothing company-wide, no accounting, no settings. Linked to his agent record on the user page.',
    permissions: [
      P.DASHBOARD_VIEW,
      P.SALES_VIEW,
      P.SALES_CREATE,
      P.SALES_EDIT,
      P.CUSTOMERS_VIEW,
      P.CUSTOMERS_CREATE,
      P.CUSTOMERS_EDIT,
      P.RECEIPTS_VIEW,
      P.RECEIPTS_CREATE,
      P.PAYMENTS_VIEW,
      P.PAYMENTS_CREATE,
      P.SHIPMENTS_VIEW,
      P.INVENTORY_VIEW,
      P.WAREHOUSES_VIEW,
      P.AGENTS_VIEW,
      // Deliberately absent: every *_DELETE, *_POST, *_APPROVE and *_REVERSE,
      // the books, the reports, costs and margins, and administration. The
      // owner ticks any of them on for one person on that user's page.
    ],
  },
  {
    code: 'READ_ONLY',
    name: 'Read Only',
    description: 'Sees everything operational including profitability, but cannot change anything.',
    permissions: [...VIEW_ONLY, P.PURCHASE_COST_VIEW, P.PROFITS_VIEW, P.ACCOUNTING_VIEW, P.REPORTS_EXPORT],
  },
];

// ---------------------------------------------------------------------------
// Status metadata used by badges across the UI
// ---------------------------------------------------------------------------

export type BadgeTone = 'neutral' | 'info' | 'progress' | 'success' | 'warning' | 'danger';

export const SHIPMENT_STATUS_META: Record<string, { label: string; tone: BadgeTone }> = {
  // "Pending Loading", not "Contract Created". The loading sheet is read to
  // find out what has shipped, and the honest answer for a new consignment is
  // that it has not — which is what the reader needs to know, whereas the
  // internal event that created the record is not.
  CONTRACT_CREATED: { label: 'Not loaded yet', tone: 'neutral' },
  AWAITING_LOADING: { label: 'Not loaded yet', tone: 'neutral' },
  LOADED: { label: 'Loaded', tone: 'info' },
  IN_TRANSIT: { label: 'In Transit', tone: 'progress' },
  ARRIVED: { label: 'Arrived', tone: 'info' },
  CUSTOMS_CLEARING: { label: 'Customs / Clearing', tone: 'progress' },
  CLEARED: { label: 'Cleared', tone: 'info' },
  DELIVERED: { label: 'Delivered', tone: 'success' },
  CLOSED: { label: 'Closed', tone: 'neutral' },
};

/**
 * Where the shipping documents are.
 *
 * The client named the states they actually use — draft, pending, approval,
 * documents with the supplier — and the labels here say those words. The
 * stored values are unchanged: "Draft Pending" and "Draft Received" read as
 * two kinds of draft when they mean the draft has not arrived and the draft
 * has, so they are now written as what the person is waiting for.
 *
 * The list is the life of a set of originals, in order: the supplier drafts
 * them, FID checks them, they are approved, they travel, and they end up with
 * whoever needs them to release the coffee.
 */
/**
 * Where the shipping documents are, in the six words the client asked for.
 *
 * The stored values are the workflow's own and are not renamed; each of the
 * six is one of them. The last three are positions earlier screens offered:
 * an old record still reads correctly, but they are no longer offered.
 */
export const DOCUMENT_STATUS_META: Record<string, { label: string; tone: BadgeTone }> = {
  DRAFT_PENDING: { label: 'Not Started', tone: 'neutral' },
  ORIGINALS_WITH_SUPPLIER: { label: 'Pending', tone: 'warning' },
  UNDER_APPROVAL: { label: 'In Progress', tone: 'progress' },
  APPROVED: { label: 'Prepared', tone: 'info' },
  DRAFT_RECEIVED: { label: 'Received', tone: 'info' },
  COMPLETED: { label: 'Complete', tone: 'success' },
  DISPATCHED: { label: 'Sent', tone: 'progress' },
  WITH_BANK: { label: 'With Bank', tone: 'progress' },
  WITH_CUSTOMER: { label: 'With Customer', tone: 'info' },
};

/** The positions offered when the documents move, in order. */
export const DOCUMENT_STATUS_CHOICES = ['DRAFT_PENDING', 'ORIGINALS_WITH_SUPPLIER', 'UNDER_APPROVAL', 'APPROVED', 'DRAFT_RECEIVED', 'COMPLETED'] as const;

/** What each position answers — "have the documents been prepared?" — so no one has to guess. */
export const DOCUMENT_STATUS_HINT: Record<string, string> = {
  DRAFT_PENDING: 'Nothing done on the documents yet',
  ORIGINALS_WITH_SUPPLIER: 'Waiting for the documents to come',
  UNDER_APPROVAL: 'Being prepared or checked',
  APPROVED: 'Prepared and approved, not yet received',
  DRAFT_RECEIVED: 'The documents have been received',
  COMPLETED: 'All documents complete',
  DISPATCHED: 'Sent on',
  WITH_BANK: 'With the bank',
  WITH_CUSTOMER: 'With the customer',
};

/** The positions to offer: the six, plus the record's own if it is an older one, so it still shows. */
export function documentStatusOptions(current?: string | null): string[] {
  const choices: string[] = [...DOCUMENT_STATUS_CHOICES];
  return current && !choices.includes(current) ? [...choices, current] : choices;
}

export const TRANSACTION_STATUS_META: Record<string, { label: string; tone: BadgeTone }> = {
  DRAFT: { label: 'Draft', tone: 'neutral' },
  POSTED: { label: 'Posted', tone: 'success' },
  // A posted document that was taken back. The ledger keeps the original
  // entry and its mirror so the books stay whole; to the person using the
  // application the document is simply gone, and that is the word for it.
  REVERSED: { label: 'Deleted', tone: 'danger' },
  CANCELLED: { label: 'Deleted', tone: 'danger' },
};

/**
 * The statuses a document list shows.
 *
 * A reversed or cancelled document stays in the database — its journal and
 * the mirror that undid it are what keep the books balanced, and the audit
 * log records who did it and why — but it is not part of the day's work and
 * does not belong on any operational screen, total or ledger.
 */
export const VISIBLE_DOCUMENT_STATUSES = ['DRAFT', 'POSTED'] as const;

export const SETTLEMENT_STATUS_META: Record<string, { label: string; tone: BadgeTone }> = {
  UNPAID: { label: 'Unpaid', tone: 'danger' },
  PARTIAL: { label: 'Partially Paid', tone: 'warning' },
  PAID: { label: 'Paid', tone: 'success' },
};

export const CHEQUE_STATUS_META: Record<string, { label: string; tone: BadgeTone }> = {
  RECEIVED: { label: 'Received', tone: 'info' },
  DEPOSITED: { label: 'Deposited', tone: 'progress' },
  CLEARED: { label: 'Cleared', tone: 'success' },
  BOUNCED: { label: 'Bounced', tone: 'danger' },
  CANCELLED: { label: 'Cancelled', tone: 'neutral' },
};

export const COFFEE_TYPE_LABELS: Record<string, string> = {
  ARABICA: 'Arabica',
  ROBUSTA: 'Robusta',
  BLEND: 'Blend',
};

export const COFFEE_PROCESS_LABELS: Record<string, string> = {
  WASHED: 'Washed',
  NATURAL: 'Natural',
  HONEY: 'Honey',
  WET_HULLED: 'Wet Hulled',
  ANAEROBIC: 'Anaerobic',
  OTHER: 'Other',
};

export const PACKAGING_LABELS: Record<string, string> = {
  JUTE_BAG: 'Jute Bag',
  GRAINPRO: 'GrainPro',
  VACUUM_PACK: 'Vacuum Pack',
  BULK: 'Bulk',
  OTHER: 'Other',
};

export const CONTAINER_TYPE_LABELS: Record<string, string> = {
  FT20: "20' Dry",
  FT40: "40' Dry",
  FT40HC: "40' High Cube",
  LCL: 'LCL',
  BULK: 'Break Bulk',
};

export const PAYMENT_METHOD_LABELS: Record<string, string> = {
  CASH: 'Cash',
  BANK_TRANSFER: 'Bank Transfer',
  CHEQUE: 'Cheque',
  AGENT_COLLECTION: 'Agent cheque / Agent collection',
  LEDGER_TRANSFER: 'Ledger to ledger',
  DISCOUNT: 'Customer discount',
};

export const KG_LOSS_REASON_LABELS = {
  MOISTURE_LOSS: 'Moisture loss',
  DRYING: 'Drying',
  TRANSPORTATION_LOSS: 'Transportation loss',
  HANDLING_LOSS: 'Handling loss',
  OTHER: 'Other',
} as const;

export const PAYMENT_TYPE_LABELS: Record<string, string> = {
  CASH: 'Cash',
  CREDIT: 'Credit',
};

export const INCOTERM_LABELS: Record<string, string> = {
  EXW: 'EXW — Ex Works',
  FCA: 'FCA — Free Carrier',
  FOB: 'FOB — Free on Board',
  CFR: 'CFR — Cost and Freight',
  CIF: 'CIF — Cost, Insurance and Freight',
  DAP: 'DAP — Delivered at Place',
  DDP: 'DDP — Delivered Duty Paid',
};

/**
 * Allowed shipment status transitions.
 *
 * Three steps, because three is what the business actually tracks:
 *
 *   Pending Loading → Loaded → Arrived
 *
 * and then the goods receipt, which is a document rather than a status. The
 * client was explicit that the rest — booked, in transit, customs clearing,
 * cleared, delivered — were stages nobody updates and everybody has to scroll
 * past. A status somebody has to maintain and nobody reads is worse than no
 * status: it makes the ones that matter look unreliable too.
 *
 * The intermediate values remain in the database so shipments recorded under
 * them still read correctly; they are simply no longer offered.
 *
 * One step backwards is permitted so a mis-click can be corrected.
 */
export const SHIPMENT_STATUS_TRANSITIONS: Record<string, string[]> = {
  CONTRACT_CREATED: ['LOADED'],
  LOADED: ['ARRIVED', 'CONTRACT_CREATED'],
  // Closed: sold out and every cost in — the shipment's result is final.
  // Refused while anything is still open (closureBlockers); reopened by
  // moving it back to Arrived.
  ARRIVED: ['CLOSED', 'LOADED'],

  // Kept for consignments recorded before the flow was shortened, so they can
  // still be moved forward rather than being stuck in a state with no exit.
  AWAITING_LOADING: ['LOADED', 'CONTRACT_CREATED'],
  IN_TRANSIT: ['ARRIVED', 'LOADED'],
  CUSTOMS_CLEARING: ['CLOSED', 'ARRIVED'],
  CLEARED: ['CLOSED', 'ARRIVED'],
  DELIVERED: ['CLOSED', 'ARRIVED'],
  CLOSED: ['ARRIVED'],
};

/**
 * Data a shipment must carry before it may enter a status. "Loaded" without a
 * booking, a vessel and an ETA is not a loaded shipment.
 */
export const SHIPMENT_STATUS_REQUIREMENTS: Record<string, Array<{ field: string; label: string }>> = {
  /*
   * What "loaded" has to be able to tell the person reading the sheet: who is
   * carrying it and when it lands. The vessel name, the voyage and the ETD
   * were required too and are not asked for any more — a consignment nobody
   * could mark loaded because the vessel was not named yet is a status that
   * stays wrong.
   */
  LOADED: [
    { field: 'loadingDate', label: 'Loading Date' },
    { field: 'shippingLineId', label: 'Shipping Line' },
    { field: 'etaDate', label: 'ETA' },
  ],
  ARRIVED: [{ field: 'ataDate', label: 'Actual Arrival Date' }],
};

/** Statuses at which the cargo is physically in the destination warehouse. */
export const SHIPMENT_STATUSES_LANDED = ['ARRIVED', 'CUSTOMS_CLEARING', 'CLEARED', 'DELIVERED', 'CLOSED'];

/** Statuses at which the cargo is still on the water or at origin. */
export const SHIPMENT_STATUSES_IN_TRANSIT = ['CONTRACT_CREATED', 'AWAITING_LOADING', 'LOADED', 'IN_TRANSIT'];

/** The three the business tracks, in order. Everything else is history. */
export const SHIPMENT_STATUS_FLOW = ['CONTRACT_CREATED', 'LOADED', 'ARRIVED'] as const;

/**
 * Standard expense categories.
 *
 * `capitalise` marks a direct shipment cost that belongs in the landed cost of
 * the coffee rather than in period expenses. Getting this wrong distorts both
 * inventory valuation and gross margin, so the defaults are deliberate.
 */
/**
 * The expense catalogue.
 *
 * `kind` says which job the money was spent on; `capitalise` says how the
 * ledger treats it. They are not the same question, and conflating them is
 * how a broker's commission ends up either invisible on the shipment or
 * wrongly inside the cost of the coffee.
 *
 * Seeds only. An administrator can add, rename and deactivate categories, so
 * nothing here is permanent.
 */
export const EXPENSE_CATEGORY_SEEDS: Array<{
  code: string;
  name: string;
  kind: 'SHIPMENT' | 'GENERAL';
  capitalise: boolean;
}> = [
  // --- Direct shipment costs: these become the landed cost of the coffee ---
  { code: 'FREIGHT', name: 'Ocean Freight', kind: 'SHIPMENT', capitalise: true },
  { code: 'INSURANCE', name: 'Marine Insurance', kind: 'SHIPMENT', capitalise: true },
  { code: 'CUSTOMS', name: 'Customs Duty', kind: 'SHIPMENT', capitalise: true },
  { code: 'CLEARING', name: 'Clearing Charges', kind: 'SHIPMENT', capitalise: true },
  { code: 'PORT', name: 'Port Charges', kind: 'SHIPMENT', capitalise: true },
  { code: 'TRANSPORT', name: 'Inland Transport', kind: 'SHIPMENT', capitalise: true },
  { code: 'DOCUMENTATION', name: 'Documentation', kind: 'SHIPMENT', capitalise: true },
  { code: 'HANDLING', name: 'Handling', kind: 'SHIPMENT', capitalise: true },
  { code: 'LABOUR', name: 'Labour', kind: 'SHIPMENT', capitalise: true },
  { code: 'WHCHARGES', name: 'Warehouse Charges', kind: 'SHIPMENT', capitalise: true },
  { code: 'DELIVERY', name: 'Local Delivery', kind: 'SHIPMENT', capitalise: true },
  { code: 'LOADING', name: 'Loading / Stuffing', kind: 'SHIPMENT', capitalise: true },
  { code: 'INSPECTION', name: 'Quality Inspection', kind: 'SHIPMENT', capitalise: true },
  { code: 'SHPSTORAGE', name: 'Shipment Storage', kind: 'SHIPMENT', capitalise: true },
  { code: 'FUEL', name: 'Fuel', kind: 'SHIPMENT', capitalise: true },
  // A broker who is paid to place one consignment is a cost of landing it.
  { code: 'BROKER', name: 'Broker Commission', kind: 'SHIPMENT', capitalise: true },
  { code: 'COMMISSION', name: 'Agent Commission', kind: 'SHIPMENT', capitalise: true },
  /// Recoverable tax is not a cost, so this covers the irrecoverable duty and
  /// levies a shipment genuinely bears. Reclaimable VAT goes to the tax
  /// account through the expense's own tax code, never through here.
  { code: 'SHPTAX', name: 'Shipment Tax / Levies', kind: 'SHIPMENT', capitalise: true },
  { code: 'IMPORTVAT', name: 'Import VAT', kind: 'SHIPMENT', capitalise: true },
  // Shipment-linked for reporting, but not a cost of getting the coffee in:
  // it belongs to the profit and loss the period it was incurred.
  { code: 'SHPBANK', name: 'Shipment Bank Charges', kind: 'SHIPMENT', capitalise: false },
  { code: 'OTHERSHP', name: 'Other Direct Shipment Cost', kind: 'SHIPMENT', capitalise: true },

  // --- Running the company: never touches a shipment's cost ---------------
  { code: 'MEALS', name: 'Food / Meals', kind: 'GENERAL', capitalise: false },
  { code: 'ENTERTAIN', name: 'Entertainment', kind: 'GENERAL', capitalise: false },
  { code: 'RENT', name: 'Office Rent', kind: 'GENERAL', capitalise: false },
  { code: 'UTILITIES', name: 'Utilities', kind: 'GENERAL', capitalise: false },
  { code: 'SALARY', name: 'Salary / Wages', kind: 'GENERAL', capitalise: false },
  { code: 'SUPPLIES', name: 'Office Supplies', kind: 'GENERAL', capitalise: false },
  { code: 'TRAVEL', name: 'Travel', kind: 'GENERAL', capitalise: false },
  { code: 'TELECOM', name: 'Telephone / Internet', kind: 'GENERAL', capitalise: false },
  { code: 'PROFFEE', name: 'Professional Fees', kind: 'GENERAL', capitalise: false },
  { code: 'BANK', name: 'General Bank Charges', kind: 'GENERAL', capitalise: false },
  { code: 'REPAIRS', name: 'Repairs & Maintenance', kind: 'GENERAL', capitalise: false },
  { code: 'GENTRANS', name: 'General Transport', kind: 'GENERAL', capitalise: false },
  { code: 'WAREHOUSE', name: 'Warehouse Rent', kind: 'GENERAL', capitalise: false },
  { code: 'MISC', name: 'Other Administrative Expense', kind: 'GENERAL', capitalise: false },

  /*
   * Appended rather than filed with the other direct costs above.
   *
   * The GL code each category gets is its position among the capitalising
   * seeds, so inserting one in the middle would renumber every category after
   * it and hand a newly provisioned company an account that already belongs to
   * something else. Added at the end, the existing codes never move.
   */
  { code: 'FUMIGATION', name: 'Fumigation', kind: 'SHIPMENT', capitalise: true },
  { code: 'DEMURRAGE', name: 'Demurrage', kind: 'SHIPMENT', capitalise: true },
  { code: 'DETENTION', name: 'Detention', kind: 'SHIPMENT', capitalise: true },
];

/** System account keys referenced by the posting engine. */
export const ACCOUNT_KEYS = {
  ACCOUNTS_RECEIVABLE: 'ACCOUNTS_RECEIVABLE',
  ACCOUNTS_PAYABLE: 'ACCOUNTS_PAYABLE',
  /**
   * A cost booked before it is paid, owed to nobody in particular yet.
   * No supplier sub-ledger: the bill has not been matched to a name, and
   * asking for one at the moment of booking is what stopped costs being
   * recorded at all.
   */
  ACCRUED_EXPENSES: 'ACCRUED_EXPENSES',
  INVENTORY: 'INVENTORY',
  INVENTORY_IN_TRANSIT: 'INVENTORY_IN_TRANSIT',
  CHEQUES_ON_HAND: 'CHEQUES_ON_HAND',
  CHEQUES_ISSUED: 'CHEQUES_ISSUED',
  SALES_REVENUE: 'SALES_REVENUE',
  COST_OF_GOODS_SOLD: 'COST_OF_GOODS_SOLD',
  FREIGHT_COST: 'FREIGHT_COST',
  OPENING_BALANCE_EQUITY: 'OPENING_BALANCE_EQUITY',
  RETAINED_EARNINGS: 'RETAINED_EARNINGS',
  FX_GAIN_LOSS: 'FX_GAIN_LOSS',
  EXPENSE_DEFAULT: 'EXPENSE_DEFAULT',
  INVENTORY_ADJUSTMENT: 'INVENTORY_ADJUSTMENT',
  /// Money received before there is an invoice to put it against.
  CUSTOMER_ADVANCES: 'CUSTOMER_ADVANCES',
  /// Money paid to a supplier before their bill arrives.
  SUPPLIER_ADVANCES: 'SUPPLIER_ADVANCES',
  /// Contra-revenue, so credits are visible rather than netted into sales.
  SALES_RETURNS: 'SALES_RETURNS',
  /// Contra-cost for supplier credits that do not relate to stock.
  PURCHASE_RETURNS: 'PURCHASE_RETURNS',
  /// Tax charged to customers and owed to the authority.
  VAT_OUTPUT: 'VAT_OUTPUT',
  /// Tax paid to suppliers and reclaimable from the authority.
  VAT_INPUT: 'VAT_INPUT',
  /// Money customers have paid to a collection agent and the agent still
  /// holds. An asset of the company: the customer is settled, the cash is not
  /// yet in the bank, and somebody has to be able to say how much is with whom.
  AGENT_CLEARING: 'AGENT_CLEARING',
  /**
   * A loan between the two FID companies.
   *
   * Dubai and Morocco are separate legal entities, so money moving between
   * them is not a transfer between accounts — it is a loan that stays on both
   * balance sheets until it is repaid. The lender carries a receivable, the
   * borrower a payable, and neither touches profit and loss: lending money is
   * not an expense and receiving it is not income.
   */
  INTERCOMPANY_LOAN_RECEIVABLE: 'INTERCOMPANY_LOAN_RECEIVABLE',
  INTERCOMPANY_LOAN_PAYABLE: 'INTERCOMPANY_LOAN_PAYABLE',
  /// Commission agreed with an agent but not yet paid. A real cost of the
  /// shipment from the day it is agreed.
  AGENT_COMMISSION_PAYABLE: 'AGENT_COMMISSION_PAYABLE',
  /**
   * The few dirhams between an invoice and what the customer actually sent.
   *
   * A customer settling 112,928 with 112,920 has not paid in full, and the
   * eight dirhams are not revenue the company lost track of: they are a
   * discount it chose to allow. Written off here, the invoice clears exactly
   * and the giveaway is visible on the profit and loss instead of hiding as
   * a debtor nobody will ever collect.
   */
  SETTLEMENT_ROUNDING: 'SETTLEMENT_ROUNDING',
  /**
   * A shortfall that is not a rounding: a bank charge the customer deducted
   * at their end, a deduction they made for their own reason. Kept apart from
   * round-off so the client can see at a glance which is which.
   */
  SETTLEMENT_ADJUSTMENT: 'SETTLEMENT_ADJUSTMENT',
  /**
   * Discounts allowed to customers (client, 9 Dec): an invoice of 601,200
   * settled with 600,000 and the 1,200 given as a discount. An expense of its
   * own on the profit and loss, apart from rounding and tips; no money moves.
   */
  CUSTOMER_DISCOUNTS: 'CUSTOMER_DISCOUNTS',
  /**
   * Coffee weight lost in transit or in store — moisture, drying, the heat of
   * the container (client, 10 Dec). The KG leave stock at their landed cost
   * and the cost lands here, an expense of its own, never in cost of sales.
   */
  KG_LOSS_EXPENSE: 'KG_LOSS_EXPENSE',
  /**
   * Green coffee at the roaster (roasting.ts): out of stock at its landed
   * cost, plus the roasting bill and charges, until the roasted coffee comes
   * back. Cleared into the roasted coffee's stock value on completion.
   */
  ROASTING_WIP: 'ROASTING_WIP',
  /** A blend's own expense on its way into the blend's cost (blending.ts). Every blend leaves it at nil. */
  BLENDING_WIP: 'BLENDING_WIP',
  /** Roasting loss beyond normal, reviewed and expensed on its own — never inside the roasted coffee's cost. */
  ABNORMAL_ROASTING_LOSS: 'ABNORMAL_ROASTING_LOSS',
  /** Coffee given to customers as samples, at its full cost (samples.ts): its own line on the profit and loss. */
  SAMPLING_EXPENSE: 'SAMPLING_EXPENSE',
  /** What customers paid for samples: kept apart on the same statement, never coffee sales. */
  SAMPLE_RECEIPTS: 'SAMPLE_RECEIPTS',
  /** Rent billed monthly by a supplier (rent-bills.ts): an operating expense of its own, owed on the supplier's account. */
  RENT_EXPENSE: 'RENT_EXPENSE',
  /**
   * The other direction: a customer pays more than the invoice and tells us
   * to keep the difference. That is income, not a debt owed back to them,
   * and not coffee sales either — it is kept apart so revenue stays the
   * revenue actually invoiced.
   *
   * Only ever used on the user's explicit say-so. Money arriving unasked is
   * an advance until somebody decides otherwise; see CUSTOMER_ADVANCES.
   */
  TIPS_RECEIVED: 'TIPS_RECEIVED',
} as const;

export type AccountKey = (typeof ACCOUNT_KEYS)[keyof typeof ACCOUNT_KEYS];

/** Report grouping used by the Profit & Loss and Balance Sheet. */
export const REPORT_GROUPS = {
  CURRENT_ASSET: 'CURRENT_ASSET',
  NON_CURRENT_ASSET: 'NON_CURRENT_ASSET',
  CURRENT_LIABILITY: 'CURRENT_LIABILITY',
  NON_CURRENT_LIABILITY: 'NON_CURRENT_LIABILITY',
  EQUITY: 'EQUITY',
  REVENUE: 'REVENUE',
  COGS: 'COGS',
  OPERATING: 'OPERATING',
  OTHER_INCOME: 'OTHER_INCOME',
  OTHER_EXPENSE: 'OTHER_EXPENSE',
} as const;

/**
 * The largest file that can be attached. Vercel accepts at most 4.5 MB in one
 * request and the upload travels in a single request, so the form refuses a
 * bigger file before sending it rather than failing on the way.
 */
export const ATTACHMENT_MAX_BYTES = 4 * 1024 * 1024;

/**
 * The largest shortfall that can be written off as a round-off without a
 * reason being typed, in the invoice's own currency.
 *
 * A few dirhams lost on a bank transfer is a rounding; fifty thousand is not,
 * and must not be clearable by the same one-click radio button. Above this a
 * memo is required, so the write-off always carries its own explanation.
 */
export const ROUND_OFF_LIMIT = 100;

/**
 * The largest overpayment that can be taken as a tip without a reason being
 * typed, in the receipt's own currency.
 *
 * Symmetrical with ROUND_OFF_LIMIT and for the same reason: a customer
 * rounding a payment up is a tip, a large overpayment is far more likely to
 * be a mistake or an advance against the next order. Above this a memo is
 * required before the company may book it as its own income.
 */
export const TIP_LIMIT = 100;

/** Default ETA alert offsets, in days before arrival. */
export const DEFAULT_ETA_ALERT_DAYS = [7, 3, 0];

export const SETTING_KEYS = {
  ALLOW_NEGATIVE_STOCK: 'inventory.allowNegativeStock',
  /** An item is low on stock below this share of what it received, in percent. */
  LOW_STOCK_PERCENT: 'inventory.lowStockPercent',
  ETA_ALERT_DAYS: 'alerts.etaDays',
  DEFAULT_PAYMENT_TERM_DAYS: 'sales.defaultPaymentTermDays',
  LANDED_COST_BASIS: 'costing.landedCostBasis',
  /** ISO date. Nothing may post on or before this date. Empty means open. */
  PERIOD_CLOSED_UNTIL: 'accounting.periodClosedUntil',
} as const;

/**
 * The settings a person may change from the Settings page — and only these.
 *
 * Other values live in the same table (the closed-period date, shared-report
 * links, saved reports) and each has its own screen and permission. The save
 * action used to accept any name, so someone with Settings access could
 * reopen a closed period or write a share link directly.
 */
export const EDITABLE_SETTINGS: Record<string, { kind: 'boolean' | 'number' | 'csv'; min?: number; max?: number }> = {
  [SETTING_KEYS.ALLOW_NEGATIVE_STOCK]: { kind: 'boolean' },
  [SETTING_KEYS.LOW_STOCK_PERCENT]: { kind: 'number', min: 0, max: 100 },
  [SETTING_KEYS.ETA_ALERT_DAYS]: { kind: 'csv', min: 0, max: 365 },
};

/**
 * Standard tax codes, seeded the moment a company is registered for tax.
 *
 * A zero-rated export and an exempt supply both charge nothing, but they are
 * reported on different lines of the return and treated differently for input
 * recovery, so they are separate codes rather than one "0%".
 */
export const TAX_CODE_SEEDS: Array<{
  code: string;
  name: string;
  ratePct: number;
  treatment: 'STANDARD' | 'ZERO_RATED' | 'EXEMPT' | 'OUT_OF_SCOPE' | 'REVERSE_CHARGE';
  appliesTo: 'SALES' | 'PURCHASE' | 'BOTH';
  isDefault?: boolean;
}> = [
  // The default — what a dropdown shows before anyone touches it — is the
  // exempt code. The client charges TVA on some sales and not others, and the
  // safe starting point is none: a rate must be chosen, never assumed.
  { code: 'STD', name: 'Standard rate', ratePct: 0, treatment: 'STANDARD', appliesTo: 'BOTH' },
  { code: 'ZERO', name: 'Zero-rated export', ratePct: 0, treatment: 'ZERO_RATED', appliesTo: 'SALES' },
  { code: 'EXEMPT', name: 'Exempt supply', ratePct: 0, treatment: 'EXEMPT', appliesTo: 'BOTH', isDefault: true },
  { code: 'OOS', name: 'Out of scope', ratePct: 0, treatment: 'OUT_OF_SCOPE', appliesTo: 'BOTH' },
  { code: 'RC', name: 'Reverse charge (import)', ratePct: 0, treatment: 'REVERSE_CHARGE', appliesTo: 'PURCHASE' },
];

/**
 * Statutory standard rate and local name, by country of registration.
 *
 * Matched on substrings of the company's country because that field holds a
 * name ("United Arab Emirates") rather than an ISO code, and a company created
 * by hand may say "UAE" or "Maroc" instead.
 */
export const TAX_REGIMES: Array<{
  match: string[];
  label: string;
  standardRatePct: number;
  periodMonths: number;
}> = [
  { match: ['emirat', 'uae', 'dubai', 'ae'], label: 'VAT', standardRatePct: 5, periodMonths: 3 },
  { match: ['morocco', 'maroc', 'ma'], label: 'TVA', standardRatePct: 20, periodMonths: 1 },
  { match: ['pakistan', 'pk'], label: 'Sales Tax', standardRatePct: 18, periodMonths: 1 },
];

/** Somewhere we hold no statutory knowledge about: the rate has to be entered. */
export const DEFAULT_TAX_REGIME = { label: 'VAT', standardRatePct: 0, periodMonths: 3 };

export const DOC_TYPES = {
  PURCHASE_CONTRACT: 'PO',
  PURCHASE_BILL: 'PB',
  SHIPMENT: 'SHP',
  JOB: 'JOB',
  SALES_INVOICE: 'SI',
  RECEIPT: 'RV',
  PAYMENT: 'PV',
  EXPENSE: 'EV',
  JOURNAL: 'JV',
  BATCH: 'BAT',
  LOT: 'LOT',
  CREDIT_NOTE: 'CN',
  DEBIT_NOTE: 'DN',
  STOCK_COUNT: 'SC',
  KG_LOSS: 'KGL',
  ROASTING: 'RST',
  BLEND: 'BLD',
  SAMPLE: 'SMP',
  /// Money handed over by a collection agent, or commission paid to one.
  AGENT_SETTLEMENT: 'AGS',
} as const;

/** What a coffee item is: as bought, roasted by a roasting batch, or made in Blend Calculation. */
export const COFFEE_FORM_LABELS = { GREEN: 'Green coffee', ROASTED: 'Roasted coffee', BLEND: 'Blended coffee' } as const;

export const DOC_TYPE_LABELS: Record<string, string> = {
  PO: 'Purchase Contract',
  PB: 'Purchase Bill',
  SHP: 'Shipment',
  JOB: 'Job',
  SI: 'Sales Invoice',
  RV: 'Receipt Voucher',
  PV: 'Payment Voucher',
  EV: 'Expense Voucher',
  JV: 'Journal Voucher',
  BAT: 'Batch',
  LOT: 'Lot',
  CN: 'Credit Note',
  DN: 'Debit Note',
  SMP: 'Sample',
  BLD: 'Blend',
};


/**
 * Ports a coffee trader routinely touches, seeded so the picker is useful on
 * day one. Not exhaustive and not permanent — an administrator adds their own.
 */
export const PORT_SEEDS: Record<string, Array<{ code: string; name: string; country: string }>> = {
  AE: [
    { code: 'AEJEA', name: 'Jebel Ali', country: 'United Arab Emirates' },
    { code: 'AEDXB', name: 'Port Rashid, Dubai', country: 'United Arab Emirates' },
    { code: 'AEKLF', name: 'Khalifa Port, Abu Dhabi', country: 'United Arab Emirates' },
    { code: 'AESHJ', name: 'Sharjah', country: 'United Arab Emirates' },
  ],
  MA: [
    { code: 'MACAS', name: 'Casablanca', country: 'Morocco' },
    { code: 'MAPTM', name: 'Tanger Med', country: 'Morocco' },
    { code: 'MAAGA', name: 'Agadir', country: 'Morocco' },
  ],
  PK: [
    { code: 'PKKHI', name: 'Karachi', country: 'Pakistan' },
    { code: 'PKBQM', name: 'Port Qasim, Karachi', country: 'Pakistan' },
  ],
  /** Loading ports, shared by both companies: this is where coffee comes from. */
  ORIGIN: [
    { code: 'BRSSZ', name: 'Santos', country: 'Brazil' },
    { code: 'BRPNG', name: 'Paranaguá', country: 'Brazil' },
    { code: 'COCTG', name: 'Cartagena', country: 'Colombia' },
    { code: 'COBUN', name: 'Buenaventura', country: 'Colombia' },
    { code: 'DJJIB', name: 'Djibouti', country: 'Djibouti' },
    { code: 'ETADD', name: 'Addis Ababa (dry port)', country: 'Ethiopia' },
    { code: 'KEMBA', name: 'Mombasa', country: 'Kenya' },
    { code: 'TZDAR', name: 'Dar es Salaam', country: 'Tanzania' },
    { code: 'VNSGN', name: 'Ho Chi Minh City', country: 'Vietnam' },
    { code: 'IDPNK', name: 'Panjang', country: 'Indonesia' },
    { code: 'HNPCR', name: 'Puerto Cortés', country: 'Honduras' },
    { code: 'UGKLA', name: 'Kampala (inland)', country: 'Uganda' },
  ],
};
