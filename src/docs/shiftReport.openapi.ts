/**
 * Purpose: Swagger for shift close reports, contract preview for frontend sign-off. The routes
 * answer 404 until the implementation ships.
 */
import { registry, z } from "../config/openapi.registry";
import {
  listOrganizationShiftReportsQuerySchema,
  listShiftReportsQuerySchema,
  markAllShiftReportsReadQuerySchema,
} from "../validators/shiftReport.validator";
import { ShiftReportDataSchema, ShiftReportListDataSchema, ShiftReportReadAllDataSchema, successEnvelope } from "../validators/responses";
import { API, errorResponse, json, server500, TENANT_AUTH_401, validation400 } from "./common";

const security = [{ tenantBearerAuth: [] }];
const tags = ["Shift Reports"];
const storeBase = `${API}/stores/{storeId}`;

export const SHIFT_REPORT_PREVIEW =
  "**Contract preview (shift close reports):** documented for frontend sign-off; the route answers 404 until the implementation ships.";

const storeIdParam = z.object({
  storeId: z.string().openapi({ description: "Store ID (24-char hex ObjectId).", example: "665f1c2e8a4b3c0012ab3400" }),
});
const shiftParams = storeIdParam.extend({
  shiftId: z.string().openapi({ description: "Shift ID (24-char hex ObjectId). A malformed ID returns 400.", example: "665f1c2e8a4b3c0012ab4500" }),
});
const reportParams = storeIdParam.extend({
  reportId: z.string().openapi({ description: "Report ID (24-char hex ObjectId).", example: "665f1c2e8a4b3c0012ab7100" }),
});

const HOW_BUILT = [
  "**How a report is made:** the server builds it when the shift closes (`POST .../shifts/{shiftId}/close`, by the cashier or a manager's force close), in the same transaction, from its own data. The till sends nothing extra. The closed shift's `reportId` points at it. One report per shift; it never changes afterwards (a return tomorrow does not rewrite today's report).",
  "",
  "**Where each part comes from:**",
  "- `sales`, `topItems`: the sales rung on this shift (voided ones included, like the shift's `totalSales`).",
  "- `refunds`: the returns and voids processed on this shift, whatever shift their sale was on.",
  "- `netSales`, `netByMethod`, `cash`: the shift's own figures at close.",
  "- `comparison`: the same register on the same weekday a week earlier, the closed shift that opened nearest the same time of day within 2 hours; null when there is none.",
  "- `storeAlerts`: the store at the moment of the close: items out of stock, items at or below their reorder point, and purchase orders past their expected date.",
  "- `text`: the fixed template (no AI model) filled from those figures, for sharing. A line is left out when there is nothing to report.",
].join("\n");

const WHO_ONE =
  "**Who:** the shift's own cashier (their own report, with `storeAlerts: null` and empty `text.store`), or anyone with `shift:read` at the store (everything).";

const WHO_LIST =
  "**Who:** `shift:read` at the store. Org admins, store managers and accountants hold it by default; cashiers do not. These are the people the report is for: it shows as unread for each of them until they mark it read.";

const store403 = errorResponse("No access to the store, or not allowed to read this report.", "Access Denied: insufficient permissions.", 403);

registry.registerPath({
  method: "get",
  path: `${storeBase}/shifts/{shiftId}/report`,
  tags,
  summary: "Get a shift's close report (close screen, PDF, sharing)",
  description: [SHIFT_REPORT_PREVIEW, "", WHO_ONE, "", "What the till shows right after closing: call it with the closed shift's id.", "", HOW_BUILT].join("\n"),
  security,
  request: { params: shiftParams },
  responses: {
    200: { description: "The report.", content: json(successEnvelope("ShiftReportResponse", ShiftReportDataSchema, "Shift report fetched successfully.")) },
    400: validation400,
    401: TENANT_AUTH_401,
    403: store403,
    404: errorResponse(
      "`SHIFT_NOT_FOUND`: no such shift in this store. `SHIFT_REPORT_NOT_FOUND`: the shift closed before reports existed.",
      "Shift not found.",
      404,
      "SHIFT_NOT_FOUND"
    ),
    409: errorResponse("`SHIFT_NOT_CLOSED`: the shift is still running; its report is made when it closes.", "This shift is still open.", 409, "SHIFT_NOT_CLOSED"),
    500: server500,
  },
});

