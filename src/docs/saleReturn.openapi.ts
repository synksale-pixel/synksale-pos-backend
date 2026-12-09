/**
 * Purpose: Swagger for Phase 4d sale returns, voids and till approvals, contract preview for
 * frontend sign-off. The routes answer 404 until the 4d implementation ships.
 */
import { registry, z } from "../config/openapi.registry";
import {
  createApprovalSchema,
  createSaleReturnSchema,
  listOrganizationSaleReturnsQuerySchema,
  listSaleReturnsQuerySchema,
  voidSaleSchema,
} from "../validators/saleReturn.validator";
import { idempotencyHeadersSchema } from "../validators/stock.validator";
import {
  ApprovalDataSchema,
  SaleReturnDataSchema,
  SaleReturnListDataSchema,
  SaleReturnReadDataSchema,
  successEnvelope,
} from "../validators/responses";
import { API, errorResponse, json, server500, TENANT_AUTH_401, validation400 } from "./common";
import { IDEMPOTENCY, idempotency409, REPLAY_HEADERS } from "./stock.openapi";

const security = [{ tenantBearerAuth: [] }];
const tags = ["Sale Returns"];
const storeBase = `${API}/stores/{storeId}`;

export const RETURN_PREVIEW =
  "**Contract preview (Phase 4d):** documented for frontend sign-off; the route answers 404 until the returns implementation ships.";

const storeIdParam = z.object({
  storeId: z.string().openapi({ description: "Store ID (24-char hex ObjectId).", example: "665f1c2e8a4b3c0012ab3400" }),
});
const saleParams = storeIdParam.extend({
  saleId: z.string().openapi({ description: "Sale ID (24-char hex ObjectId). A malformed ID returns 400.", example: "665f1c2e8a4b3c0012ab5100" }),
});
const returnParams = storeIdParam.extend({
  returnId: z.string().openapi({ description: "Return or void ID (24-char hex ObjectId).", example: "665f1c2e8a4b3c0012ab5300" }),
});

const MONEY =
  "Amounts are decimal strings at the organization's currency decimals; more decimals than the currency has is `400 TOO_MANY_DECIMALS`.";

const APPROVAL = [
  "**Manager approval at the till:** a cashier without the permission asks a manager, who types their email and password on the till. The till calls `POST /stores/{storeId}/approvals` and sends the returned `approvalToken` with the return or void. The token is for this store and that one action, works once, and expires after 2 minutes. The document records the manager as `approvedBy`. A caller who holds the permission needs no token.",
].join("\n");

const HOW_REFUND = [
  "**How the server works out the refund** (the till may preview, the response is what prints):",
  "1. Each line refunds its share of the sale line's `total` (after the line's discount, cart discount and points, VAT included) for the quantity returned. Shares are worked out on the running total returned, so returning a line in parts always adds up to exactly its total.",
  "2. VAT and taxable amount are split the same way, per component in India. The credit note follows the sale's `invoiceType` (`plain` carries no VAT).",
  "3. `total` = sum of the lines. The return that gives back the last of the sale refunds exactly what is left of its `amountDue`, so a fully returned sale always refunds what was paid.",
  "4. Cash rounding applies to the cash part, as on a sale: `roundingAdjustment`, and `amountRefunded` = total + roundingAdjustment.",
].join("\n");

const HOW_TENDER = [
  "**Where the money goes** (decision 10: back to the original tender):",
  "- `refunds` omitted: the server splits the refund over the sale's own payments, card, wallet and bank transfer first (each up to what is left of it after earlier refunds), then cash.",
  "- `refunds` sent: they must add up to `amountRefunded`. A method the sale was not paid with (cash for a card sale), or more than is left on a method, needs `sale:refund_override` (or an approval for it).",
  "- Cash refunds come out of the caller's shift drawer and are capped at its expected cash (`409 INSUFFICIENT_DRAWER_CASH`).",
  "- Card, wallet and bank refunds are recorded only: the cashier makes them on the terminal or bank, and may note a `reference`.",
].join("\n");

const LOYALTY = [
  "**Loyalty** (loyalty handoff): when the sale earned or used points, the return takes back earned points and gives back used points in proportion to the refund (`refunded ÷ sale total`, worked out on the running total, rounded). Rows `reverse_earn` and `restore_redeem`, once per document. The balance may go negative; new points pay that off first. Restored points get a fresh expiry from today. Applied even if the programme has since been turned off.",
].join("\n");

