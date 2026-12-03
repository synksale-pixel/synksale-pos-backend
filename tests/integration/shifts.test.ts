/**
 * Purpose: Phase 4b-1 shifts over HTTP: open (one running shift per register and per cashier,
 * races, register states, count totals), current shift, get, store and organization lists
 * (visibility per store, filters), breaks, close (blind close, variance, force close, register
 * float and busy flag), register deactivation guard, and the shift checklist the frontend runs.
 */

import mongoose from "mongoose";
import { beforeEach, describe, expect, it } from "vitest";
import { request } from "../helpers/testApp";
import { Organization } from "../../src/models/organization.model";
import { User } from "../../src/models/user.model";
import { Role } from "../../src/models/role.model";
import { Register } from "../../src/models/register.model";
import { Shift } from "../../src/models/shift.model";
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
let role: (slug: string) => { _id: unknown };
let admin: Person;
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

const open = (p: Person, store = storeA, body: Record<string, unknown> = { registerId: registerA1, openingCash: "50" }) =>
  request.post(shiftsOf(store)).set(auth(p.token)).send(body);
const openOk = async (p: Person, store = storeA, registerId = registerA1, openingCash = "50") => {
  const res = await open(p, store, { registerId, openingCash });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data.shift as { id: string; [key: string]: unknown };
};
const close = (p: Person, store: string, id: string, body: Record<string, unknown> = { countedCash: "50" }) =>
  request.post(`${shiftPath(store, id)}/close`).set(auth(p.token)).send(body);
const get = (p: Person, store: string, id: string) => request.get(shiftPath(store, id)).set(auth(p.token));
const listStore = (p: Person, store = storeA, query: Record<string, string> = {}) =>
  request.get(shiftsOf(store)).query(query).set(auth(p.token));
const listAll = (p: Person, query: Record<string, string> = {}) => request.get("/api/v1/shifts").query(query).set(auth(p.token));
const current = (p: Person) => request.get("/api/v1/shifts/current").set(auth(p.token));
const startBreak = (p: Person, store: string, id: string, type = "prayer") =>
  request.post(`${shiftPath(store, id)}/breaks`).set(auth(p.token)).send({ type });
const endBreak = (p: Person, store: string, id: string) => request.post(`${shiftPath(store, id)}/breaks/end`).set(auth(p.token)).send();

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
  role = (slug: string) => roles.find((r) => r.slug === slug)!;
  admin = await person(orgId, "admin@alnoor.test", "Owner", { orgRoleId: role("org_admin")._id });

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

