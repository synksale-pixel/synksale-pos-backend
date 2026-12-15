/**
 * Purpose: Phase 4d-2 over HTTP: voids (own cashier, the sale's own open shift, before any return,
 * sale:void or a manager's approval; every line, payment, stock unit and loyalty point back; the
 * shift's, the sale's and the customer's figures; Idempotency-Key replay) and the return lists
 * (visibility, filters, search, summary, across stores), plus the sale list's status=voided.
 * 4d-3: `voidable` on the sale, the return lists' amount filter and summary.byKind, and the cashier
 * lists (one store and across stores).
 */
import mongoose from "mongoose";
import { beforeEach, describe, expect, it } from "vitest";
import { request } from "../helpers/testApp";
import { Organization } from "../../src/models/organization.model";
import { User } from "../../src/models/user.model";
import { Role } from "../../src/models/role.model";
import { Store } from "../../src/models/store.model";
import { Register } from "../../src/models/register.model";
import { StockLevel } from "../../src/models/stockLevel.model";
import { StockMovement } from "../../src/models/stockMovement.model";
import { Customer } from "../../src/models/customer.model";
import { Shift } from "../../src/models/shift.model";
import { SaleReturn } from "../../src/models/saleReturn.model";
import { LoyaltyLedgerEntry } from "../../src/models/loyaltyLedgerEntry.model";
import { seedDefaultRolesForOrganization } from "../../src/services/roleSeed.service";
import { seedDefaultTaxRates } from "../../src/services/taxRate.service";
import { generateAccessToken } from "../../src/services/auth.service";
import { customerExample } from "../../src/docs/customer.openapi";
import { singleExample } from "../../src/docs/product.openapi";

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const PASSWORD = "SecurePassword123";

const storeBody = (code: string) => ({
  name: code,
  code,
  address: { line1: "Road 2", city: "Manama", state: "Capital", country: "Bahrain", postalCode: "324" },
  countryCode: "BH",
  timezone: "Asia/Bahrain",
});

interface Person {
  id: string;
  email: string;
  token: string;
}

async function person(orgId: unknown, email: string, firstName: string, opts: { orgRoleId?: unknown; storeAccess?: { storeId: unknown; roleId: unknown }[] }): Promise<Person> {
  const user = await User.create({
    organizationId: orgId,
    email,
    passwordHash: PASSWORD,
    firstName,
    lastName: "Ali",
    isActive: true,
    orgRoleId: opts.orgRoleId ?? null,
    storeAccess: opts.storeAccess ?? [],
  });
  return {
    id: user._id.toString(),
    email,
    token: generateAccessToken({ userId: user._id.toString(), organizationId: String(orgId), isSuperAdmin: false }),
  };
}

async function post(token: string, path: string, body: Record<string, unknown>) {
  const res = await request.post(path).set(auth(token)).send(body);
  expect(res.status, `${path} ${JSON.stringify(res.body)}`).toBe(201);
  return res.body.data;
}

let orgId: mongoose.Types.ObjectId;
let storeId: string;
let register1: string;
let register2: string;
let admin: Person;
let cashier: Person;
let manager: Person;
let coffee: string; // 2.750, VAT 10% included, 24 in stock at 1.600
let cashierShift: string;
let managerShift: string;

let keySeq = 0;
const newKey = () => `ret-key-${Date.now()}-${++keySeq}`;

const sell = (p: Person, body: Record<string, unknown>, key = newKey()) =>
  request.post(`/api/v1/stores/${storeId}/sales`).set(auth(p.token)).set("Idempotency-Key", key).send(body);
