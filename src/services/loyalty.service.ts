/**
 * Purpose: Loyalty Service (customer accounts).
 * A customer's points account (balance, expiring soon, history), balances for the customer list's
 * Points column, and manual adjustments. Earning and using points arrive with checkout (4c) and
 * returns (4d), which write ledger rows in the sale's or return's transaction.
 *
 * The balance is always worked out from the ledger (loyaltyRules.computeBalance); nothing caches it.
 */

import mongoose from "mongoose";
import { Customer } from "../models/customer.model";
import { LoyaltyLedgerEntry, ILoyaltyLedgerEntry } from "../models/loyaltyLedgerEntry.model";
import { ApiError } from "../utils/ApiError";
import { buildPaginationMeta, resolvePaging } from "../utils/pagination";
import { logger } from "../config/logger.config";
import { getLoyaltySettings } from "./organization.service";
import { computeBalance, expiryFor } from "./loyaltyRules";

/** Most customers one balances request may ask for (a customer list page is at most 100). */
export const LOYALTY_BALANCES_MAX_IDS = 100;
/** Largest single adjustment, either way. */
export const LOYALTY_ADJUST_MAX_POINTS = 1_000_000;

type Row = ILoyaltyLedgerEntry & { _id: mongoose.Types.ObjectId };

const customerNotFound = () =>
  ApiError.coded(404, "CUSTOMER_NOT_FOUND", "Customer not found.", [{ field: "customerId", code: "CUSTOMER_NOT_FOUND" }]);

async function assertCustomer(organizationId: string, customerId: string) {
  if (!mongoose.isValidObjectId(customerId)) {
    throw ApiError.invalidField("customerId", "customerId must be a 24-character hex id.");
  }
  if (!(await Customer.exists({ _id: customerId, organizationId }))) throw customerNotFound();
}

async function rowsOf(organizationId: string, customerId: string): Promise<Row[]> {
  return LoyaltyLedgerEntry.find({ organizationId, customerId }).sort({ at: 1, _id: 1 }).lean<Row[]>();
}

function rowView(row: Row) {
  return {
    id: row._id,
    type: row.type,
    points: row.points,
    at: row.at,
    expiresAt: row.expiresAt,
    saleId: row.saleId,
    returnId: row.returnId,
    storeId: row.storeId,
    reason: row.reason,
    actor: row.actorUserId ? { id: row.actorUserId, name: row.actorName } : null,
  };
}

function balanceView(rows: Row[], now = new Date()) {
  const { balance, expiringSoon, expired } = computeBalance(rows, now);
  return { balance, expiringSoon, expired };
}

/** The account: balance, points expiring soon, expired, and the history newest first. */
export async function getCustomerLoyalty(
  organizationId: string,
  customerId: string,
  query: { page?: number; limit?: number }
) {
  await assertCustomer(organizationId, customerId);
  const { page, limit, skip } = resolvePaging(query);
  const rows = await rowsOf(organizationId, customerId);
  const newestFirst = [...rows].reverse();
  return {
    ...balanceView(rows),
    rows: newestFirst.slice(skip, skip + limit).map(rowView),
    pagination: buildPaginationMeta(page, limit, rows.length),
  };
}

/** Balances for many customers (the Points column): `{ id: balance }`, 0 for customers without rows. */
export async function getLoyaltyBalances(organizationId: string, rawIds: string | undefined) {
  const ids = [...new Set((rawIds ?? "").split(",").map((id) => id.trim().toLowerCase()).filter(Boolean))];
  if (ids.length === 0) throw ApiError.invalidField("ids", "ids is required: comma-separated customer ids.");
  if (ids.length > LOYALTY_BALANCES_MAX_IDS) {
    throw ApiError.invalidField("ids", `At most ${LOYALTY_BALANCES_MAX_IDS} customer ids per request.`);
  }
  const bad = ids.find((id) => !mongoose.isValidObjectId(id) || !/^[0-9a-f]{24}$/.test(id));
  if (bad) throw ApiError.invalidField("ids", `${bad} is not a 24-character hex id.`);

  const rows = await LoyaltyLedgerEntry.find({
    organizationId,
    customerId: { $in: ids.map((id) => new mongoose.Types.ObjectId(id)) },
  })
    .sort({ at: 1, _id: 1 })
    .select("customerId points at expiresAt")
    .lean<Row[]>();

  const byCustomer = new Map<string, Row[]>();
  for (const row of rows) {
    const key = String(row.customerId);
    if (!byCustomer.has(key)) byCustomer.set(key, []);
    byCustomer.get(key)!.push(row);
  }
  const now = new Date();
  const balances: Record<string, number> = {};
  for (const id of ids) balances[id] = computeBalance(byCustomer.get(id) ?? [], now).balance;
  return { balances };
}

export interface AdjustLoyaltyInput {
  points: number;
  reason?: string;
}

/**
 * A manual adjustment by a manager (goodwill, a correction). Whole non-zero points, a reason
 * required. Points added expire like earned ones (`expiryMonths` from now); a removal may take the
 * balance below zero, like a return can. Allowed while the programme is off, so a manager can set
 * balances up before switching it on.
 */
export async function adjustLoyalty(
  organizationId: string,
  customerId: string,
  input: AdjustLoyaltyInput,
  actor: { id: string; name: string }
) {
  if (!Number.isInteger(input.points) || input.points === 0) {
    throw ApiError.coded(400, "LOYALTY_POINTS_REQUIRED", "Enter a whole number of points other than 0.", [
      { field: "points", code: "LOYALTY_POINTS_REQUIRED" },
    ]);
  }
  if (Math.abs(input.points) > LOYALTY_ADJUST_MAX_POINTS) {
    throw ApiError.invalidField("points", `An adjustment can be at most ${LOYALTY_ADJUST_MAX_POINTS} points either way.`);
  }
  const reason = input.reason?.trim() ?? "";
  if (!reason) {
    throw ApiError.coded(400, "LOYALTY_REASON_REQUIRED", "Enter a reason for the adjustment.", [
      { field: "reason", code: "LOYALTY_REASON_REQUIRED" },
    ]);
  }
  if (reason.length > 200) throw ApiError.invalidField("reason", "reason must be at most 200 characters long.");

  await assertCustomer(organizationId, customerId);
  const { settings } = await getLoyaltySettings(organizationId);
  const now = new Date();
  const [entry] = await LoyaltyLedgerEntry.create([
    {
      organizationId,
      customerId,
      type: "adjust",
      points: input.points,
      at: now,
      expiresAt: input.points > 0 ? expiryFor(now, settings.expiryMonths) : null,
      reason,
      actorUserId: actor.id,
      actorName: actor.name,
    },
  ]);

  logger.info(`Loyalty adjusted: ${input.points} points customer=${customerId} org=${organizationId} by user=${actor.id}`);
  const rows = await rowsOf(organizationId, customerId);
  return { ...balanceView(rows), entry: rowView(entry.toObject() as Row) };
}
