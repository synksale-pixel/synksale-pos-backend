/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Purpose: Sale model (Phase 4c checkout).
 * A completed, fully paid sale: everything its receipt or tax invoice prints, frozen at the moment
 * of sale. Never deleted, and what it printed is never edited: returns and voids are their own
 * documents (SaleReturn, 4d), which only raise the running figures kept here (each line's
 * returnedQuantityMilli, refundedMinor and refundedByMethodMinor, returnedTotalMinor, the loyalty
 * points taken back and given back, `returns`, `status`). Sales made before 4d lack them: read
 * them with `?? 0`.
 *
 * Money is stored in minor units of the organization's currency, quantities in milli units. The
 * seller, customer, tax rate and loyalty figures are snapshots, so a later edit to the store, the
 * customer, a tax rate or the points balance never changes a reprint.
 */

import mongoose, { Schema, Document } from "mongoose";
import { tenantScopePlugin } from "./plugins/tenantScope.plugin";
import { SALE_PAYMENT_METHODS, SalePaymentMethod } from "../config/currencies.config";
import { INVOICE_TYPES, SALE_STATUSES } from "../validators/sale.validator";

export type InvoiceType = (typeof INVOICE_TYPES)[number];
export type SaleStatus = (typeof SALE_STATUSES)[number];
export const TAX_PREFERENCES = ["standard", "zero_rated", "exempt", "out_of_scope"] as const;

export interface ISaleTaxComponent {
  name: string;
  rate: number;
  amountMinor: number;
}

export interface ISaleLine {
  _id: mongoose.Types.ObjectId;
  lineNo: number;
  variantId: mongoose.Types.ObjectId;
  productId: mongoose.Types.ObjectId;
  name: string;
  nameAr: string | null;
  sku: string | null;
  hsnOrSac: string | null;
  unit: string;
  quantityMilli: number;
  listPriceMinor: number;
  unitPriceMinor: number;
  priceOverridden: boolean;
  grossMinor: number;
  lineDiscountMinor: number;
  cartDiscountShareMinor: number;
  loyaltyShareMinor: number;
  taxPreference: (typeof TAX_PREFERENCES)[number];
  taxRate: { id: mongoose.Types.ObjectId; name: string; rate: number } | null;
  taxableMinor: number;
  taxMinor: number;
  taxComponents: ISaleTaxComponent[];
  totalMinor: number;
  /**
   * What the goods cost (VAT-exclusive), for the profit figures in reports; null when not known.
   * Never in a sale's response: cashiers must not see it. Absent until `migrate:sale-costs`.
   */
  costMinor?: number | null;
  /** Stock at the store right after this line; null for untracked items. */
  stockAfterMilli: number | null;
  note: string | null;
  /** (4d) Returned or voided so far. */
  returnedQuantityMilli?: number;
}

export interface ISalePayment {
  method: SalePaymentMethod;
  amountMinor: number;
  tenderedMinor: number | null;
  changeMinor: number | null;
  reference: string | null;
}