const sellOk = async (p: Person, body: Record<string, unknown>) => {
  const res = await sell(p, body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data.sale;
};
const giveBack = (p: Person, saleId: string, body: Record<string, unknown>, key = newKey()) =>
  request.post(`/api/v1/stores/${storeId}/sales/${saleId}/returns`).set(auth(p.token)).set("Idempotency-Key", key).send(body);
const giveBackOk = async (p: Person, saleId: string, body: Record<string, unknown>) => {
  const res = await giveBack(p, saleId, body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data;
};
const approve = (caller: Person, approver: Person, action: string, password = PASSWORD, store = storeId) =>
  request.post(`/api/v1/stores/${store}/approvals`).set(auth(caller.token)).send({ email: approver.email, password, action });
const tokenFor = async (action: string, approver: Person = manager) => {
  const res = await approve(cashier, approver, action);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data.approvalToken as string;
};
const getShift = async (id: string) =>
  (await request.get(`/api/v1/stores/${storeId}/shifts/${id}`).set(auth(manager.token))).body.data.shift;
const getSale = async (id: string) => (await request.get(`/api/v1/stores/${storeId}/sales/${id}`).set(auth(manager.token))).body.data.sale;

const coffeeLine = (quantity = 1, extra: Record<string, unknown> = {}) => ({ variantId: coffee, quantity, unitPrice: "2.750", ...extra });
const cash = (amount: string, tendered?: string) => ({ method: "cash", amount, ...(tendered ? { tendered } : {}) });
const openShift = async (p: Person, registerId: string, openingCash = "50") =>
  (await post(p.token, `/api/v1/stores/${storeId}/shifts`, { registerId, openingCash })).shift.id as string;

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
  await seedDefaultTaxRates(org._id, "BHD");
  const roles = await Role.find({ organizationId: org._id });
  const role = (slug: string) => roles.find((r) => r.slug === slug)!;
  admin = await person(orgId, "admin@alnoor.test", "Owner", { orgRoleId: role("org_admin")._id });

  storeId = (await post(admin.token, "/api/v1/stores", storeBody("SEEF"))).store._id;
  await Store.updateOne({ _id: storeId }, { $set: { invoicePrefix: "SEEF", taxRegistrationNumber: "220000123400002" } });
  register1 = String((await Register.findOne({ storeId }))!._id);
  register2 = (await post(admin.token, `/api/v1/stores/${storeId}/registers`, { name: "Counter 2" })).register._id;

  const product = (
    await post(admin.token, "/api/v1/products", {
      ...singleExample,
      categoryId: undefined,
      taxRateId: undefined,
      imageUrl: undefined,
      inventory: { trackInventory: true, returnable: true, openingStock: [{ storeId, quantity: 24, unitCost: "1.600" }] },
    })
  ).product;
  coffee = product.variants[0].id;

  const at = (slug: string) => ({ storeId, roleId: role(slug)._id });
  cashier = await person(orgId, "ahmed@alnoor.test", "Ahmed", { storeAccess: [at("cashier")] });
  manager = await person(orgId, "maryam@alnoor.test", "Maryam", { storeAccess: [at("store_manager")] });
  cashierShift = await openShift(cashier, register1);
  managerShift = await openShift(manager, register2);
});

const voidIt = (p: Person, saleId: string, body: Record<string, unknown>, key = newKey()) =>
  request.post(`/api/v1/stores/${storeId}/sales/${saleId}/void`).set(auth(p.token)).set("Idempotency-Key", key).send(body);
const listStore = (p: Person, query = "") => request.get(`/api/v1/stores/${storeId}/returns${query}`).set(auth(p.token));
const listAll = (p: Person, query = "") => request.get(`/api/v1/returns${query}`).set(auth(p.token));
const level = async () => (await StockLevel.findOne({ storeId, variantId: coffee }))!.quantityMilli;

