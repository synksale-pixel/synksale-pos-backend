/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Purpose: Organization model definition.
 * Organization represents a tenant in our system. All other models (Store, User, Product, etc.)
 * are scoped under an Organization.
 */

import mongoose, { Schema, Document } from "mongoose";
import {
  CURRENCY_CODES,
  DEFAULT_CURRENCY,
  SALE_PAYMENT_METHODS,
  SalePaymentMethod,
} from "../config/currencies.config";

export interface IOrganization {
  name: string;
  slug: string;
  contactEmail: string;
  contactPhone: string;
  applicantEmail?: string;
  isActive: boolean;
  isDelete: boolean;
  approvalStatus: "pending" | "approved" | "rejected";
  approvedBy: mongoose.Types.ObjectId | null;
  approvedAt: Date | null;
  rejectedBy: mongoose.Types.ObjectId | null;
  rejectedAt: Date | null;
  rejectionReason: string | null;
  /** Set while a Super Admin has suspended the organization (isActive false); cleared on reactivation. */
  suspendedBy?: mongoose.Types.ObjectId | null;
  suspendedAt?: Date | null;
  suspensionReason?: string | null;
  /** Registered legal name printed on documents; falls back to `name` when null. */
  legalName: string | null;
  /** Arabic legal name for Saudi receipts and the ZATCA QR code. */
  legalNameAr?: string | null;
  /** VAT Tax Registration Number (TRN). Null when the business is not VAT-registered. */
  taxRegistrationNumber: string | null;
  settings: {
    /** ISO 4217 code. Fixed per organization: every store must be in a country that uses it. */
    currency: string;
    timezone: string;
    /**
     * First month (1-12) of the fiscal year; sale numbers restart then. Absent on organizations
     * created before Phase 4a-1: read through salesSettings(), which falls back to the country's.
     */
    fiscalYearStartMonth?: number;
    inventory: {
      /** When false (default), a sale or adjustment can never take stock below zero. */
      allowNegativeStock: boolean;
    };
    sales: {
      /** When true (default), selling prices are entered VAT-inclusive and VAT is backed out. */
      pricesIncludeTax: boolean;
      /** Methods the till offers, always including cash. Absent before 4a-1 (country default). */
      paymentMethods?: SalePaymentMethod[];
      /** Cash tender rounding step as a decimal string from the currency's list; null = off. */
      cashRounding?: string | null;
      /** Discount cap (percent) for sale:discount; null = no cap. */
      maxDiscountPercent?: number | null;
    };
    /**
     * Loyalty points programme, shared by every store. Fields absent until first saved: read
     * through loyaltySettings() (organization.service), which fills in the defaults.
     */
    loyalty?: {
      enabled?: boolean;
      earnPoints?: number;
      /** Money paid per earnPoints, in minor units. */
      earnPerMinor?: number;
      /** Money one point takes off a bill, in minor units. */
      pointValueMinor?: number;
      minRedeemPoints?: number;
      maxRedeemPercent?: number;
      /** Months until earned points expire; 0 = never. */
      expiryMonths?: number;
    };
  };
  createdAt?: Date;
  updatedAt?: Date;
}

export type OrganizationDocument = Document<
  mongoose.Types.ObjectId,
  Record<string, never>,
  IOrganization
> &
  IOrganization;

export type OrganizationModel = mongoose.Model<
  IOrganization,
  Record<string, never>
>;

