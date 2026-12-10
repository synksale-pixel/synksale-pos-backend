/**
 * Purpose: Sale Validators (Phase 4c, contract).
 *
 * A sale is rung up on the caller's own open shift and is fully paid (decision 1). The server, not
 * the till, works out every figure: prices, discounts, loyalty points, VAT, totals, the invoice
 * type and number. The till sends what the cashier did; the response is the receipt.
 *
 * Rules from the Phase 4 decisions, the frontend reviews and the 7-Dec choices:
 * - the server's price wins: a line's `unitPrice` must equal the variant's current price, unless
 *   `priceOverride` is set by a cashier holding `sale:price_override` (else 409 PRICE_CHANGED);
 * - discounts are amounts (a line's and the cart's), need `sale:discount` and are capped by
 *   `settings.sales.maxDiscountPercent` (lifted by `sale:price_override`); the cart discount and
 *   the loyalty points' value are split across lines pro rata before VAT;
 * - VAT is worked out and rounded per line (half up), totals are sums of lines;
 * - cash rounding applies to the cash tender only; payments must cover the amount due exactly;
 * - stock never blocks a sale: it may go below zero and the response flags those lines;
 * - every sale carries `shiftId` and the shift's `registerId`; an `Idempotency-Key` is required.
 */

import "../config/openapi.registry"; // must load first: enables .openapi() on Zod
import { z } from "zod";
import { SALE_PAYMENT_METHODS } from "../config/currencies.config";
import { moneyField, objectIdField, positiveQuantityField } from "./product.validator";

export const INVOICE_TYPES = ["full", "simplified", "plain"] as const;
export const SALE_STATUSES = ["completed", "partially_returned", "returned", "voided"] as const;

/** Most lines one sale can carry. */
export const SALE_MAX_LINES = 200;
/** Most payment lines one sale can carry (split tender). */
export const SALE_MAX_PAYMENTS = 10;

const isPositive = (value: string) => Number(value) > 0;

const noteField = (max: number, example: string) =>
  z
    .string()
    .trim()
    .min(1, { message: "Cannot be empty. Leave it out instead." })
    .max(max, { message: `Must be at most ${max} characters long.` })
    .optional()
    .openapi({ example });

// ---------- Lines ----------

export const saleLineSchema = z
  .object({
    variantId: objectIdField("variantId", "665f1c2e8a4b3c0012ab2100").openapi({
      description: "The variant rung up (from the till lookup or item grid). Must be active. The same variant may appear on several lines.",
    }),
    quantity: positiveQuantityField(
      "Greater than zero. Whole numbers for units that are counted (pcs, box); up to 3 decimals for measured units (kg, l, m).",
      2
    ),
    unitPrice: moneyField(
      "The price the till showed for one unit, as entered on the product (VAT-inclusive when the organization's `pricesIncludeTax` is true). Must equal the variant's current selling price, unless `priceOverride` is true.",
      "1.250"
    ),
    priceOverride: z.boolean().optional().openapi({
      description: "True when the cashier changed the price. Needs `sale:price_override`; the line keeps both prices (`listPrice`, `unitPrice`).",
      example: false,
    }),
    discount: moneyField(
      "Discount on this line, as an amount off the line's total (unitPrice × quantity, rounded). Needs `sale:discount`. At most the line total.",
      "0.250"
    ).optional(),
    note: noteField(200, "No ice"),
  })
  .strict({ message: "Unknown field. A line has only variantId, quantity, unitPrice, priceOverride, discount and note." })
  .openapi("SaleLineInput");

// ---------- Payments ----------

export const salePaymentSchema = z
  .object({
    method: z
      .enum(SALE_PAYMENT_METHODS, { message: `method must be one of: ${SALE_PAYMENT_METHODS.join(", ")}.` })
      .openapi({ description: "One of the organization's enabled `paymentMethods`. `wallet` is labelled UPI in India.", example: "cash" }),
    amount: moneyField(
      "What this payment covers of the amount due. Greater than zero. For cash, the amount kept (not what was handed over).",
      "5.000"
    ).refine(isPositive, { message: "amount must be greater than zero." }),
    tendered: moneyField(
      "Cash only: what the customer handed over, at least `amount`. The response returns the change. Omit when exact.",
      "10.000"
    ).optional(),
    reference: noteField(100, "AUTH 004211").openapi({
      description: "Card approval code, wallet or transfer reference. Not for cash.",
    }),
  })
  .strict({ message: "Unknown field. A payment has only method, amount, tendered and reference." })
  .superRefine((payment, ctx) => {
    if (payment.method !== "cash" && payment.tendered !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["tendered"], message: "tendered is for cash payments only." });
    }
    if (payment.method === "cash" && payment.reference !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["reference"], message: "A cash payment has no reference." });
    }
    if (payment.tendered !== undefined && Number(payment.tendered) < Number(payment.amount)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["tendered"], message: "tendered cannot be less than amount." });
    }
  })
  .openapi("SalePaymentInput");

// ---------- The sale ----------

