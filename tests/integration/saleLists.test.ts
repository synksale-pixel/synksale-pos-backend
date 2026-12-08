/**
 * Purpose: Phase 4c-2 sale lists over HTTP: GET /stores/{storeId}/sales and GET /sales.
 * Visibility (sale:read sees all, sale:create only the caller's own, cashierId ignored for them),
 * the summary shape, newest first, every filter, paging, bad filters, and across stores
 * (accountant, storeId narrowing, inaccessible store, no permission).
 */

import mongoose from "mongoose";
import { beforeEach, describe, expect, it } from "vitest";
import { request } from "../helpers/testApp";
import { Organization } from "../../src/models/organization.model";
import { User } from "../../src/models/user.model";
import { Role } from "../../src/models/role.model";
import { Store } from "../../src/models/store.model";
import { Register } from "../../src/models/register.model";
import { seedDefaultRolesForOrganization } from "../../src/services/roleSeed.service";
import { seedDefaultTaxRates } from "../../src/services/taxRate.service";
import { generateAccessToken } from "../../src/services/auth.service";
import { businessCustomerExample } from "../../src/docs/customer.openapi";
import { serviceExample, singleExample } from "../../src/docs/product.openapi";

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

const storeBody = (code: string) => ({
  name: code,
  code,
  address: { line1: "Road 2", city: "Manama", state: "Capital", country: "Bahrain", postalCode: "324" },
  countryCode: "BH",
  timezone: "Asia/Bahrain",
});

interface Person {
  id: string;
  token: string;
}

async function person(orgId: unknown, email: string, opts: { orgRoleId?: unknown; storeAccess?: { storeId: unknown; roleId: unknown }[] }): Promise<Person> {
  const user = await User.create({
    organizationId: orgId,
    email,
    passwordHash: "SecurePassword123",
    firstName: email.split("@")[0],
    lastName: "Ali",
    isActive: true,
    orgRoleId: opts.orgRoleId ?? null,
    storeAccess: opts.storeAccess ?? [],
  });
  return {
    id: user._id.toString(),
    token: generateAccessToken({ userId: user._id.toString(), organizationId: String(orgId), isSuperAdmin: false }),
  };
}

async function post(token: string, path: string, body: Record<string, unknown>) {
  const res = await request.post(path).set(auth(token)).send(body);
  expect(res.status, `${path} ${JSON.stringify(res.body)}`).toBe(201);
  return res.body.data;
}

let orgId: mongoose.Types.ObjectId;
let storeA: string;
let storeB: string;
let admin: Person;
let cashier: Person; // cashier at A
let cashier2: Person; // cashier at A
let cashierB: Person; // cashier at B
let manager: Person; // store manager at A
let accountant: Person; // org-wide sale:read
let coffee: string;
let wrap: string;
let customerId: string;
let shift1: string;
let shift2: string;
/** Sale numbers in the order they were made. */
let made: { id: string; number: string }[];

