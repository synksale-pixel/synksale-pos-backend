/**
 * Purpose: Phase 4d-1 over HTTP: till approvals (credentials, approver permission, single use,
 * expiry, store, action cover), returns (figures on the running quantity, the last return settling
 * amountDue, restock at cost, tenders and overrides, the drawer cap, the shift's and the sale's
 * figures, the customer's spend, loyalty, Idempotency-Key replay), reading a credit note back, the
 * sale's returnable / returnedQuantity, and manager approval for discounts and prices at checkout.
 */

import mongoose from "mongoose";
import { beforeEach, describe, expect, it } from "vitest";
import { request } from "../helpers/testApp";
import { Organization } from "../../src/models/organization.model";
import { User } from "../../src/models/user.model";
import { Role } from "../../src/models/role.model";
import { Store } from "../../src/models/store.model";
import { Register } from "../../src/models/register.model";
import { Product } from "../../src/models/product.model";
import { StockLevel } from "../../src/models/stockLevel.model";
import { StockMovement } from "../../src/models/stockMovement.model";
import { Customer } from "../../src/models/customer.model";
import { Approval } from "../../src/models/approval.model";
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
let cashier2: Person;
let manager: Person;
let coffee: string; // 2.750, VAT 10% included, 24 in stock at 1.600
let coffeeProduct: string;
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
  coffeeProduct = product.id ?? product._id;

  const at = (slug: string) => ({ storeId, roleId: role(slug)._id });
  cashier = await person(orgId, "ahmed@alnoor.test", "Ahmed", { storeAccess: [at("cashier")] });
  cashier2 = await person(orgId, "sara@alnoor.test", "Sara", { storeAccess: [at("cashier")] });
  manager = await person(orgId, "maryam@alnoor.test", "Maryam", { storeAccess: [at("store_manager")] });
  cashierShift = await openShift(cashier, register1);
  managerShift = await openShift(manager, register2);
});

describe("approvals", () => {
  it("gives a one-time token for a manager who holds the action", async () => {
    const res = await approve(cashier, manager, "sale:refund");
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ action: "sale:refund", approvedBy: { id: manager.id, name: "Maryam Ali" }, storeId });
    expect(res.body.data.approvalToken).toMatch(/^apv_/);
    const expiresIn = new Date(res.body.data.expiresAt).getTime() - Date.now();
    expect(expiresIn).toBeGreaterThan(100_000);
    expect(expiresIn).toBeLessThanOrEqual(120_000);
    // Only the hash is stored.
    const stored = await Approval.findOne({ approverId: manager.id }).lean();
    expect(stored!.tokenHash).not.toBe(res.body.data.approvalToken);
  });

  it("refuses wrong credentials (400, not 401) and an approver without the permission", async () => {
    const wrong = await approve(cashier, manager, "sale:refund", "nope");
    expect(wrong.status).toBe(400);
    expect(wrong.body.code).toBe("APPROVAL_INVALID_CREDENTIALS");
    const unknown = await approve(cashier, { ...manager, email: "nobody@alnoor.test" }, "sale:refund");
    expect(unknown.body.code).toBe("APPROVAL_INVALID_CREDENTIALS");
    await User.updateOne({ _id: manager.id }, { $set: { isActive: false } });
    expect((await approve(cashier2, manager, "sale:refund")).body.code).toBe("APPROVAL_INVALID_CREDENTIALS");
    await User.updateOne({ _id: manager.id }, { $set: { isActive: true } });

    const notAllowed = await approve(cashier, cashier2, "sale:refund");
    expect(notAllowed.status).toBe(403);
    expect(notAllowed.body).toMatchObject({ code: "APPROVER_NOT_ALLOWED", errors: [{ meta: { action: "sale:refund" } }] });
  });
});

