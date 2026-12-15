/**
 * Purpose: Swagger for Phase 4b shifts (4b-1) and the cash drawer: counts, movements and the
 * movement lists (4b-2).
 */
import { registry, z } from "../config/openapi.registry";
import {
  cashMovementSchema,
  closeShiftSchema,
  listCashMovementsQuerySchema,
  listOrganizationCashiersQuerySchema,
  listOrganizationCashMovementsQuerySchema,
  listOrganizationShiftsQuerySchema,
  listShiftsQuerySchema,
  midCountSchema,
  openShiftSchema,
  startBreakSchema,
} from "../validators/shift.validator";
import { idempotencyHeadersSchema } from "../validators/stock.validator";
import {
  CashCountDataSchema,
  CashMovementDataSchema,
  CashMovementListDataSchema,
  CurrentShiftDataSchema,
  ShiftDataSchema,
  ShiftListDataSchema,
  StoreCashierListDataSchema,
  successEnvelope,
} from "../validators/responses";
import { API, errorResponse, json, server500, TENANT_AUTH_401, validation400 } from "./common";
import { IDEMPOTENCY, idempotency409, REPLAY_HEADERS } from "./stock.openapi";

const security = [{ tenantBearerAuth: [] }];
const tags = ["Shifts"];
const base = `${API}/stores/{storeId}/shifts`;
const path = `${base}/{shiftId}`;

const storeIdParam = z.object({
  storeId: z.string().openapi({ description: "Store ID (24-char hex ObjectId).", example: "665f1c2e8a4b3c0012ab3400" }),
});
const shiftParams = storeIdParam.extend({
  shiftId: z.string().openapi({
    description: "Shift ID (24-char hex ObjectId). A malformed ID returns 400.",
    example: "665f1c2e8a4b3c0012ab4500",
  }),
});

const OWNER_RULE = [
  "**Who:** the shift's own cashier (with `sale:create` at the store), or anyone holding **`shift:manage`** there (store managers, org admins). `shift:manage` is all another person needs; they do not need `sale:create`.",
].join("\n");
const OWNER_ONLY_RULE = "**Who:** the shift's own cashier (with `sale:create` at the store).";
const BLIND =
  "**Blind close:** while a shift runs, `cash.expected` and `cash.variance` are null for a caller without **`shift:read`**, so a cashier counts the drawer without knowing the target. They are shown in the close response and on the closed shift.";
const MONEY = "Amounts are decimal strings at the organization's currency decimals; more decimals than the currency has is `400 TOO_MANY_DECIMALS` (never rounded), as on every money field of the API.";

const store403 = errorResponse(
  "No access to this store, or missing the permission the endpoint needs (see **Who**), or another cashier's shift without `shift:manage` / `shift:read`.",
  "Access Denied: You do not have access authorization for the requested store.",
  403
);
const shift404 = errorResponse(
  "The store, or the shift in this store, does not exist. A shift of another store is `SHIFT_NOT_FOUND` too.",
  "Shift not found.",
  404,
  "SHIFT_NOT_FOUND"
);

const notRunning = "- `SHIFT_CLOSED`: the shift is already closed.";
const onBreak = "- `SHIFT_ON_BREAK`: the shift is on a break; end the break first.";

const conflict = (codes: string[], example: { message: string; code: string; errors?: unknown[] }) =>
  errorResponse(["Conflict. Codes:", ...codes].join("\n"), example.message, 409, example.code, example.errors ?? []);

// ---------- Open ----------

