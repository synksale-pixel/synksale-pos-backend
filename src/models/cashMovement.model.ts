/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Purpose: CashMovement model (Phase 4b-2).
 * A pay-in, pay-out or drop on a running shift's drawer: cash in or out other than by a sale.
 *
 * - Final once saved: never edited or deleted. A mistake is fixed with an opposite movement
 *   (a `pay_in` with reason `correction`).
 * - Saved in the same transaction that `$inc`s the shift's payIns / payOuts / drops, so the shift's
 *   running totals always equal the sum of its movements.
 * - Numbered CM-00001 across the organization (DocumentCounter `cash_movement`).
 * - `date` is the store's local day it was recorded; the lists' from/to filter on it.
 * - The shift's cashier is copied on (`cashierId`, `cashierName`) so the Movements tab can name the
 *   drawer's owner and filter "own shifts only" without a join. `recordedBy` may be a manager.
 */

import mongoose, { Schema, Document } from "mongoose";
import { tenantScopePlugin } from "./plugins/tenantScope.plugin";
import { CASH_MOVEMENT_TYPES } from "../validators/shift.validator";

export type CashMovementType = (typeof CASH_MOVEMENT_TYPES)[number];

export interface ICashMovement {
  organizationId: mongoose.Types.ObjectId;
  storeId: mongoose.Types.ObjectId;
  shiftId: mongoose.Types.ObjectId;
  registerId: mongoose.Types.ObjectId;
  cashierId: mongoose.Types.ObjectId;
  cashierName: string;
  number: string;
  type: CashMovementType;
  /** Always positive; `type` says which way the cash went. */
  amountMinor: number;
  reason: string;
  note: string | null;
  reference: string | null;
  recordedById: mongoose.Types.ObjectId;
  recordedByName: string;
  /** The store's local date it was recorded (YYYY-MM-DD). */
  date: string;
  createdAt?: Date;
  updatedAt?: Date;
}

export type CashMovementDocument = Document<mongoose.Types.ObjectId, Record<string, never>, ICashMovement> &
  ICashMovement;
export type CashMovementModel = mongoose.Model<ICashMovement, Record<string, never>>;

const cashMovementSchema = new Schema<ICashMovement, CashMovementModel>(
  {
    shiftId: { type: Schema.Types.ObjectId, ref: "Shift", required: true },
    registerId: { type: Schema.Types.ObjectId, ref: "Register", required: true },
    cashierId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    cashierName: { type: String, required: true },
    number: { type: String, required: true },
    type: { type: String, enum: CASH_MOVEMENT_TYPES, required: true },
    amountMinor: { type: Number, required: true, min: 1 },
    reason: { type: String, required: true },
    note: { type: String, default: null },
    reference: { type: String, default: null },
    recordedById: { type: Schema.Types.ObjectId, ref: "User", required: true },
    recordedByName: { type: String, required: true },
    date: { type: String, required: true },
  },
  { timestamps: true }
);

cashMovementSchema.index({ organizationId: 1, number: 1 }, { unique: true });
/** A shift's movements, oldest first (the shift detail). */
cashMovementSchema.index({ organizationId: 1, shiftId: 1, createdAt: 1 });
/** The Movements tab: per store or across stores, newest first, optionally by local day. */
cashMovementSchema.index({ organizationId: 1, storeId: 1, createdAt: -1 });
cashMovementSchema.index({ organizationId: 1, createdAt: -1 });
cashMovementSchema.index({ organizationId: 1, storeId: 1, date: 1 });

// A ledger of the drawer: never deleted.
cashMovementSchema.plugin(tenantScopePlugin, { scope: "organization+store", softDelete: false });

const cleanTransform = (_doc: any, ret: any) => {
  delete ret.__v;
  return ret;
};
cashMovementSchema.set("toJSON", { transform: cleanTransform });
cashMovementSchema.set("toObject", { transform: cleanTransform });

const CashMovement = mongoose.model<ICashMovement, CashMovementModel>("CashMovement", cashMovementSchema);

export default CashMovement;
export { CashMovement };
