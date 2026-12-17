/**
 * Purpose: Report Validators (Phase 4e): the daily (Z) report, the sales report over a date range,
 * and the VAT summary.
 *
 * Nothing is stored: each report is summed on request from the sales, credit notes and shifts,
 * which never change once made. A credit note belongs to the day it was processed, not the day of
 * its sale, so a past day's figures do not move when an item comes back later.
 *
 * Dates are calendar days in each store's own timezone (`Sale.date`, `SaleReturn.date`,
 * `Shift.date`). Unlike the list filters, a bad date is refused: a report that quietly ignored it
 * would show figures for the wrong days.
 */

import "../config/openapi.registry"; // must load first: enables .openapi() on Zod
import { z } from "zod";
import { dateField } from "./bill.validator";
import { objectIdField } from "./product.validator";

/** Best sellers on the daily report. */
export const DAILY_REPORT_TOP_ITEMS = 10;
/** Item rows on the sales report (the count is always the full number). */
export const SALES_REPORT_ITEMS = 50;
/** The longest range a report covers, both days included (a leap year). */
export const REPORT_MAX_DAYS = 366;

const DAY = 24 * 60 * 60 * 1000;

export const dailyReportQuerySchema = z.object({
  date: dateField("date").optional().openapi({
    description: "The store's local day (YYYY-MM-DD). Default: today in the store's timezone. A future day is `400`.",
    example: "2026-12-16",
  }),
});

/** Documented shape; requests are checked with `reportRangeQuerySchema`'s refinements. */
const rangeFields = {
  from: dateField("from").optional().openapi({
    description: "First day (YYYY-MM-DD), in each store's local time. Send `from` and `to` together; default: today in the organization's timezone.",
    example: "2026-12-01",
  }),
  to: dateField("to").optional().openapi({
    description: `Last day, included. Not before \`from\`, at most ${REPORT_MAX_DAYS} days in all.`,
    example: "2026-12-16",
  }),
};

function checkRange(query: { from?: string; to?: string }, ctx: z.RefinementCtx) {
  const refuse = (field: "from" | "to", message: string) => ctx.addIssue({ code: "custom", path: [field], message });
  if (!query.from && !query.to) return;
  if (!query.from) return refuse("from", "Send from and to together.");
  if (!query.to) return refuse("to", "Send from and to together.");
  const days = (Date.parse(query.to) - Date.parse(query.from)) / DAY + 1;
  if (days < 1) return refuse("to", "to cannot be before from.");
  if (days > REPORT_MAX_DAYS) refuse("to", `A report covers at most ${REPORT_MAX_DAYS} days.`);
}

export const salesReportQueryShape = z.object({
  ...rangeFields,
  storeId: objectIdField("storeId", "665f1c2e8a4b3c0012ab3400").optional().openapi({
    description: "Only this store. Omit for every store where the caller may see reports. A store the caller cannot access is `403`.",
  }),
  cashierId: objectIdField("cashierId", "665f1c2e8a4b3c0012ab1100").optional().openapi({
    description: "Only this cashier's sales, and the returns and voids they processed. Names for a filter: GET /cashiers.",
  }),
});
export const salesReportQuerySchema = salesReportQueryShape.superRefine(checkRange);

export const vatReportQueryShape = z.object({
  ...rangeFields,
  storeId: objectIdField("storeId", "665f1c2e8a4b3c0012ab3400").optional().openapi({
    description: "Only this store. Omit for every store.",
  }),
});
export const vatReportQuerySchema = vatReportQueryShape.superRefine(checkRange);
