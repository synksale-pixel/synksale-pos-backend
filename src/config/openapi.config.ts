/**
 * Purpose: Builds the final OpenAPI document from the shared registry.
 * Route documentation lives in src/docs/*.openapi.ts and is loaded through src/docs/index.ts.
 * Zod schemas in src/validators/ are the source of truth; re-running generation picks up changes.
 */
import { OpenApiGeneratorV3 } from "@asteasolutions/zod-to-openapi";
import { registry } from "./openapi.registry";
import { env } from "./env.config";
import "../docs"; // side effect: registers every documented route on the registry

// Keep in sync with package.json "version" (hardcoded to avoid resolveJsonModule/path issues in dist).
const API_DOC_VERSION = "1.0.0";

export { registry } from "./openapi.registry";

// Why two token types must be visible to the frontend dev: tenant and platform auth use
// different JWT secrets, so mixing them up produces confusing 401s.
const API_DESCRIPTION = [
  "# Welcome to the SynkSale POS API",
  "",
  "This API powers **SynkSale**, a point-of-sale (POS) system used by many businesses (called *organizations*). Each organization has its own staff, stores and data, kept fully separate from the others.",
  "",
  "Use this page to see every endpoint, try it out, and check what to send and what you get back.",
  "",
  "---",
  "",
  "## Quick start",
  "1. **Sign up** an organization with `POST /api/v1/auth/signup`. It starts as *pending*.",
  "2. A SynkSale **super admin approves** it. Until then, login is blocked (403).",
  "3. **Log in** with `POST /api/v1/auth/login`. You get an `accessToken` and a `refreshToken`.",
  "4. Click **Authorize** (top right) and paste the `accessToken`.",
  "5. Call any protected endpoint.",
  "",
  "## Two kinds of users",
  "",
  "| Who | Log in at | Token scheme | Used for |",
  "| --- | --- | --- | --- |",
  "| Organization users (owners, staff) | `POST /api/v1/auth/login` | `tenantBearerAuth` | every other endpoint except `/health` and the public sign-up, login and invite-accept calls |",
  "| SynkSale super admins | `POST /api/v1/platform/auth/login` | `platformBearerAuth` | `/platform/*` |",
  "",
  "These are separate systems. A token from one is rejected by the other with a **401**.",
  "",
  "## How to sign in",
  "Send the access token on every protected request:",
  "",
  "`Authorization: Bearer <accessToken>`",
  "",
  "| Token | Organization users | Super admins |",
  "| --- | --- | --- |",
  "| `accessToken` | 15 minutes | 10 minutes |",
  "| `refreshToken` | 7 days | 3 days |",
  "",
  "These are the defaults. Your server may be set differently.",
  "",
  "### When the access token expires",
  "- Call `POST /api/v1/auth/refresh` with your `refreshToken` (super admins: `POST /api/v1/platform/auth/refresh`).",
  "- You get a **new** `accessToken` and a **new** `refreshToken`.",
  "- Each refresh token works **only once**. Always save the new one and throw the old one away.",
  "- If an old, already-used refresh token is sent again, the API treats it as possible theft and **logs out every session** of that organization user. They must log in again. (This check is active for organization users.)",
  "- If refresh fails with 401, send the user back to the login screen.",
  "",
  "### Logging out",
  "- `POST /api/v1/auth/logout` ends this device's session.",
  "- `POST /api/v1/auth/logout-all` ends all sessions on all devices.",
  "",
  "## What responses look like",
  "",
  "Every response uses the same shape.",
  "",
  "**Success**",
  "```json",
  '{ "success": true, "statusCode": 200, "message": "Login successful", "data": { } }',
  "```",
  "",
  "**Error**",
  "```json",
  '{ "success": false, "statusCode": 400, "message": "Validation failed", "requestId": "...", "errors": [ ] }',
  "```",
  "",
  "`requestId` is also sent in the `X-Request-Id` header. Share it when you report a problem.",
  "",
  "Some errors also carry a stable `code` (for example `VALIDATION_FAILED`, `TAX_RATE_NAME_TAKEN`) to switch on instead of the message, and `errors` items may include `field`, `code` and `meta`. `code` is omitted when not set.",
  "",
  "## Money and currency",
  "- An organization trades in one currency. `GET /api/v1/organization` returns it with its `decimals` (BHD/KWD/OMR = 3, AED/QAR/SAR = 2); use them to format amounts.",
  "- Each store has a `countryCode` that must use the organization's currency.",
  "- Amounts are sent and returned as **decimal strings** (`\"4.500\"`), never numbers. Selling prices are VAT-inclusive when `settings.sales.pricesIncludeTax` is true (the default); cost prices are always VAT-exclusive.",
  "",
  "### Common status codes",
  "",
  "| Code | Meaning |",
  "| --- | --- |",
  "| 200 / 201 | It worked |",
  "| 400 | Something you sent is missing or invalid. See `errors` |",
  "| 401 | Not signed in, token expired, or wrong token type |",
  "| 403 | Signed in, but not allowed (missing permission, wrong store, or organization not approved) |",
  "| 404 | Not found |",
  "| 409 | Conflict, for example the email is already used |",
  "| 500 | Server problem |",
  "",
  "## Permissions and stores",
  "- Some endpoints need a **permission** (for example `user:invite`). It is shown in the endpoint's description. Without it you get a **403**, even with a valid token.",
  "- On store-based endpoints, the `storeId` must be a store the user is assigned to (unless they hold an organization-wide role). Otherwise you get a **403**. A malformed `storeId` gives **400**, and a store that does not exist in your organization gives **404**.",
  "- The product catalog is under `/api/v1/products` and `/api/v1/categories`: anyone holding `product:read` (in any role, including store-scoped cashiers) can read, search and scan-lookup; writes need an organization-scoped role plus `product:create`, `product:update` or `product:delete` (variant changes count as `product:update`; categories share the same permissions).",
  "- Organization settings are under `/api/v1/organization` (`organization:configure` to update) and tax rates under `/api/v1/tax-rates` (`tax:manage` to change; anyone signed in can read). The organization's currency cannot be changed once it has products, and a tax rate used by a product cannot be deleted (deactivate it instead).",
  "- Stores are managed under `/api/v1/stores/*`. A **deactivated** store is rejected (403) on store-scoped endpoints such as inviting staff, but stays reachable under `/stores/*` so it can be reactivated (activate/deactivate need an organization-wide role).",
  "- Super admins have full access.",
].join("\n");

