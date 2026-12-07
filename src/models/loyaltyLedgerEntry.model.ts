/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Purpose: LoyaltyLedgerEntry model (loyalty points).
 * An append-only ledger of a customer's points: a balance is always worked out from the rows
 * (loyaltyRules.computeBalance), never stored as the only truth. Rows are never edited or deleted.
 *
 * - `earn` / `redeem` are written by a sale (4c), redeem just before earn, in the sale's
 *   transaction; `reverse_earn` / `restore_redeem` by a return (4d); `adjust` by a manager.
 * - `expiresAt` is fixed when points are added (earn, positive adjust), from the organization's
 *   `expiryMonths` at that moment, so changing the setting never moves old points.
 * - `sourceKey` ("sale:<saleId>:earn", "return:<returnId>:reverse_earn", ...) is unique when set,
 *   so a retried sale or return cannot add its rows twice. Adjustments have none.
 */

import mongoose, { Schema, Document } from "mongoose";
import { tenantScopePlugin } from "./plugins/tenantScope.plugin";

export const LOYALTY_ENTRY_TYPES = ["earn", "redeem", "reverse_earn", "restore_redeem", "adjust"] as const;
export type LoyaltyEntryType = (typeof LOYALTY_ENTRY_TYPES)[number];

export interface ILoyaltyLedgerEntry {
  organizationId: mongoose.Types.ObjectId;
  customerId: mongoose.Types.ObjectId;
  type: LoyaltyEntryType;
  /** Signed: + earn, restore_redeem, positive adjust; − redeem, reverse_earn, negative adjust. */
  points: number;
  at: Date;
  expiresAt: Date | null;
  saleId: mongoose.Types.ObjectId | null;
  returnId: mongoose.Types.ObjectId | null;
  storeId: mongoose.Types.ObjectId | null;
  /** Unique per organization when set: the sale or return row it stands for. */
  sourceKey: string | null;
  reason: string | null;
  actorUserId: mongoose.Types.ObjectId | null;
  actorName: string | null;
  createdAt?: Date;
}

export type LoyaltyLedgerEntryDocument = Document<mongoose.Types.ObjectId, Record<string, never>, ILoyaltyLedgerEntry> &
  ILoyaltyLedgerEntry;
export type LoyaltyLedgerEntryModel = mongoose.Model<ILoyaltyLedgerEntry, Record<string, never>>;

const loyaltyLedgerEntrySchema = new Schema<ILoyaltyLedgerEntry, LoyaltyLedgerEntryModel>(
  {
    customerId: { type: Schema.Types.ObjectId, ref: "Customer", required: true },
    type: { type: String, enum: LOYALTY_ENTRY_TYPES, required: true },
    points: {
      type: Number,
      required: true,
      validate: { validator: (value: number) => Number.isInteger(value) && value !== 0, message: "points must be a non-zero whole number." },
    },
    at: { type: Date, required: true },
    expiresAt: { type: Date, default: null },
    saleId: { type: Schema.Types.ObjectId, default: null },
    returnId: { type: Schema.Types.ObjectId, default: null },
    storeId: { type: Schema.Types.ObjectId, ref: "Store", default: null },
    sourceKey: { type: String, default: null },
    reason: { type: String, default: null },
    actorUserId: { type: Schema.Types.ObjectId, ref: "User", default: null },
    actorName: { type: String, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

/** Balances and history: a customer's rows in time order. */
loyaltyLedgerEntrySchema.index({ organizationId: 1, customerId: 1, at: 1 });
/** A sale or return writes each of its row types once (retries cannot double-count). */
loyaltyLedgerEntrySchema.index(
  { organizationId: 1, sourceKey: 1 },
  { unique: true, partialFilterExpression: { sourceKey: { $type: "string" } }, name: "one_row_per_source" }
);

// A ledger: never deleted.
loyaltyLedgerEntrySchema.plugin(tenantScopePlugin, { scope: "organization", softDelete: false });

const cleanTransform = (_doc: any, ret: any) => {
  delete ret.__v;
  return ret;
};
loyaltyLedgerEntrySchema.set("toJSON", { transform: cleanTransform });
loyaltyLedgerEntrySchema.set("toObject", { transform: cleanTransform });

const LoyaltyLedgerEntry = mongoose.model<ILoyaltyLedgerEntry, LoyaltyLedgerEntryModel>(
  "LoyaltyLedgerEntry",
  loyaltyLedgerEntrySchema
);

export default LoyaltyLedgerEntry;
export { LoyaltyLedgerEntry };
