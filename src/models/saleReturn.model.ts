/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Purpose: SaleReturn model (Phase 4d returns and voids).
 * A credit note: a return of some of a sale's items, or the void of the whole sale. Numbered in
 * the store's credit-note series (`{invoicePrefix}-{YY}-R000045`, shared by returns and voids),
 * frozen when made: never edited, never deleted. The sale it refers to only has its returned
 * quantities and refunded amount raised (sale.model.ts).
 *
 * Money in minor units of the sale's currency, quantities in milli units. The seller, customer and
 * tax figures are copied from the sale, so the credit note mirrors the invoice it corrects.
 */

import mongoose, { Schema, Document } from "mongoose";
import { tenantScopePlugin } from "./plugins/tenantScope.plugin";
import { SALE_PAYMENT_METHODS, SalePaymentMethod } from "../config/currencies.config";
import { INVOICE_TYPES } from "../validators/sale.validator";
import { RETURN_KINDS, RETURN_REASONS } from "../validators/saleReturn.validator";
import { ISale, ISaleTaxComponent, TAX_PREFERENCES } from "./sale.model";

export type ReturnKind = (typeof RETURN_KINDS)[number];
export type ReturnReason = (typeof RETURN_REASONS)[number];

export interface ISaleReturnLine {
  _id: mongoose.Types.ObjectId;
  saleLineId: mongoose.Types.ObjectId;
  lineNo: number;
  variantId: mongoose.Types.ObjectId;
  productId: mongoose.Types.ObjectId;
  name: string;
  nameAr: string | null;
  sku: string | null;
  hsnOrSac: string | null;
  unit: string;
  quantityMilli: number;
  unitPriceMinor: number;
  taxPreference: (typeof TAX_PREFERENCES)[number];
  taxRate: { id: mongoose.Types.ObjectId; name: string; rate: number } | null;
  taxableMinor: number;
  taxMinor: number;
  taxComponents: ISaleTaxComponent[];
  totalMinor: number;
  /**
   * The cost taken back off the sale's: 0 when the goods were not kept (still a cost), null when
   * the sale line's cost is not known. Absent until `migrate:sale-costs`.
   */
  costMinor?: number | null;
  restocked: boolean;
}

export interface ISaleRefund {
  method: SalePaymentMethod;
  amountMinor: number;
  reference: string | null;
}

export interface ISaleReturn {
  organizationId: mongoose.Types.ObjectId;
  storeId: mongoose.Types.ObjectId;
  number: string;
  kind: ReturnKind;
  saleId: mongoose.Types.ObjectId;
  saleNumber: string;
  saleDate: string;
  invoiceType: (typeof INVOICE_TYPES)[number];
  registerId: mongoose.Types.ObjectId;
  registerName: string;
  /** The processing shift: cash came out of its drawer. */
  shiftId: mongoose.Types.ObjectId;
  cashierId: mongoose.Types.ObjectId;
  cashierName: string;
  approvedBy: { id: mongoose.Types.ObjectId; name: string } | null;
  customerId: mongoose.Types.ObjectId | null;
  customer: ISale["customer"];
  reason: ReturnReason;
  note: string | null;
  /** The store's local date it was processed (YYYY-MM-DD). */
  date: string;
  fiscalYear: number;
  currency: { code: string; decimals: number };
  seller: ISale["seller"];
  lines: ISaleReturnLine[];
  totals: {
    taxableMinor: number;
    taxMinor: number;
    totalMinor: number;
    roundingAdjustmentMinor: number;
    amountRefundedMinor: number;
  };
  taxBreakdown: { name: string; rate: number; taxableMinor: number; amountMinor: number }[];
  refunds: ISaleRefund[];
  loyalty: { reversed: number; restored: number; balance: number } | null;
  zatcaQr: string | null;
  createdAt?: Date;
  updatedAt?: Date;
}

export type SaleReturnDocument = Document<mongoose.Types.ObjectId, Record<string, never>, ISaleReturn> & ISaleReturn;
export type SaleReturnModel = mongoose.Model<ISaleReturn, Record<string, never>>;

const int = { type: Number, required: true };
const nullableText = { type: String, default: null };
const personRef = new Schema({ id: Schema.Types.ObjectId, name: String }, { _id: false });