registry.registerPath({
  method: "post",
  path: base,
  tags,
  summary: "Open a shift",
  description: [
    "**Who:** `sale:create` at an active store. The shift belongs to the caller.",
    "",
    "Opens a shift on the register the till picked, with the opening float (`openingCash`, pre-filled from the register's `lastClosingCash`). An optional `openingCount` records the float note by note.",
    "",
    "**One running shift per register and per cashier** (in the whole organization). Both are enforced by unique indexes, so two tills pressing Open at once cannot both succeed.",
    "",
    "No `Idempotency-Key`: a retried open gets `409 SHIFT_ALREADY_OPEN` with the shift's id in `errors[0].meta`, which the till treats as success and loads.",
    "",
    MONEY,
  ].join("\n"),
  security,
  request: {
    params: storeIdParam,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: openShiftSchema,
          example: { registerId: "665f1c2e8a4b3c0012ab4200", openingCash: "50.000", notes: "Float handed over by Ahmed." },
        },
      },
    },
  },
  responses: {
    201: { description: "Shift opened.", content: json(successEnvelope("OpenShiftResponse", ShiftDataSchema, "Shift opened successfully.", 201)) },
    400: errorResponse(
      "`VALIDATION_FAILED`: a schema rule, or `COUNT_TOTAL_MISMATCH`: the `openingCount` lines do not add up to `openingCash`.",
      "The count adds up to 45.000, not the 50.000 entered.",
      400,
      "COUNT_TOTAL_MISMATCH",
      [{ field: "openingCount", code: "COUNT_TOTAL_MISMATCH", meta: { countTotal: "45.000" } }]
    ),
    401: TENANT_AUTH_401,
    403: store403,
    404: errorResponse(
      "`REGISTER_NOT_FOUND`: no such register in this store. A missing or deactivated store has no code.",
      "Register not found.",
      404,
      "REGISTER_NOT_FOUND"
    ),
    409: conflict(
      [
        "- `SHIFT_ALREADY_OPEN`: the caller already has a running shift (in any store). `errors[0].meta`: `{ shiftId, storeId, registerId }`.",
        "- `REGISTER_BUSY`: another cashier's shift is running on this register. `errors[0].meta`: `{ shiftId, cashier: { id, name } }`.",
        "- `REGISTER_INACTIVE`: the register is deactivated.",
      ],
      {
        message: "Counter 2 already has a shift open by Ahmed Ali.",
        code: "REGISTER_BUSY",
        errors: [{ field: "registerId", code: "REGISTER_BUSY", meta: { shiftId: "665f1c2e8a4b3c0012ab4500", cashier: { id: "665f1c2e8a4b3c0012ab1100", name: "Ahmed Ali" } } }],
      }
    ),
    500: server500,
  },
});

// ---------- Reads ----------

registry.registerPath({
  method: "get",
  path: `${API}/shifts/current`,
  tags,
  summary: "My running shift",
  description: [
    "**Who:** any signed-in user. No permission: it only ever returns the caller's own shift.",
    "",
    "The caller's shift that is `open` or `on_break`, in whichever store it is, or `shift: null`. The till calls it after sign-in and on reload to restore its state, so it does not need to keep the shift in browser storage.",
    "",
    BLIND,
  ].join("\n"),
  security,
  responses: {
    200: { description: "The running shift, or null.", content: json(successEnvelope("CurrentShiftResponse", CurrentShiftDataSchema, "Current shift fetched successfully.")) },
    401: TENANT_AUTH_401,
    500: server500,
  },
});

registry.registerPath({
  method: "get",
  path: base,
  tags,
  summary: "List a store's shifts (Shift Management and Cash Sessions)",
  description: [
    "**Who:** `sale:create` or `shift:read` at the store. **Without `shift:read`, only the caller's own shifts** are listed and `cashierId` / `variance` are ignored.",
    "",
    "Newest opened first, paginated. One list serves Shift Management (running shifts: `status=open,on_break`), Cash Sessions (`status=closed`, with `variance`, `from`, `to`) and the opening float pre-fill (`registerId=…&status=closed&limit=1`, though the register's `lastClosingCash` already carries it). There is no separate `/cash-sessions` resource.",
    "",
    "Dates are the store's local days. The daily totals report is Phase 4e (`GET /stores/{storeId}/reports/daily`). For every store at once, use `GET /shifts`.",
    "",
    BLIND,
  ].join("\n"),
  security,
  request: { params: storeIdParam, query: listShiftsQuerySchema },
  responses: {
    200: { description: "One page of shifts.", content: json(successEnvelope("ShiftListResponse", ShiftListDataSchema, "Shifts fetched successfully.")) },
    400: validation400,
    401: TENANT_AUTH_401,
    403: store403,
    404: errorResponse("The store does not exist in your organization. No `code`.", "Store not found.", 404),
    500: server500,
  },
});

registry.registerPath({
  method: "get",
  path,
  tags,
  summary: "Get a shift with its counts and cash movements",
  description: [
    "**Who:** the shift's own cashier, or `shift:read` at the store.",
    "",
    "`counts` (opening, mid, close) and `cashMovements` (pay-ins, pay-outs, drops) are oldest first.",
    "",
    BLIND,
  ].join("\n"),
  security,
  request: { params: shiftParams },
  responses: {
    200: { description: "The shift.", content: json(successEnvelope("ShiftResponse", ShiftDataSchema, "Shift fetched successfully.")) },
    400: validation400,
    401: TENANT_AUTH_401,
    403: store403,
    404: shift404,
    500: server500,
  },
});

// ---------- Breaks ----------

