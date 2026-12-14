/**
 * Purpose: Shift close report contract: the report routes are documented in Swagger and answer 404
 * until the implementation ships; the closed shift documents `reportId`.
 */

import { describe, expect, it } from "vitest";
import { request } from "../helpers/testApp";
import { listShiftReportsQuerySchema } from "../../src/validators/shiftReport.validator";

describe("OpenAPI document", () => {
  it("lists the shift report paths, schemas and previews", async () => {
    const res = await request.get("/api-docs.json");
    expect(res.status).toBe(200);
    const paths = Object.keys(res.body.paths);
    const pathFor = (suffix: string) => {
      const path = paths.find((x) => x.endsWith(suffix));
      expect(path, suffix).toBeDefined();
      return res.body.paths[path!];
    };
    expect(Object.keys(pathFor("/stores/{storeId}/shifts/{shiftId}/report"))).toEqual(["get"]);
    expect(Object.keys(pathFor("/stores/{storeId}/shift-reports"))).toEqual(["get"]);
    expect(Object.keys(pathFor("/stores/{storeId}/shift-reports/{reportId}"))).toEqual(["get"]);
    expect(Object.keys(pathFor("/stores/{storeId}/shift-reports/{reportId}/read"))).toEqual(["post"]);
    expect(Object.keys(pathFor("/v1/shift-reports"))).toEqual(["get"]);
    expect(Object.keys(pathFor("/v1/shift-reports/read-all"))).toEqual(["post"]);
    expect(pathFor("/stores/{storeId}/shifts/{shiftId}/report").get.description).toContain("Contract preview (shift close reports)");

    const schemas = res.body.components.schemas;
    expect(Object.keys(schemas)).toEqual(
      expect.arrayContaining([
        "ShiftReport",
        "ShiftReportSummary",
        "ShiftReportData",
        "ShiftReportListData",
        "ShiftReportReadAllData",
        "ShiftReportSales",
        "ShiftReportRefunds",
        "ShiftReportCash",
        "ShiftReportTopItem",
        "ShiftReportComparison",
        "ShiftReportStoreAlerts",
        "ShiftReportText",
      ])
    );
    const props = (name: string) => Object.keys(schemas[name].properties ?? {});
    expect(props("ShiftReport")).toEqual(
      expect.arrayContaining([
        "shiftId",
        "sequence",
        "sales",
        "refunds",
        "netSales",
        "netByMethod",
        "cash",
        "topItems",
        "comparison",
        "storeAlerts",
        "text",
        "read",
      ])
    );
    expect(props("ShiftReportStoreAlerts").sort()).toEqual(["belowReorderPoint", "latePurchaseOrders", "outOfStock"]);
    expect(props("ShiftReportListData").sort()).toEqual(["pagination", "shiftReports", "unreadCount"]);
    expect(props("Shift")).toContain("reportId");
    expect(res.body.tags.map((t: { name: string }) => t.name)).toContain("Shift Reports");
  });
});

describe("routes", () => {
  it("answer 404 until the implementation", async () => {
    expect((await request.get("/api/v1/shift-reports")).status).toBe(404);
  });
});

describe("list query", () => {
  it("accepts the filters and refuses bad ones", () => {
    expect(listShiftReportsQuerySchema.safeParse({ varianceStatus: "short", unread: "true", from: "2026-12-01" }).success).toBe(true);
    expect(listShiftReportsQuerySchema.safeParse({ varianceStatus: "nope" }).success).toBe(false);
    expect(listShiftReportsQuerySchema.safeParse({ from: "1-12-2026" }).success).toBe(false);
  });
});
