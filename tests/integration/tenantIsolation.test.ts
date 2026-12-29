/**
 * Purpose: One organization can never reach another's data, on any route.
 *
 * Two organizations, Alpha and Bravo, get the same set of records. Alpha's admin, who may do
 * everything in Alpha, then uses Bravo's ids:
 * - every route with an id in its path or body, one Bravo id at a time and then all together,
 *   must be refused and leave the whole database byte for byte as it was;
 * - every list and lookup, plain and filtered by a Bravo id, must show nothing of Bravo's.
 *
 * A refusal proves nothing if the request was wrong anyway, so each one is then sent with
 * Alpha's own ids and must get through (409 counts: the record was found, in the wrong state).
 *
 * THE LIST COMPLETES ITSELF: the routes come from Express. A new route that takes an id, or a new
 * write, fails "covers every route" until it is added to CASES (or to NO_IDS with no ids in it).
 */
import mongoose from "mongoose";
import { describe, expect, it } from "vitest";
import app from "../../src/app";
import { request } from "../helpers/testApp";
import { Organization } from "../../src/models/organization.model";
import { User } from "../../src/models/user.model";
import { Role } from "../../src/models/role.model";
import { Register } from "../../src/models/register.model";
import { Shift } from "../../src/models/shift.model";
import { seedDefaultRolesForOrganization } from "../../src/services/roleSeed.service";
import { seedDefaultTaxRates } from "../../src/services/taxRate.service";
import { generateAccessToken } from "../../src/services/auth.service";
import { variantExample } from "../../src/docs/product.openapi";

const API = "/api/v1";
const PASSWORD = "SecurePassword123";
const TIMEOUT = 180_000;

/** Record name → id (or email, code…) in one organization. */
type Ids = Record<string, string>;
interface Tenant {
  token: string;
  ids: Ids;
}

let keySeq = 0;
function send(token: string, method: string, path: string, body?: unknown) {
  const req = request[method.toLowerCase() as "get" | "post" | "patch" | "put" | "delete"](`${API}${path}`)
    .set("Authorization", `Bearer ${token}`)
    .set("Idempotency-Key", `isolation-${Date.now()}-${++keySeq}`);
  return body === undefined ? req : req.send(body as object);
}

// ==========================================
// The two organizations
// ==========================================