let keySeq = 0;
const sell = async (p: Person, store: string, body: Record<string, unknown>) => {
  const res = await request
    .post(`/api/v1/stores/${store}/sales`)
    .set(auth(p.token))
    .set("Idempotency-Key", `list-key-${Date.now()}-${++keySeq}`)
    .send(body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  made.push({ id: res.body.data.sale.id, number: res.body.data.sale.number });
  return res.body.data.sale;
};
const coffeeLine = (quantity = 1) => ({ variantId: coffee, quantity, unitPrice: "2.750" });

const listStore = (p: Person, query: Record<string, string> = {}, store = storeA) =>
  request.get(`/api/v1/stores/${store}/sales`).query(query).set(auth(p.token));
const listAll = (p: Person, query: Record<string, string> = {}) => request.get("/api/v1/sales").query(query).set(auth(p.token));
const numbers = (res: { body: { data: { sales: { number: string }[] } } }) => res.body.data.sales.map((s) => s.number);

beforeEach(async () => {
  made = [];
  const org = await Organization.create({
    name: "Al Noor",
    slug: "alnoor",
    contactEmail: "owner@alnoor.test",
    contactPhone: "+973 1234 5678",
    approvalStatus: "approved",
    isActive: true,
    settings: { currency: "BHD", timezone: "Asia/Bahrain" },
  });
  orgId = org._id;
  await seedDefaultRolesForOrganization(org._id);
  await seedDefaultTaxRates(org._id, "BHD");
  const roles = await Role.find({ organizationId: org._id });
  const role = (slug: string) => roles.find((r) => r.slug === slug)!;
  admin = await person(orgId, "admin@alnoor.test", { orgRoleId: role("org_admin")._id });

  storeA = (await post(admin.token, "/api/v1/stores", storeBody("SEEF"))).store._id;
  storeB = (await post(admin.token, "/api/v1/stores", storeBody("RIFFA"))).store._id;
  await Store.updateOne({ _id: storeA }, { $set: { invoicePrefix: "SEEF", taxRegistrationNumber: "220000123400002" } });
  await Store.updateOne({ _id: storeB }, { $set: { invoicePrefix: "RIFFA", taxRegistrationNumber: "220000123400002" } });
  const registerA1 = String((await Register.findOne({ storeId: storeA }))!._id);
  const registerA2 = (await post(admin.token, `/api/v1/stores/${storeA}/registers`, { name: "Counter 2" })).register._id;
  const registerB1 = String((await Register.findOne({ storeId: storeB }))!._id);

  coffee = (
    await post(admin.token, "/api/v1/products", {
      ...singleExample,
      categoryId: undefined,
      taxRateId: undefined,
      imageUrl: undefined,
      inventory: { trackInventory: true, returnable: false },
    })
  ).product.variants[0].id;
  wrap = (await post(admin.token, "/api/v1/products", serviceExample)).product.variants[0].id;
  const customer = (await post(admin.token, "/api/v1/customers", businessCustomerExample)).customer;
  customerId = customer.id ?? customer._id;

  const at = (store: string, slug: string) => ({ storeId: store, roleId: role(slug)._id });
  cashier = await person(orgId, "ahmed@alnoor.test", { storeAccess: [at(storeA, "cashier")] });
  cashier2 = await person(orgId, "sara@alnoor.test", { storeAccess: [at(storeA, "cashier")] });
  cashierB = await person(orgId, "omar@alnoor.test", { storeAccess: [at(storeB, "cashier")] });
  manager = await person(orgId, "maryam@alnoor.test", { storeAccess: [at(storeA, "store_manager")] });
  accountant = await person(orgId, "huda@alnoor.test", { orgRoleId: role("accountant")._id });

  const open = async (p: Person, store: string, registerId: string) =>
    (await post(p.token, `/api/v1/stores/${store}/shifts`, { registerId, openingCash: "50" })).shift.id as string;
  shift1 = await open(cashier, storeA, registerA1);
  shift2 = await open(cashier2, storeA, registerA2);
  const shiftB = await open(cashierB, storeB, registerB1);

  // made[0..3] at A, made[4] at B.
  await sell(cashier, storeA, { shiftId: shift1, lines: [coffeeLine()], payments: [{ method: "cash", amount: "2.750" }] });
  await sell(cashier, storeA, {
    shiftId: shift1,
    customerId,
    lines: [coffeeLine(2), { variantId: wrap, quantity: 1, unitPrice: "0.500" }],
    payments: [{ method: "card", amount: "6.000", reference: "AUTH 9" }],
  });
  await sell(cashier2, storeA, { shiftId: shift2, lines: [{ variantId: wrap, quantity: 2, unitPrice: "0.500" }], payments: [{ method: "cash", amount: "1.000" }] });
  await sell(cashier2, storeA, { shiftId: shift2, customerId, lines: [coffeeLine()], payments: [{ method: "wallet", amount: "2.750" }] });
  await sell(cashierB, storeB, { shiftId: shiftB, lines: [coffeeLine()], payments: [{ method: "cash", amount: "2.750" }] });
});

describe("GET /stores/{storeId}/sales", () => {
  it("shows a manager every sale, newest first, as summaries", async () => {
    const res = await listStore(manager);
    expect(res.status).toBe(200);
    expect(numbers(res)).toEqual([made[3], made[2], made[1], made[0]].map((m) => m.number));
    expect(res.body.data.pagination).toEqual({ page: 1, limit: 20, total: 4, totalPages: 1 });
    const summary = res.body.data.sales.find((s: { id: string }) => s.id === made[1].id);
    expect(summary).toMatchObject({
      lineCount: 2,
      invoiceType: "full",
      store: { id: storeA, name: "SEEF" },
      customer: { name: "Gulf Traders W.L.L." },
      totals: { total: "6.000" },
      payments: [{ method: "card", amount: "6.000" }],
    });
    expect(summary).not.toHaveProperty("lines");
    expect(summary).not.toHaveProperty("seller");
  });

  it("shows a cashier only their own sales and ignores cashierId for them", async () => {
    expect(numbers(await listStore(cashier))).toEqual([made[1], made[0]].map((m) => m.number));
    expect(numbers(await listStore(cashier, { cashierId: cashier2.id }))).toEqual([made[1], made[0]].map((m) => m.number));
    expect(numbers(await listStore(manager, { cashierId: cashier2.id }))).toEqual([made[3], made[2]].map((m) => m.number));
  });

  it("filters by shift, register, customer, item, payment method, invoice type and status", async () => {
    expect(numbers(await listStore(manager, { shiftId: shift2 }))).toEqual([made[3], made[2]].map((m) => m.number));
    expect(numbers(await listStore(manager, { customerId }))).toEqual([made[3], made[1]].map((m) => m.number));
    expect(numbers(await listStore(manager, { variantId: wrap }))).toEqual([made[2], made[1]].map((m) => m.number));
    expect(numbers(await listStore(manager, { paymentMethod: "card" }))).toEqual([made[1].number]);
    expect(numbers(await listStore(manager, { invoiceType: "full" }))).toEqual([made[3], made[1]].map((m) => m.number));
    expect((await listStore(manager, { status: "completed,returned" })).body.data.pagination.total).toBe(4);
    expect((await listStore(manager, { status: "voided" })).body.data.sales).toEqual([]);
    const register = (await listStore(manager)).body.data.sales[0].register.id;
    expect(numbers(await listStore(manager, { registerId: register }))).toEqual([made[3], made[2]].map((m) => m.number));
  });

  it("searches the number, the customer's name and phone, and filters by local date", async () => {
    expect(numbers(await listStore(manager, { q: made[2].number.toLowerCase() }))).toEqual([made[2].number]);
    expect(numbers(await listStore(manager, { q: "gulf" }))).toEqual([made[3], made[1]].map((m) => m.number));
    expect(numbers(await listStore(manager, { q: "1700" }))).toEqual([made[3], made[1]].map((m) => m.number));
    expect((await listStore(manager, { q: ".*" })).body.data.sales).toEqual([]);

    const today = (await listStore(manager)).body.data.sales[0].date;
    expect((await listStore(manager, { from: today, to: today })).body.data.pagination.total).toBe(4);
    expect((await listStore(manager, { from: "2999-01-01" })).body.data.sales).toEqual([]);
  });

  it("pages, and refuses bad filters", async () => {
    const page2 = await listStore(manager, { page: "2", limit: "3" });
    expect(numbers(page2)).toEqual([made[0].number]);
    expect(page2.body.data.pagination).toEqual({ page: 2, limit: 3, total: 4, totalPages: 2 });

    for (const [field, value] of [
      ["status", "paid"],
      ["invoiceType", "tax"],
      ["shiftId", "nope"],
      ["paymentMethod", "cheque"],
      ["from", "07-12-2026"],
    ]) {
      const res = await listStore(manager, { [field]: value });
      expect(res.status, field).toBe(400);
      expect(res.body.errors[0].field).toBe(field);
    }
  });

  it("needs sale:create or sale:read at the store", async () => {
    expect((await listStore(cashierB)).status).toBe(403);
    expect((await request.get(`/api/v1/stores/${storeA}/sales`)).status).toBe(401);
  });
});

describe("GET /sales", () => {
  it("shows an org-wide sale:read every store's sales, narrowed by storeId", async () => {
    const all = await listAll(accountant);
    expect(all.status).toBe(200);
    expect(all.body.data.pagination.total).toBe(5);
    expect(all.body.data.sales[0]).toMatchObject({ number: made[4].number, store: { id: storeB, name: "RIFFA" } });
    expect(numbers(await listAll(accountant, { storeId: storeB }))).toEqual([made[4].number]);
    expect(numbers(await listAll(accountant, { q: "gulf" }))).toEqual([made[3], made[1]].map((m) => m.number));
  });

  it("shows a cashier only their own, and a manager their store's", async () => {
    expect(numbers(await listAll(cashierB))).toEqual([made[4].number]);
    expect((await listAll(manager)).body.data.pagination.total).toBe(4);
    expect(numbers(await listAll(manager, { q: "gulf", cashierId: cashier.id }))).toEqual([made[1].number]);
  });

  it("refuses a store the caller cannot access, and a caller without sales permissions", async () => {
    expect((await listAll(cashier, { storeId: storeB })).status).toBe(403);
    const nobody = await person(orgId, "nobody@alnoor.test", {});
    expect((await listAll(nobody)).status).toBe(403);
  });
});