registry.registerPath({
  method: "post",
  path: `${path}/breaks`,
  tags,
  summary: "Start a break",
  description: [
    OWNER_ONLY_RULE,
    "",
    "The shift becomes `on_break`. Until the break ends, the till cannot sell (4c answers `SHIFT_ON_BREAK`) and no cash movement or count can be recorded. The drawer stays assigned to the cashier.",
    "",
    "No `Idempotency-Key`: a retried start gets `409 SHIFT_ON_BREAK`.",
  ].join("\n"),
  security,
  request: {
    params: shiftParams,
    body: { required: true, content: { "application/json": { schema: startBreakSchema, example: { type: "prayer" } } } },
  },
  responses: {
    201: { description: "Break started; the shift as it is now.", content: json(successEnvelope("StartBreakResponse", ShiftDataSchema, "Break started successfully.", 201)) },
    400: validation400,
    401: TENANT_AUTH_401,
    403: store403,
    404: shift404,
    409: conflict([notRunning, "- `SHIFT_ON_BREAK`: a break is already running."], {
      message: "This shift is already on a break.",
      code: "SHIFT_ON_BREAK",
    }),
    500: server500,
  },
});

registry.registerPath({
  method: "post",
  path: `${path}/breaks/end`,
  tags,
  summary: "End the running break",
  description: [
    OWNER_ONLY_RULE,
    "",
    "Ends the running break (its `durationMinutes` is at least 1) and the shift is `open` again. No body.",
    "",
    "No `Idempotency-Key`: a retried end gets `409 SHIFT_NOT_ON_BREAK`.",
  ].join("\n"),
  security,
  request: { params: shiftParams },
  responses: {
    200: { description: "Break ended; the shift as it is now.", content: json(successEnvelope("EndBreakResponse", ShiftDataSchema, "Break ended successfully.")) },
    400: validation400,
    401: TENANT_AUTH_401,
    403: store403,
    404: shift404,
    409: conflict([notRunning, "- `SHIFT_NOT_ON_BREAK`: no break is running."], {
      message: "This shift is not on a break.",
      code: "SHIFT_NOT_ON_BREAK",
    }),
    500: server500,
  },
});

// ---------- Close ----------

registry.registerPath({
  method: "post",
  path: `${path}/close`,
  tags,
  summary: "Close a shift with the counted cash",
  description: [
    OWNER_RULE,
    "",
    "Records the closing count (`countedCash`, optionally note by note) and closes the shift. The response reveals `cash.expected`, `cash.variance` and `cash.varianceStatus` (against the store's `cashSettings.tolerance`, fixed at close). The register is free again and its `lastClosingCash` becomes `countedCash`.",
    "",
    "**Force close:** a manager with `shift:manage` can close another cashier's shift (one left open at the end of the day), entering the count they made. `closedBy` and `forceClosed: true` record it.",
    "",
    "A shift closed while `on_break` has its break ended at the same moment.",
    "",
    "**Close report:** the close also builds the shift's report in the same transaction; the closed shift's `reportId` points at it (GET .../shifts/{shiftId}/report).",
    "",
    "No `Idempotency-Key`: a retried close gets `409 SHIFT_CLOSED`; reload the shift to show the result.",
    "",
    MONEY,
  ].join("\n"),
  security,
  request: {
    params: shiftParams,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: closeShiftSchema,
          example: {
            countedCash: "182.500",
            count: [
              { value: "20.000", quantity: 8 },
              { value: "10.000", quantity: 2 },
              { value: "0.500", quantity: 5 },
            ],
          },
        },
      },
    },
  },
  responses: {
    200: { description: "Shift closed, with expected cash and variance.", content: json(successEnvelope("CloseShiftResponse", ShiftDataSchema, "Shift closed successfully.")) },
    400: errorResponse(
      "`VALIDATION_FAILED`: a schema rule, or `COUNT_TOTAL_MISMATCH`: the `count` lines do not add up to `countedCash`.",
      "The count adds up to 180.000, not the 182.500 entered.",
      400,
      "COUNT_TOTAL_MISMATCH",
      [{ field: "count", code: "COUNT_TOTAL_MISMATCH", meta: { countTotal: "180.000" } }]
    ),
    401: TENANT_AUTH_401,
    403: store403,
    404: shift404,
    409: conflict([notRunning], { message: "This shift is already closed.", code: "SHIFT_CLOSED" }),
    500: server500,
  },
});

// ---------- Cash drawer ----------

