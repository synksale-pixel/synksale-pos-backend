/**
 * Purpose: Phase 4e reports over HTTP: the daily report, the sales report and its items, and the
 * VAT summary. Figures worked out by hand, the documented shapes, breakdowns that add up, local
 * days and hours, who sees which stores, tenant isolation, and India's HSN summary.
 */
import mongoose from "mongoose";
import { beforeEach, describe, expect, it } from "vitest";
import { request } from "../helpers/testApp";
import { Organization } from "../../src/models/organization.model";
import { User } from "../../src/models/user.model";
import { Role } from "../../src/models/role.model";
import { Store } from "../../src/models/store.model";
import { Register } from "../../src/models/register.model";
import { Sale } from "../../src/models/sale.model";
import { Shift } from "../../src/models/shift.model";
import { Category } from "../../src/models/category.model";
import { Product } from "../../src/models/product.model";
import { seedDefaultRolesForOrganization } from "../../src/services/roleSeed.service";
import { seedDefaultTaxRates } from "../../src/services/taxRate.service";
import { generateAccessToken } from "../../src/services/auth.service";
import { SaleReturn } from "../../src/models/saleReturn.model";
import { localDate } from "../../src/services/shift.service";
import { backfillSaleCosts } from "../../src/services/saleCostsMigration.service";
import {
  DailyReportDataSchema,
  SalesReportDataSchema,
  SalesReportItemsDataSchema,
  VatReportDataSchema,
} from "../../src/validators/responses";
import { businessCustomerExample } from "../../src/docs/customer.openapi";

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

interface Person {
  id: string;
  token: string;
}

async function person(
  orgId: unknown,
  firstName: string,
  opts: { orgRoleId?: unknown; storeAccess?: { storeId: unknown; roleId: unknown }[] }
): Promise<Person> {
  const user = await User.create({
    organizationId: orgId,
    email: `${firstName.toLowerCase()}-${new mongoose.Types.ObjectId()}@test.test`,
    passwordHash: "SecurePassword123",
    firstName,
    lastName: "Ali",
    isActive: true,
    orgRoleId: opts.orgRoleId ?? null,
    storeAccess: opts.storeAccess ?? [],
  });
  const id = user._id.toString();
  return { id, token: generateAccessToken({ userId: id, organizationId: String(orgId), isSuperAdmin: false }) };
}

let keySeq = 0;
async function post(p: Person, path: string, body: Record<string, unknown>) {
  const res = await request
    .post(`/api/v1${path}`)
    .set(auth(p.token))
    .set("Idempotency-Key", `report-key-${Date.now()}-${++keySeq}`)
    .send(body);
  expect(res.status, `${path} ${JSON.stringify(res.body)}`).toBeLessThan(300);
  return res.body.data;
}
const get = (p: Person, path: string, query: Record<string, string | number> = {}) =>
  request.get(`/api/v1${path}`).query(query).set(auth(p.token));

async function ok(p: Person, path: string, query: Record<string, string | number> = {}) {
  const res = await get(p, path, query);
  expect(res.status, `${path} ${JSON.stringify(res.body)}`).toBe(200);
  return res.body.data;
}
// Each parses against the documented schema, so the contract and the answer cannot drift apart.
const dailyOf = async (p: Person, store: string, query = {}) =>
  DailyReportDataSchema.strict().parse(await ok(p, `/stores/${store}/reports/daily`, query)).report;
const salesOf = async (p: Person, query = {}) => SalesReportDataSchema.strict().parse(await ok(p, "/reports/sales", query)).report;
const itemsOf = async (p: Person, query = {}) => SalesReportItemsDataSchema.strict().parse(await ok(p, "/reports/sales/items", query));
const vatOf = async (p: Person, query = {}) => VatReportDataSchema.strict().parse(await ok(p, "/reports/vat", query)).report;

async function makeOrg(slug: string, currency = "BHD", timezone = "Asia/Bahrain") {
  const org = await Organization.create({
    name: slug,
    slug,
    contactEmail: `owner@${slug}.test`,
    contactPhone: "+973 1234 5678",
    approvalStatus: "approved",
    isActive: true,
    settings: { currency, timezone },
  });
  await seedDefaultRolesForOrganization(org._id);
  await seedDefaultTaxRates(org._id, currency);
  const roles = await Role.find({ organizationId: org._id });
  const role = (name: string) => roles.find((r) => r.slug === name)!._id;
  return { orgId: org._id, role, admin: await person(org._id, "Owner", { orgRoleId: role("org_admin") }) };
}

async function makeStore(admin: Person, code: string, trn: string | null, body: Record<string, unknown> = {}) {
  const { store } = await post(admin, "/stores", {
    name: code,
    code,
    address: { line1: "Road 2", city: "Manama", state: "Capital", country: "Bahrain", postalCode: "324" },
    countryCode: "BH",
    timezone: "Asia/Bahrain",
    ...body,
  });
  await Store.updateOne({ _id: store._id }, { $set: { invoicePrefix: code, taxRegistrationNumber: trn } });
  return { id: store._id as string, registerId: String((await Register.findOne({ storeId: store._id }))!._id) };
}

