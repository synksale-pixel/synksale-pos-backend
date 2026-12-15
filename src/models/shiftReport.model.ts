/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Purpose: Shift close report model.
 * One per shift, written in the transaction that closes it. Every figure, name and text line is a
 * snapshot: a later return, rename or stock change never rewrites it. Only `readBy` (the users who
 * marked it read) changes afterwards.
 *
 * Money is stored in minor units and quantities in thousandths, like the documents it sums.
 */

import mongoose, { Schema, Document } from "mongoose";
import { tenantScopePlugin } from "./plugins/tenantScope.plugin";
import { SalePaymentMethod } from "../config/currencies.config";
import { VARIANCE_STATUSES } from "../validators/shift.validator";
import type { VarianceStatus } from "./shift.model";

type ObjectId = mongoose.Types.ObjectId;

export type MethodAmounts = Record<SalePaymentMethod, number>;

export interface IReportRef {
  id: ObjectId;
  name: string;
}

export interface IReportTopItem {
  variantId: ObjectId;
  productId: ObjectId;
  name: string;
  sku: string | null;
  quantityMilli: number;
  totalMinor: number;
}

export interface IReportStockItem {
  variantId: ObjectId;
  name: string;
  sku: string | null;
  quantityMilli: number;
  reorderPoint: number | null;
}

export interface IReportLatePurchaseOrder {
  id: ObjectId;
  number: string;
  vendor: IReportRef;
  expectedDate: string;
  daysLate: number;
}

export interface IReportStoreAlerts {
  outOfStock: { count: number; items: IReportStockItem[] };
  belowReorderPoint: { count: number; items: IReportStockItem[] };
  latePurchaseOrders: { count: number; items: IReportLatePurchaseOrder[] };
}

export interface IReportComparison {
  shiftId: ObjectId;
  date: string;
  netSalesMinor: number;
  changeMinor: number;
  changePercent: number | null;
}

export interface IShiftReport {
  organizationId: ObjectId;
  storeId: ObjectId;
  storeName: string;
  shiftId: ObjectId;
  registerId: ObjectId;
  registerName: string;
  cashierId: ObjectId;
  cashierName: string;
  closedById: ObjectId;
  closedByName: string;
  forceClosed: boolean;
  /** The store's local date the shift opened (YYYY-MM-DD). */
  date: string;
  sequence: number;
  openedAt: Date;
  closedAt: Date;
  timezone: string;
  currency: { code: string; decimals: number };
  sales: {
    count: number;
    totalMinor: number;
    averageBillMinor: number;
    discountsMinor: number;
    taxMinor: number;
    byMethodMinor: MethodAmounts;
  };
  refunds: {
    count: number;
    totalMinor: number;
    returns: { count: number; totalMinor: number };
    voids: { count: number; totalMinor: number };
    byMethodMinor: MethodAmounts;
  };
  netSalesMinor: number;
  netByMethodMinor: MethodAmounts;
  cash: {
    openingMinor: number;
    salesCashMinor: number;
    refundsCashMinor: number;
    payInsMinor: number;
    payOutsMinor: number;
    dropsMinor: number;
    expectedMinor: number;
    countedMinor: number;
    varianceMinor: number;
    toleranceMinor: number;
  };
  /** Of the close; kept at the top level because the lists filter on it. */
  varianceStatus: VarianceStatus;
  topItems: IReportTopItem[];
  comparison: IReportComparison | null;
  storeAlerts: IReportStoreAlerts;
  text: { title: string; shift: string[]; store: string[] };
  /** Users who marked it read. */
  readBy: ObjectId[];
  createdAt?: Date;
}

export type ShiftReportDocument = Document<ObjectId, Record<string, never>, IShiftReport> & IShiftReport;
export type ShiftReportModel = mongoose.Model<IShiftReport, Record<string, never>>;

const id = { type: Schema.Types.ObjectId, required: true };
const int = { type: Number, required: true };
const text = { type: String, required: true };

// Nested snapshots are written once by the builder and never queried, so they are kept as Mixed.
const snapshot = { type: Schema.Types.Mixed, required: true };

const shiftReportSchema = new Schema<IShiftReport, ShiftReportModel>(
  {
    storeName: text,
    shiftId: { ...id, ref: "Shift" },
    registerId: { ...id, ref: "Register" },
    registerName: text,
    cashierId: { ...id, ref: "User" },
    cashierName: text,
    closedById: { ...id, ref: "User" },
    closedByName: text,
    forceClosed: { type: Boolean, default: false },
    date: text,
    sequence: int,
    openedAt: { type: Date, required: true },
    closedAt: { type: Date, required: true },
    timezone: text,
    currency: { code: text, decimals: int },
    sales: snapshot,
    refunds: snapshot,
    netSalesMinor: int,
    netByMethodMinor: snapshot,
    cash: snapshot,
    varianceStatus: { type: String, enum: VARIANCE_STATUSES, required: true },
    topItems: { type: [Schema.Types.Mixed], default: [] } as any,
    comparison: { type: Schema.Types.Mixed, default: null },
    storeAlerts: snapshot,
    text: snapshot,
    readBy: { type: [Schema.Types.ObjectId], default: [] },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

/** One report per shift. */
shiftReportSchema.index({ shiftId: 1 }, { unique: true });
/** Lists, newest closed first: one store, and across stores. */
shiftReportSchema.index({ organizationId: 1, storeId: 1, closedAt: -1 });
shiftReportSchema.index({ organizationId: 1, closedAt: -1 });

// Part of the shift's ledger: never deleted.
shiftReportSchema.plugin(tenantScopePlugin, { scope: "organization+store", softDelete: false });

const ShiftReport = mongoose.model<IShiftReport, ShiftReportModel>("ShiftReport", shiftReportSchema);

export default ShiftReport;
export { ShiftReport };
