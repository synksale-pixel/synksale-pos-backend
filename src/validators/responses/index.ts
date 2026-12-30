/**
 * Purpose: Response body schemas (Zod + OpenAPI metadata) used by the API documentation.
 * These describe what controllers actually return (see ApiResponse and the global error handler).
 * SENSITIVE FIELDS (passwordHash, refreshTokens, inviteToken hash, inviteTokenExpiresAt) are
 * intentionally absent: the User model's toObject/toJSON transform strips them.
 */

import "../../config/openapi.registry"; // must load first: enables .openapi() on Zod
import { z } from "zod";
import { SALE_PAYMENT_METHODS } from "../../config/currencies.config";

// ---------- Envelopes ----------

/** Wraps a data schema in the standard ApiResponse success envelope. */
export function successEnvelope<T extends z.ZodTypeAny>(
  name: string,
  data: T,
  exampleMessage: string,
  statusCode = 200
) {
  return z
    .object({
      success: z.literal(true),
      statusCode: z.number().int().openapi({ example: statusCode }),
      message: z.string().openapi({ example: exampleMessage }),
      data,
    })
    .openapi(name);
}

/** Standard envelope for data-less successes (data is null). */
export const NullDataSuccessSchema = (name: string, message: string) =>
  successEnvelope(name, z.null(), message);

/** Shape of every error response produced by the global error handler. */
export const ErrorResponseSchema = z
  .object({
    success: z.literal(false),
    statusCode: z.number().int().openapi({ example: 400 }),
    message: z.string().openapi({
      example: "Request Validation Failed: email: Invalid email format.",
    }),
    code: z.string().optional().openapi({
      description:
        "Stable machine-readable error code. OPTIONAL: present only when the server set one, so switch on it when you need to tell errors with the same status apart. Values: `VALIDATION_FAILED` (Zod/Mongoose validation 400), `DUPLICATE` (unique-index 409), plus domain codes such as `TAX_RATE_NAME_TAKEN`, `TAX_RATE_IS_DEFAULT`, `TAX_RATE_INACTIVE`, `TAX_RATE_NOT_FOUND`, `TAX_RATE_IN_USE`, `STORE_COUNTRY_CURRENCY_MISMATCH`, `CURRENCY_STORE_MISMATCH`, `CURRENCY_LOCKED`, `ORGANIZATION_NOT_FOUND`, and the catalog codes `CATEGORY_NOT_FOUND`, `CATEGORY_NAME_TAKEN`, `CATEGORY_IN_USE`, `CATEGORY_HAS_CHILDREN`, `CATEGORY_DEPTH_EXCEEDED`, `CATEGORY_CYCLE`, `PRODUCT_NOT_FOUND`, `VARIANT_NOT_FOUND`, `SKU_TAKEN`, `BARCODE_TAKEN`, `TAX_RATE_REQUIRED`, `PRODUCT_IS_VARIANT_ITEM`, `PRODUCT_NOT_VARIANT_ITEM`, `ATTRIBUTE_OPTION_IN_USE`, `ATTRIBUTES_LOCKED`, `VARIANT_COMBINATION_TAKEN`, `LAST_ACTIVE_VARIANT`, `TOO_MANY_DECIMALS`, `INVALID_AMOUNT`, `AMOUNT_OUT_OF_RANGE`, `PRODUCT_IN_USE`, `VARIANT_IN_USE`, and the stock codes `STORE_NOT_FOUND`, `STORE_INACTIVE`, `VARIANT_NOT_STOCKED`, `INSUFFICIENT_STOCK`, `UNIT_LOCKED`, `STOCK_ON_HAND`, `ADJUSTMENT_NOT_FOUND`, `TRANSFER_NOT_FOUND`, `IDEMPOTENCY_KEY_REUSED`, `IDEMPOTENCY_IN_PROGRESS`, and the vendor codes `VENDOR_NOT_FOUND`, `VENDOR_NAME_TAKEN`, `VENDOR_INACTIVE`, `VENDOR_IN_USE`. Most older errors (401/403, plain 404/409) carry no code.",
      example: "TAX_RATE_NAME_TAKEN",
    }),
    requestId: z.string().uuid().openapi({
      description: "Correlation ID (also sent in the X-Request-Id response header).",
      example: "3f1c2b7e-8d54-4c1a-9a6e-2b0f6d1e4a77",
    }),
    errors: z.array(z.any()).openapi({
      description:
        "Detail items; often empty. Coded domain errors use `{ field?, code?, message?, meta? }` where `meta` carries values for the UI message (e.g. `{ countryCode, organizationCurrency }`). For 400 validation errors these are Zod issues ({ code, path, message, ... }); for E11000 409 conflicts it may contain the duplicate key values.",
      example: [
        { code: "invalid_string", validation: "email", path: ["email"], message: "Invalid email format." },
      ],
    }),
    stack: z.string().optional().openapi({
      description: "Only present when the server runs in development mode. Never present in production.",
    }),
  })
  .openapi("ErrorResponse");

/** The pagination block returned by every paginated list endpoint. */
export const PaginationSchema = z
  .object({
    page: z.number().int().openapi({ example: 1 }),
    limit: z.number().int().openapi({ example: 20 }),
    total: z.number().int().openapi({ description: "Total matching records.", example: 42 }),
    totalPages: z.number().int().openapi({ example: 3 }),
  })
  .openapi("Pagination");

// ---------- Domain objects ----------

const objectId = (example: string, description?: string) =>
  z.string().openapi({ description, example });

const isoDate = (example: string) => z.string().datetime().openapi({ example });

const money = (example: string | null, description?: string) =>
  z.string().openapi({
    description: description ?? "Decimal string at the organization's currency decimals.",
    example: example as string,
  });

export const StoreAccessSchema = z
  .object({
    _id: objectId("665f1c2e8a4b3c0012ab3500"),
    id: objectId("665f1c2e8a4b3c0012ab3500"),
    storeId: objectId("665f1c2e8a4b3c0012ab34ef", "Store the user is assigned to."),
    roleId: objectId("665f1c2e8a4b3c0012ab34cd", "Store-scoped role the user holds at that store."),
  })
  .openapi("StoreAccess");

/** User as returned by login/refresh/invite/accept-invite/platform profile (references are bare IDs). */
export const UserSchema = z
  .object({
    _id: objectId("665f1c2e8a4b3c0012ab3401"),
    id: objectId("665f1c2e8a4b3c0012ab3401", "Same value as _id (Mongoose virtual)."),
    organizationId: objectId("665f1c2e8a4b3c0012ab3300", "Owning organization. null for Super Admins.").nullable(),
    email: z.string().email().openapi({ example: "rohan@sharmastore.in" }),
    firstName: z.string().openapi({ example: "Rohan" }),
    lastName: z.string().openapi({ example: "Sharma" }),
    isSuperAdmin: z.boolean().openapi({ example: false }),
    orgRoleId: objectId(
      "665f1c2e8a4b3c0012ab34cd",
      "Organization-wide role (e.g. org_admin). null if the user only has store-level roles."
    ).nullable(),
    storeAccess: z.array(StoreAccessSchema).openapi({
      description: "Per-store role assignments (store-scoped staff).",
    }),
    isActive: z.boolean().openapi({ description: "false until an invite is accepted.", example: true }),
    isDelete: z.boolean().openapi({ description: "Soft-delete flag.", example: false }),
    lastLoginAt: isoDate("2026-05-01T09:30:00.000Z").nullable(),
    inviteStatus: z.enum(["pending", "accepted"]).optional().openapi({ example: "accepted" }),
    createdAt: isoDate("2026-04-20T10:00:00.000Z"),
    updatedAt: isoDate("2026-05-01T09:30:00.000Z"),
  })
  .openapi("User");

export const OrganizationSummarySchema = z
  .object({
    id: objectId("665f1c2e8a4b3c0012ab3300"),
    name: z.string().openapi({ example: "Sharma General Store" }),
    slug: z.string().openapi({ example: "sharma-general-store" }),
  })
  .openapi("OrganizationSummary");

export const ApprovalStatusSchema = z
  .enum(["pending", "approved", "rejected"])
  .openapi("ApprovalStatus", { example: "pending" });

/** Full organization document (Super Admin review endpoints, and embedded in tenant /auth/me). */
export const OrganizationSchema = z
  .object({
    _id: objectId("665f1c2e8a4b3c0012ab3300"),
    id: objectId("665f1c2e8a4b3c0012ab3300"),
    name: z.string().openapi({ example: "Sharma General Store" }),
    slug: z.string().openapi({ example: "sharma-general-store" }),
    contactEmail: z.string().openapi({ example: "contact@sharmastore.in" }),
    contactPhone: z.string().openapi({ example: "+91 98765 43210" }),
    legalName: z.string().nullable().optional().openapi({
      description: "Registered legal name printed on documents. null/absent when not set.",
      example: "Al Noor Trading W.L.L.",
    }),
    taxRegistrationNumber: z.string().nullable().optional().openapi({
      description: "VAT Tax Registration Number (TRN). null/absent when the business is not VAT-registered.",
      example: "220000123400002",
    }),
    applicantEmail: z.string().optional().openapi({
      description: "Admin email that submitted the application.",
      example: "rohan@sharmastore.in",
    }),
    isActive: z.boolean().openapi({ description: "false = suspended tenant.", example: true }),
    isDelete: z.boolean().openapi({ example: false }),
    approvalStatus: ApprovalStatusSchema,
    approvedBy: objectId("665f1c2e8a4b3c0012ab3001", "Super Admin user ID.").nullable(),
    approvedAt: isoDate("2026-04-21T08:00:00.000Z").nullable(),
    rejectedBy: objectId("665f1c2e8a4b3c0012ab3001", "Super Admin user ID.").nullable(),
    rejectedAt: isoDate("2026-04-21T08:00:00.000Z").nullable(),
    rejectionReason: z.string().nullable().openapi({ example: null as unknown as string }),
    suspendedBy: objectId("665f1c2e8a4b3c0012ab3001", "Super Admin user ID while suspended.")
      .nullable()
      .optional(),
    suspendedAt: isoDate("2026-12-03T08:00:00.000Z").nullable().optional(),
    suspensionReason: z.string().nullable().optional().openapi({
      description: "Why the organization is suspended; null when it is not. Cleared on reactivation (the audit log keeps it).",
      example: null as unknown as string,
    }),
    settings: z.object({
      currency: z.string().openapi({
        description: "ISO 4217 code: BHD (default), KWD, OMR, AED, QAR, SAR or INR.",
        example: "BHD",
      }),
      timezone: z.string().openapi({ example: "Asia/Bahrain" }),
      inventory: z
        .object({
          allowNegativeStock: z.boolean().openapi({
            description: "Whether stock adjustments may take stock below zero. Sales ignore it (a sale may always go below zero and flags the item for a recount); stock transfers always need enough stock at the source store.",
            example: false,
          }),
        })
        .optional()
        .openapi({ description: "May be absent on organizations created before this setting existed." }),
      sales: z
        .object({
          pricesIncludeTax: z.boolean().openapi({
            description: "Whether selling prices are entered VAT-inclusive.",
            example: true,
          }),
        })
        .optional()
        .openapi({ description: "May be absent on organizations created before this setting existed (treated as true)." }),
    }),
    createdAt: isoDate("2026-04-20T10:00:00.000Z"),
    updatedAt: isoDate("2026-04-21T08:00:00.000Z"),
  })
  .openapi("Organization");

/** Tenant-side organization profile (GET/PATCH /organization), shaped by toProfile(). */
export const OrganizationProfileSchema = z
  .object({
    id: objectId("665f1c2e8a4b3c0012ab3300"),
    name: z.string().openapi({ example: "Al Noor Trading" }),
    slug: z.string().openapi({ example: "al-noor-trading" }),
    legalName: z.string().nullable().openapi({ example: "Al Noor Trading W.L.L." }),
    legalNameAr: z.string().nullable().openapi({
      description: "Arabic legal name (Saudi receipts, ZATCA QR).",
      example: "شركة النور للتجارة",
    }),
    taxRegistrationNumber: z.string().nullable().openapi({ example: "220000123400002" }),
    contactEmail: z.string().openapi({ example: "contact@alnoor.bh" }),
    contactPhone: z.string().openapi({ example: "+973 1700 0000" }),
    settings: z.object({
      currency: z.string().openapi({ example: "BHD" }),
      timezone: z.string().openapi({ example: "Asia/Bahrain" }),
      fiscalYearStartMonth: z.number().int().openapi({
        description: "First month of the fiscal year (receipt numbers restart).",
        example: 1,
      }),
      inventory: z.object({
        allowNegativeStock: z.boolean().openapi({ example: false }),
      }),
      sales: z.object({
        pricesIncludeTax: z.boolean().openapi({
          description: "Selling prices are VAT-inclusive (default true). Cost prices are always VAT-exclusive.",
          example: true,
        }),
        paymentMethods: z.array(z.enum(SALE_PAYMENT_METHODS)).openapi({
          description: "Payment methods the till offers, always including cash. wallet = any digital wallet or instant payment (label it UPI in India).",
          example: ["cash", "card", "bank_transfer"],
        }),
        cashRounding: z.string().nullable().openapi({
          description: "Cash rounding step as a decimal string, or null when off.",
          example: "0.25",
        }),
        maxDiscountPercent: z.number().nullable().openapi({
          description: "Discount cap for sale:discount, or null for no cap.",
          example: 10,
        }),
      }),
      loyalty: z
        .object({
          enabled: z.boolean().openapi({ example: false }),
          earnPoints: z.number().int().openapi({ example: 1 }),
          earnPer: z.string().openapi({ description: "Money paid per earnPoints.", example: "100.000" }),
          pointValue: z.string().openapi({ description: "Money one point takes off a bill.", example: "0.100" }),
          minRedeemPoints: z.number().int().openapi({ example: 100 }),
          maxRedeemPercent: z.number().int().openapi({ example: 50 }),
          expiryMonths: z.number().int().openapi({ description: "0 = points never expire.", example: 12 }),
        })
        .openapi("LoyaltySettings", {
          description: "The loyalty points programme, with defaults filled in for fields never saved. Shared by every store.",
        }),
    }),
    cashRoundingSteps: z.array(z.string()).openapi({
      description: "The cash rounding steps allowed for this currency, for the settings form.",
      example: ["0.25"],
    }),
    currency: z
      .object({
        code: z.string().openapi({ example: "BHD" }),
        name: z.string().openapi({ example: "Bahraini Dinar" }),
        decimals: z.number().int().openapi({
          description: "Minor-unit digits for formatting money (BHD/KWD/OMR 3, others 2).",
          example: 3,
        }),
      })
      .openapi({ description: "Details of settings.currency, for formatting money." }),
    country: z
      .object({
        code: z.string().openapi({ example: "BH" }),
        name: z.string().openapi({ example: "Bahrain" }),
      })
      .nullable()
      .openapi({ description: "The country that uses the organization's currency." }),
  })
  .openapi("OrganizationProfile");

export const OrganizationProfileDataSchema = z
  .object({ organization: OrganizationProfileSchema })
  .openapi("OrganizationProfileData");

export const TaxComponentSchema = z
  .object({
    name: z.string().openapi({ example: "VAT" }),
    rate: z.number().openapi({ description: "Percentage, 0-100, max 4 decimals.", example: 10 }),
  })
  .openapi("TaxComponent");

export const TaxRateSchema = z
  .object({
    _id: objectId("665f1c2e8a4b3c0012ab3600"),
    id: objectId("665f1c2e8a4b3c0012ab3600"),
    organizationId: objectId("665f1c2e8a4b3c0012ab3300"),
    name: z.string().openapi({ description: "Unique per organization, case-insensitive.", example: "VAT 10%" }),
    components: z.array(TaxComponentSchema),
    rate: z.number().openapi({ description: "Exact sum of the component rates (percent).", example: 10 }),
    isDefault: z.boolean().openapi({
      description: "The rate pre-selected for new products. At most one per organization.",
      example: true,
    }),
    isActive: z.boolean().openapi({ example: true }),
    isDelete: z.boolean().openapi({ description: "Soft-delete flag; deleted rates are never returned.", example: false }),
    createdAt: isoDate("2026-05-01T09:30:00.000Z"),
    updatedAt: isoDate("2026-05-01T09:30:00.000Z"),
  })
  .openapi("TaxRate");

export const TaxRateDataSchema = z.object({ taxRate: TaxRateSchema }).openapi("TaxRateData");

export const TaxRateListDataSchema = z
  .object({ taxRates: z.array(TaxRateSchema) })
  .openapi("TaxRateListData");

export const RoleSchema = z
  .object({
    _id: objectId("665f1c2e8a4b3c0012ab34cd"),
    id: objectId("665f1c2e8a4b3c0012ab34cd"),
    organizationId: objectId("665f1c2e8a4b3c0012ab3300").nullable(),
    scope: z.enum(["platform", "organization", "store"]).openapi({ example: "organization" }),
    name: z.string().openapi({ example: "Organization Admin" }),
    slug: z.string().openapi({ example: "org_admin" }),
    isSystemRole: z.boolean().openapi({ example: true }),
    permissions: z.array(z.string()).openapi({
      description: "Permission keys granted by this role.",
      example: ["user:invite", "product:read"],
    }),
    isDelete: z.boolean().openapi({ example: false }),
    createdAt: isoDate("2026-04-20T10:00:00.000Z"),
    updatedAt: isoDate("2026-04-20T10:00:00.000Z"),
  })
  .openapi("Role");

/** /auth/me: user whose organizationId and orgRoleId are POPULATED (full objects), plus permissions. */
export const TenantMeSchema = UserSchema.extend({
  organizationId: OrganizationSchema.nullable().openapi({
    description: "Populated Organization object (not a bare ID) on this endpoint.",
  }),
  orgRoleId: RoleSchema.nullable().openapi({
    description: "Populated Role object (not a bare ID) on this endpoint. null if the user has no org-wide role.",
  }),
  permissions: z.array(z.string()).openapi({
    description:
      "Effective permission keys for the user (org role, plus the store role if ?storeId= is provided and the user is assigned to it). Super Admins get [\"*\"].",
    example: ["user:invite", "product:read", "sale:create"],
  }),
  storeRole: z
    .object({
      _id: objectId("665f1c2e8a4b3c0012ab34d1"),
      name: z.string().openapi({ example: "Cashier" }),
      slug: z.string().openapi({ example: "cashier" }),
      scope: z.enum(["platform", "organization", "store"]).openapi({ example: "store" }),
    })
    .nullable()
    .openapi({
      description:
        "The user's role at `?storeId=`, for DISPLAY only (e.g. a 'Cashier' badge). null when no storeId is passed, the user is not assigned to that store (an org-wide admin usually is not), or the role was deleted. Never gate features on its name or slug (system roles can be renamed); use `permissions`.",
    }),
}).openapi("TenantMe");

// ---------- Per-endpoint data payloads ----------

export const TokenPairSchema = z.object({
  accessToken: z.string().openapi({
    description: "Short-lived JWT. Send as `Authorization: Bearer <accessToken>`.",
    example: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1c2VySWQiOiI2NjVm...",
  }),
  refreshToken: z.string().openapi({
    description: "Opaque, single-use refresh token. Replace your stored one with the newest value.",
    example: "9f2c4e7a1b3d5f60718293a4b5c6d7e8f9a0b1c2d3e4f5061728394a5b6c7d8e",
  }),
});

export const SignupDataSchema = z
  .object({
    organization: z.object({
      id: objectId("665f1c2e8a4b3c0012ab3300"),
      name: z.string().openapi({ example: "Sharma General Store" }),
      slug: z.string().openapi({
        description: "Use this as orgSlug when logging in once approved.",
        example: "sharma-general-store",
      }),
      approvalStatus: ApprovalStatusSchema.openapi({ example: "pending" }),
    }),
  })
  .openapi("SignupData");

export const TenantLoginDataSchema = TokenPairSchema.extend({
  user: UserSchema,
  organization: OrganizationSummarySchema,
}).openapi("TenantLoginData");

export const AuthRefreshDataSchema = TokenPairSchema.extend({
  user: UserSchema,
}).openapi("AuthRefreshData");