async function makeProduct(admin: Person, name: string, price: string, extra: Record<string, unknown> = {}) {
  const { product } = await post(admin, "/products", {
    name,
    type: "service",
    unit: "pcs",
    taxPreference: "standard",
    sales: { sellingPrice: price },
    ...extra,
  });
  return { variantId: product.variants[0].id as string, productId: (product.id ?? product._id) as string, price };
}
type Item = Awaited<ReturnType<typeof makeProduct>>;

const TRN_A = "220000123400002";
const TRN_B = "220000999900002";

let orgId: mongoose.Types.ObjectId;
let role: (slug: string) => unknown;
let admin: Person;
let cashier: Person;
let manager: Person;
let accountant: Person;
let cashierB: Person;
let storeA: string;
let storeB: string;
let register2: string;
let drinks: string;
let hot: string;
let coffee: Item;
let tea: Item;
let wrap: Item;
let cashierShift: string;
let managerShift: string;
let shiftB: string;
let first: { id: string; number: string; lines: { id: string }[] };
let today: string;

const openShift = async (p: Person, store: string, registerId: string) =>
  (await post(p, `/stores/${store}/shifts`, { registerId, openingCash: "50" })).shift.id as string;
const line = (item: Item, quantity: number, extra: Record<string, unknown> = {}) => ({
  variantId: item.variantId,
  quantity,
  unitPrice: item.price,
  ...extra,
});
const sell = async (p: Person, store: string, shiftId: string, body: Record<string, unknown>) =>
  (await post(p, `/stores/${store}/sales`, { shiftId, ...body })).sale;
const closeShift = (p: Person, store: string, shift: string, countedCash: string) =>
  post(p, `/stores/${store}/shifts/${shift}/close`, { countedCash });
/** Moves a sale in time; Mongoose keeps createdAt immutable, so past it. */
const moveSale = (id: string, date: string, createdAt: string) =>
  Sale.collection.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: { date, createdAt: new Date(createdAt) } });

/**
 * Store A: the cashier sells 4 coffees (11.000) and 2 zero-rated teas (2.200); the manager sells a
 * coffee and a wrap at half price (3.000, on two cards), voids a coffee (2.750) and takes one of
 * the four coffees back (2.750). Store B: one coffee (2.750) to a business.
 */
beforeEach(async () => {
  ({ orgId, role, admin } = await makeOrg("alnoor"));
  const a = await makeStore(admin, "SEEF", TRN_A);
  const b = await makeStore(admin, "RIFFA", TRN_B);
  storeA = a.id;
  storeB = b.id;
  register2 = (await post(admin, `/stores/${storeA}/registers`, { name: "Counter 2" })).register._id;

  const category = async (name: string, parentId?: string) => {
    const created = (await post(admin, "/categories", { name, ...(parentId ? { parentId } : {}) })).category;
    return (created.id ?? created._id) as string;
  };
  drinks = await category("Drinks");
  hot = await category("Hot drinks", drinks);
  coffee = await makeProduct(admin, "Coffee", "2.750", { categoryId: hot, sku: "COF" });
  tea = await makeProduct(admin, "Tea", "1.100", { categoryId: drinks, taxPreference: "zero_rated" });
  wrap = await makeProduct(admin, "Wrap", "0.500");

  const at = (storeId: string, slug: string) => ({ storeId, roleId: role(slug) });
  cashier = await person(orgId, "Ahmed", { storeAccess: [at(storeA, "cashier")] });
  manager = await person(orgId, "Maryam", { storeAccess: [at(storeA, "store_manager")] });
  cashierB = await person(orgId, "Omar", { storeAccess: [at(storeB, "cashier")] });
  accountant = await person(orgId, "Huda", { orgRoleId: role("accountant") });
  cashierShift = await openShift(cashier, storeA, a.registerId);
  managerShift = await openShift(manager, storeA, register2);
  shiftB = await openShift(cashierB, storeB, b.registerId);

  first = await sell(cashier, storeA, cashierShift, {
    lines: [line(coffee, 4)],
    payments: [{ method: "card", amount: "5.000" }, { method: "cash", amount: "6.000" }],
  });
  await sell(cashier, storeA, cashierShift, { lines: [line(tea, 2)], payments: [{ method: "wallet", amount: "2.200" }] });
  await sell(manager, storeA, managerShift, {
    lines: [line(coffee, 1), line(wrap, 1, { discount: "0.250" })],
    payments: [{ method: "card", amount: "1.000" }, { method: "card", amount: "2.000" }],
  });
  const voided = await sell(manager, storeA, managerShift, { lines: [line(coffee, 1)], payments: [{ method: "cash", amount: "2.750" }] });
  await post(manager, `/stores/${storeA}/sales/${voided.id}/void`, { reason: "cashier_error" });
  await post(manager, `/stores/${storeA}/sales/${first.id}/returns`, {
    shiftId: managerShift,
    lines: [{ saleLineId: first.lines[0].id, quantity: 1 }],
    reason: "defective",
    refunds: [{ method: "cash", amount: "2.750" }],
  });
  const { customer } = await post(admin, "/customers", businessCustomerExample);
  await sell(cashierB, storeB, shiftB, {
    customerId: customer.id ?? customer._id,
    lines: [line(coffee, 1)],
    payments: [{ method: "cash", amount: "2.750" }],
  });
  today = (await Sale.findOne({ number: first.number }))!.date;
});

