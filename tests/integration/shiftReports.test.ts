/**
 * Purpose: Shift close reports over HTTP: built by the close (cashier's or a manager's), equal to
 * the shift's own figures, a snapshot afterwards; the week-earlier comparison; the store's stock
 * and purchase-order alerts; who sees what; the lists, their filters and the read state.
 */
import mongoose from "mongoose";
import { beforeEach, describe, expect, it } from "vitest";
import { request } from "../helpers/testApp";
import { Organization } from "../../src/models/organization.model";
import { User } from "../../src/models/user.model";
import { Role } from "../../src/models/role.model";
import { Store } from "../../src/models/store.model";
import { Register } from "../../src/models/register.model";
import { Shift } from "../../src/models/shift.model";
import { ShiftReport } from "../../src/models/shiftReport.model";
import { Product } from "../../src/models/product.model";
import { PurchaseOrder } from "../../src/models/purchaseOrder.model";
import { seedDefaultRolesForOrganization } from "../../src/services/roleSeed.service";
import { seedDefaultTaxRates } from "../../src/services/taxRate.service";
import { generateAccessToken } from "../../src/services/auth.service";
import { ShiftReportDataSchema, ShiftReportListDataSchema } from "../../src/validators/responses";
import { singleExample } from "../../src/docs/product.openapi";

const DAY = 24 * 60 * 60 * 1000;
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

async function post(token: string, path: string, body: Record<string, unknown>, key?: string) {
  const req = request.post(`/api/v1${path}`).set(auth(token));
  if (key) req.set("Idempotency-Key", key);
  const res = await req.send(body);
  expect(res.status, `${path} ${JSON.stringify(res.body)}`).toBeLessThan(300);
  return res.body.data;
}
const get = (p: Person, path: string) => request.get(`/api/v1${path}`).set(auth(p.token));

let keySeq = 0;
const newKey = () => `rep-key-${Date.now()}-${++keySeq}`;

async function makeOrg(slug: string) {
  const org = await Organization.create({
    name: slug,
    slug,
    contactEmail: `owner@${slug}.test`,
    contactPhone: "+973 1234 5678",
    approvalStatus: "approved",
    isActive: true,
    settings: { currency: "BHD", timezone: "Asia/Bahrain" },
  });
  await seedDefaultRolesForOrganization(org._id);
  await seedDefaultTaxRates(org._id, "BHD");
  const roles = await Role.find({ organizationId: org._id });
  const role = (name: string) => roles.find((r) => r.slug === name)!._id;
  return { orgId: org._id, role, admin: await person(org._id, "Owner", { orgRoleId: role("org_admin") }) };
}

async function makeStore(admin: Person, code: string) {
  const { store } = await post(admin.token, "/stores", {
    name: code,
    code,
    address: { line1: "Road 2", city: "Manama", state: "Capital", country: "Bahrain", postalCode: "324" },
    countryCode: "BH",
    timezone: "Asia/Bahrain",
  });
  await Store.updateOne({ _id: store._id }, { $set: { invoicePrefix: code, taxRegistrationNumber: "220000123400002" } });
  return { id: store._id as string, registerId: String((await Register.findOne({ storeId: store._id }))!._id) };
}

let orgId: mongoose.Types.ObjectId;
let role: (slug: string) => unknown;
let storeId: string;
let register1: string;
let register2: string;
let admin: Person;
let cashier: Person;
let manager: Person;
let coffee: string; // 2.750, VAT included
let shiftId: string;

async function product(name: string, quantity: number | null, reorderPoint: number | null) {
  const created = await post(admin.token, "/products", {
    ...singleExample,
    name,
    sku: undefined,
    barcodes: undefined,
    categoryId: undefined,
    taxRateId: undefined,
    imageUrl: undefined,
    inventory: {
      trackInventory: true,
      returnable: true,
      ...(reorderPoint === null ? {} : { reorderPoint }),
      ...(quantity === null ? {} : { openingStock: [{ storeId, quantity, unitCost: "1.600" }] }),
    },
  });
  return created.product.variants[0].id as string;
}

