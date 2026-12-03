/**
 * Purpose: Platform Audit Controller.
 * Super Admin read access to the audit log across every organization.
 */

import { Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler";
import { ApiResponse } from "../utils/ApiResponse";
import { listPlatformAuditLogs } from "../services/platformAudit.service";

const queryString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

const queryNumber = (value: unknown): number | undefined => {
  const text = queryString(value);
  return text !== undefined && text.trim() !== "" ? Number(text) : undefined;
};

export const list = asyncHandler(async (req: Request, res: Response) => {
  const result = await listPlatformAuditLogs({
    category: queryString(req.query.category),
    organizationId: queryString(req.query.organizationId),
    from: queryString(req.query.from),
    to: queryString(req.query.to),
    page: queryNumber(req.query.page),
    limit: queryNumber(req.query.limit),
  });

  res.status(200).json(new ApiResponse(200, result, "Audit logs fetched successfully."));
});
