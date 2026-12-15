/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Purpose: Shift model (Phase 4b).
 * One cashier's session on one register: opened with a float, paused for breaks, closed with a
 * cash count. Selling needs a running shift (4c), and every sale and cash movement points at one.
 *
 * Money is stored in minor units. The cash figures are kept as running totals that sales (4c),
 * refunds (4d) and cash movements `$inc` in their own transactions, so expected cash is
 * always opening + salesCash − refundsCash + payIns − payOuts − drops, never re-summed.
 *
 * Counts (opening, mid, close) are embedded: a shift has a handful. Each keeps the expected cash
 * and variance of its moment, so a later sale does not change what a mid count showed.
 *
 * `isOpen` is true while the shift is open or on a break. Two partial unique indexes on it give
 * "one running shift per register" and "one running shift per cashier in the organization",
 * so two tills pressing Open together cannot both succeed.
 */

import mongoose, { Schema, Document } from "mongoose";
import { tenantScopePlugin } from "./plugins/tenantScope.plugin";
import { SALE_PAYMENT_METHODS } from "../config/currencies.config";
import { BREAK_TYPES, COUNT_KINDS, SHIFT_STATUSES, VARIANCE_STATUSES } from "../validators/shift.validator";

export type ShiftStatus = (typeof SHIFT_STATUSES)[number];
export type BreakType = (typeof BREAK_TYPES)[number];
export type VarianceStatus = (typeof VARIANCE_STATUSES)[number];
export type CountKind = (typeof COUNT_KINDS)[number];

export interface IShiftBreak {
  _id: mongoose.Types.ObjectId;
  type: BreakType;
  startedAt: Date;
  endedAt: Date | null;
}

export interface ICashCountLine {
  valueMinor: number;
  quantity: number;
}

export interface ICashCount {
  _id: mongoose.Types.ObjectId;
  kind: CountKind;
  countedMinor: number;
  lines: ICashCountLine[];
  /** Expected cash at the moment of the count; null on the opening count. */
  expectedMinor: number | null;
  varianceMinor: number | null;
  varianceStatus: VarianceStatus | null;
  countedById: mongoose.Types.ObjectId;
  countedByName: string;
  countedAt: Date;
  notes: string | null;
}

export interface IShift {
  organizationId: mongoose.Types.ObjectId;
  storeId: mongoose.Types.ObjectId;
  registerId: mongoose.Types.ObjectId;
  cashierId: mongoose.Types.ObjectId;
  /** The cashier's name at open. */
  cashierName: string;
  /** The store's local date at open (YYYY-MM-DD); the lists' from/to filter on it. */
  date: string;
  status: ShiftStatus;
  isOpen: boolean;
  openedAt: Date;
  closedAt: Date | null;
  closedById: mongoose.Types.ObjectId | null;
  closedByName: string | null;
  forceClosed: boolean;
  /** The close report, written by the closing transaction; null before it, and for shifts closed before reports existed. */
  reportId: mongoose.Types.ObjectId | null;
  breaks: IShiftBreak[];

  openingCashMinor: number;
  salesCashMinor: number;
  refundsCashMinor: number;
  payInsMinor: number;
  payOutsMinor: number;
  dropsMinor: number;
  /** Set at close. */
  expectedAtCloseMinor: number | null;
  countedMinor: number | null;
  varianceMinor: number | null;
  varianceStatus: VarianceStatus | null;
  /** The store's tolerance at close, kept with the result. */
  toleranceMinor: number | null;

  /** Sale figures; 4c/4d `$inc` them. */
  transactionCount: number;
  totalSalesMinor: number;
  totalRefundsMinor: number;
  salesByMethodMinor: Record<(typeof SALE_PAYMENT_METHODS)[number], number>;

  counts: ICashCount[];
  notes: { opening: string | null; closing: string | null };
  createdAt?: Date;
  updatedAt?: Date;
}

export type ShiftDocument = Document<mongoose.Types.ObjectId, Record<string, never>, IShift> & IShift;
export type ShiftModel = mongoose.Model<IShift, Record<string, never>>;

