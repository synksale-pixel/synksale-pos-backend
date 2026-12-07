/**
 * Purpose: Loyalty points over HTTP: the programme's settings on PATCH /organization (defaults,
 * money in the currency, ranges, currency change), a customer's account (balance, history,
 * expiry fixed at the time points were added), balances for the customer list, manual
 * adjustments (codes, negative balance, actor from the token), permissions and tenant isolation.
 */

import mongoose from "mongoose";
import { beforeEach, describe, expect, it } from "vitest";
import { request } from "../helpers/testApp";
import { Organization } from "../../src/models/organization.model";
import { User } from "../../src/models/user.model";
import { Role } from "../../src/models/role.model";
import { Store } from "../../src/models/store.model";
import { LoyaltyLedgerEntry } from "../../src/models/loyaltyLedgerEntry.model";
import { seedDefaultRolesForOrganization } from "../../src/services/roleSeed.service";
import { generateAccessToken } from "../../src/services/auth.service";

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

async function setup(slug: string, currency = "BHD") {
  const org = await Organization.create({
    name: slug,
    slug,
    contactEmail: `owner@${slug}.test`,
    contactPhone: "+973 1234 5678",
    approvalStatus: "approved",
    isActive: true,
    settings: { currency, timezone: "Asia/Bahrain" },
  });
  await seedDefaultRolesForOrganization(org._id);
  const roles = await Role.find({ organizationId: org._id });
  const role = (s: string) => roles.find((r) => r.slug === s)!;
  const store = await Store.create({
    organizationId: org._id,
    name: "Main",
    code: `${slug.toUpperCase()}-1`,
    address: { line1: "Road 1", city: "Manama", state: "Capital", country: "Bahrain", postalCode: "317" },
    countryCode: "BH",
    timezone: "Asia/Bahrain",
  });
  return { org, role, store };
}