export const InviteDataSchema = z
  .object({
    user: UserSchema.openapi({
      description: "The created pending user (isActive=false, inviteStatus=pending).",
    }),
    delivery: z.enum(["response", "email_pending"]).openapi({
      description:
        "How the invitee receives the link. Outside production this is `response` and the two fields below are present. In production it is `email_pending`, `inviteToken`/`inviteLink` are OMITTED (a plaintext token must not travel through response logs), and no email service is wired up yet — so production invites are not deliverable.",
      example: "response",
    }),
    inviteToken: z.string().optional().openapi({
      description:
        "Plaintext invite token. Only its hash is stored, and it is returned ONLY outside production.",
      example: "b7d1f0c39a8e4d2f6c5b1a0e9d8c7b6a5f4e3d2c1b0a9f8e7d6c5b4a39281706",
    }),
    inviteLink: z.string().optional().openapi({
      description:
        "Frontend URL to hand to the invitee: <FRONTEND_URL>/accept-invite?token=<inviteToken>. Returned ONLY outside production.",
      example:
        "https://app.synksale.com/accept-invite?token=b7d1f0c39a8e4d2f6c5b1a0e9d8c7b6a5f4e3d2c1b0a9f8e7d6c5b4a39281706",
    }),
  })
  .openapi("InviteData");

export const AuthRefreshUserDataSchema = AuthRefreshDataSchema; // alias for readability in docs

export const PlatformLoginDataSchema = TokenPairSchema.extend({
  user: UserSchema,
}).openapi("PlatformAuthData");

/** Organization as the Super Admin endpoints return it: the document plus who reviewed it. */
export const PlatformOrganizationSchema = OrganizationSchema.extend({
  reviewedBy: z
    .object({
      id: objectId("665f1c2e8a4b3c0012ab3001"),
      name: z.string().nullable().openapi({
        description: "Reviewer's full name; null if the account no longer exists.",
        example: "Test Admin",
      }),
    })
    .nullable()
    .openapi({
      description: "The Super Admin who approved (approved) or rejected (rejected) the organization; null while pending.",
    }),
  reviewedAt: isoDate("2026-04-21T08:00:00.000Z").nullable().openapi({
    description: "approvedAt or rejectedAt to match `reviewedBy`; null while pending.",
  }),
}).openapi("PlatformOrganization");

export const OrganizationListDataSchema = z
  .object({
    organizations: z.array(PlatformOrganizationSchema),
    pagination: PaginationSchema,
  })
  .openapi("OrganizationListData");

export const PlatformAuditLogSchema = z
  .object({
    id: objectId("665f1c2e8a4b3c0012ab9001"),
    action: z.string().openapi({
      description: "One of the audit actions, `<category>.<verb>`: user.invited, user.invite_resent, user.invite_revoked, user.org_role_changed, user.store_access_granted, user.store_access_changed, user.store_access_revoked, user.activated, user.deactivated, role.created, role.updated, role.deleted, store.created, store.updated, store.activated, store.deactivated, product.price_changed, organization.approved, organization.rejected, organization.suspended, organization.reactivated.",
      example: "user.invited",
    }),
    organization: z.object({
      id: objectId("665f1c2e8a4b3c0012ab3300"),
      name: z.string().nullable().openapi({ example: "Sharma General Store" }),
    }),
    actor: z
      .object({
        id: objectId("665f1c2e8a4b3c0012ab3001"),
        name: z.string().nullable().openapi({ example: "Rohan Sharma" }),
        email: z.string().nullable().openapi({ example: "rohan@sharmastore.in" }),
      })
      .openapi({ description: "Who did it. For organization.* actions, the Super Admin. name/email null if the account no longer exists." }),
    targetType: z.enum(["user", "store", "role", "organization", "product"]).openapi({ example: "user" }),
    target: z.object({
      id: objectId("665f1c2e8a4b3c0012ab3002"),
      label: z.string().nullable().openapi({
        description: "Name of the user, store, role, product or organization (soft-deleted ones included; a deleted role from its snapshot). null if unknown.",
        example: "Priya Nair",
      }),
    }),
    before: z.record(z.unknown()).nullable().openapi({ description: "Only the changed fields, as stored. null when the action has no before state (e.g. created)." }),
    after: z.record(z.unknown()).nullable().openapi({ description: "Only the changed fields, as stored." }),
    createdAt: isoDate("2026-12-03T08:00:00.000Z"),
  })
  .openapi("PlatformAuditLog");

export const PlatformAuditLogListDataSchema = z
  .object({
    auditLogs: z.array(PlatformAuditLogSchema),
    pagination: PaginationSchema,
  })
  .openapi("PlatformAuditLogListData");

export const StoreSchema = z
  .object({
    _id: objectId("665f1c2e8a4b3c0012ab34ef"),
    id: objectId("665f1c2e8a4b3c0012ab34ef"),
    organizationId: objectId("665f1c2e8a4b3c0012ab3300"),
    name: z.string().openapi({ example: "Sharma Store - Indiranagar" }),
    code: z.string().openapi({ description: "Unique within the organization, uppercase.", example: "MNM-001" }),
    address: z.object({
      line1: z.string().openapi({ example: "12, 100 Feet Road" }),
      line2: z.string().optional().openapi({ example: "Indiranagar" }),
      city: z.string().openapi({ example: "Bengaluru" }),
      state: z.string().openapi({ example: "Karnataka" }),
      country: z.string().openapi({ example: "India" }),
      postalCode: z.string().openapi({ example: "560038" }),
      stateCode: z.string().nullable().openapi({
        description: "India: two-digit GST state code (place of supply). UAE: emirate code (AZ, DU, SH, AJ, UQ, RK, FU), or null when not set. null elsewhere.",
        example: "29",
      }),
    }),
    countryCode: z.string().optional().openapi({
      description:
        "ISO 3166-1 alpha-2 country (BH, KW, OM, AE, QA, SA, IN). Absent only on stores created before this field existed.",
      example: "IN",
    }),
    timezone: z.string().openapi({ example: "Asia/Kolkata" }),
    // ---- Receipt identity (Phase 4a-1) ----
    legalName: z.string().nullable().openapi({ description: "This store's own legal name, or null.", example: null as unknown as string }),
    legalNameAr: z.string().nullable().openapi({ description: "This store's own Arabic legal name, or null.", example: null as unknown as string }),
    taxRegistrationNumber: z.string().nullable().openapi({
      description: "This store's own TRN / GSTIN, or null when it uses the organization's.",
      example: "29ABCDE1234F1ZW",
    }),
    effective: z
      .object({
        legalName: z.string().nullable().openapi({ example: "Sharma Traders Pvt Ltd" }),
        legalNameAr: z.string().nullable().openapi({ example: null as unknown as string }),
        taxRegistrationNumber: z.string().nullable().openapi({
          description: "The TRN / GSTIN printed on this store's receipts. null means the store is not VAT/GST-registered: its sales print a plain receipt with no tax lines.",
          example: "29ABCDE1234F1ZW",
        }),
      })
      .openapi({
        description:
          "What the till prints: the store's own value, else the organization's (legalName falls back to the organization's name). The till never resolves these itself.",
      }),
    phone: z.string().nullable().openapi({ example: "+91 80 4000 0000" }),
    email: z.string().nullable().openapi({ example: "indiranagar@sharmastore.in" }),
    invoicePrefix: z.string().nullable().openapi({
      description: "Starts sale invoice and credit note numbers ({prefix}-{YY}-000123 / {prefix}-{YY}-R000045). null until set; required before the first sale.",
      example: "BLR1",
    }),
    receipt: z
      .object({
        headerText: z.string().nullable().openapi({ example: "Welcome to Sharma Store" }),
        footerText: z.string().nullable().openapi({ example: "Exchange within 7 days with this receipt." }),
      }),
    cashSettings: z
      .object({
        tolerance: money("0.500", "A closing count within this much of expected (either way) is `balanced`. \"0.000\" by default."),
        payOutLimit: money("25.000", "Most one pay-out may be. \"0.000\" (the default) means no limit."),
      })
      .openapi({ description: "The store's cash drawer rules (Phase 4b). Stores created before 4b show \"0.000\" for both." }),
    isActive: z.boolean().openapi({ example: true }),
    isDelete: z.boolean().openapi({ example: false }),
    createdAt: isoDate("2026-05-01T09:30:00.000Z"),
    updatedAt: isoDate("2026-05-01T09:30:00.000Z"),
  })
  .openapi("Store");

export const StoreDataSchema = z.object({ store: StoreSchema }).openapi("StoreData");

export const StoreListDataSchema = z
  .object({
    stores: z.array(StoreSchema),
    pagination: PaginationSchema,
  })
  .openapi("StoreListData");

/** A roster user: orgRoleId is POPULATED (full Role object) on the staff endpoints. */
export const StaffUserSchema = UserSchema.extend({
  orgRoleId: RoleSchema.nullable().openapi({
    description:
      "Populated Role object (not a bare ID) on the staff endpoints. null if the user holds no organization-wide role.",
  }),
}).openapi("StaffUser");

export const UserDataSchema = z.object({ user: StaffUserSchema }).openapi("UserData");

export const UserListDataSchema = z
  .object({
    users: z.array(StaffUserSchema),
    pagination: PaginationSchema,
  })
  .openapi("UserListData");

/** A role as returned by the role endpoints, with how many users currently hold it. */
export const RoleWithUsageSchema = RoleSchema.extend({
  usageCount: z.number().int().openapi({
    description:
      "How many users hold this role, organization-wide or at any store. A role with usageCount > 0 cannot be deleted (409).",
    example: 3,
  }),
}).openapi("RoleWithUsage");

export const RoleDataSchema = z
  .object({ role: RoleWithUsageSchema })
  .openapi("RoleData");

export const RoleListDataSchema = z
  .object({ roles: z.array(RoleWithUsageSchema) })
  .openapi("RoleListData");

export const PermissionCatalogDataSchema = z
  .object({
    permissions: z.array(
      z.object({
        key: z.string().openapi({ example: "sale:create" }),
        label: z.string().openapi({ example: "Create Sales" }),
        category: z.string().openapi({ example: "Sales" }),
        minScope: z.enum(["platform", "organization", "store"]).openapi({
          description:
            "The lowest scope at which this permission is meaningful. A role may only hold permissions at or below its own scope — this is ENFORCED (400) when creating or editing a role, not just advisory: e.g. a store-scoped role cannot hold a permission whose minScope is `organization`.",
          example: "store",
        }),
      })
    ),
  })
  .openapi("PermissionCatalogData");

export const HealthInfraSchema = z
  .object({
    status: z.literal("healthy"),
    timestamp: isoDate("2026-05-01T09:30:00.000Z"),
    uptime: z.number().openapi({ description: "Process uptime in seconds.", example: 1234.56 }),
    environment: z.enum(["development", "production", "test"]).openapi({ example: "development" }),
  })
  .openapi("InfraHealth");

export const HealthApiDataSchema = z
  .object({ timestamp: isoDate("2026-05-01T09:30:00.000Z") })
  .openapi("ApiHealthData");

// ---------- Catalog (Phase 1) ----------

export const CategorySchema = z
  .object({
    _id: objectId("665f1c2e8a4b3c0012ab3700"),
    id: objectId("665f1c2e8a4b3c0012ab3700"),
    organizationId: objectId("665f1c2e8a4b3c0012ab3300"),
    name: z.string().openapi({ example: "Beverages" }),
    sortOrder: z.number().int().openapi({ description: "Order among siblings, ascending; ties sort by name.", example: 10 }),
    parentId: objectId("665f1c2e8a4b3c0012ab3700")
      .nullable()
      .openapi({ description: "The parent category; null for a top-level category.", example: null as unknown as string }),
    depth: z.number().int().openapi({ description: "0 for a top-level category, 1 for a subcategory.", example: 0 }),
    productCount: z.number().int().openapi({
      description: "Non-deleted products directly in this category (not counting its subcategories).",
      example: 24,
    }),
    totalProductCount: z.number().int().openapi({
      description: "Non-deleted products in this category and all its subcategories.",
      example: 31,
    }),
    createdAt: isoDate("2026-10-13T09:00:00.000Z"),
    updatedAt: isoDate("2026-10-13T09:00:00.000Z"),
  })
  .openapi("Category");

export const CategoryDataSchema = z.object({ category: CategorySchema }).openapi("CategoryData");

export const CategoryListDataSchema = z
  .object({ categories: z.array(CategorySchema) })
  .openapi("CategoryListData");

export const ProductBarcodesSchema = z
  .object({
    upc: z.string().nullable().openapi({ example: null as unknown as string }),
    ean: z.string().nullable().openapi({ example: "6291041500213" }),
    isbn: z.string().nullable().openapi({ example: null as unknown as string }),
    mpn: z.string().nullable().openapi({ example: null as unknown as string }),
  })
  .openapi("ProductBarcodes");

export const ProductVariantSchema = z
  .object({
    id: objectId("665f1c2e8a4b3c0012ab3801"),
    attributeValues: z.record(z.string()).openapi({
      description: "Empty object on the default variant of a single item.",
      example: { Size: "M", Colour: "Red" },
    }),
    name: z.string().openapi({
      description: "Display name: the product name plus attribute values (e.g. 'Crew-neck T-shirt - M / Red').",
      example: "Crew-neck T-shirt - M / Red",
    }),
    sku: z.string().nullable().openapi({ example: "TSHIRT-RED-M" }),
    barcodes: ProductBarcodesSchema,
    sellingPrice: money("4.500", "VAT-inclusive when the organization's pricesIncludeTax is true."),
    costPrice: money(
      "2.750",
      "VAT-exclusive. null when the variant has no cost price, and for callers who hold neither `inventory:read` nor a product create/update/delete permission (e.g. cashiers): treat null as not visible, not as no cost."
    ).nullable(),
    lastPurchase: z
      .object({
        unitCost: money("1.600", "VAT-exclusive, as on the receipt."),
        receivedDate: z.string().openapi({ description: "YYYY-MM-DD.", example: "2026-10-28" }),
        vendor: z.object({
          id: objectId("665f1c2e8a4b3c0012ab3900"),
          name: z.string().openapi({ example: "Gulf Roasters W.L.L." }),
        }),
        goodsReceipt: z.object({
          id: objectId("665f1c2e8a4b3c0012ab3d00"),
          number: z.string().openapi({ example: "GRN-00007" }),
        }),
      })
      .nullable()
      .openapi({
        description:
          "The most recently posted goods receipt line for this variant, in any store. Separate from `costPrice`, which receiving never changes. null until first received, and for callers who cannot see `costPrice`.",
      }),
    reorderPoint: z.number().nullable().openapi({ example: 10 }),
    stockOnHand: z.number().nullable().openapi({
      description:
        "Quantity on hand across the organization's active stores (stock in deactivated stores is left out). Always present; null when the product does not track inventory. Per-store figures: GET /products/{productId}/stock.",
      example: 42,
    }),
    isDefault: z.boolean().openapi({
      description: "true only for the single hidden variant of a single item.",
      example: false,
    }),
    isActive: z.boolean().openapi({ example: true }),
  })
  .openapi("ProductVariant");

const productCore = {
  _id: objectId("665f1c2e8a4b3c0012ab3800"),
  id: objectId("665f1c2e8a4b3c0012ab3800"),
  name: z.string().openapi({ example: "Crew-neck T-shirt" }),
  type: z.enum(["goods", "service"]).openapi({ example: "goods" }),
  itemType: z.enum(["single", "variant"]).openapi({ example: "variant" }),
  category: z
    .object({
      id: objectId("665f1c2e8a4b3c0012ab3700"),
      name: z.string().openapi({ example: "T-shirts" }),
      path: z.string().openapi({
        description: "Category names from the top level down, joined by ' › '. Just the name for a top-level category. Use it where names may repeat under different parents.",
        example: "Apparel › T-shirts",
      }),
    })
    .nullable(),
  unit: z.string().openapi({ example: "pcs" }),
  imageUrl: z.string().nullable().openapi({ example: "https://cdn.example.com/tshirt.jpg" }),
  taxPreference: z.enum(["standard", "zero_rated", "exempt", "out_of_scope"]).openapi({ example: "standard" }),
  isActive: z.boolean().openapi({ example: true }),
  priceRange: z
    .object({ min: money("4.500"), max: money("5.000") })
    .nullable()
    .openapi({ description: "Lowest and highest selling price across active variants; null when none is active." }),
};

/** List rows: enough for a product grid; fetch the product for variants and details. */
export const ProductSummarySchema = z
  .object({
    ...productCore,
    sku: z.string().nullable().openapi({ description: "Single items only (null for variant items).", example: null as unknown as string }),
    variantCount: z.number().int().openapi({ description: "Active variants.", example: 6 }),
    stockOnHand: z.number().nullable().openapi({
      description: "Quantity on hand across the organization's active stores and the product's active variants. Always present; null when the product does not track inventory.",
      example: 42,
    }),
    updatedAt: isoDate("2026-10-13T09:00:00.000Z"),
  })
  .openapi("ProductSummary");

export const ProductSchema = z
  .object({
    ...productCore,
    organizationId: objectId("665f1c2e8a4b3c0012ab3300"),
    nameAr: z.string().nullable().openapi({
      description: "Arabic name for Saudi receipts, or null.",
      example: null as unknown as string,
    }),
    hsnOrSac: z.string().nullable().openapi({
      description: "HSN (goods) or SAC (services) code, or null.",
      example: "61091000",
    }),
    brand: z.string().nullable().openapi({ example: "Al Noor" }),
    manufacturer: z.string().nullable().openapi({ example: "Al Noor Garments" }),
    taxRate: z
      .object({
        id: objectId("665f1c2e8a4b3c0012ab3600"),
        name: z.string().openapi({ example: "VAT 10%" }),
        rate: z.number().openapi({ example: 10 }),
      })
      .nullable()
      .openapi({ description: "The rate applied (null unless taxPreference is standard)." }),
    dimensions: z
      .object({
        length: z.number(),
        width: z.number(),
        height: z.number(),
        unit: z.enum(["cm", "in"]),
      })
      .nullable(),
    weight: z.object({ value: z.number(), unit: z.enum(["kg", "lb"]) }).nullable(),
    reportingTags: z.array(z.string()).openapi({ example: [] }),
    sales: z.object({ description: z.string().nullable() }),
    purchase: z.object({
      description: z.string().nullable(),
      preferredVendor: z
        .object({
          id: objectId("665f1c2e8a4b3c0012ab3900"),
          name: z.string().openapi({ example: "Gulf Textiles W.L.L." }),
          isActive: z.boolean().openapi({ example: true }),
        })
        .nullable()
        .openapi({ description: "The preferred vendor, or null. A deleted vendor reads as null." }),
    }),
    inventory: z.object({
      trackInventory: z.boolean().openapi({ example: true }),
      returnable: z.boolean().openapi({ example: true }),
      valuationMethod: z.literal("weighted_average"),
    }),
    attributes: z
      .array(z.object({ name: z.string(), options: z.array(z.string()) }))
      .openapi({ description: "Empty for single items.", example: [{ name: "Size", options: ["S", "M", "L"] }] }),
    variants: z.array(ProductVariantSchema).openapi({
      description:
        "Always at least one. A single item has exactly one variant with isDefault: true; use its id wherever a variantId is needed (stock, purchase and sale lines).",
    }),
    createdAt: isoDate("2026-10-13T09:00:00.000Z"),
    updatedAt: isoDate("2026-10-13T09:00:00.000Z"),
  })
  .openapi("Product");

export const ProductDataSchema = z.object({ product: ProductSchema }).openapi("ProductData");

export const ProductListDataSchema = z
  .object({
    products: z.array(ProductSummarySchema),
    pagination: PaginationSchema,
  })
  .openapi("ProductListData");

export const ProductLookupDataSchema = z
  .object({
    product: ProductSchema,
    variantId: objectId("665f1c2e8a4b3c0012ab3801", "The variant whose SKU or barcode matched."),
    matchedOn: z.enum(["sku", "upc", "ean", "isbn"]).openapi({ example: "ean" }),
  })
  .openapi("ProductLookupData");

// ---------- Stock (Phase 2) ----------

const quantity = (example: number, description?: string) => z.number().openapi({ description, example });

const StockStoreRefSchema = z
  .object({
    id: objectId("665f1c2e8a4b3c0012ab3400"),
    name: z.string().openapi({ example: "Seef Mall" }),
    code: z.string().openapi({ example: "SEEF-01" }),
  })
  .openapi("StockStoreRef");