registry.registerPath({
  method: "get",
  path: `${storeBase}/shift-reports`,
  tags,
  summary: "List a store's shift reports",
  description: [SHIFT_REPORT_PREVIEW, "", WHO_LIST, "", "Newest closed first, with `unreadCount` for the badge."].join("\n"),
  security,
  request: { params: storeIdParam, query: listShiftReportsQuerySchema },
  responses: {
    200: { description: "One page.", content: json(successEnvelope("ShiftReportListResponse", ShiftReportListDataSchema, "Shift reports fetched successfully.")) },
    400: validation400,
    401: TENANT_AUTH_401,
    403: errorResponse("No `shift:read` at the store.", "Access Denied: insufficient permissions.", 403),
    500: server500,
  },
});

registry.registerPath({
  method: "get",
  path: `${storeBase}/shift-reports/{reportId}`,
  tags,
  summary: "Get a shift report",
  description: [SHIFT_REPORT_PREVIEW, "", WHO_ONE, "", "The same document as `GET .../shifts/{shiftId}/report`, by its own id (from the list). Reading does not mark it read."].join("\n"),
  security,
  request: { params: reportParams },
  responses: {
    200: { description: "The report.", content: json(successEnvelope("ShiftReportByIdResponse", ShiftReportDataSchema, "Shift report fetched successfully.")) },
    400: validation400,
    401: TENANT_AUTH_401,
    403: store403,
    404: errorResponse("Not a report of this store.", "Shift report not found.", 404, "SHIFT_REPORT_NOT_FOUND"),
    500: server500,
  },
});

registry.registerPath({
  method: "post",
  path: `${storeBase}/shift-reports/{reportId}/read`,
  tags,
  summary: "Mark a shift report read",
  description: [SHIFT_REPORT_PREVIEW, "", WHO_LIST, "", "For the caller only. Marking it again changes nothing (still 200)."].join("\n"),
  security,
  request: { params: reportParams },
  responses: {
    200: { description: "The report, now `read: true`.", content: json(successEnvelope("ShiftReportReadResponse", ShiftReportDataSchema, "Shift report marked read.")) },
    400: validation400,
    401: TENANT_AUTH_401,
    403: errorResponse("No `shift:read` at the store.", "Access Denied: insufficient permissions.", 403),
    404: errorResponse("Not a report of this store.", "Shift report not found.", 404, "SHIFT_REPORT_NOT_FOUND"),
    500: server500,
  },
});

registry.registerPath({
  method: "get",
  path: `${API}/shift-reports`,
  tags,
  summary: "List shift reports across stores",
  description: [
    SHIFT_REPORT_PREVIEW,
    "",
    "**Who:** `shift:read` in at least one store; lists the stores where the caller holds it. A `storeId` the caller cannot access is `403`.",
    "",
    "Newest closed first, with `unreadCount` over the same stores.",
  ].join("\n"),
  security,
  request: { query: listOrganizationShiftReportsQuerySchema },
  responses: {
    200: {
      description: "One page.",
      content: json(successEnvelope("OrganizationShiftReportListResponse", ShiftReportListDataSchema, "Shift reports fetched successfully.")),
    },
    400: validation400,
    401: TENANT_AUTH_401,
    403: errorResponse("A `storeId` the caller cannot access, or no `shift:read` anywhere.", "Access Denied: insufficient permissions.", 403),
    500: server500,
  },
});

registry.registerPath({
  method: "post",
  path: `${API}/shift-reports/read-all`,
  tags,
  summary: "Mark every shift report read",
  description: [SHIFT_REPORT_PREVIEW, "", "**Who:** `shift:read`. Marks, for the caller, every report they can see (or one store's with `storeId`)."].join("\n"),
  security,
  request: { query: markAllShiftReportsReadQuerySchema },
  responses: {
    200: { description: "How many were newly marked.", content: json(successEnvelope("ShiftReportReadAllResponse", ShiftReportReadAllDataSchema, "Shift reports marked read.")) },
    400: validation400,
    401: TENANT_AUTH_401,
    403: errorResponse("A `storeId` the caller cannot access, or no `shift:read` anywhere.", "Access Denied: insufficient permissions.", 403),
    500: server500,
  },
});