const FIGURES_A = {
  sales: {
    count: 4,
    gross: "19.200",
    discounts: "0.250",
    loyaltyValue: "0.000",
    tax: "1.523",
    total: "18.950",
    average: "4.738",
    units: 9,
  },
  returns: { count: 1, total: "2.750", units: 1 },
  voids: { count: 1, total: "2.750", units: 1 },
  netSales: "13.450",
  netTax: "1.023",
  netExcludingTax: "12.427",
  // Services without a cost price: nothing is known about their cost.
  cost: null,
  grossProfit: null,
  uncostedSales: "12.427",
  cashRounding: "0.000",
};
const uncosted = (uncostedSales: string) => ({ cost: null, grossProfit: null, uncostedSales });
const METHODS_A = [
  { method: "cash", count: 2, amount: "8.750", refunded: "5.500", net: "3.250" },
  { method: "card", count: 2, amount: "8.000", refunded: "0.000", net: "8.000" },
  { method: "wallet", count: 1, amount: "2.200", refunded: "0.000", net: "2.200" },
  { method: "bank_transfer", count: 0, amount: "0.000", refunded: "0.000", net: "0.000" },
];

describe("daily report", () => {
  it("adds up the day", async () => {
    const report = await dailyOf(manager, storeA);
    expect(report).toMatchObject({
      store: { id: storeA, name: "SEEF" },
      date: today,
      timezone: "Asia/Bahrain",
      currency: { code: "BHD", decimals: 3 },
      final: false,
      figures: FIGURES_A,
    });
    expect([...report.byPaymentMethod].sort((a, b) => a.method.localeCompare(b.method))).toEqual(
      [...METHODS_A].sort((a, b) => a.method.localeCompare(b.method))
    );
    expect(report.byTaxRate).toEqual([
      {
        taxPreference: "standard",
        name: "VAT 10%",
        rate: 10,
        sales: { taxableAmount: "15.227", taxAmount: "1.523" },
        creditNotes: { taxableAmount: "5.000", taxAmount: "0.500" },
        net: { taxableAmount: "10.227", taxAmount: "1.023" },
        components: [{ name: "VAT", rate: 10, taxAmount: "1.023" }],
      },
      {
        taxPreference: "zero_rated",
        name: null,
        rate: 0,
        sales: { taxableAmount: "2.200", taxAmount: "0.000" },
        creditNotes: { taxableAmount: "0.000", taxAmount: "0.000" },
        net: { taxableAmount: "2.200", taxAmount: "0.000" },
        components: [],
      },
    ]);
    expect(report.byHour).toHaveLength(24);
    expect(report.byHour.reduce((sum, row) => sum + row.count, 0)).toBe(4);
    expect(report.topItems.map((i) => [i.name, i.quantity, i.returnedQuantity, i.total, i.net])).toEqual([
      ["Coffee", 6, 2, "16.500", "11.000"],
      ["Tea", 2, 0, "2.200", "2.200"],
      ["Wrap", 1, 0, "0.250", "0.250"],
    ]);
    expect(report.topItems[0]).toMatchObject({ ...{ variantId: coffee.variantId, productId: coffee.productId, sku: "COF" }, category: { id: hot, name: "Hot drinks", parentId: drinks } });
    expect(report.topItems[1].category).toEqual({ id: drinks, name: "Drinks", parentId: null });
    expect(report.topItems[2].category).toBeNull();
  });

  it("counts only closed shifts as cash, and is final once the day and its shifts are over", async () => {
    expect((await dailyOf(manager, storeA)).cash).toMatchObject({ shiftCount: 0, openShiftCount: 2, expected: "0.000" });
    await closeShift(cashier, storeA, cashierShift, "55.500"); // 0.500 short of 56.000
    expect((await dailyOf(manager, storeA)).cash).toEqual({
      shiftCount: 1,
      openShiftCount: 1,
      opening: "50.000",
      salesCash: "6.000",
      refundsCash: "0.000",
      payIns: "0.000",
      payOuts: "0.000",
      drops: "0.000",
      expected: "56.000",
      counted: "55.500",
      variance: "-0.500",
    });

    const past = "2026-01-05";
    await Shift.updateOne({ _id: managerShift }, { $set: { date: past } });
    expect((await dailyOf(manager, storeA, { date: past })).final).toBe(false); // still running
    await closeShift(manager, storeA, managerShift, "47.250");
    const report = await dailyOf(manager, storeA, { date: past });
    expect(report.final).toBe(true);
    expect(report.cash).toMatchObject({ shiftCount: 1, openShiftCount: 0, counted: "47.250" });
    expect(report.figures.sales).toMatchObject({ count: 0, total: "0.000", average: "0.000", units: 0 });
    expect(report).toMatchObject({ byTaxRate: [], topItems: [] });
    expect((await dailyOf(manager, storeA)).final).toBe(false); // today is never final
  });

  it("refuses a future or malformed day", async () => {
    const tomorrow = localDate(new Date(Date.now() + 36 * 60 * 60 * 1000), "Asia/Bahrain");
    for (const date of [tomorrow, "2026-02-30", "yesterday"]) {
      const res = await get(manager, `/stores/${storeA}/reports/daily`, { date });
      expect(res.status, date).toBe(400);
      expect(JSON.stringify(res.body)).toContain('"date"');
    }
  });

  it("needs report:view_store and sale:read at the store, and shift:read for the cash", async () => {
    expect((await get(cashier, `/stores/${storeA}/reports/daily`)).status).toBe(403);
    expect((await get(manager, `/stores/${storeB}/reports/daily`)).status).toBe(403);
    expect((await request.get(`/api/v1/stores/${storeA}/reports/daily`)).status).toBe(401);
    expect((await dailyOf(accountant, storeB)).figures.netSales).toBe("2.750");

    const auditor = await Role.create({
      organizationId: orgId,
      name: "Auditor",
      slug: "auditor",
      scope: "store",
      permissions: ["report:view_store", "sale:read"],
    });
    const viewer = await person(orgId, "Vera", { storeAccess: [{ storeId: storeA, roleId: auditor._id }] });
    const report = await dailyOf(viewer, storeA);
    expect(report.cash).toBeNull();
    expect(report.figures).toEqual({ ...FIGURES_A, uncostedSales: null }); // no inventory:read
  });

  it("stays readable for a deactivated store, with an upper-case id", async () => {
    await Store.updateOne({ _id: storeA }, { $set: { isActive: false } });
    expect((await dailyOf(admin, storeA.toUpperCase())).figures.netSales).toBe("13.450");
  });
});

