/**
 * Purpose: Shift Close Report Validators (contract preview).
 *
 * When a shift closes (by its cashier, or force-closed by a manager) the server builds one report
 * for it in the same request, from its own data: the shift's sales, refunds and cash, the top
 * sellers, a comparison with the same register a week earlier, and the store's stock-outs, items
 * below their reorder point and late purchase orders at that moment. A fixed template, no AI model:
 * every figure comes from the data, and a line is left out when there is nothing to report.
 *
 * The report is a snapshot: it never changes after the close (a return the next day does not
 * rewrite yesterday's report). One report per shift.
 *
 * Who reads it: the shift's own cashier (their report, without the store alerts), and anyone with
 * `shift:read` at the store (everything, with read/unread). Delivery in v1 is in-app only; email
 * and WhatsApp come later with the organization's on/off and threshold settings.
 */

import "../config/openapi.registry"; // must load first: enables .openapi() on Zod
import { z } from "zod";
import { objectIdField } from "./product.validator";

/** How many top sellers a report keeps. */
export const SHIFT_REPORT_TOP_ITEMS = 5;
/** How many items each store alert lists (the count is always the full number). */
export const SHIFT_REPORT_ALERT_ITEMS = 10;
/** The week-earlier shift must have opened within this many minutes of the same time of day. */
export const SHIFT_REPORT_COMPARE_WINDOW_MINUTES = 120;

const dateOnly = (example: string, description: string) =>
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, { message: "Use a date in the form YYYY-MM-DD." })
    .optional()
    .openapi({ description, example });

export const listShiftReportsQuerySchema = z.object({
  registerId: objectIdField("registerId", "665f1c2e8a4b3c0012ab4200").optional(),
  cashierId: objectIdField("cashierId", "665f1c2e8a4b3c0012ab1100").optional().openapi({
    description: "The shift's cashier. Names for a filter: GET /stores/{storeId}/cashiers.",
  }),
  varianceStatus: z.enum(["balanced", "over", "short"]).optional().openapi({ description: "Cash result at close.", example: "short" }),
  unread: z.enum(["true", "false"]).optional().openapi({ description: "`true`: only reports the caller has not marked read.", example: "true" }),
  from: dateOnly("2026-12-01", "Shifts that opened on or after this date (the store's local day)."),
  to: dateOnly("2026-12-14", "Shifts that opened on or before this date (inclusive)."),
  page: z.number().int().optional().openapi({ description: "1-based page number (default 1).", example: 1 }),
  limit: z.number().int().optional().openapi({ description: "Page size (default 20, max 100).", example: 20 }),
});

export const listOrganizationShiftReportsQuerySchema = listShiftReportsQuerySchema.extend({
  storeId: objectIdField("storeId", "665f1c2e8a4b3c0012ab3400").optional().openapi({
    description: "Only this store. Omit for every store where the caller holds `shift:read`. A store the caller cannot access is `403`.",
  }),
});

export const markAllShiftReportsReadQuerySchema = z.object({
  storeId: objectIdField("storeId", "665f1c2e8a4b3c0012ab3400").optional().openapi({
    description: "Only this store's reports. Omit for every report the caller can see.",
  }),
});
