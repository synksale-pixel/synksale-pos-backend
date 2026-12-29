/**
 * Purpose: Report Controller (Phase 4e): the daily report, the sales report and its items, and the
 * VAT summary. Bad queries are refused (400), unlike the lists' lenient paging.
 */

import { Request, Response } from "express";
import mongoose from "mongoose";
import { asyncHandler } from "../utils/asyncHandler";
import { ApiResponse } from "../utils/ApiResponse";
import { resolveOrganizationId } from "../utils/requestOrganization";
import { IUser } from "../models/user.model";
import { shiftActor } from "../services/shift.service";
import { getDailyReport, getSalesReport, getVatReport, listSalesReportItems } from "../services/report.service";
import {
  dailyReportQuerySchema,
  salesReportItemsQuerySchema,
  salesReportQuerySchema,
  vatReportQuerySchema,
} from "../validators/report.validator";

const organizationOf = (req: Request) => resolveOrganizationId(req, "view reports");
const actorOf = (req: Request) => shiftActor(organizationOf(req), req.user as unknown as IUser & { _id: mongoose.Types.ObjectId });

/** Store ids are compared as strings further down, so an upper-case one must match too. */
const withStore = <T extends { storeId?: string }>(query: T): T => ({ ...query, storeId: query.storeId?.toLowerCase() });

export const daily = asyncHandler(async (req: Request, res: Response) => {
  const storeId = (req.params.storeId as string).toLowerCase();
  const report = await getDailyReport(actorOf(req), storeId, dailyReportQuerySchema.parse(req.query));
  res.status(200).json(new ApiResponse(200, { report }, "Daily report fetched successfully."));
});

export const sales = asyncHandler(async (req: Request, res: Response) => {
  const report = await getSalesReport(actorOf(req), withStore(salesReportQuerySchema.parse(req.query)));
  res.status(200).json(new ApiResponse(200, { report }, "Sales report fetched successfully."));
});

export const salesItems = asyncHandler(async (req: Request, res: Response) => {
  const result = await listSalesReportItems(actorOf(req), withStore(salesReportItemsQuerySchema.parse(req.query)));
  res.status(200).json(new ApiResponse(200, result, "Sales report items fetched successfully."));
});

export const vat = asyncHandler(async (req: Request, res: Response) => {
  const report = await getVatReport(organizationOf(req), withStore(vatReportQuerySchema.parse(req.query)));
  res.status(200).json(new ApiResponse(200, { report }, "VAT report fetched successfully."));
});