describe("sales report", () => {
  it("breaks one store's sales down, every way adding up to the figures", async () => {
    const report = await salesOf(manager);
    expect(report).toMatchObject({ from: today, to: today, figures: FIGURES_A, itemCount: 3 });
    expect(report.byDay).toEqual([{ date: today, count: 4, total: "18.950", refunds: "5.500", netSales: "13.450" }]);
    expect(report.byStore).toEqual([
      { store: { id: storeA, name: "SEEF" }, count: 4, total: "18.950", refunds: "5.500", netSales: "13.450" },
    ]);
    // Refunds count against the manager, who processed them.
    expect(report.byCashier).toEqual([
      {
        cashier: { id: cashier.id, name: "Ahmed Ali" },
        count: 2,
        total: "13.200",
        refunds: "0.000",
        netSales: "13.200",
        discounts: "0.000",
        returns: { count: 0, total: "0.000" },
        voids: { count: 0, total: "0.000" },
      },
      {
        cashier: { id: manager.id, name: "Maryam Ali" },
        count: 2,
        total: "5.750",
        refunds: "5.500",
        netSales: "0.250",
        discounts: "0.250",
        returns: { count: 1, total: "2.750" },
        voids: { count: 1, total: "2.750" },
      },
    ]);
    expect(report.byCategory).toEqual([
      { category: { id: hot, name: "Hot drinks", parentId: drinks }, count: 3, total: "16.500", refunds: "5.500", netSales: "11.000", ...uncosted("10.000") },
      { category: { id: drinks, name: "Drinks", parentId: null }, count: 1, total: "2.200", refunds: "0.000", netSales: "2.200", ...uncosted("2.200") },
      { category: null, count: 1, total: "0.250", refunds: "0.000", netSales: "0.250", ...uncosted("0.227") },
    ]);
    expect(report.returnsByReason).toEqual([{ reason: "defective", count: 1, total: "2.750" }]);
    expect(report.discountedSales).toEqual({ count: 1, total: "3.000", discounts: "0.250" });
    expect(report.topItems.map((i) => i.name)).toEqual(["Coffee", "Tea", "Wrap"]);
  });

  it("counts a sale once per category, however many of its items are in it", async () => {
    const latte = await makeProduct(admin, "Latte", "3.000", { categoryId: hot });
    await sell(cashier, storeA, cashierShift, {
      lines: [line(coffee, 1), line(latte, 1), line(tea, 1)],
      payments: [{ method: "card", amount: "6.850" }],
    });
    const report = await salesOf(manager);
    expect(report.byCategory.map((row) => [row.category?.name ?? null, row.count])).toEqual([["Hot drinks", 4], ["Drinks", 2], [null, 1]]);
  });

  it("uses the category a product is in now; a deleted one is none", async () => {
    await Product.updateOne({ _id: coffee.productId }, { $set: { categoryId: drinks } });
    expect((await salesOf(manager)).byCategory.map((r) => [r.category?.name ?? null, r.count, r.netSales])).toEqual([
      ["Drinks", 4, "13.200"],
      [null, 1, "0.250"],
    ]);
    await Category.updateOne({ _id: drinks }, { $set: { isDelete: true } });
    expect((await salesOf(manager)).byCategory).toEqual([
      { category: null, count: 4, total: "18.950", refunds: "5.500", netSales: "13.450", ...uncosted("12.427") },
    ]);
  });

  it("covers every store for org roles, one store with storeId, one cashier with cashierId", async () => {
    const all = await salesOf(accountant);
    expect(all.figures).toMatchObject({ sales: { count: 5, total: "21.700" }, netSales: "16.200" });
    expect(all.byStore.map((row) => [row.store.name, row.netSales])).toEqual([["SEEF", "13.450"], ["RIFFA", "2.750"]]);

    expect((await salesOf(admin, { storeId: storeB.toUpperCase() })).figures.netSales).toBe("2.750");

    const one = await salesOf(admin, { cashierId: manager.id });
    expect(one.figures).toMatchObject({ sales: { count: 2 }, returns: { count: 1 }, voids: { count: 1 }, netSales: "0.250" });
    expect(one.byStore).toHaveLength(2); // stores with no sales stay listed
    expect(one.byCashier.map((row) => row.cashier.id)).toEqual([manager.id]);
    expect((await itemsOf(admin, { cashierId: cashier.id })).items.map((i) => [i.name, i.quantity, i.returnedQuantity])).toEqual([
      ["Coffee", 4, 0],
      ["Tea", 2, 0],
    ]);
  });

  it("uses each sale's local day and its store's local hour", async () => {
    // 22:30 UTC on the 10th: 01:30 on the 11th in Bahrain. Intl accepts this spelling, MongoDB does not.
    await Store.updateOne({ _id: storeB }, { $set: { timezone: "asia/kolkata" } });
    const saleB = (await Sale.findOne({ storeId: storeB }))!;
    await moveSale(first.id, "2026-03-11", "2026-03-10T22:30:00Z");
    await moveSale(String(saleB._id), "2026-03-11", "2026-03-10T22:30:00Z");
    const report = await salesOf(admin, { from: "2026-03-10", to: "2026-03-12" });
    expect(report.byDay.map((row) => [row.date, row.count, row.total])).toEqual([
      ["2026-03-10", 0, "0.000"],
      ["2026-03-11", 2, "13.750"],
      ["2026-03-12", 0, "0.000"],
    ]);
    // Today's return of that sale is today's, not March's.
    expect(report.figures).toMatchObject({ returns: { count: 0 }, netSales: "13.750" });
    expect(report.byHour.filter((row) => row.count > 0)).toEqual([
      { hour: 1, count: 1, total: "11.000" },
      { hour: 4, count: 1, total: "2.750" },
    ]);
    expect((await salesOf(manager)).figures).toMatchObject({ sales: { count: 3 }, returns: { count: 1 } });
  });

  it("answers an empty period with zeros", async () => {
    const report = await salesOf(admin, { from: "2026-01-01", to: "2026-01-31" });
    expect(report.byDay).toHaveLength(31);
    expect(report).toMatchObject({ itemCount: 0, topItems: [], byCategory: [], byCashier: [], returnsByReason: [] });
    expect(report.figures).toMatchObject({ netSales: "0.000", sales: { average: "0.000" } });
  });

  it("needs both permissions at the same store", async () => {
    expect((await get(cashier, "/reports/sales")).status).toBe(403);
    expect((await get(cashier, "/reports/sales/items")).status).toBe(403);
    expect((await get(manager, "/reports/sales", { storeId: storeB })).status).toBe(403);

    const readsOnly = await Role.create({ organizationId: orgId, name: "Reads", slug: "reads", scope: "store", permissions: ["sale:read"] });
    // Reports at A (as a cashier), sales at B: both permissions, but never together.
    const split = await person(orgId, "Sami", {
      storeAccess: [{ storeId: storeA, roleId: role("cashier") }, { storeId: storeB, roleId: readsOnly._id }],
    });
    expect((await get(split, "/reports/sales")).status).toBe(403);
    // Cashier at B, manager at A: only A is covered.
    const both = await person(orgId, "Noor", {
      storeAccess: [{ storeId: storeA, roleId: role("store_manager") }, { storeId: storeB, roleId: role("cashier") }],
    });
    expect((await salesOf(both)).byStore.map((row) => row.store.name)).toEqual(["SEEF"]);
  });

  it("refuses bad ranges and paging", async () => {
    for (const query of [{ from: "2026-01-02" }, { from: "2026-01-02", to: "2026-01-01" }, { from: "2025-01-01", to: "2026-12-31" }]) {
      expect((await get(admin, "/reports/sales", query)).status).toBe(400);
      expect((await get(admin, "/reports/vat", query)).status).toBe(400);
    }
    for (const query of [{ limit: 501 }, { page: 0 }, { sort: "margin" }, { order: "up" }]) {
      expect((await get(admin, "/reports/sales/items", query)).status).toBe(400);
    }
  });
});