const EFFECTS = (kind: "return" | "void") =>
  [
    "**In the same transaction:** the credit note and its number (`{invoicePrefix}-{YY}-R000045`, shared by returns and voids); ",
    kind === "return"
      ? "the sale's lines' `returnedQuantity`, its `refunded` and `status` (`partially_returned`, or `returned` once everything is back); stock up at this store for lines with `restock` (tracked items, at the cost they left at); "
      : "the sale's `status` becomes `voided`, every line fully returned; all stock back at this store; ",
    "the processing shift's figures (`transactionCount` +1; `totalRefunds` up by the credit note `total`, so `netSales` goes down; `salesByMethod` down by each refund, so it stays net per method; expected cash down by the cash refunded); the customer's `totalSpent` (down by `amountRefunded`; `saleCount` and `lastSaleAt` stay); the loyalty rows. A retry with the same `Idempotency-Key` replays the saved document.",
  ].join("");

const WHO_READ =
  "**Who:** `sale:create` or `sale:read` at the store. **Without `sale:read`, only documents processed on the caller's own shifts**; `cashierId` is ignored.";

// ---------- Approvals ----------

registry.registerPath({
  method: "post",
  path: `${storeBase}/approvals`,
  tags,
  summary: "Manager approval at the till",
  description: [
    RETURN_PREVIEW,
    "",
    "**Who:** any signed-in user with `sale:create` at the store asks; the approver is whoever's email and password are sent, and must hold `action` at this store (an organization role counts). The approver need not be signed in on this till; the till's session is untouched.",
    "",
    APPROVAL,
    "",
    "A wrong email or password is `400 APPROVAL_INVALID_CREDENTIALS` (not 401, so the till's refresh/sign-out handling is not triggered). No rate limit yet (go-live list).",
  ].join("\n"),
  security,
  request: {
    params: storeIdParam,
    body: {
      required: true,
      content: { "application/json": { schema: createApprovalSchema, example: { email: "maryam@alnoor.bh", password: "••••••••", action: "sale:refund" } } },
    },
  },
  responses: {
    201: { description: "Approved.", content: json(successEnvelope("ApprovalResponse", ApprovalDataSchema, "Approved.", 201)) },
    400: errorResponse(
      "`VALIDATION_FAILED`, or `APPROVAL_INVALID_CREDENTIALS`: no active user in this organization with that email and password.",
      "The approver's email or password is incorrect.",
      400,
      "APPROVAL_INVALID_CREDENTIALS"
    ),
    401: TENANT_AUTH_401,
    403: errorResponse(
      "Codes: (none) the caller has no `sale:create` at the store; `APPROVER_NOT_ALLOWED`: the approver does not hold `action` at this store.",
      "Maryam Ali cannot approve sale:refund at this store.",
      403,
      "APPROVER_NOT_ALLOWED"
    ),
    500: server500,
  },
});

// ---------- Return ----------