async function tokenFor(
  orgId: unknown,
  email: string,
  firstName: string,
  opts: { orgRoleId?: unknown; storeAccess?: { storeId: unknown; roleId: unknown }[] }
) {
  const user = await User.create({
    organizationId: orgId,
    email,
    passwordHash: "SecurePassword123",
    firstName,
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

let ctx: Awaited<ReturnType<typeof setup>>;
let admin: { id: string; token: string };
let manager: { id: string; token: string };
let cashier: { id: string; token: string };
let customerId: string;

const customerPath = (id: string) => `/api/v1/customers/${id}`;
const account = (id: string, token = cashier.token, query: Record<string, string> = {}) =>
  request.get(`${customerPath(id)}/loyalty`).query(query).set(auth(token));
const adjust = (id: string, body: Record<string, unknown>, token = manager.token) =>
  request.post(`${customerPath(id)}/loyalty/adjust`).set(auth(token)).send(body);
const balances = (ids: string, token = cashier.token) =>
  request.get("/api/v1/customers/loyalty-balances").query({ ids }).set(auth(token));
const patchOrg = (body: Record<string, unknown>, token = admin.token) =>
  request.patch("/api/v1/organization").set(auth(token)).send(body);

async function newCustomer(name: string, phone: string) {
  const res = await request.post("/api/v1/customers").set(auth(admin.token)).send({ name, phone });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return String(res.body.data.customer.id ?? res.body.data.customer._id);
}

beforeEach(async () => {
  ctx = await setup("alnoor");
  admin = await tokenFor(ctx.org._id, "admin@alnoor.test", "Owner", { orgRoleId: ctx.role("org_admin")._id });
  manager = await tokenFor(ctx.org._id, "maryam@alnoor.test", "Maryam", {
    storeAccess: [{ storeId: ctx.store._id, roleId: ctx.role("store_manager")._id }],
  });
  cashier = await tokenFor(ctx.org._id, "ahmed@alnoor.test", "Ahmed", {
    storeAccess: [{ storeId: ctx.store._id, roleId: ctx.role("cashier")._id }],
  });
  customerId = await newCustomer("Fatima", "+973 3600 1234");
});

describe("settings.loyalty", () => {
  it("returns the defaults in the organization's currency until saved", async () => {
    const res = await request.get("/api/v1/organization").set(auth(cashier.token));
    expect(res.status).toBe(200);
    expect(res.body.data.organization.settings.loyalty).toEqual({
      enabled: false,
      earnPoints: 1,
      earnPer: "100.000",
      pointValue: "0.100",
      minRedeemPoints: 100,
      maxRedeemPercent: 50,
      expiryMonths: 12,
    });
  });

  it("saves a partial update and keeps the other fields", async () => {
    const res = await patchOrg({ settings: { loyalty: { enabled: true, earnPer: "10", pointValue: "0.005", expiryMonths: 0 } } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.organization.settings.loyalty).toEqual({
      enabled: true,
      earnPoints: 1,
      earnPer: "10.000",
      pointValue: "0.005",
      minRedeemPoints: 100,
      maxRedeemPercent: 50,
      expiryMonths: 0,
    });
    const again = await patchOrg({ settings: { loyalty: { maxRedeemPercent: 20 } } });
    expect(again.body.data.organization.settings.loyalty).toMatchObject({ enabled: true, earnPer: "10.000", maxRedeemPercent: 20 });
  });

  it("refuses values out of range, zero money, too many decimals and unknown fields", async () => {
    const bad = async (loyalty: Record<string, unknown>, code = "VALIDATION_FAILED") => {
      const res = await patchOrg({ settings: { loyalty } });
      expect([res.status, res.body.code], JSON.stringify(loyalty)).toEqual([400, code]);
    };
    await bad({ maxRedeemPercent: 101 });
    await bad({ maxRedeemPercent: 12.5 });
    await bad({ earnPoints: -1 });
    await bad({ expiryMonths: 121 });
    await bad({ earnPer: "0" });
    await bad({ pointValue: "0.000" });
    await bad({ bonus: 5 });
    const india = await setup("sharma", "INR");
    const indiaAdmin = await tokenFor(india.org._id, "admin@sharma.test", "Raj", { orgRoleId: india.role("org_admin")._id });
    const decimals = await patchOrg({ settings: { loyalty: { pointValue: "0.105" } } }, indiaAdmin.token);
    expect([decimals.status, decimals.body.code]).toEqual([400, "TOO_MANY_DECIMALS"]);
  });

  it("needs organization:configure at organization level", async () => {
    expect((await patchOrg({ settings: { loyalty: { enabled: true } } }, manager.token)).status).toBe(403);
  });

  it("puts money settings back to the default on a currency change", async () => {
    // A fresh organization with no products, so the currency can still change.
    const fresh = await setup("fresh");
    const freshAdmin = await tokenFor(fresh.org._id, "admin@fresh.test", "Sam", { orgRoleId: fresh.role("org_admin")._id });
    await patchOrg({ settings: { loyalty: { earnPer: "5", enabled: true } } }, freshAdmin.token).expect(200);
    await Store.deleteMany({ organizationId: fresh.org._id });
    const res = await patchOrg({ settings: { currency: "AED" } }, freshAdmin.token);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.organization.settings.loyalty).toMatchObject({ enabled: true, earnPer: "100.00", pointValue: "0.10" });
  });
});

describe("adjust", () => {
  it("adds points with an expiry fixed now, and records the manager from the token", async () => {
    const res = await adjust(customerId, { points: 250, reason: "  Opening balance  " });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.data).toMatchObject({ balance: 250, expired: 0, expiringSoon: null });
    expect(res.body.data.entry).toMatchObject({
      type: "adjust",
      points: 250,
      reason: "Opening balance",
      storeId: null,
      saleId: null,
      actor: { id: manager.id, name: "Maryam Ali" },
    });
    const months = (new Date(res.body.data.entry.expiresAt).getTime() - new Date(res.body.data.entry.at).getTime()) / (24 * 3600 * 1000);
    expect(months).toBeGreaterThan(364);
    expect(months).toBeLessThan(367);

    // A later setting change does not move those points.
    await patchOrg({ settings: { loyalty: { expiryMonths: 1 } } }).expect(200);
    const stored = await LoyaltyLedgerEntry.findOne({ customerId });
    expect(stored!.expiresAt!.toISOString()).toBe(res.body.data.entry.expiresAt);
  });

  it("can take the balance below zero; a removal has no expiry", async () => {
    await adjust(customerId, { points: 30, reason: "Goodwill" }).expect(201);
    const res = await adjust(customerId, { points: -50, reason: "Correction" });
    expect(res.status).toBe(201);
    expect(res.body.data.balance).toBe(-20);
    expect(res.body.data.entry.expiresAt).toBeNull();
  });

  it("answers the handoff's codes for zero, fractional points and a blank reason", async () => {
    const zero = await adjust(customerId, { points: 0, reason: "x" });
    expect([zero.status, zero.body.code]).toEqual([400, "LOYALTY_POINTS_REQUIRED"]);
    const fraction = await adjust(customerId, { points: 1.5, reason: "x" });
    expect([fraction.status, fraction.body.code]).toEqual([400, "LOYALTY_POINTS_REQUIRED"]);
    const blank = await adjust(customerId, { points: 5, reason: "   " });
    expect([blank.status, blank.body.code]).toEqual([400, "LOYALTY_REASON_REQUIRED"]);
    const missing = await adjust(customerId, { points: 5 });
    expect([missing.status, missing.body.code]).toEqual([400, "LOYALTY_REASON_REQUIRED"]);
    const long = await adjust(customerId, { points: 5, reason: "x".repeat(201) });
    expect([long.status, long.body.code]).toEqual([400, "VALIDATION_FAILED"]);
    const huge = await adjust(customerId, { points: 1_000_001, reason: "x" });
    expect([huge.status, huge.body.code]).toEqual([400, "VALIDATION_FAILED"]);
    const extra = await adjust(customerId, { points: 5, reason: "x", actorUserId: admin.id });
    expect([extra.status, extra.body.code]).toEqual([400, "VALIDATION_FAILED"]);
    expect(await LoyaltyLedgerEntry.countDocuments({ customerId })).toBe(0);
  });

  it("needs customer:manage; a cashier cannot adjust", async () => {
    expect((await adjust(customerId, { points: 5, reason: "x" }, cashier.token)).status).toBe(403);
  });

  it("is 404 for a missing or another organization's customer", async () => {
    expect((await adjust(new mongoose.Types.ObjectId().toString(), { points: 5, reason: "x" })).body.code).toBe("CUSTOMER_NOT_FOUND");
    const other = await setup("other");
    const otherAdmin = await tokenFor(other.org._id, "admin@other.test", "Zed", { orgRoleId: other.role("org_admin")._id });
    const res = await adjust(customerId, { points: 5, reason: "x" }, otherAdmin.token);
    expect([res.status, res.body.code]).toEqual([404, "CUSTOMER_NOT_FOUND"]);
    expect((await account("not-an-id")).status).toBe(400);
  });
});

describe("account", () => {
  it("shows the balance, expiring and expired points, and the history newest first", async () => {
    const now = Date.now();
    const day = 24 * 3600 * 1000;
    const base = { organizationId: ctx.org._id, customerId, type: "adjust", reason: "seed" };
    await LoyaltyLedgerEntry.create([
      { ...base, points: 300, at: new Date(now - 400 * day), expiresAt: new Date(now - 35 * day) }, // expired
      { ...base, points: 200, at: new Date(now - 340 * day), expiresAt: new Date(now + 10 * day) }, // soon
      { ...base, points: -100, at: new Date(now - 300 * day), expiresAt: null }, // took from the oldest lot
      { ...base, points: 50, at: new Date(now - 5 * day), expiresAt: null }, // never expires
    ]);
    const res = await account(customerId);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toMatchObject({ balance: 250, expired: 200, expiringSoon: { points: 200 } });
    expect(res.body.data.rows.map((r: { points: number }) => r.points)).toEqual([50, -100, 200, 300]);
    expect(res.body.data.pagination).toMatchObject({ total: 4 });

    const page = await account(customerId, cashier.token, { limit: "2", page: "2" });
    expect(page.body.data.rows.map((r: { points: number }) => r.points)).toEqual([200, 300]);
    expect(page.body.data.balance).toBe(250);
  });

  it("is an empty account for a customer without points", async () => {
    const res = await account(customerId);
    expect(res.body.data).toMatchObject({ balance: 0, expired: 0, expiringSoon: null, rows: [] });
  });
});

describe("balances", () => {
  it("returns one balance per id, 0 for none, ignoring other organizations' rows", async () => {
    const second = await newCustomer("Hassan", "+973 3600 5678");
    await adjust(customerId, { points: 120, reason: "Goodwill" }).expect(201);
    const other = await setup("other");
    const foreignId = new mongoose.Types.ObjectId();
    await LoyaltyLedgerEntry.create({ organizationId: other.org._id, customerId: foreignId, type: "adjust", points: 999, at: new Date(), reason: "x" });

    const res = await balances(`${customerId},${second.toUpperCase()},${foreignId}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.balances).toEqual({ [customerId]: 120, [second]: 0, [String(foreignId)]: 0 });
  });

  it("refuses a missing, malformed or too long id list", async () => {
    expect((await request.get("/api/v1/customers/loyalty-balances").set(auth(cashier.token))).status).toBe(400);
    expect((await balances("abc")).status).toBe(400);
    const many = Array.from({ length: 101 }, () => new mongoose.Types.ObjectId().toString()).join(",");
    expect((await balances(many)).status).toBe(400);
  });

  it("needs sign-in", async () => {
    expect((await request.get("/api/v1/customers/loyalty-balances").query({ ids: customerId })).status).toBe(401);
  });
});
