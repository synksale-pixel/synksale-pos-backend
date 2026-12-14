/**
 * Purpose: Swagger for Phase 4c sales: checkout and a single sale (4c-1), the store and
 * organization-wide lists (4c-2).
 */
import { registry, z } from "../config/openapi.registry";
import { createSaleSchema, listOrganizationSalesQuerySchema, listSalesQuerySchema } from "../validators/sale.validator";
import { idempotencyHeadersSchema } from "../validators/stock.validator";
import { SaleDataSchema, SaleListDataSchema, successEnvelope } from "../validators/responses";
import { API, errorResponse, json, server500, TENANT_AUTH_401, validation400 } from "./common";
import { IDEMPOTENCY, idempotency409, REPLAY_HEADERS } from "./stock.openapi";

const security = [{ tenantBearerAuth: [] }];
const tags = ["Sales"];
const base = `${API}/stores/{storeId}/sales`;

const storeIdParam = z.object({
  storeId: z.string().openapi({ description: "Store ID (24-char hex ObjectId).", example: "665f1c2e8a4b3c0012ab3400" }),
});
const saleParams = storeIdParam.extend({
  saleId: z.string().openapi({ description: "Sale ID (24-char hex ObjectId). A malformed ID returns 400.", example: "665f1c2e8a4b3c0012ab5100" }),
});

const MONEY =
  "Amounts are decimal strings at the organization's currency decimals; more decimals than the currency has is `400 TOO_MANY_DECIMALS` (never rounded).";

const HOW_FIGURES = [
  "**How the server works out the figures** (the till may show its own preview, but the response is what prints):",
  "1. Each line: `listPrice` is the variant's current price. `unitPrice` must equal it unless `priceOverride` (needs `sale:price_override`). Gross = unitPrice × quantity, rounded half up.",
  "2. Line discount comes off the line. The cart `discount` is split across lines in proportion to what is left (largest remainder, so the shares add up exactly).",
  "3. Loyalty: the points' value (`redeemPoints × pointValue`) is split across lines the same way. Points are not a discount: they print on their own line.",
  "4. VAT per line on what is left, rounded half up: backed out when prices include tax, added on top otherwise. India splits it into CGST and SGST per the rate's components (the store's state; till sales are always intra-state). Zero-rated, exempt and out-of-scope lines, and every line on a `plain` receipt, carry no VAT.",
  "5. `total` = sum of line totals. Cash rounding (`settings.sales.cashRounding`) applies only to the part paid in cash: `roundingAdjustment`, and `amountDue` = total + roundingAdjustment.",
  "6. Payments must add up to `amountDue` exactly (sales are fully paid). Only cash may be over-tendered; the change is returned.",
  "7. Loyalty points are earned on `total` (what is paid for the goods, after points), rounded down, when a customer is attached and the programme is on.",
].join("\n");

const INVOICE = [
  "**Invoice type** (decided by the server, stored on the sale):",
  "- `plain`: the store has no TRN/GSTIN (its own or the organization's): a receipt without tax lines;",
  "- `full`: the customer has a TRN/GSTIN: a full tax invoice with the buyer's details. In India, a customer GSTIN from another state is refused (`CUSTOMER_GSTIN_OUT_OF_STATE`): IGST is not supported at the till;",
  "- `simplified`: everyone else.",
  "",
  "**Number:** per store and fiscal year, `{invoicePrefix}-{YY}-000123`, taken inside the sale's transaction (no gaps from failed saves). A store without an `invoicePrefix` cannot sell (`STORE_NO_INVOICE_PREFIX`).",
].join("\n");

const EFFECTS = [
  "**In the same transaction:** the sale and its number; stock goes down at the store for tracked items (never refused: it may go below zero, see `negativeStock`); the shift's figures go up (`transactionCount`; `totalSales` by the invoice `total`; `salesByMethod` by each payment, so cash rounding shows there; expected cash by the cash kept); the customer's `saleCount`; the loyalty rows (redeem, then earn). A retry with the same `Idempotency-Key` replays the saved sale.",
].join("\n");

const WHO_SELL = [
  "**Who:** `sale:create` at an active store, on the caller's **own** open shift there. Discounts need `sale:discount`; a price change, or a discount above `maxDiscountPercent`, needs `sale:price_override`. A cashier without them asks a manager at the till (`POST /stores/{storeId}/approvals`, action `sale:discount` or `sale:price_override`, which also covers the discount) and sends the sale again with `approvalToken`; the sale records the manager as `approvedBy`.",
].join("\n");

