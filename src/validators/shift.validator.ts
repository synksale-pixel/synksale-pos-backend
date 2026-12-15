/**
 * Purpose: Shift and Cash Drawer Validators (Phase 4b, contract).
 *
 * A shift is one cashier's session on one register: opened with a float, paused for breaks,
 * closed with a cash count. Selling needs an open shift (decision 4), and every sale carries its
 * shiftId and registerId (4c). The cash drawer is the shift's cash: opening float, cash sales
 * and refunds (4c/4d), and the pay-ins, pay-outs and drops recorded here.
 *
 * Rules from the Phase 4 decisions and the 19-Nov frontend review:
 * - breaks (B): lunch | prayer | short | personal; on_break blocks selling and cash movements;
 * - blind close (C): the cashier sees expected cash only after submitting the count, unless
 *   they hold `shift:read`;
 * - cash settings (D): tolerance and payOutLimit on the store, drawerLimit on the register.
 */

import "../config/openapi.registry"; // must load first: enables .openapi() on Zod
import { z } from "zod";
import { moneyField, objectIdField } from "./product.validator";

export const SHIFT_STATUSES = ["open", "on_break", "closed"] as const;
export const BREAK_TYPES = ["lunch", "prayer", "short", "personal"] as const;
export const VARIANCE_STATUSES = ["balanced", "over", "short"] as const;
export const COUNT_KINDS = ["opening", "mid", "close"] as const;

export const CASH_MOVEMENT_TYPES = ["pay_in", "pay_out", "drop"] as const;
/** Fixed reasons per movement type (frontend review). `other` needs a note. */
export const CASH_MOVEMENT_REASONS = {
  pay_in: ["change_float", "from_safe", "correction", "other"],
  pay_out: ["petty_cash", "supplier", "refund_outside", "staff", "other"],
  drop: ["to_safe", "bank_deposit", "other"],
} as const;
const ALL_REASONS = [
  ...new Set(Object.values(CASH_MOVEMENT_REASONS).flat()),
] as [string, ...string[]];

/** Most denomination lines one count can carry. */
export const COUNT_MAX_LINES = 30;

const isPositiveAmount = (value: string) => Number(value) > 0;

const notesField = z
  .string()
  .trim()
  .min(1, { message: "notes cannot be empty. Leave it out instead." })
  .max(500, { message: "notes must be at most 500 characters long." });

/**
 * A note-by-note count. Each line is one note or coin value and how many were counted. The total
 * is worked out on the server (value × quantity, summed). Values are free: the frontend owns
 * the denomination list per currency; a value must fit the currency's decimals.
 */
export const cashCountLinesField = z
  .array(
    z
      .object({
        value: moneyField("The note or coin's face value.", "20.000").refine(isPositiveAmount, {
          message: "value must be greater than zero.",
        }),
        quantity: z
          .number()
          .int({ message: "quantity must be a whole number." })
          .min(0, { message: "quantity cannot be negative." })
          .max(100_000, { message: "quantity must be at most 100000." })
          .openapi({ example: 7 }),
      })
      .strict({ message: "Unknown field. A count line has only value and quantity." })
  )
  .min(1, { message: "A count needs at least one line." })
  .max(COUNT_MAX_LINES, { message: `A count can have at most ${COUNT_MAX_LINES} lines.` })
  .superRefine((lines, ctx) => {
    const seen = new Set<number>();
    lines.forEach((line, index) => {
      const key = Number(line.value);
      if (seen.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index, "value"],
          message: "Each note or coin value can appear only once.",
        });
      }
      seen.add(key);
    });
  })
  .openapi({
    description: `Optional note-by-note count, 1-${COUNT_MAX_LINES} lines, each value once. The server works out the total.`,
    example: [
      { value: "20.000", quantity: 2 },
      { value: "5.000", quantity: 3 },
      { value: "0.500", quantity: 4 },
    ],
  });

// ---------- Shift lifecycle ----------