const StockVariantRefSchema = z
  .object({
    id: objectId("665f1c2e8a4b3c0012ab3801"),
    name: z.string().openapi({ description: "Product name plus attribute values.", example: "Crew-neck T-shirt - M / Red" }),
    sku: z.string().nullable().openapi({ example: "TSHIRT-RED-M" }),
  })
  .openapi("StockVariantRef");

const StockProductRefSchema = z
  .object({
    id: objectId("665f1c2e8a4b3c0012ab3800"),
    name: z.string().openapi({ example: "Crew-neck T-shirt" }),
    unit: z.string().openapi({ example: "pcs" }),
  })
  .openapi("StockProductRef");

const StockUserRefSchema = z
  .object({
    id: objectId("665f1c2e8a4b3c0012ab3500"),
    name: z.string().openapi({ example: "Fatima Al Khalifa" }),
  })
  .nullable()
  .openapi("StockUserRef", { description: "Who made the change; null for system-generated movements." });

// Response enums that later phases will grow are plain strings, so generated client types and
// exhaustive switches do not break when a value is added.
const REASON_LIST =
  "`damaged`, `expired`, `theft_loss`, `found`, `count_correction`, `opening_balance` or `other`";

const COST_HIDDEN = "null when the caller lacks `inventory:read`.";

/** One variant's stock in one store. */
const ON_ORDER =
  "Still expected from vendors for this store: ordered minus received on issued and partially received purchase orders (drafts do not count). 0 when nothing is on order.";

export const StockLevelSchema = z
  .object({
    variant: StockVariantRefSchema.extend({ isActive: z.boolean().openapi({ example: true }) }),
    product: StockProductRefSchema.extend({
      isActive: z.boolean().openapi({ example: true }),
      category: z
        .object({
          id: objectId("665f1c2e8a4b3c0012ab3700"),
          name: z.string().openapi({ example: "T-shirts" }),
          path: z.string().openapi({ example: "Apparel › T-shirts" }),
        })
        .nullable(),
    }),
    quantity: quantity(18, "On hand in this store. Negative only when the organization allows negative stock."),
    onOrder: quantity(24, ON_ORDER),
    reorderPoint: z.number().nullable().openapi({ example: 10 }),
    isLow: z.boolean().openapi({ description: "true when a reorder point is set and quantity is at or below it.", example: false }),
    averageCost: money(
      "1.600",
      `Weighted average cost per unit in this store, VAT-exclusive. null until the variant has received stock here, and ${COST_HIDDEN}`
    ).nullable(),
    stockValue: money("28.800", `quantity × averageCost (0 when quantity is 0 or negative); ${COST_HIDDEN}`).nullable(),
    lastMovementAt: isoDate("2026-10-17T08:15:00.000Z").nullable().openapi({
      description: "null when the variant has never had stock in this store (it is still listed, with quantity 0).",
    }),
  })
  .openapi("StockLevel");

export const StockLevelListDataSchema = z
  .object({
    store: StockStoreRefSchema,
    items: z.array(StockLevelSchema),
    pagination: PaginationSchema,
  })
  .openapi("StockLevelListData");

export const ProductStockDataSchema = z
  .object({
    product: StockProductRefSchema.extend({
      trackInventory: z.boolean().openapi({ example: true }),
    }),
    variants: z.array(
      z.object({
        variant: StockVariantRefSchema.extend({ isActive: z.boolean().openapi({ example: true }) }),
        totalQuantity: quantity(42, "Sum over the stores listed below."),
        stores: z
          .array(
            z.object({
              store: StockStoreRefSchema,
              quantity: quantity(18),
              onOrder: quantity(24, ON_ORDER),
              averageCost: money("1.600", `null until stock is received here, and ${COST_HIDDEN}`).nullable(),
              stockValue: money("28.800", COST_HIDDEN).nullable(),
            })
          )
          .openapi({
            description: "Every active store the caller can access, including stores with no stock of this variant (quantity 0).",
          }),
      })
    ),
  })
  .openapi("ProductStockData");

export const StockMovementSchema = z
  .object({
    id: objectId("665f1c2e8a4b3c0012ab3900"),
    store: StockStoreRefSchema,
    variant: StockVariantRefSchema,
    product: StockProductRefSchema,
    type: z.string().openapi({
      description:
        "`opening`, `adjustment`, `transfer_out`, `transfer_in`, `purchase` (a goods receipt, from Phase 3c) `vendor_return` (goods sent back to the vendor, from Phase 3e) or `sale` (checkout, from Phase 4c; may take stock below zero). Later phases will add `sale_return`: show unknown types as they are rather than failing.",
      example: "adjustment",
    }),
    quantityChange: quantity(-2, "Signed: positive adds stock, negative removes it."),
    quantityAfter: quantity(16, "Stock in this store right after this movement."),
    unitCost: money("1.600", "Cost per unit used for this movement, VAT-exclusive."),
    valueChange: money("-3.200", "quantityChange × unitCost; negative when stock is removed."),
    source: z
      .object({
        type: z.string().openapi({
          description:
            "`product` (opening stock entered when the product or variant was created), `adjustment`, `transfer`, `goods_receipt` (from Phase 3c) `vendor_return` (from Phase 3e; `number` is the RTN- number) or `sale` (from Phase 4c; `number` is the invoice number). Later phases will add more: show unknown values as they are.",
          example: "adjustment",
        }),
        id: objectId("665f1c2e8a4b3c0012ab3a00", "The id of the source record."),
        number: z.string().nullable().openapi({
          description:
            "The source document's number for display (e.g. GRN-00007 for a goods receipt), when it has one. null for product opening stock, and for adjustments and transfers until they get document numbers.",
          example: null as unknown as string,
        }),
      })
      .openapi({ description: "The record that caused this movement." }),
    reason: z.string().nullable().openapi({
      description: `Adjustments only: ${REASON_LIST}. More may be added: show unknown values as they are.`,
      example: "damaged",
    }),
    note: z.string().nullable().openapi({ example: "Carton dropped in the stockroom." }),
    createdBy: StockUserRefSchema,
    createdAt: isoDate("2026-10-17T08:15:00.000Z"),
  })
  .openapi("StockMovement");

export const StockMovementListDataSchema = z
  .object({
    movements: z.array(StockMovementSchema),
    pagination: PaginationSchema,
  })
  .openapi("StockMovementListData");

const adjustmentCore = {
  id: objectId("665f1c2e8a4b3c0012ab3a00"),
  store: StockStoreRefSchema,
  reason: z.string().openapi({
    description: `${REASON_LIST}. More may be added: show unknown values as they are.`,
    example: "damaged",
  }),
  note: z.string().nullable().openapi({ example: "Carton dropped in the stockroom." }),
  valueChange: money("-3.200", `Sum of the lines' valueChange; ${COST_HIDDEN}`).nullable(),
  createdBy: StockUserRefSchema,
  createdAt: isoDate("2026-10-17T08:15:00.000Z"),
};

export const StockAdjustmentSummarySchema = z
  .object({
    ...adjustmentCore,
    lineCount: z.number().int().openapi({ example: 3 }),
  })
  .openapi("StockAdjustmentSummary");

export const StockAdjustmentSchema = z
  .object({
    ...adjustmentCore,
    lines: z.array(
      z.object({
        variant: StockVariantRefSchema,
        product: StockProductRefSchema,
        mode: z.enum(["change", "count"]).openapi({
          description: "`change`: quantityChange was sent. `count`: countedQuantity was sent.",
          example: "change",
        }),
        countedQuantity: z.number().nullable().openapi({ description: "Count mode only.", example: null as unknown as number }),
        quantityBefore: quantity(18),
        quantityChange: quantity(-2, "0 when a count matched the stock (no movement is written for that line)."),
        quantityAfter: quantity(16),
        unitCost: money("1.600", COST_HIDDEN).nullable(),
        valueChange: money("-3.200", COST_HIDDEN).nullable(),
      })
    ),
  })
  .openapi("StockAdjustment");

export const StockAdjustmentDataSchema = z.object({ adjustment: StockAdjustmentSchema }).openapi("StockAdjustmentData");

export const StockAdjustmentListDataSchema = z
  .object({
    adjustments: z.array(StockAdjustmentSummarySchema),
    pagination: PaginationSchema,
  })
  .openapi("StockAdjustmentListData");

const transferCore = {
  id: objectId("665f1c2e8a4b3c0012ab3b00"),
  fromStore: StockStoreRefSchema,
  toStore: StockStoreRefSchema,
  note: z.string().nullable().openapi({ example: "Weekend restock for the mall branch." }),
  totalValue: money("9.600", "Sum of quantity × unitCost over the lines."),
  createdBy: StockUserRefSchema,
  createdAt: isoDate("2026-10-17T08:15:00.000Z"),
};

export const StockTransferSummarySchema = z
  .object({
    ...transferCore,
    lineCount: z.number().int().openapi({ example: 2 }),
  })
  .openapi("StockTransferSummary");

export const StockTransferSchema = z
  .object({
    ...transferCore,
    lines: z.array(
      z.object({
        variant: StockVariantRefSchema,
        product: StockProductRefSchema,
        quantity: quantity(6),
        unitCost: money("1.600", "The source store's average cost at the time of the transfer."),
        fromQuantityAfter: quantity(12, "Source store stock right after the transfer."),
        toQuantityAfter: quantity(30, "Destination store stock right after the transfer."),
      })
    ),
  })
  .openapi("StockTransfer");

export const StockTransferDataSchema = z.object({ transfer: StockTransferSchema }).openapi("StockTransferData");

export const StockTransferListDataSchema = z
  .object({
    transfers: z.array(StockTransferSummarySchema),
    pagination: PaginationSchema,
  })
  .openapi("StockTransferListData");

// ---------- Vendors (Phase 3a) ----------

export const VendorSchema = z
  .object({
    _id: objectId("665f1c2e8a4b3c0012ab3900"),
    id: objectId("665f1c2e8a4b3c0012ab3900"),
    organizationId: objectId("665f1c2e8a4b3c0012ab3300"),
    name: z.string().openapi({ example: "Gulf Roasters W.L.L." }),
    legalName: z.string().nullable().openapi({ example: "Gulf Roasters Trading W.L.L." }),
    taxRegistrationNumber: z.string().nullable().openapi({ example: "220000987600003" }),
    countryCode: z.string().openapi({ example: "BH" }),
    vatTreatment: z.enum(["vat_registered", "not_registered", "overseas"]).openapi({
      description: "Read it as an open-ended string: later phases may add values (e.g. designated zones).",
      example: "vat_registered",
    }),
    contactName: z.string().nullable().openapi({ example: "Hassan Ali" }),
    email: z.string().nullable().openapi({ example: "orders@gulfroasters.bh" }),
    phone: z.string().nullable().openapi({ example: "+973 1700 1234" }),
    address: z.object({
      line1: z.string().nullable().openapi({ example: "Building 1180, Road 3621" }),
      line2: z.string().nullable().openapi({ example: "Block 436" }),
      city: z.string().nullable().openapi({ example: "Manama" }),
      state: z.string().nullable().openapi({ example: "Capital Governorate" }),
      postalCode: z.string().nullable().openapi({ example: "436" }),
    }).openapi({ description: "Always present; unset fields are null." }),
    paymentTermsDays: z.number().int().openapi({ example: 30 }),
    notes: z.string().nullable().openapi({ example: "Delivers Sunday and Wednesday mornings." }),
    isActive: z.boolean().openapi({ example: true }),
    productCount: z.number().int().openapi({ description: "Products that name this vendor as their preferred vendor.", example: 14 }),
    createdAt: isoDate("2026-10-21T09:00:00.000Z"),
    updatedAt: isoDate("2026-10-21T09:00:00.000Z"),
  })
  .openapi("Vendor");

export const VendorDataSchema = z.object({ vendor: VendorSchema }).openapi("VendorData");

export const VendorListDataSchema = z
  .object({
    vendors: z.array(VendorSchema),
    pagination: PaginationSchema,
  })
  .openapi("VendorListData");

// ---------- Purchase orders (Phase 3b) ----------

const STATUS_LIST =
  "`draft`, `issued`, `partially_received`, `received`, `cancelled` or `closed`. Read it as an open-ended string: later phases may add values (e.g. approvals).";

const PurchaseOrderVendorSchema = z
  .object({
    id: objectId("665f1c2e8a4b3c0012ab3900"),
    name: z.string().openapi({ example: "Gulf Roasters W.L.L." }),
    legalName: z.string().nullable().openapi({ example: "Gulf Roasters Trading W.L.L." }),
    taxRegistrationNumber: z.string().nullable().openapi({ example: "220000987600003" }),
    vatTreatment: z.string().openapi({ description: "As on the vendor; open-ended.", example: "vat_registered" }),
    isActive: z.boolean().openapi({ description: "The vendor's current status (never a copy).", example: true }),
  })
  .openapi("PurchaseOrderVendor", {
    description:
      "While a draft, the vendor's current details. From issue on, a copy taken at issue, so later vendor edits do not change the PO; only `isActive` stays live.",
  });

const PurchaseOrderUserRefSchema = z
  .object({
    id: objectId("665f1c2e8a4b3c0012ab3500"),
    name: z.string().openapi({ example: "Fatima Al Khalifa" }),
  })
  .openapi("PurchaseOrderUserRef");

const purchaseOrderCore = {
  id: objectId("665f1c2e8a4b3c0012ab3c00"),
  number: z.string().openapi({
    description: "Per organization, given when the draft is created: PO-00001, PO-00002… (more digits after PO-99999). Deleted drafts leave gaps.",
    example: "PO-00012",
  }),
  status: z.string().openapi({ description: STATUS_LIST, example: "issued" }),
  store: StockStoreRefSchema,
  vendor: PurchaseOrderVendorSchema,
  orderDate: z.string().openapi({ description: "YYYY-MM-DD.", example: "2026-10-27" }),
  expectedDate: z.string().nullable().openapi({ description: "YYYY-MM-DD.", example: "2026-11-03" }),
  vendorReference: z.string().nullable().openapi({ example: "Q-2026-118" }),
  subtotal: money("38.400", "Sum of the lines' `subtotal`, VAT-exclusive."),
  estimatedTax: money("3.840", "Sum of the lines' `estimatedTax`. An estimate: the vendor's bill (Phase 3d) has the final VAT."),
  estimatedTotal: money("42.240", "subtotal + estimatedTax."),
  version: z.number().int().openapi({
    description: "Goes up by one on every change. Send it back on PATCH, issue, cancel, close and delete.",
    example: 3,
  }),
  createdBy: PurchaseOrderUserRefSchema,
  createdAt: isoDate("2026-10-27T07:30:00.000Z"),
  updatedAt: isoDate("2026-10-27T08:10:00.000Z"),
};

export const PurchaseOrderSummarySchema = z
  .object({
    ...purchaseOrderCore,
    lineCount: z.number().int().openapi({ example: 2 }),
  })
  .openapi("PurchaseOrderSummary");

export const PurchaseOrderLineSchema = z
  .object({
    id: objectId("665f1c2e8a4b3c0012ab3c01", "Line id. Goods receipts (Phase 3c) refer to it."),
    variant: StockVariantRefSchema,
    product: StockProductRefSchema,
    quantity: quantity(24, "Ordered."),
    receivedQuantity: quantity(0, "Received so far through goods receipts (Phase 3c). Never above `quantity`: extra goods go on a receipt without a PO."),
    unitCost: money("1.600", "VAT-exclusive cost per unit."),
    subtotal: money("38.400", "quantity × unitCost, rounded to the currency's decimals."),
    tax: z
      .object({
        taxPreference: z.string().openapi({
          description: "The product's: `standard`, `zero_rated`, `exempt` or `out_of_scope` (open-ended).",
          example: "standard",
        }),
        taxRate: z
          .object({
            id: objectId("665f1c2e8a4b3c0012ab3600"),
            name: z.string().openapi({ example: "VAT 10%" }),
            rate: z.number().openapi({ description: "Percent.", example: 10 }),
          })
          .nullable()
          .openapi({ description: "The rate used for the estimate; null when no VAT is estimated." }),
        estimatedTax: money("3.840", "subtotal × rate, rounded. 0 when the vendor is not `vat_registered` or the product is not `standard`."),
      })
      .openapi({ description: "Worked out from the product's tax settings and the vendor's VAT treatment each time the lines are saved." }),
    total: money("42.240", "subtotal + estimatedTax."),
    note: z.string().nullable().openapi({ example: "Vendor code GR-250" }),
  })
  .openapi("PurchaseOrderLine");

const statusEvent = (description: string) =>
  z
    .object({
      at: isoDate("2026-10-27T08:10:00.000Z"),
      by: PurchaseOrderUserRefSchema,
    })
    .nullable()
    .openapi({ description });

export const PurchaseOrderSchema = z
  .object({
    ...purchaseOrderCore,
    notes: z.string().nullable().openapi({ example: "Deliver to the back entrance before 10am." }),
    lines: z.array(PurchaseOrderLineSchema),
    issued: statusEvent("When and by whom it was issued; null while a draft."),
    cancelled: statusEvent("null unless cancelled."),
    closed: statusEvent("null unless closed."),
    statusReason: z.string().nullable().openapi({
      description: "The reason given when it was cancelled or closed.",
      example: null as unknown as string,
    }),
    editable: z.boolean().openapi({
      description: "true for a draft, or an issued PO with nothing received yet. Use it to show or hide Edit.",
      example: true,
    }),
  })
  .openapi("PurchaseOrder");

export const PurchaseOrderDataSchema = z.object({ purchaseOrder: PurchaseOrderSchema }).openapi("PurchaseOrderData");

export const PurchaseOrderListDataSchema = z
  .object({
    purchaseOrders: z.array(PurchaseOrderSummarySchema),
    pagination: PaginationSchema,
  })
  .openapi("PurchaseOrderListData");

// ---------- Goods receipts (Phase 3c) ----------

const GoodsReceiptVendorSchema = PurchaseOrderVendorSchema.openapi("GoodsReceiptVendor", {
  description:
    "A copy of the vendor's details taken when the receipt was posted (from the PO's issue copy when received against a PO); only `isActive` stays live.",
});

export const GoodsReceiptPurchaseOrderRefSchema = z
  .object({
    id: objectId("665f1c2e8a4b3c0012ab3c00"),
    number: z.string().openapi({ example: "PO-00012" }),
  })
  .openapi("GoodsReceiptPurchaseOrderRef");

const goodsReceiptCore = {
  id: objectId("665f1c2e8a4b3c0012ab3d00"),
  number: z.string().openapi({
    description: "Per organization, given when the receipt is posted: GRN-00001, GRN-00002… (more digits after GRN-99999).",
    example: "GRN-00007",
  }),
  store: StockStoreRefSchema,
  vendor: GoodsReceiptVendorSchema,
  purchaseOrder: GoodsReceiptPurchaseOrderRefSchema.nullable().openapi({ description: "null for a receipt without a PO." }),
  receivedDate: z.string().openapi({ description: "YYYY-MM-DD: when the goods arrived.", example: "2026-10-28" }),
  vendorReference: z.string().nullable().openapi({ example: "DN-55120" }),
  subtotal: money("38.400", "Sum of the lines' `subtotal`, VAT-exclusive."),
  stockValue: money(
    "38.400",
    "Sum of the lines' `stockValue`: what the receipt added to the stock's worth. Equals `subtotal` unless the organization has no TRN (input VAT is then part of the cost)."
  ),
  createdBy: PurchaseOrderUserRefSchema,
  createdAt: isoDate("2026-10-28T06:45:00.000Z"),
};

export const GoodsReceiptSummarySchema = z
  .object({
    ...goodsReceiptCore,
    lineCount: z.number().int().openapi({ example: 2 }),
    billable: z.boolean().openapi({
      description: "true while any line has goods left to bill (`billableQuantity` above 0 on the detail). Filter with `?billable=true`.",
      example: true,
    }),
  })
  .openapi("GoodsReceiptSummary");