describe("sales report items", () => {
  it("pages and sorts every item", async () => {
    const names = async (query: Record<string, string | number>) => (await itemsOf(manager, query)).items.map((i) => i.name);
    expect(await names({})).toEqual(["Coffee", "Tea", "Wrap"]);
    expect(await names({ order: "asc" })).toEqual(["Wrap", "Tea", "Coffee"]);
    expect(await names({ sort: "name" })).toEqual(["Coffee", "Tea", "Wrap"]);
    expect(await names({ sort: "name", order: "desc" })).toEqual(["Wrap", "Tea", "Coffee"]);
    expect((await names({ sort: "returnedQuantity" }))[0]).toBe("Coffee");

    const page = await itemsOf(manager, { limit: 2, page: 2 });
    expect(page.items.map((i) => i.name)).toEqual(["Wrap"]);
    expect(page.pagination).toEqual({ page: 2, limit: 2, total: 3, totalPages: 2 });
    expect((await itemsOf(manager, { page: 99 })).items).toEqual([]);
  });

  it("lists an item only returned in the period, and names items as last sold", async () => {
    await moveSale(first.id, "2026-03-11", "2026-03-11T09:00:00Z");
    await Sale.collection.updateOne({ _id: new mongoose.Types.ObjectId(first.id) }, { $set: { "lines.0.name": "Old name" } });
    expect((await itemsOf(manager)).items[0].name).toBe("Tea"); // coffee: 5.500 sold, 5.500 credited
    const coffeeRow = (await itemsOf(manager)).items.find((i) => i.variantId === coffee.variantId)!;
    expect(coffeeRow).toMatchObject({ name: "Coffee", quantity: 2, returnedQuantity: 2, total: "5.500", net: "0.000" });

    await Sale.collection.updateMany({ storeId: new mongoose.Types.ObjectId(storeA) }, { $set: { date: "2026-03-11" } });
    const [only, ...rest] = (await itemsOf(manager)).items;
    expect(rest).toEqual([]);
    expect(only).toMatchObject({ name: "Coffee", quantity: 0, returnedQuantity: 2, total: "0.000", net: "-5.500" });
  });
});

