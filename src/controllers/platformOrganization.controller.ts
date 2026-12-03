/**
 * Purpose: Platform Organization Review Controller.
 * Handles Super Admin endpoints for listing, inspecting, approving, rejecting, suspending and
 * reactivating organizations. Each state change is written to the audit log by the service.
 */

import { Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler";
import { ApiResponse } from "../utils/ApiResponse";
import { logger } from "../config/logger.config";
import {
  listOrganizations,
  getOrganizationById,
  approveOrganization,
  rejectOrganization,
  suspendOrganization,
  reactivateOrganization,
} from "../services/platformOrganization.service";

const queryString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

const queryNumber = (value: unknown): number | undefined => {
  const text = queryString(value);
  return text !== undefined && text.trim() !== "" ? Number(text) : undefined;
};

/**
 * List Organizations:
 * Paginated, optionally filtered by approvalStatus, searched by `q` and sorted by createdAt.
 */
export const list = asyncHandler(async (req: Request, res: Response) => {
  const result = await listOrganizations({
    status: queryString(req.query.status) as "pending" | "approved" | "rejected" | undefined,
    q: queryString(req.query.q),
    sort: queryString(req.query.sort),
    page: queryNumber(req.query.page),
    limit: queryNumber(req.query.limit),
  });

  res
    .status(200)
    .json(new ApiResponse(200, result, "Organizations fetched successfully."));
});

/**
 * Get Organization By ID:
 * Returns full detail for a single organization application for review.
 */
export const getById = asyncHandler(async (req: Request, res: Response) => {
  const organization = await getOrganizationById(req.params.id);

  res
    .status(200)
    .json(new ApiResponse(200, organization, "Organization fetched successfully."));
});

/**
 * Approve Organization:
 * Grants the organization the ability to authenticate. Requires Super Admin authorization.
 */
export const approve = asyncHandler(async (req: Request, res: Response) => {
  const approvedByUserId = req.user!._id.toString();
  const organization = await approveOrganization(
    req.params.id,
    approvedByUserId,
    req.body?.slug
  );

  // TODO: trigger applicant notification once an email service is integrated
  logger.info(
    `[PLATFORM_ORG] Organization approved: ${organization._id} (${organization.slug}) by super admin: ${approvedByUserId}`
  );

  res
    .status(200)
    .json(new ApiResponse(200, organization, "Organization approved successfully."));
});

/**
 * Reject Organization:
 * Blocks the organization from authenticating until a future re-review approves it.
 */
export const reject = asyncHandler(async (req: Request, res: Response) => {
  const rejectedByUserId = req.user!._id.toString();
  const { reason } = req.body;
  const organization = await rejectOrganization(req.params.id, rejectedByUserId, reason);

  // TODO: trigger applicant notification once an email service is integrated
  logger.info(
    `[PLATFORM_ORG] Organization rejected: ${organization._id} (${organization.slug}) by super admin: ${rejectedByUserId} - Reason: ${reason}`
  );

  res
    .status(200)
    .json(new ApiResponse(200, organization, "Organization rejected successfully."));
});

/**
 * Suspend Organization:
 * Blocks every user of an approved organization and revokes their sessions.
 */
export const suspend = asyncHandler(async (req: Request, res: Response) => {
  const suspendedByUserId = req.user!._id.toString();
  const { reason } = req.body;
  const organization = await suspendOrganization(req.params.id, suspendedByUserId, reason);

  logger.info(
    `[PLATFORM_ORG] Organization suspended: ${organization._id} (${organization.slug}) by super admin: ${suspendedByUserId} - Reason: ${reason}`
  );

  res
    .status(200)
    .json(new ApiResponse(200, organization, "Organization suspended successfully."));
});

/**
 * Reactivate Organization:
 * Lifts a suspension; users sign in again.
 */
export const reactivate = asyncHandler(async (req: Request, res: Response) => {
  const reactivatedByUserId = req.user!._id.toString();
  const organization = await reactivateOrganization(req.params.id, reactivatedByUserId);

  logger.info(
    `[PLATFORM_ORG] Organization reactivated: ${organization._id} (${organization.slug}) by super admin: ${reactivatedByUserId}`
  );

  res
    .status(200)
    .json(new ApiResponse(200, organization, "Organization reactivated successfully."));
});