export interface ISale {
  organizationId: mongoose.Types.ObjectId;
  storeId: mongoose.Types.ObjectId;
  number: string;
  invoiceType: InvoiceType;
  status: SaleStatus;
  registerId: mongoose.Types.ObjectId;
  registerName: string;
  shiftId: mongoose.Types.ObjectId;
  cashierId: mongoose.Types.ObjectId;
  cashierName: string;
  customerId: mongoose.Types.ObjectId | null;
  customer: {
    name: string;
    phone: string | null;
    taxRegistrationNumber: string | null;
    stateCode: string | null;
    /** Saudi Arabia: the buyer's ID when they have no VAT number. Absent on sales before Tax Step 1. */
    buyerId?: { scheme: string; value: string } | null;
    address: Record<string, unknown> | null;
  } | null;
  /** The store's local date (YYYY-MM-DD). */
  date: string;
  fiscalYear: number;
  currency: { code: string; decimals: number };
  pricesIncludeTax: boolean;
  seller: {
    legalName: string;
    legalNameAr: string | null;
    taxRegistrationNumber: string | null;
    address: Record<string, unknown>;
    phone: string | null;
    email: string | null;
    headerText: string | null;
    footerText: string | null;
  };
  lines: ISaleLine[];
  totals: {
    subtotalMinor: number;
    lineDiscountsMinor: number;
    cartDiscountMinor: number;
    loyaltyValueMinor: number;
    taxableMinor: number;
    taxMinor: number;
    totalMinor: number;
    roundingAdjustmentMinor: number;
    amountDueMinor: number;
  };
  taxBreakdown: { name: string; rate: number; taxableMinor: number; amountMinor: number }[];
  payments: ISalePayment[];
  changeDueMinor: number;
  loyalty: { redeemed: number; redeemedValueMinor: number; earned: number; balance: number } | null;
  negativeStock: { variantId: mongoose.Types.ObjectId; name: string; stockAfterMilli: number }[];
  zatcaQr: string | null;
  soldAt: Date | null;
  notes: string | null;
  /** (4d) The manager whose approval allowed a discount or price change at checkout. */
  approvedBy?: { id: mongoose.Types.ObjectId; name: string } | null;
  /** (4d) Money given back so far (refund amounts, cash rounding included), and by method. */
  refundedMinor?: number;
  refundedByMethodMinor?: Partial<Record<SalePaymentMethod, number>>;
  /** (4d) Sum of the credit notes' totals (no rounding): the base of the loyalty proportion. */
  returnedTotalMinor?: number;
  /** (4d) Loyalty points taken back (of `loyalty.earned`) and given back (of `loyalty.redeemed`) so far. */
  loyaltyReversed?: number;
  loyaltyRestored?: number;
  /** (4d) The credit notes against the sale, oldest first. */
  returns?: { id: mongoose.Types.ObjectId; number: string; kind: "return" | "void"; amountMinor: number; createdAt: Date }[];
  /** (4d-2) The void. */
  voided?: {
    at: Date;
    by: { id: mongoose.Types.ObjectId; name: string };
    approvedBy: { id: mongoose.Types.ObjectId; name: string } | null;
    reason: string;
    note: string | null;
    returnId: mongoose.Types.ObjectId;
  } | null;
  createdAt?: Date;
  updatedAt?: Date;
}

export type SaleDocument = Document<mongoose.Types.ObjectId, Record<string, never>, ISale> & ISale;
export type SaleModel = mongoose.Model<ISale, Record<string, never>>;

const int = { type: Number, required: true };
const nullableText = { type: String, default: null };

const lineSchema = new Schema<ISaleLine>({
  lineNo: int,
  variantId: { type: Schema.Types.ObjectId, ref: "ProductVariant", required: true },
  productId: { type: Schema.Types.ObjectId, ref: "Product", required: true },
  name: { type: String, required: true },
  nameAr: nullableText,
  sku: nullableText,
  hsnOrSac: nullableText,
  unit: { type: String, required: true },
  quantityMilli: int,
  listPriceMinor: int,
  unitPriceMinor: int,
  priceOverridden: { type: Boolean, default: false },
  grossMinor: int,
  lineDiscountMinor: int,
  cartDiscountShareMinor: int,
  loyaltyShareMinor: int,
  taxPreference: { type: String, enum: TAX_PREFERENCES, required: true },
  taxRate: {
    type: new Schema({ id: Schema.Types.ObjectId, name: String, rate: Number }, { _id: false }),
    default: null,
  },
  taxableMinor: int,
  taxMinor: int,
  taxComponents: {
    type: [new Schema<ISaleTaxComponent>({ name: String, rate: Number, amountMinor: Number }, { _id: false })],
    default: [],
  },
  totalMinor: int,
  costMinor: { type: Number, default: null },
  stockAfterMilli: { type: Number, default: null },
  note: nullableText,
  returnedQuantityMilli: { type: Number, default: 0 },
});

const paymentSchema = new Schema<ISalePayment>(
  {
    method: { type: String, enum: SALE_PAYMENT_METHODS, required: true },
    amountMinor: int,
    tenderedMinor: { type: Number, default: null },
    changeMinor: { type: Number, default: null },
    reference: nullableText,
  },
  { _id: false }
);

