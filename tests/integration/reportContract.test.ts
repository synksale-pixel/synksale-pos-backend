/**
 * Purpose: Phase 4e reports contract: the routes, schemas and query rules as documented in Swagger.
 */

import { describe, expect, it } from "vitest";
import { request } from "../helpers/testApp";
import { dailyReportQuerySchema, salesReportQuerySchema, vatReportQuerySchema } from "../../src/validators/report.validator";

describe("OpenAPI document", () => {
  it("lists the report paths as previews, with their schemas", async () => {
    const res = await request.get("/api-docs.json");
    expect(res.status).toBe(200);
    for (const suffix of ["/stores/{storeId}/reports/daily", "/v1/reports/sales", "/v1/reports/vat"]) {
      const path = Object.keys(res.body.paths).find((x) => x.endsWith(suffix));
      expect(path, suffix).toBeDefined();
      expect(Object.keys(res.body.paths[path!])).toEqual(["get"]);
      expect(res.body.paths[path!].get.description).toContain("Contract preview (Phase 4e reports)");
    }
    const schemas = res.body.components.schemas;
    const props = (name: string) => Object.keys(schemas[name].properties);
    expect(props("DailyReport")).toEqual(
      expect.arrayContaining(["final", "figures", "byPaymentMethod", "byTaxRate", "cash", "byHour", "topItems"])
    );
    expect(props("SalesReport")).toEqual(
      expect.arrayContaining(["figures", "byPaymentMethod", "byDay", "byHour", "byStore", "byCashier", "items"])
    );
    expect(props("VatRegistration")).toEqual(
      expect.arrayContaining(["taxRegistrationNumber", "sales", "creditNotes", "net", "byInvoiceType", "byTaxRate", "byHsn"])
    );
    expect(props("VatReport")).toEqual(expect.arrayContaining(["registrations", "plain"]));
    expect(res.body.tags.map((t: { name: string }) => t.name)).toContain("Reports");
  });
});

describe("query", () => {
  it("takes one real calendar day for the daily report", () => {
    expect(dailyReportQuerySchema.safeParse({}).success).toBe(true);
    expect(dailyReportQuerySchema.safeParse({ date: "2026-12-16" }).success).toBe(true);
    expect(dailyReportQuerySchema.safeParse({ date: "2026-02-30" }).success).toBe(false);
    expect(dailyReportQuerySchema.safeParse({ date: "16-12-2026" }).success).toBe(false);
  });

  it.each([
    ["sales", salesReportQuerySchema],
    ["vat", vatReportQuerySchema],
  ])("checks the %s report's range", (_name, schema) => {
    const ok = (query: object) => schema.safeParse(query).success;
    expect(ok({})).toBe(true);
    expect(ok({ from: "2026-12-16", to: "2026-12-16" })).toBe(true);
    expect(ok({ from: "2028-01-01", to: "2028-12-31" })).toBe(true); // 366 days
    expect(ok({ from: "2026-01-01", to: "2027-01-02" })).toBe(false); // 367 days
    expect(ok({ from: "2026-12-16", to: "2026-12-15" })).toBe(false);
    expect(ok({ from: "2026-12-16" })).toBe(false);
    expect(ok({ to: "2026-12-16" })).toBe(false);
    expect(ok({ storeId: "nope" })).toBe(false);
  });
});
