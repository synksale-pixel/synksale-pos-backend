/**
 * Purpose: Loyalty Validators (customer accounts).
 * The adjustment body. Whole non-zero points and a non-blank reason are checked in the service, so
 * those mistakes answer with their own codes (LOYALTY_POINTS_REQUIRED, LOYALTY_REASON_REQUIRED).
 */

import "../config/openapi.registry"; // must load first: enables .openapi() on Zod
import { z } from "zod";

export const adjustLoyaltySchema = z
  .object({
    points: z.number({ required_error: "points is required.", invalid_type_error: "points must be a number." }).openapi({
      description: "Whole points, not 0: positive adds, negative removes. Removing more than the balance takes it below zero. At most 1,000,000 either way.",
      example: -50,
    }),
    reason: z.string({ invalid_type_error: "reason must be text." }).optional().openapi({
      description: "Required, 1-200 characters after trimming. Shown in the customer's points history.",
      example: "Goodwill: late delivery",
    }),
  })
  .strict({ message: "Unknown field. Only points and reason are accepted." })
  .openapi("AdjustLoyaltyInput");

export const loyaltyBalancesQuerySchema = z.object({
  ids: z.string().openapi({
    description: "Comma-separated customer ids, at most 100 (one customer list page).",
    example: "665f1c2e8a4b3c0012ab4300,665f1c2e8a4b3c0012ab4301",
  }),
});

export const loyaltyAccountQuerySchema = z.object({
  page: z.number().int().optional().openapi({ description: "1-based page of the history (default 1).", example: 1 }),
  limit: z.number().int().optional().openapi({ description: "History rows per page (default 20, max 100). The adjust dialog shows 6.", example: 6 }),
});

export type AdjustLoyaltyInput = z.infer<typeof adjustLoyaltySchema>;