describe("filters", () => {
  it("keeps the sales paid, and the credit notes refunded, by one method", async () => {
    const card = await salesOf(manager, { paymentMethod: "card" });
    // The cash and card sale counts in full; both refunds were in cash.
    expect(card.figures).toMatchObject({ sales: { count: 2, total: "14.000", units: 6 }, returns: { count: 0 }, voids: { count: 0 }, netSales: "14.000" });
    expect(card.byPaymentMethod.find((row) => row.method === "cash")).toMatchObject({ count: 1, amount: "6.000", refunded: "0.000" });
    expect(card.byCategory.map((row) => [row.category?.name ?? null, row.count, row.netSales])).toEqual([["Hot drinks", 2, "13.750"], [null, 1, "0.250"]]);
    expect(card.itemCount).toBe(2);

    expect((await salesOf(manager, { paymentMethod: "cash" })).figures).toMatchObject({
      sales: { count: 2, total: "13.750" },
      returns: { count: 1, units: 1 },
      voids: { count: 1, units: 1 },
      netSales: "8.250",
    });
    expect((await itemsOf(manager, { paymentMethod: "wallet" })).items.map((i) => i.name)).toEqual(["Tea"]);
    expect((await get(manager, "/reports/sales", { paymentMethod: "cheque" })).status).toBe(400);
  });

  it("finds items by name or SKU and by category, and pages what is left", async () => {
    const names = async (query: Record<string, string | number>) => (await itemsOf(manager, query)).items.map((i) => i.name);
    expect(await names({ search: " OFF " })).toEqual(["Coffee"]);
    expect(await names({ search: "cof" })).toEqual(["Coffee"]);
    expect(await names({ search: "." })).toEqual([]); // plain text, not a pattern
    expect(await names({ categoryId: drinks })).toEqual(["Coffee", "Tea"]);
    expect(await names({ categoryId: drinks.toUpperCase(), includeSubcategories: "false" })).toEqual(["Tea"]);
    expect(await names({ categoryId: hot })).toEqual(["Coffee"]);
    expect(await names({ categoryId: "none" })).toEqual(["Wrap"]);
    expect(await names({ categoryId: drinks, search: "tea" })).toEqual(["Tea"]);
    expect(await names({ categoryId: String(new mongoose.Types.ObjectId()) })).toEqual([]);
    const page = await itemsOf(manager, { categoryId: drinks, limit: 1, page: 2 });
    expect(page.items.map((i) => i.name)).toEqual(["Tea"]);
    expect(page.pagination).toEqual({ page: 2, limit: 1, total: 2, totalPages: 2 });
    for (const query of [{ categoryId: "drinks" }, { includeSubcategories: "yes" }, { search: "x".repeat(101) }]) {
      expect((await get(manager, "/reports/sales/items", query)).status).toBe(400);
    }
  });
});