describe("voids", () => {
  it("needs sale:void or an approval, then cancels the whole sale", async () => {
    const sale = await sellOk(cashier, {
      shiftId: cashierShift,
      lines: [coffeeLine(2)],
      payments: [{ method: "card", amount: "3.000", reference: "AUTH 1" }, cash("2.500", "5.000")],
    });
    expect(await level()).toBe(22_000);

    const denied = await voidIt(cashier, sale.id, { reason: "cashier_error" });
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe("VOID_NOT_ALLOWED");
    const wrongAction = await voidIt(cashier, sale.id, { reason: "cashier_error", approvalToken: await tokenFor("sale:refund") });
    expect(wrongAction.status).toBe(400);
    expect(wrongAction.body.errors[0].meta.reason).toBe("wrong_action");

    const res = await voidIt(cashier, sale.id, { reason: "cashier_error", note: "Rang up twice.", approvalToken: await tokenFor("sale:void") });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const { saleReturn, sale: after } = res.body.data;
    expect(saleReturn).toMatchObject({
      kind: "void",
      number: "SEEF-26-R000001",
      reason: "cashier_error",
      note: "Rang up twice.",
      approvedBy: { id: manager.id, name: "Maryam Ali" },
      cashier: { id: cashier.id },
      shiftId: cashierShift,
      sale: { id: sale.id, number: sale.number },
      totals: { total: "5.500", amountRefunded: "5.500", taxTotal: sale.totals.taxTotal, taxableAmount: sale.totals.taxableAmount },
      refunds: [
        { method: "card", amount: "3.000", reference: null },
        { method: "cash", amount: "2.500", reference: null },
      ],
    });
    expect(saleReturn.lines).toHaveLength(1);
    expect(saleReturn.lines[0]).toMatchObject({ saleLineId: sale.lines[0].id, quantity: 2, total: "5.500", restocked: true });
    expect(saleReturn.totals.taxBreakdown).toEqual(sale.totals.taxBreakdown);
    expect(after).toMatchObject({ status: "voided", refunded: "5.500", returns: [{ id: saleReturn.id, kind: "void", amount: "5.500" }] });
    expect(after.voided).toMatchObject({
      by: { id: cashier.id },
      approvedBy: { id: manager.id },
      reason: "cashier_error",
      note: "Rang up twice.",
      returnId: saleReturn.id,
    });

    expect(await level()).toBe(24_000);
    const movement = await StockMovement.findOne({ "source.id": saleReturn.id }).lean();
    expect(movement).toMatchObject({ type: "sale_return", quantityMilli: 2_000, unitCostMinor: 1_600 });

    const full = await getSale(sale.id);
    expect(full.lines[0].returnedQuantity).toBe(2);
    const shift = await getShift(cashierShift);
    expect(shift).toMatchObject({ transactionCount: 2, totalSales: "5.500", totalRefunds: "5.500", netSales: "0.000", cash: { expected: "50.000" } });
    expect(shift.salesByMethod).toMatchObject({ cash: "0.000", card: "0.000" });

    // Nothing left: a second void, or a return, is refused.
    const again = await voidIt(cashier, sale.id, { reason: "cashier_error", approvalToken: await tokenFor("sale:void") });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe("SALE_VOIDED");
    const ret = await giveBack(manager, sale.id, { shiftId: managerShift, lines: [{ saleLineId: sale.lines[0].id, quantity: 1 }], reason: "defective" });
    expect(ret.body.code).toBe("SALE_VOIDED");
  });

  it("is only for the sale's own cashier, on its open shift, before any return", async () => {
    const sale = await sellOk(cashier, { shiftId: cashierShift, lines: [coffeeLine(2)], payments: [cash("5.500")] });

    // A manager holding sale:void still cannot void another cashier's sale.
    const notYours = await voidIt(manager, sale.id, { reason: "cashier_error" });
    expect(notYours.status).toBe(403);
    expect(notYours.body.code).toBe("SHIFT_NOT_YOURS");

    // On a break.
    await post(cashier.token, `/api/v1/stores/${storeId}/shifts/${cashierShift}/breaks`, { type: "prayer" });
    const onBreak = await voidIt(cashier, sale.id, { reason: "cashier_error", approvalToken: await tokenFor("sale:void") });
    expect(onBreak.status).toBe(409);
    expect(onBreak.body.code).toBe("SHIFT_ON_BREAK");
    const ended = await request.post(`/api/v1/stores/${storeId}/shifts/${cashierShift}/breaks/end`).set(auth(cashier.token));
    expect(ended.status, JSON.stringify(ended.body)).toBeLessThan(300);

    // After a return.
    await giveBackOk(manager, sale.id, { shiftId: managerShift, lines: [{ saleLineId: sale.lines[0].id, quantity: 1 }], reason: "defective" });
    const hasReturns = await voidIt(cashier, sale.id, { reason: "cashier_error", approvalToken: await tokenFor("sale:void") });
    expect(hasReturns.status).toBe(409);
    expect(hasReturns.body.code).toBe("SALE_HAS_RETURNS");

    // After the shift closes.
    const other = await sellOk(cashier, { shiftId: cashierShift, lines: [coffeeLine(1)], payments: [cash("2.750")] });
    const closed = await request.post(`/api/v1/stores/${storeId}/shifts/${cashierShift}/close`).set(auth(cashier.token)).send({ countedCash: "52.750" });
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    const late = await voidIt(cashier, other.id, { reason: "cashier_error", approvalToken: await tokenFor("sale:void") });
    expect(late.status).toBe(409);
    expect(late.body.code).toBe("VOID_SHIFT_CLOSED");

    expect((await voidIt(cashier, new mongoose.Types.ObjectId().toString(), { reason: "cashier_error" })).body.code).toBe("SALE_NOT_FOUND");
    const noNote = await voidIt(cashier, other.id, { reason: "other" });
    expect(noNote.status).toBe(400);
  });

  it("replays a retry with the same Idempotency-Key, and needs one", async () => {
    const sale = await sellOk(manager, { shiftId: managerShift, lines: [coffeeLine(1)], payments: [cash("2.750")] });
    const missing = await request.post(`/api/v1/stores/${storeId}/sales/${sale.id}/void`).set(auth(manager.token)).send({ reason: "customer_cancelled" });
    expect(missing.status).toBe(400);
    const key = newKey();
    const first = await voidIt(manager, sale.id, { reason: "customer_cancelled" }, key);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.data.saleReturn.approvedBy).toBeNull();
    const replay = await voidIt(manager, sale.id, { reason: "customer_cancelled" }, key);
    expect(replay.status).toBe(201);
    expect(replay.body.data.saleReturn.id).toBe(first.body.data.saleReturn.id);
    expect(await SaleReturn.countDocuments({ saleId: sale.id })).toBe(1);
  });

  it("caps the cash at the drawer", async () => {
    const sale = await sellOk(manager, { shiftId: managerShift, lines: [coffeeLine(1)], payments: [cash("2.750")] });
    // 52.000 paid out of the 52.750 in the drawer (set directly: the drawer arithmetic is the shift's).
    await Shift.updateOne({ _id: managerShift }, { $set: { payOutsMinor: 52_000 } });
    const res = await voidIt(manager, sale.id, { reason: "customer_cancelled" });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: "INSUFFICIENT_DRAWER_CASH", errors: [{ meta: { expectedCash: "0.750" } }] });
  });
});