const organizationSchema = new Schema<IOrganization, OrganizationModel>(
  {
    name: {
      type: String,
      required: [true, "Organization name is required"],
      trim: true,
    },
    slug: {
      type: String,
      required: [true, "Organization slug is required"],
      unique: true,
      lowercase: true,
      trim: true,
      index: true, // Crucial for quick tenant lookups by subdomain/URL slug
    },
    contactEmail: {
      type: String,
      required: [true, "Contact email is required"],
      trim: true,
      lowercase: true,
    },
    contactPhone: {
      type: String,
      required: [true, "Contact phone is required"],
      trim: true,
    },
    // Admin email used to apply; denormalized so the DB can enforce one pending
    // application per applicant (see partial unique index below).
    applicantEmail: {
      type: String,
      trim: true,
      lowercase: true,
    },
    isActive: {
      type: Boolean,
      default: true,
      index: true, // Quick checks to verify if a tenant is active/suspended
    },
    isDelete: {
      type: Boolean,
      default: false,
      index: true, // Supports soft delete
    },
    // ===== Sales-Assisted Onboarding Gate =====
    // Orthogonal to `isActive`: approvalStatus gates whether the tenant is allowed to
    // authenticate at all; isActive continues to represent post-approval suspension.
    approvalStatus: {
      type: String,
      enum: ["pending", "approved", "rejected"],
      default: "pending",
      index: true,
    },
    approvedBy: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    approvedAt: {
      type: Date,
      default: null,
    },
    rejectedBy: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    rejectedAt: {
      type: Date,
      default: null,
    },
    rejectionReason: {
      type: String,
      default: null,
    },
    suspendedBy: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    suspendedAt: {
      type: Date,
      default: null,
    },
    suspensionReason: {
      type: String,
      default: null,
    },
    legalName: {
      type: String,
      trim: true,
      default: null,
    },
    legalNameAr: {
      type: String,
      trim: true,
      default: null,
    },
    taxRegistrationNumber: {
      type: String,
      trim: true,
      uppercase: true,
      default: null,
    },
    settings: {
      currency: {
        type: String,
        enum: CURRENCY_CODES,
        default: DEFAULT_CURRENCY,
      },
      timezone: {
        type: String,
        required: [true, "Default timezone is required"],
      },
      // No schema default: an absent value means "the country's default" (see salesSettings()).
      fiscalYearStartMonth: { type: Number, min: 1, max: 12 },
      inventory: {
        allowNegativeStock: {
          type: Boolean,
          default: false,
        },
      },
      sales: {
        pricesIncludeTax: {
          type: Boolean,
          default: true,
        },
        paymentMethods: {
          type: [{ type: String, enum: SALE_PAYMENT_METHODS }],
          default: undefined,
        },
        cashRounding: { type: String, default: null },
        maxDiscountPercent: { type: Number, min: 0, max: 100, default: null },
      },
      // No schema defaults: absent fields mean "the default" (see loyaltySettings()).
      loyalty: {
        enabled: { type: Boolean },
        earnPoints: { type: Number, min: 0 },
        earnPerMinor: { type: Number, min: 1 },
        pointValueMinor: { type: Number, min: 1 },
        minRedeemPoints: { type: Number, min: 0 },
        maxRedeemPercent: { type: Number, min: 0, max: 100 },
        expiryMonths: { type: Number, min: 0 },
      },
    },
  },
  {
    timestamps: true, // Automatically manages createdAt and updatedAt fields
  }
);

// Serves the signup duplicate check, which must also match approved orgs (the partial
// unique index below covers pending only).
organizationSchema.index({ applicantEmail: 1, approvalStatus: 1 });

// One pending application per applicant email, enforced by MongoDB so concurrent
// signups cannot both slip past the read-then-write check in the signup service.
// The $type clause keeps legacy docs without applicantEmail out of the index.
organizationSchema.index(
  { applicantEmail: 1 },
  {
    unique: true,
    partialFilterExpression: {
      approvalStatus: "pending",
      applicantEmail: { $type: "string" },
    },
  }
);

// ==========================================
// Pre-query Hooks (Soft Delete Filter)
// ==========================================
organizationSchema.pre(/^find|countDocuments/, function (this: any, next) {
  const filter = this.getFilter();
  if (filter.isDelete === undefined) {
    filter.isDelete = { $ne: true };
  }
  next();
});

// TODO: Implement automatic slug generation from name if not provided.
// Since we don't have a shared slug helper yet, this will be handled in services/controllers for now.

// ==========================================
// Schema Options & Transforms
// ==========================================
const cleanTransform = (_doc: any, ret: any) => {
  delete ret.__v;
  return ret;
};

organizationSchema.set("toJSON", {
  transform: cleanTransform,
  virtuals: true,
});

organizationSchema.set("toObject", {
  transform: cleanTransform,
  virtuals: true,
});

const Organization = mongoose.model<IOrganization, OrganizationModel>(
  "Organization",
  organizationSchema
);

export default Organization;
export { Organization };