const saleSchema = new Schema<ISale, SaleModel>(
  {
    number: { type: String, required: true },
    invoiceType: { type: String, enum: INVOICE_TYPES, required: true },
    status: { type: String, enum: SALE_STATUSES, default: "completed" },
    registerId: { type: Schema.Types.ObjectId, ref: "Register", required: true },
    registerName: { type: String, required: true },
    shiftId: { type: Schema.Types.ObjectId, ref: "Shift", required: true },
    cashierId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    cashierName: { type: String, required: true },
    customerId: { type: Schema.Types.ObjectId, ref: "Customer", default: null },
    customer: { type: Schema.Types.Mixed, default: null },
    date: { type: String, required: true },
    fiscalYear: int,
    currency: { code: { type: String, required: true }, decimals: int },
    pricesIncludeTax: { type: Boolean, required: true },
    seller: { type: Schema.Types.Mixed, required: true },
    lines: { type: [lineSchema], default: [] },
    totals: {
      subtotalMinor: int,
      lineDiscountsMinor: int,
      cartDiscountMinor: int,
      loyaltyValueMinor: int,
      taxableMinor: int,
      taxMinor: int,
      totalMinor: int,
      roundingAdjustmentMinor: int,
      amountDueMinor: int,
    },
    taxBreakdown: {
      type: [new Schema({ name: String, rate: Number, taxableMinor: Number, amountMinor: Number }, { _id: false })],
      default: [],
    },
    payments: { type: [paymentSchema], default: [] },
    changeDueMinor: { type: Number, default: 0 },
    loyalty: {
      type: new Schema(
        { redeemed: Number, redeemedValueMinor: Number, earned: Number, balance: Number },
        { _id: false }
      ),
      default: null,
    },
    negativeStock: {
      type: [
        new Schema(
          { variantId: Schema.Types.ObjectId, name: String, stockAfterMilli: Number },
          { _id: false }
        ),
      ],
      default: [],
    },
    zatcaQr: nullableText,
    soldAt: { type: Date, default: null },
    notes: nullableText,
    approvedBy: { type: new Schema({ id: Schema.Types.ObjectId, name: String }, { _id: false }), default: null },
    refundedMinor: { type: Number, default: 0 },
    refundedByMethodMinor: { type: Schema.Types.Mixed, default: () => ({}) },
    returnedTotalMinor: { type: Number, default: 0 },
    loyaltyReversed: { type: Number, default: 0 },
    loyaltyRestored: { type: Number, default: 0 },
    returns: {
      type: [
        new Schema(
          { id: Schema.Types.ObjectId, number: String, kind: String, amountMinor: Number, createdAt: Date },
          { _id: false }
        ),
      ],
      default: [],
    },
    voided: { type: Schema.Types.Mixed, default: null },
  },
  { timestamps: true }
);

/** One number per store (the number carries the fiscal year). */
saleSchema.index({ organizationId: 1, storeId: 1, number: 1 }, { unique: true });
/** Store lists, newest first, and by local date. */
saleSchema.index({ organizationId: 1, storeId: 1, createdAt: -1 });
saleSchema.index({ organizationId: 1, storeId: 1, date: 1 });
/** Across stores, newest first. */
saleSchema.index({ organizationId: 1, createdAt: -1 });
/** A shift's sales, a cashier's, a customer's, an item's. */
saleSchema.index({ organizationId: 1, shiftId: 1, createdAt: -1 });
saleSchema.index({ organizationId: 1, cashierId: 1, createdAt: -1 });
saleSchema.index({ organizationId: 1, customerId: 1, createdAt: -1 });
saleSchema.index({ organizationId: 1, "lines.variantId": 1, createdAt: -1 });

// A sale is a ledger document: never deleted in any form.
saleSchema.plugin(tenantScopePlugin, { scope: "organization+store", softDelete: false });

const cleanTransform = (_doc: any, ret: any) => {
  delete ret.__v;
  return ret;
};
saleSchema.set("toJSON", { transform: cleanTransform });
saleSchema.set("toObject", { transform: cleanTransform });

const Sale = mongoose.model<ISale, SaleModel>("Sale", saleSchema);

export default Sale;
export { Sale };
