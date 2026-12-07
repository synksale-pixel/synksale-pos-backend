/**
 * Purpose: Phase 4b-2 cash drawer over HTTP: mid counts (blind, figures of the moment, states,
 * who), cash movements (running totals, CM numbering, Idempotency-Key replay, reasons, pay-out
 * limit, drawer cash, manager on another's drawer, drawer limit, close variance) and the
 * Movements tab lists (per store and across stores, visibility and filters).
 */

import mongoose from "mongoose";
import { beforeEach, describe, expect, it } from "vitest";
import { request } from "../helpers/testApp";
import { Organization } from "../../src/models/organization.model";
import { User } from "../../src/models/user.model";
import { Role } from "../../src/models/role.model";
import { Register } from "../../src/models/register.model";
import { Store } from "../../src/models/store.model";
import { CashMovement } from "../../src/models/cashMovement.model";
import { seedDefaultRolesForOrganization } from "../../src/services/roleSeed.service";
import { generateAccessToken } from "../../src/services/auth.service";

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

async function person(
  orgId: unknown,
  email: string,
  firstName: string,
  opts: { orgRoleId?: unknown; storeAccess?: { storeId: unknown; roleId: unknown }[] }
): Promise<Person> {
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

let orgId: mongoose.Types.ObjectId;
let storeA: string;
let storeB: string;
let registerA1: string;
let registerA2: string;
let registerB1: string;
let cashier: Person; // cashier at A
let cashier2: Person; // cashier at A
let manager: Person; // store manager at A, cashier at B
let accountant: Person; // org-scoped accountant (shift:read, no sale:create)

const shiftsOf = (store: string) => `/api/v1/stores/${store}/shifts`;
const shiftPath = (store: string, id: string) => `${shiftsOf(store)}/${id}`;

const openOk = async (p: Person, store = storeA, registerId = registerA1, openingCash = "50") => {
  const res = await request.post(shiftsOf(store)).set(auth(p.token)).send({ registerId, openingCash });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data.shift.id as string;
};
const close = (p: Person, store: string, id: string, countedCash: string) =>
  request.post(`${shiftPath(store, id)}/close`).set(auth(p.token)).send({ countedCash });
const get = (p: Person, store: string, id: string) => request.get(shiftPath(store, id)).set(auth(p.token));
const count = (p: Person, store: string, id: string, body: Record<string, unknown>) =>
  request.post(`${shiftPath(store, id)}/counts`).set(auth(p.token)).send(body);

let keySeq = 0;
const newKey = () => `test-key-${Date.now()}-${++keySeq}`;
const move = (p: Person, store: string, id: string, body: Record<string, unknown>, key: string | null = newKey()) => {
  const req = request.post(`${shiftPath(store, id)}/cash-movements`).set(auth(p.token));
  if (key !== null) req.set("Idempotency-Key", key);
  return req.send(body);
};
const moveOk = async (p: Person, store: string, id: string, body: Record<string, unknown>) => {
  const res = await move(p, store, id, body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data;
};
const listStore = (p: Person, store = storeA, query: Record<string, string> = {}) =>
  request.get(`/api/v1/stores/${store}/cash-movements`).query(query).set(auth(p.token));
const listAll = (p: Person, query: Record<string, string> = {}) =>
  request.get("/api/v1/cash-movements").query(query).set(auth(p.token));

beforeEach(async () => {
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
  const roles = await Role.find({ organizationId: org._id });
  const role = (slug: string) => roles.find((r) => r.slug === slug)!;
  const admin = await person(orgId, "admin@alnoor.test", "Owner", { orgRoleId: role("org_admin")._id });

  const createStore = async (code: string) => {
    const res = await request.post("/api/v1/stores").set(auth(admin.token)).send(storeBody(code));
    expect(res.status).toBe(201);
    return res.body.data.store._id as string;
  };
  storeA = await createStore("SEEF");
  storeB = await createStore("MUHARRAQ");
  registerA1 = String((await Register.findOne({ storeId: storeA }))!._id);
  registerB1 = String((await Register.findOne({ storeId: storeB }))!._id);
  const r2 = await request.post(`/api/v1/stores/${storeA}/registers`).set(auth(admin.token)).send({ name: "Counter 2" });
  registerA2 = r2.body.data.register._id;

  const at = (store: string, slug: string) => ({ storeId: store, roleId: role(slug)._id });
  cashier = await person(orgId, "ahmed@alnoor.test", "Ahmed", { storeAccess: [at(storeA, "cashier")] });
  cashier2 = await person(orgId, "sara@alnoor.test", "Sara", { storeAccess: [at(storeA, "cashier")] });
  manager = await person(orgId, "maryam@alnoor.test", "Maryam", { storeAccess: [at(storeA, "store_manager"), at(storeB, "cashier")] });
  accountant = await person(orgId, "omar@alnoor.test", "Omar", { orgRoleId: role("accountant")._id });
});

describe("mid count", () => {
  it("records a blind count for the cashier and keeps the figures of its moment", async () => {
    const id = await openOk(cashier);
    const res = await count(cashier, storeA, id, {
      countedCash: "48.5",
      count: [{ value: "20", quantity: 2 }, { value: "0.5", quantity: 17 }],
      notes: "Spot check",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const { count: recorded, shift } = res.body.data;
    expect(recorded).toMatchObject({
      kind: "mid",
      countedCash: "48.500",
      expectedCash: null,
      variance: null,
      varianceStatus: null,
      countedBy: { name: "Ahmed Ali" },
      notes: "Spot check",
    });
    expect(recorded.lines).toEqual([
      { value: "20.000", quantity: 2 },
      { value: "0.500", quantity: 17 },
    ]);
    // A count changes no figures.
    expect(shift.cash).toMatchObject({ opening: "50.000", expected: null, counted: null });
    expect(shift).not.toHaveProperty("counts");

    // The manager (shift:read) sees what it was against at that moment, even after a pay-in.
    await moveOk(cashier, storeA, id, { type: "pay_in", amount: "10", reason: "from_safe" });
    const seen = (await get(manager, storeA, id)).body.data.shift;
    const mid = seen.counts.find((c: { kind: string }) => c.kind === "mid");
    expect(mid).toMatchObject({ expectedCash: "50.000", variance: "-1.500", varianceStatus: "short" });
    expect(seen.cash.expected).toBe("60.000");
  });

  it("uses the store's tolerance and is visible to the cashier once the shift is closed", async () => {
    await Store.updateOne({ _id: storeA }, { $set: { "cashSettings.toleranceMinor": 2000 } });
    const id = await openOk(cashier);
    expect((await count(cashier, storeA, id, { countedCash: "49" })).status).toBe(201);
    expect((await close(cashier, storeA, id, "50")).status).toBe(200);
    const mid = (await get(cashier, storeA, id)).body.data.shift.counts.find((c: { kind: string }) => c.kind === "mid");
    expect(mid).toMatchObject({ expectedCash: "50.000", variance: "-1.000", varianceStatus: "balanced" });
  });

  it("lets a manager count another cashier's drawer, not another cashier", async () => {
    const id = await openOk(cashier);
    const byManager = await count(manager, storeA, id, { countedCash: "50" });
    expect(byManager.status).toBe(201);
    expect(byManager.body.data.count).toMatchObject({ countedBy: { name: "Maryam Ali" }, expectedCash: "50.000", varianceStatus: "balanced" });
    expect((await count(cashier2, storeA, id, { countedCash: "50" })).status).toBe(403);
    expect((await count(accountant, storeA, id, { countedCash: "50" })).status).toBe(403);
  });

  it("refuses a count on a break, on a closed shift, or that does not add up", async () => {
    const id = await openOk(cashier);
    const mismatch = await count(cashier, storeA, id, { countedCash: "50", count: [{ value: "20", quantity: 2 }] });
    expect([mismatch.status, mismatch.body.code]).toEqual([400, "COUNT_TOTAL_MISMATCH"]);

    await request.post(`${shiftPath(storeA, id)}/breaks`).set(auth(cashier.token)).send({ type: "short" });
    const onBreak = await count(cashier, storeA, id, { countedCash: "50" });
    expect([onBreak.status, onBreak.body.code]).toEqual([409, "SHIFT_ON_BREAK"]);

    expect((await close(cashier, storeA, id, "50")).status).toBe(200);
    const closed = await count(cashier, storeA, id, { countedCash: "50" });
    expect([closed.status, closed.body.code]).toEqual([409, "SHIFT_CLOSED"]);

    const missing = await count(cashier, storeA, new mongoose.Types.ObjectId().toString(), { countedCash: "50" });
    expect([missing.status, missing.body.code]).toEqual([404, "SHIFT_NOT_FOUND"]);
  });
});

describe("cash movements", () => {
  it("records pay-ins, pay-outs and drops on the running totals, numbered across the organization", async () => {
    const a = await openOk(cashier);
    const b = await openOk(manager, storeB, registerB1, "20");

    const payIn = await moveOk(cashier, storeA, a, { type: "pay_in", amount: "30", reason: "change_float", reference: "SAFE-1" });
    expect(payIn.cashMovement).toMatchObject({
      number: "CM-00001",
      type: "pay_in",
      amount: "30.000",
      reason: "change_float",
      note: null,
      reference: "SAFE-1",
      shiftId: a,
      storeId: storeA,
      registerId: registerA1,
      recordedBy: { id: cashier.id, name: "Ahmed Ali" },
    });
    expect(payIn.cashMovement.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // Blind for the cashier: totals yes, expected no.
    expect(payIn.shift.cash).toMatchObject({ payIns: "30.000", expected: null });

    const other = await moveOk(manager, storeB, b, { type: "drop", amount: "5", reason: "to_safe" });
    expect(other.cashMovement.number).toBe("CM-00002");

    await moveOk(cashier, storeA, a, { type: "pay_out", amount: "12.25", reason: "petty_cash", note: "Milk" });
    const drop = await moveOk(cashier, storeA, a, { type: "drop", amount: "40", reason: "bank_deposit" });
    expect(drop.cashMovement.number).toBe("CM-00004");
    expect(drop.shift.cash).toMatchObject({ opening: "50.000", payIns: "30.000", payOuts: "12.250", drops: "40.000" });

    const detail = (await get(manager, storeA, a)).body.data.shift;
    expect(detail.cash.expected).toBe("27.750");
    expect(detail.cashMovements.map((m: { number: string }) => m.number)).toEqual(["CM-00001", "CM-00003", "CM-00004"]);

    // The close variance counts the movements.
    const closed = (await close(cashier, storeA, a, "27.75")).body.data.shift;
    expect(closed.cash).toMatchObject({ expected: "27.750", variance: "0.000", varianceStatus: "balanced" });
  });

  it("needs an Idempotency-Key and replays a retry once", async () => {
    const id = await openOk(cashier);
    const missing = await move(cashier, storeA, id, { type: "pay_in", amount: "5", reason: "from_safe" }, null);
    expect([missing.status, missing.body.code]).toEqual([400, "VALIDATION_FAILED"]);

    const key = newKey();
    const body = { type: "pay_in", amount: "5", reason: "from_safe" };
    const first = await move(cashier, storeA, id, body, key);
    const again = await move(cashier, storeA, id, body, key);
    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(again.headers["idempotent-replayed"]).toBe("true");
    expect(again.body.data.cashMovement.number).toBe(first.body.data.cashMovement.number);
    expect(await CashMovement.countDocuments({ shiftId: id })).toBe(1);

    const reused = await move(cashier, storeA, id, { ...body, amount: "6" }, key);
    expect([reused.status, reused.body.code]).toEqual([409, "IDEMPOTENCY_KEY_REUSED"]);
  });

  it("checks the reason against the type, and needs a note for other", async () => {
    const id = await openOk(cashier);
    const wrong = await move(cashier, storeA, id, { type: "drop", amount: "5", reason: "petty_cash" });
    expect([wrong.status, wrong.body.code]).toEqual([400, "VALIDATION_FAILED"]);
    const noNote = await move(cashier, storeA, id, { type: "pay_out", amount: "5", reason: "other" });
    expect([noNote.status, noNote.body.code]).toEqual([400, "VALIDATION_FAILED"]);
    // More than any currency's 3 decimals fails the schema (TOO_MANY_DECIMALS is for fewer-decimal currencies).
    const decimals = await move(cashier, storeA, id, { type: "pay_in", amount: "5.0001", reason: "from_safe" });
    expect([decimals.status, decimals.body.code]).toEqual([400, "VALIDATION_FAILED"]);
    const zero = await move(cashier, storeA, id, { type: "pay_in", amount: "0", reason: "from_safe" });
    expect([zero.status, zero.body.code]).toEqual([400, "VALIDATION_FAILED"]);
    expect(await CashMovement.countDocuments({ shiftId: id })).toBe(0);
  });

  it("refuses a pay-out above the store's limit", async () => {
    await Store.updateOne({ _id: storeA }, { $set: { "cashSettings.payOutLimitMinor": 25000 } });
    const id = await openOk(cashier);
    const res = await move(cashier, storeA, id, { type: "pay_out", amount: "25.001", reason: "supplier" });
    expect([res.status, res.body.code]).toEqual([409, "PAY_OUT_LIMIT_EXCEEDED"]);
    expect(res.body.errors[0].meta).toEqual({ payOutLimit: "25.000" });
    expect((await move(cashier, storeA, id, { type: "pay_out", amount: "25", reason: "supplier" })).status).toBe(201);
    // The limit is on pay-outs only.
    expect((await move(cashier, storeA, id, { type: "pay_in", amount: "100", reason: "from_safe" })).status).toBe(201);
    expect((await move(cashier, storeA, id, { type: "drop", amount: "120", reason: "to_safe" })).status).toBe(201);
  });

  it("refuses taking more cash than the drawer holds, telling only shift:read how much there is", async () => {
    const id = await openOk(cashier);
    const blind = await move(cashier, storeA, id, { type: "drop", amount: "50.001", reason: "to_safe" });
    expect([blind.status, blind.body.code]).toEqual([409, "INSUFFICIENT_DRAWER_CASH"]);
    expect(blind.body.errors[0].meta).toBeUndefined();
    expect(blind.body.message).not.toContain("50.000");

    const seen = await move(manager, storeA, id, { type: "pay_out", amount: "60", reason: "staff" });
    expect([seen.status, seen.body.code]).toEqual([409, "INSUFFICIENT_DRAWER_CASH"]);
    expect(seen.body.errors[0].meta).toEqual({ available: "50.000" });

    // Exactly what is there is fine.
    const all = await moveOk(cashier, storeA, id, { type: "drop", amount: "50", reason: "to_safe" });
    expect(all.shift.cash.drops).toBe("50.000");
  });

  it("lets a manager record on a cashier's drawer; the movement stays the cashier's", async () => {
    const id = await openOk(cashier);
    const res = await moveOk(manager, storeA, id, { type: "drop", amount: "20", reason: "to_safe" });
    expect(res.cashMovement.recordedBy).toEqual({ id: manager.id, name: "Maryam Ali" });
    expect(res.shift.cash.expected).toBe("30.000");

    const forOther = await move(cashier2, storeA, id, { type: "pay_in", amount: "1", reason: "from_safe" });
    expect(forOther.status).toBe(403);
    const accountantTry = await move(accountant, storeA, id, { type: "pay_in", amount: "1", reason: "from_safe" });
    expect(accountantTry.status).toBe(403);

    const listed = (await listStore(cashier)).body.data.cashMovements;
    expect(listed).toHaveLength(1);
    expect(listed[0].cashier).toEqual({ id: cashier.id, name: "Ahmed Ali" });
  });

  it("refuses movements on a break or a closed shift, and on another store's shift", async () => {
    const id = await openOk(cashier);
    const wrongStore = await move(cashier, storeB, id, { type: "pay_in", amount: "1", reason: "from_safe" });
    expect(wrongStore.status).toBe(403); // the cashier has no access to store B

    await request.post(`${shiftPath(storeA, id)}/breaks`).set(auth(cashier.token)).send({ type: "lunch" });
    const onBreak = await move(cashier, storeA, id, { type: "pay_in", amount: "1", reason: "from_safe" });
    expect([onBreak.status, onBreak.body.code]).toEqual([409, "SHIFT_ON_BREAK"]);

    expect((await close(cashier, storeA, id, "50")).status).toBe(200);
    const closed = await move(cashier, storeA, id, { type: "pay_in", amount: "1", reason: "from_safe" });
    expect([closed.status, closed.body.code]).toEqual([409, "SHIFT_CLOSED"]);
    expect(await CashMovement.countDocuments({ shiftId: id })).toBe(0);
  });

  it("flags the drawer over the register's limit, and a drop clears it", async () => {
    await Register.updateOne({ _id: registerA1 }, { $set: { drawerLimitMinor: 70000 } });
    const id = await openOk(cashier);
    const over = await moveOk(cashier, storeA, id, { type: "pay_in", amount: "30", reason: "from_safe" });
    expect(over.shift.drawerOverLimit).toBe(true);
    const dropped = await moveOk(cashier, storeA, id, { type: "drop", amount: "20", reason: "to_safe" });
    expect(dropped.shift.drawerOverLimit).toBe(false);
  });
});

describe("movement lists", () => {
  let a: string; // cashier's shift at A
  let a2: string; // cashier2's shift at A
  let b: string; // manager's own shift at B

  beforeEach(async () => {
    a = await openOk(cashier);
    a2 = await openOk(cashier2, storeA, registerA2);
    b = await openOk(manager, storeB, registerB1);
    await moveOk(cashier, storeA, a, { type: "pay_in", amount: "10", reason: "change_float", reference: "PCV-0042" });
    await moveOk(cashier2, storeA, a2, { type: "pay_out", amount: "3", reason: "petty_cash", note: "Sugar for the staff room" });
    await moveOk(manager, storeB, b, { type: "drop", amount: "5", reason: "to_safe" });
    await moveOk(cashier, storeA, a, { type: "drop", amount: "4", reason: "to_safe" });
  });

  it("lists a store's movements newest first with names; a cashier sees only their own", async () => {
    const all = (await listStore(manager)).body.data;
    expect(all.cashMovements.map((m: { number: string }) => m.number)).toEqual(["CM-00004", "CM-00002", "CM-00001"]);
    expect(all.pagination).toMatchObject({ page: 1, total: 3 });
    expect(all.cashMovements[0]).toMatchObject({
      store: { id: storeA, name: "SEEF" },
      register: { id: registerA1, name: expect.any(String) },
      cashier: { id: cashier.id, name: "Ahmed Ali" },
    });

    const own = (await listStore(cashier)).body.data.cashMovements;
    expect(own.map((m: { number: string }) => m.number)).toEqual(["CM-00004", "CM-00001"]);
  });

  it("filters by type, reason, shift, register, text and day", async () => {
    const numbers = async (query: Record<string, string>) => {
      const res = await listStore(manager, storeA, query);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body.data.cashMovements.map((m: { number: string }) => m.number);
    };
    expect(await numbers({ type: "pay_in,pay_out" })).toEqual(["CM-00002", "CM-00001"]);
    expect(await numbers({ reason: "to_safe" })).toEqual(["CM-00004"]);
    expect(await numbers({ shiftId: a2 })).toEqual(["CM-00002"]);
    expect(await numbers({ registerId: registerA1 })).toEqual(["CM-00004", "CM-00001"]);
    expect(await numbers({ q: "pcv" })).toEqual(["CM-00001"]);
    expect(await numbers({ q: "staff room" })).toEqual(["CM-00002"]);
    expect(await numbers({ q: "sara" })).toEqual(["CM-00002"]);
    expect(await numbers({ q: "CM-00004" })).toEqual(["CM-00004"]);
    expect(await numbers({ q: "(.*" })).toEqual([]);
    expect(await numbers({ to: "2000-01-01" })).toEqual([]);
    expect(await numbers({ from: "2000-01-01" })).toHaveLength(3);

    const bad = await listStore(manager, storeA, { type: "refund" });
    expect([bad.status, bad.body.code]).toEqual([400, "VALIDATION_FAILED"]);
    expect((await listStore(manager, storeA, { from: "01-12-2026" })).status).toBe(400);
  });

  it("lists across stores with per-store visibility", async () => {
    // Manager: everything at A (store manager), own at B (cashier).
    const managerSees = (await listAll(manager)).body.data.cashMovements.map((m: { number: string }) => m.number);
    expect(managerSees).toEqual(["CM-00004", "CM-00003", "CM-00002", "CM-00001"]);

    const cashierSees = (await listAll(cashier)).body.data.cashMovements.map((m: { number: string }) => m.number);
    expect(cashierSees).toEqual(["CM-00004", "CM-00001"]);

    const accountantSees = (await listAll(accountant)).body.data;
    expect(accountantSees.pagination.total).toBe(4);
    expect(accountantSees.cashMovements.find((m: { number: string }) => m.number === "CM-00003").store.name).toBe("MUHARRAQ");

    const onlyB = (await listAll(accountant, { storeId: storeB })).body.data.cashMovements;
    expect(onlyB.map((m: { number: string }) => m.number)).toEqual(["CM-00003"]);
    expect((await listAll(cashier, { storeId: storeB })).status).toBe(403);
  });
});
