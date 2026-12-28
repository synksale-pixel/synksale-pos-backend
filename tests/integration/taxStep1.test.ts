/**
 * Purpose: Tax Step 1 fields over HTTP: a bill's `inputTax` (recoverable or not, imported
 * services and goods, UAE deferred import VAT), a UAE store's emirate in `address.stateCode`, and
 * a Saudi customer's national address and `buyerId`.
 */

import { describe, expect, it } from "vitest";
import { request } from "../helpers/testApp";
import { Organization } from "../../src/models/organization.model";
import { User } from "../../src/models/user.model";
import { Role } from "../../src/models/role.model";
import { seedDefaultRolesForOrganization } from "../../src/services/roleSeed.service";
import { seedDefaultTaxRates } from "../../src/services/taxRate.service";
import { generateAccessToken } from "../../src/services/auth.service";
import { serviceExample } from "../../src/docs/product.openapi";

const STORES = "/api/v1/stores";
const CUSTOMERS = "/api/v1/customers";
const PRODUCTS = "/api/v1/products";
const VENDORS = "/api/v1/vendors";
const BILLS = "/api/v1/bills";
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

type Res = { status: number; body: { code: string; errors?: { field?: string }[] } };
const fieldError = (res: Res) => [res.status, res.body.code, res.body.errors?.[0]?.field];

const COUNTRIES = {
  BHD: { trn: "220000111100003", timezone: "Asia/Bahrain", phone: "+973 1234 5678" },
  AED: { trn: "100000111100003", timezone: "Asia/Dubai", phone: "+971 4 123 4567" },
  SAR: { trn: "300000111100003", timezone: "Asia/Riyadh", phone: "+966 11 123 4567" },
} as const;

let seq = 0;

/** An organization in the currency's country and an org admin token for it. */
async function orgAdmin(currency: keyof typeof COUNTRIES): Promise<string> {
  seq += 1;
  const slug = `tax-${currency.toLowerCase()}-${seq}`;
  const country = COUNTRIES[currency];
  const org = await Organization.create({
    name: slug,
    slug,
    contactEmail: `owner@${slug}.test`,
    contactPhone: country.phone,
    approvalStatus: "approved",
    isActive: true,
    taxRegistrationNumber: country.trn,
    settings: { currency, timezone: country.timezone },
  });
  await seedDefaultRolesForOrganization(org._id);
  await seedDefaultTaxRates(org._id, currency);
  const role = await Role.findOne({ organizationId: org._id, slug: "org_admin" });
  const user = await User.create({
    organizationId: org._id,
    email: `admin@${slug}.test`,
    passwordHash: "SecurePassword123",
    firstName: "Test",
    lastName: "Admin",
    isActive: true,
    orgRoleId: role!._id,
    storeAccess: [],
  });
  return generateAccessToken({ userId: user._id.toString(), organizationId: org._id.toString(), isSuperAdmin: false });
}

// ==========================================
// Bills: inputTax
// ==========================================