describe("voids with a customer", () => {
  it("reverses all loyalty and the spend", async () => {
    await Organization.updateOne(
      { _id: orgId },
      {
        $set: {
          "settings.loyalty": { enabled: true, earnPoints: 1, earnPerMinor: 100, pointValueMinor: 10, minRedeemPoints: 100, maxRedeemPercent: 50, expiryMonths: 12 },
        },
      }
    );
    const customer = (await post(admin.token, "/api/v1/customers", customerExample)).customer;
    const customerId = customer.id ?? customer._id;
    await LoyaltyLedgerEntry.create({ organizationId: orgId, customerId, type: "adjust", points: 500, at: new Date(Date.now() - 60_000), reason: "Opening" });
    const sale = await sellOk(manager, { shiftId: managerShift, customerId, lines: [coffeeLine(4)], loyalty: { redeemPoints: 100 }, payments: [cash("10.000")] });
    expect(sale.loyalty).toMatchObject({ redeemed: 100, earned: 100, balance: 500 });

    const res = await voidIt(manager, sale.id, { reason: "customer_cancelled" });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.data.saleReturn.loyalty).toEqual({ reversed: 100, restored: 100, balance: 500 });
    expect((await Customer.findById(customerId))!.totalSpentMinor).toBe(0);
  });
});

