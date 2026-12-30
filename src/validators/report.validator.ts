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
import { SALE_PAYMENT_METHODS } from "../config/currencies.config";
import { objectIdField } from "./product.validator";

/** Best sellers on the daily report. */
export const DAILY_REPORT_TOP_ITEMS = 10;
/** Best sellers on the sales report; every item is on GET /reports/sales/items. */
export const SALES_REPORT_TOP_ITEMS = 10;
/** Page size of GET /reports/sales/items: default and most (a CSV export pages through). */
export const REPORT_ITEMS_DEFAULT_LIMIT = 50;
export const REPORT_ITEMS_MAX_LIMIT = 500;
/** Orders for GET /reports/sales/items. `name` defaults to ascending, the others to descending. */
export const REPORT_ITEM_SORTS = ["net", "total", "quantity", "returnedQuantity", "name"] as const;
export type ReportItemSort = (typeof REPORT_ITEM_SORTS)[number];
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
  paymentMethod: z
    .enum(SALE_PAYMENT_METHODS, { errorMap: () => ({ message: `paymentMethod must be one of: ${SALE_PAYMENT_METHODS.join(", ")}.` }) })
    .optional()
    .openapi({
      description:
        "Only sales paid wholly or partly by this method, and the returns and voids refunded wholly or partly by it. Each counts in full, so a sale split over cash and card is in both filters, and `byPaymentMethod` still shows its other method. For the money taken by one method, use `byPaymentMethod` without this filter.",
      example: "wallet",
    }),
});
export const salesReportQuerySchema = salesReportQueryShape.superRefine(checkRange);

/** GET /reports/sales/items: the sales report's filters, plus item filters, paging and order. */
export const salesReportItemsQueryShape = salesReportQueryShape.extend({
  search: z.string().trim().max(100, { message: "search must be at most 100 characters." }).optional().openapi({
    description: "Items whose name or SKU contains this text, upper or lower case. Both as on the latest sale line in the period.",
    example: "basmati",
  }),
  categoryId: z
    .union([z.literal("none"), objectIdField("categoryId", "665f1c2e8a4b3c0012ab1a00")])
    .optional()
    .openapi({
      description:
        "Items in this category now, including its subcategories unless includeSubcategories=false (which matches the report's `byCategory` row). Use `none` for items without a category.",
      example: "665f1c2e8a4b3c0012ab1a00",
    }),
  includeSubcategories: z
    .enum(["true", "false"], { errorMap: () => ({ message: "includeSubcategories must be true or false." }) })
    .optional()
    .openapi({ description: "With categoryId: also items in its subcategories. Default true." }),
  sort: z.enum(REPORT_ITEM_SORTS, { errorMap: () => ({ message: `sort must be one of: ${REPORT_ITEM_SORTS.join(", ")}.` }) }).optional().openapi({
    description: "Default `net` (highest first, as an ABC / Pareto split needs). Ties are broken by variant, so pages never overlap.",
    example: "net",
  }),
  order: z.enum(["asc", "desc"], { errorMap: () => ({ message: "order must be asc or desc." }) }).optional().openapi({
    description: "Default `desc`, or `asc` for `sort=name`.",
    example: "desc",
  }),
  page: z.coerce.number().int().min(1, { message: "page must be 1 or more." }).optional().openapi({ description: "1-based (default 1).", example: 1 }),
  limit: z.coerce
    .number()
    .int()
    .min(1, { message: "limit must be 1 or more." })
    .max(REPORT_ITEMS_MAX_LIMIT, { message: `limit must be at most ${REPORT_ITEMS_MAX_LIMIT}.` })
    .optional()
    .openapi({ description: `Page size (default ${REPORT_ITEMS_DEFAULT_LIMIT}, at most ${REPORT_ITEMS_MAX_LIMIT}).`, example: REPORT_ITEMS_DEFAULT_LIMIT }),
});
export const salesReportItemsQuerySchema = salesReportItemsQueryShape.superRefine(checkRange);

export const vatReportQueryShape = z.object({
  ...rangeFields,
  storeId: objectIdField("storeId", "665f1c2e8a4b3c0012ab3400").optional().openapi({
    description: "Only this store. Omit for every store.",
  }),
});
export const vatReportQuerySchema = vatReportQueryShape.superRefine(checkRange);