const openShift = async (p: Person, registerId: string, store = storeId) =>
  (await post(p.token, `/stores/${store}/shifts`, { registerId, openingCash: "50" })).shift.id as string;
const line = (variantId: string, quantity: number) => ({ variantId, quantity, unitPrice: "2.750" });
const sell = async (p: Person, shift: string, quantity: number, payments: Record<string, unknown>[], variantId = coffee) =>
  (await post(p.token, `/stores/${storeId}/sales`, { shiftId: shift, lines: [line(variantId, quantity)], payments }, newKey())).sale;
const closeShift = (p: Person, shift: string, countedCash: string, store = storeId) =>
  request.post(`/api/v1/stores/${store}/shifts/${shift}/close`).set(auth(p.token)).send({ countedCash });
async function closeOk(p: Person, shift: string, countedCash: string, store = storeId) {
  const res = await closeShift(p, shift, countedCash, store);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data.shift;
}
async function reportOf(p: Person, shift: string) {
  const res = await get(p, `/stores/${storeId}/shifts/${shift}/report`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  ShiftReportDataSchema.parse(res.body.data); // the documented shape
  return res.body.data.shiftReport;
}
async function list(p: Person, path: string) {
  const res = await get(p, path);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  ShiftReportListDataSchema.parse(res.body.data);
  return res.body.data;
}

beforeEach(async () => {
  ({ orgId, role, admin } = await makeOrg("alnoor"));
  ({ id: storeId, registerId: register1 } = await makeStore(admin, "SEEF"));
  register2 = (await post(admin.token, `/stores/${storeId}/registers`, { name: "Counter 2" })).register._id;
  coffee = await product("Arabic Coffee", 24, null);
  cashier = await person(orgId, "Ahmed", { storeAccess: [{ storeId, roleId: role("cashier") }] });
  manager = await person(orgId, "Maryam", { storeAccess: [{ storeId, roleId: role("store_manager") }] });
  shiftId = await openShift(cashier, register1);
});

describe("the report", () => {
  it("is built by the close and equals the shift's figures", async () => {
    const managerShift = await openShift(manager, register2);
    const first = await sell(cashier, shiftId, 4, [{ method: "card", amount: "5.000" }, { method: "cash", amount: "6.000" }]);
    await sell(cashier, shiftId, 2, [{ method: "wallet", amount: "5.500" }]);
    const voided = await sell(manager, managerShift, 1, [{ method: "cash", amount: "2.750" }]);
    await post(manager.token, `/stores/${storeId}/sales/${voided.id}/void`, { reason: "cashier_error" }, newKey());
    // The cashier's sale, returned on the manager's shift: it belongs to the manager's report.
    await post(
      manager.token,
      `/stores/${storeId}/sales/${first.id}/returns`,
      { shiftId: managerShift, lines: [{ saleLineId: first.lines[0].id, quantity: 1 }], reason: "defective" },
      newKey()
    );

    expect((await get(manager, `/stores/${storeId}/shifts/${shiftId}`)).body.data.shift.reportId).toBeNull();
    const closed = await closeOk(cashier, shiftId, "55.650");
    const report = await reportOf(manager, shiftId);
    expect(closed.reportId).toBe(report.id);
    expect(report).toMatchObject({
      shiftId,
      store: { id: storeId, name: "SEEF" },
      register: { id: register1 },
      cashier: { id: cashier.id, name: "Ahmed Ali" },
      closedBy: { id: cashier.id },
      forceClosed: false,
      sequence: 1,
      timezone: "Asia/Bahrain",
      currency: { code: "BHD", decimals: 3 },
      sales: { count: 2, total: "16.500", averageBill: "8.250", discounts: "0.000", tax: "1.500" },
      refunds: { count: 0, total: "0.000", returns: { count: 0 }, voids: { count: 0 } },
      netSales: closed.netSales,
      netByMethod: closed.salesByMethod,
      cash: { ...closed.cash, tolerance: "0.000" },
      varianceStatus: "short",
      variance: "-0.350",
      topItems: [{ variantId: coffee, name: "Arabic Coffee", quantity: 6, total: "16.500" }],
      comparison: null,
      read: false,
    });
    expect(report.sales.byMethod).toEqual({ cash: "6.000", card: "5.000", wallet: "5.500", bank_transfer: "0.000" });
    expect(report.text.title).toMatch(/^SynkSale · SEEF · /);
    expect(report.text.shift.slice(1)).toEqual([
      "Sales BHD 16.500 from 2 bills.",
      "Cash BHD 6 · Card BHD 5 · Wallet BHD 5.500.",
      "Cash counted BHD 0.350 short of expected.",
      "Top seller: Arabic Coffee (6 sold).",
    ]);

    const second = await closeOk(manager, managerShift, "50");
    const managers = await reportOf(manager, managerShift);
    expect(managers).toMatchObject({
      sequence: 2,
      sales: { count: 1, total: "2.750" },
      refunds: { count: 2, total: second.totalRefunds, returns: { count: 1, total: "2.750" }, voids: { count: 1, total: "2.750" } },
      netSales: second.netSales,
      netByMethod: second.salesByMethod,
    });
    expect(managers.netSales).toBe("-2.750");
    expect(managers.text.shift).toEqual(expect.arrayContaining(["1 refund, BHD 2.750.", "1 voided sale, BHD 2.750."]));
  });

  it("handles a shift with no sales, force-closed by a manager", async () => {
    await closeOk(manager, shiftId, "50");
    const report = await reportOf(manager, shiftId);
    expect(report).toMatchObject({
      forceClosed: true,
      cashier: { id: cashier.id },
      closedBy: { id: manager.id, name: "Maryam Ali" },
      sales: { count: 0, total: "0.000", averageBill: "0.000" },
      netSales: "0.000",
      topItems: [],
      varianceStatus: "balanced",
    });
    expect(report.text.shift[0]).toContain("Shift 1 (Ahmed Ali) closed by Maryam Ali");
    expect(report.text.shift.slice(1)).toEqual(["No sales."]);
  });

  it("never changes after the close", async () => {
    const sale = await sell(cashier, shiftId, 2, [{ method: "cash", amount: "5.500" }]);
    await closeOk(cashier, shiftId, "55.500");
    const before = await reportOf(admin, shiftId);

    const managerShift = await openShift(manager, register2);
    await post(
      manager.token,
      `/stores/${storeId}/sales/${sale.id}/returns`,
      { shiftId: managerShift, lines: [{ saleLineId: sale.lines[0].id, quantity: 2 }], reason: "defective" },
      newKey()
    );
    await Store.updateOne({ _id: storeId }, { $set: { name: "Renamed" } });
    expect(await reportOf(admin, shiftId)).toEqual(before);
  });

  it("matches the shift when sales race the close, and is written once", async () => {
    const sale = () =>
      request
        .post(`/api/v1/stores/${storeId}/sales`)
        .set(auth(cashier.token))
        .set("Idempotency-Key", newKey())
        .send({ shiftId, lines: [line(coffee, 1)], payments: [{ method: "cash", amount: "2.750" }] });
    const [, , , ...closes] = await Promise.all([
      sale(),
      sale(),
      sale(),
      closeShift(cashier, shiftId, "50"),
      closeShift(cashier, shiftId, "50"),
    ]);
    expect(closes.map((res) => res.status).sort()).toEqual([200, 409]);

    const { shift } = (await get(manager, `/stores/${storeId}/shifts/${shiftId}`)).body.data;
    const report = await reportOf(manager, shiftId);
    expect(await ShiftReport.countDocuments({ shiftId })).toBe(1);
    expect(report.id).toBe(shift.reportId);
    expect(report.sales).toMatchObject({ count: shift.transactionCount, total: shift.totalSales });
    expect(report.netByMethod).toEqual(shift.salesByMethod);
  });

  it("compares with the same register a week earlier, nearest the same time", async () => {
    const opened = new Date("2026-11-26T08:00:00Z");
    const at = (date: Date, day: string) => ({ $set: { openedAt: date, date: day } });
    const earlier = async (registerId: string, sales: number, openedAt: Date, day = "2026-11-19") => {
      const id = await openShift(manager, registerId);
      await sell(manager, id, sales, [{ method: "card", amount: (2.75 * sales).toFixed(3) }]);
      await closeOk(manager, id, "50");
      await Shift.updateOne({ _id: id }, at(openedAt, day));
      return id;
    };
    await sell(cashier, shiftId, 3, [{ method: "card", amount: "8.250" }]);
    await earlier(register2, 1, new Date(opened.getTime() - 7 * DAY)); // another register
    await closeOk(cashier, shiftId, "50");
    await Shift.updateOne({ _id: shiftId }, at(new Date(opened.getTime() - 7 * DAY + 30 * 60_000), "2026-11-19")); // 30 min off
    await earlier(register1, 2, new Date(opened.getTime() - 7 * DAY - 3 * 60 * 60_000)); // 3 hours off
    await earlier(register1, 2, new Date(opened.getTime() - 6 * DAY), "2026-11-20"); // another day

    const now = await openShift(cashier, register1);
    await Shift.updateOne({ _id: now }, at(opened, "2026-11-26"));
    await sell(cashier, now, 2, [{ method: "card", amount: "5.500" }]);
    await closeOk(cashier, now, "50");

    const report = await reportOf(manager, now);
    expect(report.comparison).toEqual({ shiftId, date: "2026-11-19", netSales: "8.250", change: "-2.750", changePercent: -33.3 });
    expect(report.text.title).toBe("SynkSale · SEEF · Thu 26 Nov");
    expect(report.text.shift[1]).toBe("Sales BHD 5.500 from 1 bill, down 33.3% on last Thursday's shift.");
  });

  it("lists the store's stock-outs, low items and late purchase orders", async () => {
    const tea = await product("Tea", 1, 5);
    const sugar = await product("Sugar", 5, 5);
    await product("Rice", 9, 5); // enough
    const never = await product("Never stocked here", null, 5);
    const off = await product("Switched off", 1, 5);
    await Product.updateOne({ name: "Switched off" }, { $set: { isActive: false } });
    // Oversold: one more than there is.
    await sell(cashier, shiftId, 25, [{ method: "card", amount: "68.750" }]);

    const shift = (await Shift.findById(shiftId))!;
    const daysBefore = (days: number) => new Date(Date.parse(`${shift.date}T00:00:00Z`) - days * DAY).toISOString().slice(0, 10);
    const { vendor } = await post(admin.token, "/vendors", { name: "Sharma Traders" });
    const po = async (expectedDate: string, issue = true) => {
      const { purchaseOrder } = await post(
        admin.token,
        `/stores/${storeId}/purchase-orders`,
        { vendorId: vendor.id ?? vendor._id, lines: [{ variantId: coffee, quantity: 1, unitCost: "1.000" }] },
        newKey()
      );
      if (issue) await post(admin.token, `/stores/${storeId}/purchase-orders/${purchaseOrder.id}/issue`, { version: purchaseOrder.version });
      await PurchaseOrder.updateOne({ _id: purchaseOrder.id }, { $set: { expectedDate } });
      return purchaseOrder;
    };
    const late = await po(daysBefore(2));
    await po(daysBefore(0)); // due today
    await po(daysBefore(9), false); // a draft

    await closeOk(cashier, shiftId, "50");
    const report = await reportOf(manager, shiftId);
    expect(report.storeAlerts).toEqual({
      outOfStock: { count: 1, items: [expect.objectContaining({ variantId: coffee, name: "Arabic Coffee", quantity: -1, reorderPoint: null })] },
      belowReorderPoint: {
        count: 2,
        items: [
          expect.objectContaining({ variantId: tea, quantity: 1, reorderPoint: 5 }),
          expect.objectContaining({ variantId: sugar, quantity: 5, reorderPoint: 5 }),
        ],
      },
      latePurchaseOrders: {
        count: 1,
        items: [
          { id: late.id, number: late.number, vendor: { id: vendor.id ?? vendor._id, name: "Sharma Traders" }, expectedDate: daysBefore(2), daysLate: 2 },
        ],
      },
    });
    expect(JSON.stringify(report.storeAlerts)).not.toContain(never);
    expect(JSON.stringify(report.storeAlerts)).not.toContain(off);
    expect(report.text.store).toEqual([
      "1 item ran out: Arabic Coffee.",
      "2 items are low: Tea, Sugar.",
      `${late.number} from Sharma Traders is 2 days late.`,
    ]);
    expect((await list(manager, `/stores/${storeId}/shift-reports`)).shiftReports[0].alertCount).toBe(4);
  });
});

describe("who may read", () => {
  it("shows the own cashier their report without the store, and nobody else's", async () => {
    await product("Tea", 1, 5);
    await closeOk(cashier, shiftId, "50");
    const own = await reportOf(cashier, shiftId);
    expect(own).toMatchObject({ storeAlerts: null, read: true, text: { store: [] } });
    const full = await reportOf(manager, shiftId);
    expect(full.storeAlerts.belowReorderPoint.count).toBe(1);

    const byId = await get(cashier, `/stores/${storeId}/shift-reports/${own.id}`);
    expect(byId.body.data.shiftReport).toEqual(own);

    const other = await person(orgId, "Sara", { storeAccess: [{ storeId, roleId: role("cashier") }] });
    for (const path of [`shifts/${shiftId}/report`, `shift-reports/${own.id}`, "shift-reports"]) {
      expect((await get(other, `/stores/${storeId}/${path}`)).status, path).toBe(403);
    }
    expect((await get(cashier, "/shift-reports")).status).toBe(403);
    for (const path of [`/stores/${storeId}/shift-reports/${own.id}/read`, "/shift-reports/read-all"]) {
      expect((await request.post(`/api/v1${path}`).set(auth(cashier.token))).status, path).toBe(403);
    }
    expect((await request.get("/api/v1/shift-reports")).status).toBe(401);
  });

  it("answers the documented errors", async () => {
    const path = `/stores/${storeId}/shifts/${shiftId}/report`;
    const running = await get(cashier, path);
    expect([running.status, running.body.code]).toEqual([409, "SHIFT_NOT_CLOSED"]);
    expect((await get(manager, `/stores/${storeId}/shifts/nope/report`)).status).toBe(400);
    const unknown = new mongoose.Types.ObjectId();
    expect((await get(manager, `/stores/${storeId}/shifts/${unknown}/report`)).body.code).toBe("SHIFT_NOT_FOUND");
    expect((await get(manager, `/stores/${storeId}/shift-reports/${unknown}`)).body.code).toBe("SHIFT_REPORT_NOT_FOUND");
    expect((await get(manager, `/stores/${storeId}/shift-reports/nope`)).status).toBe(400);

    // Closed before reports existed.
    await Shift.updateOne({ _id: shiftId }, { $set: { isOpen: false, status: "closed", closedAt: new Date() } });
    const old = await get(manager, path);
    expect([old.status, old.body.code]).toEqual([404, "SHIFT_REPORT_NOT_FOUND"]);
  });

  it("keeps another organization out", async () => {
    await closeOk(cashier, shiftId, "50");
    const { id } = await reportOf(manager, shiftId);
    const other = await makeOrg("other");
    const theirs = await makeStore(other.admin, "MALL");
    expect((await list(other.admin, "/shift-reports")).pagination.total).toBe(0);
    expect((await get(other.admin, `/stores/${theirs.id}/shift-reports/${id}`)).status).toBe(404);
    expect((await get(other.admin, `/stores/${storeId}/shift-reports/${id}`)).status).toBeGreaterThanOrEqual(403);
    const all = await request.post("/api/v1/shift-reports/read-all").set(auth(other.admin.token));
    expect(all.body.data).toEqual({ marked: 0 });
  });
});

describe("lists and read state", () => {
  it("filters, counts unread per user, and marks read", async () => {
    const second = await makeStore(admin, "MALL");
    const managerShift = await openShift(manager, register2);
    const adminShift = await openShift(admin, second.registerId, second.id);
    await closeOk(cashier, shiftId, "49");
    await closeOk(manager, managerShift, "50");
    await closeOk(admin, adminShift, "51", second.id);

    const store = `/stores/${storeId}/shift-reports`;
    const ids = async (p: Person, path: string) => (await list(p, path)).shiftReports.map((r: { shiftId: string }) => r.shiftId);
    expect(await ids(manager, store)).toEqual([managerShift, shiftId]); // newest closed first
    expect(await ids(manager, "/shift-reports")).toEqual([managerShift, shiftId]); // only their store
    expect(await ids(admin, "/shift-reports")).toEqual([adminShift, managerShift, shiftId]);
    expect(await ids(admin, `/shift-reports?storeId=${second.id}`)).toEqual([adminShift]);
    expect((await get(manager, `/shift-reports?storeId=${second.id}`)).status).toBe(403);
    expect(await ids(admin, "/shift-reports?varianceStatus=short")).toEqual([shiftId]);
    expect(await ids(admin, `/shift-reports?registerId=${register2}`)).toEqual([managerShift]);
    expect(await ids(admin, `/shift-reports?cashierId=${cashier.id}`)).toEqual([shiftId]);
    expect(await ids(admin, "/shift-reports?from=2000-01-01&to=2000-01-02")).toEqual([]);
    expect((await list(admin, "/shift-reports?limit=1&page=2")).pagination).toEqual({ page: 2, limit: 1, total: 3, totalPages: 3 });
    for (const bad of ["varianceStatus=x", "unread=1", "from=1-1-2026", "cashierId=x"]) {
      expect((await get(admin, `/shift-reports?${bad}`)).status, bad).toBe(400);
    }

    const report = await reportOf(manager, shiftId);
    expect((await list(manager, store)).unreadCount).toBe(2); // reading one does not mark it
    for (let i = 0; i < 2; i++) {
      const res = await request.post(`/api/v1${store}/${report.id}/read`).set(auth(manager.token));
      expect(res.status).toBe(200);
      expect(res.body.data.shiftReport).toEqual({ ...report, read: true });
    }
    expect((await ShiftReport.findById(report.id))!.readBy).toHaveLength(1);
    expect((await list(manager, `${store}?varianceStatus=short`)).unreadCount).toBe(1); // ignores the other filters
    expect(await ids(manager, `${store}?unread=true`)).toEqual([managerShift]);
    expect(await ids(manager, `${store}?unread=false`)).toEqual([shiftId]);
    expect((await list(admin, "/shift-reports")).unreadCount).toBe(3); // each user their own

    const readAll = async (p: Person, query = "") =>
      (await request.post(`/api/v1/shift-reports/read-all${query}`).set(auth(p.token))).body.data.marked;
    expect(await readAll(admin, `?storeId=${second.id}`)).toBe(1);
    expect(await readAll(admin)).toBe(2);
    expect(await readAll(admin)).toBe(0);
    expect((await list(admin, "/shift-reports")).unreadCount).toBe(0);
    expect((await list(manager, store)).unreadCount).toBe(1);
  });
});
