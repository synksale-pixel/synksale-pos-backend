/**
 * Purpose: Sale Return, Void and Approval Validators (Phase 4d).
 *
 * A return gives back some or all of a sale's items against the receipt; a void cancels a whole
 * sale while its shift is still open. Both are their own documents (a credit note, numbered
 * `{invoicePrefix}-{YY}-R000045`); the sale itself is never edited, only its returned quantities
 * and refunded amount go up.
 *
 * Rules from the Phase 4 decisions (3, 10), the 20-Nov note and the loyalty handoff:
 * - receipt required, same store; the refund goes back to the sale's own tenders, cash only if
 *   the sale took cash, unless `sale:refund_override`;
 * - returns need `sale:refund`, voids `sale:void`. Cashiers hold neither by default: a manager
 *   approves at the till (POST /stores/:storeId/approvals) and the till sends `approvalToken`;
 * - a void only within the sale's own shift while it is open, and only before any return;
 * - the server works out every refund figure from the sale (pro rata per line), never the till;
 * - loyalty: earned points taken back and used points given back in proportion to the refund;
 * - every return and void carries the processing cashier's own open shift; Idempotency-Key required.
 */

import "../config/openapi.registry"; // must load first: enables .openapi() on Zod
import { z } from "zod";
import { SALE_PAYMENT_METHODS } from "../config/currencies.config";
import { moneyField, objectIdField, positiveQuantityField } from "./product.validator";
import { SALE_MAX_LINES, SALE_MAX_PAYMENTS } from "./sale.validator";

export const RETURN_KINDS = ["return", "void"] as const;
export const RETURN_REASONS = ["defective", "damaged", "wrong_item", "changed_mind", "cashier_error", "customer_cancelled", "other"] as const;
/** What a manager can approve at the till: returns and voids (4d), discounts and price changes at checkout. */
export const APPROVAL_ACTIONS = ["sale:refund", "sale:void", "sale:refund_override", "sale:discount", "sale:price_override"] as const;
export type ApprovalAction = (typeof APPROVAL_ACTIONS)[number];
/**
 * What an approval for each action covers: an override also covers the plain action, so one
 * manager approval is enough for a cashier who holds neither.
 */
export const APPROVAL_COVERS: Record<ApprovalAction, readonly string[]> = {
  "sale:refund": ["sale:refund"],
  "sale:void": ["sale:void"],
  "sale:refund_override": ["sale:refund_override", "sale:refund"],
  "sale:discount": ["sale:discount"],
  "sale:price_override": ["sale:price_override", "sale:discount"],
};
/** Why an approval token was refused (`APPROVAL_INVALID`, `errors[0].meta.reason`). */
export const APPROVAL_INVALID_REASONS = ["not_found", "expired", "used", "wrong_store", "wrong_action"] as const;
/** How long an approval token stays usable. */
export const APPROVAL_TTL_SECONDS = 120;

const isPositive = (value: string) => Number(value) > 0;

const reasonField = z
  .enum(RETURN_REASONS, { message: `reason must be one of: ${RETURN_REASONS.join(", ")}.` })
  .openapi({ description: "Why, for reports. `other` needs a `note`.", example: "defective" });

const noteField = z
  .string()
  .trim()
  .min(1, { message: "Cannot be empty. Leave it out instead." })
  .max(500, { message: "Must be at most 500 characters long." })
  .optional()
  .openapi({ example: "Seal broken on opening." });

const approvalTokenField = z
  .string()
  .min(1)
  .max(2000)
  .optional()
  .openapi({
    description:
      "From POST /stores/{storeId}/approvals, when the caller lacks the permission this needs. Single use, for this store, valid 2 minutes. Ignored (and not used up) when the caller holds the permission themselves. A `sale:refund_override` approval also covers `sale:refund`.",
    example: "apv_8f3c1a…",
  });

const requireNoteForOther = (value: { reason: string; note?: string }, ctx: z.RefinementCtx) => {
  if (value.reason === "other" && !value.note) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["note"], message: "Add a note when the reason is other." });
  }
};

// ---------- Approval ----------

export const createApprovalSchema = z
  .object({
    email: z.string().trim().toLowerCase().email({ message: "Enter the approver's email address." }).openapi({ example: "maryam@alnoor.bh" }),
    password: z.string().min(1, { message: "Enter the approver's password." }).max(200).openapi({ example: "••••••••" }),
    action: z
      .enum(APPROVAL_ACTIONS, { message: `action must be one of: ${APPROVAL_ACTIONS.join(", ")}.` })
      .openapi({
        description:
          "The permission being approved; the approver must hold it at this store. `sale:refund`, `sale:void`, `sale:refund_override` for returns and voids; `sale:discount`, `sale:price_override` at checkout. `sale:refund_override` also covers `sale:refund`, and `sale:price_override` also covers `sale:discount`, so one approval is always enough.",
        example: "sale:refund",
      }),
  })
  .strict({ message: "Unknown field. An approval has only email, password and action." })
  .openapi("CreateApprovalInput");

// ---------- Return ----------

export const saleReturnLineSchema = z
  .object({
    saleLineId: objectIdField("saleLineId", "665f1c2e8a4b3c0012ab5201").openapi({
      description: "The sale line (`lines[].id` on the sale). Each line at most once per return.",
    }),
    quantity: positiveQuantityField(
      "How many to return: greater than zero and at most the line's `quantity` − `returnedQuantity`. Whole numbers for counted units.",
      1
    ),
    restock: z.boolean().optional().openapi({
      description: "Whether the item goes back on the shelf (stock up at this store). Default true; false for damaged goods. Ignored for items that do not track stock.",
      example: true,
    }),
  })
  .strict({ message: "Unknown field. A return line has only saleLineId, quantity and restock." })
  .openapi("SaleReturnLineInput");

