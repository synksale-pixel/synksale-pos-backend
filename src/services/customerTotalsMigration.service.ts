/**
 * Purpose: Fills Customer.totalSpentMinor and lastSaleAt from existing sales (Phase 4c-3; run by
 * `npm run migrate`, safe to repeat).
 *
 * Sales made before 4c-3 never updated those two fields. Each customer's figures are worked out
 * from their sales and written only if `saleCount` still matches the number of sales counted:
 * checkout raises saleCount in the same transaction as the sale, so a sale made while this runs
 * makes the write miss, and that customer is recounted. Customers with no sales get 0 / null.
 * Runs outside any request context, so it is unscoped.
 */

import mongoose from "mongoose";
import { Customer } from "../models/customer.model";
import { Sale } from "../models/sale.model";

type ObjectId = mongoose.Types.ObjectId;

interface CustomerFigures {
  _id: ObjectId;
  count: number;
  amountDueMinor: number;
  lastSaleAt: Date | null;
}

const MAX_ATTEMPTS = 5;

async function figuresFor(customerIds?: ObjectId[]): Promise<CustomerFigures[]> {
  const match: Record<string, unknown> = { customerId: customerIds ? { $in: customerIds } : { $ne: null } };
  return Sale.aggregate<CustomerFigures>([
    { $match: match },
    {
      $group: {
        _id: "$customerId",
        count: { $sum: 1 },
        amountDueMinor: { $sum: "$totals.amountDueMinor" },
        lastSaleAt: { $max: "$createdAt" },
      },
    },
  ]);
}

export async function backfillCustomerTotals(): Promise<{ updated: number; retried: number; skipped: number }> {
  // Customers with no sales: just give them the fields.
  await Customer.updateMany(
    { saleCount: { $not: { $gt: 0 } }, totalSpentMinor: { $exists: false } },
    { $set: { totalSpentMinor: 0, lastSaleAt: null } }
  );

  let updated = 0;
  let retried = 0;
  let pending = await figuresFor();
  for (let attempt = 1; pending.length > 0 && attempt <= MAX_ATTEMPTS; attempt += 1) {
    const missed: ObjectId[] = [];
    for (const row of pending) {
      const result = await Customer.updateOne(
        { _id: row._id, saleCount: row.count },
        { $set: { totalSpentMinor: row.amountDueMinor, lastSaleAt: row.lastSaleAt } }
      );
      if (result.matchedCount === 1) updated += 1;
      else if (await Customer.exists({ _id: row._id })) missed.push(row._id);
    }
    if (missed.length === 0) return { updated, retried, skipped: 0 };
    retried += missed.length;
    pending = await figuresFor(missed);
  }
  return { updated, retried, skipped: pending.length };
}