const WHO_READ =
  "**Who:** `sale:create` or `sale:read` at the store. **Without `sale:read`, only sales on the caller's own shifts** (for reprints and today's list); `cashierId` is ignored.";

// ---------- Create ----------

registry.registerPath({
  method: "post",
  path: base,
  tags,
  summary: "Ring up a sale (checkout)",
  description: [WHO_SELL, "", HOW_FIGURES, "", INVOICE, "", EFFECTS, "", IDEMPOTENCY, "", MONEY].join("\n"),
  security,
  request: {
    params: storeIdParam,
    headers: idempotencyHeadersSchema,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: createSaleSchema,
          example: {
            shiftId: "665f1c2e8a4b3c0012ab4500",
            customerId: "665f1c2e8a4b3c0012ab4300",
            lines: [
              { variantId: "665f1c2e8a4b3c0012ab2100", quantity: 2, unitPrice: "1.250" },
              { variantId: "665f1c2e8a4b3c0012ab2101", quantity: 1, unitPrice: "3.500", discount: "0.500" },
            ],
            discount: "0.200",
            loyalty: { redeemPoints: 100 },
            payments: [
              { method: "card", amount: "3.000", reference: "AUTH 004211" },
              { method: "cash", amount: "2.290", tendered: "5.000" },
            ],
          },
        },
      },
    },
  },
  responses: {
    201: {
      description: "Sale completed: the full receipt.",
      headers: REPLAY_HEADERS,
      content: json(successEnvelope("CreateSaleResponse", SaleDataSchema, "Sale completed successfully.", 201)),
    },
    400: errorResponse(
      [
        "Codes:",
        "- `VALIDATION_FAILED`: a schema rule (e.g. a fractional quantity for a counted unit, a payment method the organization has turned off, a discount above the line total);",
        "- `PAYMENT_TOTAL_MISMATCH`: payments do not add up to the amount due. `errors[0].meta`: `{ amountDue }`;",
        "- `LOYALTY_BELOW_MINIMUM`: the customer's balance is under `minRedeemPoints`. `meta`: `{ balance, minRedeemPoints }`;",
        "- `LOYALTY_OVER_LIMIT`: more points than allowed on this bill. `meta`: `{ maxPoints }`;",
        "- `LOYALTY_NEEDS_CUSTOMER`: points sent without a customer;",
        "- `APPROVAL_INVALID`: the `approvalToken` cannot be used. `errors[0].meta.reason`: `not_found`, `expired`, `used`, `wrong_store`, `wrong_action` (e.g. a `sale:discount` approval for a price change);",
        "- `TOO_MANY_DECIMALS`: an amount with more decimals than the currency.",
      ].join("\n"),
      "Payments add up to 5.000, but 5.290 is due.",
      400,
      "PAYMENT_TOTAL_MISMATCH",
      [{ field: "payments", code: "PAYMENT_TOTAL_MISMATCH", meta: { amountDue: "5.290" } }]
    ),
    401: TENANT_AUTH_401,
    403: errorResponse(
      [
        "No access to the store, or a missing permission. Codes:",
        "- (none): no `sale:create` at the store;",
        "- `SHIFT_NOT_YOURS`: the shift belongs to another cashier;",
        "- `DISCOUNT_NOT_ALLOWED`: a discount without `sale:discount` and no `approvalToken`: ask for a `sale:discount` approval;",
        "- `PRICE_OVERRIDE_NOT_ALLOWED`: `priceOverride` without `sale:price_override` and no `approvalToken`: ask for a `sale:price_override` approval.",
      ].join("\n"),
      "You are not allowed to give discounts.",
      403,
      "DISCOUNT_NOT_ALLOWED"
    ),
    404: errorResponse(
      "Codes: `SHIFT_NOT_FOUND` (no such shift in this store), `VARIANT_NOT_FOUND` (`errors[].field` = `lines[i].variantId`), `CUSTOMER_NOT_FOUND`. A missing or deactivated store has no code.",
      "Shift not found.",
      404,
      "SHIFT_NOT_FOUND"
    ),
    409: idempotency409(
      [
        "- `SHIFT_CLOSED`, `SHIFT_ON_BREAK`: the shift cannot sell now;",
        "- `SHIFT_REGISTER_MISMATCH`: `registerId` is not the shift's register. `meta`: `{ registerId }` (the shift's);",
        "- `STORE_NO_INVOICE_PREFIX`: the store has no invoice prefix yet; a manager sets one in store settings;",
        "- `PRICE_CHANGED`: a line's `unitPrice` is not the current price. `errors[]`, one per line: `field` = `lines[i].unitPrice`, `meta`: `{ variantId, currentPrice }`. Update the cart and send again;",
        "- `DISCOUNT_ABOVE_LIMIT`: a discount above `maxDiscountPercent` of its line or of the cart, without `sale:price_override` and no `approvalToken`: ask for a `sale:price_override` approval. `meta`: `{ maxDiscountPercent }`;",
        "- `PRODUCT_INACTIVE`: a deactivated item. `field` = `lines[i].variantId`;",
        "- `CUSTOMER_INACTIVE`: the customer is deactivated;",
        "- `CUSTOMER_GSTIN_OUT_OF_STATE`: India, the customer's GSTIN is from another state;",
        "- `LOYALTY_DISABLED`: points sent while the programme is off.",
      ],
      {
        message: "The price of Arabic Coffee 250g has changed to 1.500.",
        code: "PRICE_CHANGED",
        errors: [{ field: "lines[0].unitPrice", code: "PRICE_CHANGED", meta: { variantId: "665f1c2e8a4b3c0012ab2100", currentPrice: "1.500" } }],
      }
    ),
    500: server500,
  },
});