describe("cost and gross profit", () => {
  const goods = (name: string, price: string, unitCost: string | null, extra: Record<string, unknown> = {}) =>
    makeProduct(admin, name, price, {
      type: "goods",
      taxPreference: "zero_rated",
      inventory: { trackInventory: true, ...(unitCost ? { openingStock: [{ storeId: storeA, quantity: 10, unitCost }] } : {}) },
      ...extra,
    });
  const saleOf = (item: Item, quantity: number) =>
    sell(manager, storeA, managerShift, {
      lines: [line(item, quantity)],
      payments: [{ method: "card", amount: (Number(item.price) * quantity).toFixed(3) }],
    });
  const giveBack = (sale: { id: string; lines: { id: string }[] }, quantity: number, restock = true) =>
    post(manager, `/stores/${storeA}/sales/${sale.id}/returns`, {
      shiftId: managerShift,
      lines: [{ saleLineId: sale.lines[0].id, quantity, restock }],
      reason: "defective",
    });
  const profitOf = async (item: Item) => {
    const { cost, grossProfit, uncostedSales } = (await itemsOf(manager)).items.find((i) => i.variantId === item.variantId)!;
    return [cost, grossProfit, uncostedSales];
  };

  it("takes the store's average cost, less returned goods that were put back", async () => {
    const rice = await goods("Rice", "3.000", "1.000");
    const sale = await saleOf(rice, 4);
    expect(await profitOf(rice)).toEqual(["4.000", "8.000", "0.000"]);
    expect(JSON.stringify(sale)).not.toMatch(/cost/i); // a cashier reads this answer

    await giveBack(sale, 1);
    expect(await profitOf(rice)).toEqual(["3.000", "6.000", "0.000"]);
    // Refunded but not kept: the sale is gone, its cost is not.
    await giveBack(sale, 1, false);
    expect(await profitOf(rice)).toEqual(["3.000", "3.000", "0.000"]);

    const voided = await saleOf(rice, 2);
    await post(manager, `/stores/${storeA}/sales/${voided.id}/void`, { reason: "cashier_error" });
    expect(await profitOf(rice)).toEqual(["3.000", "3.000", "0.000"]);

    const report = await salesOf(manager);
    expect(report.figures).toMatchObject({ cost: "3.000", grossProfit: "3.000", uncostedSales: "12.427", netExcludingTax: "18.427" });
    // Rice has no category, like the wrap, whose cost is not known.
    expect(report.byCategory.find((row) => !row.category)).toMatchObject({ cost: "3.000", grossProfit: "3.000", uncostedSales: "0.227" });
    expect((await dailyOf(manager, storeA)).figures).toEqual(report.figures);
  });

  it("falls back to the cost price, and never counts an unknown cost as zero", async () => {
    const priced = await goods("Priced", "2.000", null, { purchase: { costPrice: "0.500" } });
    const unknown = await goods("Unknown", "2.000", null);
    const service = await makeProduct(admin, "Repair", "2.000", { taxPreference: "zero_rated", purchase: { costPrice: "0.750" } });
    for (const item of [priced, unknown, service]) {
      await saleOf(item, 1);
      await saleOf(item, 1); // the second sale starts from a negative level
    }
    expect(await profitOf(priced)).toEqual(["1.000", "3.000", "0.000"]);
    expect(await profitOf(unknown)).toEqual([null, null, "4.000"]);
    expect(await profitOf(service)).toEqual(["1.500", "2.500", "0.000"]);
  });

  it("shows costs only with inventory:read at every store covered", async () => {
    const rice = await goods("Rice", "3.000", "1.000");
    await saleOf(rice, 1);
    const reader = await Role.create({ organizationId: orgId, name: "Reader", slug: "reader", scope: "store", permissions: ["report:view_store", "sale:read"] });
    const mixed = await person(orgId, "Dana", {
      storeAccess: [{ storeId: storeA, roleId: role("store_manager") }, { storeId: storeB, roleId: reader._id }],
    });
    const hidden = { cost: null, grossProfit: null, uncostedSales: null };
    const both = await salesOf(mixed);
    expect(both.figures).toMatchObject(hidden);
    for (const row of [...both.topItems, ...both.byCategory, ...(await itemsOf(mixed)).items]) expect(row).toMatchObject(hidden);
    expect((await salesOf(mixed, { storeId: storeA })).figures.cost).toBe("1.000");
    expect((await dailyOf(mixed, storeB)).figures).toMatchObject(hidden);
    expect((await salesOf(accountant)).figures.cost).toBe("1.000");
  });

  it("fills in the cost of earlier sales and credit notes from the stock ledger", async () => {
    const odd = await goods("Odd", "3.000", "0.333");
    const unknown = await goods("Unknown", "2.000", null);
    const twice = await sell(manager, storeA, managerShift, {
      lines: [line(odd, 3), line(odd, 1), line(unknown, 1)],
      payments: [{ method: "card", amount: "14.000" }],
    });
    await giveBack(twice, 1);
    await giveBack(twice, 1, false);
    const before = await salesOf(manager);
    const costs = async () => {
      const [sales, returns] = await Promise.all([Sale.find().sort({ _id: 1 }).lean(), SaleReturn.find().sort({ _id: 1 }).lean()]);
      return [...sales, ...returns].map((doc) => doc.lines.map((l) => l.costMinor));
    };
    const saved = await costs();

    for (const model of [Sale, SaleReturn]) await model.collection.updateMany({}, { $unset: { "lines.$[].costMinor": "" } });
    expect((await salesOf(manager)).figures.cost).toBeNull();
    const total = await Sale.countDocuments();
    expect(await backfillSaleCosts()).toEqual({ updated: total, remaining: 0 });
    expect(await costs()).toEqual(saved);
    expect((await salesOf(manager)).figures).toEqual(before.figures);
    expect(await backfillSaleCosts()).toEqual({ updated: 0, remaining: 0 });
  });
});