export const createSaleSchema = z
  .object({
    shiftId: objectIdField("shiftId", "665f1c2e8a4b3c0012ab4500").openapi({
      description: "The caller's own open shift in this store (from GET /shifts/current). The sale takes the shift's register.",
    }),
    registerId: objectIdField("registerId", "665f1c2e8a4b3c0012ab4200").optional().openapi({
      description: "Optional check: the register this till is set to. When sent it must be the shift's register (409 SHIFT_REGISTER_MISMATCH).",
    }),
    customerId: objectIdField("customerId", "665f1c2e8a4b3c0012ab4300").nullable().optional().openapi({
      description: "The customer, when one is attached (needed for loyalty points and a full tax invoice). Must be active. null or absent: a walk-in sale.",
    }),
    lines: z
      .array(saleLineSchema)
      .min(1, { message: "A sale needs at least one line." })
      .max(SALE_MAX_LINES, { message: `A sale can have at most ${SALE_MAX_LINES} lines.` }),
    discount: moneyField(
      "Discount on the whole cart, as an amount. Split across the lines in proportion to their amounts after line discounts, before VAT. Needs `sale:discount`.",
      "1.000"
    ).optional(),
    loyalty: z
      .object({
        redeemPoints: z
          .number()
          .int({ message: "redeemPoints must be a whole number." })
          .min(1, { message: "redeemPoints must be at least 1. Leave loyalty out to use none." })
          .openapi({ description: "Points the customer uses on this bill.", example: 1000 }),
      })
      .strict({ message: "Unknown field. loyalty has only redeemPoints." })
      .optional()
      .openapi({
        description:
          "Points to use. Needs a customer and the programme on. The server re-checks the minimum balance and the cap (`maxRedeemPercent` of the bill after discounts); their value comes off before VAT. Points are earned on what is paid whether or not any are used.",
      }),
    payments: z
      .array(salePaymentSchema)
      .min(1, { message: "A sale needs at least one payment: sales are fully paid." })
      .max(SALE_MAX_PAYMENTS, { message: `A sale can have at most ${SALE_MAX_PAYMENTS} payments.` })
      .superRefine((payments, ctx) => {
        if (payments.filter((p) => p.method === "cash").length > 1) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Send cash as one payment." });
        }
      }),
    soldAt: z
      .string()
      .datetime({ message: "soldAt must be an ISO date-time." })
      .optional()
      .openapi({
        description: "The till's clock when the sale was completed, kept for later offline sync. Informational: the sale's date, number and fiscal year come from the server's time.",
        example: "2026-12-07T10:30:00.000Z",
      }),
    notes: noteField(500, "Gift wrap requested"),
    approvalToken: z
      .string()
      .min(1)
      .max(2000)
      .optional()
      .openapi({
        description:
          "(4d) A manager's approval from POST /stores/{storeId}/approvals, for a cashier without the permission: `sale:discount` for a discount; `sale:price_override` for a price change or a discount above `maxDiscountPercent` (it also covers the discount). Single use, this store, 2 minutes. Ignored (and not used up) when the sale needs no approval.",
        example: "apv_8f3c1a…",
      }),
  })
  .strict({
    message: "Unknown field. A sale has only shiftId, registerId, customerId, lines, discount, loyalty, payments, soldAt, notes and approvalToken.",
  })
  .openapi("CreateSaleInput");

// ---------- Lists ----------

const dateOnly = (example: string, description: string) =>
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, { message: "Use a date in the form YYYY-MM-DD." })
    .optional()
    .openapi({ description, example });

export const listSalesQuerySchema = z.object({
  status: z.string().optional().openapi({
    description: `One status or several, comma-separated: ${SALE_STATUSES.join(", ")}. Omit for all.`,
    example: "completed",
  }),
  invoiceType: z.enum(INVOICE_TYPES).optional().openapi({ example: "full" }),
  shiftId: objectIdField("shiftId", "665f1c2e8a4b3c0012ab4500").optional(),
  registerId: objectIdField("registerId", "665f1c2e8a4b3c0012ab4200").optional(),
  cashierId: objectIdField("cashierId", "665f1c2e8a4b3c0012ab1100").optional().openapi({
    description: "Only this cashier's sales. Ignored for callers without `sale:read`, who see only their own.",
  }),
  customerId: objectIdField("customerId", "665f1c2e8a4b3c0012ab4300").optional(),
  variantId: objectIdField("variantId", "665f1c2e8a4b3c0012ab2100").optional().openapi({
    description: "Sales with a line of this variant (transaction history by item).",
  }),
  paymentMethod: z.enum(SALE_PAYMENT_METHODS).optional().openapi({ description: "Sales with a payment of this method.", example: "card" }),
  q: z.string().optional().openapi({
    description:
      "Case-insensitive match in the sale `number`, the customer's name or phone, or any line's item `name` or `sku`. Matched literally; the first 100 characters are used.",
    example: "SEEF-26-0001",
  }),
  minAmount: z.string().optional().openapi({
    description: "Sales whose `amountDue` is at least this (inclusive), at the currency's decimals. Errors: `INVALID_AMOUNT`, `TOO_MANY_DECIMALS`.",
    example: "10.000",
  }),
  maxAmount: z.string().optional().openapi({
    description: "Sales whose `amountDue` is at most this (inclusive). Less than `minAmount` is `400` on `maxAmount`.",
    example: "50.000",
  }),
  from: dateOnly("2026-12-01", "Sales on or after this date (the store's local day)."),
  to: dateOnly("2026-12-07", "Sales on or before this date (the store's local day, inclusive)."),
  page: z.number().int().optional().openapi({ description: "1-based page number (default 1).", example: 1 }),
  limit: z.number().int().optional().openapi({ description: "Page size (default 20, max 100).", example: 20 }),
});

export const listOrganizationSalesQuerySchema = listSalesQuerySchema.extend({
  storeId: objectIdField("storeId", "665f1c2e8a4b3c0012ab3400").optional().openapi({
    description: "Only this store. Omit for every store the caller can access. A store the caller cannot access is `403`.",
  }),
});

export type CreateSaleInput = z.infer<typeof createSaleSchema>;
export type SaleLineInput = z.infer<typeof saleLineSchema>;
export type SalePaymentInput = z.infer<typeof salePaymentSchema>;
