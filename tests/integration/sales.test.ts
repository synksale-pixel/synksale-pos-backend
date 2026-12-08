/**
 * Purpose: Phase 4c-1 checkout over HTTP: the receipt (figures, VAT, number, stock, shift
 * totals), Idempotency-Key replay, the server's price wins (PRICE_CHANGED, gated override),
 * discounts (permission, limit, pro-rata split), negative stock that never blocks, payments
 * (mismatch, split tender, cash rounding, enabled methods), the shift rules, invoice types,
 * loyalty (redeem, earn, limits) and reading one sale back.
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
import { StockLevel } from "../../src/models/stockLevel.model";
import { StockMovement } from "../../src/models/stockMovement.model";
import { Customer } from "../../src/models/customer.model";
import { LoyaltyLedgerEntry } from "../../src/models/loyaltyLedgerEntry.model";
import { seedDefaultRolesForOrganization } from "../../src/services/roleSeed.service";
import { seedDefaultTaxRates } from "../../src/services/taxRate.service";
import { generateAccessToken } from "../../src/services/auth.service";
import { businessCustomerExample, customerExample } from "../../src/docs/customer.openapi";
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

async function person(orgId: unknown, email: string, firstName: string, opts: { orgRoleId?: unknown; storeAccess?: { storeId: unknown; roleId: unknown }[] }): Promise<Person> {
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
let coffee: string; // 2.750, VAT 10%, 24 in stock
let wrap: string; // service 0.500, VAT 10%
let cashierShift: string;

const salesPath = (store = storeId) => `/api/v1/stores/${store}/sales`;
let keySeq = 0;
const newKey = () => `sale-key-${Date.now()}-${++keySeq}`;

const sell = (p: Person, body: Record<string, unknown>, key: string | null = newKey(), store = storeId) => {
  const req = request.post(salesPath(store)).set(auth(p.token));
  if (key !== null) req.set("Idempotency-Key", key);
  return req.send(body);
};
const sellOk = async (p: Person, body: Record<string, unknown>) => {
  const res = await sell(p, body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data.sale;
};

const openShift = async (p: Person, registerId: string) =>
  (await post(p.token, `/api/v1/stores/${storeId}/shifts`, { registerId, openingCash: "50" })).shift.id as string;

const coffeeLine = (quantity = 1, extra: Record<string, unknown> = {}) => ({ variantId: coffee, quantity, unitPrice: "2.750", ...extra });
const cash = (amount: string, tendered?: string) => ({ method: "cash", amount, ...(tendered ? { tendered } : {}) });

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

  coffee = (
    await post(admin.token, "/api/v1/products", {
      ...singleExample,
      categoryId: undefined,
      taxRateId: undefined,
      imageUrl: undefined,
      inventory: { trackInventory: true, returnable: false, openingStock: [{ storeId, quantity: 24, unitCost: "1.600" }] },
    })
  ).product.variants[0].id;
  wrap = (await post(admin.token, "/api/v1/products", serviceExample)).product.variants[0].id;

  const at = (slug: string) => ({ storeId, roleId: role(slug)._id });
  cashier = await person(orgId, "ahmed@alnoor.test", "Ahmed", { storeAccess: [at("cashier")] });
  cashier2 = await person(orgId, "sara@alnoor.test", "Sara", { storeAccess: [at("cashier")] });
  manager = await person(orgId, "maryam@alnoor.test", "Maryam", { storeAccess: [at("store_manager")] });
  cashierShift = await openShift(cashier, register1);
});

describe("checkout", () => {
  it("rings up a cash sale: figures, VAT, number, stock and the shift's totals", async () => {
    const sale = await sellOk(cashier, {
      shiftId: cashierShift,
      lines: [coffeeLine(2), { variantId: wrap, quantity: 1, unitPrice: "0.500", note: "Blue paper" }],
      payments: [cash("6.000", "10.000")],
      soldAt: "2026-12-07T10:30:00.000Z",
    });
    expect(sale.number).toMatch(/^SEEF-\d{2}-000001$/);
    expect(sale).toMatchObject({
      invoiceType: "simplified",
      status: "completed",
      shiftId: cashierShift,
      register: { id: register1 },
      cashier: { id: cashier.id, name: "Ahmed Ali" },
      customer: null,
      currency: { code: "BHD", decimals: 3 },
      pricesIncludeTax: true,
      totals: {
        subtotal: "6.000",
        discountTotal: "0.000",
        loyaltyValue: "0.000",
        taxableAmount: "5.455",
        taxTotal: "0.545",
        total: "6.000",
        roundingAdjustment: "0.000",
        amountDue: "6.000",
        taxBreakdown: [{ name: "VAT 10%", rate: 10, taxableAmount: "5.455", amount: "0.545" }],
      },
      payments: [{ method: "cash", amount: "6.000", tendered: "10.000", change: "4.000", reference: null }],
      changeDue: "4.000",
      loyalty: null,
      negativeStock: [],
      zatcaQr: null,
      seller: { legalName: "Al Noor", taxRegistrationNumber: "220000123400002" },
      soldAt: "2026-12-07T10:30:00.000Z",
    });
    expect(sale.lines[0]).toMatchObject({
      lineNo: 1,
      name: "Arabic Coffee 250g",
      quantity: 2,
      listPrice: "2.750",
      unitPrice: "2.750",
      priceOverridden: false,
      grossAmount: "5.500",
      taxRate: { name: "VAT 10%", rate: 10 },
      taxAmount: "0.500",
      taxComponents: [{ name: "VAT", rate: 10, amount: "0.500" }],
      total: "5.500",
      stockAfter: 22,
    });
    expect(sale.lines[1]).toMatchObject({ stockAfter: null, taxAmount: "0.045", note: "Blue paper" });

    const level = await StockLevel.findOne({ storeId, variantId: coffee });
    expect(level!.quantityMilli).toBe(22_000);
    const movement = await StockMovement.findOne({ storeId, variantId: coffee, type: "sale" });
    expect(movement).toMatchObject({ quantityMilli: -2000, source: { type: "sale", number: sale.number } });

    const shift = (await request.get(`/api/v1/stores/${storeId}/shifts/${cashierShift}`).set(auth(manager.token))).body.data.shift;
    expect(shift).toMatchObject({ transactionCount: 1, totalSales: "6.000", cash: { expected: "56.000" } });
    expect(shift.salesByMethod).toMatchObject({ cash: "6.000", card: "0.000" });

    const next = await sellOk(cashier, { shiftId: cashierShift, lines: [coffeeLine()], payments: [cash("2.750")] });
    expect(next.number).toMatch(/-000002$/);
    expect(next.payments[0]).toMatchObject({ tendered: "2.750", change: "0.000" });
  });

  it("replays a retry with the same Idempotency-Key instead of selling twice", async () => {
    const body = { shiftId: cashierShift, lines: [coffeeLine()], payments: [cash("2.750")] };
    const key = newKey();
    const first = await sell(cashier, body, key);
    const again = await sell(cashier, body, key);
    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(again.headers["idempotent-replayed"]).toBe("true");
    expect(again.body.data.sale.number).toBe(first.body.data.sale.number);
    expect(await Sale.countDocuments({ organizationId: orgId })).toBe(1);
    expect((await sell(cashier, { ...body, notes: "changed" }, key)).body.code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect((await sell(cashier, body, null)).status).toBe(400);
  });
});

describe("concurrency", () => {
  it("gives parallel sales on one shift distinct numbers and adds every one to the shift", async () => {
    const results = await Promise.all(
      [1, 2, 3].map(() => sell(cashier, { shiftId: cashierShift, lines: [coffeeLine()], payments: [cash("2.750")] }))
    );
    expect(results.map((r) => r.status)).toEqual([201, 201, 201]);
    const numbers = results.map((r) => r.body.data.sale.number.slice(-6)).sort();
    expect(numbers).toEqual(["000001", "000002", "000003"]);
    const shift = (await request.get(`/api/v1/stores/${storeId}/shifts/${cashierShift}`).set(auth(manager.token))).body.data.shift;
    expect(shift).toMatchObject({ transactionCount: 3, totalSales: "8.250" });
    expect((await StockLevel.findOne({ storeId, variantId: coffee }))!.quantityMilli).toBe(21_000);
  });
});

describe("prices", () => {
  it("refuses a price the server does not have, listing every changed line, and writes nothing", async () => {
    const res = await sell(cashier, {
      shiftId: cashierShift,
      lines: [coffeeLine(1, { unitPrice: "2.500" }), { variantId: wrap, quantity: 1, unitPrice: "0.400" }],
      payments: [cash("2.900")],
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("PRICE_CHANGED");
    expect(res.body.message).toBe("The price of Arabic Coffee 250g has changed to 2.750.");
    expect(res.body.errors).toEqual([
      expect.objectContaining({ field: "lines[0].unitPrice", meta: { variantId: coffee, currentPrice: "2.750" } }),
      expect.objectContaining({ field: "lines[1].unitPrice", meta: { variantId: wrap, currentPrice: "0.500" } }),
    ]);
    expect(await Sale.countDocuments({ organizationId: orgId })).toBe(0);
    // The failed sale took no number.
    const ok = await sellOk(cashier, { shiftId: cashierShift, lines: [coffeeLine()], payments: [cash("2.750")] });
    expect(ok.number).toMatch(/-000001$/);
  });

  it("lets only sale:price_override change a price, keeping both prices on the line", async () => {
    const line = coffeeLine(1, { unitPrice: "2.000", priceOverride: true });
    const refused = await sell(cashier, { shiftId: cashierShift, lines: [line], payments: [cash("2.000")] });
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe("PRICE_OVERRIDE_NOT_ALLOWED");

    const managerShift = await openShift(manager, register2);
    const sale = await sellOk(manager, { shiftId: managerShift, lines: [line], payments: [cash("2.000")] });
    expect(sale.lines[0]).toMatchObject({ listPrice: "2.750", unitPrice: "2.000", priceOverridden: true, total: "2.000" });
  });
});

describe("discounts", () => {
  it("needs sale:discount", async () => {
    const res = await sell(cashier, { shiftId: cashierShift, lines: [coffeeLine(2)], discount: "0.500", payments: [cash("5.000")] });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("DISCOUNT_NOT_ALLOWED");
  });

  it("caps discounts at maxDiscountPercent and splits the cart discount pro rata before VAT", async () => {
    await Role.updateOne({ organizationId: orgId, slug: "cashier" }, { $addToSet: { permissions: "sale:discount" } });
    await Organization.updateOne({ _id: orgId }, { $set: { "settings.sales.maxDiscountPercent": 10 } });

    const over = await sell(cashier, {
      shiftId: cashierShift,
      lines: [coffeeLine(2, { discount: "0.600" })],
      payments: [cash("4.900")],
    });
    expect(over.status).toBe(409);
    expect(over.body.errors[0]).toMatchObject({ field: "lines[0].discount", code: "DISCOUNT_ABOVE_LIMIT", meta: { maxDiscountPercent: 10 } });

    const sale = await sellOk(cashier, {
      shiftId: cashierShift,
      lines: [coffeeLine(2, { discount: "0.500" }), { variantId: wrap, quantity: 1, unitPrice: "0.500" }],
      discount: "0.300",
      payments: [cash("5.200")],
    });
    // After line discounts: 5.000 and 0.500; the 0.300 splits 0.273 / 0.027.
    expect(sale.lines.map((l: { cartDiscountShare: string }) => l.cartDiscountShare)).toEqual(["0.273", "0.027"]);
    expect(sale.totals).toMatchObject({ lineDiscounts: "0.500", cartDiscount: "0.300", discountTotal: "0.800", total: "5.200" });

    // A manager's override lifts the cap.
    const managerShift = await openShift(manager, register2);
    await sellOk(manager, { shiftId: managerShift, lines: [coffeeLine(1, { discount: "1.000" })], payments: [cash("1.750")] });
  });

  it("refuses a discount larger than the line", async () => {
    const managerShift = await openShift(manager, register2);
    const res = await sell(manager, { shiftId: managerShift, lines: [coffeeLine(1, { discount: "3.000" })], payments: [cash("0.100")] });
    expect(res.status).toBe(400);
    expect(res.body.errors[0].field).toBe("lines[0].discount");
  });
});

describe("stock", () => {
  it("never blocks a sale: stock goes below zero and the receipt flags it", async () => {
    const sale = await sellOk(cashier, { shiftId: cashierShift, lines: [coffeeLine(20), coffeeLine(10)], payments: [cash("82.500")] });
    expect(sale.lines.map((l: { stockAfter: number }) => l.stockAfter)).toEqual([4, -6]);
    expect(sale.negativeStock).toEqual([{ variantId: coffee, name: "Arabic Coffee 250g", stockAfter: -6 }]);
    expect((await StockLevel.findOne({ storeId, variantId: coffee }))!.quantityMilli).toBe(-6000);
  });

  it("refuses unknown, deactivated items and fractional counted quantities", async () => {
    const unknown = await sell(cashier, {
      shiftId: cashierShift,
      lines: [{ variantId: new mongoose.Types.ObjectId().toString(), quantity: 1, unitPrice: "1.000" }],
      payments: [cash("1.000")],
    });
    expect(unknown.status).toBe(404);
    expect(unknown.body.errors[0]).toMatchObject({ field: "lines[0].variantId", code: "VARIANT_NOT_FOUND" });

    const half = await sell(cashier, { shiftId: cashierShift, lines: [coffeeLine(1.5)], payments: [cash("4.125")] });
    expect(half.status).toBe(400);
    expect(half.body.errors[0].field).toBe("lines[0].quantity");

    const product = (await request.get(`/api/v1/products?search=Arabic`).set(auth(admin.token))).body.data.products[0];
    await request.patch(`/api/v1/products/${product._id}/deactivate`).set(auth(admin.token)).expect(200);
    const inactive = await sell(cashier, { shiftId: cashierShift, lines: [coffeeLine()], payments: [cash("2.750")] });
    expect(inactive.status).toBe(409);
    expect(inactive.body.code).toBe("PRODUCT_INACTIVE");
  });
});

describe("payments", () => {
  it("must add up to the amount due", async () => {
    const res = await sell(cashier, { shiftId: cashierShift, lines: [coffeeLine(2)], payments: [cash("5.000")] });
    expect(res.status).toBe(400);
    expect(res.body.errors[0]).toMatchObject({ field: "payments", code: "PAYMENT_TOTAL_MISMATCH", meta: { amountDue: "5.500" } });
  });

  it("splits tender and rounds only the cash part", async () => {
    await Organization.updateOne({ _id: orgId }, { $set: { "settings.sales.cashRounding": "0.050" } });
    const sale = await sellOk(cashier, {
      shiftId: cashierShift,
      lines: [coffeeLine()],
      payments: [{ method: "card", amount: "0.730", reference: "AUTH 1" }, cash("2.000", "5.000")],
    });
    expect(sale.totals).toMatchObject({ total: "2.750", roundingAdjustment: "-0.020", amountDue: "2.730" });
    expect(sale.changeDue).toBe("3.000");
    const shift = (await request.get(`/api/v1/stores/${storeId}/shifts/${cashierShift}`).set(auth(manager.token))).body.data.shift;
    expect(shift).toMatchObject({ totalSales: "2.750", cash: { expected: "52.000" } });
    expect(shift.salesByMethod).toMatchObject({ cash: "2.000", card: "0.730" });
  });

  it("accepts only the organization's payment methods", async () => {
    await Organization.updateOne({ _id: orgId }, { $set: { "settings.sales.paymentMethods": ["cash"] } });
    const res = await sell(cashier, { shiftId: cashierShift, lines: [coffeeLine()], payments: [{ method: "card", amount: "2.750" }] });
    expect(res.status).toBe(400);
    expect(res.body.errors[0].field).toBe("payments[0].method");
  });
});

describe("shift and store", () => {
  const body = () => ({ shiftId: cashierShift, lines: [coffeeLine()], payments: [cash("2.750")] });

  it("sells only on the caller's own open shift, on its register", async () => {
    const notMine = await sell(cashier2, body());
    expect(notMine.status).toBe(403);
    expect(notMine.body.code).toBe("SHIFT_NOT_YOURS");

    const mismatch = await sell(cashier, { ...body(), registerId: register2 });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.errors[0]).toMatchObject({ code: "SHIFT_REGISTER_MISMATCH", meta: { registerId: register1 } });

    const missing = await sell(cashier, { ...body(), shiftId: new mongoose.Types.ObjectId().toString() });
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe("SHIFT_NOT_FOUND");

    await post(cashier.token, `/api/v1/stores/${storeId}/shifts/${cashierShift}/breaks`, { type: "prayer" });
    expect((await sell(cashier, body())).body.code).toBe("SHIFT_ON_BREAK");
    await request.post(`/api/v1/stores/${storeId}/shifts/${cashierShift}/breaks/end`).set(auth(cashier.token)).expect(200);

    await request.post(`/api/v1/stores/${storeId}/shifts/${cashierShift}/close`).set(auth(cashier.token)).send({ countedCash: "50" }).expect(200);
    expect((await sell(cashier, body())).body.code).toBe("SHIFT_CLOSED");
  });

  it("needs an invoice prefix and sale:create", async () => {
    await Store.updateOne({ _id: storeId }, { $set: { invoicePrefix: null } });
    const res = await sell(cashier, body());
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("STORE_NO_INVOICE_PREFIX");

    const accountant = await person(orgId, "omar@alnoor.test", "Omar", {
      orgRoleId: (await Role.findOne({ organizationId: orgId, slug: "accountant" }))!._id,
    });
    expect((await sell(accountant, body())).status).toBe(403);
  });
});

describe("invoice type and customer", () => {
  it("gives a customer with a TRN a full tax invoice and counts the sale on them", async () => {
    const customer = (await post(admin.token, "/api/v1/customers", businessCustomerExample)).customer;
    const sale = await sellOk(cashier, { shiftId: cashierShift, customerId: customer.id ?? customer._id, lines: [coffeeLine()], payments: [cash("2.750")] });
    expect(sale.invoiceType).toBe("full");
    expect(sale.customer).toMatchObject({ name: "Gulf Traders W.L.L.", taxRegistrationNumber: "220000555500003", address: { city: "Seef" } });
    expect((await Customer.findById(customer.id ?? customer._id))!.saleCount).toBe(1);
  });

  it("prints a plain receipt without tax when the store has no TRN", async () => {
    await Store.updateOne({ _id: storeId }, { $set: { taxRegistrationNumber: null } });
    const sale = await sellOk(cashier, { shiftId: cashierShift, lines: [coffeeLine()], payments: [cash("2.750")] });
    expect(sale.invoiceType).toBe("plain");
    expect(sale.totals).toMatchObject({ taxTotal: "0.000", taxableAmount: "2.750", taxBreakdown: [] });
    expect(sale.lines[0]).toMatchObject({ taxRate: null, taxComponents: [] });
    expect(sale.seller.taxRegistrationNumber).toBeNull();
  });

  it("refuses a deactivated or unknown customer", async () => {
    const customer = (await post(admin.token, "/api/v1/customers", customerExample)).customer;
    const id = customer.id ?? customer._id;
    await Customer.updateOne({ _id: id }, { $set: { isActive: false } });
    expect((await sell(cashier, { shiftId: cashierShift, customerId: id, lines: [coffeeLine()], payments: [cash("2.750")] })).body.code).toBe(
      "CUSTOMER_INACTIVE"
    );
    const unknown = await sell(cashier, { shiftId: cashierShift, customerId: new mongoose.Types.ObjectId().toString(), lines: [coffeeLine()], payments: [cash("2.750")] });
    expect(unknown.status).toBe(404);
  });
});

describe("loyalty", () => {
  let customerId: string;

  beforeEach(async () => {
    await Organization.updateOne(
      { _id: orgId },
      {
        $set: {
          "settings.loyalty": { enabled: true, earnPoints: 1, earnPerMinor: 1000, pointValueMinor: 10, minRedeemPoints: 100, maxRedeemPercent: 50, expiryMonths: 12 },
        },
      }
    );
    const customer = (await post(admin.token, "/api/v1/customers", customerExample)).customer;
    customerId = customer.id ?? customer._id;
    await LoyaltyLedgerEntry.create({ organizationId: orgId, customerId, type: "adjust", points: 500, at: new Date(Date.now() - 60_000), reason: "Opening" });
  });

  it("takes the points' value off before VAT, earns on the total and saves the snapshot", async () => {
    const sale = await sellOk(cashier, {
      shiftId: cashierShift,
      customerId,
      lines: [coffeeLine(2)],
      loyalty: { redeemPoints: 100 },
      payments: [cash("4.500")],
    });
    expect(sale.totals).toMatchObject({ loyaltyValue: "1.000", discountTotal: "0.000", total: "4.500", taxTotal: "0.409" });
    expect(sale.loyalty).toEqual({ redeemed: 100, redeemedValue: "1.000", earned: 4, balance: 404 });
    const rows = await LoyaltyLedgerEntry.find({ organizationId: orgId, saleId: sale.id }).sort({ _id: 1 });
    expect(rows.map((r) => [r.type, r.points, r.sourceKey])).toEqual([
      ["redeem", -100, `sale:${sale.id}:redeem`],
      ["earn", 4, `sale:${sale.id}:earn`],
    ]);
    expect(rows[1].expiresAt).not.toBeNull();
  });

  it("earns without using points, and refuses over the limit, without a customer or while off", async () => {
    const earn = await sellOk(cashier, { shiftId: cashierShift, customerId, lines: [coffeeLine(2)], payments: [cash("5.500")] });
    expect(earn.loyalty).toEqual({ redeemed: 0, redeemedValue: "0.000", earned: 5, balance: 505 });

    // 50% of 5.500 is 2.750, i.e. 275 points.
    const over = await sell(cashier, { shiftId: cashierShift, customerId, lines: [coffeeLine(2)], loyalty: { redeemPoints: 300 }, payments: [cash("2.500")] });
    expect(over.status).toBe(400);
    expect(over.body.errors[0]).toMatchObject({ code: "LOYALTY_OVER_LIMIT", meta: { maxPoints: 275 } });

    const walkIn = await sell(cashier, { shiftId: cashierShift, lines: [coffeeLine(2)], loyalty: { redeemPoints: 100 }, payments: [cash("4.500")] });
    expect(walkIn.body.code).toBe("LOYALTY_NEEDS_CUSTOMER");

    await Organization.updateOne({ _id: orgId }, { $set: { "settings.loyalty.enabled": false } });
    const off = await sell(cashier, { shiftId: cashierShift, customerId, lines: [coffeeLine(2)], loyalty: { redeemPoints: 100 }, payments: [cash("4.500")] });
    expect(off.status).toBe(409);
    expect(off.body.code).toBe("LOYALTY_DISABLED");
    const noProgramme = await sellOk(cashier, { shiftId: cashierShift, customerId, lines: [coffeeLine()], payments: [cash("2.750")] });
    expect(noProgramme.loyalty).toBeNull();
  });

  it("refuses points under the minimum balance", async () => {
    await Organization.updateOne({ _id: orgId }, { $set: { "settings.loyalty.minRedeemPoints": 1000 } });
    const res = await sell(cashier, { shiftId: cashierShift, customerId, lines: [coffeeLine(2)], loyalty: { redeemPoints: 100 }, payments: [cash("4.500")] });
    expect(res.status).toBe(400);
    expect(res.body.errors[0]).toMatchObject({ code: "LOYALTY_BELOW_MINIMUM", meta: { balance: 500, minRedeemPoints: 1000 } });
  });
});

describe("GET one sale", () => {
  it("shows the cashier their own sale and a manager any; others get 403", async () => {
    const sale = await sellOk(cashier, { shiftId: cashierShift, lines: [coffeeLine()], payments: [cash("2.750")] });
    const path = `${salesPath()}/${sale.id}`;
    const own = await request.get(path).set(auth(cashier.token));
    expect(own.status).toBe(200);
    expect(own.body.data.sale).toEqual(sale);
    expect((await request.get(path).set(auth(manager.token))).status).toBe(200);
    expect((await request.get(path).set(auth(cashier2.token))).status).toBe(403);
    const missing = await request.get(`${salesPath()}/${new mongoose.Types.ObjectId()}`).set(auth(manager.token));
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe("SALE_NOT_FOUND");
    expect((await request.get(`${salesPath()}/nope`).set(auth(manager.token))).status).toBe(400);
  });
});
