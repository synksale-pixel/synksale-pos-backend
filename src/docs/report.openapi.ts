/**
 * Purpose: Swagger for reports (Phase 4e), contract preview for frontend sign-off. The routes
 * answer 404 until the implementation ships.
 */
import { registry } from "../config/openapi.registry";
import { z } from "zod";
import { dailyReportQuerySchema, salesReportQueryShape, vatReportQueryShape } from "../validators/report.validator";
import { DailyReportDataSchema, SalesReportDataSchema, successEnvelope, VatReportDataSchema } from "../validators/responses";
import { API, errorResponse, json, server500, TENANT_AUTH_401, validation400 } from "./common";

const security = [{ tenantBearerAuth: [] }];
const tags = ["Reports"];

export const REPORT_PREVIEW =
  "**Contract preview (Phase 4e reports):** documented for frontend sign-off; the route answers 404 until the implementation ships.";

const HOW_COUNTED = [
  "**How it is counted:**",
  "- A sale is on the local day it was rung up. A return or void is on the day it was processed, whenever the sale was made, so a past day does not change when an item comes back later.",
  "- Voids are shown on their own. The voided sale stays in `sales` and its void is taken off again, as on shifts and shift reports.",
  "- Totals include VAT and leave out cash rounding, which has its own figure.",
  "- Summed on request from the saved documents; nothing is stored.",
].join("\n");

registry.registerPath({
  method: "get",
  path: `${API}/stores/{storeId}/reports/daily`,
  tags,
  summary: "Get a store's daily (Z) report",
  description: [
    REPORT_PREVIEW,
    "",
    "**Who:** `report:view_store` **and** `sale:read` at the store (org admins, store managers and accountants by default). A cashier holds `report:view_store` but not `sale:read`, and gets `403`: the store's cash takings would give away the expected cash before their blind close. Their own figures are on `GET /stores/{storeId}/shifts` and their shift report. `cash` also needs `shift:read`.",
    "",
    "Today's report is live and `final: false`. A deactivated store's reports stay readable.",
    "",
    HOW_COUNTED,
  ].join("\n"),
  security,
  request: {
    params: z.object({
      storeId: z.string().openapi({ description: "Store ID (24-char hex ObjectId).", example: "665f1c2e8a4b3c0012ab3400" }),
    }),
    query: dailyReportQuerySchema,
  },
  responses: {
    200: { description: "The report; all zeros for a day without sales.", content: json(successEnvelope("DailyReportResponse", DailyReportDataSchema, "Daily report fetched successfully.")) },
    400: validation400,
    401: TENANT_AUTH_401,
    403: errorResponse("No access to the store, or `report:view_store` / `sale:read` missing there.", "Access Denied: insufficient permissions.", 403),
    500: server500,
  },
});

registry.registerPath({
  method: "get",
  path: `${API}/reports/sales`,
  tags,
  summary: "Get the sales report for a date range",
  description: [
    REPORT_PREVIEW,
    "",
    "**Who:** `report:view_store` and `sale:read`, both at the same store, in at least one store; covers the stores where the caller holds both, or one with `storeId`.",
    "",
    "One call serves Sales Reports, Analytics and the dashboards: totals, payment methods, trend by day, by hour, by store, by cashier and by item. For a comparison with an earlier period, call it again with the earlier dates.",
    "",
    HOW_COUNTED,
  ].join("\n"),
  security,
  request: { query: salesReportQueryShape },
  responses: {
    200: { description: "The report.", content: json(successEnvelope("SalesReportResponse", SalesReportDataSchema, "Sales report fetched successfully.")) },
    400: validation400,
    401: TENANT_AUTH_401,
    403: errorResponse("A `storeId` the caller cannot access, or no store where they hold both permissions.", "Access Denied: insufficient permissions.", 403),
    500: server500,
  },
});

registry.registerPath({
  method: "get",
  path: `${API}/reports/vat`,
  tags,
  summary: "Get the VAT / GST summary for a period",
  description: [
    REPORT_PREVIEW,
    "",
    "**Who:** `report:view_org` (org admins and accountants by default).",
    "",
    "**Output VAT only:** the VAT on sales, less credit notes, per tax registration number. VAT on purchases is not included: vendor bills belong to the organization, not to a store or a registration number. These are figures for preparing a return, not a filing format (no GSTR-1 or ZATCA file).",
    "",
    "Amounts are the sums of the VAT on each invoice line, so they match the printed invoices to the last decimal. A credit note counts in the period it was issued.",
  ].join("\n"),
  security,
  request: { query: vatReportQueryShape },
  responses: {
    200: { description: "The summary.", content: json(successEnvelope("VatReportResponse", VatReportDataSchema, "VAT report fetched successfully.")) },
    400: validation400,
    401: TENANT_AUTH_401,
    403: errorResponse("No `report:view_org`, or a `storeId` the caller cannot access.", "Access Denied: insufficient permissions.", 403),
    500: server500,
  },
});