/** `mark` is in every name, so a leaked record shows even without its id. */
async function seedTenant(mark: string, digit: number): Promise<Tenant> {
  const org = await Organization.create({
    name: mark,
    slug: mark.toLowerCase(),
    contactEmail: `owner@${mark.toLowerCase()}.test`,
    contactPhone: "+973 1234 5678",
    approvalStatus: "approved",
    isActive: true,
    settings: { currency: "BHD", timezone: "Asia/Bahrain", loyalty: { enabled: true } },
  });
  await seedDefaultRolesForOrganization(org._id);
  await seedDefaultTaxRates(org._id, "BHD");
  const systemRole = async (slug: string) => String((await Role.findOne({ organizationId: org._id, slug }))!._id);
  const user = async (name: string, access: Record<string, unknown>) =>
    User.create({
      organizationId: org._id,
      email: `${name}@${mark.toLowerCase()}.test`,
      passwordHash: PASSWORD,
      firstName: mark,
      lastName: name,
      isActive: true,
      ...access,
    });
  const admin = await user("admin", { orgRoleId: await systemRole("org_admin") });
  const token = generateAccessToken({ userId: String(admin._id), organizationId: String(org._id), isSuperAdmin: false });

  const post = async (path: string, body: unknown, key: string) => {
    const res = await send(token, "POST", path, body);
    expect(res.status, `${path} ${JSON.stringify(res.body)}`).toBeLessThan(300);
    expect(Object.keys(res.body.data), path).toContain(key);
    return res.body.data[key];
  };
  const idOf = (record: { id?: string; _id?: string }) => (record.id ?? record._id)!;
  const create = async (path: string, body: unknown, key: string) => idOf(await post(path, body, key));

  const store = (n: number) =>
    create(
      "/stores",
      {
        name: `${mark} store ${n}`,
        code: `${mark}-${n}`,
        address: { line1: "Road 1", city: "Manama", state: "Capital", country: "Bahrain", postalCode: "317" },
        countryCode: "BH",
        timezone: "Asia/Bahrain",
        invoicePrefix: `${mark[0]}${n}`,
      },
      "store"
    );
  const storeId = await store(1);
  const otherStoreId = await store(2);
  const at = `/stores/${storeId}`;
  const registerId = String((await Register.findOne({ storeId }))!._id);
  const register = (name: string) => create(`${at}/registers`, { name: `${mark} ${name}` }, "register");
  const freeRegister = await register("free");
  const closedRegister = await register("closed");

  const roleId = await create("/roles", { name: `${mark} supervisor`, scope: "store", permissions: ["sale:create"] }, "role");
  const orgRole = await create("/roles", { name: `${mark} office`, scope: "organization", permissions: ["sale:read"] }, "role");
  const manager = await user("manager", { storeAccess: [{ storeId, roleId: await systemRole("store_manager") }] });
  const invitedEmail = `invited@${mark.toLowerCase()}.test`;
  await post("/users/invite", { email: invitedEmail, firstName: mark, lastName: "Invited", roleId, storeId }, "user");
  const invitedUser = String((await User.findOne({ email: invitedEmail }))!._id);

  const categoryId = await create("/categories", { name: `${mark} category` }, "category");
  const spareCategory = await create("/categories", { name: `${mark} spare` }, "category");
  const taxRateId = await create("/tax-rates", { name: `${mark} VAT`, components: [{ name: "VAT", rate: 7 }] }, "taxRate");
  const vendorId = await create("/vendors", { name: `${mark} vendor` }, "vendor");
  const spareVendor = await create("/vendors", { name: `${mark} spare vendor` }, "vendor");

  const code = `${mark}-SKU`;
  const goods = await post(
    "/products",
    {
      name: `${mark} coffee`,
      type: "goods",
      unit: "pcs",
      sku: code,
      categoryId,
      taxPreference: "standard",
      sales: { sellingPrice: "2.000" },
      purchase: { costPrice: "1.000" },
      inventory: { trackInventory: true, returnable: true, openingStock: [{ storeId, quantity: 100, unitCost: "1.000" }] },
    },
    "product"
  );
  const productId = idOf(goods);
  const variantId = goods.variants[0].id as string;
  const shirt = await post(
    "/products",
    {
      ...variantExample,
      name: `${mark} shirt`,
      categoryId: undefined,
      variants: variantExample.variants.map((v, i) => ({ attributeValues: v.attributeValues, sku: `${mark}-T${i}`, sellingPrice: "4.500" })),
    },
    "product"
  );

  const service = await post("/products", { name: `${mark} cleaning`, type: "service", unit: "pcs", taxPreference: "standard", sales: { sellingPrice: "1.000" } }, "product");

  const purchaseOrder = async (issue: boolean) => {
    const po = await post(`${at}/purchase-orders`, { vendorId, lines: [{ variantId, quantity: 10, unitCost: "1.000" }] }, "purchaseOrder");
    if (issue) await post(`${at}/purchase-orders/${po.id}/issue`, { version: po.version }, "purchaseOrder");
    return { id: po.id as string, line: po.lines[0].id as string };
  };
  const draftOrder = await purchaseOrder(false);
  const issuedOrder = await purchaseOrder(true);
  const receive = async () => {
    const grn = await post(`${at}/goods-receipts`, { vendorId, lines: [{ variantId, quantity: 10, unitCost: "1.000" }] }, "goodsReceipt");
    return { id: grn.id as string, line: grn.lines[0].id as string };
  };
  const bill = async (receipt: { id: string; line: string }) => {
    const made = await post(
      "/bills",
      {
        vendorId,
        vendorInvoiceNumber: `${mark}-${++keySeq}`,
        lines: [{ goodsReceiptId: receipt.id, goodsReceiptLineId: receipt.line }],
      },
      "bill"
    );
    return { id: made.id as string, line: made.lines[0].id as string };
  };
  const billed = await receive();
  const unbilled = await receive();
  const mainBill = await bill(billed);
  const paidBill = await bill(await receive());
  const paymentId = await create(
    "/vendor-payments",
    { vendorId, amount: "10.000", method: "cash", allocations: [{ billId: paidBill.id, amount: "10.000" }] },
    "payment"
  );
  // The bill is paid in full, so the note's credit stays unapplied and can go to another bill.
  const debitNoteId = await create(
    "/debit-notes",
    { billId: paidBill.id, reason: `${mark} price`, lines: [{ billLineId: paidBill.line, amount: "1.000" }] },
    "debitNote"
  );
  const vendorReturnId = await create(
    `${at}/vendor-returns`,
    { vendorId, reason: "damaged", lines: [{ goodsReceiptId: unbilled.id, goodsReceiptLineId: unbilled.line, quantity: 1 }] },
    "vendorReturn"
  );
  const adjustmentId = await create(
    `${at}/stock-adjustments`,
    { reason: "damaged", note: mark, lines: [{ variantId, quantityChange: -1 }] },
    "adjustment"
  );
  const transferId = await create(
    "/stock-transfers",
    { fromStoreId: storeId, toStoreId: otherStoreId, note: mark, lines: [{ variantId, quantity: 1 }] },
    "transfer"
  );

  const phone = `+973 3600 000${digit}`;
  const customerId = await create("/customers", { name: `${mark} customer`, phone }, "customer");
  // One running shift per cashier, so the closed one comes first.
  const closedShift = await create(`${at}/shifts`, { registerId: closedRegister, openingCash: "5" }, "shift");
  await post(`${at}/shifts/${closedShift}/close`, { countedCash: "5" }, "shift");
  const reportId = String((await Shift.findById(closedShift))!.reportId);
  const shiftId = await create(`${at}/shifts`, { registerId, openingCash: "50" }, "shift");
  const sell = async () => {
    const sale = await post(
      `${at}/sales`,
      { shiftId, customerId, lines: [{ variantId, quantity: 2, unitPrice: "2.000" }], payments: [{ method: "cash", amount: "4.000" }] },
      "sale"
    );
    return { id: sale.id as string, line: sale.lines[0].id as string };
  };
  const sale = await sell();
  const voidableSale = await sell();
  const returnId = await create(
    `${at}/sales/${sale.id}/returns`,
    { shiftId, lines: [{ saleLineId: sale.line, quantity: 1 }], reason: "defective" },
    "saleReturn"
  );

  return {
    token,
    ids: {
      storeId, otherStoreId, registerId, freeRegister, roleId, orgRole, userId: String(manager._id), invitedUser,
      managerEmail: manager.email, categoryId, spareCategory, taxRateId, vendorId, spareVendor, productId, variantId,
      shirt: idOf(shirt), shirtVariant: shirt.variants[0].id, serviceVariant: service.variants[0].id,
      purchaseOrderId: issuedOrder.id, orderLine: issuedOrder.line, draftOrder: draftOrder.id,
      goodsReceiptId: unbilled.id, receiptLine: unbilled.line, billedReceipt: billed.id, billedReceiptLine: billed.line,
      billId: mainBill.id, billLine: mainBill.line, paidBill: paidBill.id, paymentId, debitNoteId, vendorReturnId,
      adjustmentId, transferId, customerId, shiftId, closedShift, reportId, saleId: sale.id, saleLine: sale.line,
      voidableSale: voidableSale.id, returnId, code, phone,
    },
  };
}

