/**
 * Purpose: Loyalty Controller (customer accounts).
 * A customer's points account, balances for the customer list, and manual adjustments. The actor
 * of an adjustment comes from the token, never the body.
 */

import { Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler";
import { ApiResponse } from "../utils/ApiResponse";
import { resolveOrganizationId as resolveOrgId } from "../utils/requestOrganization";
import { adjustLoyalty, getCustomerLoyalty, getLoyaltyBalances } from "../services/loyalty.service";
import { personName } from "../services/shift.service";

const resolveOrganizationId = (req: Request): string => resolveOrgId(req, "work with loyalty points");

const queryString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

const queryNumber = (value: unknown): number | undefined => {
  const text = queryString(value);
  return text !== undefined && text.trim() !== "" ? Number(text) : undefined;
};

export const account = asyncHandler(async (req: Request, res: Response) => {
  const result = await getCustomerLoyalty(resolveOrganizationId(req), req.params.customerId, {
    page: queryNumber(req.query.page),
    limit: queryNumber(req.query.limit),
  });
  res.status(200).json(new ApiResponse(200, result, "Loyalty account fetched successfully."));
});

export const balances = asyncHandler(async (req: Request, res: Response) => {
  const result = await getLoyaltyBalances(resolveOrganizationId(req), queryString(req.query.ids));
  res.status(200).json(new ApiResponse(200, result, "Loyalty balances fetched successfully."));
});

export const adjust = asyncHandler(async (req: Request, res: Response) => {
  const user = req.user!;
  const result = await adjustLoyalty(resolveOrganizationId(req), req.params.customerId, req.body, {
    id: user._id.toString(),
    name: personName(user as { firstName?: string; lastName?: string; email?: string }),
  });
  res.status(201).json(new ApiResponse(201, result, "Loyalty points adjusted successfully."));
});