export const saleRefundSchema = z
  .object({
    method: z
      .enum(SALE_PAYMENT_METHODS, { message: `method must be one of: ${SALE_PAYMENT_METHODS.join(", ")}.` })
      .openapi({ example: "card" }),
    amount: moneyField("What goes back by this method. Greater than zero.", "2.750").refine(isPositive, {
      message: "amount must be greater than zero.",
    }),
    reference: z.string().trim().min(1).max(100).optional().openapi({ description: "Card refund or transfer reference. Not for cash.", example: "RFND 0091" }),
  })
  .strict({ message: "Unknown field. A refund has only method, amount and reference." })
  .superRefine((refund, ctx) => {
    if (refund.method === "cash" && refund.reference !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["reference"], message: "A cash refund has no reference." });
    }
  })
  .openapi("SaleRefundInput");

export const createSaleReturnSchema = z
  .object({
    shiftId: objectIdField("shiftId", "665f1c2e8a4b3c0012ab4501").openapi({
      description: "The caller's own open shift in this store: cash refunds come out of its drawer. Need not be the sale's shift.",
    }),
    lines: z
      .array(saleReturnLineSchema)
      .min(1, { message: "A return needs at least one line." })
      .max(SALE_MAX_LINES, { message: `A return can have at most ${SALE_MAX_LINES} lines.` })
      .superRefine((lines, ctx) => {
        const seen = new Set<string>();
        lines.forEach((line, index) => {
          const key = line.saleLineId.toLowerCase();
          if (seen.has(key)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [index, "saleLineId"], message: "Each sale line at most once." });
          seen.add(key);
        });
      }),
    refunds: z
      .array(saleRefundSchema)
      .min(1)
      .max(SALE_MAX_PAYMENTS)
      .superRefine((refunds, ctx) => {
        const methods = refunds.map((r) => r.method);
        if (new Set(methods).size !== methods.length) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Each method at most once." });
      })
      .optional()
      .openapi({
        description:
          "How the money goes back. Omit to let the server split it over the sale's own tenders (non-cash first, then cash). When sent, it must add up to the refund (`409 REFUND_TOTAL_MISMATCH` gives the amount), and each method must be one the sale was paid with, up to what is left of it, unless `sale:refund_override`.",
      }),
    reason: reasonField,
    note: noteField,
    approvalToken: approvalTokenField,
  })
  .strict({ message: "Unknown field. A return has only shiftId, lines, refunds, reason, note and approvalToken." })
  .superRefine(requireNoteForOther)
  .openapi("CreateSaleReturnInput");

// ---------- Void ----------

export const voidSaleSchema = z
  .object({
    reason: reasonField,
    note: noteField,
    approvalToken: approvalTokenField,
  })
  .strict({ message: "Unknown field. A void has only reason, note and approvalToken." })
  .superRefine(requireNoteForOther)
  .openapi("VoidSaleInput");

// ---------- Lists ----------

const dateOnly = (example: string, description: string) =>
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, { message: "Use a date in the form YYYY-MM-DD." })
    .optional()
    .openapi({ description, example });

export const listSaleReturnsQuerySchema = z.object({
  kind: z.enum(RETURN_KINDS).optional().openapi({ description: "Only returns or only voids. Omit for both.", example: "return" }),
  saleId: objectIdField("saleId", "665f1c2e8a4b3c0012ab5100").optional().openapi({ description: "The returns of one sale." }),
  shiftId: objectIdField("shiftId", "665f1c2e8a4b3c0012ab4501").optional().openapi({ description: "Processed on this shift." }),
  cashierId: objectIdField("cashierId", "665f1c2e8a4b3c0012ab1100").optional().openapi({
    description: "Processed by this cashier. Ignored for callers without `sale:read`, who see only their own.",
  }),
  customerId: objectIdField("customerId", "665f1c2e8a4b3c0012ab4300").optional(),
  reason: z.enum(RETURN_REASONS).optional().openapi({ example: "defective" }),
  refundMethod: z.enum(SALE_PAYMENT_METHODS).optional().openapi({ description: "With a refund by this method.", example: "cash" }),
  q: z.string().optional().openapi({
    description: "Case-insensitive, literal: the credit note number, the sale number, the customer's name or phone, or a line's item name or sku. First 100 characters.",
    example: "SEEF-26-R000045",
  }),
  minAmount: z.string().optional().openapi({
    description: "Documents whose `amountRefunded` is at least this (inclusive), at the currency's decimals. Errors: `INVALID_AMOUNT`, `TOO_MANY_DECIMALS`. (4d-3)",
    example: "5.000",
  }),
  maxAmount: z.string().optional().openapi({
    description: "Documents whose `amountRefunded` is at most this (inclusive). Less than `minAmount` is `400` on `maxAmount`. (4d-3)",
    example: "50.000",
  }),
  from: dateOnly("2026-12-01", "Processed on or after this date (the store's local day)."),
  to: dateOnly("2026-12-09", "Processed on or before this date (inclusive)."),
  page: z.number().int().optional().openapi({ description: "1-based page number (default 1).", example: 1 }),
  limit: z.number().int().optional().openapi({ description: "Page size (default 20, max 100).", example: 20 }),
});

export const listOrganizationSaleReturnsQuerySchema = listSaleReturnsQuerySchema.extend({
  storeId: objectIdField("storeId", "665f1c2e8a4b3c0012ab3400").optional().openapi({
    description: "Only this store. Omit for every store the caller can access. A store the caller cannot access is `403`.",
  }),
});

export type CreateApprovalInput = z.infer<typeof createApprovalSchema>;
export type CreateSaleReturnInput = z.infer<typeof createSaleReturnSchema>;
export type VoidSaleInput = z.infer<typeof voidSaleSchema>;