describe("VAT summary", () => {
  it("reports each tax number on its own", async () => {
    const report = await vatOf(accountant);
    expect(report.registrations.map((r) => [r.taxRegistrationNumber, r.stores.map((s) => s.name)])).toEqual([
      [TRN_A, ["SEEF"]],
      [TRN_B, ["RIFFA"]],
    ]);
    const [a, b] = report.registrations;
    expect(a).toMatchObject({
      legalName: "alnoor",
      sales: { count: 4, taxableAmount: "17.427", taxAmount: "1.523", total: "18.950" },
      creditNotes: { count: 2, taxableAmount: "5.000", taxAmount: "0.500", total: "5.500" },
      net: { taxableAmount: "12.427", taxAmount: "1.023", total: "13.450" },
      byInvoiceType: { full: { sales: { count: 0 } }, simplified: { net: { taxAmount: "1.023" } } },
      byHsn: null,
    });
    expect(a.byTaxRate).toEqual((await dailyOf(manager, storeA)).byTaxRate);
    expect(b.byInvoiceType).toMatchObject({ full: { sales: { count: 1, total: "2.750" } }, simplified: { sales: { count: 0 } } });
    expect(report.plain).toEqual({ sales: { count: 0, total: "0.000" }, creditNotes: { count: 0, total: "0.000" } });
    expect((await vatOf(accountant, { storeId: storeB })).registrations).toHaveLength(1);
  });

  it("goes by the number printed on the invoice, and keeps plain receipts apart", async () => {
    await Store.updateOne({ _id: storeB }, { $set: { taxRegistrationNumber: null, legalName: "New name" } });
    await sell(cashierB, storeB, shiftB, { lines: [line(coffee, 2)], payments: [{ method: "cash", amount: "5.500" }] });
    const report = await vatOf(admin, { storeId: storeB });
    expect(report.registrations).toHaveLength(1);
    expect(report.registrations[0]).toMatchObject({ taxRegistrationNumber: TRN_B, sales: { count: 1, total: "2.750" } });
    expect(report.plain.sales).toEqual({ count: 1, total: "5.500" });
    expect((await dailyOf(admin, storeB)).byTaxRate[0].sales.taxAmount).toBe("0.250"); // the taxed one only
  });

  it("needs report:view_org", async () => {
    expect((await get(manager, "/reports/vat")).status).toBe(403);
    expect((await get(manager, "/reports/vat", { storeId: storeA })).status).toBe(403);
  });
});

it("never shows another organization's sales", async () => {
  const other = await makeOrg("rival");
  const theirs = await makeStore(other.admin, "SEEF", TRN_A);
  expect((await salesOf(other.admin)).figures.sales.count).toBe(0);
  expect((await itemsOf(other.admin)).items).toEqual([]);
  expect((await itemsOf(other.admin, { cashierId: cashier.id })).items).toEqual([]);
  expect((await vatOf(other.admin)).registrations).toEqual([]);
  for (const path of [`/stores/${storeA}/reports/daily`, `/reports/sales?storeId=${storeA}`, `/reports/sales/items?storeId=${storeA}`, `/reports/vat?storeId=${storeA}`]) {
    expect((await get(other.admin, path)).status, path).toBe(404);
  }
  expect((await dailyOf(other.admin, theirs.id)).figures.sales.count).toBe(0);
});

it("sums up India's HSN codes, CGST and SGST net of returns", async () => {
  const india = await makeOrg("sharma", "INR", "Asia/Kolkata");
  const store = await makeStore(india.admin, "BLR", "29ABCDE1234F1Z5", {
    address: { line1: "MG Road", city: "Bengaluru", state: "Karnataka", country: "India", postalCode: "560001", stateCode: "29" },
    countryCode: "IN",
    timezone: "Asia/Kolkata",
  });
  const rice = await makeProduct(india.admin, "Service A", "118.00", { hsnOrSac: "998314" });
  const plainCode = await makeProduct(india.admin, "Service B", "59.00");
  const shift = await openShift(india.admin, store.id, store.registerId);
  const sale = await sell(india.admin, store.id, shift, {
    lines: [line(rice, 3), line(plainCode, 1)],
    payments: [{ method: "card", amount: "413.00" }],
  });
  await post(india.admin, `/stores/${store.id}/sales/${sale.id}/returns`, {
    shiftId: shift,
    lines: [{ saleLineId: sale.lines[0].id, quantity: 1 }],
    reason: "changed_mind",
  });
  const [registration] = (await vatOf(india.admin)).registrations;
  expect(registration.byTaxRate).toHaveLength(1);
  expect(registration.byTaxRate[0]).toMatchObject({
    rate: 18,
    net: { taxableAmount: "250.00", taxAmount: "45.00" },
    components: [{ name: "CGST", rate: 9, taxAmount: "22.50" }, { name: "SGST", rate: 9, taxAmount: "22.50" }],
  });
  const component = (taxAmount: string) => ["CGST", "SGST"].map((name) => ({ name, rate: 9, taxAmount }));
  expect(registration.byHsn).toEqual([
    { hsnOrSac: "998314", unit: "pcs", rate: 18, quantity: 2, taxableAmount: "200.00", taxAmount: "36.00", components: component("18.00") },
    { hsnOrSac: null, unit: "pcs", rate: 18, quantity: 1, taxableAmount: "50.00", taxAmount: "9.00", components: component("4.50") },
  ]);
});
