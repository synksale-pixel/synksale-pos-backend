/**
 * Purpose: Phase 4d contract: the return, void, approval and return-list routes are documented in
 * Swagger, none marked as a preview any more; sale:refund_override exists and is
 * seeded to store managers (and org admins), not cashiers or accountants.
 */

import mongoose from "mongoose";
import { describe, expect, it } from "vitest";
import { request } from "../helpers/testApp";
import { PERMISSION_CATALOG } from "../../src/config/permissions.catalog";
import { Organization } from "../../src/models/organization.model";
import { Role } from "../../src/models/role.model";
import { seedDefaultRolesForOrganization } from "../../src/services/roleSeed.service";

describe("OpenAPI document", () => {
  it("lists the 4d paths, schemas, previews and the Idempotency-Key", async () => {
    const res = await request.get("/api-docs.json");
    expect(res.status).toBe(200);
    const paths = Object.keys(res.body.paths);
    const pathFor = (suffix: string) => {
      const path = paths.find((x) => x.endsWith(suffix));
      expect(path, suffix).toBeDefined();
      return res.body.paths[path!];
    };
    expect(Object.keys(pathFor("/stores/{storeId}/approvals"))).toEqual(["post"]);
    expect(Object.keys(pathFor("/stores/{storeId}/sales/{saleId}/returns"))).toEqual(["post"]);
    expect(Object.keys(pathFor("/stores/{storeId}/sales/{saleId}/void"))).toEqual(["post"]);
    expect(Object.keys(pathFor("/stores/{storeId}/returns"))).toEqual(["get"]);
    expect(Object.keys(pathFor("/stores/{storeId}/returns/{returnId}"))).toEqual(["get"]);
    expect(Object.keys(pathFor("/v1/returns"))).toEqual(["get"]);

    for (const suffix of ["/sales/{saleId}/returns", "/sales/{saleId}/void"]) {
      const post = pathFor(suffix).post;
      expect(post.parameters.map((p: { name: string }) => p.name.toLowerCase())).toContain("idempotency-key");
    }
    // 4d-1 and 4d-2 are live: no previews left.
    expect(pathFor("/sales/{saleId}/returns").post.description).not.toContain("Contract preview");
    expect(pathFor("/stores/{storeId}/approvals").post.description).not.toContain("Contract preview");
    expect(pathFor("/sales/{saleId}/void").post.description).not.toContain("Contract preview");
    expect(pathFor("/stores/{storeId}/returns").get.description).not.toContain("Contract preview");
    expect(pathFor("/v1/returns").get.description).not.toContain("Contract preview");

    const schemas = res.body.components.schemas;
    expect(Object.keys(schemas)).toEqual(
      expect.arrayContaining([
        "CreateApprovalInput",
        "ApprovalData",
        "CreateSaleReturnInput",
        "SaleReturnLineInput",
        "SaleRefundInput",
        "VoidSaleInput",
        "SaleReturn",
        "SaleReturnSummary",
        "SaleReturnLine",
        "SaleReturnTotals",
        "SaleRefund",
        "SaleReturnLoyalty",
        "SaleReturnData",
        "SaleReturnListData",
        "SaleReturnListSummary",
      ])
    );
    const props = (name: string) => Object.keys(schemas[name].properties ?? {});
    expect(props("SaleReturn")).toEqual(
      expect.arrayContaining(["number", "kind", "sale", "lines", "totals", "refunds", "loyalty", "approvedBy", "reason", "zatcaQr"])
    );
    expect(props("SaleReturnLoyalty").sort()).toEqual(["balance", "restored", "reversed"]);
    expect(props("SaleSummary")).toEqual(expect.arrayContaining(["refunded", "returns"]));
    expect(props("SaleLine")).toEqual(expect.arrayContaining(["returnedQuantity", "returnable"]));
    expect(props("SaleSummary")).toEqual(expect.arrayContaining(["voided", "approvedBy"]));
    expect(props("SaleReturnSummary")).toEqual(expect.arrayContaining(["lineCount", "itemCount"]));
    expect(props("CreateSaleInput")).toContain("approvalToken");
    expect(schemas.CreateApprovalInput.properties.action.enum).toEqual(
      expect.arrayContaining(["sale:refund", "sale:void", "sale:refund_override", "sale:discount", "sale:price_override"])
    );
    expect(res.body.tags.map((t: { name: string }) => t.name)).toContain("Sale Returns");
  });
});

describe("routes", () => {
  it("the 4d-2 list is mounted and needs a signed-in user", async () => {
    expect((await request.get("/api/v1/returns")).status).toBe(401);
  });
});

describe("permissions", () => {
  it("adds sale:refund_override, seeded to store managers and org admins only", async () => {
    expect(PERMISSION_CATALOG.map((p) => p.key)).toContain("sale:refund_override");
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
    expect(await perms("store_manager")).toEqual(expect.arrayContaining(["sale:refund", "sale:void", "sale:refund_override"]));
    expect(await perms("org_admin")).toContain("sale:refund_override");
    expect(await perms("accountant")).not.toContain("sale:refund_override");
    const cashier = await perms("cashier");
    for (const key of ["sale:refund", "sale:void", "sale:refund_override"]) expect(cashier).not.toContain(key);
  });
});