export const GoodsReceiptLineSchema = z
  .object({
    id: objectId("665f1c2e8a4b3c0012ab3d01", "Line id. Returns to vendor (Phase 3e) refer to it."),
    purchaseOrderLineId: objectId("665f1c2e8a4b3c0012ab3c01").nullable().openapi({ description: "null without a PO." }),
    variant: StockVariantRefSchema,
    product: StockProductRefSchema,
    quantity: quantity(24, "Received on this receipt."),
    unitCost: money("1.600", "VAT-exclusive cost per unit, as received (the PO line's unless it was changed)."),
    subtotal: money("38.400", "quantity × unitCost, rounded to the currency's decimals."),
    stockUnitCost: money(
      "1.600",
      "The cost per unit added to stock. Same as `unitCost`, except for an organization with no TRN: input VAT is added (the PO line's tax rate, or the product's without a PO; only when the vendor is `vat_registered` and the product `standard`)."
    ),
    stockValue: money("38.400", "quantity × stockUnitCost, rounded."),
    stocked: z.boolean().openapi({
      description: "false when the product does not track inventory: the line is recorded (for bills and the last purchase cost) but stock does not change.",
      example: true,
    }),
    quantityAfter: quantity(42, "The store's stock right after this receipt.").nullable().openapi({
      description: "The store's stock of this variant right after this receipt; null when `stocked` is false.",
    }),
    billedQuantity: quantity(
      0,
      "How much of this line is on vendor bills that are not void. Never above `quantity`; see `billableQuantity` for what is left to bill."
    ),
    returnedQuantity: quantity(2).openapi({
      description:
        "Phase 3e: how much of this line went back to the vendor on returns. Never above `quantity`.",
    }),
    billableQuantity: quantity(20).openapi({
      description:
        "Phase 3e: what is left to bill: `quantity − billedQuantity −` the returned quantity that had not been billed. A return takes unbilled goods first, so it lowers this before it credits any bill.",
    }),
    note: z.string().nullable().openapi({ example: "Batch 2026-10-B" }),
  })
  .openapi("GoodsReceiptLine");

export const GoodsReceiptSchema = z
  .object({
    ...goodsReceiptCore,
    notes: z.string().nullable().openapi({ example: "Two cartons slightly crushed, contents fine." }),
    lines: z.array(GoodsReceiptLineSchema),
  })
  .openapi("GoodsReceipt");

export const GoodsReceiptDataSchema = z
  .object({
    goodsReceipt: GoodsReceiptSchema,
    purchaseOrder: PurchaseOrderSchema.nullable().openapi({
      description: "Receipts against a PO, on create only: the PO after this receipt (new `status`, `receivedQuantity`, `version`), so the screen can refresh without another call. null otherwise, and on GET.",
    }),
  })
  .openapi("GoodsReceiptData");

export const GoodsReceiptListDataSchema = z
  .object({
    goodsReceipts: z.array(GoodsReceiptSummarySchema),
    pagination: PaginationSchema,
  })
  .openapi("GoodsReceiptListData");

// ---------- Vendor bills and payments (Phase 3d) ----------

const BILL_STATUS_LIST =
  "`unpaid`, `partially_paid`, `paid` or `void`. Read it as an open-ended string: later phases may add values.";

const signedMoney = (example: string, description: string) =>
  z.string().openapi({ description: `${description} Signed decimal string.`, example });

const BillVendorSchema = PurchaseOrderVendorSchema.openapi("BillVendor", {
  description:
    "A copy of the vendor's details taken when the bill was posted (`vatTreatment` decides the VAT, e.g. `overseas` bills carry no VAT in v1); only `isActive` stays live.",
});

const BillGoodsReceiptRefSchema = z
  .object({
    id: objectId("665f1c2e8a4b3c0012ab3d00"),
    number: z.string().openapi({ example: "GRN-00007" }),
    receivedDate: z.string().openapi({ description: "YYYY-MM-DD.", example: "2026-10-28" }),
  })
  .openapi("BillGoodsReceiptRef");

const statusEventOf = (description: string) =>
  z
    .object({
      at: isoDate("2026-11-14T10:00:00.000Z"),
      by: PurchaseOrderUserRefSchema,
    })
    .nullable()
    .openapi({ description });

const BillInputTaxSchema = z
  .object({
    recoverable: z.boolean().openapi({ example: true }),
    nonRecoverableReason: z.string().nullable().openapi({
      description:
        "Set when `recoverable` is false: entertainment, personal_use, motor_vehicle, blocked_credit, exempt_use, no_tax_invoice or other. Open-ended.",
      example: null as unknown as string,
    }),
    supplyKind: z.string().nullable().openapi({
      description: "null for a domestic purchase; `services` (imported services) or `import_goods`. Open-ended.",
      example: "import_goods",
    }),
    reverseCharge: z.boolean().openapi({ description: "Always true for `services`; true for `import_goods` only when deferred.", example: false }),
    customsDeclarationNumber: z.string().nullable().openapi({ example: "101-26-0045123" }),
    customsDate: z.string().nullable().openapi({ example: "2026-12-14" }),
    customsVat: money("125.000", "VAT paid at customs; null when not entered or deferred.").nullable(),
    customsVatDeferred: z.boolean().openapi({ description: "UAE: import VAT deferred to the VAT return.", example: false }),
  })
  .nullable()
  .openapi("BillInputTax", {
    description:
      "How the bill's VAT goes on the VAT return, as entered (Tax Step 1). null when not entered, and on bills posted before it. Never changes `total` or `balanceDue`.",
  });

const billCore = {
  id: objectId("665f1c2e8a4b3c0012ab3e00"),
  number: z.string().openapi({
    description: "Per organization, given when the bill is posted: BILL-00001, BILL-00002… (more digits after BILL-99999).",
    example: "BILL-00004",
  }),
  status: z.string().openapi({ description: BILL_STATUS_LIST, example: "partially_paid" }),
  vendor: BillVendorSchema,
  vendorInvoiceNumber: z.string().openapi({ example: "INV-2026-4471" }),
  billDate: z.string().openapi({ description: "YYYY-MM-DD: the invoice date.", example: "2026-11-13" }),
  dueDate: z.string().openapi({ description: "YYYY-MM-DD.", example: "2026-12-13" }),
  overdue: z.boolean().openapi({
    description:
      "true when the bill is `unpaid` or `partially_paid` and `dueDate` is before today (organization timezone). Worked out on every read.",
    example: false,
  }),
  subtotal: money("39.600", "Sum of the lines' `subtotal`, VAT-exclusive."),
  tax: money("3.958", "Sum of the lines' `tax` plus `vatAdjustment`."),
  vatAdjustment: signedMoney("-0.002", "The rounding correction entered to match the invoice; \"0.000\" when none."),
  total: money("43.558", "subtotal + tax: what is owed for this bill."),
  paid: money("20.000", "Sum of the allocations of payments that are not void."),
  balanceDue: money("23.558", "total − paid − credited. \"0.000\" once paid, and for a void bill."),
  credited: money("0.000").openapi({
    description:
      "Phase 3e: debit note credit applied to this bill (its own notes and spare credit applied from others), VAT included, notes that are not void only. Counts toward `paid` status like a payment.",
    example: "0.000",
  }),
  costVariance: signedMoney(
    "1.200",
    "Sum of the goods lines' `costVariance`: how much more (or, negative, less) the bill costs than the receipts put into stock. Stock is not revalued; kept for purchase-price-variance reporting."
  ),
  inputTax: BillInputTaxSchema,
  version: z.number().int().openapi({
    description: "Goes up by one on every change (each payment allocated or voided, and a void). Send it back when voiding.",
    example: 2,
  }),
  createdBy: PurchaseOrderUserRefSchema,
  createdAt: isoDate("2026-11-13T08:00:00.000Z"),
  updatedAt: isoDate("2026-11-14T10:00:00.000Z"),
};

export const BillSummarySchema = z
  .object({
    ...billCore,
    lineCount: z.number().int().openapi({ example: 3 }),
  })
  .openapi("BillSummary");

export const BillLineSchema = z
  .object({
    id: objectId("665f1c2e8a4b3c0012ab3e01", "Line id. Debit notes (Phase 3e) may refer to it."),
    kind: z.string().openapi({
      description: "`goods` (billed from a goods receipt line) or `service` (no receipt). Open-ended.",
      example: "goods",
    }),
    goodsReceipt: BillGoodsReceiptRefSchema.nullable().openapi({ description: "Goods lines: the receipt billed. null on a service line." }),
    goodsReceiptLineId: objectId("665f1c2e8a4b3c0012ab3d01").nullable().openapi({ description: "null on a service line." }),
    store: StockStoreRefSchema.nullable().openapi({ description: "Goods lines: the store that received the goods. null on a service line." }),
    variant: StockVariantRefSchema,
    product: StockProductRefSchema,
    quantity: quantity(24, "Billed on this line."),
    unitCost: money("1.650", "VAT-exclusive price per unit, as on the invoice."),
    receivedUnitCost: money("1.600", "Goods lines: the receipt line's `unitCost`.").nullable().openapi({
      description: "Goods lines: the receipt line's `unitCost`. null on a service line.",
    }),
    subtotal: money("39.600", "quantity × unitCost, rounded to the currency's decimals."),
    tax: z
      .object({
        taxPreference: z.string().openapi({
          description: "The product's: `standard`, `zero_rated`, `exempt` or `out_of_scope` (open-ended).",
          example: "standard",
        }),
        taxRate: z
          .object({
            id: objectId("665f1c2e8a4b3c0012ab3600"),
            name: z.string().openapi({ example: "VAT 10%" }),
            rate: z.number().openapi({ description: "Percent.", example: 10 }),
          })
          .nullable()
          .openapi({ description: "The rate charged; null when the line carries no VAT." }),
        tax: money(
          "3.960",
          "subtotal × rate, rounded. 0 when the vendor is not `vat_registered`, the product is not `standard`, or the rate was set to none."
        ),
      })
      .openapi("BillLineTax"),
    total: money("43.560", "subtotal + tax."),
    costVariance: signedMoney(
      "1.200",
      "Goods lines: what this line costs the business minus what the receipt put into stock for the same quantity. With a TRN: subtotal − quantity × receipt `unitCost`. Without a TRN (VAT is part of the cost): total − quantity × receipt `stockUnitCost`. \"0.000\" on a service line."
    ),
    returnedQuantity: quantity(1).openapi({
      description: "Phase 3e: how much of this line's quantity returns credited. Never above `quantity`.",
    }),
    credited: money("1.650").openapi({
      description:
        "Phase 3e: VAT-exclusive amount credited on this line by debit notes that are not void (returns at `unitCost`, and price adjustments). Never above `subtotal`.",
      example: "1.650",
    }),
    note: z.string().nullable().openapi({ example: "Price increase from 1 Nov" }),
  })
  .openapi("BillLine");

export const BillPaymentRefSchema = z
  .object({
    id: objectId("665f1c2e8a4b3c0012ab3f00"),
    number: z.string().openapi({ example: "PAY-00002" }),
    paymentDate: z.string().openapi({ description: "YYYY-MM-DD.", example: "2026-11-14" }),
    method: z.string().openapi({ example: "bank_transfer" }),
    amount: money("20.000", "The part of the payment allocated to this bill."),
    status: z.string().openapi({
      description: "The payment's: `posted` or `void`. Void payments are listed but do not count toward `paid`.",
      example: "posted",
    }),
  })
  .openapi("BillPaymentRef");

export const BillSchema = z
  .object({
    ...billCore,
    notes: z.string().nullable().openapi({ example: "October statement, two deliveries." }),
    lines: z.array(BillLineSchema),
    payments: z.array(BillPaymentRefSchema).openapi({ description: "Every payment allocated to this bill, oldest first, void ones included." }),
    debitNotes: z
      .array(
        z
          .object({
            id: objectId("665f1c2e8a4b3c0012ab4100"),
            number: z.string().openapi({ example: "DN-00003" }),
            type: z.string().openapi({ description: "`return` or `price_adjustment` (open-ended).", example: "return" }),
            amount: money("1.815", "The credit this note gave this bill, VAT included."),
            status: z.string().openapi({
              description: "The note's: `open`, `applied` or `void`. Void notes do not count toward `credited`.",
              example: "open",
            }),
          })
          .openapi("BillDebitNoteRef")
      )
      .openapi({
        description:
          "Phase 3e: every debit note that credited this bill, oldest first, void ones included: notes against it and notes whose spare credit was applied to it.",
      }),
    voided: statusEventOf("null unless voided."),
    voidReason: z.string().nullable().openapi({ example: null as unknown as string }),
  })
  .openapi("Bill");

export const BillDataSchema = z.object({ bill: BillSchema }).openapi("BillData");

export const BillListDataSchema = z
  .object({
    bills: z.array(BillSummarySchema),
    pagination: PaginationSchema,
  })
  .openapi("BillListData");

const VendorPaymentVendorSchema = z
  .object({
    id: objectId("665f1c2e8a4b3c0012ab3900"),
    name: z.string().openapi({ example: "Gulf Roasters W.L.L." }),
    isActive: z.boolean().openapi({ description: "The vendor's current status.", example: true }),
  })
  .openapi("VendorPaymentVendor");

const vendorPaymentCore = {
  id: objectId("665f1c2e8a4b3c0012ab3f00"),
  number: z.string().openapi({
    description: "Per organization, given when the payment is posted: PAY-00001, PAY-00002… (more digits after PAY-99999).",
    example: "PAY-00002",
  }),
  status: z.string().openapi({ description: "`posted` or `void`. Read it as an open-ended string.", example: "posted" }),
  vendor: VendorPaymentVendorSchema,
  paymentDate: z.string().openapi({ description: "YYYY-MM-DD.", example: "2026-11-14" }),
  amount: money("250.000", "Total paid; the sum of the allocations."),
  method: z.string().openapi({
    description: "`cash`, `bank_transfer`, `cheque`, `card` or `other`. Read it as an open-ended string.",
    example: "bank_transfer",
  }),
  reference: z.string().nullable().openapi({ example: "FT26318XK2" }),
  version: z.number().int().openapi({ description: "Send it back when voiding.", example: 1 }),
  createdBy: PurchaseOrderUserRefSchema,
  createdAt: isoDate("2026-11-14T10:00:00.000Z"),
  updatedAt: isoDate("2026-11-14T10:00:00.000Z"),
};

export const VendorPaymentSummarySchema = z
  .object({
    ...vendorPaymentCore,
    billCount: z.number().int().openapi({ example: 2 }),
  })
  .openapi("VendorPaymentSummary");

export const VendorPaymentAllocationSchema = z
  .object({
    bill: z
      .object({
        id: objectId("665f1c2e8a4b3c0012ab3e00"),
        number: z.string().openapi({ example: "BILL-00004" }),
        vendorInvoiceNumber: z.string().openapi({ example: "INV-2026-4471" }),
      })
      .openapi("VendorPaymentBillRef"),
    amount: money("20.000", "The part of the payment that went to this bill."),
  })
  .openapi("VendorPaymentAllocation");

export const VendorPaymentSchema = z
  .object({
    ...vendorPaymentCore,
    notes: z.string().nullable().openapi({ example: "Settles October statement." }),
    allocations: z.array(VendorPaymentAllocationSchema),
    voided: statusEventOf("null unless voided."),
    voidReason: z.string().nullable().openapi({ example: null as unknown as string }),
  })
  .openapi("VendorPayment");

export const VendorPaymentDataSchema = z
  .object({
    payment: VendorPaymentSchema,
    bills: z.array(BillSummarySchema).openapi({
      description:
        "On create and void only: the bills it touched, after the change (new `status`, `paid`, `balanceDue`, `version`), so the screen can refresh without more calls. Empty on GET.",
    }),
  })
  .openapi("VendorPaymentData");

export const VendorPaymentListDataSchema = z
  .object({
    payments: z.array(VendorPaymentSummarySchema),
    pagination: PaginationSchema,
  })
  .openapi("VendorPaymentListData");

// ---------- Vendor returns and debit notes (Phase 3e) ----------

const VendorReturnVendorSchema = PurchaseOrderVendorSchema.openapi("VendorReturnVendor", {
  description: "A copy of the vendor's details taken when the return was posted; only `isActive` stays live.",
});

const DebitNoteRefSchema = z
  .object({
    id: objectId("665f1c2e8a4b3c0012ab4100"),
    number: z.string().openapi({ example: "DN-00003" }),
    bill: z
      .object({
        id: objectId("665f1c2e8a4b3c0012ab3e00"),
        number: z.string().openapi({ example: "BILL-00004" }),
      })
      .openapi("DebitNoteBillRef"),
    total: money("1.815", "The note's total credit, VAT included."),
  })
  .openapi("DebitNoteRef");

const vendorReturnCore = {
  id: objectId("665f1c2e8a4b3c0012ab4000"),
  number: z.string().openapi({
    description: "Per organization, given when the return is posted: RTN-00001, RTN-00002… (more digits after RTN-99999).",
    example: "RTN-00003",
  }),
  store: StockStoreRefSchema,
  vendor: VendorReturnVendorSchema,
  returnDate: z.string().openapi({ description: "YYYY-MM-DD: when the goods left (store timezone).", example: "2026-11-18" }),
  reason: z.string().openapi({
    description: "`damaged`, `expired`, `wrong_item`, `excess` or `other`. Read it as an open-ended string.",
    example: "damaged",
  }),
  vendorReference: z.string().nullable().openapi({ example: "RMA-2026-118" }),
  stockValue: money("3.200").nullable().openapi({
    description:
      "Sum of the lines' `stockValue`: what the returned goods were worth in stock (at average cost). Not the credit: see `credit`. null without `inventory:read` for this store, as for other stock costs.",
    example: "3.200",
  }),
  credit: money("1.815", "Sum of the debit notes' `total` (VAT included); \"0.000\" when nothing returned had been billed."),
  createdBy: PurchaseOrderUserRefSchema,
  createdAt: isoDate("2026-11-18T07:30:00.000Z"),
};

export const VendorReturnSummarySchema = z
  .object({
    ...vendorReturnCore,
    lineCount: z.number().int().openapi({ example: 1 }),
  })
  .openapi("VendorReturnSummary");

export const VendorReturnLineSchema = z
  .object({
    id: objectId("665f1c2e8a4b3c0012ab4001"),
    goodsReceipt: BillGoodsReceiptRefSchema,
    goodsReceiptLineId: objectId("665f1c2e8a4b3c0012ab3d01"),
    variant: StockVariantRefSchema,
    product: StockProductRefSchema,
    quantity: quantity(2, "Sent back on this line."),
    unbilledQuantity: quantity(1, "The part of `quantity` that had not been billed yet: it only lowers the receipt line's `billableQuantity`."),
    creditedQuantity: quantity(1, "The part that had been billed and is credited on `billLine` (`quantity − unbilledQuantity`)."),
    billLine: z
      .object({
        bill: z
          .object({
            id: objectId("665f1c2e8a4b3c0012ab3e00"),
            number: z.string().openapi({ example: "BILL-00004" }),
          })
          .openapi("VendorReturnBillRef"),
        lineId: objectId("665f1c2e8a4b3c0012ab3e01"),
        unitCost: money("1.650", "The bill line's VAT-exclusive price: what each credited unit is credited at."),
      })
      .nullable()
      .openapi("VendorReturnBillLineRef", { description: "The bill line credited; null when `creditedQuantity` is 0." }),
    stocked: z.boolean().openapi({
      description: "false when the product does not track inventory: the line is recorded but stock does not change.",
      example: true,
    }),
    unitCost: money("1.600").nullable().openapi({
      description:
        "The store's average cost per unit when the goods left (the average itself does not change). null when `stocked` is false, or without `inventory:read` for this store.",
      example: "1.600",
    }),
    stockValue: money("3.200").nullable().openapi({
      description: "quantity × unitCost, rounded; \"0.000\" when `stocked` is false; null without `inventory:read` for this store.",
      example: "3.200",
    }),
    quantityAfter: quantity(40).nullable().openapi({
      description: "The store's stock of this variant right after the return; null when `stocked` is false.",
    }),
    note: z.string().nullable().openapi({ example: "Seal broken on 2 bags" }),
  })
  .openapi("VendorReturnLine");

export const VendorReturnSchema = z
  .object({
    ...vendorReturnCore,
    notes: z.string().nullable().openapi({ example: "Collected by the vendor's driver." }),
    lines: z.array(VendorReturnLineSchema),
    debitNotes: z.array(DebitNoteRefSchema).openapi({
      description: "The debit notes this return created, one per bill credited. Empty when nothing returned had been billed.",
    }),
  })
  .openapi("VendorReturn");