describe("Bills: inputTax", () => {
  let keySeq = 0;

  /** A vendor and a service product, so a bill needs no goods receipt. */
  async function billSetup(currency: keyof typeof COUNTRIES = "BHD") {
    const token = await orgAdmin(currency);
    const vendor = await request.post(VENDORS).set(auth(token)).send({ name: "Overseas Supplier" });
    expect(vendor.status, JSON.stringify(vendor.body)).toBe(201);
    const product = await request
      .post(PRODUCTS)
      .set(auth(token))
      .send({ ...serviceExample, name: "Consulting", sales: { sellingPrice: "5.00" } });
    expect(product.status, JSON.stringify(product.body)).toBe(201);
    const variantId = product.body.data.product.variants[0].id as string;
    let invoice = 0;
    const post = (inputTax?: unknown) => {
      invoice += 1;
      keySeq += 1;
      return request
        .post(BILLS)
        .set(auth(token))
        .set("Idempotency-Key", `tax-step1-${Date.now()}-${keySeq}`)
        .send({
          vendorId: vendor.body.data.vendor.id,
          vendorInvoiceNumber: `INV-${invoice}`,
          ...(inputTax === undefined ? {} : { inputTax }),
          lines: [{ variantId, quantity: 1, unitCost: "40.00" }],
        });
    };
    return { token, post };
  }

  it("is null when not sent, on the bill and in the list", async () => {
    const { token, post } = await billSetup();
    const res = await post();
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.data.bill.inputTax).toBeNull();
    const list = await request.get(BILLS).set(auth(token));
    expect(list.body.data.bills[0].inputTax).toBeNull();
  });

  it("stores a non-recoverable bill with its reason and returns it on GET one and the list", async () => {
    const { token, post } = await billSetup();
    const res = await post({ recoverable: false, nonRecoverableReason: "entertainment" });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const expected = {
      recoverable: false,
      nonRecoverableReason: "entertainment",
      supplyKind: null,
      reverseCharge: false,
      customsDeclarationNumber: null,
      customsDate: null,
      customsVat: null,
      customsVatDeferred: false,
    };
    expect(res.body.data.bill.inputTax).toEqual(expected);
    const one = await request.get(`${BILLS}/${res.body.data.bill.id}`).set(auth(token));
    expect(one.body.data.bill.inputTax).toEqual(expected);
    const list = await request.get(BILLS).set(auth(token));
    expect(list.body.data.bills[0].inputTax).toEqual(expected);
  });

  it("stores imported goods with the customs details, without changing what is owed", async () => {
    const { post } = await billSetup();
    const plain = await post();
    const res = await post({
      recoverable: true,
      reverseCharge: false,
      supplyKind: "import_goods",
      customsDeclarationNumber: "101-26-0045123",
      customsDate: "2026-12-14",
      customsVat: "125.5",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.data.bill.inputTax).toMatchObject({
      recoverable: true,
      supplyKind: "import_goods",
      reverseCharge: false,
      customsDeclarationNumber: "101-26-0045123",
      customsDate: "2026-12-14",
      customsVat: "125.500",
      customsVatDeferred: false,
    });
    expect(res.body.data.bill.total).toBe(plain.body.data.bill.total);
    expect(res.body.data.bill.balanceDue).toBe(plain.body.data.bill.balanceDue);
  });

  it("stores imported services as reverse charge, and reverseCharge defaults to true for them", async () => {
    const { post } = await billSetup();
    const sent = await post({ recoverable: true, reverseCharge: true, supplyKind: "services" });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(sent.body.data.bill.inputTax).toMatchObject({ supplyKind: "services", reverseCharge: true });
    const defaulted = await post({ recoverable: true, supplyKind: "services" });
    expect(defaulted.body.data.bill.inputTax.reverseCharge).toBe(true);
  });

  it("accepts deferred import VAT for a UAE organization only", async () => {
    const uae = await billSetup("AED");
    const deferred = { recoverable: true, reverseCharge: true, supplyKind: "import_goods", customsDate: "2026-12-14", customsVatDeferred: true };
    const ok = await uae.post(deferred);
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.data.bill.inputTax).toMatchObject({ reverseCharge: true, customsVatDeferred: true, customsVat: null });

    const bahrain = await billSetup("BHD");
    expect(fieldError(await bahrain.post(deferred))).toEqual([400, "VALIDATION_FAILED", "inputTax.customsVatDeferred"]);
  });

  it("refuses combinations that do not fit", async () => {
    const { post } = await billSetup();
    const cases: [unknown, string][] = [
      [{ recoverable: false }, "inputTax.nonRecoverableReason"],
      [{ recoverable: true, nonRecoverableReason: "other" }, "inputTax.nonRecoverableReason"],
      [{ recoverable: false, nonRecoverableReason: "gifts" }, "inputTax.nonRecoverableReason"],
      [{ nonRecoverableReason: "other" }, "inputTax.recoverable"],
      [{ recoverable: true, supplyKind: "services", reverseCharge: false }, "inputTax.reverseCharge"],
      [{ recoverable: true, reverseCharge: true }, "inputTax.reverseCharge"],
      [{ recoverable: true, customsVat: "1.000" }, "inputTax.customsVat"],
      [{ recoverable: true, supplyKind: "services", customsDeclarationNumber: "X1" }, "inputTax.customsDeclarationNumber"],
      [{ recoverable: true, supplyKind: "import_goods", reverseCharge: true }, "inputTax.customsVatDeferred"],
      [{ recoverable: true, supplyKind: "import_goods", customsVatDeferred: true }, "inputTax.reverseCharge"],
      [
        { recoverable: true, supplyKind: "import_goods", reverseCharge: true, customsVatDeferred: true, customsVat: "1.000" },
        "inputTax.customsVat",
      ],
      [{ recoverable: true, supplyKind: "import_goods", customsDate: "2026-02-30" }, "inputTax.customsDate"],
      [{ recoverable: true, vatRate: 5 }, "inputTax"],
    ];
    for (const [inputTax, field] of cases) {
      const res = await post(inputTax);
      expect(fieldError(res), JSON.stringify(inputTax)).toEqual([400, "VALIDATION_FAILED", field]);
    }
  });

  it("refuses customs VAT with more decimals than the currency, and a customs date in the future", async () => {
    const { post } = await billSetup();
    const decimals = await post({ recoverable: true, supplyKind: "import_goods", customsVat: "1.2345" });
    expect(decimals.status).toBe(400);
    expect(decimals.body.errors[0].field).toBe("inputTax.customsVat");

    const future = await post({ recoverable: true, supplyKind: "import_goods", customsDate: "2099-01-01" });
    expect(fieldError(future)).toEqual([400, "VALIDATION_FAILED", "inputTax.customsDate"]);
  });
});

