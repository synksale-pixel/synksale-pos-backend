/**
 * Purpose: Swagger for loyalty points on customers: the account, balances for the customer list,
 * and manual adjustments. The programme's settings are `settings.loyalty` on PATCH /organization.
 * Earning and using points arrive with checkout (4c) and returns (4d).
 */
import { registry, z } from "../config/openapi.registry";
import { adjustLoyaltySchema, loyaltyAccountQuerySchema, loyaltyBalancesQuerySchema } from "../validators/loyalty.validator";
import {
  LoyaltyAccountDataSchema,
  LoyaltyAdjustDataSchema,
  LoyaltyBalancesDataSchema,
  successEnvelope,
} from "../validators/responses";
import { API, errorResponse, json, server500, TENANT_AUTH_401, validation400 } from "./common";

const security = [{ tenantBearerAuth: [] }];
const tags = ["Customers"];
const path = `${API}/customers/{customerId}`;

const customerIdParam = z.object({
  customerId: z.string().openapi({
    description: "Customer ID (24-char hex ObjectId). A malformed ID returns 400.",
    example: "665f1c2e8a4b3c0012ab4300",
  }),
});

const RULES = [
  "**How the balance works:** points live in an append-only ledger and the balance is worked out from it. Points are used oldest first; points added (earned, or a positive adjustment) expire `expiryMonths` after they were added, fixed at that moment, so changing the setting never moves old points. A balance can go below zero when a return takes back points already spent; new points pay that off first.",
].join("\n");

const customer404 = errorResponse("No such customer in your organization.", "Customer not found.", 404, "CUSTOMER_NOT_FOUND");
const forbidden = (permission: string) =>
  errorResponse(`Missing \`${permission}\` (held in any store or at organization level).`, "Access Denied: insufficient permissions.", 403);

registry.registerPath({
  method: "get",
  path: `${path}/loyalty`,
  tags,
  summary: "A customer's loyalty points account",
  description: [
    "**Who:** `customer:read` (cashiers have it).",
    "",
    "The balance, points expiring within 30 days, points expired, and the history newest first (paginated). The till's \"Use points\" panel reads the balance; the Adjust points dialog shows the latest rows (`limit=6`).",
    "",
    RULES,
  ].join("\n"),
  security,
  request: { params: customerIdParam, query: loyaltyAccountQuerySchema },
  responses: {
    200: { description: "The account.", content: json(successEnvelope("LoyaltyAccountResponse", LoyaltyAccountDataSchema, "Loyalty account fetched successfully.")) },
    400: validation400,
    401: TENANT_AUTH_401,
    403: forbidden("customer:read"),
    404: customer404,
    500: server500,
  },
});

registry.registerPath({
  method: "get",
  path: `${API}/customers/loyalty-balances`,
  tags,
  summary: "Loyalty balances for many customers (Points column)",
  description: [
    "**Who:** `customer:read`.",
    "",
    "Balances for up to 100 customers in one call, for the Customers table's Points column: `{ balances: { <id>: points } }`, 0 for a customer without points (or an id that is not one of your customers).",
  ].join("\n"),
  security,
  request: { query: loyaltyBalancesQuerySchema },
  responses: {
    200: { description: "The balances.", content: json(successEnvelope("LoyaltyBalancesResponse", LoyaltyBalancesDataSchema, "Loyalty balances fetched successfully.")) },
    400: errorResponse("`ids` missing, more than 100, or not all 24-character hex ids.", "Request Validation Failed: ids: At most 100 customer ids per request.", 400, "VALIDATION_FAILED"),
    401: TENANT_AUTH_401,
    403: forbidden("customer:read"),
    500: server500,
  },
});

registry.registerPath({
  method: "post",
  path: `${path}/loyalty/adjust`,
  tags,
  summary: "Adjust a customer's loyalty points",
  description: [
    "**Who:** `customer:manage` (store managers, org admins). The person recorded is the signed-in user.",
    "",
    "Adds (positive) or removes (negative) whole points with a reason: goodwill, a correction. Points added expire like earned ones. Removing more than the balance takes it below zero. Allowed while the programme is off, so balances can be set up before it is switched on. Final once saved: undo with an opposite adjustment.",
    "",
    "The response carries the account's balance after the adjustment and the row written.",
  ].join("\n"),
  security,
  request: {
    params: customerIdParam,
    body: { required: true, content: { "application/json": { schema: adjustLoyaltySchema, example: { points: -50, reason: "Goodwill: late delivery" } } } },
  },
  responses: {
    201: { description: "Adjusted.", content: json(successEnvelope("LoyaltyAdjustResponse", LoyaltyAdjustDataSchema, "Loyalty points adjusted successfully.", 201)) },
    400: errorResponse(
      [
        "Codes:",
        "- `LOYALTY_POINTS_REQUIRED`: points is 0 or not a whole number;",
        "- `LOYALTY_REASON_REQUIRED`: reason missing or blank;",
        "- `VALIDATION_FAILED`: more than 1,000,000 points, a reason over 200 characters, or an unknown field.",
      ].join("\n"),
      "Enter a reason for the adjustment.",
      400,
      "LOYALTY_REASON_REQUIRED",
      [{ field: "reason", code: "LOYALTY_REASON_REQUIRED" }]
    ),
    401: TENANT_AUTH_401,
    403: forbidden("customer:manage"),
    404: customer404,
    500: server500,
  },
});