export const VendorReturnDataSchema = z.object({ vendorReturn: VendorReturnSchema }).openapi("VendorReturnData");

export const VendorReturnListDataSchema = z
  .object({
    vendorReturns: z.array(VendorReturnSummarySchema),
    pagination: PaginationSchema,
  })
  .openapi("VendorReturnListData");

const debitNoteCore = {
  id: objectId("665f1c2e8a4b3c0012ab4100"),
  number: z.string().openapi({
    description: "Per organization, given when the note is posted: DN-00001, DN-00002… (more digits after DN-99999).",
    example: "DN-00003",
  }),
  type: z.string().openapi({
    description: "`return` (created by a vendor return) or `price_adjustment` (recorded on its own). Read it as an open-ended string.",
    example: "return",
  }),
  status: z.string().openapi({
    description: "`open` (some credit not yet applied), `applied` (all of it used) or `void`. Read it as an open-ended string.",
    example: "applied",
  }),
  vendor: BillVendorSchema,
  bill: z
    .object({
      id: objectId("665f1c2e8a4b3c0012ab3e00"),
      number: z.string().openapi({ example: "BILL-00004" }),
      vendorInvoiceNumber: z.string().openapi({ description: "The invoice this note corrects.", example: "INV-2026-4471" }),
      billDate: z.string().openapi({ description: "YYYY-MM-DD.", example: "2026-11-13" }),
    })
    .openapi("DebitNoteOriginalBill"),
  vendorReturn: z
    .object({
      id: objectId("665f1c2e8a4b3c0012ab4000"),
      number: z.string().openapi({ example: "RTN-00003" }),
      store: StockStoreRefSchema,
    })
    .nullable()
    .openapi("DebitNoteReturnRef", { description: "The return that created it; null for a price adjustment." }),
  debitNoteDate: z.string().openapi({
    description: "YYYY-MM-DD (organization timezone). A return's note takes the `returnDate`.",
    example: "2026-11-18",
  }),
  vendorReference: z.string().nullable().openapi({ description: "The vendor's credit note number.", example: "CN-2026-031" }),
  reason: z.string().openapi({
    description: "Why the vendor is debited. A return's note names the return and its reason, e.g. `Goods returned on RTN-00003 (damaged)`.",
    example: "Goods returned on RTN-00003 (damaged)",
  }),
  subtotal: money("1.650", "Sum of the lines' `subtotal`, VAT-exclusive."),
  tax: money("0.165", "Sum of the lines' `tax`: VAT reversed at the bill lines' rates."),
  total: money("1.815", "subtotal + tax: the credit."),
  applied: money("1.815", "Credit used so far (its own bill first, then other bills): the sum of `applications` on a note that is not void."),
  unapplied: money("0.000", "total − applied: vendor credit still to use. \"0.000\" for a void note."),
  version: z.number().int().openapi({
    description: "Goes up by one on every change (each application, and a void). Send it back when applying or voiding.",
    example: 1,
  }),
  createdBy: PurchaseOrderUserRefSchema,
  createdAt: isoDate("2026-11-18T07:30:00.000Z"),
  updatedAt: isoDate("2026-11-18T07:30:00.000Z"),
};

export const DebitNoteSummarySchema = z
  .object({
    ...debitNoteCore,
    lineCount: z.number().int().openapi({ example: 1 }),
  })
  .openapi("DebitNoteSummary");

export const DebitNoteLineSchema = z
  .object({
    id: objectId("665f1c2e8a4b3c0012ab4101"),
    billLineId: objectId("665f1c2e8a4b3c0012ab3e01", "The bill line credited."),
    variant: StockVariantRefSchema,
    product: StockProductRefSchema,
    quantity: quantity(1).nullable().openapi({ description: "Return notes: the quantity credited. null for a price adjustment." }),
    unitCost: money("1.650").nullable().openapi({
      description: "Return notes: the bill line's VAT-exclusive price. null for a price adjustment.",
      example: "1.650",
    }),
    subtotal: money("1.650", "VAT-exclusive credit: quantity × unitCost (returns, capped at what is still uncredited on the bill line), or the amount entered (price adjustments)."),
    tax: z
      .object({
        taxRate: z
          .object({
            id: objectId("665f1c2e8a4b3c0012ab3600"),
            name: z.string().openapi({ example: "VAT 10%" }),
            rate: z.number().openapi({ description: "Percent.", example: 10 }),
          })
          .nullable()
          .openapi({ description: "The bill line's rate; null when the bill line carries no VAT." }),
        tax: money("0.165", "subtotal × rate, rounded; \"0.000\" without a rate."),
      })
      .openapi("DebitNoteLineTax"),
    total: money("1.815", "subtotal + tax."),
    note: z.string().nullable().openapi({ example: "Seal broken on 2 bags" }),
  })
  .openapi("DebitNoteLine");

export const DebitNoteApplicationSchema = z
  .object({
    bill: z
      .object({
        id: objectId("665f1c2e8a4b3c0012ab3e00"),
        number: z.string().openapi({ example: "BILL-00004" }),
        vendorInvoiceNumber: z.string().openapi({ example: "INV-2026-4471" }),
      })
      .openapi("DebitNoteApplicationBillRef"),
    amount: money("1.815", "Credit used on this bill, VAT included."),
    appliedAt: isoDate("2026-11-18T07:30:00.000Z"),
    appliedBy: PurchaseOrderUserRefSchema,
  })
  .openapi("DebitNoteApplication");

export const DebitNoteSchema = z
  .object({
    ...debitNoteCore,
    notes: z.string().nullable().openapi({ example: null as unknown as string }),
    lines: z.array(DebitNoteLineSchema),
    applications: z.array(DebitNoteApplicationSchema).openapi({
      description:
        "Where the credit went, oldest first: its own bill (when it still had a balance) and any bill the spare credit was applied to later. Kept on a void note for the record.",
    }),
    voided: statusEventOf("null unless voided."),
    voidReason: z.string().nullable().openapi({ example: null as unknown as string }),
  })
  .openapi("DebitNote");

export const DebitNoteDataSchema = z
  .object({
    debitNote: DebitNoteSchema,
    bills: z.array(BillSummarySchema).openapi({
      description:
        "On create, apply and void only: the bills it touched, after the change (new `status`, `credited`, `balanceDue`, `version`), so the screen can refresh without more calls. Empty on GET.",
    }),
  })
  .openapi("DebitNoteData");

export const DebitNoteListDataSchema = z
  .object({
    debitNotes: z.array(DebitNoteSummarySchema),
    pagination: PaginationSchema,
  })
  .openapi("DebitNoteListData");

// ---------- Registers, customers and the till (Phase 4a-2) ----------

export const RegisterSchema = z
  .object({
    _id: objectId("665f1c2e8a4b3c0012ab4200"),
    id: objectId("665f1c2e8a4b3c0012ab4200"),
    organizationId: objectId("665f1c2e8a4b3c0012ab3300"),
    storeId: objectId("665f1c2e8a4b3c0012ab3400"),
    name: z.string().openapi({ example: "Counter 2" }),
    isActive: z.boolean().openapi({ example: true }),
    drawerLimit: money("300.000", "Expected cash above this shows `drawerOverLimit` on the shift. \"0.000\" means no limit."),
    lastClosingCash: money(
      "182.500",
      "The counted cash of this register's last closed shift; the till pre-fills the next opening float with it. null before the first close."
    ).nullable(),
    currentShift: z
      .object({
        id: objectId("665f1c2e8a4b3c0012ab4500"),
        status: z.enum(["open", "on_break"]).openapi({ example: "open" }),
        cashier: z.object({ id: objectId("665f1c2e8a4b3c0012ab1100"), name: z.string().openapi({ example: "Ahmed Ali" }) }),
        openedAt: isoDate("2026-12-01T05:00:00.000Z"),
      })
      .nullable()
      .openapi({ description: "The shift running on this register, so the picker can show it as busy. null when free." }),
    createdAt: isoDate("2026-11-21T08:00:00.000Z"),
    updatedAt: isoDate("2026-11-21T08:00:00.000Z"),
  })
  .openapi("Register", {
    description:
      "One till in a store, with its drawer limit, last closing cash and the shift running on it.",
  });

export const RegisterDataSchema = z.object({ register: RegisterSchema }).openapi("RegisterData");

export const RegisterListDataSchema = z
  .object({
    registers: z
      .array(RegisterSchema)
      .openapi({ description: "Every register of the store (a store has few), sorted by name. Not paginated." }),
  })
  .openapi("RegisterListData");

const BuyerIdSchema = z
  .object({
    scheme: z.string().openapi({ description: "CRN, 700, NAT, IQA, MOM, MLS, SAG, GCC, PAS or OTH.", example: "CRN" }),
    value: z.string().openapi({ example: "1010123456" }),
  })
  .nullable()
  .openapi("BuyerId", {
    description: "Saudi Arabia: the buyer's ID for a ZATCA invoice when they have no VAT number. null otherwise.",
  });

export const CustomerSchema = z
  .object({
    _id: objectId("665f1c2e8a4b3c0012ab4300"),
    id: objectId("665f1c2e8a4b3c0012ab4300"),
    organizationId: objectId("665f1c2e8a4b3c0012ab3300"),
    name: z.string().openapi({ example: "Fatima Al Khalifa" }),
    phone: z.string().openapi({ description: "As entered.", example: "+973 3600 1234" }),
    email: z.string().nullable().openapi({ example: "fatima@example.bh" }),
    address: z
      .object({
        line1: z.string().nullable().openapi({ example: "Flat 21, Building 450" }),
        line2: z.string().nullable().openapi({ example: "Road 1705, Block 317" }),
        city: z.string().nullable().openapi({ example: "Manama" }),
        state: z.string().nullable().openapi({ example: "Capital Governorate" }),
        postalCode: z.string().nullable().openapi({ example: "317" }),
        buildingNumber: z.string().nullable().openapi({ description: "Saudi national address (4 digits).", example: null as unknown as string }),
        additionalNumber: z.string().nullable().openapi({ description: "Saudi national address (4 digits).", example: null as unknown as string }),
        district: z.string().nullable().openapi({ example: null as unknown as string }),
      })
      .openapi({ description: "Always present; unset fields are null." }),
    taxRegistrationNumber: z.string().nullable().openapi({
      description: "Normalised (no spaces or hyphens). Set: the customer gets a full tax invoice. null: a simplified invoice.",
      example: null as unknown as string,
    }),
    stateCode: z.string().nullable().openapi({
      description:
        "India only: the GST state code from the GSTIN's first two digits. null without a GSTIN and outside India. Read-only. From 4c, a full tax invoice for a GSTIN from another state than the store is refused (IGST is not supported yet).",
      example: null as unknown as string,
    }),
    buyerId: BuyerIdSchema,
    notes: z.string().nullable().openapi({ example: "Prefers WhatsApp receipts." }),
    isActive: z.boolean().openapi({ example: true }),
    saleCount: z.number().int().openapi({
      description: "Sales made to this customer (0 until 4c). A customer with sales cannot be deleted; deactivate them instead.",
      example: 0,
    }),
    totalSpent: money(
      "12.450",
      "What the customer has paid on their sales: the sum of each sale's `amountDue` (cash rounding included), in the organization's currency. Updated by checkout; from 4d, returns take refunds off it."
    ),
    lastSaleAt: z.string().datetime().nullable().openapi({
      description: "When their latest sale was made (server time). null if they have none.",
      example: "2026-12-09T10:15:00.000Z",
    }),
    createdAt: isoDate("2026-11-21T08:00:00.000Z"),
    updatedAt: isoDate("2026-11-21T08:00:00.000Z"),
  })
  .openapi("Customer");

export const CustomerDataSchema = z.object({ customer: CustomerSchema }).openapi("CustomerData");

export const CustomerListDataSchema = z
  .object({
    customers: z.array(CustomerSchema),
    pagination: PaginationSchema,
  })
  .openapi("CustomerListData");

export const CustomerLookupDataSchema = z
  .object({
    match: CustomerSchema.nullable().openapi({
      description: "The active customer whose normalised phone equals the input's exactly: attach them automatically. null when none.",
    }),
    suggestions: z.array(CustomerSchema).openapi({
      description:
        "Up to 4 other active customers whose normalised phone **starts with** the input's digits, shortest numbers first. Never includes `match`. Empty when none.",
    }),
  })
  .openapi("CustomerLookupData");

export const CustomerImportResultSchema = z
  .object({
    row: z.number().int().openapi({ description: "1-based position of the row in `rows`.", example: 2 }),
    status: z.enum(["created", "duplicate", "invalid"]).openapi({
      description: [
        "- `created`: a new customer; `customerId` is it.",
        "- `duplicate`: the phone belongs to an existing customer, or to an earlier row of this import. Nothing changed; `customerId` is that customer. Re-running the same file reports every row as a duplicate.",
        "- `invalid`: the row failed validation; `errors` says why, in the usual `{ field, code, message }` form.",
      ].join("\n"),
      example: "created",
    }),
    customerId: objectId("665f1c2e8a4b3c0012ab4300").nullable().openapi({ description: "null for `invalid`." }),
    errors: z
      .array(z.object({ field: z.string().optional(), code: z.string().optional(), message: z.string().optional() }))
      .openapi({ description: "Empty unless `invalid`.", example: [] }),
  })
  .openapi("CustomerImportResult");

export const CustomerImportDataSchema = z
  .object({
    summary: z.object({
      received: z.number().int().openapi({ example: 250 }),
      created: z.number().int().openapi({ example: 241 }),
      duplicate: z.number().int().openapi({ example: 6 }),
      invalid: z.number().int().openapi({ example: 3 }),
    }),
    results: z.array(CustomerImportResultSchema).openapi({ description: "One per row, in row order." }),
  })
  .openapi("CustomerImportData");

export const TillItemSchema = z
  .object({
    variantId: objectId("665f1c2e8a4b3c0012ab3801", "What a 4c sale line sends."),
    productId: objectId("665f1c2e8a4b3c0012ab3800"),
    name: z.string().openapi({
      description: "The variant's display name: product name plus attribute values in the product's order.",
      example: "Crew-neck T-shirt - M / Red",
    }),
    nameAr: z.string().nullable().openapi({ description: "The product's Arabic name, or null.", example: null as unknown as string }),
    sku: z.string().nullable().openapi({ example: "TSH-M-RED" }),
    barcodes: z.object({
      upc: z.string().nullable().openapi({ example: null as unknown as string }),
      ean: z.string().nullable().openapi({ example: "6291041500213" }),
      isbn: z.string().nullable().openapi({ example: null as unknown as string }),
    }),
    type: z.enum(["goods", "service"]).openapi({ example: "goods" }),
    unit: z.string().openapi({ example: "pcs" }),
    hsnOrSac: z.string().nullable().openapi({ example: "61091000" }),
    category: z
      .object({ id: objectId("665f1c2e8a4b3c0012ab3700"), name: z.string().openapi({ example: "T-shirts" }) })
      .nullable(),
    imageUrl: z.string().nullable().openapi({ example: null as unknown as string }),
    sellingPrice: money(
      "5.000",
      "The organization-wide selling price (decision 8: no per-store prices), as a decimal string. Includes tax when `pricesIncludeTax` is true."
    ),
    pricesIncludeTax: z.boolean().openapi({
      description: "The organization's `settings.sales.pricesIncludeTax`, repeated so the till needs no extra call.",
      example: true,
    }),
    taxPreference: z.enum(["standard", "zero_rated", "exempt", "out_of_scope"]).openapi({ example: "standard" }),
    taxRate: z
      .object({
        id: objectId("665f1c2e8a4b3c0012ab3600"),
        name: z.string().openapi({ example: "VAT 10%" }),
        rate: z.number().openapi({ example: 10 }),
        components: z.array(TaxComponentSchema).openapi({ description: "India: CGST + SGST halves. GCC: one VAT component." }),
      })
      .nullable()
      .openapi({ description: "null unless `taxPreference` is standard. For display only: the sale (4c) works out tax on the server." }),
    trackInventory: z.boolean().openapi({ example: true }),
    stockOnHand: z.number().nullable().openapi({
      description:
        "Quantity on hand at THIS store. null when the product does not track inventory (always for services). Can be 0 or less; whether a sale may take it below 0 is a 4c rule.",
      example: 12,
    }),
  })
  .openapi("TillItem", {
    description: "One sellable variant as the till sees it: price, tax and stock at this store. Never carries costs.",
  });

export const TillLookupDataSchema = z
  .object({
    item: TillItemSchema,
    matchedOn: z.enum(["sku", "upc", "ean", "isbn"]).openapi({ example: "ean" }),
  })
  .openapi("TillLookupData");

export const TillItemListDataSchema = z
  .object({
    items: z.array(TillItemSchema),
    pagination: PaginationSchema,
  })
  .openapi("TillItemListData");

// ---------- Shifts and the cash drawer (Phase 4b) ----------

const PersonRefSchema = z
  .object({
    id: objectId("665f1c2e8a4b3c0012ab1100"),
    name: z.string().openapi({ example: "Ahmed Ali" }),
  })
  .openapi("PersonRef");

export const ShiftBreakSchema = z
  .object({
    id: objectId("665f1c2e8a4b3c0012ab4510"),
    type: z.enum(["lunch", "prayer", "short", "personal"]).openapi({ example: "prayer" }),
    startedAt: isoDate("2026-12-01T09:00:00.000Z"),
    endedAt: isoDate("2026-12-01T09:12:00.000Z").nullable().openapi({ description: "null while the break is running." }),
    durationMinutes: z.number().int().openapi({
      description: "Whole minutes, at least 1 once ended; 0 while running.",
      example: 12,
    }),
  })
  .openapi("ShiftBreak");

export const CashCountSchema = z
  .object({
    id: objectId("665f1c2e8a4b3c0012ab4520"),
    kind: z.enum(["opening", "mid", "close"]).openapi({ example: "close" }),
    countedCash: money("182.500"),
    lines: z
      .array(z.object({ value: money("20.000"), quantity: z.number().int().openapi({ example: 7 }) }))
      .openapi({ description: "The note-by-note count, highest value first. Empty when only a total was entered." }),
    expectedCash: money(
      "120.500",
      "What the drawer should have held at the moment of the count (opening + cash sales − cash refunds + pay-ins − pay-outs − drops), kept as it was then. null on an `opening` count, and **null while hidden** (blind close): on a running shift, for a caller without `shift:read`."
    ).nullable(),
    variance: money("-0.500", "countedCash − expectedCash, signed. null when expectedCash is.").nullable(),
    varianceStatus: z.enum(["balanced", "over", "short"]).nullable().openapi({
      description: "Against the store's `cashSettings.tolerance` at the moment of the count. null when expectedCash is.",
      example: "balanced",
    }),
    countedBy: PersonRefSchema,
    countedAt: isoDate("2026-12-01T13:00:00.000Z"),
    notes: z.string().nullable().openapi({ example: null as unknown as string }),
  })
  .openapi("CashCount", {
    description:
      "A count of the drawer. `mid` and `close` counts carry the expected cash and variance at that moment, so the drawer screen can show \"short by 2.000 at 3 PM\" from server figures. The `close` count's figures equal the shift's `cash.expected`, `cash.variance` and `cash.varianceStatus`.",
  });

export const CashMovementSchema = z
  .object({
    _id: objectId("665f1c2e8a4b3c0012ab4530"),
    id: objectId("665f1c2e8a4b3c0012ab4530"),
    number: z.string().openapi({ description: "Organization-wide: CM-00001, CM-00002, …", example: "CM-00042" }),
    shiftId: objectId("665f1c2e8a4b3c0012ab4500"),
    storeId: objectId("665f1c2e8a4b3c0012ab3400"),
    registerId: objectId("665f1c2e8a4b3c0012ab4200"),
    type: z.enum(["pay_in", "pay_out", "drop"]).openapi({ example: "pay_out" }),
    amount: money("12.000", "Always positive; the type says which way the cash went."),
    reason: z.string().openapi({ example: "petty_cash" }),
    note: z.string().nullable().openapi({ example: "Milk and sugar for the staff room." }),
    reference: z.string().nullable().openapi({ example: "PCV-0042" }),
    recordedBy: PersonRefSchema,
    date: z.string().openapi({ description: "The store's local date the movement was recorded (YYYY-MM-DD). The lists' `from`/`to` filter on it.", example: "2026-12-01" }),
    createdAt: isoDate("2026-12-01T10:30:00.000Z"),
  })
  .openapi("CashMovement", {
    description: "Final once saved. A mistake is fixed with an opposite movement (e.g. a `pay_in` with reason `correction`).",
  });