// ==========================================
// Stores: UAE emirate
// ==========================================

describe("Stores: UAE emirate in address.stateCode", () => {
  const uaeStore = (code: string, stateCode?: string | null) => ({
    name: `Store ${code}`,
    code,
    address: { line1: "Sheikh Zayed Road", city: "Dubai", state: "Dubai", country: "UAE", postalCode: "00000", stateCode },
    countryCode: "AE",
    timezone: "Asia/Dubai",
  });

  it("accepts an emirate code (any case), changes and clears it, and leaves it optional", async () => {
    const token = await orgAdmin("AED");
    const created = await request.post(STORES).set(auth(token)).send(uaeStore("DXB-1", "du"));
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const store = created.body.data.store;
    expect(store.address.stateCode).toBe("DU");

    const moved = await request.patch(`${STORES}/${store._id}`).set(auth(token)).send({ address: { stateCode: "AZ" } });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(moved.body.data.store.address.stateCode).toBe("AZ");

    const cleared = await request.patch(`${STORES}/${store._id}`).set(auth(token)).send({ address: { stateCode: null } });
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
    expect(cleared.body.data.store.address.stateCode).toBeNull();

    const without = await request.post(STORES).set(auth(token)).send(uaeStore("DXB-2"));
    expect(without.status, JSON.stringify(without.body)).toBe(201);
    expect(without.body.data.store.address.stateCode).toBeNull();
  });

  it("refuses a GST state code for a UAE store, an unknown code, and an emirate elsewhere", async () => {
    const uae = await orgAdmin("AED");
    expect(fieldError(await request.post(STORES).set(auth(uae)).send(uaeStore("DXB-3", "29")))).toEqual([
      400,
      "VALIDATION_FAILED",
      "address.stateCode",
    ]);
    expect(fieldError(await request.post(STORES).set(auth(uae)).send(uaeStore("DXB-4", "XX")))).toEqual([
      400,
      "VALIDATION_FAILED",
      "address.stateCode",
    ]);
    const created = await request.post(STORES).set(auth(uae)).send(uaeStore("DXB-5"));
    const patched = await request.patch(`${STORES}/${created.body.data.store._id}`).set(auth(uae)).send({ address: { stateCode: "32" } });
    expect(fieldError(patched)).toEqual([400, "VALIDATION_FAILED", "address.stateCode"]);

    const bahrain = await orgAdmin("BHD");
    const res = await request
      .post(STORES)
      .set(auth(bahrain))
      .send({ ...uaeStore("BH-1", "DU"), countryCode: "BH", timezone: "Asia/Bahrain" });
    expect(fieldError(res)).toEqual([400, "VALIDATION_FAILED", "address.stateCode"]);
  });
});

