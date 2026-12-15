/**
 * Purpose: Shift Controller (Phase 4b): shifts, and the cash drawer's counts and movements.
 * Store routes run after scopeToStore, which has verified the caller may access the store.
 * Who may act on which shift is decided in the service (own shift, shift:read, shift:manage).
 */

import { Request, Response } from "express";
import mongoose from "mongoose";
import { asyncHandler } from "../utils/asyncHandler";
import { ApiResponse } from "../utils/ApiResponse";
import { resolveOrganizationId } from "../utils/requestOrganization";
import { IUser } from "../models/user.model";
import {
  shiftActor,
  openShift,
  getCurrentShift,
  getShift,
  listStoreShifts,
  listOrganizationShifts,
  startBreak,
  endBreak,
  closeShift,
  recordMidCount,
  recordCashMovement,
  listStoreCashMovements,
  listOrganizationCashMovements,
  listOrganizationCashiers,
  listStoreCashiers,
} from "../services/shift.service";
import { sendIdempotent } from "./stock.controller";

const actorOf = (req: Request) =>
  shiftActor(resolveOrganizationId(req, "work with shifts"), req.user as unknown as IUser & { _id: mongoose.Types.ObjectId });

const storeIdOf = (req: Request) => (req.params.storeId as string).toLowerCase();

const queryString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

const queryNumber = (value: unknown): number | undefined => {
  const text = queryString(value);
  return text !== undefined && text.trim() !== "" ? Number(text) : undefined;
};

const listQuery = (req: Request) => ({
  status: queryString(req.query.status),
  registerId: queryString(req.query.registerId),
  cashierId: queryString(req.query.cashierId),
  variance: queryString(req.query.variance),
  from: queryString(req.query.from),
  to: queryString(req.query.to),
  page: queryNumber(req.query.page),
  limit: queryNumber(req.query.limit),
});

export const open = asyncHandler(async (req: Request, res: Response) => {
  const shift = await openShift(actorOf(req), storeIdOf(req), req.body);
  res.status(201).json(new ApiResponse(201, { shift }, "Shift opened successfully."));
});

export const current = asyncHandler(async (req: Request, res: Response) => {
  const shift = await getCurrentShift(actorOf(req));
  res.status(200).json(new ApiResponse(200, { shift }, "Current shift fetched successfully."));
});

export const listForStore = asyncHandler(async (req: Request, res: Response) => {
  const result = await listStoreShifts(actorOf(req), storeIdOf(req), listQuery(req));
  res.status(200).json(new ApiResponse(200, result, "Shifts fetched successfully."));
});

export const listForOrganization = asyncHandler(async (req: Request, res: Response) => {
  const result = await listOrganizationShifts(actorOf(req), { ...listQuery(req), storeId: queryString(req.query.storeId) });
  res.status(200).json(new ApiResponse(200, result, "Shifts fetched successfully."));
});

export const getOne = asyncHandler(async (req: Request, res: Response) => {
  const shift = await getShift(actorOf(req), storeIdOf(req), req.params.shiftId);
  res.status(200).json(new ApiResponse(200, { shift }, "Shift fetched successfully."));
});

export const breakStart = asyncHandler(async (req: Request, res: Response) => {
  const shift = await startBreak(actorOf(req), storeIdOf(req), req.params.shiftId, req.body);
  res.status(201).json(new ApiResponse(201, { shift }, "Break started successfully."));
});

export const breakEnd = asyncHandler(async (req: Request, res: Response) => {
  const shift = await endBreak(actorOf(req), storeIdOf(req), req.params.shiftId);
  res.status(200).json(new ApiResponse(200, { shift }, "Break ended successfully."));
});

export const close = asyncHandler(async (req: Request, res: Response) => {
  const shift = await closeShift(actorOf(req), storeIdOf(req), req.params.shiftId, req.body);
  res.status(200).json(new ApiResponse(200, { shift }, "Shift closed successfully."));
});

export const midCount = asyncHandler(async (req: Request, res: Response) => {
  const result = await recordMidCount(actorOf(req), storeIdOf(req), req.params.shiftId, req.body);
  res.status(201).json(new ApiResponse(201, result, "Cash count recorded successfully."));
});

export const cashMovement = asyncHandler(async (req: Request, res: Response) => {
  const actor = actorOf(req);
  const storeId = storeIdOf(req);
  await sendIdempotent(req, res, "Cash movement recorded successfully.", (session) =>
    recordCashMovement(actor, storeId, req.params.shiftId, req.body, session)
  );
});

const movementQuery = (req: Request) => ({
  type: queryString(req.query.type),
  reason: queryString(req.query.reason),
  shiftId: queryString(req.query.shiftId),
  registerId: queryString(req.query.registerId),
  q: queryString(req.query.q),
  from: queryString(req.query.from),
  to: queryString(req.query.to),
  page: queryNumber(req.query.page),
  limit: queryNumber(req.query.limit),
});

export const movementsForStore = asyncHandler(async (req: Request, res: Response) => {
  const result = await listStoreCashMovements(actorOf(req), storeIdOf(req), movementQuery(req));
  res.status(200).json(new ApiResponse(200, result, "Cash movements fetched successfully."));
});

export const movementsForOrganization = asyncHandler(async (req: Request, res: Response) => {
  const result = await listOrganizationCashMovements(actorOf(req), {
    ...movementQuery(req),
    storeId: queryString(req.query.storeId),
  });
  res.status(200).json(new ApiResponse(200, result, "Cash movements fetched successfully."));
});

export const cashiersForStore = asyncHandler(async (req: Request, res: Response) => {
  const result = await listStoreCashiers(actorOf(req), storeIdOf(req));
  res.status(200).json(new ApiResponse(200, result, "Cashiers fetched successfully."));
});

export const cashiersForOrganization = asyncHandler(async (req: Request, res: Response) => {
  const result = await listOrganizationCashiers(actorOf(req), queryString(req.query.storeId));
  res.status(200).json(new ApiResponse(200, result, "Cashiers fetched successfully."));
});