registry.registerPath({
  method: "post",
  path: `${path}/counts`,
  tags,
  summary: "Record a mid-shift cash count",
  description: [
    OWNER_RULE,
    "",
    "A spot check (kind `mid`). It is recorded on the shift and changes no figures: expected cash still comes from the float, sales and movements.",
    "",
    "The count keeps `expectedCash`, `variance` and `varianceStatus` as they were at that moment (against the store's tolerance then). **Blind:** while the shift runs they are null for a caller without `shift:read`; they show once the shift is closed.",
    "",
    "No `Idempotency-Key`: a duplicate count changes nothing.",
    "",
    MONEY,
  ].join("\n"),
  security,
  request: {
    params: shiftParams,
    body: { required: true, content: { "application/json": { schema: midCountSchema, example: { countedCash: "120.000" } } } },
  },
  responses: {
    201: { description: "Count recorded.", content: json(successEnvelope("MidCountResponse", CashCountDataSchema, "Cash count recorded successfully.", 201)) },
    400: errorResponse(
      "`VALIDATION_FAILED`, or `COUNT_TOTAL_MISMATCH`: the `count` lines do not add up to `countedCash`.",
      "The count adds up to 100.000, not the 120.000 entered.",
      400,
      "COUNT_TOTAL_MISMATCH"
    ),
    401: TENANT_AUTH_401,
    403: store403,
    404: shift404,
    409: conflict([notRunning, onBreak], { message: "This shift is on a break.", code: "SHIFT_ON_BREAK" }),
    500: server500,
  },
});

registry.registerPath({
  method: "post",
  path: `${path}/cash-movements`,
  tags,
  summary: "Record a pay-in, pay-out or drop",
  description: [
    OWNER_RULE,
    "",
    "Cash put into or taken out of the drawer other than by a sale: `pay_in` (change float, from the safe, a correction), `pay_out` (petty cash, a supplier, a refund outside the POS, staff) or `drop` (to the safe, a bank deposit). The reason must fit the type; `other` needs a `note`. Numbered `CM-00001` across the organization.",
    "",
    "**Final once saved.** A mistake is fixed with an opposite movement (a `pay_in` with reason `correction`).",
    "",
    "Rules on the server:",
    "- the shift must be `open` (not closed, not on a break);",
    "- a `pay_out` above the store's `cashSettings.payOutLimit` is refused (no limit when it is 0);",
    "- a `pay_out` or `drop` cannot take more cash than the drawer is expected to hold.",
    "",
    "The response carries the shift's figures after the movement (`drawerOverLimit` included). " + BLIND,
    "",
    IDEMPOTENCY,
    "",
    MONEY,
  ].join("\n"),
  security,
  request: {
    params: shiftParams,
    headers: idempotencyHeadersSchema,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: cashMovementSchema,
          example: { type: "pay_out", amount: "12.000", reason: "petty_cash", note: "Milk and sugar for the staff room.", reference: "PCV-0042" },
        },
      },
    },
  },
  responses: {
    201: {
      description: "Movement recorded.",
      headers: REPLAY_HEADERS,
      content: json(successEnvelope("CashMovementResponse", CashMovementDataSchema, "Cash movement recorded successfully.", 201)),
    },
    400: validation400,
    401: TENANT_AUTH_401,
    403: store403,
    404: shift404,
    409: idempotency409(
      [
        notRunning,
        onBreak,
        "- `PAY_OUT_LIMIT_EXCEEDED`: the pay-out is above the store's limit. `errors[0].meta`: `{ payOutLimit }`.",
        "- `INSUFFICIENT_DRAWER_CASH`: a pay-out or drop larger than the expected cash in the drawer. `errors[0].meta.available` is shown only to callers with `shift:read` (blind close).",
      ],
      {
        message: "A pay-out can be at most 25.000 at this store.",
        code: "PAY_OUT_LIMIT_EXCEEDED",
        errors: [{ field: "amount", code: "PAY_OUT_LIMIT_EXCEEDED", meta: { payOutLimit: "25.000" } }],
      }
    ),
    500: server500,
  },
});

// ---------- Across stores, and the Movements tab ----------

const LIST_VISIBILITY = [
  "**Who:** `sale:create` or `shift:read` at the store. **Without `shift:read`** there, only the caller's own shifts (and the movements on them) are listed, and `cashierId` / `variance` are ignored.",
].join("\n");
const ACROSS_STORES =
  "**Across stores:** covers every store the caller can access (all of them for an organization-wide role); a `storeId` the caller cannot access is `403`. In each store the visibility rule above applies on its own, so a user with `shift:read` in one store and only `sale:create` in another sees everything in the first and their own in the second. `from`/`to` are each store's local days.";

