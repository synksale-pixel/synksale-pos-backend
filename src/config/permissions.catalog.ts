/**
 * Purpose: Defines the fixed vocabulary of permissions (Permission Catalog) in the system.
 * Adding a permission here means the actual authorization check must exist in the code somewhere.
 * This file does NOT decide who gets what permissions, but defines what permissions are possible.
 */

// Union type of all valid permissions in the system, grouped by logical category.
export type PermissionKey =
  // Sales
  | "sale:create"
  | "sale:read"
  | "sale:discount"
  | "sale:price_override"
  | "sale:void"
  | "sale:refund"
  | "sale:refund_override"
  // Shifts and the cash drawer
  | "shift:read"
  | "shift:manage"
  // Customers
  | "customer:read"
  | "customer:create"
  | "customer:manage"
  // Catalog
  | "product:create"
  | "product:read"
  | "product:update"
  | "product:delete"
  // Inventory
  | "inventory:read"
  | "inventory:adjust"
  | "inventory:transfer"
  // Purchases
  | "vendor:manage"
  | "purchase:read"
  | "purchase:order"
  | "purchase:receive"
  | "purchase:return"
  | "purchase:bill"
  | "purchase:pay"
  // Reports
  | "report:view_store"
  | "report:view_org"
  // Admin
  | "user:read"
  | "user:invite"
  | "user:manage"
  | "user:manage_roles"
  | "role:manage"
  | "store:create"
  | "store:configure"
  | "organization:configure"
  // Tax
  | "tax:manage";

export interface PermissionDefinition {
  key: PermissionKey;
  label: string;
  category: string;
  minScope: "platform" | "organization" | "store";
}

/**
 * The system permission catalog. Each entry has:
 * - key: The unique permission code used in authorize(...) checks.
 * - label: A human-readable short description of the permission.
 * - category: Logical grouping for UI/management.
 * - minScope: The minimum scope level at which this permission makes sense.
 */