describe("return lists", () => {
  let saleA: { id: string; number: string; lines: { id: string }[] };
  let returnId: string;
  let voidId: string;

  beforeEach(async () => {
    saleA = await sellOk(cashier, { shiftId: cashierShift, lines: [coffeeLine(2)], payments: [{ method: "card", amount: "5.500" }] });
    returnId = (
      await giveBackOk(cashier, saleA.id, {
        shiftId: cashierShift,
        lines: [{ saleLineId: saleA.lines[0].id, quantity: 1 }],
        reason: "defective",
        approvalToken: await tokenFor("sale:refund"),
      })
    ).saleReturn.id;
    const saleB = await sellOk(manager, { shiftId: managerShift, lines: [coffeeLine(2)], payments: [cash("5.500")] });
    voidId = (await voidIt(manager, saleB.id, { reason: "customer_cancelled" })).body.data.saleReturn.id;
  });

  it("shows everything with sale:read, own documents with only sale:create, and a summary", async () => {
    const all = await listStore(manager);
    expect(all.status).toBe(200);
    expect(all.body.data.saleReturns.map((r: { id: string }) => r.id)).toEqual([voidId, returnId]);
    expect(all.body.data.saleReturns[1]).toMatchObject({ kind: "return", lineCount: 1, itemCount: 1, totals: { amountRefunded: "2.750" } });
    expect(all.body.data.saleReturns[1].lines).toBeUndefined();
    expect(all.body.data.summary).toEqual({
      count: 2,
      refunded: "8.250",
      byMethod: { cash: "5.500", card: "2.750", wallet: "0.000", bank_transfer: "0.000" },
      byKind: { return: { count: 1, refunded: "2.750" }, void: { count: 1, refunded: "5.500" } },
    });
    // byKind follows the filter, and both kinds are always present.
    expect((await listStore(manager, "?kind=void")).body.data.summary.byKind).toEqual({
      return: { count: 0, refunded: "0.000" },
      void: { count: 1, refunded: "5.500" },
    });
    expect(all.body.data.pagination).toMatchObject({ total: 2 });

    const own = await listStore(cashier, `?cashierId=${manager.id}`);
    expect(own.body.data.saleReturns.map((r: { id: string }) => r.id)).toEqual([returnId]);
    expect(own.body.data.summary.count).toBe(1);

    const across = await listAll(cashier);
    expect(across.status).toBe(200);
    expect(across.body.data.saleReturns.map((r: { id: string }) => r.id)).toEqual([returnId]);
    expect((await listAll(admin)).body.data.summary.count).toBe(2);
    expect((await listAll(admin, `?storeId=${storeId}&kind=void`)).body.data.saleReturns.map((r: { id: string }) => r.id)).toEqual([voidId]);
  });

  it("filters and searches", async () => {
    const ids = async (query: string) => {
      const res = await listStore(manager, query);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body.data.saleReturns.map((r: { id: string }) => r.id);
    };
    expect(await ids("?kind=return")).toEqual([returnId]);
    expect(await ids("?reason=customer_cancelled")).toEqual([voidId]);
    expect(await ids("?refundMethod=card")).toEqual([returnId]);
    expect(await ids(`?saleId=${saleA.id}`)).toEqual([returnId]);
    expect(await ids(`?shiftId=${managerShift}`)).toEqual([voidId]);
    expect(await ids(`?cashierId=${cashier.id}`)).toEqual([returnId]);
    expect(await ids(`?q=${saleA.number}`)).toEqual([returnId]);
    expect(await ids("?q=R000002")).toEqual([voidId]);
    const today = (await SaleReturn.findById(returnId))!.date;
    expect(await ids(`?from=${today}&to=${today}`)).toHaveLength(2);
    expect(await ids("?to=2000-01-01")).toEqual([]);
    expect(await ids("?limit=1&page=2")).toEqual([returnId]);
    // On amountRefunded (2.750 return, 5.500 void), inclusive.
    expect(await ids("?minAmount=2.750")).toEqual([voidId, returnId]);
    expect(await ids("?minAmount=2.751")).toEqual([voidId]);
    expect(await ids("?maxAmount=2.75")).toEqual([returnId]);
    expect(await ids("?minAmount=3&maxAmount=5.5")).toEqual([voidId]);
    expect(await ids("?minAmount=6")).toEqual([]);
    const across = await listAll(admin, "?maxAmount=3");
    expect(across.body.data.saleReturns.map((r: { id: string }) => r.id)).toEqual([returnId]);
    expect(across.body.data.summary).toMatchObject({ count: 1, refunded: "2.750" });
    const decimals = await listStore(manager, "?minAmount=1.2345");
    expect(decimals.status).toBe(400);
    expect(decimals.body.errors[0]).toMatchObject({ field: "minAmount", code: "TOO_MANY_DECIMALS" });
    const reversed = await listStore(manager, "?minAmount=5&maxAmount=1");
    expect(reversed.status).toBe(400);
    expect(reversed.body.errors[0].field).toBe("maxAmount");

    for (const [query, field] of [
      ["?kind=nope", "kind"],
      ["?reason=x", "reason"],
      ["?refundMethod=upi", "refundMethod"],
      ["?saleId=123", "saleId"],
      ["?from=1-1-2026", "from"],
      ["?maxAmount=abc", "maxAmount"],
    ]) {
      const res = await listStore(manager, query);
      expect(res.status).toBe(400);
      expect(res.body.errors[0].field).toBe(field);
    }
  });

  it("refuses users without sales permissions and stores they cannot access", async () => {
    const outsider = await person(orgId, "nobody@alnoor.test", "Nobody", {});
    expect((await listAll(outsider)).status).toBe(403);
    const otherStore = (await post(admin.token, "/api/v1/stores", storeBody("RIFA"))).store._id;
    expect((await listAll(cashier, `?storeId=${otherStore}`)).status).toBe(403);
  });

  it("the sale list filters voided sales and shows the void", async () => {
    const res = await request.get(`/api/v1/stores/${storeId}/sales?status=voided`).set(auth(manager.token));
    expect(res.status).toBe(200);
    expect(res.body.data.sales).toHaveLength(1);
    expect(res.body.data.sales[0]).toMatchObject({ status: "voided", voided: { returnId: voidId, reason: "customer_cancelled" } });
  });
});