// ==========================================
// The requests
// ==========================================

/** `:name` in a path is that id; `:param=name` uses another record of the same kind. */
interface Case {
  method: string;
  path: string;
  body?: (x: Ids) => unknown;
  /** Body records whose refusal is a 409, by name. */
  conflicts?: string[];
}
const on = (method: string) => (path: string, body?: Case["body"], conflicts?: string[]): Case => ({ method, path, body, conflicts });
const [post, patch, del] = [on("POST"), on("PATCH"), on("DELETE")];

const S = "/stores/:storeId";
const PO = `${S}/purchase-orders`;
const now = () => ++keySeq;

/**
 * Every write that names a record. In the order they are sent with Alpha's own ids, so whatever
 * uses a record comes before what closes, voids or deletes it.
 */
const CASES: Case[] = [
  // Catalog
  post("/categories", (x) => ({ name: `New ${now()}`, parentId: x.categoryId })),
  patch("/categories/:categoryId=spareCategory", (x) => ({ parentId: x.categoryId })),
  post("/products", (x) => ({
    name: `New ${now()}`,
    type: "goods",
    unit: "pcs",
    categoryId: x.categoryId,
    taxPreference: "standard",
    taxRateId: x.taxRateId,
    sales: { sellingPrice: "1.000" },
    purchase: { preferredVendorId: x.vendorId },
    inventory: { trackInventory: true, openingStock: [{ storeId: x.storeId, quantity: 1, unitCost: "1.000" }] },
  })),
  post("/products", (x) => ({
    ...variantExample,
    name: `New ${now()}`,
    categoryId: undefined,
    variants: [{ attributeValues: { Size: "M", Colour: "Red" }, sellingPrice: "1.000", openingStock: [{ storeId: x.storeId, quantity: 1 }] }],
  })),
  patch("/products/:productId", (x) => ({
    categoryId: x.categoryId,
    taxRateId: x.taxRateId,
    purchase: { preferredVendorId: x.vendorId },
  })),
  post("/products/:productId=shirt/variants", (x) => ({
    attributeValues: { Size: "S", Colour: "Blue" },
    sellingPrice: "4.500",
    openingStock: [{ storeId: x.storeId, quantity: 1 }],
  })),
  patch("/products/:productId=shirt/variants/:variantId=shirtVariant", () => ({ sellingPrice: "5.000" })),
  patch("/products/:productId=shirt/variants/:variantId=shirtVariant/deactivate"),
  patch("/products/:productId=shirt/variants/:variantId=shirtVariant/activate"),
  patch("/tax-rates/:taxRateId", () => ({ name: `Renamed ${now()}` })),
  patch("/tax-rates/:taxRateId/default"),

  // Stock
  post(`${S}/stock-adjustments`, (x) => ({ reason: "damaged", lines: [{ variantId: x.variantId, quantityChange: -1 }] })),
  post("/stock-transfers", (x) => ({
    fromStoreId: x.storeId,
    toStoreId: x.otherStoreId,
    lines: [{ variantId: x.variantId, quantity: 1 }],
  })),

  // Purchases
  patch("/vendors/:vendorId", () => ({ paymentTermsDays: 45 })),
  post(PO, (x) => ({ vendorId: x.vendorId, lines: [{ variantId: x.variantId, quantity: 1, unitCost: "1.000" }] })),
  patch(`${PO}/:purchaseOrderId=draftOrder`, (x) => ({
    version: 1,
    vendorId: x.vendorId,
    lines: [{ variantId: x.variantId, quantity: 2, unitCost: "1.000" }],
  })),
  post(
    `${S}/goods-receipts`,
    (x) => ({ purchaseOrderId: x.purchaseOrderId, lines: [{ purchaseOrderLineId: x.orderLine, quantity: 1 }] }),
    // A line that isn't on the order reads as "the order changed since you loaded it".
    ["orderLine"]
  ),
  post(`${S}/goods-receipts`, (x) => ({ vendorId: x.vendorId, lines: [{ variantId: x.variantId, quantity: 1, unitCost: "1.000" }] })),
  post(`${S}/vendor-returns`, (x) => ({
    vendorId: x.vendorId,
    reason: "damaged",
    lines: [{ goodsReceiptId: x.goodsReceiptId, goodsReceiptLineId: x.receiptLine, quantity: 1 }],
  })),
  post(`${S}/vendor-returns`, (x) => ({
    vendorId: x.vendorId,
    reason: "damaged",
    lines: [
      { goodsReceiptId: x.billedReceipt, goodsReceiptLineId: x.billedReceiptLine, quantity: 1, billId: x.billId, billLineId: x.billLine },
    ],
  })),
  post("/bills", (x) => ({
    vendorId: x.vendorId,
    vendorInvoiceNumber: `N-${now()}`,
    lines: [{ goodsReceiptId: x.goodsReceiptId, goodsReceiptLineId: x.receiptLine, quantity: 1 }],
  })),
  post("/bills", (x) => ({
    vendorId: x.vendorId,
    vendorInvoiceNumber: `N-${now()}`,
    lines: [{ variantId: x.serviceVariant, quantity: 1, unitCost: "1.000" }],
  })),
  post("/vendor-payments", (x) => ({
    vendorId: x.vendorId,
    amount: "1.000",
    method: "cash",
    allocations: [{ billId: x.billId, amount: "1.000" }],
  })),
  post("/debit-notes", (x) => ({ billId: x.billId, reason: "Price", lines: [{ billLineId: x.billLine, amount: "0.500" }] })),
  post("/debit-notes/:debitNoteId/apply", (x) => ({ version: 1, applications: [{ billId: x.billId, amount: "0.500" }] })),
  post("/debit-notes/:debitNoteId/void", () => ({ version: 1, reason: "Mistake" })),
  post("/vendor-payments/:paymentId/void", () => ({ version: 1, reason: "Mistake" })),
  post("/bills/:billId=paidBill/void", () => ({ version: 1, reason: "Mistake" })),
  post(`${PO}/:purchaseOrderId=draftOrder/issue`, () => ({ version: 2 })),
  post(`${PO}/:purchaseOrderId/close`, () => ({ version: 2, reason: "Done" })),
  post(`${PO}/:purchaseOrderId=draftOrder/cancel`, () => ({ version: 3, reason: "Done" })),
  del(`${PO}/:purchaseOrderId=draftOrder?version=1`),

  // Till
  patch("/customers/:customerId", () => ({ notes: "Regular" })),
  post("/customers/:customerId/loyalty/adjust", () => ({ points: 5, reason: "Goodwill" })),
  post(`${S}/approvals`, (x) => ({ email: x.managerEmail, password: PASSWORD, action: "sale:refund" })),
  post(`${S}/registers`, () => ({ name: `Counter ${now()}` })),
  patch(`${S}/registers/:registerId`, () => ({ name: `Counter ${now()}` })),
  post(`${S}/sales`, (x) => ({
    shiftId: x.shiftId,
    customerId: x.customerId,
    lines: [{ variantId: x.variantId, quantity: 1, unitPrice: "2.000" }],
    payments: [{ method: "cash", amount: "2.000" }],
  })),
  post(`${S}/sales/:saleId/returns`, (x) => ({
    shiftId: x.shiftId,
    lines: [{ saleLineId: x.saleLine, quantity: 1 }],
    reason: "defective",
  })),
  post(`${S}/sales/:saleId=voidableSale/void`, () => ({ reason: "cashier_error" })),
  post(`${S}/shifts/:shiftId/cash-movements`, () => ({ type: "pay_in", amount: "1.000", reason: "other", note: "Change" })),
  post(`${S}/shifts/:shiftId/counts`, () => ({ countedCash: "50" })),
  post(`${S}/shifts/:shiftId/breaks`, () => ({ type: "prayer" })),
  post(`${S}/shifts/:shiftId/breaks/end`),
  post(`${S}/shifts/:shiftId/close`, () => ({ countedCash: "50" })),
  post(`${S}/shifts`, (x) => ({ registerId: x.freeRegister, openingCash: "5" })),
  post(`${S}/shift-reports/:reportId/read`),
  post("/shift-reports/read-all?storeId=:storeId"),

  // Staff
  post("/users/invite", (x) => ({ email: `n${now()}@new.test`, firstName: "New", lastName: "Hire", roleId: x.roleId, storeId: x.storeId })),
  post("/users/:userId=invitedUser/invite/resend"),
  del("/users/:userId=invitedUser/invite"),
  post("/users/:userId/store-access", (x) => ({ storeId: x.otherStoreId, roleId: x.roleId })),
  patch("/users/:userId/store-access/:storeId", (x) => ({ roleId: x.roleId })),
  patch("/users/:userId/org-role", (x) => ({ roleId: x.orgRole })),
  del("/users/:userId/store-access/:storeId=otherStoreId"),
  patch("/users/:userId/deactivate"),
  patch("/users/:userId/activate"),
  patch("/roles/:roleId", () => ({ name: `Role ${now()}` })),

  // Switching off and deleting
  del("/categories/:categoryId=spareCategory"),
  patch("/tax-rates/:taxRateId/deactivate"),
  patch("/tax-rates/:taxRateId/activate"),
  del("/tax-rates/:taxRateId"),
  del("/products/:productId=shirt/variants/:variantId=shirtVariant"),
  patch("/products/:productId/deactivate"),
  patch("/products/:productId/activate"),
  del("/products/:productId"),
  del("/vendors/:vendorId=spareVendor"),
  del("/customers/:customerId"),
  del("/roles/:roleId"),
  del(`${S}/registers/:registerId=freeRegister`),
  patch(S, () => ({ name: `Store ${now()}` })),
  patch(`${S}/deactivate`),
  patch(`${S}/activate`),
];