export const openShiftSchema = z
  .object({
    registerId: objectIdField("registerId", "665f1c2e8a4b3c0012ab4200").openapi({
      description: "The register the cashier picked on this device. Must be active, in this store, and have no open shift.",
    }),
    openingCash: moneyField(
      "The float in the drawer at the start. The till pre-fills it from the register's `lastClosingCash`.",
      "50.000"
    ),
    openingCount: cashCountLinesField.optional().openapi({
      description: "Optional note-by-note count of the float. When sent, its total must equal `openingCash` (`COUNT_TOTAL_MISMATCH`).",
    }),
    notes: notesField.optional().openapi({ example: "Float handed over by Ahmed." }),
  })
  .strict({ message: "Unknown field. Only registerId, openingCash, openingCount and notes are accepted." })
  .openapi("OpenShiftInput");

export const startBreakSchema = z
  .object({
    type: z
      .enum(BREAK_TYPES, { message: `type must be one of: ${BREAK_TYPES.join(", ")}.` })
      .openapi({ example: "prayer" }),
  })
  .strict({ message: "Unknown field. Only type is accepted." })
  .openapi("StartBreakInput");

export const closeShiftSchema = z
  .object({
    countedCash: moneyField("The cash counted in the drawer at the end.", "182.500"),
    count: cashCountLinesField.optional().openapi({
      description: "Optional note-by-note count. When sent, its total must equal `countedCash` (`COUNT_TOTAL_MISMATCH`).",
    }),
    notes: notesField.optional().openapi({ example: "Short 0.500: coin dropped under the counter." }),
  })
  .strict({ message: "Unknown field. Only countedCash, count and notes are accepted." })
  .openapi("CloseShiftInput");

/** A mid-shift spot count (kind `mid`). Recorded only; it changes no figures. */
export const midCountSchema = z
  .object({
    countedCash: moneyField("The cash counted in the drawer now.", "120.000"),
    count: cashCountLinesField.optional(),
    notes: notesField.optional().openapi({ example: "Spot check before the evening rush." }),
  })
  .strict({ message: "Unknown field. Only countedCash, count and notes are accepted." })
  .openapi("MidCountInput");

// ---------- Cash movements ----------

export const cashMovementSchema = z
  .object({
    type: z
      .enum(CASH_MOVEMENT_TYPES, { message: `type must be one of: ${CASH_MOVEMENT_TYPES.join(", ")}.` })
      .openapi({
        description: "`pay_in` adds cash to the drawer; `pay_out` pays cash out of it; `drop` moves cash to the safe or bank.",
        example: "pay_out",
      }),
    amount: moneyField("Greater than zero.", "12.000").refine(isPositiveAmount, {
      message: "amount must be greater than zero.",
    }),
    reason: z.enum(ALL_REASONS, { message: `reason must be one of: ${ALL_REASONS.join(", ")}.` }).openapi({
      description: [
        "Must fit the type:",
        `- pay_in: ${CASH_MOVEMENT_REASONS.pay_in.join(", ")};`,
        `- pay_out: ${CASH_MOVEMENT_REASONS.pay_out.join(", ")};`,
        `- drop: ${CASH_MOVEMENT_REASONS.drop.join(", ")}.`,
      ].join("\n"),
      example: "petty_cash",
    }),
    note: z
      .string()
      .trim()
      .min(1, { message: "note cannot be empty." })
      .max(500, { message: "note must be at most 500 characters long." })
      .optional()
      .openapi({ description: "Required when reason is `other`.", example: "Milk and sugar for the staff room." }),
    reference: z
      .string()
      .trim()
      .min(1, { message: "reference cannot be empty." })
      .max(100, { message: "reference must be at most 100 characters long." })
      .optional()
      .openapi({ description: "A voucher, receipt or deposit slip number.", example: "PCV-0042" }),
  })
  .strict({ message: "Unknown field. Only type, amount, reason, note and reference are accepted." })
  .superRefine((body, ctx) => {
    const allowed = CASH_MOVEMENT_REASONS[body.type] as readonly string[];
    if (!allowed.includes(body.reason)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["reason"],
        message: `reason for ${body.type} must be one of: ${allowed.join(", ")}.`,
      });
    }
    if (body.reason === "other" && !body.note) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["note"], message: "note is required when reason is other." });
    }
  })
  .openapi("CashMovementInput");