describe("voidable on the sale (4d-3)", () => {
  const voidable = async (p: Person, id: string) => {
    const res = await request.get(`/api/v1/stores/${storeId}/sales/${id}`).set(auth(p.token));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.data.sale.voidable as boolean;
  };

  it("matches what POST .../void would accept, apart from the permission", async () => {
    const sale = await sellOk(cashier, { shiftId: cashierShift, lines: [coffeeLine(2)], payments: [cash("5.500")] });
    expect(sale.voidable).toBe(true); // the checkout response
    expect(await voidable(cashier, sale.id)).toBe(true); // a cashier without sale:void: an approval stands in
    expect(await voidable(manager, sale.id)).toBe(false); // not the manager's own sale

    // A break still counts as open.
    await post(cashier.token, `/api/v1/stores/${storeId}/shifts/${cashierShift}/breaks`, { type: "prayer" });
    expect(await voidable(cashier, sale.id)).toBe(true);
    await request.post(`/api/v1/stores/${storeId}/shifts/${cashierShift}/breaks/end`).set(auth(cashier.token));

    // After a return.
    await giveBackOk(manager, sale.id, { shiftId: managerShift, lines: [{ saleLineId: sale.lines[0].id, quantity: 1 }], reason: "defective" });
    expect(await voidable(cashier, sale.id)).toBe(false);

    // Voided.
    const other = await sellOk(cashier, { shiftId: cashierShift, lines: [coffeeLine(1)], payments: [cash("2.750")] });
    const third = await sellOk(cashier, { shiftId: cashierShift, lines: [coffeeLine(1)], payments: [cash("2.750")] });
    expect((await voidIt(cashier, third.id, { reason: "cashier_error", approvalToken: await tokenFor("sale:void") })).status).toBe(201);
    expect(await voidable(cashier, third.id)).toBe(false);

    // After the shift closes.
    expect(await voidable(cashier, other.id)).toBe(true);
    const closed = await request.post(`/api/v1/stores/${storeId}/shifts/${cashierShift}/close`).set(auth(cashier.token)).send({ countedCash: "52.750" });
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    expect(await voidable(cashier, other.id)).toBe(false);
  });
});

