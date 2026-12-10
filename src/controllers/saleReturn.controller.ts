/**
 * Purpose: Sale Return Controller (Phase 4d-1): till approvals, returns, reading a credit note.
 * Store routes run after scopeToStore, which has verified the caller may access the store. Who may
 * refund, override or read which document is decided in the services.
 */

import { Request, Response } from "express";
import mongoose from "mongoose";
import { asyncHandler } from "../utils/asyncHandler";
import { ApiResponse } from "../utils/ApiResponse";
import { resolveOrganizationId } from "../utils/requestOrganization";
import { IUser } from "../models/user.model";
import { shiftActor } from "../services/shift.service";
import { createApproval } from "../services/approval.service";
import { createSaleReturn, getSaleReturn } from "../services/saleReturn.service";
import { sendIdempotent } from "./stock.controller";

const actorOf = (req: Request) =>
  shiftActor(resolveOrganizationId(req, "sell"), req.user as unknown as IUser & { _id: mongoose.Types.ObjectId });

const storeIdOf = (req: Request) => (req.params.storeId as string).toLowerCase();

export const approve = asyncHandler(async (req: Request, res: Response) => {
  const result = await createApproval(actorOf(req), storeIdOf(req), req.body);
  res.status(201).json(new ApiResponse(201, result, "Approved."));
});

export const createReturn = asyncHandler(async (req: Request, res: Response) => {
  const actor = actorOf(req);
  const storeId = storeIdOf(req);
  const saleId = req.params.saleId as string;
  await sendIdempotent(req, res, "Return completed successfully.", (session) => createSaleReturn(actor, storeId, saleId, req.body, session));
});

export const getReturn = asyncHandler(async (req: Request, res: Response) => {
  const result = await getSaleReturn(actorOf(req), storeIdOf(req), req.params.returnId as string);
  res.status(200).json(new ApiResponse(200, result, "Return fetched successfully."));
});