const breakSchema = new Schema<IShiftBreak>({
  type: { type: String, enum: BREAK_TYPES, required: true },
  startedAt: { type: Date, required: true },
  endedAt: { type: Date, default: null },
});

const countSchema = new Schema<ICashCount>({
  kind: { type: String, enum: COUNT_KINDS, required: true },
  countedMinor: { type: Number, required: true, min: 0 },
  lines: {
    type: [
      new Schema<ICashCountLine>(
        { valueMinor: { type: Number, required: true, min: 1 }, quantity: { type: Number, required: true, min: 0 } },
        { _id: false }
      ),
    ],
    default: [],
  },
  expectedMinor: { type: Number, default: null },
  varianceMinor: { type: Number, default: null },
  varianceStatus: { type: String, enum: [...VARIANCE_STATUSES, null], default: null },
  countedById: { type: Schema.Types.ObjectId, ref: "User", required: true },
  countedByName: { type: String, required: true },
  countedAt: { type: Date, required: true },
  notes: { type: String, default: null },
});

const money = { type: Number, default: 0 };

const shiftSchema = new Schema<IShift, ShiftModel>(
  {
    registerId: { type: Schema.Types.ObjectId, ref: "Register", required: true },
    cashierId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    cashierName: { type: String, required: true },
    date: { type: String, required: true },
    status: { type: String, enum: SHIFT_STATUSES, default: "open" },
    isOpen: { type: Boolean, default: true },
    openedAt: { type: Date, required: true },
    closedAt: { type: Date, default: null },
    closedById: { type: Schema.Types.ObjectId, ref: "User", default: null },
    closedByName: { type: String, default: null },
    forceClosed: { type: Boolean, default: false },
    reportId: { type: Schema.Types.ObjectId, ref: "ShiftReport", default: null },
    breaks: { type: [breakSchema], default: [] },

    openingCashMinor: { type: Number, required: true, min: 0 },
    salesCashMinor: money,
    refundsCashMinor: money,
    payInsMinor: money,
    payOutsMinor: money,
    dropsMinor: money,
    expectedAtCloseMinor: { type: Number, default: null },
    countedMinor: { type: Number, default: null },
    varianceMinor: { type: Number, default: null },
    varianceStatus: { type: String, enum: [...VARIANCE_STATUSES, null], default: null },
    toleranceMinor: { type: Number, default: null },

    transactionCount: { type: Number, default: 0 },
    totalSalesMinor: money,
    totalRefundsMinor: money,
    salesByMethodMinor: {
      cash: money,
      card: money,
      wallet: money,
      bank_transfer: money,
    },

    counts: { type: [countSchema], default: [] },
    notes: {
      opening: { type: String, default: null },
      closing: { type: String, default: null },
    },
  },
  { timestamps: true }
);

/** One running shift per register. */
shiftSchema.index({ registerId: 1 }, { unique: true, partialFilterExpression: { isOpen: true }, name: "one_open_shift_per_register" });
/** One running shift per cashier, in the whole organization. */
shiftSchema.index(
  { organizationId: 1, cashierId: 1 },
  { unique: true, partialFilterExpression: { isOpen: true }, name: "one_open_shift_per_cashier" }
);
/** Store lists, newest opened first, optionally by local date. */
shiftSchema.index({ organizationId: 1, storeId: 1, openedAt: -1 });
shiftSchema.index({ organizationId: 1, storeId: 1, date: 1 });
/** "My shifts" and the caller's running shift. */
shiftSchema.index({ organizationId: 1, cashierId: 1, openedAt: -1 });

// A shift is a ledger of the drawer: never deleted.
shiftSchema.plugin(tenantScopePlugin, { scope: "organization+store", softDelete: false });

const cleanTransform = (_doc: any, ret: any) => {
  delete ret.__v;
  return ret;
};
shiftSchema.set("toJSON", { transform: cleanTransform });
shiftSchema.set("toObject", { transform: cleanTransform });

const Shift = mongoose.model<IShift, ShiftModel>("Shift", shiftSchema);

export default Shift;
export { Shift };