registry.registerPath({
  method: "get",
  path: `${API}/shifts`,
  tags,
  summary: "List shifts across stores (the \"All stores\" view)",
  description: [
    LIST_VISIBILITY,
    "",
    ACROSS_STORES,
    "",
    "The same filters, order and response as `GET /stores/{storeId}/shifts`, plus `storeId`. Each shift names its `store`.",
    "",
    BLIND,
  ].join("\n"),
  security,
  request: { query: listOrganizationShiftsQuerySchema },
  responses: {
    200: { description: "One page of shifts.", content: json(successEnvelope("OrganizationShiftListResponse", ShiftListDataSchema, "Shifts fetched successfully.")) },
    400: validation400,
    401: TENANT_AUTH_401,
    403: store403,
    500: server500,
  },
});

const movementListDescription = (acrossStores: boolean) =>
  [
    LIST_VISIBILITY,
    ...(acrossStores ? ["", ACROSS_STORES] : []),
    "",
    "Every pay-in, pay-out and drop, **newest first**, paginated: the Movements tab of Cash Management, so the frontend does not have to load shifts one by one. Each row names its store, register and the cashier whose drawer it belongs to (`recordedBy` may be a manager).",
    "",
    "`from`/`to` filter on the movement's `date` (the store's local day it was recorded).",
    ...(acrossStores ? [] : ["", "For every store at once, use `GET /cash-movements`."]),
  ].join("\n");

registry.registerPath({
  method: "get",
  path: `${API}/stores/{storeId}/cash-movements`,
  tags,
  summary: "List a store's cash movements (Movements tab)",
  description: movementListDescription(false),
  security,
  request: { params: storeIdParam, query: listCashMovementsQuerySchema },
  responses: {
    200: { description: "One page of movements.", content: json(successEnvelope("CashMovementListResponse", CashMovementListDataSchema, "Cash movements fetched successfully.")) },
    400: validation400,
    401: TENANT_AUTH_401,
    403: store403,
    404: errorResponse("The store does not exist in your organization. No `code`.", "Store not found.", 404),
    500: server500,
  },
});

registry.registerPath({
  method: "get",
  path: `${API}/cash-movements`,
  tags,
  summary: "List cash movements across stores",
  description: movementListDescription(true),
  security,
  request: { query: listOrganizationCashMovementsQuerySchema },
  responses: {
    200: { description: "One page of movements.", content: json(successEnvelope("OrganizationCashMovementListResponse", CashMovementListDataSchema, "Cash movements fetched successfully.")) },
    400: validation400,
    401: TENANT_AUTH_401,
    403: store403,
    500: server500,
  },
});

// ---------- Cashiers (4d-3) ----------

registry.registerPath({
  method: "get",
  path: `${API}/stores/{storeId}/cashiers`,
  tags,
  summary: "List a store's cashiers (for list filters)",
  description: [
    "**Who:** `sale:read` at the store. `user:read` is not needed.",
    "",
    "Everyone who has worked a shift at this store, with the name from their latest shift, A–Z. Every sale and return is on a shift, so this covers every `cashierId` the sale, return and shift lists can match, people who have left included. Not paged.",
  ].join("\n"),
  security,
  request: { params: storeIdParam },
  responses: {
    200: { description: "The cashiers.", content: json(successEnvelope("StoreCashierListResponse", StoreCashierListDataSchema, "Cashiers fetched successfully.")) },
    400: validation400,
    401: TENANT_AUTH_401,
    403: errorResponse("No access to the store, or no `sale:read` there.", "Access Denied: insufficient permissions.", 403),
    500: server500,
  },
});

registry.registerPath({
  method: "get",
  path: `${API}/cashiers`,
  tags,
  summary: "List cashiers across stores (for list filters)",
  description: [
    "**Who:** `sale:read` at any store. `user:read` is not needed.",
    "",
    "Everyone who has worked a shift at the stores where the caller holds `sale:read` (deactivated stores included), **each person once**, with the name from their latest shift there, A–Z. `storeId` narrows to one store and then needs `sale:read` there; the answer is the same as `GET /stores/{storeId}/cashiers`. Not paged.",
  ].join("\n"),
  security,
  request: { query: listOrganizationCashiersQuerySchema },
  responses: {
    200: { description: "The cashiers.", content: json(successEnvelope("OrganizationCashierListResponse", StoreCashierListDataSchema, "Cashiers fetched successfully.")) },
    400: validation400,
    401: TENANT_AUTH_401,
    403: errorResponse("No `sale:read` at any store, or with `storeId`, no access to that store or no `sale:read` there.", "Access Denied: insufficient permissions.", 403),
    500: server500,
  },
});
