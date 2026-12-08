/**
 * Purpose: Phase 4c contract: the sale routes are documented in Swagger; checkout and a single sale
 * are implemented (4c-1, see sales.test.ts) while the lists answer 404 until 4c-2; the new sale
 * permissions exist and are seeded to the right roles.
 */

import mongoose from "mongoose";
import { describe, expect, it } from "vitest";
import { request } from "../helpers/testApp";
import { PERMISSION_CATALOG } from "../../src/config/permissions.catalog";
import { Organization } from "../../src/models/organization.model";
import { Role } from "../../src/models/role.model";
import { seedDefaultRolesForOrganization } from "../../src/services/roleSeed.service";

describe("OpenAPI document", () => {
  it("lists the sale paths, schemas and the Idempotency-Key", async () => {
    const res = await request.get("/api-docs.json");
    expect(res.status).toBe(200);
    const paths = Object.keys(res.body.paths);
    const methods = (suffix: string) => {
      const path = paths.find((x) => x.endsWith(suffix));
      expect(path, suffix).toBeDefined();
      return Object.keys(res.body.paths[path!]).sort();
    };
    expect(methods("/stores/{storeId}/sales")).toEqual(["get", "post"]);
    expect(methods("/stores/{storeId}/sales/{saleId}")).toEqual(["get"]);
    expect(methods("/v1/sales")).toEqual(["get"]);

    const create = res.body.paths[paths.find((x) => x.endsWith("/stores/{storeId}/sales"))!].post;
    expect(create.parameters.map((p: { name: string }) => p.name.toLowerCase())).toContain("idempotency-key");
    expect(create.description).not.toContain("Contract preview");
    const list = res.body.paths[paths.find((x) => x.endsWith("/v1/sales"))!].get;
    expect(list.description).toContain("Contract preview (Phase 4c-2)");

    const schemas = res.body.components.schemas;
    expect(Object.keys(schemas)).toEqual(
      expect.arrayContaining([
        "CreateSaleInput",
        "SaleLineInput",
        "SalePaymentInput",
        "Sale",
        "SaleSummary",
        "SaleLine",
        "SaleTotals",
        "SalePayment",
        "SaleLoyalty",
        "SaleCustomer",
        "SaleSeller",
        "SaleData",
        "SaleListData",
      ])
    );
    const props = (name: string) => Object.keys(schemas[name].properties ?? {});
    expect(props("Sale")).toEqual(
      expect.arrayContaining(["number", "invoiceType", "lines", "totals", "payments", "loyalty", "negativeStock", "zatcaQr", "seller", "customer"])
    );
    expect(props("SaleTotals")).toEqual(
      expect.arrayContaining(["subtotal", "discountTotal", "loyaltyValue", "taxTotal", "total", "roundingAdjustment", "amountDue"])
    );
    expect(props("SaleLoyalty").sort()).toEqual(["balance", "earned", "redeemed", "redeemedValue"]);
    expect(res.body.tags.map((t: { name: string }) => t.name)).toContain("Sales");
  });
});

describe("routes", () => {
  it("lists answer 404 until 4c-2", async () => {
    // Unauthenticated: /sales has no router yet, so it is a 404, not a 401.
    expect((await request.get("/api/v1/sales")).status).toBe(404);
  });
});

describe("permissions", () => {
  it("adds sale:read, sale:discount and sale:price_override to the catalog", () => {
    const keys = PERMISSION_CATALOG.map((p) => p.key);
    expect(keys).toEqual(expect.arrayContaining(["sale:read", "sale:discount", "sale:price_override"]));
  });

  it("seeds them: store managers all three, accountants sale:read, cashiers none", async () => {
    const org = await Organization.create({
      name: "Seed",
      slug: "seed",
      contactEmail: "o@seed.test",
      contactPhone: "+973 1234 5678",
      approvalStatus: "approved",
      isActive: true,
      settings: { currency: "BHD", timezone: "Asia/Bahrain" },
    });
    await seedDefaultRolesForOrganization(org._id as mongoose.Types.ObjectId);
    const perms = async (slug: string) => (await Role.findOne({ organizationId: org._id, slug }))!.permissions;
    const NEW = ["sale:read", "sale:discount", "sale:price_override"];
    expect(await perms("store_manager")).toEqual(expect.arrayContaining(NEW));
    expect(await perms("org_admin")).toEqual(expect.arrayContaining(NEW));
    expect(await perms("accountant")).toContain("sale:read");
    expect(await perms("accountant")).not.toContain("sale:discount");
    const cashier = await perms("cashier");
    for (const key of NEW) expect(cashier).not.toContain(key);
  });
});