export const PERMISSION_CATALOG: PermissionDefinition[] = [
  // ===== Sales =====
  {
    key: "sale:create",
    label: "Create Sales",
    category: "Sales",
    minScope: "store",
  },
  {
    // Every sale of the store (Transaction History, reprints). Without it a cashier sees only the
    // sales on their own shifts (Phase 4c).
    key: "sale:read",
    label: "View All Sales",
    category: "Sales",
    minScope: "store",
  },
  {
    // Line and cart discounts at the till, up to settings.sales.maxDiscountPercent (Phase 4c).
    key: "sale:discount",
    label: "Give Discounts",
    category: "Sales",
    minScope: "store",
  },
  {
    // Changing an item's price at the till, and discounts above maxDiscountPercent (Phase 4c).
    key: "sale:price_override",
    label: "Override Prices and the Discount Limit",
    category: "Sales",
    minScope: "store",
  },
  {
    key: "sale:void",
    label: "Void Sales",
    category: "Sales",
    minScope: "store",
  },
  {
    key: "sale:refund",
    label: "Process Refunds",
    category: "Sales",
    minScope: "store",
  },
  {
    // Refunding by a method the sale was not paid with (e.g. cash for a card sale), more than
    // is left on a method, and returning an item marked not returnable (Phase 4d).
    key: "sale:refund_override",
    label: "Override Refund Rules",
    category: "Sales",
    minScope: "store",
  },

  // ===== Shifts and the cash drawer (Phase 4b) =====
  {
    // Every shift of the store, with its expected cash and variance. A cashier without it sees
    // only their own shifts, and their own open shift's expected cash stays hidden until they
    // submit the closing count (blind close).
    key: "shift:read",
    label: "View All Shifts and Cash Sessions",
    category: "Shifts",
    minScope: "store",
  },
  {
    // Acting on another cashier's shift: force close, cash movements and counts on it.
    key: "shift:manage",
    label: "Close Others' Shifts and Manage Their Cash",
    category: "Shifts",
    minScope: "store",
  },

  // ===== Customers (Phase 4a-2) =====
  {
    // Customers are shared by every store. Cashiers look them up by phone at the till.
    key: "customer:read",
    label: "View Customers",
    category: "Customers",
    minScope: "store",
  },
  {
    // A cashier adds a new customer inline at the till. Kept apart from customer:manage so
    // that the till can add customers without being able to edit or delete existing ones.
    key: "customer:create",
    label: "Add Customers",
    category: "Customers",
    minScope: "store",
  },
  {
    // Edit, deactivate, delete and bulk import. Store scope so a store manager can fix a
    // typo without an organization role; customers are still organization-wide.
    key: "customer:manage",
    label: "Edit/Import/Delete Customers",
    category: "Customers",
    minScope: "store",
  },

  // ===== Catalog =====
  {
    key: "product:create",
    label: "Create Products",
    category: "Catalog",
    minScope: "organization",
  },
  {
    key: "product:read",
    label: "View Products",
    category: "Catalog",
    minScope: "store",
  },
  {
    key: "product:update",
    label: "Update Products",
    category: "Catalog",
    minScope: "organization",
  },
  {
    key: "product:delete",
    label: "Delete Products",
    category: "Catalog",
    minScope: "organization",
  },

  // ===== Inventory =====
  {
    // Stock history, adjustments, transfers and cost figures. Without it, stock reads still show
    // quantities (via product:read) but costs come back null.
    key: "inventory:read",
    label: "View Stock History and Costs",
    category: "Inventory",
    minScope: "store",
  },
  {
    key: "inventory:adjust",
    label: "Adjust Inventory Levels",
    category: "Inventory",
    minScope: "store",
  },
  {
    key: "inventory:transfer",
    label: "Transfer Inventory Between Stores",
    category: "Inventory",
    minScope: "organization",
  },

  // ===== Purchases =====
  {
    // Vendors are shared by every store, so editing them is an organization-level job.
    key: "vendor:manage",
    label: "Create/Modify Vendors",
    category: "Purchases",
    minScope: "organization",
  },
  {
    // Vendors now; purchase orders, receipts, bills and returns as they ship. Store staff who
    // receive goods need it to pick the vendor.
    key: "purchase:read",
    label: "View Vendors and Purchases",
    category: "Purchases",
    minScope: "store",
  },
  {
    // A purchase order belongs to one store, so a store manager can order for their own store.
    key: "purchase:order",
    label: "Create/Modify Purchase Orders",
    category: "Purchases",
    minScope: "store",
  },
  {
    // Goods arrive at one store, so receiving is a store job (inventory clerks). Changing a
    // received cost or receiving without a PO also needs purchase:order.
    key: "purchase:receive",
    label: "Receive Goods",
    category: "Purchases",
    minScope: "store",
  },
  {
    // Goods go back from one store, so returning is a store job. Kept apart from
    // purchase:receive: taking stock out is a different risk from bringing it in. The debit
    // notes a return creates come from the bill, so no bill permission is needed.
    key: "purchase:return",
    label: "Return Goods to Vendors",
    category: "Purchases",
    minScope: "store",
  },
  {
    // Vendor bills are organization-level (one invoice can cover several stores' deliveries).
    // Kept apart from purchase:pay so whoever records bills need not be able to pay them.
    key: "purchase:bill",
    // Also covers debit notes (Phase 3e): price adjustments, applying vendor credit, voiding.
    label: "Record/Void Vendor Bills and Debit Notes",
    category: "Purchases",
    minScope: "organization",
  },
  {
    // Money leaving the organization: an organization-level job, separate from recording bills.
    key: "purchase:pay",
    label: "Record/Void Vendor Payments",
    category: "Purchases",
    minScope: "organization",
  },

  // ===== Reports =====
  {
    key: "report:view_store",
    label: "View Store-level Reports",
    category: "Reports",
    minScope: "store",
  },
  {
    key: "report:view_org",
    label: "View Organization-level Reports",
    category: "Reports",
    minScope: "organization",
  },

  // ===== Admin =====
  {
    key: "user:read",
    label: "View Staff Members",
    category: "Admin",
    // Store managers read the roster of their own store, so this is meaningful at store scope.
    minScope: "store",
  },
  {
    key: "user:invite",
    label: "Invite Staff Members",
    category: "Admin",
    // A store manager hiring a cashier for their own store is normal retail; the privilege
    // ceiling (canGrantRole) still prevents them granting a role above their own.
    minScope: "store",
  },
  {
    key: "user:manage",
    label: "Activate/Deactivate Staff Members",
    category: "Admin",
    minScope: "organization",
  },
  {
    key: "user:manage_roles",
    label: "Manage User Role Assignments",
    category: "Admin",
    minScope: "organization",
  },
  {
    key: "role:manage",
    label: "Create/Modify Custom Roles",
    category: "Admin",
    minScope: "organization",
  },
  {
    key: "store:create",
    label: "Create New Stores",
    category: "Admin",
    minScope: "organization",
  },
  {
    key: "store:configure",
    label: "Modify Store Configurations",
    category: "Admin",
    minScope: "store",
  },
  {
    key: "organization:configure",
    label: "Modify Organization Configuration",
    category: "Admin",
    minScope: "organization",
  },

  // ===== Tax =====
  {
    // Tax rates are shared by sales and purchases, so they are not a purchase setting.
    key: "tax:manage",
    label: "Manage Tax Rates",
    category: "Tax",
    minScope: "organization",
  },
];

/**
 * Type guard helper to check if a string key is a valid PermissionKey.
 */
export function isValidPermission(key: string): key is PermissionKey {
  return PERMISSION_CATALOG.some((definition) => definition.key === key);
}

/** Looks up a permission's catalog entry. */
export function getPermissionDefinition(
  key: string
): PermissionDefinition | undefined {
  return PERMISSION_CATALOG.find((definition) => definition.key === key);
}

/** Scope hierarchy, highest first. Shared by the catalog and the privilege checks. */
export const SCOPE_RANK: Record<"platform" | "organization" | "store", number> = {
  platform: 3,
  organization: 2,
  store: 1,
};

/**
 * True when a permission may live in a role of the given scope.
 *
 * `minScope` is the LOWEST scope at which a permission is meaningful, so a role may hold any
 * permission at or below its own scope. An organization role can hold `sale:create`
 * (minScope "store") because an org admin does everything; a store role cannot hold
 * `report:view_org` (minScope "organization") because a single store has no view of the
 * whole organization.
 *
 * Until now `minScope` was decorative — nothing read it except the org_admin seed filter.
 */
export function permissionFitsScope(
  roleScope: "platform" | "organization" | "store",
  key: string
): boolean {
  const definition = getPermissionDefinition(key);
  if (!definition) {
    return false;
  }
  return SCOPE_RANK[roleScope] >= SCOPE_RANK[definition.minScope];
}