// ---------- Lists ----------

const dateOnly = (example: string, description: string) =>
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, { message: "Use a date in the form YYYY-MM-DD." })
    .optional()
    .openapi({ description, example });

export const listShiftsQuerySchema = z.object({
  status: z
    .string()
    .optional()
    .openapi({
      description:
        "One status or several, comma-separated: `open`, `on_break`, `closed`. `open,on_break` lists the shifts still running. Omit for all.",
      example: "closed",
    }),
  registerId: objectIdField("registerId", "665f1c2e8a4b3c0012ab4200").optional().openapi({
    description: "Only this register's shifts. With `status=closed&limit=1`: the register's last closed shift.",
  }),
  cashierId: objectIdField("cashierId", "665f1c2e8a4b3c0012ab1100").optional().openapi({
    description: "Only this cashier's shifts. Ignored for callers without `shift:read`, who see only their own.",
  }),
  variance: z.enum(VARIANCE_STATUSES).optional().openapi({
    description: "Closed shifts whose count was `balanced`, `over` or `short` (against the store's tolerance). Needs `shift:read`.",
    example: "short",
  }),
  from: dateOnly("2026-12-01", "Shifts opened on or after this date (the store's local day)."),
  to: dateOnly("2026-12-07", "Shifts opened on or before this date (the store's local day, inclusive)."),
  page: z.number().int().optional().openapi({ description: "1-based page number (default 1).", example: 1 }),
  limit: z.number().int().optional().openapi({ description: "Page size (default 20, max 100).", example: 20 }),
});

const storeFilter = objectIdField("storeId", "665f1c2e8a4b3c0012ab3400").optional().openapi({
  description:
    "Only this store. Omit for every store the caller can access (the \"All stores\" view). A store the caller cannot access is `403`.",
});

/** `GET /shifts`: the store list's filters across every store the caller can access. */
export const listOrganizationShiftsQuerySchema = listShiftsQuerySchema.extend({ storeId: storeFilter });

/** `GET /stores/{storeId}/cash-movements`: the Movements tab of Cash Management. */
export const listCashMovementsQuerySchema = z.object({
  type: z
    .string()
    .optional()
    .openapi({
      description: "One type or several, comma-separated: `pay_in`, `pay_out`, `drop`. Omit for all.",
      example: "pay_out",
    }),
  reason: z.enum(ALL_REASONS).optional().openapi({ description: "Only this reason.", example: "petty_cash" }),
  shiftId: objectIdField("shiftId", "665f1c2e8a4b3c0012ab4500").optional().openapi({ description: "Only this shift's movements." }),
  registerId: objectIdField("registerId", "665f1c2e8a4b3c0012ab4200").optional().openapi({ description: "Only this register's movements." }),
  q: z
    .string()
    .optional()
    .openapi({
      description:
        "Case-insensitive match anywhere in the movement `number` (CM-00042), `note`, `reference` or the recorder's name. Matched literally; the first 100 characters are used.",
      example: "PCV",
    }),
  from: dateOnly("2026-12-01", "Movements recorded on or after this date (the store's local day)."),
  to: dateOnly("2026-12-07", "Movements recorded on or before this date (the store's local day, inclusive)."),
  page: z.number().int().optional().openapi({ description: "1-based page number (default 1).", example: 1 }),
  limit: z.number().int().optional().openapi({ description: "Page size (default 20, max 100).", example: 25 }),
});

/** `GET /cash-movements`: the same filters across every store the caller can access. */
export const listOrganizationCashMovementsQuerySchema = listCashMovementsQuerySchema.extend({ storeId: storeFilter });

/** GET /cashiers: the cashier filter's names across stores. */
export const listOrganizationCashiersQuerySchema = z.object({ storeId: storeFilter });

export type OpenShiftInput = z.infer<typeof openShiftSchema>;
export type StartBreakInput = z.infer<typeof startBreakSchema>;
export type CloseShiftInput = z.infer<typeof closeShiftSchema>;
export type MidCountInput = z.infer<typeof midCountSchema>;
export type CashMovementInput = z.infer<typeof cashMovementSchema>;