/** A movement as the Movements tab lists it: with the names a table row shows. */
export const CashMovementListItemSchema = CashMovementSchema.extend({
  store: PersonRefSchema.openapi({ description: "The store: id and its current name.", example: { id: "665f1c2e8a4b3c0012ab3400", name: "Seef Mall" } }),
  register: PersonRefSchema.openapi({ description: "The register: id and its current name.", example: { id: "665f1c2e8a4b3c0012ab4200", name: "Counter 2" } }),
  cashier: PersonRefSchema.openapi({ description: "The cashier whose shift (drawer) it belongs to. May differ from `recordedBy` when a manager recorded it." }),
}).openapi("CashMovementListItem");

export const CashMovementListDataSchema = z
  .object({
    cashMovements: z.array(CashMovementListItemSchema).openapi({ description: "Newest first." }),
    pagination: PaginationSchema,
  })
  .openapi("CashMovementListData");

const ShiftCashSchema = z
  .object({
    opening: money("50.000", "The opening float."),
    salesCash: money("150.000", "Cash taken by sales (after cash rounding, net of change). \"0.000\" until 4c."),
    refundsCash: money("5.000", "Cash paid back by returns and voids. \"0.000\" until 4d."),
    payIns: money("0.000"),
    payOuts: money("12.000"),
    drops: money("0.000"),
    expected: money(
      "183.000",
      "opening + salesCash − refundsCash + payIns − payOuts − drops. **null while hidden** (blind close): on a running shift, for a caller without `shift:read`."
    ).nullable(),
    counted: money("182.500", "The closing count. null until the shift is closed.").nullable(),
    variance: money("-0.500", "counted − expected, signed. null until closed (and while expected is hidden).").nullable(),
    varianceStatus: z.enum(["balanced", "over", "short"]).nullable().openapi({
      description: "Against the store's `cashSettings.tolerance`, kept as it was at close. null until closed.",
      example: "short",
    }),
  })
  .openapi("ShiftCash");

const shiftCore = {
  _id: objectId("665f1c2e8a4b3c0012ab4500"),
  id: objectId("665f1c2e8a4b3c0012ab4500"),
  organizationId: objectId("665f1c2e8a4b3c0012ab3300"),
  storeId: objectId("665f1c2e8a4b3c0012ab3400"),
  store: PersonRefSchema.openapi({ description: "The store: id and its current name (for the \"All stores\" view).", example: { id: "665f1c2e8a4b3c0012ab3400", name: "Seef Mall" } }),
  register: PersonRefSchema.openapi({ description: "The register: id and its current name.", example: { id: "665f1c2e8a4b3c0012ab4200", name: "Counter 2" } }),
  cashier: PersonRefSchema.openapi({ description: "Who opened (owns) the shift, with the name as it was at open." }),
  date: z.string().openapi({ description: "The store's local date the shift opened (YYYY-MM-DD).", example: "2026-12-01" }),
  status: z.enum(["open", "on_break", "closed"]).openapi({ example: "closed" }),
  openedAt: isoDate("2026-12-01T05:00:00.000Z"),
  closedAt: isoDate("2026-12-01T13:00:00.000Z").nullable(),
  closedBy: PersonRefSchema.nullable().openapi({ description: "Who closed it. Differs from `cashier` on a force close by a manager." }),
  forceClosed: z.boolean().openapi({ description: "Closed by someone other than the cashier.", example: false }),
  reportId: objectId("665f1c2e8a4b3c0012ab7100").nullable().openapi({
    description: "The shift close report (GET .../shifts/{shiftId}/report). null while the shift runs, and for shifts closed before reports existed.",
  }),
  breaks: z.array(ShiftBreakSchema).openapi({ description: "Oldest first. At most one is running (the shift is then `on_break`)." }),
  totalBreakMinutes: z.number().int().openapi({ example: 42 }),
  netWorkMinutes: z.number().int().openapi({ description: "From open to close (or now) minus breaks.", example: 438 }),
  transactionCount: z.number().int().openapi({ description: "Sales and returns rung on this shift. 0 until 4c.", example: 0 }),
  totalSales: money("150.000", "Gross sales total. \"0.000\" until 4c."),
  totalRefunds: money("5.000", "Returns and voids. \"0.000\" until 4d."),
  netSales: money("145.000"),
  salesByMethod: z
    .object({
      cash: money("150.000"),
      card: money("0.000"),
      wallet: money("0.000"),
      bank_transfer: money("0.000"),
    })
    .openapi({ description: "Net taken per payment method (the fixed set; `wallet` is labelled UPI in India). All \"0.000\" until 4c." }),
  cash: ShiftCashSchema,
  drawerOverLimit: z.boolean().openapi({
    description: "True while a running shift's expected cash is above the register's `drawerLimit`: the till prompts a drop. Always false when there is no limit or the shift is closed.",
    example: false,
  }),
  notes: z
    .object({
      opening: z.string().nullable().openapi({ example: "Float handed over by Ahmed." }),
      closing: z.string().nullable().openapi({ example: null as unknown as string }),
    })
    .openapi({ description: "Notes typed at open and at close." }),
};

export const ShiftSummarySchema = z.object(shiftCore).openapi("ShiftSummary", {
  description: "A shift as listed. `GET` of one shift adds its counts and cash movements.",
});

export const ShiftSchema = z
  .object({
    ...shiftCore,
    counts: z.array(CashCountSchema).openapi({ description: "Opening, mid and close counts, oldest first." }),
    cashMovements: z.array(CashMovementSchema).openapi({ description: "Pay-ins, pay-outs and drops, oldest first." }),
  })
  .openapi("Shift");

export const ShiftDataSchema = z.object({ shift: ShiftSchema }).openapi("ShiftData");

export const CurrentShiftDataSchema = z
  .object({
    shift: ShiftSchema.nullable().openapi({ description: "The caller's running shift (open or on_break) in any store, or null." }),
  })
  .openapi("CurrentShiftData");

export const ShiftListDataSchema = z
  .object({
    shifts: z.array(ShiftSummarySchema).openapi({ description: "Newest opened first." }),
    pagination: PaginationSchema,
  })
  .openapi("ShiftListData");

export const CashMovementDataSchema = z
  .object({ cashMovement: CashMovementSchema, shift: ShiftSummarySchema.openapi({ description: "The shift with its cash figures after the movement." }) })
  .openapi("CashMovementData");

export const CashCountDataSchema = z
  .object({ count: CashCountSchema, shift: ShiftSummarySchema })
  .openapi("CashCountData");

// ---------- Loyalty points (customer accounts) ----------

export const LoyaltyRowSchema = z
  .object({
    id: objectId("665f1c2e8a4b3c0012ab4600"),
    type: z.enum(["earn", "redeem", "reverse_earn", "restore_redeem", "adjust"]).openapi({ example: "adjust" }),
    points: z.number().int().openapi({ description: "Signed: + adds, − takes away.", example: -50 }),
    at: isoDate("2026-12-07T10:30:00.000Z"),
    expiresAt: isoDate("2027-12-07T10:30:00.000Z").nullable().openapi({
      description: "When the points this row added expire, fixed when they were added. null for rows that take points away, and when points never expire.",
    }),
    saleId: objectId("665f1c2e8a4b3c0012ab4700").nullable().openapi({ description: "The sale (from 4c)." }),
    returnId: objectId("665f1c2e8a4b3c0012ab4800").nullable().openapi({ description: "The return (from 4d)." }),
    storeId: objectId("665f1c2e8a4b3c0012ab3400").nullable().openapi({ description: "Where it happened; null for adjustments." }),
    reason: z.string().nullable().openapi({ description: "An adjustment's reason.", example: "Goodwill: late delivery" }),
    actor: z
      .object({ id: objectId("665f1c2e8a4b3c0012ab1100"), name: z.string().nullable().openapi({ example: "Maryam Ali" }) })
      .nullable()
      .openapi({ description: "Who made an adjustment; null for sale and return rows." }),
  })
  .openapi("LoyaltyRow");

const loyaltyBalanceFields = {
  balance: z.number().int().openapi({
    description: "Points available: live points minus any debt. Can be negative after a return took back points already spent; new points pay that off first.",
    example: 709,
  }),
  expiringSoon: z
    .object({ points: z.number().int().openapi({ example: 200 }), at: isoDate("2026-12-20T00:00:00.000Z") })
    .nullable()
    .openapi({ description: "Points expiring within 30 days, and the earliest date; null when none." }),
  expired: z.number().int().openapi({ description: "Points that expired unused.", example: 0 }),
};

export const LoyaltyAccountDataSchema = z
  .object({
    ...loyaltyBalanceFields,
    rows: z.array(LoyaltyRowSchema).openapi({ description: "The points history, newest first, paginated." }),
    pagination: PaginationSchema,
  })
  .openapi("LoyaltyAccountData");

export const LoyaltyBalancesDataSchema = z
  .object({
    balances: z.record(z.number().int()).openapi({
      description: "Balance per requested customer id; 0 for customers without points.",
      example: { "665f1c2e8a4b3c0012ab4300": 709, "665f1c2e8a4b3c0012ab4301": 0 },
    }),
  })
  .openapi("LoyaltyBalancesData");

export const LoyaltyAdjustDataSchema = z
  .object({ ...loyaltyBalanceFields, entry: LoyaltyRowSchema.openapi({ description: "The adjustment row just written." }) })
  .openapi("LoyaltyAdjustData");

// ---------- Sales (Phase 4c, contract) ----------

const SaleTaxComponentSchema = z
  .object({
    name: z.string().openapi({ example: "CGST" }),
    rate: z.number().openapi({ example: 9 }),
    amount: money("0.090"),
  })
  .openapi("SaleTaxComponent");

export const SaleLineSchema = z
  .object({
    id: objectId("665f1c2e8a4b3c0012ab5110"),
    lineNo: z.number().int().openapi({ description: "1-based, in the order sent.", example: 1 }),
    variantId: objectId("665f1c2e8a4b3c0012ab2100"),
    productId: objectId("665f1c2e8a4b3c0012ab2000"),
    name: z.string().openapi({ description: "Name as sold (variant display name), kept for reprints.", example: "Arabic Coffee 250g" }),
    nameAr: z.string().nullable().openapi({ example: "قهوة عربية" }),
    sku: z.string().nullable().openapi({ example: "COF-250" }),
    hsnOrSac: z.string().nullable().openapi({ description: "Printed on Indian tax invoices.", example: "0901" }),
    unit: z.string().openapi({ example: "pcs" }),
    quantity: z.number().openapi({ example: 2 }),
    listPrice: money("1.250", "The variant's selling price at the moment of sale."),
    unitPrice: money("1.250", "The price charged per unit: the list price, or the overridden one."),
    priceOverridden: z.boolean().openapi({ example: false }),
    grossAmount: money("2.500", "unitPrice × quantity, rounded."),
    lineDiscount: money("0.250", "This line's own discount."),
    cartDiscountShare: money("0.100", "This line's share of the cart discount."),
    loyaltyShare: money("0.050", "This line's share of the loyalty points' value."),
    taxPreference: z.enum(["standard", "zero_rated", "exempt", "out_of_scope"]).openapi({ example: "standard" }),
    taxRate: z
      .object({ id: objectId("665f1c2e8a4b3c0012ab1900"), name: z.string().openapi({ example: "VAT 10%" }), rate: z.number().openapi({ example: 10 }) })
      .nullable()
      .openapi({ description: "The rate used, copied at sale time. null when the line is not taxed (zero-rated, exempt, out of scope, or a plain receipt)." }),
    taxableAmount: money("1.918", "The line's value before VAT, after all discounts and points."),
    taxAmount: money("0.192", "VAT on the line, rounded half up. Sums to the sale's taxTotal."),
    taxComponents: z.array(SaleTaxComponentSchema).openapi({ description: "VAT split by component (CGST and SGST in India); empty when untaxed." }),
    total: money("2.110", "What the line costs the customer, VAT included."),
    stockAfter: z.number().nullable().openapi({
      description: "Stock left at this store after the sale; null for untracked items. Negative means the sale took more than the system had: the item needs a recount.",
      example: 14,
    }),
    note: z.string().nullable().openapi({ example: null as unknown as string }),
    returnedQuantity: z.number().openapi({
      description: "(4d) How much of this line has been returned or voided so far. What can still be returned: quantity − returnedQuantity.",
      example: 0,
    }),
    returnable: z.boolean().openapi({
      description:
        "(4d) The item's `inventory.returnable` setting as it is now. false: returning it needs `sale:refund_override` (or a manager's approval for it), so the Returns screen can mark it.",
      example: true,
    }),
  })
  .openapi("SaleLine");

const SaleTaxBreakdownSchema = z
  .object({
    name: z.string().openapi({ description: "Rate or component name.", example: "VAT 10%" }),
    rate: z.number().openapi({ example: 10 }),
    taxableAmount: money("1.918"),
    amount: money("0.192"),
  })
  .openapi("SaleTaxBreakdown");

const SaleTotalsSchema = z
  .object({
    subtotal: money("2.500", "Sum of the lines' gross amounts, as priced (VAT-inclusive when prices include tax)."),
    lineDiscounts: money("0.250"),
    cartDiscount: money("0.100"),
    discountTotal: money("0.350", "lineDiscounts + cartDiscount. Printed as \"Discount\"."),
    loyaltyValue: money("0.050", "The points' value taken off. Printed on its own \"Loyalty points\" line, never mixed with the discount."),
    taxableAmount: money("1.918", "Sum of the lines' values before VAT."),
    taxTotal: money("0.192", "Sum of the lines' VAT."),
    taxBreakdown: z.array(SaleTaxBreakdownSchema).openapi({ description: "VAT per rate (per component in India), for the receipt and the VAT summary." }),
    total: money("2.110", "Sum of the lines' totals: the invoice total, VAT included."),
    roundingAdjustment: money("0.000", "Cash rounding (signed). Non-zero only when cash is tendered and cash rounding is on; never part of the invoice total or VAT."),
    amountDue: money("2.110", "total + roundingAdjustment: what the payments add up to."),
  })
  .openapi("SaleTotals");

const SalePaymentSchema = z
  .object({
    method: z.enum(SALE_PAYMENT_METHODS).openapi({ example: "cash" }),
    amount: money("2.110"),
    tendered: money("5.000", "Cash handed over; null for other methods.").nullable(),
    change: money("2.890", "tendered − amount for cash; null for other methods.").nullable(),
    reference: z.string().nullable().openapi({ example: null as unknown as string }),
  })
  .openapi("SalePayment");

export const SaleLoyaltySchema = z
  .object({
    redeemed: z.number().int().openapi({ description: "Points used.", example: 1000 }),
    redeemedValue: money("100.000", "Their value taken off the bill."),
    earned: z.number().int().openapi({ description: "Points earned on what was paid.", example: 19 }),
    balance: z.number().int().openapi({ description: "The customer's balance right after this sale. Reprints show this, never today's balance.", example: 219 }),
  })
  .openapi("SaleLoyalty", { description: "Saved on the sale; never recalculated." });

const SaleCustomerSnapshotSchema = z
  .object({
    id: objectId("665f1c2e8a4b3c0012ab4300"),
    name: z.string().openapi({ example: "Gulf Trading W.L.L." }),
    phone: z.string().nullable().openapi({ example: "+973 3600 1234" }),
    taxRegistrationNumber: z.string().nullable().openapi({ example: "220000555500003" }),
    stateCode: z.string().nullable().openapi({ description: "India: the customer's GST state.", example: null as unknown as string }),
    buyerId: BuyerIdSchema,
    address: z.record(z.unknown()).nullable().openapi({ description: "As stored on the customer; printed on a full tax invoice." }),
  })
  .openapi("SaleCustomer", { description: "The customer as they were at the sale (a later edit does not change a reprint)." });

const SaleSellerSchema = z
  .object({
    legalName: z.string().openapi({ example: "Al Noor Trading W.L.L." }),
    legalNameAr: z.string().nullable().openapi({ example: "شركة النور للتجارة" }),
    taxRegistrationNumber: z.string().nullable().openapi({ description: "The store's effective TRN/GSTIN; null on a plain receipt.", example: "220000123400002" }),
    address: z.record(z.unknown()).openapi({ description: "The store's address." }),
    phone: z.string().nullable().openapi({ example: "+973 1700 0000" }),
    email: z.string().nullable().openapi({ example: null as unknown as string }),
    headerText: z.string().nullable().openapi({ example: "Welcome to Al Noor" }),
    footerText: z.string().nullable().openapi({ example: "Exchange within 7 days with receipt" }),
  })
  .openapi("SaleSeller", { description: "The store's receipt identity at the moment of sale." });

const NegativeStockSchema = z
  .object({
    variantId: objectId("665f1c2e8a4b3c0012ab2100"),
    name: z.string().openapi({ example: "Arabic Coffee 250g" }),
    stockAfter: z.number().openapi({ example: -1 }),
  })
  .openapi("SaleNegativeStock");

const saleCore = {
  _id: objectId("665f1c2e8a4b3c0012ab5100"),
  id: objectId("665f1c2e8a4b3c0012ab5100"),
  number: z.string().openapi({ description: "Per store and fiscal year: {invoicePrefix}-{YY}-000123.", example: "SEEF-26-000123" }),
  invoiceType: z.enum(["full", "simplified", "plain"]).openapi({
    description: "full: the customer has a TRN/GSTIN (prints the buyer); simplified: no buyer TRN; plain: the store has no TRN (no tax lines).",
    example: "simplified",
  }),
  status: z.enum(["completed", "partially_returned", "returned", "voided"]).openapi({
    description: "completed until a return or void (4d): partially_returned while some quantity is left, returned once every line is fully returned, voided after a void.",
    example: "completed",
  }),
  refunded: money("0.000", "(4d) Money given back on this sale so far, over all its returns and its void (refund `amount`s, cash rounding included)."),
  returns: z
    .array(
      z.object({
        id: objectId("665f1c2e8a4b3c0012ab5300"),
        number: z.string().openapi({ example: "SEEF-26-R000045" }),
        kind: z.enum(["return", "void"]).openapi({ example: "return" }),
        amount: money("2.750", "What that document refunded."),
        createdAt: isoDate("2026-12-09T11:00:00.000Z"),
      })
    )
    .openapi({ description: "(4d) The credit notes against this sale, oldest first. Empty until one is made." }),
  voided: z
    .object({
      at: isoDate("2026-12-07T10:41:00.000Z"),
      by: PersonRefSchema.openapi({ description: "The cashier who voided it.", example: { id: "665f1c2e8a4b3c0012ab1100", name: "Ahmed Ali" } }),
      approvedBy: PersonRefSchema.nullable().openapi({ description: "The manager who approved the void; null when the cashier held sale:void." }),
      reason: z.enum(["defective", "damaged", "wrong_item", "changed_mind", "cashier_error", "customer_cancelled", "other"]).openapi({ example: "cashier_error" }),
      note: z.string().nullable().openapi({ example: "Rang up twice." }),
      returnId: objectId("665f1c2e8a4b3c0012ab5300").openapi({ description: "The void's credit note." }),
    })
    .nullable()
    .openapi({ description: "(4d-2) Who voided the sale, when and why; null unless `status` is voided." }),
  approvedBy: PersonRefSchema.nullable().openapi({
    description: "(4d) The manager whose approval let the cashier give a discount or change a price at checkout; null when none was needed.",
  }),
  storeId: objectId("665f1c2e8a4b3c0012ab3400"),
  store: PersonRefSchema.openapi({ description: "The store: id and its current name.", example: { id: "665f1c2e8a4b3c0012ab3400", name: "Seef Mall" } }),
  register: PersonRefSchema.openapi({ description: "The register (from the shift).", example: { id: "665f1c2e8a4b3c0012ab4200", name: "Counter 2" } }),
  shiftId: objectId("665f1c2e8a4b3c0012ab4500"),
  cashier: PersonRefSchema.openapi({ description: "Who rang it up (the shift's cashier)." }),
  customer: SaleCustomerSnapshotSchema.nullable(),
  date: z.string().openapi({ description: "The store's local date of the sale (YYYY-MM-DD).", example: "2026-12-07" }),
  fiscalYear: z.number().int().openapi({ description: "Start year of the fiscal year the number belongs to.", example: 2026 }),
  currency: z.object({ code: z.string().openapi({ example: "BHD" }), decimals: z.number().int().openapi({ example: 3 }) }),
  pricesIncludeTax: z.boolean().openapi({ description: "How the prices on the lines were entered, at the moment of sale.", example: true }),
  totals: SaleTotalsSchema,
  payments: z.array(SalePaymentSchema),
  changeDue: money("2.890", "Cash change to hand back (the cash payment's change)."),
  loyalty: SaleLoyaltySchema.nullable().openapi({ description: "null when no customer is attached or the programme is off." }),
  soldAt: isoDate("2026-12-07T10:30:00.000Z").nullable().openapi({ description: "The till's clock, as sent." }),
  createdAt: isoDate("2026-12-07T10:30:01.000Z"),
};