const lineSchema = new Schema<ISaleReturnLine>({
  saleLineId: { type: Schema.Types.ObjectId, required: true },
  lineNo: int,
  variantId: { type: Schema.Types.ObjectId, ref: "ProductVariant", required: true },
  productId: { type: Schema.Types.ObjectId, ref: "Product", required: true },
  name: { type: String, required: true },
  nameAr: nullableText,
  sku: nullableText,
  hsnOrSac: nullableText,
  unit: { type: String, required: true },
  quantityMilli: int,
  unitPriceMinor: int,
  taxPreference: { type: String, enum: TAX_PREFERENCES, required: true },
  taxRate: { type: new Schema({ id: Schema.Types.ObjectId, name: String, rate: Number }, { _id: false }), default: null },
  taxableMinor: int,
  taxMinor: int,
  taxComponents: {
    type: [new Schema<ISaleTaxComponent>({ name: String, rate: Number, amountMinor: Number }, { _id: false })],
    default: [],
  },
  totalMinor: int,
  costMinor: { type: Number, default: null },
  restocked: { type: Boolean, default: false },
});

const saleReturnSchema = new Schema<ISaleReturn, SaleReturnModel>(
  {
    number: { type: String, required: true },
    kind: { type: String, enum: RETURN_KINDS, required: true },
    saleId: { type: Schema.Types.ObjectId, ref: "Sale", required: true },
    saleNumber: { type: String, required: true },
    saleDate: { type: String, required: true },
    invoiceType: { type: String, enum: INVOICE_TYPES, required: true },
    registerId: { type: Schema.Types.ObjectId, ref: "Register", required: true },
    registerName: { type: String, required: true },
    shiftId: { type: Schema.Types.ObjectId, ref: "Shift", required: true },
    cashierId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    cashierName: { type: String, required: true },
    approvedBy: { type: personRef, default: null },
    customerId: { type: Schema.Types.ObjectId, ref: "Customer", default: null },
    customer: { type: Schema.Types.Mixed, default: null },
    reason: { type: String, enum: RETURN_REASONS, required: true },
    note: nullableText,
    date: { type: String, required: true },
    fiscalYear: int,
    currency: { code: { type: String, required: true }, decimals: int },
    seller: { type: Schema.Types.Mixed, required: true },
    lines: { type: [lineSchema], default: [] },
    totals: {
      taxableMinor: int,
      taxMinor: int,
      totalMinor: int,
      roundingAdjustmentMinor: int,
      amountRefundedMinor: int,
    },
    taxBreakdown: {
      type: [new Schema({ name: String, rate: Number, taxableMinor: Number, amountMinor: Number }, { _id: false })],
      default: [],
    },
    refunds: {
      type: [
        new Schema<ISaleRefund>(
          { method: { type: String, enum: SALE_PAYMENT_METHODS, required: true }, amountMinor: int, reference: nullableText },
          { _id: false }
        ),
      ],
      default: [],
    },
    loyalty: {
      type: new Schema({ reversed: Number, restored: Number, balance: Number }, { _id: false }),
      default: null,
    },
    zatcaQr: nullableText,
  },
  { timestamps: true }
);

/** One number per store (the number carries the fiscal year). */
saleReturnSchema.index({ organizationId: 1, storeId: 1, number: 1 }, { unique: true });
/** Store lists newest first, by local date; across stores; a sale's, a shift's, a cashier's, a customer's. */
saleReturnSchema.index({ organizationId: 1, storeId: 1, createdAt: -1 });
saleReturnSchema.index({ organizationId: 1, storeId: 1, date: 1 });
saleReturnSchema.index({ organizationId: 1, createdAt: -1 });
saleReturnSchema.index({ organizationId: 1, saleId: 1 });
saleReturnSchema.index({ organizationId: 1, shiftId: 1, createdAt: -1 });
saleReturnSchema.index({ organizationId: 1, cashierId: 1, createdAt: -1 });
saleReturnSchema.index({ organizationId: 1, customerId: 1, createdAt: -1 });

// A credit note is a ledger document: never deleted in any form.
saleReturnSchema.plugin(tenantScopePlugin, { scope: "organization+store", softDelete: false });

const cleanTransform = (_doc: any, ret: any) => {
  delete ret.__v;
  return ret;
};
saleReturnSchema.set("toJSON", { transform: cleanTransform });
saleReturnSchema.set("toObject", { transform: cleanTransform });

const SaleReturn = mongoose.model<ISaleReturn, SaleReturnModel>("SaleReturn", saleReturnSchema);

export default SaleReturn;
export { SaleReturn };