// ---------- Reads ----------

registry.registerPath({
  method: "get",
  path: base,
  tags,
  summary: "List a store's sales (Transaction History)",
  description: [
    WHO_READ,
    "",
    "Newest first, paginated. Filters combine (AND). Each row is a summary; open one sale for the full receipt. For every store at once, use `GET /sales`.",
  ].join("\n"),
  security,
  request: { params: storeIdParam, query: listSalesQuerySchema },
  responses: {
    200: { description: "One page of sales, plus `summary` (count, revenue, average, refunds, by method) for every sale the filter matches.", content: json(successEnvelope("SaleListResponse", SaleListDataSchema, "Sales fetched successfully.")) },
    400: validation400,
    401: TENANT_AUTH_401,
    403: errorResponse("No access to the store, or neither `sale:create` nor `sale:read` there.", "Access Denied: insufficient permissions.", 403),
    404: errorResponse("The store does not exist in your organization. No `code`.", "Store not found.", 404),
    500: server500,
  },
});

registry.registerPath({
  method: "get",
  path: `${base}/{saleId}`,
  tags,
  summary: "Get a sale (reprint)",
  description: [
    "**Who:** `sale:read` at the store, or the cashier whose shift it was.",
    "",
    "The saved receipt exactly as it was: prices, VAT, the customer and store details, and the loyalty snapshot (the balance right after the sale). Nothing is recalculated.",
    "",
    "`voidable` (4d-3) says whether to show the Void button for this caller: the same checks `POST .../void` makes, except the permission.",
  ].join("\n"),
  security,
  request: { params: saleParams },
  responses: {
    200: { description: "The sale.", content: json(successEnvelope("SaleResponse", SaleDataSchema, "Sale fetched successfully.")) },
    400: validation400,
    401: TENANT_AUTH_401,
    403: errorResponse("No access to the store, or another cashier's sale without `sale:read`.", "Access Denied: insufficient permissions.", 403),
    404: errorResponse("No such sale in this store.", "Sale not found.", 404, "SALE_NOT_FOUND"),
    500: server500,
  },
});

registry.registerPath({
  method: "get",
  path: `${API}/sales`,
  tags,
  summary: "List sales across stores",
  description: [
    WHO_READ,
    "",
    "**Across stores:** every store the caller can access; a `storeId` the caller cannot access is `403`. Visibility is per store, as for shifts: everything where the caller holds `sale:read`, their own shifts' sales where they hold only `sale:create`. `from`/`to` are each store's local days.",
  ].join("\n"),
  security,
  request: { query: listOrganizationSalesQuerySchema },
  responses: {
    200: { description: "One page of sales, plus `summary` (count, revenue, average, refunds, by method) for every sale the filter matches.", content: json(successEnvelope("OrganizationSaleListResponse", SaleListDataSchema, "Sales fetched successfully.")) },
    400: validation400,
    401: TENANT_AUTH_401,
    403: errorResponse("A `storeId` the caller cannot access, or no sales permission anywhere.", "Access Denied: insufficient permissions.", 403),
    500: server500,
  },
});