export const SaleSummarySchema = z
  .object({
    ...saleCore,
    lineCount: z.number().int().openapi({ example: 3 }),
  })
  .openapi("SaleSummary", { description: "A sale as listed. GET of one sale returns the full receipt." });

export const SaleSchema = z
  .object({
    ...saleCore,
    voidable: z.boolean().openapi({
      description:
        "Whether the caller can void this sale now: it is `completed` with no returns, the caller is its cashier, and its shift is still open (a break counts as open). The caller may still need a manager's approval for `sale:void`. Always true on the checkout response. (4d-3)",
      example: true,
    }),
    seller: SaleSellerSchema,
    lines: z.array(SaleLineSchema),
    negativeStock: z.array(NegativeStockSchema).openapi({
      description: "Tracked items this sale took below zero at the store: the till may warn, the manager recounts. Empty normally.",
    }),
    zatcaQr: z.string().nullable().openapi({
      description: "Saudi stores with a VAT number: the ZATCA Phase 1 QR payload (base64 TLV: seller name, VAT number, time, total, VAT). Print it as the receipt's only QR code. null elsewhere.",
      example: null as unknown as string,
    }),
    notes: z.string().nullable().openapi({ example: null as unknown as string }),
  })
  .openapi("Sale", { description: "A completed sale: everything a receipt or tax invoice prints. Final: never edited (returns and voids are their own documents, 4d)." });

export const SaleDataSchema = z.object({ sale: SaleSchema }).openapi("SaleData");

export const SaleListSummarySchema = z
  .object({
    count: z.number().int().openapi({ description: "Sales the filter matches (same as `pagination.total`).", example: 42 }),
    revenue: money("1284.500", "Sum of `amountDue` (cash rounding included), so it equals the sum of `byMethod`."),
    average: money("30.583", "revenue / count, rounded half-up to the currency's decimals. \"0.000\" with no sales."),
    refunds: money("0.000", "Money given back on the filter's sales: the sum of their `refunded` (4d). Revenue stays gross; net = revenue − refunds."),
    byMethod: z
      .object({
        cash: money("512.250"),
        card: money("700.000"),
        wallet: money("72.250"),
        bank_transfer: money("0.000"),
      })
      .openapi({ description: "Money taken by payment method; every method is present (0 when unused)." }),
  })
  .openapi("SaleListSummary", {
    description:
      "Figures for every sale the filter matches, not just this page. In the organization's currency. With `paymentMethod`, sales paid partly by another method still show that part under its own method.",
  });

export const SaleListDataSchema = z
  .object({
    sales: z.array(SaleSummarySchema).openapi({ description: "Newest first." }),
    summary: SaleListSummarySchema,
    pagination: PaginationSchema,
  })
  .openapi("SaleListData");

// ---------- Returns, voids and approvals (Phase 4d, contract) ----------

export const ApprovalDataSchema = z
  .object({
    approvalToken: z.string().openapi({ description: "Send as `approvalToken` on the return or void. Single use.", example: "apv_8f3c1a…" }),
    action: z.enum(["sale:refund", "sale:void", "sale:refund_override", "sale:discount", "sale:price_override"]).openapi({ example: "sale:refund" }),
    approvedBy: PersonRefSchema.openapi({ description: "The manager who approved.", example: { id: "665f1c2e8a4b3c0012ab1200", name: "Maryam Ali" } }),
    storeId: objectId("665f1c2e8a4b3c0012ab3400"),
    expiresAt: isoDate("2026-12-09T11:02:00.000Z"),
  })
  .openapi("ApprovalData");

const SaleReturnLineSchema = z
  .object({
    id: objectId("665f1c2e8a4b3c0012ab5310"),
    saleLineId: objectId("665f1c2e8a4b3c0012ab5110"),
    lineNo: z.number().int().openapi({ description: "The sale line's number.", example: 1 }),
    variantId: objectId("665f1c2e8a4b3c0012ab2100"),
    productId: objectId("665f1c2e8a4b3c0012ab2000"),
    name: z.string().openapi({ example: "Arabic Coffee 250g" }),
    nameAr: z.string().nullable().openapi({ example: "قهوة عربية" }),
    sku: z.string().nullable().openapi({ example: "COF-250" }),
    hsnOrSac: z.string().nullable().openapi({ example: "0901" }),
    unit: z.string().openapi({ example: "pcs" }),
    quantity: z.number().openapi({ description: "Returned on this document.", example: 1 }),
    unitPrice: money("1.250", "As charged on the sale."),
    taxRate: z
      .object({ id: objectId("665f1c2e8a4b3c0012ab1900"), name: z.string().openapi({ example: "VAT 10%" }), rate: z.number().openapi({ example: 10 }) })
      .nullable(),
    taxableAmount: money("0.959"),
    taxAmount: money("0.096"),
    taxComponents: z.array(SaleTaxComponentSchema),
    total: money("1.055", "The share of the sale line's total for this quantity (after its discounts and points), VAT included."),
    restocked: z.boolean().openapi({ description: "Stock went back up at the store. Always false for items that do not track stock.", example: true }),
  })
  .openapi("SaleReturnLine");

const SaleRefundSchema = z
  .object({
    method: z.enum(SALE_PAYMENT_METHODS).openapi({ example: "card" }),
    amount: money("1.055"),
    reference: z.string().nullable().openapi({ example: "RFND 0091" }),
  })
  .openapi("SaleRefund");

const SaleReturnTotalsSchema = z
  .object({
    taxableAmount: money("0.959"),
    taxTotal: money("0.096"),
    taxBreakdown: z.array(SaleTaxBreakdownSchema).openapi({ description: "VAT given back per rate (per component in India); empty on a plain credit note." }),
    total: money("1.055", "Sum of the lines' totals: the credit note total, VAT included."),
    roundingAdjustment: money("0.000", "Cash rounding on the cash part of the refund (signed); never part of the total or VAT."),
    amountRefunded: money("1.055", "total + roundingAdjustment: what the refunds add up to."),
  })
  .openapi("SaleReturnTotals");

const SaleReturnLoyaltySchema = z
  .object({
    reversed: z.number().int().openapi({ description: "Earned points taken back.", example: 10 }),
    restored: z.number().int().openapi({ description: "Used points given back.", example: 500 }),
    balance: z.number().int().openapi({ description: "The customer's balance right after this document (may be negative). Reprints show this.", example: 709 }),
  })
  .openapi("SaleReturnLoyalty", { description: "Saved on the credit note; never recalculated." });

const saleReturnCore = {
  _id: objectId("665f1c2e8a4b3c0012ab5300"),
  id: objectId("665f1c2e8a4b3c0012ab5300"),
  number: z.string().openapi({ description: "Credit note number, per store and fiscal year: {invoicePrefix}-{YY}-R000045. Returns and voids share the series.", example: "SEEF-26-R000045" }),
  kind: z.enum(["return", "void"]).openapi({ example: "return" }),
  sale: z
    .object({
      id: objectId("665f1c2e8a4b3c0012ab5100"),
      number: z.string().openapi({ example: "SEEF-26-000123" }),
      date: z.string().openapi({ example: "2026-12-07" }),
      invoiceType: z.enum(["full", "simplified", "plain"]).openapi({ description: "The credit note follows the sale's type.", example: "simplified" }),
    })
    .openapi({ description: "The original sale, printed on the credit note." }),
  storeId: objectId("665f1c2e8a4b3c0012ab3400"),
  store: PersonRefSchema.openapi({ example: { id: "665f1c2e8a4b3c0012ab3400", name: "Seef Mall" } }),
  register: PersonRefSchema.openapi({ description: "The processing shift's register.", example: { id: "665f1c2e8a4b3c0012ab4200", name: "Counter 1" } }),
  shiftId: objectId("665f1c2e8a4b3c0012ab4501").openapi({ description: "The shift it was processed on (cash came out of its drawer)." }),
  cashier: PersonRefSchema.openapi({ description: "Who processed it." }),
  approvedBy: PersonRefSchema.nullable().openapi({ description: "The manager whose approval token was used; null when the cashier held the permission." }),
  customer: SaleCustomerSnapshotSchema.nullable().openapi({ description: "As on the sale." }),
  reason: z.enum(["defective", "damaged", "wrong_item", "changed_mind", "cashier_error", "customer_cancelled", "other"]).openapi({ example: "defective" }),
  note: z.string().nullable().openapi({ example: null as unknown as string }),
  date: z.string().openapi({ description: "The store's local date it was processed.", example: "2026-12-09" }),
  fiscalYear: z.number().int().openapi({ example: 2026 }),
  currency: z.object({ code: z.string().openapi({ example: "BHD" }), decimals: z.number().int().openapi({ example: 3 }) }),
  totals: SaleReturnTotalsSchema,
  refunds: z.array(SaleRefundSchema).openapi({ description: "How the money went back." }),
  loyalty: SaleReturnLoyaltySchema.nullable().openapi({ description: "null when the sale had no loyalty rows (no customer, or the programme was off)." }),
  createdAt: isoDate("2026-12-09T11:00:00.000Z"),
};

export const SaleReturnSummarySchema = z
  .object({
    ...saleReturnCore,
    lineCount: z.number().int().openapi({ example: 1 }),
    itemCount: z.number().openapi({ description: "Total quantity on the document (sum of the lines' quantities).", example: 2 }),
  })
  .openapi("SaleReturnSummary", { description: "A return or void as listed." });

export const SaleReturnSchema = z
  .object({
    ...saleReturnCore,
    seller: SaleSellerSchema,
    lines: z.array(SaleReturnLineSchema),
    zatcaQr: z.string().nullable().openapi({
      description: "Saudi stores with a VAT number: the ZATCA Phase 1 QR payload for the credit note (total and VAT as refunded). null elsewhere.",
      example: null as unknown as string,
    }),
  })
  .openapi("SaleReturn", { description: "A credit note: a return of some items, or the void of a whole sale. Final: never edited." });

export const SaleReturnDataSchema = z
  .object({
    saleReturn: SaleReturnSchema,
    sale: SaleSummarySchema.openapi({ description: "The sale after this document: status, refunded, returns. Its lines' returnedQuantity is on GET of the sale." }),
  })
  .openapi("SaleReturnData");

export const SaleReturnReadDataSchema = z.object({ saleReturn: SaleReturnSchema }).openapi("SaleReturnReadData");

export const SaleReturnListSummarySchema = z
  .object({
    count: z.number().int().openapi({ example: 3 }),
    refunded: money("12.300", "Sum of `amountRefunded` over every document the filter matches."),
    byMethod: z
      .object({ cash: money("4.300"), card: money("8.000"), wallet: money("0.000"), bank_transfer: money("0.000") })
      .openapi({ description: "Money given back by method; every method present." }),
    byKind: z
      .object({
        return: z.object({ count: z.number().int().openapi({ example: 2 }), refunded: money("8.000") }),
        void: z.object({ count: z.number().int().openapi({ example: 1 }), refunded: money("4.300") }),
      })
      .openapi({ description: "The same figures split into returns and voids; both kinds always present. (4d-3)" }),
  })
  .openapi("SaleReturnListSummary");

export const SaleReturnListDataSchema = z
  .object({
    saleReturns: z.array(SaleReturnSummarySchema).openapi({ description: "Newest first." }),
    summary: SaleReturnListSummarySchema,
    pagination: PaginationSchema,
  })
  .openapi("SaleReturnListData");

export const StoreCashierListDataSchema = z
  .object({
    cashiers: z
      .array(
        z.object({
          id: z.string().openapi({ example: "665f1c2e8a4b3c0012ab1100" }),
          name: z.string().openapi({ description: "As on their latest shift at this store.", example: "Fatima Al-Sayed" }),
        })
      )
      .openapi({ description: "A–Z by name." }),
  })
  .openapi("StoreCashierListData");

// ---------- Shift close reports ----------

const ShiftReportMethodsSchema = z
  .object({ cash: money("21.400"), card: money("15.850"), wallet: money("11.000"), bank_transfer: money("0.000") })
  .openapi("ShiftReportMethods", { description: "Every method present (`wallet` is labelled UPI in India)." });

const ShiftReportSalesSchema = z
  .object({
    count: z.number().int().openapi({ description: "Sales (bills) rung on this shift, voided ones included.", example: 112 }),
    total: money("48.250", "Sum of the sales' `total` (VAT included): the shift's `totalSales`."),
    averageBill: money("0.431", "total ÷ count, rounded to the currency. \"0.000\" with no sales."),
    discounts: money("1.200", "Line and cart discounts given on these sales."),
    tax: money("4.386", "VAT on these sales."),
    byMethod: ShiftReportMethodsSchema.openapi({ description: "Taken per method by these sales, before refunds (cash after rounding, net of change)." }),
  })
  .openapi("ShiftReportSales");

const ShiftReportRefundKindSchema = z.object({
  count: z.number().int().openapi({ example: 2 }),
  total: money("1.180"),
});

const ShiftReportRefundsSchema = z
  .object({
    count: z.number().int().openapi({ description: "Returns and voids processed on this shift (of any shift's sales).", example: 3 }),
    total: money("1.700", "Sum of their `total` (before cash rounding): the shift's `totalRefunds`. `byMethod` is the money actually given back."),
    returns: ShiftReportRefundKindSchema,
    voids: ShiftReportRefundKindSchema,
    byMethod: ShiftReportMethodsSchema.openapi({ description: "Money given back per method." }),
  })
  .openapi("ShiftReportRefunds");

const ShiftReportCashSchema = z
  .object({
    opening: money("50.000"),
    salesCash: money("21.400"),
    refundsCash: money("0.500"),
    payIns: money("0.000"),
    payOuts: money("12.000"),
    drops: money("0.000"),
    expected: money("58.900", "opening + salesCash − refundsCash + payIns − payOuts − drops, at close."),
    counted: money("58.550"),
    variance: money("-0.350", "counted − expected, signed."),
    varianceStatus: z.enum(["balanced", "over", "short"]).openapi({ example: "short" }),
    tolerance: money("0.500", "The store's tolerance at close."),
  })
  .openapi("ShiftReportCash", { description: "The drawer at close, exactly as the shift recorded it. Never hidden: the shift is closed." });

const ShiftReportTopItemSchema = z
  .object({
    variantId: objectId("665f1c2e8a4b3c0012ab2100"),
    productId: objectId("665f1c2e8a4b3c0012ab2000"),
    name: z.string().openapi({ description: "As on the sale line.", example: "India Gate Basmati 5kg" }),
    sku: z.string().nullable().openapi({ example: "IGB-5KG" }),
    quantity: z.number().openapi({ description: "Sold on this shift's sales (before returns). Decimal for weighed units.", example: 31 }),
    total: money("12.400", "Sum of those lines' `total`."),
  })
  .openapi("ShiftReportTopItem");

const ShiftReportComparisonSchema = z
  .object({
    shiftId: objectId("665f1c2e8a4b3c0012ab4400"),
    date: z.string().openapi({ example: "2026-11-19" }),
    netSales: money("43.080", "That shift's net sales."),
    change: money("4.320", "This shift's net sales − that shift's, signed."),
    changePercent: z.number().nullable().openapi({ description: "change ÷ that shift's net sales × 100, one decimal. null when that shift's net sales were zero or less.", example: 10 }),
  })
  .openapi("ShiftReportComparison", {
    description:
      "The same register, the same weekday a week earlier (date − 7), the closed shift that opened nearest the same time of day within 2 hours. null when there is none.",
  });

const ShiftReportStockItemSchema = z
  .object({
    variantId: objectId("665f1c2e8a4b3c0012ab2100"),
    name: z.string().openapi({ description: "Product name, with the variant's name when it has one.", example: "Surf Excel 1kg" }),
    sku: z.string().nullable().openapi({ example: "SURF-1KG" }),
    quantity: z.number().openapi({ description: "In stock at this store at close. Negative after an oversold item.", example: 0 }),
    reorderPoint: z.number().nullable().openapi({ example: 6 }),
  })
  .openapi("ShiftReportStockItem");

const ShiftReportLatePoSchema = z
  .object({
    id: objectId("665f1c2e8a4b3c0012ab6100"),
    number: z.string().openapi({ example: "PO-0042" }),
    vendor: PersonRefSchema.openapi({ example: { id: "665f1c2e8a4b3c0012ab6000", name: "Sharma Traders" } }),
    expectedDate: z.string().openapi({ example: "2026-11-24" }),
    daysLate: z.number().int().openapi({ description: "Days from `expectedDate` to the report's date.", example: 2 }),
  })
  .openapi("ShiftReportLatePurchaseOrder");

const alertList = <T extends z.ZodTypeAny>(item: T, description: string) =>
  z.object({
    count: z.number().int().openapi({ description: "The full number, even when `items` is cut at 10.", example: 3 }),
    items: z.array(item).openapi({ description }),
  });

const ShiftReportStoreAlertsSchema = z
  .object({
    outOfStock: alertList(ShiftReportStockItemSchema, "Tracked, active items at zero or below at this store; lowest first, at most 10. An item the store has never stocked is not listed."),
    belowReorderPoint: alertList(
      ShiftReportStockItemSchema,
      "Tracked, active items above zero but at or below their `reorderPoint`; furthest below first, at most 10."
    ),
    latePurchaseOrders: alertList(
      ShiftReportLatePoSchema,
      "This store's issued or partially received purchase orders whose `expectedDate` is before the report's date; most overdue first, at most 10."
    ),
  })
  .openapi("ShiftReportStoreAlerts", { description: "The store at the moment of the close." });

const ShiftReportTextSchema = z
  .object({
    title: z.string().openapi({ example: "SynkSale · Bengaluru Central Store · Thu 26 Nov" }),
    shift: z.array(z.string()).openapi({
      example: [
        "Shift 2 closed by Ravi · 2:00 PM – 10:05 PM",
        "Sales ₹48,250 from 112 bills, up 12% on last Thursday's shift.",
        "Cash ₹21,400 · Card ₹15,850 · UPI ₹11,000.",
        "Cash counted ₹350 short of expected.",
        "2 refunds, ₹1,180.",
        "Top seller: India Gate Basmati 5kg (31 sold).",
      ],
    }),
    store: z.array(z.string()).openapi({
      description: "Empty without store alerts (and for a caller who does not see them).",
      example: ["3 items ran out: Classmate Notebook, Surf Excel 1kg, Amul Butter 500g.", "PO-0042 from Sharma Traders is 2 days late."],
    }),
  })
  .openapi("ShiftReportText", {
    description:
      "The fixed template, in English, filled from the figures: for sharing as text (and later email and WhatsApp). Times in the store's timezone, money in the organization's currency. A line is left out when there is nothing to say.",
  });