registry.registerPath({
  method: "post",
  path: `${storeBase}/sales/{saleId}/returns`,
  tags,
  summary: "Return items from a sale (credit note)",
  description: [
    RETURN_PREVIEW,
    "",
    "**Who:** `sale:create` at the store, on the caller's **own** open shift there (it need not be the sale's shift, which may be closed), plus `sale:refund`, or a manager's `approvalToken` for `sale:refund`. Overrides need `sale:refund_override` the same way.",
    "",
    "**Which sales:** the receipt is required (this sale's id, found by scanning or searching its number); only at the store that made the sale (another store's sale is 404); not a voided or fully returned sale. Items marked not returnable (`inventory.returnable: false`) need `sale:refund_override`. No time limit yet.",
    "",
    APPROVAL,
    "",
    HOW_REFUND,
    "",
    HOW_TENDER,
    "",
    LOYALTY,
    "",
    EFFECTS("return"),
    "",
    IDEMPOTENCY,
    "",
    MONEY,
  ].join("\n"),
  security,
  request: {
    params: saleParams,
    headers: idempotencyHeadersSchema,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: createSaleReturnSchema,
          example: {
            shiftId: "665f1c2e8a4b3c0012ab4501",
            lines: [{ saleLineId: "665f1c2e8a4b3c0012ab5110", quantity: 1 }],
            reason: "defective",
            note: "Seal broken on opening.",
            approvalToken: "apv_8f3c1a…",
          },
        },
      },
    },
  },
  responses: {
    201: {
      description: "Returned: the credit note, and the sale as it now stands.",
      headers: REPLAY_HEADERS,
      content: json(successEnvelope("CreateSaleReturnResponse", SaleReturnDataSchema, "Return completed successfully.", 201)),
    },
    400: errorResponse(
      [
        "Codes:",
        "- `VALIDATION_FAILED`: a schema rule (a fractional quantity for a counted unit, a line twice, `other` without a note);",
        "- `RETURN_QUANTITY_EXCEEDED`: more than is left to return. `errors[]` per line: `field` = `lines[i].quantity`, `meta`: `{ saleLineId, returnable }` (what is left);",
        "- `APPROVAL_INVALID`: the token is unknown, expired, already used, for another store or another action;",
        "- `TOO_MANY_DECIMALS`: a refund amount with more decimals than the currency.",
      ].join("\n"),
      "Only 1 of this line can still be returned.",
      400,
      "RETURN_QUANTITY_EXCEEDED",
      [{ field: "lines[0].quantity", code: "RETURN_QUANTITY_EXCEEDED", meta: { saleLineId: "665f1c2e8a4b3c0012ab5110", returnable: 1 } }]
    ),
    401: TENANT_AUTH_401,
    403: errorResponse(
      [
        "Codes:",
        "- (none): no `sale:create` at the store;",
        "- `SHIFT_NOT_YOURS`: the shift belongs to another cashier;",
        "- `REFUND_NOT_ALLOWED`: no `sale:refund` and no valid approval for it;",
        "- `REFUND_OVERRIDE_NOT_ALLOWED`: an override (another tender, over a method's balance, a non-returnable item) without `sale:refund_override` or an approval for it. `errors[0].meta`: `{ rule }` (`other_tender`, `over_tender`, `not_returnable`).",
      ].join("\n"),
      "Refunds need a manager's approval.",
      403,
      "REFUND_NOT_ALLOWED"
    ),
    404: errorResponse(
      "Codes: `SALE_NOT_FOUND` (not a sale of this store), `SHIFT_NOT_FOUND`, `SALE_LINE_NOT_FOUND` (`errors[].field` = `lines[i].saleLineId`).",
      "Sale not found.",
      404,
      "SALE_NOT_FOUND"
    ),
    409: idempotency409(
      [
        "- `SHIFT_CLOSED`, `SHIFT_ON_BREAK`: the caller's shift cannot take refunds now;",
        "- `SALE_VOIDED`, `SALE_FULLY_RETURNED`: nothing left to return;",
        "- `REFUND_TOTAL_MISMATCH`: `refunds` do not add up. `meta`: `{ amountRefunded }`;",
        "- `INSUFFICIENT_DRAWER_CASH`: the cash refund is more than the drawer's expected cash. `meta`: `{ expectedCash }`;",
        "- `STORE_NO_INVOICE_PREFIX`: the store has no invoice prefix.",
      ],
      { message: "Refunds add up to 1.000, but 1.055 is due back.", code: "REFUND_TOTAL_MISMATCH", errors: [{ field: "refunds", code: "REFUND_TOTAL_MISMATCH", meta: { amountRefunded: "1.055" } }] }
    ),
    500: server500,
  },
});

// ---------- Void ----------