describe("store cashiers (4d-3)", () => {
  const cashiers = (p: Person, store = storeId) => request.get(`/api/v1/stores/${store}/cashiers`).set(auth(p.token));

  it("names everyone who has worked a shift at the store, for sale:read without user:read", async () => {
    const roles = await Role.find({ organizationId: orgId });
    const accountantRole = roles.find((r) => r.slug === "accountant")!;
    expect(accountantRole.permissions).toContain("sale:read");
    expect(accountantRole.permissions).not.toContain("user:read");
    const accountant = await person(orgId, "noor@alnoor.test", "Noor", { storeAccess: [{ storeId, roleId: accountantRole._id }] });

    // The name comes from the latest shift.
    await Shift.updateOne({ _id: cashierShift }, { $set: { cashierName: "Ahmed Khalid" } });

    const res = await cashiers(accountant);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.cashiers).toEqual([
      { id: cashier.id, name: "Ahmed Khalid" },
      { id: manager.id, name: "Maryam Ali" },
    ]);
    // The owner never worked a shift here.
    expect((await cashiers(admin)).body.data.cashiers.map((c: { id: string }) => c.id)).not.toContain(admin.id);

    // Another store's shifts are not listed.
    const otherStore = (await post(admin.token, "/api/v1/stores", storeBody("RIFA"))).store._id;
    const empty = await cashiers(admin, otherStore);
    expect(empty.status).toBe(200);
    expect(empty.body.data.cashiers).toEqual([]);
  });

  it("needs sale:read at the store", async () => {
    expect((await cashiers(cashier)).status).toBe(403);
    const outsider = await person(orgId, "nobody@alnoor.test", "Nobody", {});
    expect((await cashiers(outsider)).status).toBe(403);
  });

  it("lists them across stores: only where the caller has sale:read, each person once", async () => {
    const all = (p: Person, query = "") => request.get(`/api/v1/cashiers${query}`).set(auth(p.token));
    const ids = (res: { body: { data: { cashiers: { id: string }[] } } }) => res.body.data.cashiers.map((c) => c.id);
    const roles = await Role.find({ organizationId: orgId });
    const role = (slug: string) => roles.find((r) => r.slug === slug)!._id;

    // Two more stores: Maryam (also at the first) and Zaid at RIFA, Huda at SITR.
    const rifa = (await post(admin.token, "/api/v1/stores", storeBody("RIFA"))).store._id;
    const sitr = (await post(admin.token, "/api/v1/stores", storeBody("SITR"))).store._id;
    const zaid = new mongoose.Types.ObjectId();
    const huda = new mongoose.Types.ObjectId();
    const template = (await Shift.findById(managerShift).lean())!;
    const addShift = async (store: string, cashierId: unknown, cashierName: string) => {
      const oid = new mongoose.Types.ObjectId(store);
      await Shift.collection.insertOne({
        ...template,
        _id: new mongoose.Types.ObjectId(),
        storeId: oid,
        registerId: new mongoose.Types.ObjectId(),
        cashierId: new mongoose.Types.ObjectId(String(cashierId)),
        cashierName,
        isOpen: false,
        status: "closed",
        openedAt: new Date(Date.now() + 60_000),
      } as never);
    };
    await addShift(rifa, manager.id, "Maryam Hasan");
    await addShift(rifa, zaid, "Zaid Omar");
    await addShift(sitr, huda, "Huda Saleh");

    // The owner sees every store; Maryam once, under the name of the latest shift.
    const everyone = await all(admin);
    expect(everyone.status, JSON.stringify(everyone.body)).toBe(200);
    expect([...ids(everyone)].sort()).toEqual([cashier.id, manager.id, String(zaid), String(huda)].sort());
    expect(everyone.body.data.cashiers.find((c: { id: string }) => c.id === manager.id).name).toBe("Maryam Hasan");

    // sale:read at RIFA, only sale:create at SITR: RIFA's people alone.
    const mixed = await person(orgId, "mixed@alnoor.test", "Mixed", {
      storeAccess: [
        { storeId: rifa, roleId: role("accountant") },
        { storeId: sitr, roleId: role("cashier") },
      ],
    });
    expect(ids(await all(mixed))).toEqual([manager.id, String(zaid)]);
    expect(ids(await all(mixed, `?storeId=${rifa}`))).toEqual([manager.id, String(zaid)]);
    expect((await all(mixed, `?storeId=${sitr}`)).status).toBe(403);
    expect((await all(mixed, `?storeId=${storeId}`)).status).toBe(403);

    // One store for the owner; a malformed id is refused.
    expect(ids(await all(admin, `?storeId=${sitr}`))).toEqual([String(huda)]);
    expect((await all(admin, "?storeId=nope")).status).toBe(400);

    // No sale:read anywhere.
    expect((await all(cashier)).status).toBe(403);

    // Another organization's owner sees none of them.
    const other = await Organization.create({
      name: "Other",
      slug: "other",
      contactEmail: "owner@other.test",
      contactPhone: "+973 1234 5679",
      approvalStatus: "approved",
      isActive: true,
      settings: { currency: "BHD", timezone: "Asia/Bahrain" },
    });
    await seedDefaultRolesForOrganization(other._id);
    const otherAdminRole = (await Role.findOne({ organizationId: other._id, slug: "org_admin" }))!;
    const stranger = await person(other._id, "owner@other.test", "Owner", { orgRoleId: otherAdminRole._id });
    const none = await all(stranger);
    expect(none.status, JSON.stringify(none.body)).toBe(200);
    expect(none.body.data.cashiers).toEqual([]);
  });
});