describe("returns", () => {
  const sellTwoCoffees = () => sellOk(cashier, { shiftId: cashierShift, lines: [coffeeLine(2)], payments: [cash("5.500", "10.000")] });

  it("needs a manager's approval for a cashier, then writes the credit note and every figure", async () => {
    const sale = await sellTwoCoffees();
    const lineId = sale.lines[0].id;
    const body = { shiftId: cashierShift, lines: [{ saleLineId: lineId, quantity: 1 }], reason: "defective" };

    const denied = await giveBack(cashier, sale.id, body);
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe("REFUND_NOT_ALLOWED");

    const token = await tokenFor("sale:refund");
    const res = await giveBack(cashier, sale.id, { ...body, approvalToken: token });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const { saleReturn, sale: after } = res.body.data;
    expect(saleReturn.number).toMatch(/^SEEF-\d{2}-R000001$/);
    expect(saleReturn).toMatchObject({
      kind: "return",
      sale: { id: sale.id, number: sale.number, invoiceType: "simplified" },
      shiftId: cashierShift,
      cashier: { id: cashier.id },
      approvedBy: { id: manager.id, name: "Maryam Ali" },
      reason: "defective",
      totals: {
        taxableAmount: "2.500",
        taxTotal: "0.250",
        total: "2.750",
        roundingAdjustment: "0.000",
        amountRefunded: "2.750",
        taxBreakdown: [{ name: "VAT 10%", rate: 10, taxableAmount: "2.500", amount: "0.250" }],
      },
      refunds: [{ method: "cash", amount: "2.750", reference: null }],
      loyalty: null,
      zatcaQr: null,
      seller: { taxRegistrationNumber: "220000123400002" },
    });
    expect(saleReturn.lines).toEqual([
      expect.objectContaining({ saleLineId: lineId, quantity: 1, unitPrice: "2.750", total: "2.750", taxAmount: "0.250", restocked: true }),
    ]);
    expect(after).toMatchObject({ status: "partially_returned", refunded: "2.750", returns: [{ id: saleReturn.id, number: saleReturn.number, kind: "return", amount: "2.750" }] });

    // The token is used up.
    const again = await giveBack(cashier, sale.id, { ...body, approvalToken: token });
    expect(again.status).toBe(400);
    expect(again.body).toMatchObject({ code: "APPROVAL_INVALID", errors: [{ field: "approvalToken", meta: { reason: "used" } }] });

    // Stock back at the cost it left at.
    expect((await StockLevel.findOne({ storeId, variantId: coffee }))!.quantityMilli).toBe(23_000);
    const movement = await StockMovement.findOne({ storeId, variantId: coffee, type: "sale_return" });
    expect(movement).toMatchObject({ quantityMilli: 1000, unitCostMinor: 1600, source: { type: "sale_return", number: saleReturn.number } });

    // The processing shift.
    const shift = await getShift(cashierShift);
    expect(shift).toMatchObject({ transactionCount: 2, totalSales: "5.500", totalRefunds: "2.750", netSales: "2.750", cash: { expected: "52.750" } });
    expect(shift.salesByMethod).toMatchObject({ cash: "2.750" });

    // The sale's lines.
    const read = await getSale(sale.id);
    expect(read.lines[0]).toMatchObject({ returnedQuantity: 1, returnable: true });

    // Reprint.
    const reprint = await request.get(`/api/v1/stores/${storeId}/returns/${saleReturn.id}`).set(auth(cashier.token));
    expect(reprint.status).toBe(200);
    expect(reprint.body.data.saleReturn).toEqual(saleReturn);
    expect((await request.get(`/api/v1/stores/${storeId}/returns/${saleReturn.id}`).set(auth(cashier2.token))).status).toBe(403);
    expect((await request.get(`/api/v1/stores/${storeId}/returns/${saleReturn.id}`).set(auth(manager.token))).status).toBe(200);
    const missing = await request.get(`/api/v1/stores/${storeId}/returns/${new mongoose.Types.ObjectId()}`).set(auth(manager.token));
    expect(missing.body.code).toBe("SALE_RETURN_NOT_FOUND");

    // The list summary counts the refund.
    const list = await request.get(`/api/v1/stores/${storeId}/sales`).set(auth(manager.token));
    expect(list.body.data.summary).toMatchObject({ revenue: "5.500", refunds: "2.750" });
  });

  it("refunds a line in parts to exactly its total; the last return settles amountDue with cash rounding", async () => {
    await Organization.updateOne({ _id: orgId }, { $set: { "settings.sales.cashRounding": "0.050" } });
    const sale = await sellOk(manager, { shiftId: managerShift, lines: [coffeeLine(3)], discount: "0.010", payments: [cash("8.250")] });
    expect(sale.totals).toMatchObject({ total: "8.240", taxTotal: "0.749", roundingAdjustment: "0.010", amountDue: "8.250" });
    const lineId = sale.lines[0].id;
    const one = { shiftId: managerShift, lines: [{ saleLineId: lineId, quantity: 1 }], reason: "changed_mind" };

    const first = (await giveBackOk(manager, sale.id, one)).saleReturn;
    expect(first.totals).toMatchObject({ total: "2.747", taxTotal: "0.250", roundingAdjustment: "0.003", amountRefunded: "2.750" });
    expect(first.approvedBy).toBeNull();
    const second = (await giveBackOk(manager, sale.id, one)).saleReturn;
    expect(second.totals).toMatchObject({ total: "2.746", taxTotal: "0.249", amountRefunded: "2.750" });
    const last = await giveBackOk(manager, sale.id, one);
    expect(last.saleReturn.totals).toMatchObject({ total: "2.747", taxTotal: "0.250", roundingAdjustment: "0.003", amountRefunded: "2.750" });
    expect(last.saleReturn.number).toMatch(/R000003$/);
    expect(last.sale).toMatchObject({ status: "returned", refunded: "8.250" });

    const done = await giveBack(manager, sale.id, one);
    expect(done.status).toBe(409);
    expect(done.body.code).toBe("SALE_FULLY_RETURNED");
    const shift = await getShift(managerShift);
    expect(shift).toMatchObject({ totalRefunds: "8.240", netSales: "0.000", cash: { expected: "50.000" } });
  });

  it("refuses lines that are not on the sale, too many, or fractional for counted units", async () => {
    const sale = await sellTwoCoffees();
    const lineId = sale.lines[0].id;
    const base = { shiftId: managerShift, reason: "defective" };
    const tooMany = await giveBack(manager, sale.id, { ...base, lines: [{ saleLineId: lineId, quantity: 3 }] });
    expect(tooMany.status).toBe(400);
    expect(tooMany.body).toMatchObject({
      code: "RETURN_QUANTITY_EXCEEDED",
      errors: [{ field: "lines[0].quantity", meta: { saleLineId: lineId, remaining: 2 } }],
    });
    const missing = await giveBack(manager, sale.id, { ...base, lines: [{ saleLineId: new mongoose.Types.ObjectId().toString(), quantity: 1 }] });
    expect(missing.status).toBe(404);
    expect(missing.body).toMatchObject({ code: "SALE_LINE_NOT_FOUND", errors: [{ field: "lines[0].saleLineId" }] });
    const half = await giveBack(manager, sale.id, { ...base, lines: [{ saleLineId: lineId, quantity: 0.5 }] });
    expect(half.status).toBe(400);
    expect((await giveBack(manager, new mongoose.Types.ObjectId().toString(), { ...base, lines: [{ saleLineId: lineId, quantity: 1 }] })).body.code).toBe(
      "SALE_NOT_FOUND"
    );
  });

  it("works only on the caller's own open shift", async () => {
    const sale = await sellTwoCoffees();
    const lines = [{ saleLineId: sale.lines[0].id, quantity: 1 }];
    const notYours = await giveBack(manager, sale.id, { shiftId: cashierShift, lines, reason: "defective" });
    expect(notYours.status).toBe(403);
    expect(notYours.body.code).toBe("SHIFT_NOT_YOURS");
    await post(manager.token, `/api/v1/stores/${storeId}/shifts/${managerShift}/breaks`, { type: "lunch" });
    const onBreak = await giveBack(manager, sale.id, { shiftId: managerShift, lines, reason: "defective" });
    expect(onBreak.status).toBe(409);
    expect(onBreak.body.code).toBe("SHIFT_ON_BREAK");
  });

  it("keeps refunds on the sale's tenders; another tender needs sale:refund_override", async () => {
    const sale = await sellOk(cashier, {
      shiftId: cashierShift,
      lines: [coffeeLine(2)],
      payments: [{ method: "card", amount: "3.000", reference: "AUTH 1" }, cash("2.500")],
    });
    const lines = [{ saleLineId: sale.lines[0].id, quantity: 1 }];

    // Server split: card first.
    const auto = await giveBackOk(manager, sale.id, { shiftId: managerShift, lines, reason: "defective" });
    expect(auto.saleReturn.refunds).toEqual([{ method: "card", amount: "2.750", reference: null }]);
    // Only 0.250 is left on the card: more needs an override; the manager holds it.
    const over = await giveBackOk(manager, sale.id, {
      shiftId: managerShift,
      lines,
      refunds: [{ method: "card", amount: "2.750" }],
      reason: "defective",
    });
    expect(over.saleReturn.refunds).toEqual([{ method: "card", amount: "2.750", reference: null }]);
    expect(over.sale.status).toBe("returned");

    // A cashier refunding a card sale in cash.
    const cardSale = await sellOk(cashier, { shiftId: cashierShift, lines: [coffeeLine(1)], payments: [{ method: "card", amount: "2.750" }] });
    const body = {
      shiftId: cashierShift,
      lines: [{ saleLineId: cardSale.lines[0].id, quantity: 1 }],
      refunds: [{ method: "cash", amount: "2.750" }],
      reason: "changed_mind",
    };
    const denied = await giveBack(cashier, cardSale.id, body);
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ code: "REFUND_OVERRIDE_NOT_ALLOWED", errors: [{ meta: { rule: "other_tender" } }] });
    const wrongAction = await giveBack(cashier, cardSale.id, { ...body, approvalToken: await tokenFor("sale:refund") });
    expect(wrongAction.status).toBe(400);
    expect(wrongAction.body.errors[0].meta.reason).toBe("wrong_action");
    // One override approval covers the refund too.
    const ok = await giveBack(cashier, cardSale.id, { ...body, approvalToken: await tokenFor("sale:refund_override") });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.data.saleReturn).toMatchObject({ approvedBy: { id: manager.id }, refunds: [{ method: "cash", amount: "2.750" }] });
  });

  it("needs an override for an item marked not returnable", async () => {
    const sale = await sellTwoCoffees();
    await Product.updateOne({ _id: coffeeProduct }, { $set: { "inventory.returnable": false } });
    expect((await getSale(sale.id)).lines[0].returnable).toBe(false);
    const body = { shiftId: cashierShift, lines: [{ saleLineId: sale.lines[0].id, quantity: 1 }], reason: "defective" };
    const denied = await giveBack(cashier, sale.id, { ...body, approvalToken: await tokenFor("sale:refund") });
    expect(denied.status).toBe(400);
    expect(denied.body.errors[0].meta.reason).toBe("wrong_action");
    const noToken = await giveBack(cashier, sale.id, body);
    expect(noToken.body).toMatchObject({ code: "REFUND_OVERRIDE_NOT_ALLOWED", errors: [{ meta: { rule: "not_returnable" } }] });
    expect((await giveBack(cashier, sale.id, { ...body, approvalToken: await tokenFor("sale:refund_override") })).status).toBe(201);
  });

  it("checks the refunds add up, and caps cash at the drawer", async () => {
    const sale = await sellTwoCoffees();
    const lines = [{ saleLineId: sale.lines[0].id, quantity: 2 }];
    const mismatch = await giveBack(manager, sale.id, { shiftId: managerShift, lines, refunds: [{ method: "cash", amount: "5.000" }], reason: "defective" });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body).toMatchObject({ code: "REFUND_TOTAL_MISMATCH", errors: [{ meta: { amountRefunded: "5.500" } }] });

    const emptyDrawer = await openShift(admin, (await post(admin.token, `/api/v1/stores/${storeId}/registers`, { name: "Counter 3" })).register._id, "1");
    const short = await giveBack(admin, sale.id, { shiftId: emptyDrawer, lines, reason: "defective" });
    expect(short.status).toBe(409);
    expect(short.body).toMatchObject({ code: "INSUFFICIENT_DRAWER_CASH", errors: [{ meta: { expectedCash: "1.000" } }] });
  });

  it("replays a retry with the same Idempotency-Key", async () => {
    const sale = await sellTwoCoffees();
    const key = newKey();
    const body = { shiftId: managerShift, lines: [{ saleLineId: sale.lines[0].id, quantity: 1 }], reason: "defective" };
    const first = await giveBack(manager, sale.id, body, key);
    const second = await giveBack(manager, sale.id, body, key);
    expect(second.status).toBe(201);
    expect(second.headers["idempotent-replayed"]).toBe("true");
    expect(second.body).toEqual(first.body);
    expect(await SaleReturn.countDocuments({ saleId: sale.id })).toBe(1);
    expect((await StockLevel.findOne({ storeId, variantId: coffee }))!.quantityMilli).toBe(23_000);
  });

  it("does not restock when asked not to", async () => {
    const sale = await sellTwoCoffees();
    const res = await giveBackOk(manager, sale.id, {
      shiftId: managerShift,
      lines: [{ saleLineId: sale.lines[0].id, quantity: 1, restock: false }],
      reason: "damaged",
    });
    expect(res.saleReturn.lines[0].restocked).toBe(false);
    expect((await StockLevel.findOne({ storeId, variantId: coffee }))!.quantityMilli).toBe(22_000);
  });
});

