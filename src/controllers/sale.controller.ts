/**
 * Purpose: Sale Controller (Phase 4c checkout).
 * Store routes run after scopeToStore, which has verified the caller may access the store.
 * Who may sell on which shift, discount or override a price is decided in the service.
 */

import { Request, Response } from "express";
import mongoose from "mongoose";
import { asyncHandler } from "../utils/asyncHandler";
import { ApiResponse } from "../utils/ApiResponse";
import { resolveOrganizationId } from "../utils/requestOrganization";
import { IUser } from "../models/user.model";
import { shiftActor } from "../services/shift.service";
import { createSale, getSale } from "../services/sale.service";
import { sendIdempotent } from "./stock.controller";

const actorOf = (req: Request) =>
  shiftActor(resolveOrganizationId(req, "sell"), req.user as unknown as IUser & { _id: mongoose.Types.ObjectId });

const storeIdOf = (req: Request) => (req.params.storeId as string).toLowerCase();

export const create = asyncHandler(async (req: Request, res: Response) => {
  const actor = actorOf(req);
  const storeId = storeIdOf(req);
  await sendIdempotent(req, res, "Sale completed successfully.", (session) => createSale(actor, storeId, req.body, session));
});

export const getOne = asyncHandler(async (req: Request, res: Response) => {
  const result = await getSale(actorOf(req), storeIdOf(req), req.params.saleId);
  res.status(200).json(new ApiResponse(200, result, "Sale fetched successfully."));
});
