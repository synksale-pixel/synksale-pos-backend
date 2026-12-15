/**
 * Purpose: Shift Report Controller: the report each shift close produces, and its read state.
 * Store routes run after scopeToStore, which has verified the caller may access the store.
 */

import { Request, Response } from "express";
import mongoose from "mongoose";
import { asyncHandler } from "../utils/asyncHandler";
import { ApiResponse } from "../utils/ApiResponse";
import { resolveOrganizationId } from "../utils/requestOrganization";
import { IUser } from "../models/user.model";
import { shiftActor } from "../services/shift.service";
import {
  getReport,
  getReportOfShift,
  ListShiftReportsQuery,
  listReports,
  markAllReportsRead,
  markReportRead,
} from "../services/shiftReport.service";
import { listOrganizationShiftReportsQuerySchema, markAllShiftReportsReadQuerySchema } from "../validators/shiftReport.validator";

const actorOf = (req: Request) =>
  shiftActor(resolveOrganizationId(req, "work with shift reports"), req.user as unknown as IUser & { _id: mongoose.Types.ObjectId });

const storeIdOf = (req: Request) => (req.params.storeId as string).toLowerCase();

const filtersSchema = listOrganizationShiftReportsQuerySchema.omit({ page: true, limit: true });

/** The validated filters; paging stays lenient (bad values fall back) like every other list. */
function listQuery(req: Request): ListShiftReportsQuery & { storeId?: string } {
  const number = (value: unknown) => (typeof value === "string" && value.trim() !== "" ? Number(value) : undefined);
  return { ...filtersSchema.parse(req.query), page: number(req.query.page), limit: number(req.query.limit) };
}

export const getForShift = asyncHandler(async (req: Request, res: Response) => {
  const shiftReport = await getReportOfShift(actorOf(req), storeIdOf(req), req.params.shiftId);
  res.status(200).json(new ApiResponse(200, { shiftReport }, "Shift report fetched successfully."));
});

export const getOne = asyncHandler(async (req: Request, res: Response) => {
  const shiftReport = await getReport(actorOf(req), storeIdOf(req), req.params.reportId);
  res.status(200).json(new ApiResponse(200, { shiftReport }, "Shift report fetched successfully."));
});

export const listForStore = asyncHandler(async (req: Request, res: Response) => {
  const result = await listReports(actorOf(req), storeIdOf(req), listQuery(req));
  res.status(200).json(new ApiResponse(200, result, "Shift reports fetched successfully."));
});

export const listForOrganization = asyncHandler(async (req: Request, res: Response) => {
  const query = listQuery(req);
  const result = await listReports(actorOf(req), query.storeId?.toLowerCase(), query);
  res.status(200).json(new ApiResponse(200, result, "Shift reports fetched successfully."));
});

export const markRead = asyncHandler(async (req: Request, res: Response) => {
  const shiftReport = await markReportRead(actorOf(req), storeIdOf(req), req.params.reportId);
  res.status(200).json(new ApiResponse(200, { shiftReport }, "Shift report marked read."));
});

export const markAllRead = asyncHandler(async (req: Request, res: Response) => {
  const { storeId } = markAllShiftReportsReadQuerySchema.parse(req.query);
  const result = await markAllReportsRead(actorOf(req), storeId?.toLowerCase());
  res.status(200).json(new ApiResponse(200, result, "Shift reports marked read."));
});