const shiftReportCore = {
  id: objectId("665f1c2e8a4b3c0012ab7100"),
  shiftId: objectId("665f1c2e8a4b3c0012ab4500"),
  store: PersonRefSchema.openapi({ example: { id: "665f1c2e8a4b3c0012ab3400", name: "Bengaluru Central Store" } }),
  register: PersonRefSchema.openapi({ example: { id: "665f1c2e8a4b3c0012ab4200", name: "Counter 2" } }),
  cashier: PersonRefSchema.openapi({ description: "The shift's cashier, with the name as at open.", example: { id: "665f1c2e8a4b3c0012ab1100", name: "Ravi Kumar" } }),
  closedBy: PersonRefSchema.openapi({ description: "Differs from `cashier` on a force close." }),
  forceClosed: z.boolean().openapi({ example: false }),
  date: z.string().openapi({ description: "The store's local date the shift opened (YYYY-MM-DD).", example: "2026-11-26" }),
  sequence: z.number().int().openapi({ description: "The shift's place among the store's shifts that opened that day, by opening time (\"Shift 2\").", example: 2 }),
  openedAt: isoDate("2026-11-26T08:30:00.000Z"),
  closedAt: isoDate("2026-11-26T16:35:00.000Z"),
  timezone: z.string().openapi({ description: "The store's timezone, for showing the times.", example: "Asia/Kolkata" }),
  currency: z.object({ code: z.string().openapi({ example: "INR" }), decimals: z.number().int().openapi({ example: 2 }) }),
  netSales: money("46.550", "sales.total − refunds.total: the shift's `netSales`."),
  varianceStatus: z.enum(["balanced", "over", "short"]).openapi({ example: "short" }),
  variance: money("-0.350"),
  read: z.boolean().openapi({ description: "Whether the caller has marked it read. Always true for the shift's own cashier reading their report without `shift:read`.", example: false }),
  createdAt: isoDate("2026-11-26T16:35:00.000Z"),
};

export const ShiftReportSummarySchema = z
  .object({
    ...shiftReportCore,
    salesCount: z.number().int().openapi({ example: 112 }),
    totalSales: money("48.250"),
    totalRefunds: money("1.700"),
    alertCount: z.number().int().openapi({ description: "outOfStock + belowReorderPoint + latePurchaseOrders counts, for a badge.", example: 4 }),
  })
  .openapi("ShiftReportSummary", { description: "A report as listed. GET of one report has every figure." });

export const ShiftReportSchema = z
  .object({
    ...shiftReportCore,
    sales: ShiftReportSalesSchema,
    refunds: ShiftReportRefundsSchema,
    netByMethod: ShiftReportMethodsSchema.openapi({ description: "Per method after refunds: the shift's `salesByMethod`." }),
    cash: ShiftReportCashSchema,
    topItems: z.array(ShiftReportTopItemSchema).openapi({ description: "Up to 5, most sold first (by quantity, then total). Empty with no sales." }),
    comparison: ShiftReportComparisonSchema.nullable(),
    storeAlerts: ShiftReportStoreAlertsSchema.nullable().openapi({
      description: "null for a caller without `shift:read` at the store (the shift's own cashier reading their report).",
    }),
    text: ShiftReportTextSchema,
  })
  .openapi("ShiftReport", { description: "One shift's close report. Built when the shift closes and never changed after." });

export const ShiftReportDataSchema = z.object({ shiftReport: ShiftReportSchema }).openapi("ShiftReportData");

export const ShiftReportListDataSchema = z
  .object({
    shiftReports: z.array(ShiftReportSummarySchema).openapi({ description: "Newest closed first." }),
    unreadCount: z.number().int().openapi({
      description: "Reports the caller has not read, in the same stores as the list (the other filters do not apply): for the badge.",
      example: 3,
    }),
    pagination: PaginationSchema,
  })
  .openapi("ShiftReportListData");

export const ShiftReportReadAllDataSchema = z
  .object({ marked: z.number().int().openapi({ description: "How many reports were newly marked read.", example: 3 }) })
  .openapi("ShiftReportReadAllData");

// ---------- Reports (Phase 4e) ----------

const reportStore = PersonRefSchema.openapi({ example: { id: "665f1c2e8a4b3c0012ab3400", name: "Manama Store" } });
const reportCurrency = z.object({ code: z.string().openapi({ example: "BHD" }), decimals: z.number().int().openapi({ example: 3 }) });

const ReportCountTotalSchema = z
  .object({ count: z.number().int().openapi({ example: 2 }), total: money("8.800", "VAT included, before cash rounding.") })
  .openapi("ReportCountTotal");

const profitFigures = {
  cost: money("70.000", "What the goods cost, VAT-exclusive, less the cost of goods returned: the store's average cost when sold, or the item's cost price when the stock has none or is not tracked. Returned goods that were not put back (`restock: false`) stay a cost. null without `inventory:read` at every store covered, or when no item here has a known cost.").nullable(),
  grossProfit: money("36.000", "Net sales before VAT of the items with a known cost, less `cost`. null when `cost` is.").nullable(),
  uncostedSales: money("2.000", "Net sales before VAT of sale lines whose cost is not known; left out of `grossProfit`. Above zero, show the profit as incomplete. null without the permission.").nullable(),
};

const ReportReturnTotalSchema = z
  .object({
    count: z.number().int().openapi({ example: 2 }),
    total: money("8.800", "VAT included, before cash rounding."),
    units: z.number().openapi({ description: "Sum of the quantities that came back.", example: 3 }),
  })
  .openapi("ReportReturnTotal");

const ReportFiguresSchema = z
  .object({
    sales: z.object({
      count: z.number().int().openapi({ description: "Sales made, later voided ones included.", example: 42 }),
      gross: money("142.000", "Sum of the sales' `subtotal`: lines as priced, before anything is taken off."),
      discounts: money("7.500", "Line and cart discounts."),
      loyaltyValue: money("2.500", "Loyalty points used, kept apart from discounts."),
      tax: money("12.000", "VAT on these sales."),
      total: money("132.000", "Sum of the sales' `total`, VAT included. With VAT-inclusive prices it is gross − discounts − loyaltyValue; otherwise VAT is added on top."),
      average: money("3.143", "total ÷ count, rounded half up. \"0.000\" with no sales."),
      units: z.number().openapi({ description: "Sum of the lines' quantities. Decimal with weighed items.", example: 97 }),
    }),
    returns: ReportReturnTotalSchema.openapi({ description: "Returns processed in the period, whenever the sale was made. Net units = sales.units − returns.units − voids.units." }),
    voids: ReportReturnTotalSchema.openapi({ example: { count: 1, total: "4.400", units: 2 }, description: "Voids processed in the period. The voided sale stays in `sales`, so the two cancel out in `netSales`." }),
    netSales: money("118.800", "sales.total − returns.total − voids.total, VAT included. The headline figure, defined as on the shift and its report."),
    netTax: money("10.800", "sales.tax − the VAT on the returns and voids."),
    netExcludingTax: money("108.000", "netSales − netTax. Equals grossProfit + cost + uncostedSales."),
    ...profitFigures,
    cashRounding: money("0.000", "Cash rounding on sales less that on refunds, signed. netSales + cashRounding equals the sum of `byPaymentMethod[].net`."),
  })
  .openapi("ReportFigures");

const ReportPaymentMethodSchema = z
  .object({
    method: z.enum(SALE_PAYMENT_METHODS).openapi({ example: "cash" }),
    count: z.number().int().openapi({ description: "Sales paid wholly or partly by this method.", example: 20 }),
    amount: money("52.000", "Taken by this method (cash net of change)."),
    refunded: money("4.000", "Given back by this method."),
    net: money("48.000", "amount − refunded."),
  })
  .openapi("ReportPaymentMethod");

const ReportTaxAmountsSchema = z
  .object({ taxableAmount: money("120.000", "Value before VAT."), taxAmount: money("12.000") })
  .openapi("ReportTaxAmounts");

const ReportTaxRateSchema = z
  .object({
    taxPreference: z.enum(["standard", "zero_rated", "exempt", "out_of_scope"]).openapi({ example: "standard" }),
    name: z.string().nullable().openapi({ description: "The rate's name as on the sale; null when the item carries no rate.", example: "VAT 10%" }),
    rate: z.number().openapi({ description: "The whole rate (18 for CGST 9% + SGST 9%).", example: 10 }),
    sales: ReportTaxAmountsSchema,
    creditNotes: ReportTaxAmountsSchema.openapi({ description: "Returns and voids processed in the period, as positive amounts." }),
    net: ReportTaxAmountsSchema.openapi({ description: "sales − creditNotes." }),
    components: z
      .array(z.object({ name: z.string().openapi({ example: "VAT" }), rate: z.number().openapi({ example: 10 }), taxAmount: money("10.800", "Net of credit notes.") }))
      .openapi({ description: "The net VAT by component: CGST and SGST in India, one row elsewhere; empty without a rate." }),
  })
  .openapi("ReportTaxRate", { description: "One row per tax treatment and rate. Plain receipts (a store with no tax number) are not in these rows." });

const ReportCashSchema = z
  .object({
    shiftCount: z.number().int().openapi({ description: "Closed shifts included below.", example: 2 }),
    openShiftCount: z.number().int().openapi({ description: "Shifts opened that day and still running. None of their cash is included until they close.", example: 0 }),
    opening: money("100.000", "Sum of the opening floats."),
    salesCash: money("52.000"),
    refundsCash: money("4.000"),
    payIns: money("0.000"),
    payOuts: money("5.000"),
    drops: money("40.000"),
    expected: money("103.000", "opening + salesCash − refundsCash + payIns − payOuts − drops."),
    counted: money("102.500"),
    variance: money("-0.500", "counted − expected, signed."),
  })
  .openapi("ReportCash", {
    description:
      "The closed shifts that **opened** on this day, each counted whole. A shift that runs past midnight therefore puts all its cash on its opening day, while its sales after midnight are on the next day: on such days `salesCash` differs from the cash row of `byPaymentMethod`.",
  });

const ReportHourSchema = z
  .object({
    hour: z.number().int().openapi({ description: "0-23, the store's local time.", example: 18 }),
    count: z.number().int().openapi({ description: "Sales rung in this hour.", example: 9 }),
    total: money("31.200", "Their total, before returns."),
  })
  .openapi("ReportHour");

const ReportCategorySchema = z
  .object({
    id: objectId("665f1c2e8a4b3c0012ab1a00"),
    name: z.string().openapi({ example: "Rice" }),
    parentId: objectId("665f1c2e8a4b3c0012ab1900")
      .nullable()
      .openapi({ description: "The parent category, null at the top level, so sub-categories can be rolled up.", example: null as unknown as string }),
  })
  .nullable()
  .openapi("ReportCategory", {
    description:
      "The product's category **now** (sale lines do not record one), so moving a product moves its past sales too. null: no category, or it was deleted.",
  });

const ReportItemSchema = z
  .object({
    variantId: objectId("665f1c2e8a4b3c0012ab2100"),
    productId: objectId("665f1c2e8a4b3c0012ab2000"),
    name: z.string().openapi({ description: "As on the latest sale line in the period.", example: "India Gate Basmati 5kg" }),
    sku: z.string().nullable().openapi({ example: "IGB-5KG" }),
    category: ReportCategorySchema,
    quantity: z.number().openapi({ description: "Sold, before returns.", example: 31 }),
    returnedQuantity: z.number().openapi({ description: "Returned or voided in the period.", example: 1 }),
    total: money("124.000", "Sold: the lines' totals after discounts, VAT included."),
    net: money("120.000", "total − what was credited back for the item."),
    ...profitFigures,
  })
  .openapi("ReportItem");

export const DailyReportSchema = z
  .object({
    store: reportStore,
    date: z.string().openapi({ example: "2026-12-16" }),
    timezone: z.string().openapi({ example: "Asia/Bahrain" }),
    currency: reportCurrency,
    final: z.boolean().openapi({
      description: "true once the day is over and every shift that opened on it is closed: the figures will not change again. false: show it as provisional.",
      example: true,
    }),
    generatedAt: isoDate("2026-12-17T06:00:00.000Z"),
    figures: ReportFiguresSchema,
    byPaymentMethod: z.array(ReportPaymentMethodSchema).openapi({ description: "Every method, 0 when unused." }),
    byTaxRate: z.array(ReportTaxRateSchema).openapi({ description: "Highest rate first. Empty when the store issues plain receipts." }),
    cash: ReportCashSchema.nullable().openapi({ description: "null for a caller without `shift:read` at the store." }),
    byHour: z.array(ReportHourSchema).openapi({ description: "Always 24 rows." }),
    topItems: z.array(ReportItemSchema).openapi({ description: "Up to 10, most sold first (by quantity, then total)." }),
  })
  .openapi("DailyReport", { description: "One store's day (Z report)." });

export const DailyReportDataSchema = z.object({ report: DailyReportSchema }).openapi("DailyReportData");

const breakdownFigures = {
  count: z.number().int().openapi({ description: "Sales.", example: 42 }),
  total: money("132.000", "The sales' total, VAT included."),
  refunds: money("13.200", "Returns and voids processed."),
  netSales: money("118.800", "total − refunds."),
};

const ReportCashierRowSchema = z
  .object({
    cashier: PersonRefSchema.openapi({ description: "With the name from their latest document in the range." }),
    ...breakdownFigures,
    discounts: money("7.500", "Line and cart discounts on their sales (loyalty points not included)."),
    returns: ReportCountTotalSchema.openapi({ description: "Returns they processed." }),
    voids: ReportCountTotalSchema.openapi({ example: { count: 0, total: "0.000" }, description: "Voids they processed. `refunds` = returns.total + voids.total." }),
  })
  .openapi("ReportCashierRow");

const ReportCategoryRowSchema = z
  .object({
    category: ReportCategorySchema,
    count: z.number().int().openapi({ description: "Sales with at least one item from this category (a sale can count in several rows).", example: 17 }),
    total: money("54.000", "The category's sale lines, after discounts and loyalty, VAT included. The rows add up to `figures.sales.total`."),
    refunds: money("4.400", "What returns and voids credited back for its items."),
    netSales: money("49.600", "total − refunds. The rows add up to `figures.netSales`."),
    ...profitFigures,
  })
  .openapi("ReportCategoryRow");

const ReportReturnReasonSchema = z
  .object({
    reason: z.string().openapi({
      description: "defective, damaged, wrong_item, changed_mind, cashier_error, customer_cancelled or other. Open-ended.",
      example: "defective",
    }),
    count: z.number().int().openapi({ example: 3 }),
    total: money("9.900", "Refunded, VAT included, before cash rounding."),
  })
  .openapi("ReportReturnReason");

export const SalesReportSchema = z
  .object({
    from: z.string().openapi({ example: "2026-12-01" }),
    to: z.string().openapi({ example: "2026-12-16" }),
    currency: reportCurrency,
    generatedAt: isoDate("2026-12-17T06:00:00.000Z"),
    figures: ReportFiguresSchema,
    byPaymentMethod: z.array(ReportPaymentMethodSchema).openapi({ description: "Every method, 0 when unused." }),
    byDay: z
      .array(z.object({ date: z.string().openapi({ example: "2026-12-16" }), ...breakdownFigures }).openapi("ReportDay"))
      .openapi({ description: "Every day of the range, oldest first, 0 when nothing happened." }),
    byHour: z.array(ReportHourSchema).openapi({ description: "Always 24 rows, over the whole range, each store in its own local time." }),
    byStore: z
      .array(z.object({ store: reportStore, ...breakdownFigures }).openapi("ReportStoreRow"))
      .openapi({ description: "Every store covered, highest net sales first; stores with no sales included." }),
    byCashier: z
      .array(ReportCashierRowSchema)
      .openapi({ description: "Highest net sales first. A refund counts against whoever processed it, not whoever made the sale." }),
    byCategory: z.array(ReportCategoryRowSchema).openapi({
      description: "One row per category the items sold or returned are in now, highest net sales first; items without a category in one `category: null` row. Sub-categories have their own rows (roll up with `parentId`).",
    }),
    returnsByReason: z.array(ReportReturnReasonSchema).openapi({
      description: "Returns processed in the period, by reason, most refunded first; reasons with none are left out. Voids are not included (they are in `figures.voids`).",
    }),
    discountedSales: z
      .object({
        count: z.number().int().openapi({ description: "Sales with a line or cart discount (loyalty points alone do not count).", example: 12 }),
        total: money("48.000", "Their total, VAT included."),
        discounts: money("7.500", "The discounts on them; equals `figures.sales.discounts`."),
      })
      .openapi("ReportDiscountedSales", {
        description: "Undiscounted sales are `figures.sales` minus these, for comparing the two baskets.",
      }),
    itemCount: z.number().int().openapi({ description: "Different items sold or returned in the period: the `total` of GET /reports/sales/items without `search` or `categoryId`.", example: 180 }),
    topItems: z.array(ReportItemSchema).openapi({
      description: "Up to 10, highest `net` first. Every item, paged and sortable: GET /reports/sales/items.",
    }),
  })
  .openapi("SalesReport");

export const SalesReportDataSchema = z.object({ report: SalesReportSchema }).openapi("SalesReportData");

export const SalesReportItemsDataSchema = z
  .object({
    from: z.string().openapi({ example: "2026-12-01" }),
    to: z.string().openapi({ example: "2026-12-16" }),
    currency: reportCurrency,
    items: z.array(ReportItemSchema).openapi({ description: "Every item sold or returned in the period that matches the filters, in the order asked." }),
    pagination: PaginationSchema,
  })
  .openapi("SalesReportItemsData");

const VatDocumentsSchema = z
  .object({
    count: z.number().int().openapi({ example: 420 }),
    taxableAmount: money("1200.000"),
    taxAmount: money("115.000"),
    total: money("1315.000", "taxableAmount + taxAmount."),
  })
  .openapi("VatDocuments");

const vatSides = {
  sales: VatDocumentsSchema.openapi({ description: "Invoices issued in the period." }),
  creditNotes: VatDocumentsSchema.openapi({ description: "Credit notes (returns and voids) issued in the period, as positive amounts." }),
  net: VatDocumentsSchema.omit({ count: true }).openapi({ description: "sales − creditNotes. `net.taxAmount` is the output VAT for the period." }),
};

const VatHsnSchema = z
  .object({
    hsnOrSac: z.string().nullable().openapi({ description: "null: items sold without a code; fill them in on the product.", example: "1006" }),
    unit: z.string().openapi({ example: "pcs" }),
    rate: z.number().openapi({ example: 5 }),
    quantity: z.number().openapi({ example: 310 }),
    ...ReportTaxAmountsSchema.shape,
    components: z.array(z.object({ name: z.string().openapi({ example: "CGST" }), rate: z.number().openapi({ example: 2.5 }), taxAmount: money("30.00") })),
  })
  .openapi("VatHsn", { description: "Net of credit notes." });

const VatRegistrationSchema = z
  .object({
    taxRegistrationNumber: z.string().openapi({ description: "As printed on the invoices.", example: "200012345600002" }),
    legalName: z.string().openapi({ description: "From the latest invoice or credit note in the period.", example: "Al Noor Trading W.L.L." }),
    stores: z.array(reportStore).openapi({ description: "The stores that invoiced under this number in the period." }),
    ...vatSides,
    byInvoiceType: z.object({ full: z.object(vatSides), simplified: z.object(vatSides) }).openapi({
      description: "full: customers with a tax number (B2B); simplified: everyone else. The invoices themselves: GET /sales?invoiceType=full.",
    }),
    byTaxRate: z.array(ReportTaxRateSchema).openapi({ description: "Highest rate first; zero-rated, exempt and out-of-scope sales on their own rows." }),
    byHsn: z.array(VatHsnSchema).nullable().openapi({ description: "India only, by code, unit and rate; null elsewhere." }),
  })
  .openapi("VatRegistration");

export const VatReportSchema = z
  .object({
    from: z.string().openapi({ example: "2026-10-01" }),
    to: z.string().openapi({ example: "2026-12-31" }),
    currency: reportCurrency,
    generatedAt: isoDate("2027-01-02T06:00:00.000Z"),
    registrations: z.array(VatRegistrationSchema).openapi({
      description: "One entry per tax registration number, because each one files its own return. A store that changed its number during the period appears under both. Empty when nothing was invoiced with a tax number.",
    }),
    plain: z
      .object({ sales: ReportCountTotalSchema, creditNotes: ReportCountTotalSchema })
      .openapi({ description: "Plain receipts from stores with no tax number: outside every figure above, shown so the report can be reconciled with the sales report." }),
  })
  .openapi("VatReport");

export const VatReportDataSchema = z.object({ report: VatReportSchema }).openapi("VatReportData");