export function generateOpenApiDocument() {
  const generator = new OpenApiGeneratorV3(registry.definitions);
  return generator.generateDocument({
    openapi: "3.0.3",
    info: {
      title: "SynkSale POS API",
      version: API_DOC_VERSION,
      description: API_DESCRIPTION,
    },
    // Paths already include the /api/<version> prefix (from API_VERSION) except /health, so use a root server.
    servers: [
      {
        url: "/",
        description: `Same host as this document. Versioned API prefix is /api/${env.API_VERSION}`,
      },
    ],
    // Order here is the order shown in Swagger UI (UI sorting is not enabled in app.ts).
    // Every operation's tag must match one of these names exactly.
    tags: [
      { name: "Health", description: "Check that the server is up and running." },
      { name: "Platform Super Admin Auth", description: "Sign-in and tokens for SynkSale super admins." },
      { name: "Organization Auth", description: "Sign up, log in, tokens and profile for organization users." },
      { name: "Platform Organization Review", description: "Super admins review, approve or reject new organizations." },
      { name: "Organization", description: "Read your organization's profile and currency, and update its legal name, TRN and settings (`organization:configure`)." },
      { name: "Stores", description: "Create and manage an organization's stores (locations)." },
      { name: "Tax Rates", description: "The organization's VAT rates used by products and documents. Anyone signed in can read; changes need `tax:manage` and an organization-scoped role." },
      { name: "Categories", description: "Organization-wide product categories, nested at most 2 levels (category → subcategory)." },
      { name: "Products", description: "The product catalog: single items, variant items (Size × Colour) and services, with barcode/SKU lookup." },
      { name: "Inventory", description: "Stock per store: levels, history (an append-only ledger), adjustments with set-to-counted mode, and transfers between stores. Weighted average cost." },
      { name: "Vendors", description: "The organization's suppliers (TRN, country, contacts, payment terms), shared by every store. Purchase orders, receipts, bills and returns reference them." },
      { name: "Purchase Orders", description: "What a store plans to buy from a vendor: drafts, issue, edit until goods arrive, cancel and close. Estimated VAT; POs never change stock (goods receipts do)." },
      { name: "Goods Receipts", description: "Goods that arrived at a store, against a purchase order or without one. The only purchase document that adds stock; final once posted." },
      { name: "Vendor Bills", description: "Vendor invoices: what the organization owes. Goods lines bill goods receipt lines (never more than was received); service lines need no receipt. Organization-level; posted on create, void to correct. Never change stock." },
      { name: "Vendor Payments", description: "Money paid to a vendor, split across its open bills. Partial payments allowed; no advances or overpayment in v1. Void to correct." },
      { name: "Vendor Returns", description: "Goods sent back to a vendor from one store, against goods receipt lines. Removes stock at average cost; final once posted. Returning goods that were already billed creates a debit note." },
      { name: "Debit Notes", description: "Credit from a vendor against one bill: created by a return of billed goods, or recorded for a price correction. Reduces the bill's balance; spare credit is applied to the vendor's other open bills. Organization-level." },
      { name: "Registers", description: "The tills of a store. A shift opens on a register (4b) and every sale records its register (4c). Every store starts with one." },
      { name: "Customers", description: "The organization's customers, shared by every store and found at the till by phone. A customer with a tax registration number gets a full tax invoice. Also their loyalty points: the account, balances and manual adjustments (earning and using points arrive with checkout)." },
      { name: "Till", description: "Store-scoped catalog reads for the POS: scan lookup and item browsing, with price, tax and stock at the store and never costs." },
      { name: "Shifts", description: "A cashier's session on one register: open with a float, breaks, close with a cash count (blind close). Selling needs an open shift. Also the cash drawer: pay-ins, pay-outs, drops and counts." },
      { name: "Sales", description: "Checkout: a sale rung up on the cashier's open shift, fully paid, priced and taxed by the server, numbered per store and fiscal year; Transaction History and reprints." },
      { name: "Sale Returns", description: "Returns and voids: credit notes against a sale, refunds to the original tender, stock and loyalty reversed, and manager approval at the till (also for discounts and price changes at checkout). Voids cancel a whole sale on its own open shift; returns and voids have their own lists." },
      { name: "Shift Reports", description: "The report each shift close produces: sales, refunds and cash, top sellers, a week-earlier comparison and the store's stock and purchase-order alerts, from a fixed template. In-app for everyone with `shift:read`, with read/unread." },
      { name: "Reports", description: "A store's daily (Z) report, the sales report over a date range (by day, hour, store, cashier and item), and the VAT / GST summary per tax registration number." },
      { name: "User Invites", description: "Invite staff to an organization and accept invitations." },
      { name: "Staff Management", description: "Read the staff roster and manage an existing user's roles, store assignments and access." },
      { name: "Roles", description: "Read the organization's roles and the permission catalog (needed to resolve a roleId), and create, rename, edit the permissions of, or delete an organization's custom roles (`role:manage`, organization-scoped role required for writes)." },
    ],
  });
}