describe("returns with a customer", () => {
  let customerId: string;

  beforeEach(async () => {
    await Organization.updateOne(
      { _id: orgId },
      {
        $set: {
          "settings.loyalty": { enabled: true, earnPoints: 1, earnPerMinor: 100, pointValueMinor: 10, minRedeemPoints: 100, maxRedeemPercent: 50, expiryMonths: 12 },
        },
      }
    );
    const customer = (await post(admin.token, "/api/v1/customers", customerExample)).customer;
    customerId = customer.id ?? customer._id;
    await LoyaltyLedgerEntry.create({ organizationId: orgId, customerId, type: "adjust", points: 500, at: new Date(Date.now() - 60_000), reason: "Opening" });
  });

  it("takes back earned points and gives back used points in proportion, and lowers the spend", async () => {
    const sale = await sellOk(manager, {
      shiftId: managerShift,
      customerId,
      lines: [coffeeLine(4)],
      loyalty: { redeemPoints: 100 },
      payments: [cash("10.000")],
    });
    expect(sale.loyalty).toMatchObject({ redeemed: 100, earned: 100 });
    expect((await Customer.findById(customerId))!.totalSpentMinor).toBe(10_000);

    const lineId = sale.lines[0].id;
    const first = await giveBackOk(manager, sale.id, { shiftId: managerShift, lines: [{ saleLineId: lineId, quantity: 1 }], reason: "defective" });
    expect(first.saleReturn.totals.total).toBe("2.500");
    expect(first.saleReturn.loyalty).toEqual({ reversed: 25, restored: 25, balance: 500 });
    expect((await Customer.findById(customerId))!.totalSpentMinor).toBe(7_500);
    const rows = await LoyaltyLedgerEntry.find({ returnId: first.saleReturn.id }).sort({ points: 1 }).lean();
    expect(rows.map((r) => [r.type, r.points, r.sourceKey])).toEqual([
      ["reverse_earn", -25, `return:${first.saleReturn.id}:reverse_earn`],
      ["restore_redeem", 25, `return:${first.saleReturn.id}:restore_redeem`],
    ]);
    expect(rows[1].expiresAt).not.toBeNull();

    const rest = await giveBackOk(manager, sale.id, { shiftId: managerShift, lines: [{ saleLineId: lineId, quantity: 3 }], reason: "defective" });
    expect(rest.saleReturn.loyalty).toEqual({ reversed: 75, restored: 75, balance: 500 });
    expect((await Customer.findById(customerId))!.totalSpentMinor).toBe(0);
  });
});