/** Writes that name no record: they act on the caller, or create something from plain fields. */
const NO_IDS = new Set([
  ...["signup", "login", "refresh", "logout", "logout-all", "change-password", "verify-password"].map((path) => `POST /auth/${path}`),
  "PATCH /auth/me",
  "POST /users/accept-invite",
  "PATCH /organization",
  "POST /stores",
  "POST /roles",
  "POST /tax-rates",
  "POST /vendors",
  "POST /customers",
  "POST /customers/import",
]);

// ==========================================
// Express's own list of routes
// ==========================================

interface Layer {
  name: string;
  route?: { path: string; methods: Record<string, boolean> };
  regexp: RegExp;
  keys: { name: string }[];
  handle: { stack: Layer[] };
}

/** Express 4 keeps a mounted router's path only as a regular expression; this turns it back. */
function mountPath(layer: Layer): string {
  let next = 0;
  const path = layer.regexp.source
    .replace("^", "")
    .replace("\\/?(?=\\/|$)", "")
    .replace(/\(\?:\\\/\(\[\^\\?\/\]\+\?\)\)/g, () => `/:${layer.keys[next++].name}`)
    .replace(/\\\//g, "/");
  if (/[\\()[\]?*]/.test(path)) throw new Error(`Cannot read the mount path of ${layer.regexp}`);
  return path;
}

function routesOf(stack: Layer[], prefix = ""): { method: string; path: string }[] {
  return stack.flatMap((layer) => {
    if (layer.route) {
      const path = prefix + (layer.route.path === "/" ? "" : layer.route.path);
      return Object.keys(layer.route.methods).map((method) => ({ method: method.toUpperCase(), path }));
    }
    return layer.name === "router" ? routesOf(layer.handle.stack, prefix + mountPath(layer)) : [];
  });
}

const ROUTES = routesOf((app as unknown as { _router: { stack: Layer[] } })._router.stack)
  .filter(({ path }) => path.startsWith(API))
  .map(({ method, path }) => ({ method, path: path.slice(API.length) }));
const TENANT_ROUTES = ROUTES.filter(({ path }) => !path.startsWith("/platform"));
/** Reads need no body, so the ones with an id in the path make their own cases. */
const READS = TENANT_ROUTES.filter(({ method, path }) => method === "GET" && path.includes(":"));
const LISTS = TENANT_ROUTES.filter(({ method, path }) => method === "GET" && path !== "/health");

/** Reads that need another record than the default, or a query term. */
const READ_RECORDS: Record<string, string> = {
  "/stores/:storeId/shifts/:shiftId/report": "/stores/:storeId/shifts/:shiftId=closedShift/report",
  "/stores/:storeId/till/lookup": "/stores/:storeId/till/lookup?code=:code",
};
const readCase = (path: string): Case => ({ method: "GET", path: READ_RECORDS[path] ?? path });

/** Reads that need a query term to answer at all. */
const LOOKUP_TERMS: Record<string, (x: Ids) => string> = {
  "/products/lookup": (x) => `code=${x.code}`,
  "/stores/:storeId/till/lookup": (x) => `code=${x.code}`,
  "/customers/loyalty-balances": (x) => `ids=${x.customerId}`,
  "/customers/lookup": (x) => `phone=${encodeURIComponent(x.phone)}`,
};
/** Query filters whose name differs from the record's. */
const FILTER_RECORDS: Record<string, string> = { cashierId: "userId" };

const fill = (path: string, ids: Ids) =>
  path.replace(/:(\w+)(?:=(\w+))?/g, (_match, param: string, record?: string) => {
    const id = ids[record ?? param];
    if (!id) throw new Error(`No ${record ?? param} for ${path}`);
    return id;
  });

/** The ids a case uses: those in its path, and those its body asks for. */
function recordsOf({ path, body }: Case, ids: Ids) {
  const inPath = [...path.matchAll(/:(\w+)(?:=(\w+))?/g)].map(([, param, record]) => record ?? param);
  const inBody = new Set<string>();
  body?.(
    new Proxy(ids, {
      get(target, name: string) {
        if (!target[name]) throw new Error(`No ${name} for ${path}`);
        inBody.add(name);
        return target[name];
      },
    })
  );
  return { inPath, all: [...new Set([...inPath, ...inBody])] };
}

// ==========================================
// Watching the database and the answers
// ==========================================

/** A hash over every document of every collection. */
async function databaseHash(): Promise<string> {
  const { md5 } = await mongoose.connection.db!.command({ dbHash: 1 });
  return md5;
}

/** Every record id of an organization, whatever the collection. */
async function recordIds(organizationId: unknown): Promise<Set<string>> {
  const collections = Object.values(mongoose.connection.collections);
  const found = await Promise.all(collections.map((c) => c.find({ organizationId } as object).project({ _id: 1 }).toArray()));
  return new Set([String(organizationId), ...found.flat().map((doc) => String(doc._id))]);
}

/** What an answer shows of Bravo's, beyond what the request itself said. */
function leaked(answer: string, bravoIds: Set<string>, sent: string): string[] {
  const ids = (answer.match(/[0-9a-f]{24}/g) ?? []).filter((id) => bravoIds.has(id) && !sent.includes(id));
  return [...new Set([...ids, ...(/bravo/i.test(answer) && !/bravo/i.test(sent) ? ["the name BRAVO"] : [])])];
}

async function seedBoth() {
  const alpha = await seedTenant("ALPHA", 1);
  const bravo = await seedTenant("BRAVO", 2);
  const bravoOrg = await Organization.findOne({ slug: "bravo" });
  const bravoIds = await recordIds(bravoOrg!._id);
  expect(Object.keys(alpha.ids).filter((name) => !alpha.ids[name] || !bravo.ids[name])).toEqual([]);
  expect(bravoIds.size).toBeGreaterThan(50);
  return { alpha, bravo, bravoIds };
}

const show = (method: string, path: string, status: number, body: unknown) => `${method} ${path} → ${status} ${JSON.stringify(body).slice(0, 220)}`;

// ==========================================
// Tests
// ==========================================

describe("tenant isolation", () => {
  it("covers every route", () => {
    expect(ROUTES.length).toBeGreaterThan(150);
    const keyOf = ({ method, path }: { method: string; path: string }) => `${method} ${path.replace(/\?.*/, "").replace(/=\w+/g, "")}`;
    const covered = new Set(CASES.map(keyOf));
    const writes = TENANT_ROUTES.filter(({ method }) => method !== "GET").map(keyOf);
    expect(writes.filter((route) => !covered.has(route) && !NO_IDS.has(route))).toEqual([]);
    // Nothing left over from a route that was renamed or removed, and nothing excused that has an id.
    expect([...covered, ...NO_IDS].filter((route) => !writes.includes(route))).toEqual([]);
    expect([...NO_IDS].filter((route) => route.includes(":"))).toEqual([]);
  });

  it(
    "refuses another organization's ids on every route, and changes nothing",
    async () => {
      const { alpha, bravo, bravoIds } = await seedBoth();
      const cases = [...READS.map(({ path }) => readCase(path)), ...CASES];
      const failures: string[] = [];
      let before = await databaseHash();
      let attempts = 0;

      for (const item of cases) {
        const { inPath, all } = recordsOf(item, alpha.ids);
        const notStore = all.filter((name) => name !== "storeId");
        const swaps = [...all.map((name) => [name]), notStore, all].filter((names) => names.length > 0);
        const unique = [...new Map(swaps.map((names) => [names.join(), names])).values()];
        for (const names of unique) {
          const ids = { ...alpha.ids, ...Object.fromEntries(names.map((name) => [name, bravo.ids[name]])) };
          const path = fill(item.path, ids);
          const body = item.body?.(ids);
          const res = await send(alpha.token, item.method, path, body);
          attempts += 1;
          const label = `${show(item.method, item.path, res.status, res.body)} [Bravo's ${names.join(", ")}]`;
          // A record in the path is simply not there; one in the body may be reported as a bad field.
          const refused = names.some((name) => inPath.includes(name)) ? [403, 404] : [400, 403, 404];
          if (names.length === 1 && item.conflicts?.includes(names[0])) refused.push(409);
          if (!refused.includes(res.status)) failures.push(`not refused: ${label}`);
          const shown = leaked(JSON.stringify(res.body), bravoIds, path + JSON.stringify(body ?? {}));
          if (shown.length) failures.push(`shows ${shown.join(", ")}: ${label}`);
          const after = await databaseHash();
          if (after !== before) failures.push(`changed the database: ${label}`);
          before = after;
        }
      }
      expect(failures).toEqual([]);
      expect(attempts).toBeGreaterThan(cases.length);

      // The same requests with Alpha's own ids get through, so it was the ids that were refused.
      for (const item of cases) {
        const res = await send(alpha.token, item.method, fill(item.path, alpha.ids), item.body?.(alpha.ids));
        if (res.status >= 300 && res.status !== 409) failures.push(`own ids refused: ${show(item.method, item.path, res.status, res.body)}`);
      }
      expect(failures).toEqual([]);
    },
    TIMEOUT
  );

  it(
    "shows nothing of another organization in any list, filter, search or lookup",
    async () => {
      const { alpha, bravo, bravoIds } = await seedBoth();
      const { paths } = (await request.get("/api-docs.json")).body as {
        paths: Record<string, Record<string, { parameters?: { in: string; name: string }[] }>>;
      };
      const failures: string[] = [];
      const read = async (path: string) => {
        const res = await send(alpha.token, "GET", path);
        const shown = leaked(JSON.stringify(res.body), bravoIds, decodeURIComponent(path));
        if (shown.length) failures.push(`shows ${shown.join(", ")}: ${show("GET", path, res.status, res.body)}`);
        return res;
      };

      let filters = 0;
      for (const { path } of LISTS) {
        const own = fill(readCase(path).path.replace(/\?.*/, ""), alpha.ids);
        const term = LOOKUP_TERMS[path];
        const plain = await read(term ? `${own}?${term(alpha.ids)}` : own);
        if (plain.status !== 200) failures.push(`own read refused: ${show("GET", path, plain.status, plain.body)}`);
        if (term) {
          const theirs = await read(`${own}?${term(bravo.ids)}`);
          if (![200, 404].includes(theirs.status)) failures.push(`lookup: ${show("GET", path, theirs.status, theirs.body)}`);
        }

        const documented = paths[API + path.replace(/:(\w+)/g, "{$1}")]?.get;
        if (!documented) failures.push(`not in Swagger, so its filters are unknown: ${path}`);
        for (const { in: where, name } of documented?.parameters ?? []) {
          if (where !== "query") continue;
          if (name === "q" || name === "search") await read(`${own}?${name}=bravo`);
          if (!name.endsWith("Id")) continue;
          const id = bravo.ids[FILTER_RECORDS[name] ?? name];
          if (!id) {
            failures.push(`no Bravo record for the filter ${name} of ${path}`);
            continue;
          }
          filters += 1;
          const res = await read(`${own}?${name}=${id}`);
          // An empty list is as good as a refusal; `read` has checked that it shows nothing.
          if (![200, 400, 403, 404].includes(res.status)) failures.push(`filter ${name}: ${show("GET", path, res.status, res.body)}`);
        }
      }
      expect(failures).toEqual([]);
      expect(filters).toBeGreaterThan(40);
    },
    TIMEOUT
  );

  it("does not replay another organization's answer for the same idempotency key", async () => {
    const { alpha, bravo, bravoIds } = await seedBoth();
    const key = "shared-key-0001";
    const adjust = (tenant: Tenant) =>
      request
        .post(`${API}/stores/${tenant.ids.storeId}/stock-adjustments`)
        .set("Authorization", `Bearer ${tenant.token}`)
        .set("Idempotency-Key", key)
        .send({ reason: "damaged", lines: [{ variantId: tenant.ids.variantId, quantityChange: -1 }] });
    expect((await adjust(bravo)).status).toBe(201);
    const res = await adjust(alpha);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.headers["idempotent-replayed"]).not.toBe("true");
    expect(leaked(JSON.stringify(res.body), bravoIds, "")).toEqual([]);
  }, TIMEOUT);

  it("keeps organization users out of every platform route", async () => {
    const { token } = await seedTenant("ALPHA", 1);
    const id = String((await Organization.findOne({ slug: "alpha" }))!._id);
    const guarded = ROUTES.filter(({ path }) => path.startsWith("/platform") && !/\/auth\/(login|refresh|logout)$/.test(path));
    expect(guarded.length).toBeGreaterThan(6);
    for (const { method, path } of guarded) {
      const res = await send(token, method, path.replace(":id", id), method === "GET" ? undefined : { reason: "None" });
      expect([401, 403], show(method, path, res.status, res.body)).toContain(res.status);
    }
  }, TIMEOUT);
});