registry.registerPath({
  method: "post",
  path: `${storeBase}/sales/{saleId}/void`,
  tags,
  summary: "Void a sale (credit note for the whole sale)",
  description: [
    RETURN_PREVIEW,
    "",
    "**Who:** the sale's own cashier on the sale's **own shift, while it is open** (decision 3), plus `sale:void`, or a manager's `approvalToken` for `sale:void`. After the shift closes, use a return.",
    "",
    "**What:** cancels the whole sale: every line fully back, all stock back at the store, every payment refunded by its own method and amount (cash includes its rounding), all loyalty reversed. Only before any return (`409 SALE_HAS_RETURNS`). No `refunds` or `lines` are sent.",
    "",
    APPROVAL,
    "",
    EFFECTS("void"),
    "",
    IDEMPOTENCY,
  ].join("\n"),
  security,
  request: {
    params: saleParams,
    headers: idempotencyHeadersSchema,
    body: {
      required: true,
      content: { "application/json": { schema: voidSaleSchema, example: { reason: "cashier_error", note: "Rang up twice." } } },
    },
  },
  responses: {
    201: {
      description: "Voided: the credit note, and the sale (status `voided`).",
      headers: REPLAY_HEADERS,
      content: json(successEnvelope("VoidSaleResponse", SaleReturnDataSchema, "Sale voided successfully.", 201)),
    },
    400: errorResponse("`VALIDATION_FAILED`, or `APPROVAL_INVALID` (see returns).", "Validation failed.", 400, "VALIDATION_FAILED"),
    401: TENANT_AUTH_401,
    403: errorResponse(
      "Codes: (none) no `sale:create` at the store; `SHIFT_NOT_YOURS`: the sale was rung up on another cashier's shift; `VOID_NOT_ALLOWED`: no `sale:void` and no valid approval for it.",
      "Voids need a manager's approval.",
      403,
      "VOID_NOT_ALLOWED"
    ),
    404: errorResponse("`SALE_NOT_FOUND`: not a sale of this store.", "Sale not found.", 404, "SALE_NOT_FOUND"),
    409: idempotency409(
      [
        "- `VOID_SHIFT_CLOSED`: the sale's shift is closed: use a return;",
        "- `SHIFT_ON_BREAK`: the shift is on a break;",
        "- `SALE_VOIDED`: already voided;",
        "- `SALE_HAS_RETURNS`: items were already returned: return the rest instead;",
        "- `INSUFFICIENT_DRAWER_CASH`: the drawer's expected cash is less than the cash to give back. `meta`: `{ expectedCash }`.",
      ],
      { message: "The sale's shift is closed. Return the items instead.", code: "VOID_SHIFT_CLOSED" }
    ),
    500: server500,
  },
});

// ---------- Reads ----------

registry.registerPath({
  method: "get",
  path: `${storeBase}/returns`,
  tags,
  summary: "List a store's returns and voids",
  description: [RETURN_PREVIEW, "", WHO_READ, "", "Newest first, with `summary` (count, refunded, by method) over the whole filter."].join("\n"),
  security,
  request: { params: storeIdParam, query: listSaleReturnsQuerySchema },
  responses: {
    200: { description: "One page, plus the summary.", content: json(successEnvelope("SaleReturnListResponse", SaleReturnListDataSchema, "Returns fetched successfully.")) },
    400: validation400,
    401: TENANT_AUTH_401,
    403: errorResponse("Neither `sale:create` nor `sale:read` at the store.", "Access Denied: insufficient permissions.", 403),
    500: server500,
  },
});

registry.registerPath({
  method: "get",
  path: `${storeBase}/returns/{returnId}`,
  tags,
  summary: "Get a return or void (reprint the credit note)",
  description: [
    RETURN_PREVIEW,
    "",
    "**Who:** `sale:read` at the store, or the cashier who processed it. Exactly as saved; nothing is recalculated.",
  ].join("\n"),
  security,
  request: { params: returnParams },
  responses: {
    200: { description: "The credit note.", content: json(successEnvelope("SaleReturnReadResponse", SaleReturnReadDataSchema, "Return fetched successfully.")) },
    400: validation400,
    401: TENANT_AUTH_401,
    403: errorResponse("No access to the store, or another cashier's document without `sale:read`.", "Access Denied: insufficient permissions.", 403),
    404: errorResponse("Not a return or void of this store.", "Return not found.", 404, "SALE_RETURN_NOT_FOUND"),
    500: server500,
  },
});

registry.registerPath({
  method: "get",
  path: `${API}/returns`,
  tags,
  summary: "List returns and voids across stores",
  description: [
    RETURN_PREVIEW,
    "",
    WHO_READ,
    "",
    "**Across stores:** every store the caller can access, visibility per store as for `GET /sales`. A `storeId` the caller cannot access is `403`.",
  ].join("\n"),
  security,
  request: { query: listOrganizationSaleReturnsQuerySchema },
  responses: {
    200: {
      description: "One page, plus the summary.",
      content: json(successEnvelope("OrganizationSaleReturnListResponse", SaleReturnListDataSchema, "Returns fetched successfully.")),
    },
    400: validation400,
    401: TENANT_AUTH_401,
    403: errorResponse("A `storeId` the caller cannot access, or no sales permission anywhere.", "Access Denied: insufficient permissions.", 403),
    500: server500,
  },
});