describe("approvals at checkout", () => {
  it("lets a manager approve a cashier's discount, once", async () => {
    const body = { shiftId: cashierShift, lines: [coffeeLine()], discount: "0.250", payments: [cash("2.500")] };
    const denied = await sell(cashier, body);
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe("DISCOUNT_NOT_ALLOWED");

    const token = await tokenFor("sale:discount");
    const sale = await sellOk(cashier, { ...body, approvalToken: token });
    expect(sale.approvedBy).toEqual({ id: manager.id, name: "Maryam Ali" });
    expect(sale.totals.discountTotal).toBe("0.250");

    const reused = await sell(cashier, { ...body, approvalToken: token });
    expect(reused.status).toBe(400);
    expect(reused.body.errors[0].meta.reason).toBe("used");
  });

  it("needs a price-override approval for a price change or a discount above the limit", async () => {
    await Organization.updateOne({ _id: orgId }, { $set: { "settings.sales.maxDiscountPercent": 10 } });
    const big = { shiftId: cashierShift, lines: [coffeeLine()], discount: "1.000", payments: [cash("1.750")] };
    const wrong = await sell(cashier, { ...big, approvalToken: await tokenFor("sale:discount") });
    expect(wrong.status).toBe(400);
    expect(wrong.body.errors[0].meta.reason).toBe("wrong_action");
    const sale = await sellOk(cashier, { ...big, approvalToken: await tokenFor("sale:price_override") });
    expect(sale.approvedBy).toMatchObject({ id: manager.id });

    const price = { shiftId: cashierShift, lines: [coffeeLine(1, { unitPrice: "2.000", priceOverride: true })], payments: [cash("2.000")] };
    expect((await sell(cashier, price)).body.code).toBe("PRICE_OVERRIDE_NOT_ALLOWED");
    const changed = await sellOk(cashier, { ...price, approvalToken: await tokenFor("sale:price_override") });
    expect(changed.lines[0]).toMatchObject({ unitPrice: "2.000", priceOverridden: true });
  });

  it("refuses unknown, expired and other-store tokens, and ignores one that is not needed", async () => {
    const body = { shiftId: cashierShift, lines: [coffeeLine()], discount: "0.250", payments: [cash("2.500")] };
    const unknown = await sell(cashier, { ...body, approvalToken: "apv_nope" });
    expect(unknown.body).toMatchObject({ code: "APPROVAL_INVALID", errors: [{ meta: { reason: "not_found" } }] });

    const expired = await tokenFor("sale:discount");
    await Approval.updateMany({ usedAt: null }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await sell(cashier, { ...body, approvalToken: expired })).body.errors[0].meta.reason).toBe("expired");

    const otherStore = (await post(admin.token, "/api/v1/stores", storeBody("CITY"))).store._id;
    const elsewhere = await approve(admin, admin, "sale:discount", PASSWORD, otherStore);
    expect(elsewhere.status, JSON.stringify(elsewhere.body)).toBe(201);
    const wrongStore = await sell(cashier, { ...body, approvalToken: elsewhere.body.data.approvalToken });
    expect(wrongStore.body.errors[0].meta.reason).toBe("wrong_store");

    // Not needed: no discount. The token stays usable.
    const spare = await tokenFor("sale:discount");
    const plain = await sellOk(cashier, { shiftId: cashierShift, lines: [coffeeLine()], payments: [cash("2.750")], approvalToken: spare });
    expect(plain.approvedBy).toBeNull();
    expect((await sellOk(cashier, { ...body, approvalToken: spare })).approvedBy).toMatchObject({ id: manager.id });
  });
});