describe("open", () => {
  it("opens a shift with the float and an opening count, and marks the register busy", async () => {
    const res = await open(cashier, storeA, {
      registerId: registerA1,
      openingCash: "50",
      openingCount: [{ value: "20", quantity: 2 }, { value: "10", quantity: 1 }],
      notes: "Float handed over",
    });
    expect(res.status).toBe(201);
    const shift = res.body.data.shift;
    expect(shift).toMatchObject({
      status: "open",
      store: { id: storeA, name: "SEEF" },
      register: { id: registerA1, name: "Register 1" },
      cashier: { id: cashier.id, name: "Ahmed Ali" },
      closedAt: null,
      closedBy: null,
      forceClosed: false,
      breaks: [],
      transactionCount: 0,
      totalSales: "0.000",
      salesByMethod: { cash: "0.000", card: "0.000", wallet: "0.000", bank_transfer: "0.000" },
      drawerOverLimit: false,
      notes: { opening: "Float handed over", closing: null },
      cashMovements: [],
    });
    expect(shift.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // Blind: a cashier does not see the expected cash on a running shift.
    expect(shift.cash).toMatchObject({ opening: "50.000", expected: null, counted: null, variance: null, varianceStatus: null });
    expect(shift.counts).toHaveLength(1);
    expect(shift.counts[0]).toMatchObject({
      kind: "opening",
      countedCash: "50.000",
      lines: [{ value: "20.000", quantity: 2 }, { value: "10.000", quantity: 1 }],
      expectedCash: null,
      variance: null,
      varianceStatus: null,
      countedBy: { id: cashier.id, name: "Ahmed Ali" },
    });

    const registers = await request.get(`/api/v1/stores/${storeA}/registers`).set(auth(cashier.token));
    const r1 = registers.body.data.registers.find((r: { _id: string }) => r._id === registerA1);
    expect(r1.currentShift).toMatchObject({ id: shift.id, status: "open", cashier: { id: cashier.id, name: "Ahmed Ali" } });
  });

  it("409 COUNT_TOTAL_MISMATCH when the count does not add up (with countTotal)", async () => {
    const res = await open(cashier, storeA, { registerId: registerA1, openingCash: "50", openingCount: [{ value: "20", quantity: 2 }] });
    expect([res.status, res.body.code]).toEqual([400, "COUNT_TOTAL_MISMATCH"]);
    expect(res.body.errors[0].meta).toEqual({ countTotal: "40.000" });
    expect(await Shift.countDocuments({})).toBe(0);
  });

  it("400 for more decimals than the currency has", async () => {
    const res = await open(cashier, storeA, { registerId: registerA1, openingCash: "50.0001" });
    expect(res.status).toBe(400);
  });

  it("SHIFT_ALREADY_OPEN for the caller's second open, in any store, with the running shift in meta", async () => {
    const first = await openOk(manager, storeA);
    const again = await open(manager, storeB, { registerId: registerB1, openingCash: "10" });
    expect([again.status, again.body.code]).toEqual([409, "SHIFT_ALREADY_OPEN"]);
    expect(again.body.errors[0].meta).toEqual({ shiftId: first.id, storeId: storeA, registerId: registerA1 });
  });

  it("REGISTER_BUSY names the cashier, with the shift and cashier in meta", async () => {
    const first = await openOk(cashier);
    const res = await open(cashier2);
    expect([res.status, res.body.code]).toEqual([409, "REGISTER_BUSY"]);
    expect(res.body.message).toBe("Register 1 already has a shift open by Ahmed Ali.");
    expect(res.body.errors[0].meta).toEqual({ shiftId: first.id, cashier: { id: cashier.id, name: "Ahmed Ali" } });
  });

  it("two cashiers opening the same register at once: exactly one succeeds", async () => {
    const [a, b] = await Promise.all([open(cashier), open(cashier2)]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect(await Shift.countDocuments({ isOpen: true })).toBe(1);
  });

  it("one cashier opening on two registers at once: exactly one succeeds", async () => {
    const [a, b] = await Promise.all([
      open(cashier, storeA, { registerId: registerA1, openingCash: "1" }),
      open(cashier, storeA, { registerId: registerA2, openingCash: "1" }),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect(await Shift.countDocuments({ isOpen: true })).toBe(1);
  });

  it("REGISTER_INACTIVE, REGISTER_NOT_FOUND, and a register of another store", async () => {
    await request.patch(`/api/v1/stores/${storeA}/registers/${registerA2}`).set(auth(admin.token)).send({ isActive: false });
    const inactive = await open(cashier, storeA, { registerId: registerA2, openingCash: "1" });
    expect([inactive.status, inactive.body.code]).toEqual([409, "REGISTER_INACTIVE"]);

    const missing = await open(cashier, storeA, { registerId: new mongoose.Types.ObjectId().toString(), openingCash: "1" });
    expect([missing.status, missing.body.code]).toEqual([404, "REGISTER_NOT_FOUND"]);

    const foreign = await open(admin, storeA, { registerId: registerB1, openingCash: "1" });
    expect([foreign.status, foreign.body.code]).toEqual([404, "REGISTER_NOT_FOUND"]);
  });

  it("needs sale:create at the store and an active store", async () => {
    expect((await open(accountant)).status).toBe(403);
    expect((await open(cashier, storeB, { registerId: registerB1, openingCash: "1" })).status).toBe(403);

    await request.patch(`/api/v1/stores/${storeA}/deactivate`).set(auth(admin.token)).send();
    const res = await open(admin);
    expect(res.status).toBe(403);
  });
});

describe("current shift and reads", () => {
  it("GET /shifts/current returns the running shift in any store, or null", async () => {
    expect((await current(manager)).body.data).toEqual({ shift: null });
    const shift = await openOk(manager, storeB, registerB1);
    const res = await current(manager);
    expect(res.status).toBe(200);
    expect(res.body.data.shift).toMatchObject({ id: shift.id, store: { id: storeB, name: "MUHARRAQ" }, status: "open" });
    // A cashier at B: still blind there.
    expect(res.body.data.shift.cash.expected).toBeNull();

    await close(manager, storeB, shift.id).expect(200);
    expect((await current(manager)).body.data.shift).toBeNull();
  });

  it("GET one: own shift or shift:read; others get 403; unknown is SHIFT_NOT_FOUND", async () => {
    const shift = await openOk(cashier);
    expect((await get(cashier, storeA, shift.id)).status).toBe(200);
    expect((await get(cashier2, storeA, shift.id)).status).toBe(403);

    const asManager = await get(manager, storeA, shift.id);
    expect(asManager.status).toBe(200);
    // shift:read sees the expected cash of a running shift.
    expect(asManager.body.data.shift.cash.expected).toBe("50.000");
    expect((await get(accountant, storeA, shift.id)).body.data.shift.cash.expected).toBe("50.000");

    const missing = await get(manager, storeA, new mongoose.Types.ObjectId().toString());
    expect([missing.status, missing.body.code]).toEqual([404, "SHIFT_NOT_FOUND"]);
    // A shift of another store is not found through this store.
    const other = await get(admin, storeB, shift.id);
    expect([other.status, other.body.code]).toEqual([404, "SHIFT_NOT_FOUND"]);
  });
});

describe("lists", () => {
  let a1: string;
  let a2: string;
  let b1: string;

  beforeEach(async () => {
    a1 = (await openOk(cashier, storeA, registerA1)).id;
    await close(cashier, storeA, a1, { countedCash: "49" }).expect(200);
    a2 = (await openOk(cashier2, storeA, registerA2)).id;
    b1 = (await openOk(manager, storeB, registerB1)).id;
  });

  const ids = (res: { body: { data: { shifts: { id: string }[] } } }) => res.body.data.shifts.map((s) => s.id);

  it("store list: newest first for shift:read; only own shifts without it", async () => {
    expect(ids(await listStore(manager))).toEqual([a2, a1]);
    expect(ids(await listStore(cashier))).toEqual([a1]);
    // cashierId and variance are ignored without shift:read.
    expect(ids(await listStore(cashier, storeA, { cashierId: cashier2.id }))).toEqual([a1]);
  });

  it("store list filters: status, registerId, cashierId, variance, dates", async () => {
    expect(ids(await listStore(manager, storeA, { status: "open,on_break" }))).toEqual([a2]);
    expect(ids(await listStore(manager, storeA, { status: "closed" }))).toEqual([a1]);
    expect(ids(await listStore(manager, storeA, { registerId: registerA2 }))).toEqual([a2]);
    expect(ids(await listStore(manager, storeA, { cashierId: cashier.id }))).toEqual([a1]);
    expect(ids(await listStore(manager, storeA, { variance: "short" }))).toEqual([a1]);
    expect(ids(await listStore(manager, storeA, { variance: "over" }))).toEqual([]);
    expect(ids(await listStore(manager, storeA, { from: "2000-01-01", to: "2000-01-02" }))).toEqual([]);
    expect(ids(await listStore(manager, storeA, { from: "2000-01-01" }))).toEqual([a2, a1]);
  });

  it("store list: 400 for bad filters, 403 without sale:create or shift:read", async () => {
    for (const query of [{ status: "running" }, { variance: "off" }, { from: "01/12/2026" }, { registerId: "x" }]) {
      const res = await listStore(manager, storeA, query);
      expect(res.status, JSON.stringify(query)).toBe(400);
    }
    const clerk = await person(orgId, "x@alnoor.test", "X", { storeAccess: [{ storeId: storeA, roleId: role("inventory_clerk")._id }] });
    expect((await listStore(clerk)).status).toBe(403);
    expect((await listAll(clerk)).status).toBe(403);
  });

  it("GET /shifts: per-store visibility across stores", async () => {
    // Org admin and accountant: every shift.
    expect(ids(await listAll(admin))).toEqual([b1, a2, a1]);
    expect(ids(await listAll(accountant))).toEqual([b1, a2, a1]);
    // Manager: shift:read at A (all of A), cashier at B (own there).
    expect(ids(await listAll(manager))).toEqual([b1, a2, a1]);
    // Cashier: own shifts only.
    expect(ids(await listAll(cashier))).toEqual([a1]);
    // storeId narrows, and a store without access is 403.
    expect(ids(await listAll(admin, { storeId: storeB }))).toEqual([b1]);
    expect((await listAll(cashier, { storeId: storeB })).status).toBe(403);
    // Filters work across stores.
    expect(ids(await listAll(admin, { status: "open,on_break" }))).toEqual([b1, a2]);
    expect(ids(await listAll(admin, { cashierId: manager.id }))).toEqual([b1]);
  });

  it("GET /shifts: the other cashier at A sees nothing of the manager at B", async () => {
    const other = await person(orgId, "nour@alnoor.test", "Nour", { storeAccess: [{ storeId: storeB, roleId: role("cashier")._id }] });
    expect(ids(await listAll(other))).toEqual([]);
  });
});

describe("breaks", () => {
  it("start and end: on_break blocks a second start, end reopens with at least 1 minute", async () => {
    const shift = await openOk(cashier);
    const started = await startBreak(cashier, storeA, shift.id);
    expect(started.status).toBe(201);
    expect(started.body.data.shift.status).toBe("on_break");
    expect(started.body.data.shift.breaks[0]).toMatchObject({ type: "prayer", endedAt: null, durationMinutes: 0 });

    const again = await startBreak(cashier, storeA, shift.id);
    expect([again.status, again.body.code]).toEqual([409, "SHIFT_ON_BREAK"]);

    const ended = await endBreak(cashier, storeA, shift.id);
    expect(ended.status).toBe(200);
    expect(ended.body.data.shift.status).toBe("open");
    expect(ended.body.data.shift.breaks[0].endedAt).toEqual(expect.any(String));
    expect(ended.body.data.shift.breaks[0].durationMinutes).toBeGreaterThanOrEqual(1);

    const endAgain = await endBreak(cashier, storeA, shift.id);
    expect([endAgain.status, endAgain.body.code]).toEqual([409, "SHIFT_NOT_ON_BREAK"]);
  });

  it("only the shift's own cashier, not a manager", async () => {
    const shift = await openOk(cashier);
    expect((await startBreak(manager, storeA, shift.id)).status).toBe(403);
    expect((await startBreak(cashier, storeA, shift.id, "nap")).status).toBe(400);
  });

  it("concurrent starts: exactly one succeeds", async () => {
    const shift = await openOk(cashier);
    const [a, b] = await Promise.all([startBreak(cashier, storeA, shift.id), startBreak(cashier, storeA, shift.id)]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect((await Shift.findById(shift.id))!.breaks).toHaveLength(1);
  });
});

describe("close", () => {
  it("closes with a count: reveals expected and variance, frees the register, sets lastClosingCash", async () => {
    await request.patch(`/api/v1/stores/${storeA}`).set(auth(admin.token)).send({ cashSettings: { tolerance: "0.500" } });
    const shift = await openOk(cashier);
    const res = await close(cashier, storeA, shift.id, {
      countedCash: "49.600",
      count: [{ value: "20", quantity: 2 }, { value: "5", quantity: 1 }, { value: "4.6", quantity: 1 }],
      notes: "Coin under the counter",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const closed = res.body.data.shift;
    expect(closed).toMatchObject({
      status: "closed",
      closedBy: { id: cashier.id, name: "Ahmed Ali" },
      forceClosed: false,
      cash: { expected: "50.000", counted: "49.600", variance: "-0.400", varianceStatus: "balanced" },
      notes: { closing: "Coin under the counter" },
    });
    expect(closed.closedAt).toEqual(expect.any(String));
    expect(closed.counts.map((c: { kind: string }) => c.kind)).toEqual(["opening", "close"]);
    expect(closed.counts[1]).toMatchObject({
      expectedCash: "50.000",
      variance: "-0.400",
      varianceStatus: "balanced",
      lines: [{ value: "20.000", quantity: 2 }, { value: "5.000", quantity: 1 }, { value: "4.600", quantity: 1 }],
    });

    const register = (await request.get(`/api/v1/stores/${storeA}/registers/${registerA1}`).set(auth(cashier.token))).body.data.register;
    expect(register).toMatchObject({ currentShift: null, lastClosingCash: "49.600" });

    // The register is free again; the cashier can open a new shift.
    await openOk(cashier2);
  });

  it("variance status against the tolerance: over and short", async () => {
    await request.patch(`/api/v1/stores/${storeA}`).set(auth(admin.token)).send({ cashSettings: { tolerance: "0.500" } });
    const over = await openOk(cashier);
    expect((await close(cashier, storeA, over.id, { countedCash: "50.600" })).body.data.shift.cash.varianceStatus).toBe("over");
    const short = await openOk(cashier);
    expect((await close(cashier, storeA, short.id, { countedCash: "49" })).body.data.shift.cash).toMatchObject({
      variance: "-1.000",
      varianceStatus: "short",
    });
  });

  it("the closed shift shows its figures to the cashier afterwards (blind only while running)", async () => {
    const shift = await openOk(cashier);
    await close(cashier, storeA, shift.id, { countedCash: "48" }).expect(200);
    const res = await get(cashier, storeA, shift.id);
    expect(res.body.data.shift.cash).toMatchObject({ expected: "50.000", variance: "-2.000", varianceStatus: "short" });
  });

  it("SHIFT_CLOSED on a second close, and on breaks after close", async () => {
    const shift = await openOk(cashier);
    await close(cashier, storeA, shift.id).expect(200);
    const again = await close(cashier, storeA, shift.id);
    expect([again.status, again.body.code]).toEqual([409, "SHIFT_CLOSED"]);
    const brk = await startBreak(cashier, storeA, shift.id);
    expect([brk.status, brk.body.code]).toEqual([409, "SHIFT_CLOSED"]);
  });

  it("concurrent closes: exactly one succeeds", async () => {
    const shift = await openOk(cashier);
    const [a, b] = await Promise.all([close(cashier, storeA, shift.id), close(cashier, storeA, shift.id)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect((await Shift.findById(shift.id))!.counts.filter((c) => c.kind === "close")).toHaveLength(1);
  });

  it("closing during a break ends the break", async () => {
    const shift = await openOk(cashier);
    await startBreak(cashier, storeA, shift.id).expect(201);
    const res = await close(cashier, storeA, shift.id);
    expect(res.status).toBe(200);
    expect(res.body.data.shift.breaks[0].endedAt).toEqual(expect.any(String));
  });

  it("force close: a manager closes another cashier's shift; a cashier cannot", async () => {
    const shift = await openOk(cashier);
    const denied = await close(cashier2, storeA, shift.id);
    expect(denied.status).toBe(403);

    const res = await close(manager, storeA, shift.id, { countedCash: "50" });
    expect(res.status).toBe(200);
    expect(res.body.data.shift).toMatchObject({ forceClosed: true, closedBy: { id: manager.id, name: "Maryam Ali" }, cashier: { id: cashier.id } });
    expect((await current(cashier)).body.data.shift).toBeNull();
  });

  it("COUNT_TOTAL_MISMATCH leaves the shift open", async () => {
    const shift = await openOk(cashier);
    const res = await close(cashier, storeA, shift.id, { countedCash: "50", count: [{ value: "20", quantity: 1 }] });
    expect([res.status, res.body.code]).toEqual([400, "COUNT_TOTAL_MISMATCH"]);
    expect((await Shift.findById(shift.id))!.isOpen).toBe(true);
  });

  it("a deactivated store's running shift can still be read and closed", async () => {
    const shift = await openOk(cashier);
    await request.patch(`/api/v1/stores/${storeA}/deactivate`).set(auth(admin.token)).send().expect(200);
    expect((await get(cashier, storeA, shift.id)).status).toBe(200);
    expect((await close(cashier, storeA, shift.id)).status).toBe(200);
  });
});

describe("registers with shifts", () => {
  it("a register with a running shift cannot be deactivated; after close it can", async () => {
    const shift = await openOk(cashier);
    const path = `/api/v1/stores/${storeA}/registers/${registerA1}`;
    const res = await request.patch(path).set(auth(admin.token)).send({ isActive: false });
    expect([res.status, res.body.code]).toEqual([409, "REGISTER_HAS_OPEN_SHIFT"]);
    // Renaming is fine.
    expect((await request.patch(path).set(auth(admin.token)).send({ name: "Main till" })).status).toBe(200);

    await close(cashier, storeA, shift.id).expect(200);
    expect((await request.patch(path).set(auth(admin.token)).send({ isActive: false })).status).toBe(200);
  });

  it("a register that has had a shift cannot be deleted (REGISTER_IN_USE)", async () => {
    const shift = await openOk(cashier, storeA, registerA2);
    await close(cashier, storeA, shift.id).expect(200);
    const res = await request.delete(`/api/v1/stores/${storeA}/registers/${registerA2}`).set(auth(admin.token));
    expect([res.status, res.body.code]).toEqual([409, "REGISTER_IN_USE"]);
  });

  it("drawerOverLimit when expected cash is above the register's limit", async () => {
    await request.patch(`/api/v1/stores/${storeA}/registers/${registerA1}`).set(auth(admin.token)).send({ drawerLimit: "40" });
    const shift = await openOk(cashier);
    expect(shift.drawerOverLimit).toBe(true);
  });
});

describe("the frontend's checklist (shift steps)", () => {
  it("open, busy register, resume, break, close blind, force close, cash sessions", async () => {
    // 1. Open on Register 1; a second device on the same register gets REGISTER_BUSY.
    const shift = await openOk(cashier);
    expect((await open(cashier2)).body.code).toBe("REGISTER_BUSY");
    // 2. Same cashier on another device: SHIFT_ALREADY_OPEN with the id; current returns it.
    const again = await open(cashier, storeA, { registerId: registerA2, openingCash: "1" });
    expect(again.body.errors[0].meta.shiftId).toBe(shift.id);
    expect((await current(cashier)).body.data.shift.id).toBe(shift.id);
    // 3. Break and back.
    await startBreak(cashier, storeA, shift.id, "lunch").expect(201);
    await endBreak(cashier, storeA, shift.id).expect(200);
    // 6. Close as the cashier: no expected cash before, revealed after.
    expect((await get(cashier, storeA, shift.id)).body.data.shift.cash.expected).toBeNull();
    const closed = await close(cashier, storeA, shift.id, { countedCash: "50" });
    expect(closed.body.data.shift.cash).toMatchObject({ expected: "50.000", varianceStatus: "balanced" });
    // 7. Force close another cashier's shift as the store manager.
    const other = await openOk(cashier2);
    expect((await close(manager, storeA, other.id, { countedCash: "45" })).body.data.shift.forceClosed).toBe(true);
    // 8. Cash Sessions: closed shifts with their variance status.
    const sessions = await listStore(manager, storeA, { status: "closed" });
    expect(sessions.body.data.shifts.map((s: { cash: { varianceStatus: string } }) => s.cash.varianceStatus)).toEqual(["short", "balanced"]);
  });
});