// ==========================================
// Customers: Saudi national address and buyerId
// ==========================================

describe("Customers: Saudi national address and buyerId", () => {
  const saudiBuyer = {
    name: "Al Waha Trading Est.",
    phone: "+966 50 123 4567",
    buyerId: { scheme: "CRN", value: "1010123456" },
    address: { line1: "King Fahd Road", district: "Al Olaya", city: "Riyadh", postalCode: "12214", buildingNumber: "7235", additionalNumber: "3398" },
  };

  it("stores and returns the national address and buyerId", async () => {
    const token = await orgAdmin("SAR");
    const res = await request.post(CUSTOMERS).set(auth(token)).send(saudiBuyer);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const customer = res.body.data.customer;
    expect(customer.buyerId).toEqual({ scheme: "CRN", value: "1010123456" });
    expect(customer.address).toMatchObject({ buildingNumber: "7235", additionalNumber: "3398", district: "Al Olaya" });

    const one = await request.get(`${CUSTOMERS}/${customer.id}`).set(auth(token));
    expect(one.body.data.customer.buyerId).toEqual({ scheme: "CRN", value: "1010123456" });

    const plain = await request.post(CUSTOMERS).set(auth(token)).send({ name: "Walk-in", phone: "+966 55 000 1111" });
    expect(plain.body.data.customer.buyerId).toBeNull();
    expect(plain.body.data.customer.address).toMatchObject({ buildingNumber: null, additionalNumber: null, district: null });
  });

  it("checks each scheme's format and uppercases free-form values", async () => {
    const token = await orgAdmin("SAR");
    let phone = 1000;
    const create = (buyerId: unknown) => {
      phone += 1;
      return request.post(CUSTOMERS).set(auth(token)).send({ name: "Buyer", phone: `+966 55 000 ${phone}`, buyerId });
    };
    for (const buyerId of [
      { scheme: "CRN", value: "101012345" },
      { scheme: "700", value: "1234567890" },
      { scheme: "NAT", value: "2234567890" },
      { scheme: "IQA", value: "1234567890" },
    ]) {
      expect(fieldError(await create(buyerId)), JSON.stringify(buyerId)).toEqual([400, "VALIDATION_FAILED", "buyerId.value"]);
    }
    expect(fieldError(await create({ scheme: "XYZ", value: "1" }))).toEqual([400, "VALIDATION_FAILED", "buyerId.scheme"]);
    for (const buyerId of [
      { scheme: "700", value: "7001234567" },
      { scheme: "NAT", value: "1034567890" },
      { scheme: "IQA", value: "2034567890" },
    ]) {
      const res = await create(buyerId);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
    }
    const passport = await create({ scheme: "PAS", value: "ab12345" });
    expect(passport.body.data.customer.buyerId).toEqual({ scheme: "PAS", value: "AB12345" });
  });

  it("refuses 3-digit address numbers and a buyerId sent with a VAT number", async () => {
    const token = await orgAdmin("SAR");
    const short = await request
      .post(CUSTOMERS)
      .set(auth(token))
      .send({ ...saudiBuyer, address: { buildingNumber: "723" } });
    expect(fieldError(short)).toEqual([400, "VALIDATION_FAILED", "address.buildingNumber"]);

    const both = await request
      .post(CUSTOMERS)
      .set(auth(token))
      .send({ ...saudiBuyer, taxRegistrationNumber: "300000555500003" });
    expect(fieldError(both)).toEqual([400, "VALIDATION_FAILED", "buyerId"]);
  });

  it("keeps a VAT number and a buyerId apart on update", async () => {
    const token = await orgAdmin("SAR");
    const created = await request.post(CUSTOMERS).set(auth(token)).send(saudiBuyer);
    const id = created.body.data.customer.id;

    // Getting a VAT number clears the buyer ID.
    const registered = await request.patch(`${CUSTOMERS}/${id}`).set(auth(token)).send({ taxRegistrationNumber: "300000555500003" });
    expect(registered.status, JSON.stringify(registered.body)).toBe(200);
    expect(registered.body.data.customer.buyerId).toBeNull();

    // A buyer ID for a customer who keeps their VAT number is refused...
    const refused = await request.patch(`${CUSTOMERS}/${id}`).set(auth(token)).send({ buyerId: { scheme: "CRN", value: "1010123456" } });
    expect(fieldError(refused)).toEqual([400, "VALIDATION_FAILED", "buyerId"]);

    // ...unless the same update removes the VAT number.
    const swapped = await request
      .patch(`${CUSTOMERS}/${id}`)
      .set(auth(token))
      .send({ taxRegistrationNumber: null, buyerId: { scheme: "CRN", value: "1010123456" } });
    expect(swapped.status, JSON.stringify(swapped.body)).toBe(200);
    expect(swapped.body.data.customer).toMatchObject({ taxRegistrationNumber: null, buyerId: { scheme: "CRN", value: "1010123456" } });

    const cleared = await request.patch(`${CUSTOMERS}/${id}`).set(auth(token)).send({ buyerId: null, address: { buildingNumber: null } });
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
    expect(cleared.body.data.customer.buyerId).toBeNull();
    expect(cleared.body.data.customer.address).toMatchObject({ buildingNumber: null, additionalNumber: "3398", district: "Al Olaya" });
  });

  it("refuses the Saudi-only fields outside Saudi Arabia, on create, update and import; district is fine", async () => {
    const token = await orgAdmin("BHD");
    const base = { name: "Gulf Traders", phone: "+973 3600 1234" };
    expect(fieldError(await request.post(CUSTOMERS).set(auth(token)).send({ ...base, buyerId: { scheme: "CRN", value: "1010123456" } }))).toEqual([
      400,
      "VALIDATION_FAILED",
      "buyerId",
    ]);
    expect(fieldError(await request.post(CUSTOMERS).set(auth(token)).send({ ...base, address: { buildingNumber: "7235" } }))).toEqual([
      400,
      "VALIDATION_FAILED",
      "address.buildingNumber",
    ]);

    const created = await request.post(CUSTOMERS).set(auth(token)).send({ ...base, address: { district: "Seef" } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const patched = await request
      .patch(`${CUSTOMERS}/${created.body.data.customer.id}`)
      .set(auth(token))
      .send({ address: { additionalNumber: "3398" } });
    expect(fieldError(patched)).toEqual([400, "VALIDATION_FAILED", "address.additionalNumber"]);

    const imported = await request
      .post(`${CUSTOMERS}/import`)
      .set(auth(token))
      .send({ rows: [{ name: "A", phone: "+973 3600 9999", buyerId: { scheme: "CRN", value: "1010123456" } }] });
    expect(imported.status, JSON.stringify(imported.body)).toBe(200);
    expect(imported.body.data.results[0]).toMatchObject({ status: "invalid", errors: [{ field: "buyerId" }] });
  });
});
