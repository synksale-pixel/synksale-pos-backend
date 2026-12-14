/**
 * Purpose: Sale Return Controller (Phase 4d): till approvals, returns, voids, reading and listing credit notes.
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
import { createSaleReturn, getSaleReturn, listOrganizationReturns, listStoreReturns, voidSale } from "../services/saleReturn.service";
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

export const voidOne = asyncHandler(async (req: Request, res: Response) => {
  const actor = actorOf(req);
  const storeId = storeIdOf(req);
  const saleId = req.params.saleId as string;
  await sendIdempotent(req, res, "Sale voided successfully.", (session) => voidSale(actor, storeId, saleId, req.body, session));
});

const queryString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

const queryNumber = (value: unknown): number | undefined => {
  const text = queryString(value);
  return text !== undefined && text.trim() !== "" ? Number(text) : undefined;
};

const listQuery = (req: Request) => ({
  kind: queryString(req.query.kind),
  saleId: queryString(req.query.saleId),
  shiftId: queryString(req.query.shiftId),
  cashierId: queryString(req.query.cashierId),
  customerId: queryString(req.query.customerId),
  reason: queryString(req.query.reason),
  refundMethod: queryString(req.query.refundMethod),
  q: queryString(req.query.q),
  minAmount: queryString(req.query.minAmount),
  maxAmount: queryString(req.query.maxAmount),
  from: queryString(req.query.from),
  to: queryString(req.query.to),
  page: queryNumber(req.query.page),
  limit: queryNumber(req.query.limit),
});

export const listForStore = asyncHandler(async (req: Request, res: Response) => {
  const result = await listStoreReturns(actorOf(req), storeIdOf(req), listQuery(req));
  res.status(200).json(new ApiResponse(200, result, "Returns fetched successfully."));
});

export const listForOrganization = asyncHandler(async (req: Request, res: Response) => {
  const result = await listOrganizationReturns(actorOf(req), { ...listQuery(req), storeId: queryString(req.query.storeId) });
  res.status(200).json(new ApiResponse(200, result, "Returns fetched successfully."));
});

export const getReturn = asyncHandler(async (req: Request, res: Response) => {
  const result = await getSaleReturn(actorOf(req), storeIdOf(req), req.params.returnId as string);
  res.status(200).json(new ApiResponse(200, result, "Return fetched successfully."));
});
