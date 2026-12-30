# SyncSale POS Backend - Development History & Architecture Log

This document tracks the initial setup phase, completed features, structural decisions, and configuration standards established in the codebase so far.

---

## 📅 Project Setup & Configuration

- **TypeScript Foundation:** Initialized typescript compiler using standard strict settings (`tsconfig.json`) targeting `ES2022` with CommonJS module generation.
- **Path Aliasing:** Configured `@/*` mapped to `src/*` to avoid deeply nested relative imports (e.g., `import X from "../../../utils"`).
- **Formatters and Linters:** Configured ESLint (`eslint.config.mts`) and Prettier (`.prettierrc`, `.prettierignore`) for codebase consistency.

---

## ⚙️ Environment Configuration (`src/config/env.config.ts`)

- **Strict Validation (Zod):** Implemented schema-based validation for all incoming `process.env` properties. The server will fail to startup and output detailed error logs if variables are missing or misconfigured.
- **Dynamic Loading:** Loads environment files based on the active `NODE_ENV`:
  - `test` ➡️ `.env.test.local`
  - `development` ➡️ `.env.development.local`
  - `production` ➡️ `.env`
- **Key Parameters Validated:**
  - `PORT`, `NODE_ENV` (Enforced enum: development/production/test)
  - `MONGO_URI` (Must be a valid URL format)
  - `JWT_ACCESS_SECRET` & `JWT_REFRESH_SECRET` (Strict minimum length of 32 characters enforced; must be different secrets)
  - `CORS_ORIGIN`, `API_VERSION`
  - Feature Flags (`FEATURE_MULTI_CURRENCY`, `FEATURE_ADVANCED_TAX_RULES`)
  - Logging level (`LOG_LEVEL`, `LOG_TO_FILE`)

---

## 🗄️ Database Layer (`src/config/db.config.ts` & `src/models/`)

- **Mongoose MongoDB Connection:**
  - Configured listeners on the connection pool (`connected`, `error`, `disconnected`).
  - Connection options tailored for POS environments: `autoIndex: false` in production (prevents latency spikes due to index rebuilds), `serverSelectionTimeoutMS: 5000` (fail fast if DB is down), and `socketTimeoutMS: 45000` (keeps sockets alive).
- **User Model (`src/models/user.model.ts`):**
  - **Roles Enum (`UserRole`):** Defines `SUPER_ADMIN`, `STORE_ADMIN`, `MANAGER`, `CASHIER`, `INVENTORY_MANAGER`, and `ACCOUNTANT`.
  - **PIN Password Format:** Custom Mongoose validation enforces numeric-only passwords (PIN style) for `SUPER_ADMIN` and `STORE_ADMIN` roles, while allowing standard passwords for cashiers/managers.
  - **Security Hooks:** Pre-save middleware automatically hashes passwords using `bcryptjs`.
  - **JWT Generation Instance Methods:**
    - `generateAccessToken()`: Encodes `id`, `email`, `role`, and `storeId` (for multi-tenant scoping if not SUPER_ADMIN).
    - `generateRefreshToken()`: Encodes user `id` for session renewal.
  - **Output Scoping:** Automatic JSON serialization transform strips sensitive fields like `password` and `__v` from results.

---

## 🪵 Structured Logging & Context Correlation

- **Correlation ID Middleware (`src/middleware/requestId.middleware.ts`):**
  - Generates or forwards a unique `X-Request-Id` UUID for each incoming request.
  - Stores this ID inside a Node `AsyncLocalStorage` context block (`src/utils/requestContext.ts`).
- **Winston Custom Logger (`src/config/logger.config.ts`):**
  - Reads active request contexts dynamically and injects the `requestId` into all Winston metadata logs.
  - **Development Mode:** Outputs human-readable, colorized terminal logs detailing timestamp, log level, request ID (if active), messages, and stack traces.
  - **Production Mode:** Outputs structured single-line JSON logs to feed aggregation tools (like Datadog/ELK).
  - **File Rotation Logging:** If `LOG_TO_FILE=true`, records `combined.log` (10MB limit) and `error.log` (5MB limit) in the local `/logs` directory, retaining the 5 most recent files.
- **Morgan HTTP Traffic Logger (`src/middleware/requestLogger.middleware.ts`):**
  - Intercepts incoming HTTP requests and pipes access descriptions (method, path, status code, response time) directly through Winston.

---

## 🛡️ Security & Route Architecture (`src/app.ts`)

- **HTTP Protection:** Embedded **Helmet** to block common injection vectors by configuring security headers.
- **CORS Config:** Configured dynamic origin mapping checking against the validated environment origins.
- **Payload Limits:** Restricted JSON and urlencoded body parsers to `10mb` max limits to prevent buffer overload DoS attacks.
- **Barrel Routing Structure:** Versioned endpoint management via `src/routes/v1/index.ts`.
- **Infrastructure Health Checks:** A non-versioned, lightweight `/health` route reporting uptime, environment, and system diagnostics for monitors/load balancers.

---

## ⚠️ Centralized Error Handling (`src/middleware/errorHandler.middleware.ts`)

- **Standardized Utilities (`src/utils/`):**
  - `ApiError`: Extends base Error to track HTTP status codes, validation errors, and custom messages.
  - `ApiResponse`: Utility for wrapping JSON payloads consistently (`statusCode`, `data`, `message`, `success`).
  - `asyncHandler`: Eliminates boilerplated `try/catch` wrappers around Express controllers.
- **Failsafe Global Handler:**
  - Catches route failures, JSON parsing crashes, mongoose cast/validation issues, and duplicate key errors.
  - Sanitizes stack trace information so development details are not leaked in production mode.

---

## 🔑 Dynamic RBAC & Multi-Tenancy Architecture

We transitioned the backend from basic static role enumerations to a **Dynamic RBAC (Role-Based Access Control) & Multi-Tenant SaaS** design. This allows tenants (Organizations) to define, configure, and modify their own roles and permissions dynamically without changing code.

### 1. Architecture & Design Decisions
- **Static Vocabulary:** Action permissions (e.g., `sale:create`, `product:delete`) are defined in code as a fixed permission catalog. Developers write checks against these keys.
- **Dynamic Configuration:** Roles are stored in the database. Their scopes and permissions arrays can be edited per organization dynamically.
- **Tenant Separation:** Core data isolation ensures data cannot leak between tenants (Organizations) and sub-tenants (Stores) automatically.

---

### 2. Component-by-Component Walkthrough

#### 📂 Part 1: The Permission Catalog (`permissions.catalog.ts`)
Defines the absolute vocabulary of actions inside the platform.
- **PermissionKey:** Union type of all valid system operations.
- **PermissionDefinition:** Structured catalog with category-scoped keys:
  - **Sales:** `sale:create`, `sale:void`, `sale:refund`
  - **Catalog:** `product:create`, `product:read`, `product:update`, `product:delete`
  - **Inventory:** `inventory:adjust`, `inventory:transfer`
  - **Reports:** `report:view_store`, `report:view_org`
  - **Admin:** `user:invite`, `user:manage_roles`, `role:manage`, `store:create`, `store:configure`, `organization:configure`
- **Type Guard:** `isValidPermission(key: string): key is PermissionKey` is exported to reject invalid permissions at the database validation layer.

#### 📂 Part 2: Database Models (with Tenant Scoping & Soft Delete)

- **Organization Model (`organization.model.ts`):**
  - Represents a corporate tenant.
  - Features a unique lowercase `slug` (indexed for subdomain routing), validation for `contactEmail`, tenant status control (`isActive`), and settings configuration (e.g., default currency, timezone).
- **Store Model (`store.model.ts`):**
  - Represents physical store locations under an Organization.
  - References `organizationId` and holds fields like `code` (e.g., `STR-001`), `address`, and `timezone`.
  - Implements a compound unique index on `{ organizationId: 1, code: 1 }` ensuring store codes are unique per organization, while letting different tenants reuse codes.
- **Role Model (`role.model.ts`):**
  - Stores dynamic permissions arrays.
  - References `organizationId` (nullable for platform-wide roles).
  - Scope options: `platform`, `organization`, or `store`.
  - Protects system defaults from deletion via `isSystemRole` flag.
  - Implements a compound unique index on `{ organizationId: 1, slug: 1 }` to guarantee unique roles within the tenant workspace.
- **User Model (`user.model.ts`):**
  - References `organizationId` with a scoped unique index on `{ organizationId: 1, email: 1 }` allowing users to reuse their emails across different organizations.
  - Keeps credentials secure by marking `passwordHash` as `select: false`.
  - Maps to an organization role (`orgRoleId`) and an array of store-specific roles (`storeAccess: Array<{ storeId, roleId }>`).
  - Stores SHA-256 hashes of `refreshTokens` (with IP & UserAgent) to secure refresh flows at rest.
  - Includes a platform operator flag `isSuperAdmin` to bypass RBAC checks entirely.

#### 📂 Part 3: Tenant Scoping & Soft Delete Plugin (`tenantScope.plugin.ts`)
Serves as an automatic defense-in-depth isolation boundary at the database driver level.
- **Auto-Injection:** Injects `isDelete`, `organizationId`, and `storeId` schema paths dynamically.
- **Scoping Hooks:** Intercepts Mongoose query methods (like `find`, `findOne`, `countDocuments`, `update`, `delete`).
- **Context Enforcer:** Reads tenant IDs from `AsyncLocalStorage` and automatically overlays them on active queries.
- **Soft Delete filter:** Automatically appends `{ isDelete: { $ne: true } }` unless explicitly overridden.
- **Migration/Seed Bypass:** Disables filters gracefully if request context is unavailable (e.g., during startup seed runs).

#### 📂 Part 4: Token Authentication Service (`auth.service.ts`)
- **generateAccessToken(payload):** Signs short-lived access JWTs containing `userId`, `organizationId`, and `isSuperAdmin`.
- **generateRefreshToken():** Generates cryptographically secure, opaque random tokens, returning the raw token to the client and storing a secure SHA-256 hash in the database.
- **verifyAccessToken(token):** Verifies access token signatures and throws standard 401 `ApiError` instances on expired or malformed tokens.

#### 📂 Part 5: Effective Permissions Resolution (`permission.service.ts`)
- **getEffectivePermissions(user, storeId):** Computes the union of org-level permissions and active store-level permissions based on request context. Returns `['*']` for Super Admins.
- **canGrantRole(grantorPerms, grantorScope, targetRole):** Prevents privilege escalation. Grantors cannot create or assign roles with higher scopes, or assign permissions they do not possess.

#### 📂 Part 6: Authorization Middleware Chain (`rbac.middleware.ts`)
- **authenticate:** Resolves `Authorization` headers, verifies access, and binds `userId`/`organizationId` in AsyncLocalStorage.
- **scopeToStore:** Resolves `storeId` from parameters, body, or query. Verifies user access, then injects `storeId` into the active context.
- **authorize(permission):** Evaluates dynamic permissions against the current user/store context, checking for either exact permission key matches or the wildcard (`*`) bypass.

#### 📂 Part 7: Default Roles Provisioning (`roleSeed.service.ts`)
Seeds default templates automatically on tenant creation:
- `org_admin`: All organization and store-level scopes.
- `store_manager`: Sales, inventory adjustment, and catalog management.
- `cashier`: Basic checkout (`sale:create`, `product:read`, `report:view_store`).
- `accountant`: Organizational finances (`report:view_org`, `sale:refund`).
- `inventory_clerk`: Catalog reading and inventory adjustments.

---

### 3. How Multi-Tenant Context Flows
The sequence diagram below displays how the authentication, context bindings, and database drivers interact when a request is made:

```mermaid
sequenceDiagram
    autonumber
    actor Client
    participant Router as Express Router
    participant AuthMW as authenticate MW
    participant StoreMW as scopeToStore MW
    participant AuthzMW as authorize MW
    participant DB as MongoDB (Mongoose)

    Client->>Router: GET /api/v1/sales?storeId=STORE_123 (Header: Bearer Token)
    Note over Router: Context initialized with RequestId
    Router->>AuthMW: Execute
    AuthMW->>DB: Fetch User & populate role
    DB-->>AuthMW: User document
    Note over AuthMW: Injects userId & orgId into RequestContext
    AuthMW->>StoreMW: next()
    StoreMW->>StoreMW: Check if User has access to STORE_123
    Note over StoreMW: Injects storeId into RequestContext
    StoreMW->>AuthzMW: next()
    Note over AuthzMW: Resolve effective permissions
    Note over AuthzMW: Check if 'sale:create' is in permissions list
    AuthzMW->>Router: next() (Controller runs)
    Router->>DB: Store.find() / Sale.find()
    Note over DB: tenantScopePlugin intercepts query filter<br/>Injects { organizationId: ORG_ID, storeId: STORE_123, isDelete: false }
    DB-->>Router: Isolated tenant documents
    Router-->>Client: 200 OK (ApiResponse)
```

---

### 4. Linting and Type Safety Adjustments
We eliminated the use of the `any` keyword in the implementation by:
1. **Namespace Merging (`types/express.d.ts`):** Extended the Express Request interface to merge type-safe `user?: UserDocument` and context keys.
2. **Error Narrowing:** Refactored catches to type-check `error instanceof Error` before accessing properties.
3. **Mongoose Populated Casts:** Handled populated schema fields using safe narrowing checks (e.g., `'scope' in orgRole` property guard) instead of casting as `any`.

---

## 👑 Platform-Level Super Admin Authentication System

We implemented a secure, end-to-end Super Admin Authentication System designed to manage platform-level administrators separately from tenant-level users (like managers, cashiers, and org admins). This guarantees platform operators can manage the system globally without contaminating multi-tenant data boundaries.

### 1. Database Schema & Data Layer Security (`src/models/user.model.ts`)
We established strict boundary layers directly in the database:
- **Conditional Organization Scoping:** Super Admins span all organizations. We updated the `IUser` interface to support a `null` `organizationId` and configured a conditional validation function in Mongoose:
  ```typescript
  organizationId: {
    type: Schema.Types.ObjectId,
    ref: "Organization",
    required: function (this: any) {
      return !this.isSuperAdmin; // Only required for tenant accounts
    }
  }
  ```
- **Tenant Exclusivity Hook (Defense-in-Depth):** Added a schema-level `pre("validate")` hook that rejects saving user documents if both `isSuperAdmin: true` and `organizationId` are present. This prevents tenant-to-platform privilege escalation.
- **Partial Compound Indexing Strategy:**
  - MongoDB's default compound unique index on `{ organizationId: 1, email: 1 }` fails when multiple users have a `null` organizationId (since only one document can have a null value).
  - Reconfigured this to a partial index: `{ organizationId: 1, email: 1 }` filtered to `{ organizationId: { $gt: null } }`. This ignores platform accounts.
  - Added a second partial index: `{ email: 1 }` filtered to `{ isSuperAdmin: true }` to ensure all Super Admin email addresses are globally unique across the platform.

---

### 2. Strong Cryptographic Boundaries (JWT & Secrets)
To prevent cross-tenant key-compromise attacks (where a compromised tenant key might be used to sign a platform token), configurations are strictly isolated in `src/config/env.config.ts`:
- **Isolate JWT Platform Secret:** Signs and verifies Super Admin tokens exclusively using `JWT_PLATFORM_SECRET`. We added strict refinements checking that this platform secret does not match the tenant access or refresh secrets.
- **Tighter Expiry Configurations:** Platform tokens carry higher privilege, requiring shorter lifetimes:
  - Access Token expiry: `10m` (vs tenant `15m`).
  - Refresh Token expiry: `3d` (vs tenant `7d`).
- **Audience Claim Guard:** Super Admin access tokens are signed with the audience claim `{ aud: 'platform' }`. The platform verifier strictly asserts `aud === 'platform'`, ensuring tenant JWTs are rejected on platform routes.

---

### 3. Factorization of Shared Cryptography (`src/utils/token.util.ts`)
To keep our code DRY (Don't Repeat Yourself), we extracted cryptographic and helper logic from the existing tenant service into a unified utility file:
- `generateOpaqueToken()`: Generates a 40-byte hex-random plaintext token and returns both the plain string (for the client) and its SHA-256 hashed representation (for database storage).
- `hashToken()`: Reusable helper for SHA-256 token hashing.
- `getExpiryDate()`: Parses human-friendly time periods (e.g. `3d`, `10m`) into native JavaScript Date objects.
- Refactored the original `auth.service.ts` to consume these shared utilities, ensuring clean and reusable patterns.

---

### 4. Platform Authentication Middleware (`src/middleware/platformAuth.middleware.ts`)
Created a dedicated middleware for Super Admin authentication that operates in complete isolation from the tenant RBAC:
- Extracts and verifies bearer tokens using the platform secret (`JWT_PLATFORM_SECRET`).
- Re-validates the database state (`isSuperAdmin === true` and `isActive === true`) to catch real-time account deactivations.
- Binds user details to the request (`req.user`) and registers `userId` in the thread-safe `AsyncLocalStorage` Request Context.

---

### 5. Platform Controller, Validation & Routes
Built the controller layer (`src/controllers/platformAuth.controller.ts`) to manage authentication endpoints:
- **Anti-User Enumeration Login:** If a login fails, the controller catches the failure, logs the detailed breakdown internally via Winston, and returns a generic `401 Invalid credentials` to the client. This prevents attackers from finding valid admin emails by analyzing response differences.
- **Refresh Token Rotation (RTR):** Enforces single-use refresh tokens. When a session is refreshed, the old refresh token is revoked and a new pair is issued. Contains code documentation detailing how to handle token reuse attacks (terminating all active sessions if a previously-used token is presented again).
- **Logout Mechanics:** Supports logging out of a single device (by matching and removing the hashed token) or purging the entire `refreshTokens` subdocument array to log out of all devices.
- **Namespaced API:** Mounted the routes under `/api/v1/platform/auth/...` so it is isolated and clearly identifiable in routing trees.

---

### 6. CLI-Only Seeding Pathway (`src/scripts/seedSuperAdmin.ts`)
To enforce that Super Admin accounts are never created via public HTTP endpoints, we built a secure database initialization CLI script:
- Invoked via `npm run seed:super-admin`.
- Parses arguments (`--email`, `--password`), checks environment variables as a fallback, and uses interactive terminal prompting if variables are missing.
- Runs input checks against Zod schemas and saves the new administrator document directly to the database.

---

### 7. End-to-End Verification
- **Compilation & Formatting Check:** Ensured strict type compliance and verified linting rules.
- **Integration Test Suite (`testSuperAdminAuth.ts`):** Built a self-contained integration test environment starting a mock server on port `3999`. Runs 7 test cases covering:
  1. Successful Super Admin Login
  2. Input Validation Failure (Invalid email)
  3. Incorrect Password Attempt
  4. Access Token verification (Audience guard validation)
  5. Session Refresh rotation and RTR
  6. Logout (Session invalidation)
  7. Tenant Token rejection on Platform route
  All tests pass successfully.

---

## 🏢 Tenant Onboarding, User Invitations & Transactional Signup

We implemented a robust and secure **Multi-Tenant Onboarding System** featuring atomic organization signups, invite-based user registration with strict privilege escalations control, and safe transactional database operations.

### 1. Database Schema & Model Enhancements (`src/models/user.model.ts`)
To accommodate an invitation flow without violating schema constraints (since invited users do not have a password or active status at the time of creation), we updated the User schema:
- **Invitation Tracking Fields:**
  - `inviteToken`: Hashed (SHA-256) opaque token, marked `select: false` to prevent accidental database leakage.
  - `inviteTokenExpiresAt`: Timestamp representing invite validity.
  - `inviteStatus`: Enum with values `'pending'` | `'accepted'`, defaulting to `'accepted'` (since self-registering organization admins are immediately active and accepted).
- **Conditional Password Requirement:** Modified the `passwordHash` field to be required only when the invitation is accepted:
  ```typescript
  passwordHash: {
    type: String,
    required: function (this: any) {
      return this.inviteStatus !== "pending";
    },
    select: false,
  }
  ```
- **Safe Password Comparison:** Refactored the `comparePassword()` instance method to return `false` gracefully if the user has no password set (e.g. pending invited users) rather than raising internal server exceptions:
  ```typescript
  userSchema.methods.comparePassword = async function (candidatePassword: string): Promise<boolean> {
    if (!this.isSelected("passwordHash")) {
      throw new Error("Password hash not loaded. Please select passwordHash...");
    }
    if (!this.passwordHash) {
      return false; // Safely return false if user has no password set (e.g., pending invitee)
    }
    return bcrypt.compare(candidatePassword, this.passwordHash);
  };
  ```

---

### 2. Transactional Tenant Onboarding (`src/services/organizationSignup.service.ts`)
Signing up a new tenant involves modifying multiple Mongoose collections (`organizations`, `roles`, and `users`). To prevent orphaned records in case of partial failures, we implemented these steps inside a **Mongoose session transaction**:
- **Slugification & Collision Handler:** Automatically generates a clean, lowercase URL slug from the organization name. If a collision is detected in the database, a fallback loop appends a 4-character random alphanumeric suffix and retries up to 10 times.
- **Transactional Role Seeding:** Integrated `seedDefaultRolesForOrganization` inside the session context, ensuring the default tenant roles (such as `org_admin`, `store_manager`, `cashier`) are provisioned within the transactional boundary.
- **Immediate Admin Bindings:** Binds the initial tenant user to the newly seeded `org_admin` role.
- **Atomic Operations:** If any database write fails during role seeding, user creation, or organization creation, the transaction rolls back, keeping the database in a clean state. On success, the transaction commits. *(Superseded: signup no longer issues tokens. The organization is created as `pending` and must be approved by a Super Admin; see "Gated Organization Onboarding" below.)*

---

### 3. Invite-based User Onboarding (`src/services/userInvite.service.ts`)
Manages the lifecycle of user invitations and prevents privilege escalations:
- **Enforcing the Privilege Ceiling:** Before creating an invite, the system verifies that the inviter's scope rank and permission keys are superior to or equal to the target role. A user with `store_manager` privileges cannot invite an `org_admin`, nor can any user assign a role that possesses permissions they do not have themselves.
- **Hashed Opaque Invitations:** Reuses the opaque token design. A cryptographically secure 40-byte plaintext hex token is generated for the email URL, while the SHA-256 hash is stored in the database.
- **Scope Scoping Assignment:**
  - For `'organization'` scoped roles, the role ID is assigned directly to `orgRoleId`.
  - For `'store'` scoped roles, the configuration pushes a binding into the `storeAccess` array (validating that `storeId` is provided).
- **Auto-Login on Accept:** When accepting an invitation, the token is verified, the user sets their password (triggering Mongoose's pre-save hashing hook), the account status turns active, and the invite status becomes `'accepted'`. The system immediately returns the access and refresh tokens.

---

### 4. Controller & Route Configurations
- **Anti-Enumeration Login:** Refactored tenant auth login endpoints. If the slug, email, or password comparison fails, the system responds with a generic `401 Invalid credentials` to block brute-force scanners from mapping active accounts. Status checks (e.g. `isActive`) are executed only after password validation.
- **Dynamic Permission Resolution (`/me`):** Built the `/me` routing endpoint. It resolves the user's active permissions context. If a `storeId` query parameter is passed, the service aggregates the user's store-specific permissions (e.g., cashier operations) alongside their organization-wide permissions.

---

### 5. Strict TypeScript & ESLint Compliance
Refactored operations to ensure clean compilations without bypassing type checks:
- **Eliminated Explicit Any:** Cleaned up type assertions, typing request payloads with strict interfaces.
- **ES6 Object Destructuring over Delete Operands:** The JavaScript `delete` operator is unsafe and discouraged in strict TypeScript setups. Instead, we sanitize database documents using object destructuring:
  ```typescript
  const { passwordHash: _passwordHash, refreshTokens: _refreshTokens, ...userResponse } = user.toObject();
  ```
  Unused outputs are prefixed with an underscore (`_`), complying with the ESLint rules for unused variables.

---

### 6. Programmatic Verification (`src/scripts/verifyTenantFlow.ts`)
We created a verification script in the development environment to prove the integrity of the onboarding systems:
- Verifies that organization signups are fully atomic and yield valid auth tokens.
- Asserts that invitations register users with `isActive: false` and no passwords.
- Validates that accepting the invite activates the account, registers the password hash, and logs the user in.
- Asserts that a `store_manager` trying to invite an `org_admin` is intercepted and throws a `403 Access Denied` error.

---

## 🚦 Gated Organization Onboarding (Sales-Assisted Approval)

Organization signup no longer grants immediate access. New organizations are created as `pending` and can only authenticate after a Super Admin approves them.

### 1. Signup Request (`POST /api/v1/auth/signup`)
- **Body:** `organizationName`, `contactPhone` (required), `contactEmail` (optional), `adminFirstName`, `adminLastName`, `adminEmail`, `adminPassword`.
- **`contactPhone`:** New required field on the Organization model. Accepts 7-20 characters: optional leading `+`, digits, spaces, `-` and `()`.
- **`contactEmail`:** Optional. When omitted, it falls back to `adminEmail`.
- **No tokens issued:** The response is `201` with `{ organization: { id, name, slug, approvalStatus } }`.

### 2. Duplicate Application Protection (`organizationSignup.service.ts`)
Duplicates are keyed on `adminEmail` (names collide between unrelated businesses):
- **Pre-check:** Rejects with `409` if the admin email belongs to a user in an organization that is `pending` or `approved`. Rejected and soft-deleted organizations are ignored.
- **Database-level guarantee:** `applicantEmail` (denormalized copy of the admin email) has a partial unique index limited to `approvalStatus: "pending"`, so two simultaneous signups cannot both pass the pre-check. A duplicate-key error maps to `409`.
- **Transient conflict retry:** The public `signupOrganization` wraps the transactional `signupOrganizationOnce` and retries up to 4 times on `TransientTransactionError`.

### 3. Approval State on the Organization Model
- `approvalStatus`: `pending` (default) | `approved` | `rejected`, orthogonal to `isActive` (which still means post-approval suspension).
- Audit fields: `approvedBy`, `approvedAt`, `rejectedBy`, `rejectedAt`, `rejectionReason`.
- Roles are seeded at signup (not approval), so pending and rejected organizations already have their default roles.

### 4. Super Admin Review API (`/api/v1/platform/organizations`, Super Admin token required)
Files: `platformOrganization.routes.ts`, `.controller.ts`, `.service.ts`, `platformOrganization.validator.ts`.

| Endpoint | Behavior |
|---|---|
| `GET /` | Paginated list, optional `?status=`, `page`, `limit` (max 100) |
| `GET /:id` | Full detail of one application |
| `POST /:id/approve` | Optional body `{ slug }` to correct the slug. `400` if already approved. `409` if the same applicant has another pending/approved organization or the slug is taken. Clears prior rejection fields. |
| `POST /:id/reject` | Body `{ reason }` (5-500 chars). Only `pending` organizations can be rejected (atomic conditional update); otherwise `400`. Use `isActive` to suspend a live organization. |

Approve and reject are logged through Winston. TODO: dedicated audit log collection and applicant email notification.

### 5. Login Enforcement (`tenantAuth.controller.ts`)
After the password is verified (to preserve anti-enumeration), login returns `403` for `pending` ("still pending review"), `rejected` ("not approved"), suspended organizations and deactivated users. Per the review notes in the reject service, `authenticate` also re-checks `approvalStatus` on each request.

### 6. Flow Summary
```
signup -> pending --approve--> approved --(isActive=false)--> suspended
             |
             +--reject--> rejected --approve (re-review)--> approved
```

### 7. Known Gaps / Next Steps
- No re-apply path for rejected organizations (the applicant can sign up again; a dedicated flow is planned).
- No applicant notification (needs an email service), so the Super Admin must communicate the slug and decision out of band.
- No immutable audit log collection.

### 8. Token Lifetimes (for reference)
| Token | Tenant users | Super Admin |
|---|---|---|
| Access | 15m (`JWT_ACCESS_EXPIRY`) | 10m (`JWT_PLATFORM_ACCESS_EXPIRY`) |
| Refresh (rotating) | 7d (`JWT_REFRESH_EXPIRY`) | 3d (`JWT_PLATFORM_REFRESH_EXPIRY`) |

---

## 👥 Staff Management (Phase 0 + Phase 1)

Before this work an organization admin could create Store B but had no way to staff it: the only
endpoints under `/users` were "send invite" and "accept invite". There was no way to list staff,
assign an existing employee to another store, change anyone's role, or — critically — **turn off
a departing employee**. `user.isActive` was enforced in `authenticate` and on refresh, but nothing
in the API could ever set it to `false`.

Identity was settled before the POS domain deliberately: sales and inventory records will carry
`createdBy`/`storeId`, and once a ledger references users the assignment model is expensive to
change.

### Phase 0 — Foundations

**1. New permissions (`permissions.catalog.ts`)**
`user:read` (view the roster) and `user:manage` (activate/deactivate). Reusing `user:invite` as
the gate for reading staff would have been semantic drift. `user:invite` and `user:read` are now
`minScope: "store"`, and `store_manager` holds both: a store manager hiring a cashier for their
own store is normal retail, and the privilege ceiling still stops them granting anything above
themselves.

**2. System role reconcile (`syncSystemRolePermissions`)**
`seedDefaultRolesForOrganization` is idempotent *by slug* — an existing role is skipped entirely,
permissions untouched. So adding a catalog key never reached organizations seeded earlier, and
their `org_admin` would silently 403 on any endpoint guarding the new key. The reconcile unions in
missing template permissions and is **additive, never subtractive**, so an organization's own
customizations survive. Run `npm run sync:system-roles` after every catalog change.

**3. Tenant scoping on `User` and `Role`**
Neither model used `tenantScopePlugin`; every user query was hand-written with an explicit
`organizationId` filter. With `GET /users/:userId` added, one forgotten `User.findById` would have
been a cross-tenant read of another organization's employee record. The plugin adds no fields
here (both schemas already define `organizationId` and `isDelete`) — only the pre-query hooks.
Safe for the unauthenticated paths: login, refresh, accept-invite and platform auth all run with
no organization in the request context, and `authenticate` sets the context only *after* its own
lookup. Services still pass `organizationId` explicitly; the plugin is the backstop.

**4. `canManageUser` (`permission.service.ts`)**
`canGrantRole` answers "may you hand out this role" — it inspects only the role being assigned, so
on its own it would let a store manager with `user:manage_roles` deactivate the organization admin
(deactivation assigns no role). `canManageUser` adds the missing half: the actor must already hold
every privilege the target holds, across their organization role **and** every store role.

**5. `storeAccess` integrity**
Nothing stopped two entries for the same store, and `getEffectivePermissions` resolves a store
role with `Array.prototype.find` — so whether someone was a cashier or a manager depended on array
insertion order. A `pre("validate")` hook now enforces one role per store. Added the two indexes
the new queries need: `{ organizationId, "storeAccess.storeId" }` and `{ organizationId, orgRoleId }`.

### Phase 1 — The staffing surface

`userInvite.routes.ts` was merged into `user.routes.ts`: two routers on `/users` with overlapping
path shapes (`/invite` vs `/:userId`) is a footgun. `POST /users/accept-invite` stays public by
being registered before the router-level `authenticate`.

| Endpoint | Gate |
|---|---|
| `GET /users` | `user:read` (any scope) |
| `GET /users/:userId` | `user:read` (any scope) |
| `PATCH /users/:userId/org-role` | organization role + `user:manage_roles` |
| `POST /users/:userId/store-access` | `scopeToStore` + `user:manage_roles` |
| `PATCH /users/:userId/store-access/:storeId` | `scopeToStoreAllowInactive` + `user:manage_roles` |
| `DELETE /users/:userId/store-access/:storeId` | `scopeToStoreAllowInactive` + `user:manage_roles` |
| `PATCH /users/:userId/deactivate` \| `/activate` | organization role + `user:manage` |
| `POST /users/:userId/invite/resend` | `user:invite` (any scope) |
| `DELETE /users/:userId/invite` | `user:invite` (any scope) |
| `GET /roles`, `GET /roles/permissions` | `user:read` (any scope) |

**`GET /roles` was a blocker for a feature already shipped.** `POST /users/invite` requires a
`roleId` and nothing exposed one, so the invite endpoint was not callable from a client. Each
organization gets its own copy of the default roles at signup, so role IDs differ per tenant and
must not be hard-coded. It is gated on `user:read` rather than `user:manage_roles` because anyone
who can invite staff needs to resolve a role ID.

**`authorizeAnyScope` (`rbac.middleware.ts`).** `authorize` only consults a store role when a
`storeId` is in context, which is correct for store-scoped actions but makes store-agnostic routes
unreachable for a store manager: on `GET /users` their organization role is empty, so they were
rejected before the service ran. `authorizeAnyScope` resolves the permission across every store
the caller works at — it answers "may you do this somewhere", so every endpoint using it narrows
the result itself. The same fix applies inside `loadManageableTarget`, which evaluates the actor
across all their stores when the action names no specific store.

**Visibility.** Mirrors `listStores`: organization-scoped roles see the whole roster; store-scoped
staff see only users who share one of their stores. A user the caller cannot see is reported as
**404, not 403**, so the endpoints cannot be used to probe who exists. The rule (`canSeeUser`) is
applied to reads *and* mutations, so a store manager cannot resend or revoke an invite for an
invitee at another store.

**Guards on modification.**
- *Self-protection*: you cannot change your own organization role or deactivate yourself (400).
  Not philosophy — it is the easy path to an organization with zero admins that only a DB shell
  can fix.
- *Last administrator*: refuses (409) to leave the organization with no active admin. The count
  and the update share one transaction, so two concurrent demotions cannot both pass a stale read.
  **Note:** with the current permission set this is defense-in-depth rather than a reachable path —
  any actor allowed to call these endpoints is themselves an active administrator and so is
  counted. It becomes reachable as soon as custom roles (Phase 2) can separate `user:manage` from
  `user:manage_roles`.
- *Inactive stores*: granting access is refused; revoking is always allowed. A closed store must
  never trap its employees. `setStoreActive` still leaves `storeAccess` intact, so reactivation
  restores access as it was.
- *No session invalidation on role change*: `generateAccessToken` deliberately omits permissions
  and `authorize` resolves fresh from the database per request, so role changes take effect on the
  next call. Deactivation additionally clears `refreshTokens`.

**Delete policy.** Accepted users are **never** deleted, only deactivated — sales history will
reference them. Pending invitees **are** hard-deleted on revoke: they have never logged in,
nothing references them, and the unique index on `{ organizationId, email }` does not exclude
soft-deleted rows, so a soft delete would keep the address occupied and a re-invite would 409.

### Audit log

`AuditLog` (org-scoped) plus `recordAudit()`, called from every privileged mutation as it was
written rather than retrofitted later. Records role changes, store-access changes,
activation/deactivation and the invite lifecycle — not reads, and not sales, which are their own
ledger. An audit write never fails the request: losing a row is bad, but rolling back a completed
role change because the audit insert failed is worse.

### Invite token exposure

`inviteUser` returned the plaintext token in the API response. With resend and revoke added, that
multiplies how many plaintext tokens travel through response logs and browser devtools.
`buildInviteDelivery` now returns the token **only outside production**; in production the response
carries `delivery: "email_pending"` and omits `inviteToken`/`inviteLink`.

**This makes production invites undeliverable until an email service is wired up — deliberately.**
It is the remaining blocker before onboarding a real customer.

### Incidental fixes

- **`npm run build` was broken on `develop`.** `tsconfig.json` set `"ignoreDeprecations": "6.0"`,
  which the installed TypeScript 5.9.3 rejects (`TS5103`). Changed to `"5.0"`; the project now
  compiles clean.
- **Pagination consolidated** into `resolvePaging`/`buildPaginationMeta` (`utils/pagination.ts`)
  and a shared `PaginationSchema`. The same block had been hand-rolled in the store and platform
  organization services and was about to become a third copy.
- **`resolveOrganizationId`** extracted to `utils/requestOrganization.ts`; the store and invite
  controllers each had their own copy of the same "organizationId is populated, read its `_id`"
  logic.

### Known gaps / next steps

- No email service, so production invites cannot be delivered (see above).
- No role CRUD yet (`role:manage`): `GET /roles` and `GET /roles/permissions` are read-only.
  When it lands, block deleting a role still assigned to any user — a soft-deleted role makes
  `getEffectivePermissions` return nothing for that store, which fails closed but silently.
- `minScope` in the permission catalog is still advisory: nothing validates that a store-scoped
  role cannot hold `organization:configure`. Enforce it in role creation, or drop the field.
- Store managers can invite new staff to their own store but cannot assign an *existing* employee
  to it (`user:manage_roles` is organization-level). Intentional for now — reassignment is a
  cross-store action — but worth revisiting.

---

## 🎭 Role Management (Phase 2)

`GET /roles` shipped read-only in Phase 1, so an organization was stuck with the five roles
seeded at signup. This adds custom roles: a shop can define "Shift Supervisor" (till and refunds,
no inventory) without waiting on a code change.

### Endpoints

| Method | Path | Gate |
|---|---|---|
| `POST` | `/api/v1/roles` | organization role + `role:manage` |
| `GET` | `/api/v1/roles/:roleId` | `user:read` (any scope) |
| `PATCH` | `/api/v1/roles/:roleId` | organization role + `role:manage` |
| `DELETE` | `/api/v1/roles/:roleId` | organization role + `role:manage` |

Reads stay on `user:read` because anyone who can invite staff needs to resolve a `roleId`, and
store managers hold `user:invite` without `role:manage`. Writes are organization-level: what
permissions exist in the organization is not a per-store decision.

`GET /roles` and `GET /roles/:roleId` now return **`usageCount`** — how many users hold the role —
so a client can warn before a delete that would be refused. It is one grouped aggregation for the
whole page, not a query per role, and a user holding the same role at several stores counts once.

### The two ceilings

**Creating**: `canGrantRole` — you cannot mint a role whose scope or permissions exceed your own.
This is what stops role management being an escalation hole.

**Modifying and deleting**: `canModifyRole`, new in this phase. `canGrantRole` inspects only the
permissions being *set*, so on its own a limited administrator could edit `org_admin` and strip it
to nothing, or quietly repoint a role other people hold. The actor must dominate the role **as it
stands today** as well as the state they are moving it to. Same shape as `canManageUser` from
Phase 0, applied to a role instead of a user.

### What is immutable, and why

- **`slug`** is derived from `name` (`"Shift Supervisor"` → `shift_supervisor`, numeric suffix on
  collision) and never accepted from a client. It is the key `syncSystemRolePermissions` matches
  templates on, so a client-chosen slug could collide with a system role's.
- **`scope`** is fixed at creation. Flipping a store role to organization scope would instantly
  grant organization-wide powers to everyone already holding it — a silent mass escalation with
  no record of who gained what.
- **A built-in role's permissions** cannot be changed (renaming is fine). The reconcile re-adds
  template permissions additively, so an edit here would be silently undone the next time the
  catalog grows. Organizations needing a different set create a custom role.

### Deleting

Refused with 409 while any user still holds the role. A soft-deleted role is filtered out by the
`Role` pre-query hook, so `getEffectivePermissions` resolves it to `null` and its holders silently
end up with zero permissions at that store — it fails closed, which is right, but it is invisible
to the administrator and undebuggable for the user. The count runs inside the same transaction as
the delete so a concurrent assignment cannot slip through.

The delete is soft, so audit entries can still resolve the role's name.

### `minScope` is no longer decorative

It had exactly one consumer since day one — the `org_admin` filter in `roleSeed.service.ts`.
Now a role may only hold permissions at or below its own scope: an organization role can grant
`sale:create`, but a store role cannot grant `report:view_org`. Enforced in the service for a
precise message and repeated as a `pre("validate")` hook on the model so no path bypasses it.

None of the five seeded roles violate it, so no migration was needed — but it **did** catch a
fixture in `store.test.ts` that built a *store*-scoped role holding `store:create` (minScope
`organization`). The assertion it supported — that the ceiling rejects an over-privileged role
within the same scope — is still valid, so the fixture was rewritten with a reduced inviter.
Which surfaced a side effect of Phase 1 worth knowing:

> **`store_manager` now holds every store-level permission.** After gaining `user:read` and
> `user:invite`, no store-scoped role can exceed it, so a store manager can assign any store role
> at their own store — including promoting a cashier to store manager. Reasonable for retail, but
> it is a real widening, not just a test artifact.

### The unique index kept deleted slugs occupied

`{ organizationId, slug }` was unique with no `isDelete` filter, so deleting "Shift Supervisor"
would have reserved `shift_supervisor` forever and recreating it would fail with a confusing
duplicate-key 409. Same bug class as the user-email index noted in Phase 1. Now a partial index
on `{ isDelete: false }`, and there is a test that deletes a role and recreates it with the same
name.

### Correction: the last-administrator guard is still unreachable

Phase 1 recorded the 409 guard as defense-in-depth that would "become reachable as soon as custom
roles can separate `user:manage` from `user:manage_roles`". That was wrong, and this phase proves
it — the refusal in that scenario is a 403 from the ceiling, never the 409:

- to count as an administrator, the TARGET must hold `user:manage_roles`;
- `canManageUser` requires the ACTOR to hold everything the target holds, so the actor holds it too;
- `user:manage_roles` is `minScope: "organization"`, so it can only come from an organization-scoped
  role — exactly what the admin count looks at.

So any actor who clears the ceiling is themselves a counted administrator and the remaining count
is never zero. `minScope` enforcement actually tightened this further, by closing the one loophole
(borrowing the permission from a store role). The guard is kept deliberately — it is cheap, it is
correct, and it is the backstop if the definition of "administrator" or the ceiling ever changes —
but it is documented as unreachable rather than pending, and the test asserts the 403 that really
happens.

### Testing

42 new tests in `tests/integration/roleManagement.test.ts`; 237 pass in total. Covers both
ceilings, system-role protection, scope/slug immutability, `minScope` rejection in both
directions, delete-while-in-use and delete-after-reassign, slug collision and reuse-after-delete,
cross-tenant isolation on every verb, audit entries, and that a permission change takes effect on
the holder's next request with no re-login.

### Still open

- Email service: production invites remain undeliverable (carried over from Phase 1).
- No way to bulk-reassign a role's holders. Delete refuses and tells you the count; an optional
  `replacementRoleId` on the delete request would close it, deferred until someone asks.
- Deleted roles cannot be restored. Soft delete keeps the row for audit resolution only.

## 🛡️ Tenant Scope Plugin Hardening

`tenantScopePlugin` is the backstop that stops a forgotten or wrong tenant ID from reaching
another tenant's data. Before the POS domain (catalog, inventory, sales, reports) lands on it,
four gaps were closed.

### Operations the plugin never saw

Only eight query methods were hooked. `aggregate` is a separate Mongoose middleware family and
was not covered at all. `distinct`, `findOneAndDelete` (which also covers `findByIdAndDelete`),
`findOneAndReplace` and `replaceOne` were missing from the list. The `usageCount` bug fixed in
`43e7968` came from this gap.

- The missing query methods are now hooked.
- A `pre("aggregate")` hook puts a `$match` at the front of the pipeline. Aggregates don't cast
  types, so the IDs are cast to ObjectId first. `$geoNear` takes the filter in its `query`, and
  `$search`/`$vectorSearch` get it right after their stage. An explicit `isDelete` in the opening
  `$match` is respected. Joins (`$lookup`, `$unionWith`) are **not** scoped: a join into another
  tenant collection must scope its own pipeline or join on `_id`.
- A pipeline `$match`/`$geoNear` that names another organization does **not** throw, unlike a
  query filter. It is ANDed with the tenant `$match` and returns nothing. Both fail closed, but
  if a report comes back unexpectedly empty, check for this first.
- `estimatedDocumentCount` and `bulkWrite` take no scopable filter. They now throw inside a
  tenant context.

### Explicit IDs were trusted

The plugin only filled `organizationId`/`storeId` when a filter left them out, so a filter naming
the wrong tenant went through unchecked. A filter may now name only the context's ID (as a plain
value, `$eq` or `$in`), and anything else throws a 500 `Tenant scope violation` that is logged as
an error. It's a 500 because only a code bug can cause it. When no store is in the context
(org-level requests), store filters are left to the service. Both tenant IDs are now
`immutable`, so an update can't move a document into another tenant. This needed
`options.immutable` as well as `SchemaType.immutable()`, because update casting reads only the
option.

### Writes were unchecked

`save`/`create`/`insertMany` (including `lean`) and replacement documents now fill in the
context's IDs when they're missing, and throw when they differ.

Update bodies needed their own check. With `upsert: true`, Mongoose moves a `$set` on an
immutable path into `$setOnInsert`, which it deliberately exempts from immutability. So an upsert
whose filter correctly named org A could still insert the document into org B. The pos-tester
review found this. The rules for `updateOne`/`updateMany`/`findOneAndUpdate` are now:

- A tenant ID may appear only in `$set`, `$setOnInsert` or a top-level key, and only with the
  context's value.
- Any other operator on it throws, including either side of `$rename`.
- Pipeline-style updates are refused inside a tenant context.
- On `organization+store` models, an upsert must resolve one store from an equality filter or
  from the update body. Upserts skip `required`, so an org-level request could otherwise insert a
  row with no `storeId`.

A read or write that legitimately touches a second store, such as a transfer's destination, goes
through `runInOrganizationStore(storeId, fn)` in `store.service.ts`. It verifies the store belongs
to the context organization, then runs `fn` under `runWithStoreContext`. That lower-level helper
now throws when the context has no organization, because otherwise it would scope nothing.
Background jobs must set up their organization context first.

### Soft-delete is now opt-out

`softDelete: false` drops the `isDelete` field and filter but keeps tenant scoping. Ledgers
(sales, stock movements) must use it. The audit log now does, so existing rows keep an unused
`isDelete: false` and no migration is needed.

### Testing

39 tests in `tests/unit/tenantScopePlugin.test.ts` use two seeded organizations and cover each
operation above. They include the upsert rules (both the refusals and the allowed own-store upsert
used for stock levels), `$geoNear`, saving a document with a populated organization, and nested
store switches. 293 tests pass in total.

---

## 🧱 Catalog & Purchases — Phase 0: Foundations

v1 targets the GCC (the Purchases Specification v2 is written for Bahrain/UAE). This phase lays
the groundwork that products, stock and purchases need: money, currency, tax rates and coded
errors. No Zoho integration: the platform builds those features itself.

### Currency and country

- `src/config/currencies.config.ts` lists the supported currencies with their minor-unit
  decimals (BHD/KWD/OMR = 3, AED/QAR/SAR/INR = 2) and countries. INR stays so organizations
  created before the switch remain valid.
- An organization trades in **one currency**. New stores must send `countryCode` (ISO 3166-1),
  and it must be a country using the organization's currency (`STORE_COUNTRY_CURRENCY_MISMATCH`).
  Legacy stores without `countryCode` can set it through `PATCH /stores/:storeId`.
- Signup takes an optional `currency` (default **BHD**, was hard-coded INR) and seeds that
  country's standard VAT rate as the default tax rate (BH 10%, AE/OM 5%, SA 15%; none for KW/QA).

### Organization settings — `GET` / `PATCH /api/v1/organization`

Any member can read the profile (clients need `currency.decimals` to format money). Updating
needs `organization:configure` on an org-level role. Updatable: `legalName`,
`taxRegistrationNumber` (TRN, spaces/hyphens stripped), `settings.currency`, `settings.timezone`,
`settings.inventory.allowNegativeStock` (default false). A currency change is refused while any
store is in a country using another currency (`CURRENCY_STORE_MISMATCH`).

> Once priced documents exist (Phase 1+), a currency change must also be refused, since it
> would reinterpret every stored amount.

### Money — `src/utils/money.ts`

Amounts are stored as integer minor units and sent over the API as decimal strings (`"1.250"`).
All arithmetic goes through decimal.js; rounding is half-up per line. `parseMoney` rejects more
decimals than the currency has rather than rounding user input.

### Tax rates — `/api/v1/tax-rates`

A rate is a list of components (`[{ name: "VAT", rate: 10 }]`), so a split tax fits the same
shape later. `rate` is their exact sum. Names are unique per organization, case-insensitive, and
reusable after delete. Exactly one default, enforced by a partial unique index; the default can't
be deactivated or deleted, and an inactive rate can't become default. Reads need only
authentication (product form and POS need them); writes need the new **`tax:manage`**
permission (org-level; org_admin and accountant). Document lines will copy the rate they used.

### Coded errors

`ApiError.coded(status, code, message, errors)` adds a stable `code` to the response, and error
details can carry `field`, `code` and `meta`. Generic translations now carry codes too:
`VALIDATION_FAILED` (Zod, Mongoose validation) and `DUPLICATE` (E11000). Existing callers are
unchanged.

### Deploy note

Run `npm run migrate` (indexes + `sync:system-roles`) so existing organizations' org_admin and
accountant roles receive `tax:manage`.

### Testing

New: `tests/unit/money.test.ts`, `tests/integration/organization.test.ts`,
`tests/integration/taxRate.test.ts`, and `tests/integration/phase0Hardening.test.ts` from the
pos-tester review (concurrent default/name races, tenant isolation on every tax-rate action,
platform-token and RBAC boundaries, signup rollback when tax seeding fails). That review found two
money bugs, now fixed: `-0` could be returned, and an invalid quantity or rate surfaced as a 500
instead of a coded 400 (`INVALID_QUANTITY` / `INVALID_RATE`). The plugin test's Organization stand-in is now inserted raw,
because `store.service` now loads the real Organization model. Manual: Requestly Section 6
(`docs/requestly/section-6-org-settings-tax-rates.postman_collection.json`). 378 tests pass.

---

## 📦 Catalog — Phase 1 contract (validators + Swagger, no endpoints yet)

The product/category API is defined first, for the frontend developer to sign off, before any
model or service is written. `/categories` and `/products` are documented in Swagger with a
"contract preview" note and return 404 until they are implemented.

Decisions (approved 2026-10-13):

- **Product + ProductVariant.** Every product has at least one variant; a single item has one
  hidden `isDefault` variant. Stock, purchase and sale lines will always reference `variantId`.
  Tax, category, unit and type live on the product; SKU, barcodes, prices and reorder point on
  the variant.
- **Request shape follows the frontend form** (`sales` / `purchase` / `inventory` groups). Single
  items send SKU, barcodes, prices and reorder point at the top level; variant items send
  `attributes` + `variants`.
- **Money as decimal strings**; selling prices VAT-inclusive when the new org setting
  `settings.sales.pricesIncludeTax` is true (default, live now); cost prices VAT-exclusive.
- `taxPreference`: standard / zero_rated / exempt / out_of_scope (GCC VAT). `type` and `itemType`
  are immutable. SKU optional and unique per org; UPC/EAN/ISBN unique and scannable; MPN is
  reference only. Flat categories with `sortOrder`. Images are URLs only.
- **No opening stock in Phase 1.** It arrives with the stock ledger (Phase 2) as `opening`
  movements, so there is never a second source of truth for stock.
- Units live in `src/config/units.config.ts`; kg, g, L, mL, m and cm allow up to 3 decimals.

The pos-tester review found and fixed: a crash on an attribute named `constructor` (prototype
lookup), a book's identical EAN/ISBN being flagged as a duplicate, services accepting a reorder
point, update accepting a tax rate on a non-standard product or duplicate attributes, and empty
nested updates counting as changes.

Checks the services must do (the schema can't see the stored product): re-check reorder points
when the unit changes, refuse service-only violations arriving via PATCH, check an added variant's
reorder point against the unit, and coerce `page`/`limit` query strings.

### Test runner

Each test file starts its own in-memory replica set; a dozen at once timed out waiting for a
primary and failed whole files intermittently. `vitest.config.ts` now caps `maxWorkers` at 4,
which is reliable (~50 s). 470 tests pass.

---

## 📦 Catalog — Phase 1 implementation

`/categories` and `/products` are live behind the contract above; the "contract preview" notes
are gone from Swagger.

- **Models.** `Category`, `Product`, `ProductVariant`, all organization-scoped with soft delete.
  Uniqueness lives in partial unique indexes over non-deleted rows: category name and SKU per
  organization (case-insensitive), every UPC/EAN/ISBN per organization across all three kinds
  (a multikey `scanCodes` index), one attribute combination per product, one default variant per
  product. The SKU and barcode indexes filter on `$type: "string"` so variants without them never
  collide. Money is stored as integer minor units (`sellingPriceMinor`, `costPriceMinor`).
- **Services.** SKU/barcode conflicts are checked up front so the 409 names the product that has
  the value; the indexes stay the final word under races. Rules the model hooks apply on `save()`
  only (services never track inventory, no tax rate unless standard-rated) are applied by the
  service before every write. Price changes are audited (`product.price_changed`).
- **Reads** need `product:read` held anywhere (`authorizeAnyScope`), so cashiers can search and
  scan; writes need an organization-level role and the matching `product:*` permission.
- **Guards added to Phase 0 services:** the organization currency is locked once any product
  exists (409 `CURRENCY_LOCKED`), and a tax rate any product uses cannot be deleted
  (409 `TAX_RATE_IN_USE`).
- **`syncIndexes` now covers `TaxRate`** (it was missing, so production never got its unique
  indexes) and the three catalog models. Run `npm run migrate` on deploy.

Bug found while testing: product writes built their documents before the transaction, and on a
transient-error retry `session.withTransaction` re-ran the callback with documents already marked
saved, so the retry tried to *update* a product the aborted attempt never committed
(`DocumentNotFoundError`, seen once under full-suite load). The service now uses
`connection.transaction()`, which resets document state between attempts; a test forces the
retry with a spied `save()`. The existing services load their documents inside the transaction
and are unaffected.

Reviews before commit:

- **pos-tester** added `catalogEdgeCases.test.ts` (28 tests: concurrent SKU/barcode/combination
  races give 409 never 500, EAN/ISBN cross-kind conflicts, operator-shaped and array query
  params, ReDoS-style searches, role edge cases, soft-deleted parents, audit contents and audit
  failure, guard ordering). No source bugs found.
- **swagger-docs** audit: each product write endpoint now documents only the error codes it can
  actually return (the shared 400 block listed codes some endpoints never throw), 409 examples
  show the real `errors[].field` paths, `PRODUCT_IN_USE` / `VARIANT_IN_USE` are marked reserved,
  and search/lookup/list-parsing behaviour is spelled out. Open question it raised: list `search`
  does not strip hyphens while `/products/lookup` does.

Test runner: `tests/setup.ts` now retries a failed in-memory replica-set start (3 attempts). The
start runs at module load, outside `hookTimeout`, and an occasional `WaitForPrimaryTimeoutError`
on a busy machine failed four whole files once during this work.

Manual: Requestly Section 7 (`docs/requestly/section-7-catalog.postman_collection.json`), replayed
against the app on the in-memory database before handing over. 579 tests pass.

---

## 📦 Catalog — subcategories

Approved 2026-10-15 after a tech-lead review, before Phase 2 (the stock ledger does not read
categories, but category reports will, so the tree is cheapest to add now).

- **Depth 2** (category → subcategory), one constant `MAX_CATEGORY_DEPTH` in
  `category.model.ts`; raising it needs no data change.
- **Model:** `parentId` (null for a root) plus `ancestors` (root first). Products keep a single
  `categoryId` and may sit on either level; ancestors are never copied onto products, so a move
  touches categories only.
- **Names unique among siblings:** the unique index is now `{organizationId, parentId, nameKey}`.
  The old `{organizationId, nameKey}` index must be dropped with `npm run sync:indexes -- --apply`
  on every environment, or it keeps refusing "Accessories" under a second parent (and the
  service reports that as `CATEGORY_NAME_TAKEN`, so it would look like correct behaviour).
- **Moves:** `PATCH /categories/{id}` with `parentId` (null for the top level). Refused with
  `CATEGORY_CYCLE` (itself or its own subcategory) or `CATEGORY_DEPTH_EXCEEDED` (the parent is a
  subcategory, or the category has subcategories and would stop being top-level). The move
  rewrites the ancestors of the whole subtree in a transaction; at depth 2 a category with
  children can only stay top-level, so that rewrite only does work once the limit is raised.
- **Delete:** `CATEGORY_IN_USE` (direct products) is unchanged and checked first; a category
  with subcategories is refused with `CATEGORY_HAS_CHILDREN` (`meta.childCount`).
- **Responses:** categories gain `parentId`, `depth` and `totalProductCount` (`productCount`
  stays direct-only); the list stays flat. A product's `category` gains `path`
  ("Mobiles › Accessories").
- **Product list:** `categoryId` now includes subcategories; `includeSubcategories=false` limits
  it to direct members.
- Categories stored before this change have neither field; Mongoose fills the defaults on read
  and MongoDB matches a missing `parentId` as null, so they behave as top-level categories
  without a data migration (covered by a test).

Concurrency (found by the pos-tester review): the tree checks span documents (a parent's depth,
a category's children), but each request checked them before writing, so two admins acting at
the same instant could put a child under a category being moved (leaving it 3 levels deep with
stale `ancestors`) or under one being deleted (an orphan). Create, move and delete now read and
check the tree inside the transaction that writes it, and putting a child under a category also
writes to that category (`claimParent`, which bumps a hidden `treeVersion`). MongoDB only
detects a conflict between transactions that write the same document, so this write makes the
two requests conflict; the loser is retried and its checks see the winner's result. Three tests
force each interleaving by pausing one request at its first write; all three fail with the claim
disabled. Products still don't claim their category, so a product created at the same instant
its category is deleted can reference a deleted category (noted in `deleteCategory`).

---

## 📦 Stock — Phase 2 contract (validators + Swagger, no endpoints yet)

The stock ledger API is defined first, for the frontend developer to sign off, as in Phase 1.
The new **Inventory** endpoints are documented in Swagger with a "contract preview" note and
return 404 until they are implemented.

Decisions (approved 2026-10-17):

- **Ledger.** Every change to stock is an append-only movement (`opening`, `adjustment`,
  `transfer_out`, `transfer_in`; purchases and sales will add more types). A stock level per
  store and variant is a projection, updated in the same transaction. Corrections are new
  movements, never edits.
- **Costing:** weighted average cost per store, VAT-exclusive, recorded on every movement.
- **Opening stock** goes on the product form as a per-store list
  (`inventory.openingStock` / `variants[i].openingStock`: `[{ storeId, quantity, unitCost? }]`),
  only when a product or variant is created.
- **Adjustments** (`POST /stores/{storeId}/stock-adjustments`, `inventory:adjust`) use a fixed
  reason list (damaged, expired, theft_loss, found, count_correction, other + note) and
  either a signed `quantityChange` or a `countedQuantity` ("set to counted").
- **Transfers** (`POST /stock-transfers`, organization role + `inventory:transfer`) are one
  step and instant, and always need stock at the source, even when negative stock is allowed.
- **Negative stock** follows `settings.inventory.allowNegativeStock` (`INSUFFICIENT_STOCK`).
- **Idempotency-Key header** is required on adjustments and transfers: a retry with the same
  key and body replays the first response.
- **Reads:** store stock list (`product:read`), a product's stock by store, store movement
  history and adjustments (`inventory:adjust`), transfers (`inventory:transfer`). Products gain
  `stockOnHand` (optional in the schema until the ledger ships).
- **Locks** once a variant has movements: `UNIT_LOCKED`, `STOCK_ON_HAND` (turning tracking off
  with stock), and `PRODUCT_IN_USE` / `VARIANT_IN_USE` become live.

Until the ledger ships, product create and add-variant refuse a well-formed `openingStock` with
400 `VALIDATION_FAILED` instead of silently dropping it.

Changes from the tech-lead review (approved 2026-10-17):

- **CORS** now allows the `Idempotency-Key` request header and exposes `Idempotent-Replayed`
  and `X-Request-Id`. Without it every adjustment and transfer would fail in the browser while
  passing in Supertest and Requestly, which skip preflight.
- **`opening_balance` reason** gives products created before stock tracking their first stock
  (add or count; writes `opening` movements) instead of mislabelling it `found`.
- **Reasons decide direction:** `damaged` / `expired` / `theft_loss` remove only, `found` and
  `opening_balance` add only, `count_correction` and `other` either way; counts only with
  `count_correction` or `opening_balance`.
- **New `inventory:read` permission** (store scope) for movements, adjustments, transfers and
  cost figures; seeded for store_manager, inventory_clerk and accountant (which also gains
  `product:read`), and org_admin gets every permission. Without it, stock reads show quantities
  but `averageCost` / `stockValue` are null, and once the ledger ships so is `costPrice`.
  Transfer reads are store-filtered rather than organization-only.
- **Open-ended response values:** a movement's `source.type` and `reason` are plain strings
  (later phases add values); `source.number` is reserved for document numbers.
- **Dates:** bare `from` / `to` dates are read in the organization's timezone, both inclusive.
- Opening stock `unitCost` stays **per unit**; the frontend labels it "rate per unit".

### Deploy note

Run `npm run sync:system-roles` (part of `npm run migrate`) so existing organizations' roles
receive `inventory:read` (and the accountant `product:read`).

Testing: `tests/unit/stockValidator.test.ts` pins the contract (Swagger examples parse, line
rules, reason directions, transfer rules, the idempotency header, opening stock on the product
form); `tests/integration/cors.test.ts` checks the preflight. The catalog route tests now use a
custom reports-only role as "an organization role without `product:read`".

The pos-tester review added `tests/integration/stockContract.test.ts` (opening stock refused on
create, add-variant and update without persisting anything; `inventory:read` seeding and the
system-role sync for existing organizations; accountant catalog access and tenant isolation; the
role privilege ceiling for `inventory:read`; the OpenAPI document lists the Inventory paths) and
`tests/unit/stockValidatorEdgeCases.test.ts` (quantity precision and range, non-numeric input,
strict-mode injection, notes, reasons, the idempotency key format). No source bugs found. The
"returns 404" and opening-stock refusal tests are in their own `describe` blocks, to be flipped
when the ledger ships. 684 tests pass.

---

## 📦 Stock — Phase 2 implementation

The Inventory endpoints are live behind the contract above; the "contract preview" notes are
gone from Swagger, and product create / add-variant now accept opening stock.

- **Models.** `StockMovement` (the ledger: append-only, the model refuses update and delete
  queries), `StockLevel` (one row per store and variant, a projection updated in the same
  transaction as each movement), `StockAdjustment`, `StockTransfer` and `IdempotencyKey`. Ledger
  models use `softDelete: false`. Quantities are stored in thousandths (`utils/quantity.ts`),
  money in minor units.
- **Engine** (`stockLedger.service.ts`): `applyMovement` is the only code that changes stock.
  Weighted average per store: a level keeps its total value rather than a rounded average, so
  receipts do not drift; removing stock uses the exact average and emptying it removes the exact
  remaining value; at 0 or below the level is worth 0 and the last average is kept.
- **Concurrency.** Changes read the level inside the transaction; two transactions writing the
  same level conflict and the loser is retried with fresh reads, so the last unit can never be
  removed twice and no addition is lost. Two first-ever movements racing to insert a level row
  are retried on the unique index.
- **Idempotency.** The key's record is inserted in the same transaction as the change: a crash
  rolls both back, and concurrent requests with one key conflict on that row, so exactly one
  applies and the others replay it. The fingerprint covers user, method, path and body. Records
  expire after 24 hours (TTL index).
- **Opening stock** is validated (active stores, units, costs) before the product transaction
  and written as `opening` movements inside it.
- **Catalog locks:** `PRODUCT_IN_USE`, `VARIANT_IN_USE`, `UNIT_LOCKED` and `STOCK_ON_HAND` are
  live. Product responses carry `stockOnHand` (active stores only); `costPrice` is null for
  callers without `inventory:read` or a product write permission.
- **Dates:** `utils/dateRange.ts` reads bare `from` / `to` dates in the organization's timezone.
- `opening_balance` counts below the current stock are refused (400), since that reason only
  adds stock.

### Deploy note

Run `npm run migrate`: it creates the indexes of the five new collections (including the TTL
index on idempotency keys) and gives existing roles `inventory:read`.

Testing: `tests/integration/stockLedger.test.ts` (28 tests over HTTP: opening stock, locks,
adjustments in both modes, reasons, negative stock, weighted average, transfers, idempotent
retries including concurrent ones, concurrent removals and additions, permissions and cost
visibility, history filters, the ledger invariant) and `tests/unit/stockMath.test.ts` (costing
and timezone date math). The Phase 2 contract tests that expected the interim refusal now check
the real store validation. 726 tests pass.

### pos-tester review

Found three inputs that returned 500, all fixed:

- An upper-case store id in the URL: `scopeToStore` put it into the request context as-is and
  the tenant plugin, which compares ids as strings, saw a mismatch. The context id is now
  lower-cased (this also covers the older `/stores/:storeId` routes).
- An absurd `?page=` (1e30, Infinity) overflowed the MongoDB skip on **every** list endpoint;
  `resolvePaging` now caps the page at 1,000,000.
- `?status=constructor` (an inherited object key) reached `$match`; status and reason lookups
  now use `Object.hasOwn`.

Design changes approved after the review (2026-10-20):

- The adjustment POST response no longer shows costs (`unitCost`, `valueChange`) to a caller
  without `inventory:read` for the store, matching every read endpoint.
- `GET /stock-transfers/{id}` returns 404 `TRANSFER_NOT_FOUND` for a transfer the caller may not
  see, as for one that does not exist, so ids cannot be probed.
- A transfer may take stock **out of a deactivated store** (only the destination must be
  active), so closing a branch no longer strands its stock or blocks switching tracking off.

Reviewed and holding: cross-tenant and cross-store isolation, idempotent replays (per store, per
user, byte-identical, failures never stored), races between transfers and adjustments, a
5000-step random run of the costing invariants, and every response against its Zod schema.
`IDEMPOTENCY_IN_PROGRESS` is practically unreachable (concurrent duplicates conflict and
replay). New: `tests/integration/stockLedgerReview.test.ts` (69 tests) and
`tests/unit/stockMathEdgeCases.test.ts` (14). 810 tests pass.

---

## 🧾 Purchases — Phase 3 plan

Phase 3 builds purchasing natively (no Zoho), in five sub-phases, each contract-first:
**3a vendors**, **3b purchase orders**, **3c goods receipts** (the only thing that adds stock),
**3d vendor bills and payments**, **3e returns to vendor** (damaged, expired, wrong item, excess)
with debit notes. Later: PO approvals, landed cost, foreign-currency bills, purchase units
(cartons), reorder suggestions, vendor statements, emailed POs.

Decisions (approved 2026-10-21; the Purchases Specification v2 may still refine them):

- Goods can be received without a PO.
- A bill without a receipt is only for services (rent, freight); goods bills link to receipts.
- Posted receipts are never edited or cancelled: fix them with a return or an adjustment.
- Returns always need stock on hand, even when negative stock is allowed.
- Receiving does not overwrite the product's cost price; "last purchase cost" is kept separately.
- An organization without a TRN cannot reclaim input VAT, so VAT goes into its stock cost.
- No foreign-currency bills in v1: everything is in the organization's currency.
- One store per PO and receipt; vendors and bills are organization-wide. Numbers are per
  organization and document type (PO-, GRN-, DN-).
- A return may link to the receipt it came from (optional); vendor credit is used against
  later bills.

## 🧾 Purchases — Phase 3a contract (vendors: validators + Swagger, no endpoints yet)

The **Vendors** endpoints (`GET/POST /vendors`, `GET/PATCH/DELETE /vendors/{vendorId}`) are
documented in Swagger with a "contract preview" note and return 404 until implemented.

- **Fields:** `name` (required, unique per organization, case-insensitive), `legalName`,
  `taxRegistrationNumber` (normalised like the organization's TRN; not unique, since branches
  share one), `countryCode` (any country; defaults to the organization's country from its
  currency), `vatTreatment` (see the review changes below),
  `contactName`, `email`, `phone`, `address` (all parts optional, merged on update),
  `paymentTermsDays` (0-365, default 0), `notes`, `isActive`. No currency: v1 bills are in the
  organization's currency.
- **List:** paginated by name, with `search` (name, legal name, TRN, phone, email),
  `isActive`, `countryCode` and `vatTreatment`. Each vendor shows `productCount` (products naming it as
  preferred).
- **Deactivate** (`isActive: false`) hides a vendor from pickers (what it blocks: see the
  review changes below). **Delete** is a soft delete that clears products' preferred vendor; once purchasing
  ships, a vendor with documents is refused (`VENDOR_IN_USE`). Posted documents will keep a copy
  of the vendor's details, so later edits never change them.
- **Product form:** `purchase.preferredVendorId` replaces the free-text `preferredVendorName`
  (deprecated, removed when vendors ship; existing names are not converted). Products read back
  `purchase.preferredVendor: { id, name, isActive } | null` (optional in the schema until then).
  Until vendors ship, product create and update refuse `preferredVendorId` with 400
  `VALIDATION_FAILED` instead of silently dropping it.
- **Permissions:** `vendor:manage` (organization scope) for writes; `purchase:read` (store
  scope, held anywhere) for reads, so staff receiving goods can pick the vendor (product
  editors too: see below). Seeded:
  org_admin both, accountant both, store_manager and inventory_clerk `purchase:read`, cashier
  neither.
- **Error codes:** `VENDOR_NOT_FOUND`, `VENDOR_NAME_TAKEN`, `VENDOR_INACTIVE`, `VENDOR_IN_USE`.
- `taxRegistrationNumberField` moved into `organization.validator.ts` as a shared export.

Changes from the tech-lead review (approved 2026-10-21):

- **`vatTreatment`** (`vat_registered` / `not_registered` / `overseas`) is an explicit vendor
  field instead of being inferred from country + TRN at bill time, which breaks for intra-GCC
  supplies, unregistered local vendors and designated zones. On create it defaults from the
  TRN and country (TRN → `vat_registered`; no TRN and foreign → `overseas`; else
  `not_registered`); on update it changes only when sent. `vat_registered` needs a TRN. Posted
  documents keep a copy. Response consumers treat it as open-ended.
- **Deactivation** blocks only new purchase orders and receipts without a PO. Receipts against
  open POs, bills, payments and returns stay allowed, so goods in transit and money owed can be
  settled.
- **Vendor reads** also allow `product:create` / `product:update` (held anywhere), so a catalog
  editor role without `purchase:read` can still load the preferred-vendor picker.
- **`preferredVendorId` is checked only when sent**, so an unrelated product edit never fails
  because the stored vendor was later deactivated or deleted.
- **Search:** TRN terms are normalised like the field; email terms lowercased; phone matches
  the term's digits anywhere in a digits-only key, from 4 digits.
- **`countryCode`** is checked against the 249 assigned ISO 3166-1 alpha-2 codes
  (`src/config/isoCountries.config.ts`), on the body and on the list filter (uppercased). `UK`
  and `XX` are rejected.
- **For 3b:** vendor delete vs. purchase-document create will be claim-style
  (`findOneAndUpdate` on a `hasDocuments` flag), so no PO, receipt or bill can attach to a
  vendor being deleted. A dangling `preferredVendorId` after the delete/product-save race reads
  as null and is accepted.
- **Not added, on purpose:** vendor opening balance (comes in 3d as an opening-balance bill,
  so payables come only from documents), vendor code, multiple contacts, bank details.
- **When vendors ship:** count products with a `preferredVendorName` before removing it; if any
  real tenant has some, copy them into `purchase.description` instead of dropping them.

### Deploy note

Run `npm run migrate` (it includes `sync:system-roles`) so existing organizations' roles receive
`vendor:manage` and `purchase:read`.

Testing: `tests/unit/vendorValidator.test.ts` pins the contract (Swagger examples parse, field
rules, update rules, `preferredVendorId` on the product form);
`tests/integration/vendorContract.test.ts` covers the `preferredVendorId` refusal (nothing
persisted), the 404 routes, role seeding and the sync for existing organizations, role scope
rules for the new keys, and the OpenAPI document. The refusal and 404 tests are in their own
`describe` blocks, to be flipped when vendors ship. The Phase 2 role-sync test now also expects
the Phase 3a keys.

---

## 🧾 Purchases — Phase 3a implementation (vendors)

The Vendors endpoints are live behind the Phase 3a contract.

- **Model** `Vendor` (organization-scoped, soft delete): `nameKey` backs a unique
  `{ organizationId, nameKey }` index on non-deleted vendors; `phoneKey` (digits only) backs the
  phone search. TRNs are stored normalised. Address is always present with null parts.
- **Create** fills `countryCode` from the organization's currency (BHD → BH) and derives
  `vatTreatment` when omitted. **Update** applies only the sent fields, merges `address` field by
  field (`null` clears it), never re-derives `vatTreatment`, and refuses `vat_registered` when the
  resulting TRN is empty. Name clashes are `VENDOR_NAME_TAKEN` (pre-check plus the unique index for
  concurrent creates).
- **List** sorts by name; filters are lenient like the other lists (an unknown country or VAT
  treatment matches nothing). `productCount` is one grouped read per page.
- **Delete** soft-deletes and clears `purchase.preferredVendorId` on products in one
  transaction. `VENDOR_IN_USE` arrives with purchase documents in 3b.
- **Reads** use `authorizeAnyScope("purchase:read", "product:create", "product:update")`;
  `authorizeAnyScope` now accepts several permissions (any one suffices).
- **Products:** `purchase.preferredVendorId` replaces `preferredVendorName` (now an unknown
  field, 400). It is checked only when sent (`VENDOR_NOT_FOUND` / `VENDOR_INACTIVE`, 400, field
  `purchase.preferredVendorId`). Products read back `purchase.preferredVendor: { id, name,
  isActive } | null`; a deleted vendor reads as null. New index
  `{ organizationId, "purchase.preferredVendorId" }`.
- **Migration** `npm run migrate:vendor-names` (now part of `npm run migrate`) appends each old
  free-text name to the product's purchase description ("Preferred vendor: …", kept within 1000
  characters) and removes the field. Idempotent.
- **Test setup** now waits for every model's indexes (`Model.init()`) before tests run. Without
  it a file's first tests could run before a unique index existed, which made the concurrent-SKU
  test flaky once the new product index and vendor collection lengthened index builds.

### Deploy note

Run `npm run migrate`: it builds the vendor and product indexes, syncs the role permissions and
migrates the old vendor names.

Testing: `tests/integration/vendors.test.ts` (create defaults and VAT derivation, uniqueness
including concurrent creates, reads and tenant isolation, search and filters, update rules,
permissions per role including a catalog-editor custom role, the preferred vendor on products,
delete clearing, dangling references, the name migration). `vendorContract.test.ts` was flipped
to the shipped behaviour. 882 tests pass.

### pos-tester review

Fixed:

- A NUL byte in `search` (`?search=%00`) returned 500, because MongoDB rejects such a regex. The
  term now drops NUL bytes in the vendor, product and store stock lists (the latter two had the
  same bug).
- The name migration turned a whitespace-only name into a bare "Preferred vendor: " line; such
  values are now just removed.
- `mergedDescription` cut the vendor line when the existing description was near 1000
  characters; it now shortens the existing description instead, so the name is kept.

Reviewed and holding: tenant isolation (reads, writes, deletes, `productCount`, cross-org
`preferredVendorId`), the read/write permission gates, delete atomicity (a failed product clear
rolls the vendor delete back), every response against its Zod schema, and hostile query, path and
body input. Known and accepted: lenient list filters (as on the other lists), two concurrent
deletes of one vendor both return 200, and soft-deleted products keep a dangling
`preferredVendorId` (reads as null). An organization role with only `vendor:manage` cannot read
vendors (the documented read gate); seeded roles always pair it with `purchase:read`.
New: `tests/integration/vendorReview.test.ts` (88 tests). 971 tests pass.

---

## 🧾 Purchases — Phase 3b contract (purchase orders: validators + Swagger, no endpoints yet)

The **Purchase Orders** endpoints are documented in Swagger with a "contract preview" note and
return 404 until implemented: `GET /purchase-orders` (cross-store list),
`GET/POST /stores/{storeId}/purchase-orders`,
`GET/PATCH/DELETE /stores/{storeId}/purchase-orders/{purchaseOrderId}`, and `POST …/issue`,
`…/cancel`, `…/close`.

Decisions (approved 2026-10-27, all as the tech lead recommended):

1. The number (PO-00001, per organization) is given when the draft is created; deleted drafts
   leave gaps (a PO is not a tax document).
2. An issued PO stays editable until the first goods receipt, then it is locked.
3. VAT is shown as an estimate; the vendor's bill (3d) has the final figure.
4. Services are refused on POs; they go straight onto bills in 3d.
5. Store managers (own store) and org admins create POs: new permission `purchase:order`.
6. No line discounts in v1.

- **Lifecycle:** `draft` → `issued` → `partially_received` → `received` (the last two set only
  by goods receipts in 3c), plus `cancelled` (issued, nothing received) and `closed` (partly
  received, the rest will not come). Drafts can be deleted (soft); nothing else can. A PO never
  changes stock. Responses carry `editable` so the UI can show or hide Edit.
- **Fields:** the store comes from the URL (active, fixed once created), `vendorId` (active;
  changeable on drafts only), `orderDate` (calendar date, default today in the store's timezone),
  `expectedDate` (on or after `orderDate`), `vendorReference` (≤50), `notes` (≤1000, printed for
  the vendor), `lines` (1-200, each variant once: `variantId`, `quantity`, optional `unitCost`
  defaulting to the variant's cost price, else `UNIT_COST_REQUIRED`, optional `note` ≤200).
  PATCH replaces all lines when `lines` is sent, so clients resend every line's `unitCost` (a
  line without one would pick up the current cost price). Inactive products/variants and untracked goods
  are allowed; services are `VARIANT_NOT_PURCHASABLE`.
- **Estimated VAT** per line: when the vendor is `vat_registered` and the product `standard`,
  subtotal × the product's rate (or the organization's default); otherwise 0 (`overseas`: reverse
  charge). Recomputed whenever the lines or vendor are saved, and again at issue. Rounded per
  line; totals are sums.
- **Vendor copy:** from issue, the PO shows the vendor's name, legal name, TRN and VAT treatment
  as they were at issue; only `isActive` stays live. The estimate is recomputed against that copy
  at issue, and edits after issue use the copied VAT treatment, so the VAT never contradicts it.
- **Safety:** create needs an `Idempotency-Key` (same middleware as stock). Every change to an
  existing PO sends `version` (body; query string on DELETE) and gets 409
  `PURCHASE_ORDER_VERSION_CONFLICT` (`meta.currentVersion`) when it is stale: the first optimistic
  concurrency check in the API. The version is checked before the status, so a retried
  successful action (a second click on Issue) is a version conflict too: clients reload on any
  409. A deactivated vendor blocks create and issue, not edits, cancel or
  close of issued POs. Wrong-status actions are 409 `PURCHASE_ORDER_STATUS_CONFLICT`
  (`meta: { status, allowed }`).
- **Routes (changed in the tech-lead review):** everything that touches one PO is under
  `/stores/{storeId}/…`, so `scopeToStore` verifies the store before `authorize` checks the
  store-level permission, as for stock adjustments. A `storeId` in the body, or one resolved from
  the PO, would have meant new authorization code (`authorize` deliberately never trusts a
  caller-supplied store). Read, cancel and close use `scopeToStoreAllowInactive`.
- **Reads:** `purchase:read` for the store (store role there, or an organization role). The
  cross-store `GET /purchase-orders` takes `purchase:read` held anywhere and is narrowed to the
  caller's stores; both lists filter by `vendorId`, `status` (comma list), `from`/`to` on
  `orderDate` and `search` on number or vendor reference (plus `storeId` on the cross-store one).
  Writes: `purchase:order` for the store; a deactivated store's POs can still be read, cancelled
  and closed. No access to the store is 403 (as everywhere); a PO not in that store is 404.
- **Delete rules (documented now, enforced with the implementation):** a vendor with any PO
  (deleted drafts excluded) is `VENDOR_IN_USE`; a product or variant on an open PO (draft, issued,
  partially received) is `PRODUCT_IN_USE` / `VARIANT_IN_USE`.
- **Permissions:** `purchase:order` (store scope), seeded on org_admin and store_manager. The
  accountant and inventory clerk keep read-only access.
- **Error codes:** `PURCHASE_ORDER_NOT_FOUND`, `PURCHASE_ORDER_VERSION_CONFLICT`,
  `PURCHASE_ORDER_STATUS_CONFLICT`, `VARIANT_NOT_PURCHASABLE`, `UNIT_COST_REQUIRED`, plus the
  existing `VENDOR_NOT_FOUND`, `VENDOR_INACTIVE`, `VARIANT_NOT_FOUND`, `STORE_NOT_FOUND`, money and
  idempotency codes.
- The stock docs' idempotency helpers (`IDEMPOTENCY`, `REPLAY_HEADERS`, `idempotency409`,
  `QUANTITY_RULE`) are now exported for reuse.

For the implementation (from the tech-lead review, not contract changes):

- Version checks as a conditional `findOneAndUpdate({ _id, version })` inside the transaction,
  never read-then-compare.
- PO numbers from an atomic `$inc` counter inside the create transaction, with a unique index on
  `{ organizationId, number }`.
- Escape the `search` prefix before building the regex.
- Put the blocking PO number(s) in `PRODUCT_IN_USE` / `VARIANT_IN_USE` meta (a forgotten draft
  blocks deletion, which is acceptable).
- Decide whether a product on an open PO may switch from goods to service (refusing is simplest).
- Vendor delete vs. PO create is claim-style from the start (the 3a plan: `findOneAndUpdate` on a
  vendor `hasDocuments` flag), so no PO can attach to a deleted vendor. The product
  deleted-while-a-PO-is-saved race waits for go-live, with the deferred catalog delete races.
- 3c: a receiving permission for the inventory clerk, and what a receipt does for untracked goods.

### Deploy note

Run `npm run migrate` (it includes `sync:system-roles`) so existing organizations' org_admin and
store_manager roles receive `purchase:order`.

Testing: `tests/unit/purchaseOrderValidator.test.ts` pins the contract (Swagger examples parse,
line, date, text and status-change rules, `version` handling);
`tests/integration/purchaseOrderContract.test.ts` covers role seeding and the sync for existing
organizations, role scope rules for the new key, the 404 preview routes and the OpenAPI document.
994 tests pass.

---

## 🧾 Purchases — Phase 3b implementation (purchase orders)

The Purchase Orders endpoints are live behind the Phase 3b contract.

- **Models:** `PurchaseOrder` (organization + store scoped, soft delete for drafts) keeps lines
  with their tax as estimated (`taxPreference`, a copy of the rate used), money in minor units and
  quantities in thousandths, `version`, `vendorSnapshot` (null until issue) and the
  `issued` / `cancelled` / `closed` events. `sequence` (the number as an integer) orders the
  lists, since `PO-100000` sorts before `PO-99999` as text. `DocumentCounter` gives out numbers
  per organization and document type with an atomic `$inc` inside the create transaction; unique
  `{ organizationId, number }` backs it. (Its field is `type`, not `key`: idempotency.service reads
  a duplicate on a `key` index as an Idempotency-Key race.)
- **Concurrency:** every change to an existing PO is one `findOneAndUpdate` on
  `{ _id, version, status }` with `$inc: { version: 1 }`. When it matches nothing the PO is read
  again to say why, version first. Create runs through `runIdempotent` like stock writes.
- **Vendor in use:** `Vendor.purchaseDocumentCount` goes up when a PO is created (the claim also
  requires an active vendor) and down when a draft is deleted or a draft's vendor changes, in the
  same transaction as the PO write. Vendor delete is conditional on the count being 0. Both are
  writes to the vendor document inside transactions, so a concurrent create and delete serialise:
  a PO can never attach to a deleted vendor. Existing vendors have no count, which reads as 0.
- **VAT estimate:** per line, the product's rate (or the organization's default) when the vendor
  is `vat_registered` and the product `standard`, otherwise none. Drafts use the vendor's current
  treatment; issued POs use the copy. Recomputed when lines or the vendor change, and at issue
  (with the products' current tax settings).
- **Routes:** `/stores/:storeId/purchase-orders` is mounted before the store stock router, whose
  `scopeToStore` would otherwise refuse a deactivated store before the PO router's
  `scopeToStoreAllowInactive` ran. Reads, cancel and close allow a deactivated store; create,
  edit, delete and issue do not.
- **Today** for the default `orderDate` is the store's timezone (`todayIn`).
- **Catalog:** product and variant delete refuse while on an open PO (`PRODUCT_IN_USE` /
  `VARIANT_IN_USE`, `meta.purchaseOrders` with up to five numbers), after the stock-history check.
  Lines of closed or cancelled POs keep naming a deleted product.
- `stock.service` exports its reference helpers (`storeRefs`, `userRefs`, `catalogRefs`) and
  `stock.controller` its `sendIdempotent`, so purchase orders reuse them.
- **Index sync fix:** `scripts/syncIndexes.ts` did not list `Vendor`, so in production (autoIndex
  off) the vendor-name uniqueness index from 3a was never built. `Vendor`, `PurchaseOrder` and
  `DocumentCounter` are now listed.

### Deploy note

Run `npm run migrate`: it builds the vendor, purchase order and counter indexes. If two vendors in
one organization already share a name (possible while the index was missing), the vendor index
build fails: rename one and run it again.

Testing: `tests/integration/purchaseOrders.test.ts` (create, numbering including concurrent
creates, pricing and VAT for each vendor treatment and tax preference, rounding, line error
collection, idempotency, edits and version conflicts including concurrent edits, issue with the
vendor copy and re-estimate, cancel, close, delete, lists and filters, permissions per role,
a deactivated store, tenant isolation, vendor and product delete rules including a concurrent
vendor delete). `purchaseOrderContract.test.ts` was flipped to the live routes.

### pos-tester review

Fixed:

- `resolvePaging` floored a fractional `page` or `limit` below 1 to 0: `?page=0.5` gave a negative
  skip (500) and `?limit=0.5` meant "no limit" to MongoDB (every row, `totalPages` Infinity). Both
  are now at least 1. This affected every paginated list, not only purchase orders.
- Sending a draft's own vendor again (an edit form resent whole) was refused with
  `VENDOR_INACTIVE` once that vendor had been deactivated. It is now no change; only a different
  vendor is checked.

Reviewed and holding: every response against its strict Zod schema (no internal fields), the
vendor document count under failed creates, aborted transactions and races, numbering under ten
simultaneous first creates, VAT rounding and rate fallbacks, version-before-status on every
action, store and organization isolation (including the narrowed cross-store list), idempotency
per organization, hostile query, path and body input, `DELETE ?version=` parsing, the
deactivated-store rules with the router order (stock routes stay closed), and the product delete
rule. New: `tests/integration/purchaseOrderReview.test.ts` (44 tests). 1088 tests pass.

Known and accepted (notes for 3c):

- Issue and PATCH rebuild the lines, so line ids are not stable until the PO is locked; receipts
  (3c) refer to them only after that.
- A product's unit can change while a draft holds a fractional quantity (`UNIT_LOCKED` checks only
  stock movements): receipts must check whole units again.
- The loser of a delete-versus-edit or delete-versus-issue race gets 404 (the draft is gone)
  rather than 409. Issue reads the vendor outside the write, so a vendor deactivated in that
  instant can still be issued to.
- An unrecognised `status`, `from` or `to` is ignored, while a malformed `vendorId` or `storeId`
  matches nothing (as on the stock lists).
- The product-delete-versus-PO-save race stays deferred to go-live.

---

## 🧾 Purchases — Phase 3c contract (goods receipts: validators + Swagger, no endpoints yet)

The **Goods Receipts** endpoints are documented in Swagger with a "contract preview" note and
return 404 until implemented: `GET /goods-receipts` (cross-store list),
`GET/POST /stores/{storeId}/goods-receipts` and `GET /stores/{storeId}/goods-receipts/{goodsReceiptId}`.
There is no PATCH or DELETE: receipts are final.

Decisions (approved 2026-10-28, all as the tech lead recommended):

1. Posted on create: no drafts. One call adds the stock and is final.
2. Any number of receipts per PO; the PO becomes `partially_received` / `received` from the line
   totals. Only `issued` and `partially_received` POs can be received.
3. No over-receipt (no tolerance in v1); extra goods go on a receipt without a PO.
4. Receipts without a PO: an active vendor and a `unitCost` on every line. Each receipt counts
   towards the vendor's documents (`VENDOR_IN_USE`).
5. Always the PO's store; routes under `/stores/{storeId}/goods-receipts` plus a cross-store list.
6. `unitCost` defaults to the PO line's and can be changed per line. VAT-exclusive weighted
   average, except an organization with no TRN adds input VAT to the stock cost. No landed cost.
   A different bill in 3d does not revalue stock. A variant-level `lastPurchase` is kept;
   `costPrice` is never changed.
7. Lines refer to `purchaseOrderLineId`; no PO `version` is sent, so simultaneous receipts do not
   block each other. A line id no longer on the PO is 409 `PURCHASE_ORDER_CHANGED`. The receipt
   bumps the PO's `version`, which locks it against an edit in progress.
8. `Idempotency-Key` required.
9. Numbered GRN-00001 per organization. New movement type `purchase`, source type `goods_receipt`.
10. Untracked goods are allowed and recorded (`stocked: false`) without a movement; product and
    variant delete must therefore also look at receipts.
11. Whole units are checked again at receipt.
12. `receivedDate` defaults to today in the store's timezone, cannot be in the future (or before
    the PO's `orderDate`); movements are dated at posting.
13. New permission `purchase:receive` (store scope) on org_admin, store_manager and
    inventory_clerk. A changed `unitCost` or a receipt without a PO also needs `purchase:order`.
14. No void: fix mistakes with an adjustment (or a 3e return).

- **Create body:** either `purchaseOrderId` (lines send `purchaseOrderLineId`, optional `unitCost`)
  or `vendorId` (lines send `variantId` and `unitCost`); plus optional `receivedDate`,
  `vendorReference` (≤50, the delivery note or invoice number), `notes` (≤1000), line `note`
  (≤200). 1-200 lines, each PO line / variant once. The validator enforces the either/or shape.
- **Response:** the receipt (vendor copy, PO ref, lines with `unitCost`, `subtotal`,
  `stockUnitCost`, `stockValue`, `stocked`, `quantityAfter`) and, on create against a PO, the
  updated PO so the screen can refresh without another call.
- **Costs are visible to `purchase:read`,** the same as on POs (changed from the tech-lead note to
  hide them without `inventory:read`: an inventory clerk already sees the same costs on the PO).
- **Error codes:** new `GOODS_RECEIPT_NOT_FOUND`, `PURCHASE_ORDER_CHANGED`,
  `RECEIVED_QUANTITY_EXCEEDS_ORDERED` (`meta: { ordered, received, remaining }`), plus the existing
  PO, vendor, variant, money and idempotency codes.
- **Other contract changes:** `PurchaseOrderLine.receivedQuantity` can no longer exceed
  `quantity`; `ProductVariant.lastPurchase` (optional while this is a preview, always present
  once receipts ship); `StockMovement` documents `purchase` / `goods_receipt`; product and
  variant delete docs add the goods-receipt in-use rule.

For the implementation:

- One `runStockTransaction`: re-read the PO with the session, check line ids and remaining
  quantities, conditional PO update (`receivedQuantityMilli`, status, `version + 1`), insert the
  receipt (number from the `DocumentCounter`), `applyMovement` per stocked line, update the
  variants' `lastPurchase`, `$inc` the vendor's `purchaseDocumentCount` for receipts without a PO.
- The `purchase:order` check for cost changes and no-PO receipts happens in the service (403 with
  `errors[0].field`), since it depends on the body.
- Make `ProductVariant.lastPurchase` required in the response schema.
- Add receipts to `syncIndexes`.

### Deploy note

Run `npm run migrate` (it includes `sync:system-roles`) so existing organizations' org_admin,
store_manager and inventory_clerk roles receive `purchase:receive`.

Testing: `tests/unit/goodsReceiptValidator.test.ts` pins the contract (Swagger examples parse,
the against-PO / without-PO line shapes, duplicates, quantities, costs, dates, text limits);
`tests/integration/goodsReceiptContract.test.ts` covers role seeding and the sync for existing
organizations, role scope rules for the new key, the 404 preview routes and the OpenAPI document.
1111 tests pass.

---

## 🧾 Purchases — Phase 3c implementation (goods receipts)

The Goods Receipts endpoints are live behind the Phase 3c contract.

- **Model:** `GoodsReceipt` (organization + store scoped, no soft delete) is final: the model
  refuses update and delete queries, like the stock ledger. It keeps the vendor copy (the PO's
  issue copy against a PO), `purchaseOrderNumber`, and per line the cost received
  (`unitCostMinor`), the cost that went into stock (`stockUnitCostMinor`), `stocked` and
  `quantityAfterMilli`. `sequence` orders the lists; `DocumentCounter` gained the
  `goods_receipt` type (GRN-00001).
- **Posting** runs in the idempotency transaction, all or nothing: the counter, one `purchase`
  movement per stocked line through `stockLedger.applyMovement` (source `goods_receipt` with the
  GRN number), the PO's received quantities and status, and each variant's `lastPurchase`.
  Receiving always adds stock, whatever `allowNegativeStock` says.
- **PO concurrency:** no PO version is sent. The PO is read inside the transaction and written
  back with `$inc` on the received lines (arrayFilters) conditional on `{ version, status }`,
  so two receipts of one PO conflict and the transaction retries with fresh reads: a line can
  never go above its ordered quantity. Receiving bumps the PO `version`, so an edit someone had
  open gets `PURCHASE_ORDER_VERSION_CONFLICT`, and from the first receipt the PO is locked.
- **Error order** against a PO: 400 future `receivedDate`, 404 PO, 409 status, 400 date before
  the PO's `orderDate`, 409
  `PURCHASE_ORDER_CHANGED` (line ids gone after an edit), 400 line costs and whole units (the unit
  is checked again), 403 cost change without `purchase:order`, 409
  `RECEIVED_QUANTITY_EXCEEDS_ORDERED` (one item per line).
- **purchase:order** is checked in the service (`canOrder` from the controller): a receipt
  without a PO (403 on `vendorId`, before anything else) or a line cost other than the PO line's
  (403 on `lines[i].unitCost`). Sending the PO's own cost is not a change.
- **Without a PO:** the vendor must be active and its `purchaseDocumentCount` goes up (so it
  cannot be deleted); goods only, inactive products and variants allowed.
- **No TRN:** `stockUnitCost` = `unitCost` + VAT at the PO line's rate (or, without a PO, the
  product's or default rate), only for a `vat_registered` vendor and a `standard` product.
- **Last purchase:** `ProductVariant.lastPurchase` (cost, date, vendor name, receipt) is set on
  every posting; `costPrice` is never touched. Shown on product responses under the same rule as
  `costPrice` (null for callers who cannot see costs). Now always present in the schema.
- `purchaseOrder.service` exports `storeToday`, `taxRatesFor`, `lineTax` and
  `toPurchaseOrderDetail` for receipts. `scripts/syncIndexes.ts` lists `GoodsReceipt`.

### Deploy note

Run `npm run migrate` (builds the goods receipt indexes). Roles already have `purchase:receive`
from the contract's sync.

Testing: `tests/integration/goodsReceipts.test.ts` (31 tests: partial and complete receipts,
over-receipt, a PO edited since loaded, PO locking and close, PO status and store checks, a
deactivated vendor, cost changes and the average, whole units re-checked, dates, receipts without
a PO, vendor in use, line error collection, untracked goods, negative stock, no-TRN costs, last
purchase and its visibility, idempotency, four concurrent receipts of one PO, permissions per
role, a deactivated store, reads, lists, filters and narrowing). `goodsReceiptContract.test.ts`
was flipped to the live routes.

### pos-tester review

Fixed: searching receipts by a partial prefix (`G`, `GR`, `GRN`) built `^GRN-GRN` and matched
nothing. A term that is a prefix of `GRN-` now matches every number.

Open for a decision (not changed):
- Input VAT in the stock cost (no TRN) is rounded per unit, as the contract documents
  (`stockValue = quantity × stockUnitCost`). On very cheap items the VAT can round to 0 per unit
  (0.005 BHD at 5%), so stock is slightly under-valued compared with VAT on the line total.
- `lastPurchase` follows posting time, not `receivedDate`: a backdated receipt entered late
  replaces a newer purchase's cost (matches "most recently posted").

Reviewed and holding: strict response schemas, concurrency (numbering, one PO from many
receipts, receipts racing PO edit / cancel / close and vendor delete, vendor document count),
atomicity under forced failures, idempotency across stores, users and organizations, tenant and
store isolation, permission edge cases (equal cost in other spellings, 403 before 409, custom
roles), ledger math across currencies, `lastPurchase` visibility on every product response,
hostile bodies and queries, dates and timezones. New:
`tests/integration/goodsReceiptReview.test.ts` (85 tests). 1227 tests pass.

---

## 🧾 Purchases — Phase 3d contract (vendor bills + payments: validators + Swagger, no endpoints yet)

The **Vendor Bills** and **Vendor Payments** endpoints are documented in Swagger with a "contract
preview" note and return 404 until implemented: `GET/POST /bills`, `GET /bills/{billId}`,
`POST /bills/{billId}/void`, `GET/POST /vendor-payments`, `GET /vendor-payments/{paymentId}`,
`POST /vendor-payments/{paymentId}/void`. No PATCH or DELETE: both are void-only.

Decisions (approved 2026-11-13; the user chose the tech lead's recommendation on every open call):

1. Organization-level, not under `/stores`: one vendor invoice often covers several stores.
2. Numbered BILL-00001 / PAY-00001 per organization (new `DocumentCounter` types at
   implementation).
3. Posted on create: no drafts, edits or deletes. Statuses `unpaid`, `partially_paid`, `paid`,
   `void`; `overdue` is worked out on read from `dueDate`, never stored.
4. Goods lines reference `goodsReceiptId` + `goodsReceiptLineId`; variant, product and store come
   from the receipt. Quantity defaults to what is unbilled, `unitCost` to the receipt's.
5. One bill can cover several receipts (any stores) of the same vendor (`VENDOR_MISMATCH`
   otherwise); one receipt line can be split across bills.
6. **Billing more than was received is refused** (`BILLED_QUANTITY_EXCEEDS_RECEIVED`), tracked
   by a `billedQuantity` on the receipt line. Over-invoicing is settled with a 3e debit note.
7. A price different from the receipt is kept as `costVariance`; stock is never revalued.
8. **Lines without a receipt are service products only** (no free-text expenses in v1); goods
   need a receipt (`GOODS_REQUIRE_RECEIPT`). Delivery charges are expenses, not landed cost.
9. VAT per line, same rule as POs (vendor `vat_registered` and product `standard`); the rate
   defaults from the receipt's PO line, product or org default and can be set to match the
   invoice (`taxRateId`, or `null` for none). A bill-level `vatAdjustment` of at most 5 minor
   units either way absorbs invoice-total rounding. `overseas` vendors: 0 VAT, treatment copied.
10. No TRN: a VAT figure different from the receipt's estimate shows up in `costVariance`;
    stock cost is not adjusted (accepted).
11. Organization currency only.
12. Void only, with `version` and a required `reason`. A bill with payments that are not void
    cannot be voided (`BILL_HAS_PAYMENTS`); voiding gives back `billedQuantity` and frees the
    vendor invoice number.
13. One payment, one vendor, split across one or more open bills; partial payments allowed;
    `amount` must equal the allocations' sum. **No overpayment or advances in v1**
    (`PAYMENT_EXCEEDS_DUE`).
14. Methods `cash`, `bank_transfer`, `cheque`, `card`, `other` plus `reference`; no bank account
    or cash drawer link (revisit with shifts).
15. Voiding a payment reverses all its allocations in one step.
16. Dates in the organization's timezone: `billDate` / `paymentDate` not in the future;
    `billDate` not before a billed receipt's `receivedDate`; `paymentDate` not before a paid
    bill's `billDate`; `dueDate` defaults to `billDate + paymentTermsDays`, not before `billDate`.
17. `vendorInvoiceNumber` required, unique per vendor among bills that are not void
    (case-insensitive): `DUPLICATE_VENDOR_INVOICE`.
18. **New permissions `purchase:bill` and `purchase:pay`** (organization scope) on accountant;
    org_admin gets them from the catalog. Not on store roles. Reading needs `purchase:read` from
    an organization-scoped role; store staff see only `billedQuantity` on receipts.
19. Bills and payments count toward the vendor's `purchaseDocumentCount`; an inactive vendor can
    still be billed and paid.
20. `Idempotency-Key` on bill create, payment create and both voids. Conditional `$inc` on the
    receipt line's billed quantity and the bill's paid amount so races retry, as in 3c.
21. Product and variant delete must also refuse when a goods receipt line or bill line uses the
    variant (closes the 3c gap: untracked goods and services left no stock history).

- **Bill response:** vendor copy, `vendorInvoiceNumber`, dates, `overdue`, `subtotal`, `tax`,
  `vatAdjustment`, `total`, `paid`, `balanceDue`, `costVariance`, `version`; lines with `kind`,
  receipt ref, store, `receivedUnitCost`, tax, `costVariance`; `payments` (void ones included).
- **Payment response:** vendor, date, `amount`, `method`, `reference`, allocations; on create and
  void also the bills touched, after the change.
- **Error codes:** new `BILL_NOT_FOUND`, `VENDOR_PAYMENT_NOT_FOUND`, `VENDOR_MISMATCH`,
  `GOODS_REQUIRE_RECEIPT`, `VAT_ADJUSTMENT_TOO_LARGE`, `DUPLICATE_VENDOR_INVOICE`,
  `BILLED_QUANTITY_EXCEEDS_RECEIVED`, `BILL_VERSION_CONFLICT`, `BILL_STATUS_CONFLICT`,
  `BILL_HAS_PAYMENTS`, `PAYMENT_EXCEEDS_DUE`, `VENDOR_PAYMENT_VERSION_CONFLICT`,
  `VENDOR_PAYMENT_STATUS_CONFLICT`, plus the existing vendor, receipt, variant, tax rate, money and
  idempotency codes.
- **Other contract changes:** `GoodsReceiptLine.billedQuantity` (optional while in preview);
  product, variant and vendor delete docs name bills and payments.

For the implementation:

- `Bill` and `VendorPayment` models (organization scoped, no soft delete); partial unique index
  on `{ organizationId, vendorId, vendorInvoiceNumberLower }` where status ≠ void.
- `billedQuantityMilli` on goods receipt lines (only field of a receipt that ever changes).
- A claim variant of the vendor that does not require `isActive`.
- Org-scope read check for `purchase:read` (store roles get 403).
- The product/variant delete check, added to `syncIndexes` as needed.

### Deploy note

Run `npm run migrate` (it includes `sync:system-roles`) so existing organizations' org_admin and
accountant roles receive `purchase:bill` and `purchase:pay`.

Testing: `tests/unit/billValidator.test.ts` pins the contract (Swagger examples parse, goods and
service line shapes, duplicates, dates, `vatAdjustment`, payment sum equality in exact
thousandths, methods, voids); `tests/integration/billContract.test.ts` covers role seeding and
the sync for existing organizations, role scope rules for the new keys, the 404 preview routes
and the OpenAPI document. 1258 tests pass.

---

## 🧾 Purchases — Phase 3d implementation (vendor bills + payments)

The Vendor Bills and Vendor Payments endpoints are live behind the Phase 3d contract
(`/bills`, `/vendor-payments`; the "contract preview" notes are gone from Swagger).

- **Models:** `Bill` and `VendorPayment` (organization scoped, no soft delete; delete and replace
  queries are refused). A bill keeps the vendor copy, per line the receipt it bills (id, number,
  date, line id, store), `receivedUnitCostMinor`, tax, totals and `costVarianceMinor`, plus
  `goodsReceiptIds` for the receipt filter. `activeInvoiceKey` (the lower-cased vendor invoice
  number, null once void) carries the partial unique index, so a voided invoice number can be
  entered again. `DocumentCounter` gained `bill` (BILL-00001) and `vendor_payment` (PAY-00001).
- **Goods receipts** gained `lines[].billedQuantityMilli`. Receipts stay final: the model now
  accepts one kind of `updateOne`, an `$inc` of lines' billed quantities, and refuses everything
  else. Receipts posted before 3d have no field; it reads as 0 and the room check uses
  `$not: { $gt }` so a missing field matches. Receipt responses always include `billedQuantity`.
- **Posting a bill** runs in the idempotency transaction: each goods line raises its receipt
  line with a conditional `$inc` (only while there is room), the vendor's
  `purchaseDocumentCount` goes up, then the counter and the bill. Two bills of one receipt write
  the same document, so one aborts with a write conflict and retries into
  `BILLED_QUANTITY_EXCEEDS_RECEIVED`. A duplicate invoice number committed in between is turned
  into `DUPLICATE_VENDOR_INVOICE`.
- **Error order** (create bill): 400 vendor, 404 receipts / receipt lines (all at once), 400 line
  problems (vendor mismatch, goods on a service line, unknown variant or tax rate, costs, whole
  units; all at once), 400 `vatAdjustment`, 400 dates, 409 duplicate invoice, 409 over-billing
  (one item per line).
- **VAT:** the default rate is the receipt's PO line rate, else the product's, else the org
  default; an explicit `taxRateId` (or `null`) overrides it. VAT is charged only for a
  `vat_registered` vendor (as copied onto the bill) and a `standard` product. `vatAdjustment`
  must fit the currency, be at most 5 minor units either way, and cannot make the bill's VAT
  negative. A bill whose total is 0 is posted as `paid`.
- **costVariance:** with a TRN, `subtotal − quantity × receipt unitCost`; without, `total −
  quantity × receipt stockUnitCost`. Stock, its cost and `lastPurchase` are never touched.
- **Whole units:** a sent quantity of a whole-number unit must be whole, except exactly the
  quantity left to bill (the unit may have changed since receiving).
- **Payments:** amounts are parsed against the currency and must sum exactly; then 404 bills,
  400 `VENDOR_MISMATCH`, 409 `BILL_STATUS_CONFLICT`, 400 `paymentDate`, 409
  `PAYMENT_EXCEEDS_DUE` (each collected across allocations). Each bill is written on
  `{ _id, version }` with `$inc` of `paidMinor` and `version`, so racing payments retry and the
  second is refused. Payments also count toward the vendor's documents.
- **Voids:** a bill (version first, then status, then `BILL_HAS_PAYMENTS` naming the posted
  payments) gives its receipt lines their quantities back and frees the invoice number; the
  vendor keeps counting it. A payment void reverses every allocation and moves each bill back to
  `partially_paid` or `unpaid`. Both return 200 (`sendIdempotent` takes a status code now).
- **Reads:** `purchase:read` from an organization-scoped role (`authorize` with no store), so
  store roles get 403. `overdue` is worked out with today in the organization's timezone; the
  `overdue=true` filter uses the same rule.
- **Catalog:** product and variant delete are refused (`PRODUCT_IN_USE` / `VARIANT_IN_USE`) when
  any goods receipt line or bill line uses the variant. New indexes on `lines.variantId` for
  receipts and bills. `scripts/syncIndexes.ts` lists `Bill` and `VendorPayment`.

### Deploy note

Run `npm run migrate` (builds the bill, payment and receipt `lines.variantId` indexes). Roles
already have `purchase:bill` and `purchase:pay` from the contract's sync.

Testing: `tests/integration/bills.test.ts` (26 tests: whole-line defaults, numbering and due
dates, price variance, partial and over-billing, a race on one receipt line, several stores plus a
service line, collected line errors, unknown receipts and vendor, whole units, explicit and no
VAT, a vendor that is not registered, `vatAdjustment` bounds, no-TRN variance, dates, duplicate
invoice numbers and reuse after void, idempotency, bill voids and their conflicts, payments
partial and full, payment voids, overpayment and other refusals, a race on one bill, every list
filter, permissions per role, `billedQuantity` for store staff, catalog and vendor delete rules,
receipt immutability). `billContract.test.ts` was flipped to the live routes. A 3c review test
that deleted a received product through the API now expects 409 and soft-deletes it directly.

### pos-tester review

Fixed:
- Line total, bill total and cost variance used plain `+`/`-`: a huge cost overflowed into a
  database validation message. They go through `sumMoney` now (400 `AMOUNT_OUT_OF_RANGE`).
- The "VAT adjustment cannot make VAT negative" check ran after the duplicate-invoice and
  over-billing checks; pricing now runs first, so it answers 400 `VAT_ADJUSTMENT_TOO_LARGE` as
  documented.

Open for a decision (not changed):
- Schema failures return `errors[].path` without `field` (global handler, all routes).
- A bill with a total of 0 is posted as `paid` (it cannot be paid, only voided).
- A positive `vatAdjustment` is accepted on a bill where no line charges VAT.
- Without a TRN, `stockUnitCost` is rounded per unit and bill VAT per line, so a bill at the
  received price can show a 0.001 variance (follows the contract formula).
- Vendor or product delete racing a bill create can slip past the in-use checks (same class as
  the deferred catalog delete races).

Reviewed and holding: response schemas on every route, error codes, fields and order, VAT and
variance rounding in BHD and AED, timezone edges, races (one receipt line, one bill, payment vs
bill void, double voids, duplicate invoices, first counter use, one idempotency key twice at once),
atomicity under forced failures, tenant isolation on every route and filter, store roles and
custom roles, receipts posted before 3d, hostile ids, queries and bodies. The receipt update guard
keeps accepting `$setOnInsert`: Mongoose adds it for timestamps on every update. New:
`tests/integration/billReview.test.ts` (63 tests). 1347 tests pass.

Requestly: `docs/requestly/section-12-bills-payments.postman_collection.json` (117 requests).

## Phase 3d cleanup: open review questions settled

Changed:
- **Schema errors carry `field`** (global handler, every route). Each Zod issue gets `field` in
  request notation (`lines[0].quantity`, `variants[1].barcodes.isbn`), the same notation as
  service-raised details, so the frontend maps every 400 by `errors[].field`. `path`, the Zod `code`
  and `message` stay for existing clients. Swagger's shared `validation400` documents the shape.
- **Positive `vatAdjustment` needs VAT on the lines.** A bill whose lines charge no VAT (vendor not
  VAT-registered, or every product exempt/zero-rated) refuses a positive adjustment with 400
  `VAT_ADJUSTMENT_WITHOUT_VAT` (`errors[0].field` = `vatAdjustment`): it would claim input VAT the
  invoice does not show. `"0.000"` stays allowed; a negative one was already refused there
  (`VAT_ADJUSTMENT_TOO_LARGE`, VAT cannot go negative).

Kept as is:
- A bill with a total of 0 is posted as `paid`.
- Without a TRN a bill at the received price can show a 0.001 cost variance; it follows the
  contract formula and has no effect without a ledger.
- Vendor/product delete racing a bill create joins the deferred catalog delete races, to be fixed
  in one hardening PR after 3e and before Phase 4 sales.

1348 tests pass.

---

## 🧾 Purchases — Phase 3e contract (vendor returns + debit notes: validators + Swagger, no endpoints yet)

The **Vendor Returns** and **Debit Notes** endpoints are documented in Swagger with a "contract
preview" note and return 404 until implemented: `GET /vendor-returns` (all stores),
`GET/POST /stores/{storeId}/vendor-returns`, `GET /stores/{storeId}/vendor-returns/{vendorReturnId}`,
`GET/POST /debit-notes`, `GET /debit-notes/{debitNoteId}`, `POST /debit-notes/{debitNoteId}/apply`,
`POST /debit-notes/{debitNoteId}/void`. Returns have no edit, delete or void.

Decisions (approved 2026-11-17; the user chose the tech lead's recommendation on every call):

1. **Two documents.** A vendor return moves stock and belongs to a store (RTN-00001). A debit
   note is money and belongs to the organization (DN-00001), always against one bill (the
   invoice it corrects, as GCC VAT rules expect).
2. Every return line names a goods receipt line of **this store** and the return's vendor. That
   line supplies the vendor, the cost and the ceiling (`returnedQuantity` ≤ received).
3. Returns are posted on create and final, like receipts. Goods sent back by mistake come in again
   on a new receipt.
4. **Unbilled first.** A return uses up the receipt line's unbilled quantity before anything
   else. That part creates no debit note, only a lower `billableQuantity`. The billed rest is
   credited on a bill line that **the client names** (`billId` + `billLineId`, needed only when
   `quantity` > `billableQuantity`, `BILL_LINE_REQUIRED` otherwise). One debit note is created
   per bill credited, in the same transaction.
5. Return credit: quantity × the bill line's `unitCost`, VAT reversed at the bill line's rate.
   A bill line's credits from returns and price adjustments together never exceed its
   `subtotal`.
6. Stock leaves at the store's **current average cost**, so the average stays unchanged. The
   new movement type is `vendor_return`. Untracked goods are recorded with `stocked: false`.
   There is no quarantine bucket: the stock must be on hand (`INSUFFICIENT_STOCK`). Return
   damaged goods before adjusting them out.
7. Return reasons are a fixed list: `damaged`, `expired`, `wrong_item`, `excess`, `other`, one
   per return. `vendorReference` holds the vendor's RMA number.
8. **Price adjustment debit notes** (`POST /debit-notes`) need a `billId`, a `reason`, and
   VAT-exclusive `amount` per bill line (goods or service). They never revalue stock or change
   `costVariance`.
9. **Credit applies to the note's own bill first**, up to its `balanceDue`. Bills gain
   `credited`, `balanceDue = total − paid − credited`, and status counts credit like payment.
   Anything left over is **unapplied vendor credit** (`status: open`), applied to the same
   vendor's open bills with `POST /debit-notes/{id}/apply`. Vendor cash refunds come in 3e.2.
10. Price adjustments can be voided (with `version` and `reason`), which reverses every
    application. A return's note cannot (`DEBIT_NOTE_FROM_RETURN`).
11. A bill credited by a debit note that is not void cannot be voided (`BILL_HAS_CREDITS`).
12. **New permission `purchase:return`** (store scope), seeded on store_manager. org_admin gets it
    from the catalog, and custom store roles can hold it. It is not on inventory_clerk. Price
    adjustments, apply and void need `purchase:bill`. A return's own debit notes need no bill
    permission, because their amounts come from the bill. Debit note reads need `purchase:read`
    from an organization-scoped role. Return costs (average cost) are null without
    `inventory:read`.
13. Dates: `returnDate` uses the store's timezone; it can't be in the future, before a returned
    receipt's `receivedDate`, or before a credited bill's `billDate`. A return's note takes the
    `returnDate`. `debitNoteDate` uses the organization's timezone; it can't be in the future or
    before the bill's `billDate`.
14. Returns and debit notes count toward the vendor's `purchaseDocumentCount`. Deactivated
    vendors are fine; deactivated stores cannot return.
15. `Idempotency-Key` on return create, debit note create, apply and void. Conditional `$inc` on
    the receipt line, bill line and bill so races retry, as in 3c and 3d.
16. Product and variant delete also refuse when a return line or debit note line uses the
    variant.

- **Error codes:** new `VENDOR_RETURN_NOT_FOUND`, `DEBIT_NOTE_NOT_FOUND`, `BILL_LINE_MISMATCH`,
  `RETURNED_QUANTITY_EXCEEDS_RECEIVED`, `BILL_LINE_REQUIRED`, `CREDITED_QUANTITY_EXCEEDS_BILLED`,
  `CREDIT_EXCEEDS_BILLED`, `CREDIT_EXCEEDS_AVAILABLE`, `CREDIT_EXCEEDS_DUE`,
  `DEBIT_NOTE_VERSION_CONFLICT`, `DEBIT_NOTE_STATUS_CONFLICT`, `DEBIT_NOTE_FROM_RETURN`,
  `BILL_HAS_CREDITS`. Existing vendor, receipt, bill, stock, money and idempotency codes are
  reused.
- **Other contract changes (optional in the schemas while in preview):** `GoodsReceiptLine`
  gains `returnedQuantity` and `billableQuantity`. `Bill`/`BillSummary` gain `credited`, and
  `Bill` gains `debitNotes`. `BillLine` gains `returnedQuantity` and `credited`. The
  product/variant/vendor delete docs name returns and debit notes. The `purchase:bill` label now
  covers debit notes.

For the implementation:

- `VendorReturn` model (store and organization scoped) and `DebitNote` model (organization
  scoped). Add `vendor_return` / `debit_note` `DocumentCounter` types and the `vendor_return`
  movement and source type.
- Receipt lines: `returnedQuantityMilli` and `returnedUnbilledMilli` (billing room = received −
  billed − returned unbilled). The receipt update guard allows these two `$inc`s besides
  `billedQuantityMilli`.
- Bill lines: `returnedQuantityMilli` and `creditedMinor`. Bills: `creditedMinor`, with status
  computed from paid + credited (`statusForPaid` callers, payment `PAYMENT_EXCEEDS_DUE` against
  the new `balanceDue`).
- The product/variant in-use check and `lines.variantId` indexes on both new collections.

### Deploy note

Run `npm run migrate` (it includes `sync:system-roles`) so existing organizations' org_admin and
store_manager roles receive `purchase:return`.

Testing: `tests/unit/vendorReturnValidator.test.ts` pins the contract: Swagger examples parse,
reasons, the bill line pair, duplicates, amounts, apply and void.
`tests/integration/vendorReturnContract.test.ts` covers role seeding and the sync for existing
organizations, store-scope custom roles, the 404 preview routes, the OpenAPI paths and schemas,
and that the new receipt and bill fields are optional. 1371 tests pass.

---

## 🧾 Purchases — Phase 3e implementation (vendor returns + debit notes)

The contract from PR #24 is live. The preview notes are gone, and the new receipt and bill fields
(`returnedQuantity`, `billableQuantity`, `credited`, `debitNotes`) are always present.

- **Models:** `VendorReturn` is store-scoped, immutable and numbered RTN-. `DebitNote` is
  organization-scoped, numbered DN-, and changes only through applications and void. New
  `DocumentCounter` types are `vendor_return` and `debit_note`. There is a new `vendor_return`
  movement type and source type (the stock history docs had promised `purchase_return`; they now
  say `vendor_return`).
- **Receipt lines:** gain `returnedQuantityMilli` and `returnedUnbilledMilli`.
  `billableMilli = quantity − billed − returnedUnbilled` now drives the bill's default quantity,
  the over-billing check and the `$inc` ceiling. The receipt update guard accepts the two new
  counters.
- **Bill lines:** gain `returnedQuantityMilli`, `creditedMinor` and `creditedTaxMinor`. VAT
  credited on a line is capped at the line's VAT, and the credit that takes the rest of the
  subtotal takes exactly the rest of the VAT. So several returns of one line add up to the line's
  VAT to the fil.
- **Bills:** gain `creditedMinor`. `balanceDue = total − paid − credited`. Status counts payments
  and credit alike (`statusForPaid(total, paid + credited)` in payments, payment voids, notes and
  applications). A payment over the credited balance is refused with `PAYMENT_EXCEEDS_DUE`.
- **Returns:**
  - Each line takes unbilled goods first. The billed rest is credited on the named bill line at
    its `unitCost`, capped at what the line has left.
  - One debit note is created per bill, applied to that bill as far as it owes. Any leftover
    stays as open vendor credit.
  - Stock always has to be on hand, even with `allowNegativeStock`. The receipt line is written
    only while its three counters are as read.
  - Untracked goods are recorded with no movement.
  - Return costs are null without `inventory:read` for the store, in the list and the detail.
- **Debit notes:** price adjustments; applying spare credit to the same vendor's open bills; void
  of price adjustments only (reverses every application and the bill lines' credit).
  `BILL_HAS_CREDITS` refuses a bill void while any debit note that isn't void credited the bill.
- **Product/variant delete:** no new check. Every return line is on a goods receipt and every debit
  note line is on a bill, and both are already in-use checks that are never deleted.
- **Routes:** `/stores/:storeId/vendor-returns` (mounted before the stock router, like receipts),
  `/vendor-returns`, `/debit-notes`. `scripts/syncIndexes.ts` lists both new models.

### Deploy note

Run `npm run migrate` for the new indexes (`purchase:return` was seeded with the contract).

Testing:
- `tests/integration/vendorReturns.test.ts` (19 tests):
  - unbilled-first returns, credit on the named bill line, exact VAT over several returns;
  - paid bills keeping vendor credit, and applying it (every 409);
  - price adjustments and their void, `BILL_HAS_CREDITS`, payments after credit;
  - stock needed even with negative stock allowed, dates, every 400/404 code;
  - idempotent replay, permissions and hidden costs;
  - lists and filters, and strict response schemas.
- The contract test now checks that the routes are live and the new fields required.
- 1390 tests pass.
- Not yet covered: races (two returns of one receipt line, a return racing a bill or a
  payment). They rely on the same write-conflict pattern as 3c/3d; a pos-tester review should
  add them.

Requestly: `docs/requestly/section-13-vendor-returns.postman_collection.json` (87 requests).

---

## 🧾 Purchases — Phase 3e review fixes

pos-tester review of the 3e implementation, plus the open questions it raised (decided 2026-11-18).

- **Credit rounding (bug):** returning a fractional-quantity line in parts could leave the line
  short by 0.001 (e.g. 200.8 kg returned as 2 × 100.4), so the bill never settled. The return
  that takes a line's last creditable quantity now credits all of the line's remaining subtotal
  (VAT already worked that way).
- **Another store's bill:** a return now only sees bills with a line for its own store. Any
  other bill is `BILL_NOT_FOUND`, so a store role can no longer learn another store's bill
  numbers or quantities from the 400/409 messages. Crediting was never possible across stores
  (the bill line must bill this store's receipt line).
- **`billId` when not needed:** still checked when sent. The validator and Swagger text now say
  so instead of "ignored".
- **`stocked` on a return line** now comes from the receipt line as received, not from the
  product's current `trackInventory`. Goods that added no stock take none away.
- **`voidDebitNote`:** the defensive plain `Error` (a 500) is now `BILL_STATUS_CONFLICT` (409).
- Left as designed: a fully paid bill keeps the return's credit on the note as vendor credit;
  a duplicate receipt line is already refused by the validator.

Testing: 10 new tests in `tests/integration/vendorReturns.test.ts` (29 in all):
- the rounding case;
- 7 races: two returns of one receipt line, two returns competing for the same stock, a return
  vs a bill, a return's credit vs a payment, a price adjustment vs a payment, and two
  applications of one note (to two bills and to the same bill). No concurrency bugs found.
- another store's bill, and untracked-at-receipt goods.

1400 tests pass.

---

## 🔒 Catalog delete races (hardening before Phase 4)

These were deferred on 2026-10-17. A delete checked "nothing references this" and then wrote, while
a save that added a reference committed in between. MongoDB transactions only conflict when both
write the same document, so both succeeded and left a dangling reference.

**Pattern (`src/services/catalogClaims.service.ts`):** every write that adds a reference also
writes the referenced document (a hidden counter, `$inc`) inside its own transaction. Every delete
re-checks its references and writes the document in one transaction. Whichever is second conflicts
and is retried. The retry then either refuses the delete as in use, or finds the document gone and
reports the usual not-found error.

- **Category ↔ product:** product create, and an update that changes `categoryId`, claim the
  category (`treeVersion`, the same counter subcategories claim). A lost race gives
  `CATEGORY_NOT_FOUND` (400) or `CATEGORY_IN_USE` (409).
- **Tax rate ↔ product:** product create/update claim a new `taxRateId` (`TaxRate.claimVersion`).
  `deleteTaxRate` now re-reads the rate and counts products inside a transaction. A lost race
  gives `TAX_RATE_NOT_FOUND` (400) or `TAX_RATE_IN_USE` (409).
- **Product/variant delete ↔ purchase documents and stock:** the in-use checks (stock history,
  receipts, bills, open POs) now run inside the delete's transaction, which writes every variant.
  Claims on `ProductVariant.claimVersion`:
  - PO create, and edits that send `lines`;
  - receipts without a PO (a PO's variants are already held by the open PO);
  - bill service lines (goods lines are held by their receipts);
  - a variant's first stock movement in a store (`applyMovement`, only when it inserts the level
    row). Later movements need no claim, so busy variants stay out of the hot path at the till.

  A lost race gives `VARIANT_NOT_FOUND` (400) or `PRODUCT_IN_USE`/`VARIANT_IN_USE` (409).
- `claimVersion` is hidden from every response, like `treeVersion`. No new error codes.

### Deploy note

No migration: the new counters default to 0 and `$inc` creates them on older documents.

Testing: `tests/integration/deleteRaces.test.ts` (10 tests). Each fires the delete and the write
together 6 times and checks the database: never both succeed, nothing references a deleted
category, tax rate or variant, and the claim counters never show in responses.

Still open for Phase 4: sales lines will add another variant reference. Untracked goods sold at the
till leave no stock level, so a sale should claim like a bill service line.

---

## 🧾 Sales — Phase 4 plan and the 4a-1 contract (store, organization and product fields)

### Phase 4 plan (decided 2026-11-18)

Phase 4 is split into:
- **4a foundations:** 4a-1 fields and settings, then 4a-2 registers, customers and the till lookup.
- **4b** shifts / cash drawer.
- **4c** checkout.
- **4d** sale returns and voids.
- **4e** Z-report and VAT summary.

Vendor cash refunds (3e.2) moved to the go-live backlog. The catalog delete races were fixed first
(PR #27).

The user chose these 14 decisions:
1. **No credit sales in v1.** Every sale is fully paid (split tender allowed).
2. **Receipt numbering:** a series per store, with the store's prefix, restarting each fiscal year.
   Each sale stores its `registerId`, so per-register numbering (ZATCA) can come later.
3. **Voids:** a completed sale is never edited. A void is a full return document (its own
   credit-note series), only within the same open shift, and needs `sale:void`.
4. **Shifts:** a register needs an open shift to sell. Each sale carries `shiftId` + `registerId`.
5. **Invoice type:** a full tax invoice only when the customer has a TRN/GSTIN; otherwise a
   simplified invoice.
6. **India GST:** till sales are always intra-state (CGST+SGST, place of supply = the store). A full
   invoice to an out-of-state GSTIN is refused rather than issued wrongly.
7. **Rounding and discounts:** VAT is rounded per line and then summed. A cart discount is split
   across lines pro rata before VAT. Cash rounding (an org setting) applies to the cash tender only.
8. **Pricing:** one org-wide variant price, plus a price override that needs a permission.
9. **Payment methods:** a fixed set (cash, card, wallet, bank_transfer) with an optional reference. (Was `upi`; renamed to `wallet` on 2026-11-19, see the 4a-1 implementation.)
10. **Sale returns:** receipt required, same store, refund to the original tender.
11. **ZATCA Phase 1:** the QR code on Saudi receipts is built in 4c. Phase 2 integration comes later.
12. **Arabic names:** optional `nameAr` on products and `legalNameAr` on the organization and stores.
13. **Stores with no effective TRN** issue a plain receipt with no tax lines.
14. **Tech-lead 4a defaults** accepted in full (below).

### 4a-1 contract

The new request fields are validated and documented, but refused with 400 `VALIDATION_FAILED`
("arrives with the Phase 4a-1 implementation") until they are stored
(`src/utils/contractPreview.ts`). Requests without them work as before. New response fields are
optional while in preview.

- **Tax IDs (`src/utils/taxId.ts`):** normalised (spaces and hyphens removed, uppercased), then
  checked by country:
  - IN: a GSTIN, with its mod-36 check character and a known state code;
  - SA: 15 digits starting and ending with 3;
  - AE, BH: 15 digits;
  - elsewhere: 5-20 letters/digits.

  `src/config/gstStates.config.ts` lists the GST state codes, including the retired 25 and 28.
- **Stores:** new fields `legalName`, `legalNameAr`, `taxRegistrationNumber` (overrides the
  organization's), `phone`, `email`, `invoicePrefix`, `receipt.headerText` / `footerText`, and
  `address.stateCode`.
  - `stateCode` is India only, required there, and must match the GSTIN's first two digits.
  - An Indian store in another state must carry its own GSTIN.
  - `invoicePrefix` is 1-5 letters/digits, unique per organization (`INVOICE_PREFIX_TAKEN`) and
    fixed after the first sale (`INVOICE_PREFIX_LOCKED`). Numbers look like `PFX-YY-000123` and,
    for credit notes, `PFX-YY-R000045`, at most 16 characters.
  - Responses gain `effective` { legalName, legalNameAr, taxRegistrationNumber }.
- **Organization:**
  - `legalNameAr`;
  - `settings.fiscalYearStartMonth`: India 4, else 1; `FISCAL_YEAR_LOCKED` after the first sale;
  - `settings.sales.paymentMethods`: cash is always on;
  - `settings.sales.cashRounding`: a decimal step from the currency's allowed list
    (`CURRENCIES[].cashRoundingSteps`, returned as `cashRoundingSteps`);
  - `settings.sales.maxDiscountPercent`.

  The country of the currency now carries `fiscalYearStartMonth` and `defaultPaymentMethods`. The
  profile's `currency` object is limited to code, name and decimals.
- **Products:** `nameAr`, and `hsnOrSac` (goods: a 4/6/8-digit HSN not starting with 99; services: a
  6-digit SAC starting with 99). Both optional everywhere.

### For the 4a-1 implementation

- Store the fields and remove the `refuseUntilImplemented` calls.
- Run the service-level checks: store country vs stored values, IN `stateCode` required (backfill
  existing Indian stores), org TRN vs currency country, `cashRounding` against the allow-list, and
  `hsnOrSac` vs the stored product type on update.
- Seed GST 18% (default) and 5% as CGST+SGST for Indian organizations.
- Set org defaults from the country at signup.
- `DocumentCounter` gains `storeId` + `fiscalYear`. The migration drops the old
  `{organizationId, type}` unique index; the `$inc` moves into a `nextDocumentNumber` helper.

Testing:
- `tests/unit/phase4a1Validator.test.ts` (15): tax IDs, store, organization and product rules, and
  the currency and country config.
- `tests/integration/phase4a1Contract.test.ts` (5): preview refusals and the OpenAPI document.

### Frontend review of the Phase 4 needs (2026-11-19)

The frontend developer sent their Phase 4 wish-list
(`SynkSale-Phase4-Frontend-Needs-19-Nov-2026.pdf`). After a tech-lead review, the user accepted:
- **A.** `upi` becomes `wallet`: any digital wallet or instant payment (UPI in India, BenefitPay,
  STC Pay). The till labels it per country. Done in the 4a-1 implementation, before any sale exists.
- **B.** Shift breaks (lunch, prayer, short, personal) go into 4b. A shift on break cannot sell.
- **C.** Blind close: the cashier sees expected cash only after submitting the count, unless they
  hold a permission.
- **D.** Store cash settings (`tolerance`, `drawerLimit`, `payOutLimit`) are stored on the store, in
  4b, under `store:configure`.
- **E.** Loyalty stays deferred: customers get no `loyaltyPoints`.

Corrections for the later contracts:
- **4c, sales:**
  - `invoiceType` is `full | simplified | plain` and is stored on the sale.
  - The sale `discount` is an amount.
  - `registerId` comes from the shift.
  - Extra errors: no invoice prefix, shift on break, shift/register mismatch, and an out-of-state
    GSTIN on a full invoice.
  - The server's `zatcaQr` is the only QR code printed.
- **4a-2, customers and registers:**
  - Phone lookup is exact match plus "starts with", with at least 4 digits and at most 4 results.
  - Any till user can list registers.
- **4b, shifts:**
  - Opening float and drawer limits are per register.
  - `/cash-sessions` is the filtered shift list, not a separate resource.
- **4d, history:** transaction history filters by `variantId`.
- **4e, reports:** the daily report uses the store's timezone.
- **Purchasing (approved):**
  - `GET /goods-receipts?billable=true`, through an indexed counter on the receipt.
  - `onOrder` on store stock.

### 4a-1 implementation (2026-11-19)

The contract fields are now stored. `refuseUntilImplemented` has no callers left; it stays for the
next contract PR.

- **Stores** (`store.service.ts`):
  - Every response, the list included, goes through `storeView()`: all 4a-1 fields are present
    (null when unset), plus `effective`.
  - `effective.legalName` falls back to the organization's legal name, then its name, so a receipt
    always has one.
  - `assertTaxIdentity()` checks country, state code and TRN together on create, and on an update
    that touches any of them:
    - an Indian store needs a `stateCode` (an older one without it gets a 400 on its next update);
    - other stores must not have one;
    - the store's own TRN must fit its stored country;
    - an Indian GSTIN must start with the store's state code;
    - an Indian store using the organization's GSTIN must be in that GSTIN's state.
  - `invoicePrefix` is unique through a partial unique index, `{organizationId, invoicePrefix}`
    where it is a string (409 `INVOICE_PREFIX_TAKEN`, also on a lost race). Once the store has a
    sale number it is fixed (409 `INVOICE_PREFIX_LOCKED`).
- **Organization** (`organization.service.ts`):
  - `salesSettings()` fills in the country defaults for organizations created before 4a-1.
  - The profile always has `legalNameAr`, `fiscalYearStartMonth`, `paymentMethods` (stored in the
    fixed order cash, card, wallet, bank_transfer), `cashRounding`, `maxDiscountPercent` and
    `cashRoundingSteps`.
  - `cashRounding` must equal a step from the currency's list, and is stored in that list's
    spelling (`0.1` becomes `0.100`).
  - The TRN is checked against the currency's country. In India it is refused while a store in
    another state has no GSTIN of its own.
  - `FISCAL_YEAR_LOCKED` applies once any sale number exists.
  - A currency change (only possible before any product exists) resets the fiscal year to the new
    country's, unless one is sent, and clears a rounding step the new currency does not allow. The
    currency checks run first, so `CURRENCY_LOCKED` still wins.
- **Signup:** stores the country's fiscal year and payment methods (all four everywhere). It seeds
  the country's tax rates from `CountryDefinition.defaultTaxRates`, which replaced
  `standardTaxRate`: India gets GST 18% (default) and 5%, each as CGST and SGST halves.
- **Products:** `nameAr` and `hsnOrSac` are stored and returned. On update, `hsnOrSac` is checked
  against the stored type, which cannot change.
- **Counters** (`documentNumber.service.ts`):
  - `nextDocumentNumber({organizationId, type, storeId?, fiscalYear?}, session)` replaces the six
    inline `$inc` calls.
  - `DocumentCounter` has `storeId` and `fiscalYear` (null for organization-wide series), new
    types `sale_invoice` and `sale_credit_note`, and the unique index
    `{organizationId, type, storeId, fiscalYear}`. Older counters read as null and keep counting.
    `sync:indexes` drops the old index.
  - `hasSaleNumbers()` backs both locks.
  - `fiscalYearOf()` (using the store's local date) and `formatSaleNumber()` are ready for 4c.
- **Migration:** `npm run migrate:phase4a1`, now part of `npm run migrate`.
  - It stores the fiscal year and payment method defaults on older organizations.
  - It gives Indian stores a `stateCode`, taken in this order:
    1. the store's own GSTIN;
    2. a match of `address.state` against a GST state name;
    3. the organization's GSTIN.
  - Stores it cannot resolve are printed, so someone can set them by hand.
- **Naming:** the sale payment methods constant is now `SALE_PAYMENT_METHODS`, so it no longer
  shares a name with the vendor payment `PAYMENT_METHODS` in `bill.validator.ts`.

Testing:
- `tests/integration/phase4a1.test.ts` (20), replacing the contract test. It covers:
  - store identity and `effective`;
  - prefix uniqueness, the race and the lock;
  - India state and GSTIN rules;
  - organization settings, rounding, TRN, the fiscal lock and a currency change;
  - product HSN/SAC;
  - per-store and per-year counters, and an older counter carrying on;
  - the migration;
  - OpenAPI fields marked required.
- `tests/unit/phase4a1Validator.test.ts` (18): adds fiscal year boundaries in the store's
  timezone, the number format and length, and the GST/VAT seed lists.
- Updated to the new shapes:
  - the organization profile tests;
  - the signup seeding test (India's GST rates and defaults);
  - the Indian store fixture in `store.test.ts`, which now has `stateCode`.

1448 tests pass.

---

## 📦 Purchasing: receipts left to bill and stock on order (2026-11-19)

These are two requests from the frontend developer's 18 November note, approved in the Phase 4
frontend review. Each one replaces client-side work.

- **`GET /goods-receipts?billable=true`** (on both the store list and the cross-store list):
  - It lists only receipts with goods left to bill, the ones a new vendor bill can pick from.
    `false` lists the rest, and any other value is ignored.
  - Summaries gain a `billable` boolean.
  - The receipt stores `billableQuantityMilli`, the sum of each line's quantity minus billed
    minus returned-unbilled. It is set when the receipt is posted. After that it moves only by
    `$inc`, in the same update as the line counters:
    - in `moveBilledQuantity` (bill, edit and void);
    - in the vendor return, by the unbilled part.
  - `isBilledQuantityUpdate` accepts that path.
  - Three partial indexes (`billableQuantityMilli > 0`) serve the store, organization and vendor
    lists without scanning lines.
- **Backfill:** `npm run migrate:receipt-billable`, now part of `npm run migrate`.
  - It recomputes the total for every receipt in one pipeline update per document, so it is
    atomic against a concurrent bill and safe to run on a live database.
  - It uses the raw collection, because the model refuses every update except a counter `$inc`.
  - A receipt billed before the backfill runs gets a wrong total for a moment; the backfill
    corrects it.
- **`onOrder`** on `GET /stores/:storeId/stock` items and on each store entry of
  `GET /products/:productId/stock`:
  - It counts ordered minus received across the lines of `issued` and `partially_received`
    POs (`ON_ORDER_PURCHASE_ORDER_STATUSES`). A line can't go below 0.
  - Drafts don't count: they have not been sent to the vendor.
  - It comes from one aggregation per page through `onOrderByVariantAndStore()` in
    stock.service, which uses the `{organizationId, lines.variantId, status}` index.

Testing:
- `vendorReturns.test.ts` "billable receipts" (3):
  - the total through posting, partial and full bills, unbilled and billed returns, and a bill
    void;
  - the filter combined with vendor, store and cross-store lists;
  - the backfill.
- `goodsReceipts.test.ts` "onOrder" (2): drafts, issued POs, partial receipts, other stores,
  cancel and close, plus the product stock view.

1453 tests pass.

---

## 🔑 Tenant self-service auth (2026-11-20, PR #31)

From the frontend developer's 20 November note (items 1a and 2).

- `GET /auth/me?storeId=` returns `storeRole: { _id, name, slug, scope }` or null (no storeId,
  not assigned there, role deleted). For display only: features are gated on `permissions`.
- `PATCH /auth/me` changes `firstName` / `lastName` only. The schema is strict, so a role, store
  access, email or `isActive` in the body is a 400. Email can't be changed (it is the login).
- `POST /auth/change-password` checks `currentPassword` (wrong: 400 on that field, not 401, so
  the client's logout interceptor is not tripped). One update, conditioned on the old hash,
  stores the new hash and replaces every refresh token with a new one for this device, and the
  response is a new token pair like `/auth/refresh`. A simultaneous change gets
  `409 PASSWORD_CHANGED_CONCURRENTLY`. `hashPassword` is shared with the user pre-save hook.
- **Declined:** adding `sale:refund` to the Cashier template. `sync:system-roles` would push it
  into every existing organization, and system-role permissions can't be edited, so no shop could
  take it back. Refunds stay manager-only; a manager approval at the till is designed in 4d.

Testing: `tenantSelfService.test.ts` (12). 1465 tests pass.

---

## 🧾 Sales — Phase 4a-2 contract (registers, customers, till: validators + Swagger, no endpoints yet)

The **Registers**, **Customers** and **Till** endpoints are documented in Swagger with a
"contract preview" note and return 404 until implemented:

- `GET/POST /stores/{storeId}/registers`, `GET/PATCH/DELETE /stores/{storeId}/registers/{registerId}`
- `GET/POST /customers`, `GET /customers/lookup?phone=`, `POST /customers/import`,
  `GET/PATCH/DELETE /customers/{customerId}`
- `GET /stores/{storeId}/till/lookup?code=`, `GET /stores/{storeId}/till/items`

Built on the Phase 4 decisions, the frontend review of 19 November and the 20 November note
decisions (customer bulk import in 4a-2; cashier refunds stay manager-only).

### Registers

1. A register is one till in a store: `name` (unique per store, case-insensitive,
   `REGISTER_NAME_TAKEN`) and `isActive`. Opening float, drawer limit and the current shift are
   per register and arrive in 4b.
2. **Every store starts with one:** creating a store creates `Register 1`, and the 4a-2
   migration gives each existing store one, so the till works without set-up.
3. Listing and reading need only access to the store (every cashier picks a register), and work
   for a deactivated store. Create, edit and delete need `store:configure` there.
4. Delete only a register that has never had a shift (`REGISTER_IN_USE` from 4b); deactivate
   otherwise. A register with an open shift can't be deactivated (`REGISTER_HAS_OPEN_SHIFT`,
   from 4b). No `Idempotency-Key`: a retried create hits the name rule.

### Customers

5. Organization-wide. Fields: `name` and `phone` (required), `email`, `address`
   (line1, line2, city, state, postalCode; printed on a full tax invoice),
   `taxRegistrationNumber`, `notes`, `isActive`. Read-only: `stateCode` (India, from the
   GSTIN's first two digits) and `saleCount`. No loyalty points or wallet (decision E). The
   frontend's `city` is `address.city`.
6. **Phone matching** (`src/utils/phone.ts`, `phoneKey`): digits only; a leading `+` or `00`
   marks an international number. The organization's calling code is removed (also when typed
   without `+` but followed by a full national number). The trunk 0 is removed in AE, SA and
   IN. A foreign number is kept whole with a `+` prefix. Countries gain `callingCode`,
   `nationalNumberLength` and `trunkZero`.
7. **Phone is unique per organization** by that key, deactivated customers included:
   `409 CUSTOMER_PHONE_EXISTS` with `errors[0].meta.customerId`, so the till attaches the
   existing customer. That also makes create safe to retry, so there is no `Idempotency-Key`.
   A deleted customer's number is free again.
8. The tax number is checked for the organization's country with `taxIdProblem`, like a
   store's (BH/AE 15 digits, SA starts and ends with 3, IN GSTIN with check character).
9. **Lookup:** `GET /customers/lookup?phone=` normalises the input the same way, needs at least
   4 digits, and returns `match` (exact, active) and up to 4 `suggestions` (starts with, active,
   shortest first, never the match). Not "contains" (Phase 4 review).
10. **Import:** `POST /customers/import` takes 1–1000 `rows`. The body checks only the shape;
    each row is validated on its own. The answer is a `200` with a result per row (`created`,
    `duplicate` with the existing or earlier row's `customerId`, `invalid` with `errors`) and a
    summary. Existing customers are never changed, so a file can be sent again. It is optional
    for the frontend, which said one create per row was fine.
11. Delete only a customer with no sales (`CUSTOMER_HAS_SALES`); deactivate otherwise. A
    deactivated customer is hidden from the lookup and (4c) can't be attached to a new sale.
12. **New permissions** (store scope, so they fit store roles): `customer:read` (cashier,
    store_manager, accountant), `customer:create` (cashier, store_manager), `customer:manage`
    (store_manager: edit, import, delete). org_admin gets all three from the catalog. Customer
    routes check them held anywhere (`authorizeAnyScope`), like vendor reads.

### Till

13. `GET /stores/{storeId}/till/lookup?code=` uses the matching of `GET /products/lookup`
    (barcode with or without hyphens, or SKU). Unknown: `404 PRODUCT_NOT_FOUND`. Deactivated
    variant or product: `409 PRODUCT_INACTIVE`.
14. `GET /stores/{storeId}/till/items` lists active variants of active products: search by
    name, SKU or barcode prefix, `categoryId` with subcategories, sorted by name, page size 50.
15. Both need `sale:create` at an active store and return `TillItem`: variant and product ids,
    display name, `nameAr`, SKU, barcodes, type, unit, `hsnOrSac`, category, image, the
    organization-wide `sellingPrice`, `pricesIncludeTax`, `taxPreference`, `taxRate` with its
    components, `trackInventory` and `stockOnHand` at this store. **Never a cost.**

- **Error codes:** new `REGISTER_NOT_FOUND`, `REGISTER_NAME_TAKEN`, `REGISTER_IN_USE` and
  `REGISTER_HAS_OPEN_SHIFT` (both from 4b), `CUSTOMER_NOT_FOUND`, `CUSTOMER_PHONE_EXISTS`,
  `CUSTOMER_HAS_SALES`, `PRODUCT_INACTIVE`. `PRODUCT_NOT_FOUND` is reused.

### For the 4a-2 implementation

- `Register` model (organization and store scoped; unique `{storeId, nameKey}` among
  non-deleted). Create `Register 1` in the store-create transaction. Add a migration step for
  existing stores and wire it into `npm run migrate`.
- `Customer` model: `phoneKey` with a unique partial index `{organizationId, phoneKey}` (not
  deleted). That index also serves the anchored starts-with lookup and the duplicate check.
  Map an `11000` on it to `CUSTOMER_PHONE_EXISTS` with the existing id. Add `saleCount`
  (`$inc` in 4c) and a `stateCode` derived on save.
- Import: validate each row with `createCustomerSchema`, dedupe phone keys within the file, look
  existing keys up in one `$in` query, then `insertMany({ ordered: false })`. Treat an `11000`
  from a concurrent create as `duplicate`.
- Till: reuse `lookupProduct`'s matching and `buildProductView`'s naming, and read
  `StockLevel` for this store in one query per page. Read nothing cost-related.
- 4b uses `claimRegister` on shift open, which is what blocks deleting a used register.

### Deploy note

Run `npm run migrate` (it includes `sync:system-roles`) so existing organizations' roles receive
`customer:read`, `customer:create` and `customer:manage`.

Testing:
- `tests/unit/phase4a2Validator.test.ts` (14) covers:
  - phone normalisation for BH, AE, SA and IN, foreign numbers, and partial input;
  - the Swagger examples (including a valid GSTIN);
  - customer, register and import rules.
- `tests/integration/phase4a2Contract.test.ts` (7) covers:
  - role seeding and the sync for existing organizations, and that cashiers still lack
    `sale:refund`;
  - the 404 preview routes;
  - the OpenAPI paths and schemas, and that no till item property is a cost.

---

## 🧾 Sales — Phase 4a-2 customers implemented (2026-11-23)

The **Customers** endpoints are live (registers and the till are still contract previews):
`GET/POST /customers`, `GET /customers/lookup?phone=`, `POST /customers/import`,
`GET/PATCH/DELETE /customers/{customerId}`. Built as contracted, plus the 22-Nov frontend note.

- **Model** `src/models/customer.model.ts`: organization-scoped. `phoneKey` (the national number,
  `src/utils/phone.ts`) is unique per organization among non-deleted customers, so deactivated
  customers keep their number and deleted ones free it. `nameKey` backs the search. `stateCode`
  (India, from the GSTIN) and `phoneKey` are set by the service, which knows the organization's
  country. `saleCount` starts at 0 (4c increments it).
- **Duplicates:** `409 CUSTOMER_PHONE_EXISTS` with `errors[0].meta = { customerId, isActive, name }`
  (22-Nov note: the till shows "Attach/Reactivate {name}?"). Checked before saving, and a lost
  race on the unique index (`11000`) is mapped to the same error naming the winner.
- **Lookup:** `match` is the active exact key; `suggestions` are up to 4 other active customers
  whose key starts with the input, sorted by key length then key (aggregate with `$strLenCP`).
  Fewer than 4 digits after normalising is `400` on `phone`.
- **List:** newest first. `search` matches a prefix of any word of the name, the normalised phone
  (4+ digits), an email prefix or a TRN prefix. Filters `isActive`, `hasTaxRegistrationNumber`.
- **Delete:** a conditional `updateOne` on `saleCount` not > 0, so a 4c sale incrementing it can't
  interleave; otherwise `409 CUSTOMER_HAS_SALES` with `meta.saleCount`.
- **Import:** each row is validated with `createCustomerSchema` plus the country's tax number
  rule; phone keys are deduped within the file and against existing customers in one `$in`
  query; new rows get their `_id` before writing (so an in-file duplicate can name it) and are
  written with one `insertMany({ ordered: false })`. A row that loses to a concurrent create
  is reported as a `duplicate` of the winner, and in-file duplicates of it are re-pointed.
- **Permissions:** `authorizeAnyScope` with `customer:read` (reads, lookup), `customer:create`
  (create) and `customer:manage` (edit, import, delete).
- `Customer` was added to `scripts/syncIndexes.ts`.

### Deploy note

Run `npm run sync:indexes -- --apply` (part of `npm run migrate`) to build the customer indexes.

Testing: `tests/integration/customers.test.ts` (32) covers create, phone forms and meta, foreign
numbers, tax number rules (BH, IN with `stateCode`), lookup, list search and filters, update,
delete, import, per-role permissions and tenant isolation. `phase4a2Contract.test.ts` no longer
expects customer routes to answer 404. 1518 tests pass.

---

## 🧾 Sales — Phase 4a-2 registers implemented (2026-11-23)

The **Registers** endpoints are live (the till is still a contract preview):
`GET/POST /stores/{storeId}/registers`, `GET/PATCH/DELETE /stores/{storeId}/registers/{registerId}`.

- **Model** `src/models/register.model.ts`: organization+store scoped. `name` is unique per store
  among non-deleted registers, case-insensitively (`nameKey`, `REGISTER_NAME_TAKEN`), so a deleted
  name is reusable. `shiftCount` (hidden) is what 4b's `claimRegister` increments on shift open.
- **"Register 1" with every store:** `createStore` now creates the store and its register in one
  transaction (`createDefaultRegister`), so a failed store create leaves nothing behind.
- **Migration** `npm run migrate:registers` (part of `npm run migrate`): gives every non-deleted
  store that has never had a register its "Register 1". A store that deleted its registers is
  left alone, so re-runs are no-ops.
- **Access:** mounted before the store stock router with `scopeToStoreAllowInactive`, so a
  deactivated store can be set up before it opens. Reads need only access to the store; writes
  need `store:configure` there.
- **Delete:** a conditional `updateOne` on `shiftCount` not > 0; otherwise `409 REGISTER_IN_USE`
  with `meta.shiftCount`. `REGISTER_HAS_OPEN_SHIFT` on deactivate arrives with 4b.
- `Register` was added to `scripts/syncIndexes.ts`.

### Deploy note

Run `npm run migrate`: it builds the register index and gives existing stores "Register 1".

Testing: `tests/integration/registers.test.ts` (18) covers the default register and the
store-create rollback, list/get, names, rename, deactivate, delete, access per role, deactivated
stores, tenant isolation and the migration. `phase4a2Contract.test.ts` now expects only the till
routes to answer 404. 1536 tests pass.

---

## 🧾 Sales — Phase 4a-2 till catalog reads implemented (2026-11-23)

`GET /stores/{storeId}/till/lookup?code=` and `GET /stores/{storeId}/till/items` are live. With
customers and registers this completes 4a-2: no contract-preview routes remain.

- **Lookup** (`src/services/till.service.ts`): `findByCode` was extracted from `lookupProduct` in
  `product.service.ts`, so the till and `GET /products/lookup` share the matching (barcode
  with or without hyphens, then SKU). A deactivated variant or product is
  `409 PRODUCT_INACTIVE` with `errors[0].meta = { productId, variantId, name }` (22-Nov note:
  a one-tap reactivate for managers).
- **Items:** one aggregate over active `ProductVariant`s, `$lookup` into active products (scoped
  by hand: the tenant plugin does not reach inside `$lookup`), search on product `nameKey`,
  variant `skuKey` or `scanCodes` prefix, category with descendants, sorted by product name
  then variant order, `$facet` for count and page. Default page size 50.
- **TillItem** is built from selected fields only (no cost or last purchase is read): price
  from `sellingPriceMinor`, `pricesIncludeTax` from `salesSettings`, the tax rate with its
  components (standard items only), and `stockOnHand` from this store's `StockLevel` (null when
  the product doesn't track inventory).
- **Access:** mounted at `/stores/:storeId/till` with `scopeToStore` (the store must be active)
  and `authorize("sale:create")`.

Testing: `tests/integration/till.test.ts` (18) covers the lookup (shape, per-store stock, hyphens,
SKU, not found, inactive product and variant with meta), the item list (active only, search,
category with subcategories, paging, pricesIncludeTax, zero-rated), no costs, and access.
`phase4a2Contract.test.ts` dropped its 404 preview test. 1552 tests pass.

---

## 🧾 Sales — Phase 4b contract (shifts and the cash drawer: validators + Swagger, no endpoints yet)

The **Shifts** endpoints are documented in Swagger with a "contract preview" note and return 404
until implemented:

- `POST /stores/{storeId}/shifts` (open), `GET /stores/{storeId}/shifts` (list), `GET /shifts/current`
- `GET /stores/{storeId}/shifts/{shiftId}`, `POST …/{shiftId}/breaks`, `POST …/{shiftId}/breaks/end`,
  `POST …/{shiftId}/close`, `POST …/{shiftId}/counts`, `POST …/{shiftId}/cash-movements`

Built on Phase 4 decision 4 (an open shift is required to sell) and the 19 November frontend
review: B (breaks), C (blind close), D (store cash settings), the cash drawer fields and the
"cash sessions are the shift list" correction.

### Shifts

1. A shift is one cashier on one register: `openingCash` (pre-filled by the till from the
   register's new `lastClosingCash`) and an optional note-by-note `openingCount`. **One running
   shift per register and one per cashier** in the whole organization (`REGISTER_BUSY` with the
   other shift and cashier, `SHIFT_ALREADY_OPEN` with the caller's shift). Register must be
   active (`REGISTER_INACTIVE`). No `Idempotency-Key`: a retried open gets
   `SHIFT_ALREADY_OPEN` with the id.
2. **Breaks:** `lunch | prayer | short | personal`. `on_break` blocks selling (4c
   `SHIFT_ON_BREAK`), cash movements and counts. Only the shift's own cashier starts and ends
   them.
3. **Close:** `countedCash` with an optional `count`. The count lines must add up
   (`COUNT_TOTAL_MISMATCH` with `meta.countTotal`). The response reveals expected, variance and
   `varianceStatus` (`balanced | over | short` against the store's tolerance, kept as it was
   at close). Closing during a break ends the break. A manager with `shift:manage` can **force
   close** another cashier's shift (`closedBy`, `forceClosed: true`).
4. **Blind close:** while a shift runs, `cash.expected` / `cash.variance` are null for a caller
   without `shift:read`.
5. `GET /shifts/current` returns the caller's running shift in any store (or null), so the till
   no longer has to keep it in localStorage.
6. The list serves Shift Management, Cash Sessions (`status=closed`, `variance`, `from`, `to`
   as the store's local days) and the float pre-fill. Without `shift:read` a caller sees only
   their own shifts. The daily totals report stays in 4e.
7. Shift figures: `transactionCount`, `totalSales`, `totalRefunds`, `netSales`,
   `salesByMethod` (`cash | card | wallet | bank_transfer`, decision A), all zero until 4c, and
   `cash` with the 4e report's names (`opening, salesCash, refundsCash, payIns, payOuts, drops,
   expected, counted, variance`). `drawerOverLimit` prompts a drop.

### Cash drawer

8. **Movements:** `pay_in` (change_float, from_safe, correction, other), `pay_out` (petty_cash,
   supplier, refund_outside, staff, other), `drop` (to_safe, bank_deposit, other); `other` needs
   a `note`. Numbered `CM-00001` across the organization. Final once saved; fixed by an opposite
   movement. `Idempotency-Key` required (money moves). Refused: a pay-out above the store's
   `payOutLimit` (`PAY_OUT_LIMIT_EXCEEDED`), a pay-out or drop above the expected drawer cash
   (`INSUFFICIENT_DRAWER_CASH`; `meta.available` only for `shift:read`).
9. **Counts:** `opening` (with open), `mid` (`POST …/counts`, recorded only) and `close`. Lines
   are `{ value, quantity }`, each value once, at most 30; the frontend owns the denomination
   list.
10. **Settings:** store `cashSettings: { tolerance, payOutLimit }` and register `drawerLimit`
    (per register, as the review corrected; "0" means none), under `store:configure`. Both are
    in the validators now and refused with `VALIDATION_FAILED` ("arrives with the Phase 4b
    implementation") until stored. Register responses gain `drawerLimit`, `lastClosingCash` and
    `currentShift` (busy registers in the picker).

### Permissions

11. `shift:read` (store scope): every shift of the store with expected cash and variance.
    store_manager and accountant; org_admin from the catalog.
12. `shift:manage` (store scope): force close, cash movements and counts on another cashier's
    shift. store_manager; org_admin from the catalog. Cashiers get neither, so their close is
    blind. Run `npm run sync:system-roles` (part of `npm run migrate`) on deploy.

- **Error codes:** new `SHIFT_NOT_FOUND`, `SHIFT_ALREADY_OPEN`, `SHIFT_CLOSED`, `SHIFT_ON_BREAK`,
  `SHIFT_NOT_ON_BREAK`, `REGISTER_BUSY`, `REGISTER_INACTIVE`, `COUNT_TOTAL_MISMATCH`,
  `PAY_OUT_LIMIT_EXCEEDED`, `INSUFFICIENT_DRAWER_CASH`. `REGISTER_HAS_OPEN_SHIFT` and
  `REGISTER_IN_USE` (4a-2) take effect.

### For the 4b implementation

- `Shift` model (organization and store scoped) with an `isOpen` flag and two unique partial
  indexes on it: `{registerId}` and `{organizationId, cashierId}`. Open runs `claimRegister`
  (`$inc shiftCount` on an active register) in the same transaction.
- Store the cash figures as minor units on the shift and `$inc` them in the movement's
  transaction (4c/4d will `$inc` sales and refunds the same way), so expected cash is never
  re-summed. `CashMovement` collection with a `cash_movement` counter.
- Register `drawerLimit` (minor units, 0 default); `lastClosingCash` and `currentShift`
  written on close and open. Store `cashSettings` (minor units). Remove the
  `refuseUntilImplemented` calls.

Testing: `shiftValidator.test.ts` (13) and `phase4bContract.test.ts` (7: role seeding and sync,
cash settings refused, Swagger paths and schemas). 1572 tests pass.

---

## 🛡️ Admin portal — Super Admin audit log, organization search and suspension (2026-12-03)

The admin portal (repo `synk-sale-pos-admin-portal`) was blocked on small Super Admin endpoints.
Agreed on 2026-12-01 as the first item before the 4b build. The billing filter waits for billing.

### Organizations (`/platform/organizations`)

1. **Search and sort:** `q` matches the name, contact email, applicant email or slug,
   case-insensitive, anywhere in the text, matched literally (regex characters escaped, first
   100 characters used). `sort=newest|oldest` by `createdAt`; unknown values mean newest.
2. **Reviewer:** every Super Admin organization response (list, get, approve, reject, suspend,
   reactivate) adds `reviewedBy: { id, name }` and `reviewedAt`: the approver on approved
   organizations, the rejecter on rejected ones, null while pending. A deleted reviewer keeps
   the id with `name: null`.
3. **Suspend / reactivate:** `POST /:id/suspend { reason }` (5-500 chars) and
   `POST /:id/reactivate`. Only `approved` organizations (`409 ORGANIZATION_NOT_APPROVED`);
   `409 ORGANIZATION_ALREADY_SUSPENDED` / `ORGANIZATION_NOT_SUSPENDED` otherwise. Suspension
   sets `isActive: false` plus `suspendedBy`, `suspendedAt`, `suspensionReason` (cleared on
   reactivation; the audit log keeps the reason) and revokes every session of the organization,
   so users sign in again after reactivation. The transition is one conditional update, so two
   concurrent suspends cannot both succeed.
4. **Refresh gap closed:** `POST /auth/refresh` did not check the organization. A suspended
   organization's till could keep refreshing tokens that every call then refused (a refresh
   loop). Refresh now refuses with 401 when the organization is not approved or suspended, the
   same checks as the authenticate middleware.

### Audit log (`GET /platform/audit-logs`)

5. Every organization's entries, newest first, with `organization { id, name }`,
   `actor { id, name, email }` and `target { id, label }` looked up by id. Soft-deleted users,
   stores, roles and products still show by name; a deleted role falls back to the name in its
   `before` snapshot. Filters: `category` (action prefix: user, role, store, product,
   organization), `organizationId`, `from`/`to` (ISO, or a bare date = that UTC day). Lenient
   like other lists: unknown category or malformed id → empty page.
6. **Platform actions are audited:** `organization.approved`, `organization.rejected`,
   `organization.suspended`, `organization.reactivated`, recorded under the organization acted
   on with the Super Admin as actor (approve/reject had only a Winston log line before).
7. New indexes `{createdAt: -1}` and `{organizationId: 1, createdAt: -1}` on `auditlogs`. Run
   `npm run migrate` (its `sync:indexes` step) on deploy.

Testing: `platformAdminPortal.test.ts` (28: search, sort, reviewer, suspend/reactivate with the
refresh check and the race, audit log filters and labels, auth). 1600 tests pass.

---

## 🧾 Sales — Phase 4b contract additions after the frontend sign-off (2026-12-03)

The frontend signed off the 4b contract (PR #36) and built against it behind
`VITE_FEATURE_SHIFT_API`. It asked for three additions, all accepted. Still contract preview:
the routes answer 404 until the 4b implementation.

### Additions

1. **Cash movement lists** (the Movements tab of Cash Management):
   `GET /stores/{storeId}/cash-movements` and `GET /cash-movements?storeId=` across stores.
   Filters `type` (one or comma-separated), `reason`, `shiftId`, `registerId`, `q` (number,
   note, reference, recorder's name; literal, case-insensitive), `from`/`to`, paging. Newest
   first. Rows are `CashMovementListItem`: the movement plus `store`, `register` and `cashier`
   (whose drawer; `recordedBy` may be a manager).
2. **Shifts across stores:** `GET /shifts?storeId=` with the store list's filters. Chosen over
   `storeId=all` on the store route, which would have made one path both store-scoped and not.
   Shifts gain `store: { id, name }`.
3. **Expected cash on counts:** `CashCount` gains `expectedCash`, `variance`, `varianceStatus`,
   kept as they were at the moment of the count (tolerance of that moment). null on `opening`
   counts, and null while hidden (running shift, caller without `shift:read`), like the shift's
   `cash`. The `close` count matches the shift's figures.

### Rules for the lists across stores

- Every store the caller can access; a `storeId` they cannot access is 403.
- Visibility per store: without `shift:read` in a store, only the caller's own shifts there and
  the movements on them. A user with `shift:read` in one store and only `sale:create` in another
  sees all of the first and their own in the second.
- `from`/`to` are each store's local days: they filter on the shift's `date` and on a new
  movement `date` (the store's local day recorded), so one query is right across time zones.

### Answers to the frontend's questions

- More decimals than the currency: refused with `400 VALIDATION_FAILED`, never rounded.
- Register `currentShift` and `lastClosingCash` ship with the 4b implementation.
- Force close: `shift:manage` at the store is all another person needs (no `sale:create`).
  The Swagger "Who" lines now say so.
- `REGISTER_BUSY` names the cashier in the message, with `{ shiftId, cashier }` in meta.
- Store cash settings are set with `PATCH /stores/:storeId` (`cashSettings`).

### For the 4b implementation (in addition to the earlier list)

- `CashMovement` stores `date` and the recorder's name (for `q`), with indexes
  `{organizationId, storeId, createdAt}` and `{organizationId, shiftId}`.
- A `mid` count computes expected cash from the shift's running figures and stores the snapshot
  with the count; the `close` count stores the same values as the shift.

Testing: 2 validator tests, 1 contract test (404 previews) and new path and schema-field checks in the OpenAPI test. 1603 tests pass.

---

## 🧾 Sales — Phase 4b-1 shifts implemented (2026-12-03)

The shift half of Phase 4b, built to the signed-off contract (#36, #38). The cash drawer
(mid counts, pay-ins/outs/drops, movement lists) is 4b-2 and stays contract preview (404).

### Endpoints now live

`POST /stores/:storeId/shifts` (open), `GET /stores/:storeId/shifts`, `GET /shifts`
(across stores), `GET /shifts/current`, `GET /stores/:storeId/shifts/:shiftId`,
`POST …/breaks`, `POST …/breaks/end`, `POST …/close`. Register `drawerLimit`,
`lastClosingCash`, `currentShift` and store `cashSettings` are stored and returned (the
`refuseUntilImplemented` calls are gone). `REGISTER_HAS_OPEN_SHIFT` and `REGISTER_IN_USE` apply.

### How it is built

1. **`Shift` model** (organization + store scoped, never deleted). Money in minor units. Cash
   figures are running totals (`openingCashMinor`, `salesCashMinor`, `refundsCashMinor`,
   `payInsMinor`, `payOutsMinor`, `dropsMinor`) that 4c/4d/4b-2 will `$inc`; expected cash is
   their sum, never re-summed from documents. Counts are embedded (opening, mid, close), each
   with the expected cash and variance of its moment.
2. **One running shift per register and per cashier:** `isOpen` with two partial unique indexes,
   plus open claiming the register (`currentShiftId: null` → the new shift, `$inc shiftCount`,
   `isActive: true`) in the same transaction as the insert. A lost race is re-checked and
   answered with `SHIFT_ALREADY_OPEN` (caller first, so a retried open gets its own shift) or
   `REGISTER_BUSY` (names the cashier).
3. **Deactivating a register** is conditional on `currentShiftId: null` in the same write, so it
   cannot slip under an open (`REGISTER_HAS_OPEN_SHIFT`).
4. **Close** reads the shift inside the transaction (a concurrent `$inc` conflicts and retries),
   computes expected, variance and status against the store's tolerance (kept on the shift),
   ends a running break, appends the close count, and frees the register
   (`currentShiftId: null`, `lastClosingCashMinor` = counted). Force close: another person needs
   only `shift:manage`; `forceClosed`, `closedBy` record it.
5. **Breaks:** conditional on the status they leave (`open` ↔ `on_break`), so a double press is
   `SHIFT_ON_BREAK` / `SHIFT_NOT_ON_BREAK`. Own cashier only.
6. **Visibility:** blind close per the contract; lists per store (`storesWithPermission` for
   `shift:read` and `sale:create`). New `runOrganizationWide()` (requestContext) lets a
   store-scoped request ask organization-wide questions ("does this cashier have a running
   shift in any store?") while staying organization-scoped.
7. Reads, breaks and close accept a deactivated store (its running shifts can be closed);
   opening needs an active store.

### Decisions

- **More decimals than the currency:** `400 TOO_MANY_DECIMALS`, the code every other money field
  uses. The contract and my message to the frontend said `VALIDATION_FAILED`; the Swagger is
  corrected. Same 400, the frontend shows the message.
- `cashMovements` on a shift is `[]` until 4b-2.

### Deploy note

Run `npm run migrate`: `sync:indexes` (now including `Shift`) creates the two partial unique
indexes. Existing registers and stores need no backfill (defaults: no limit, tolerance 0).

Testing: `shifts.test.ts` (32: open and its races, current, get, lists and per-store visibility,
breaks and their race, close incl. variance, blind close, force close, close race, deactivated
store, register guards, drawerOverLimit, the frontend checklist's shift steps); the 4b contract
tests now check stored cash settings. 1636 tests pass.

## 🧾 Sales — Phase 4b-2 cash drawer implemented (2026-12-07)

The second half of Phase 4b, built to the signed-off contract (#36, #38). With it, every 4b
route in Swagger is live and the frontend can turn on `VITE_FEATURE_SHIFT_API`.

### Endpoints now live

`POST /stores/:storeId/shifts/:shiftId/counts` (mid count),
`POST /stores/:storeId/shifts/:shiftId/cash-movements` (pay-in, pay-out, drop; Idempotency-Key),
`GET /stores/:storeId/cash-movements` and `GET /cash-movements` (the Movements tab). A shift's
detail now returns its `cashMovements`, oldest first.

### How it is built

1. **`CashMovement` model** (organization + store scoped, never edited or deleted). Numbered
   `CM-00001` per organization (new DocumentCounter type `cash_movement`). Carries the shift's
   cashier (`cashierId`, `cashierName`) so the lists can name the drawer's owner and apply "own
   shifts only" without a join; `recordedBy` may be a manager. `date` is the store's local day.
2. **Recording a movement** runs inside the Idempotency-Key transaction: the shift is read with
   the session, the pay-out limit (store `cashSettings.payOutLimit`, 0 = none) and the drawer
   cash (pay-out or drop at most the expected cash) are checked, then the shift's
   `payIns`/`payOuts`/`drops` is `$inc`ed (conditional on `status: open`), the number taken and
   the movement saved, all or nothing. A concurrent sale, movement or close conflicts and retries.
3. **Mid count** reads the shift inside its transaction like close, and pushes a `mid` count with
   the expected cash, variance and status (store tolerance now) of that moment. It changes no
   figures.
4. **Who:** the shift's own cashier (with `sale:create`) or `shift:manage`, as for close. Both
   need the shift `open`: `SHIFT_ON_BREAK` on a break, `SHIFT_CLOSED` after close.
5. **Blind close:** the count's expected/variance and the shift's expected are null for a caller
   without `shift:read` while the shift runs. `INSUFFICIENT_DRAWER_CASH` names the available cash
   (message and `meta.available`) only to callers with `shift:read`.
6. **Lists:** newest first; filters `type` (comma list), `reason`, `shiftId`, `registerId`, `q`
   (number, note, reference, recorder's name; literal, first 100 characters), `from`/`to` on
   `date`. Visibility as for shifts: everything where the caller has `shift:read`, their own
   shifts' movements where they have only `sale:create` (shared `visibilityAcrossStores()`).

### Deploy note

Run `npm run migrate` (`sync:indexes` now includes `CashMovement`). No backfill.

Testing: `cashDrawer.test.ts` (mid counts, movements incl. numbering, replay, limits, drawer
cash, manager on another's drawer, drawer limit, close variance; lists and visibility). The 4b
contract test's "404 until implemented" check is replaced by a sign-in check. 1651 tests pass.

## 🔐 Auth — POST /auth/verify-password for the till lock screen (2026-12-07)

Asked for in the frontend's updates log (Backend Handbook, "Till screen lock", 3 Dec). The lock
screen used to unlock by calling `POST /auth/login`, which added a refresh-token session on every
unlock.

- `POST /auth/verify-password { password }`: authenticated, strict body. Correct → **204** with no
  body; creates no session and changes nothing.
- Wrong → **400 `VALIDATION_FAILED` on `password`**, not the 401 the note suggested: as for
  change-password, a 401 would trip the frontend's refresh/logout interceptor on the first wrong
  try. The till keeps counting wrong attempts and signs out after 5.
- Not rate limited yet: it must be covered when the sign-in rate limit and lockout ship (still
  deferred).
- The note's other ask (login's `organization` includes `slug`) was already true.

Testing: 4 tests in `tenantSelfService.test.ts`. 1655 tests pass.

## ⭐ Loyalty points — settings, accounts and adjustments (2026-12-07)

The parts of the frontend's Loyalty API Handoff that can ship before checkout. Earning and using
points arrive with 4c (`POST /sales`, `loyalty: { redeemPoints }`) and taking them back with 4d
(returns). No temporary `/loyalty/sale` or `/loyalty/return` endpoints (decided 3 Dec).

### Endpoints

- `settings.loyalty` on `GET`/`PATCH /organization` (the handoff says `/organization/settings`;
  the existing route is `/organization`, so the field sits next to `settings.sales`). Partial
  update, `organization:configure` at organization level. Fields: `enabled` (default false),
  `earnPoints` (1) per `earnPer` ("100"), `pointValue` ("0.10"), `minRedeemPoints` (100),
  `maxRedeemPercent` (50, whole), `expiryMonths` (12, 0 = never). Money in minor units of the
  currency; absent fields read as the defaults (`loyaltySettings()`), so no backfill. A currency
  change puts `earnPer`/`pointValue` back to the default (old minor units mean nothing in the new
  currency); it is only possible before products exist anyway.
- `GET /customers/:id/loyalty` (`customer:read`): balance, `expiringSoon` (30 days), `expired`,
  history newest first, paginated.
- `GET /customers/loyalty-balances?ids=` (`customer:read`): up to 100 ids → `{ balances }`, 0 for
  none (also for ids that are not the caller's customers).
- `POST /customers/:id/loyalty/adjust` (`customer:manage`): whole non-zero points (±1,000,000),
  reason required; actor from the token. `LOYALTY_POINTS_REQUIRED`, `LOYALTY_REASON_REQUIRED`.

### How it is built

1. **`LoyaltyLedgerEntry`** (organization scoped, append-only): type earn | redeem | reverse_earn
   | restore_redeem | adjust, signed points, `at`, `expiresAt`, sale/return/store ids, reason,
   actor. Index (organizationId, customerId, at).
2. **Retries cannot double-count:** instead of the handoff's partial unique indexes on
   (saleId, type) / (returnId, type), which would also have to tell sale rows from return rows
   (return rows carry the saleId too, and a sale can have several returns), one `sourceKey` string
   ("sale:<id>:earn", "return:<id>:reverse_earn") is unique when set. 4c/4d set it.
3. **Expiry fixed when points are added** (earn, positive adjust), from `expiryMonths` at that
   moment, as the handoff recommends. A positive adjustment expires like earned points.
4. **`loyaltyRules.ts`** ports the frontend rules: `computeBalance` (oldest first, debt paid
   first by new points, lots expire on their own date), `pointsEarned` (floor of paid × earnPoints
   ÷ earnPer), `maxRedeemablePoints`, `pointsValueMinor`. The last three are for 4c.
5. No cached balance on the customer: the ledger is read per request (the balances endpoint reads
   only four fields for at most 100 customers). Add a cache if a customer's rows grow large.
6. Adjustments are allowed while the programme is off, so balances can be set up first.

### Deploy note

Run `npm run migrate` (`sync:indexes` now includes `LoyaltyLedgerEntry`). No backfill.

Testing: `loyaltyRules.test.ts` (8, the handoff's cases incl. the 709 example and expiry fixed at
earn time) and `loyalty.test.ts` (15: settings, adjust, account, balances, permissions, isolation).
Two organization tests that compare `settings` exactly now include the loyalty defaults. 1678 tests pass.

## 🧾 Sales — Phase 4c contract (checkout) (2026-12-07)

The checkout contract for frontend sign-off. The routes are documented in Swagger and answer 404
until the implementation ships.

### Decisions used

- From 18 Nov: fully paid (split tender), per-store yearly numbering, shift required,
  `full | simplified | plain` invoice, India intra-state only, VAT per line, cart discount pro rata
  before VAT, cash rounding on the cash tender only, one org-wide price plus a gated override,
  ZATCA Phase 1 QR in 4c.
- From 7 Dec (user): **stock never blocks a sale** (it may go below zero; the response flags it
  for a recount) and **the server's price wins** (`PRICE_CHANGED` with the current price, unless
  the cashier holds `sale:price_override`).
- Loyalty in v1 (1 Dec): `loyalty: { redeemPoints }`, value off before VAT, earn on what is paid,
  snapshot saved on the sale.

### Endpoints

- `POST /stores/{storeId}/sales` (Idempotency-Key): the caller's own open shift in this store;
  the register comes from the shift (optional `registerId` check). Lines: `variantId`,
  `quantity`, `unitPrice` (what the till showed), `priceOverride`, `discount` (amount), `note`.
  Cart `discount`, `loyalty`, `payments` (`method`, `amount`, cash `tendered`, `reference`),
  `customerId`, `soldAt` (informational), `notes`. The response is the full receipt.
- `GET /stores/{storeId}/sales`, `GET /stores/{storeId}/sales/{saleId}`, `GET /sales` (across
  stores). Filters: status, invoiceType, shiftId, registerId, cashierId, customerId, variantId,
  paymentMethod, q (number, customer name or phone), from/to (store's local day).
- New permissions: `sale:read` (store_manager, accountant, org_admin), `sale:discount` and
  `sale:price_override` (store_manager, org_admin). Run `npm run migrate` on deploy.

### Defaults I chose (to confirm with the frontend)

1. **Store-scoped route** (`/stores/{storeId}/sales`, like shifts and stock), not `/sales`.
2. **Cashiers get no discount permission by default.** Store managers and org admins do; an org
   admin can add `sale:discount` to a custom cashier role. Until manager approval (PIN) exists, a
   cashier's discount needs a manager signed in.
3. **Only the shift's own cashier sells on it**; a manager cannot ring up on someone else's shift.
4. **Points are earned on `total`** (after discounts and points, before cash rounding).
5. **The same variant may appear on several lines** (different prices or discounts).
6. **One cash payment per sale**; several card or wallet payments are allowed. Only cash can be
   over-tendered.
7. `soldAt` is stored but the sale's date, number and fiscal year use the server's time.
8. Without `sale:read`, the lists and a single sale show only sales on the caller's own shifts.

### For the 4c implementation

- Sale model (lines, totals, payments, seller and customer snapshots, loyalty snapshot,
  `negativeStock`, `zatcaQr`, `date`, `fiscalYear`), indexes for the list filters.
- One transaction: claim variants (`claimVariants`), number (`nextDocumentNumber` with
  `fiscalYearOf`, `formatSaleNumber`), stock movements of type sale (no negative-stock refusal for
  sales, whatever `settings.inventory.allowNegativeStock` says; update its description), shift
  `$inc`, customer `saleCount`, loyalty rows with `sourceKey` (`sale:<id>:redeem`, then `:earn`).
- Money: `pricesIncludeTax` back-out vs add-on, components (CGST/SGST) split with the remainder on
  the last, largest-remainder pro rata for cart discount and points, cash rounding on the cash part.
- `maxDiscountPercent` per line and per cart; methods limited to `settings.sales.paymentMethods`.
- ZATCA Phase 1 TLV for SA stores with a TRN.

Testing (1693 pass): `saleValidator.test.ts` (11) and `phase4cContract.test.ts` (4: Swagger paths and
schemas, 404 routes, the new permissions and their seeding); `stockContract.test.ts` expects the accountant's new `sale:read` from the role sync.

## 🧾 Sales — Phase 4c-1 checkout (2026-12-08)

The frontend accepted the 4c contract and all 8 defaults (store-scoped route, no cashier discounts
by default, only the shift's own cashier sells, points earned on `total`, one cash payment,
`soldAt` informational, own-shift reads without `sale:read`, the same variant on several lines).

### Implemented

- `POST /stores/{storeId}/sales` (Idempotency-Key) and `GET /stores/{storeId}/sales/{saleId}`.
  The two lists (`GET /stores/{storeId}/sales`, `GET /sales`) stay contract previews until 4c-2.
- `Sale` model (`sale.model.ts`): minor units and milli quantities, seller / customer / tax rate /
  loyalty snapshots, `negativeStock`, `zatcaQr`. Never edited or deleted. Indexes for the 4c-2
  list filters. Run `npm run migrate` (`sync:indexes` now includes `Sale`).
- `saleMath.ts` (pure): largest-remainder pro rata for the cart discount and the points' value,
  VAT per line (backed out or added on top, half up), components split by rate with the remainder
  on the last, breakdown per rate (per component when a rate has several), cash rounding of the
  cash part only, ZATCA Phase 1 TLV.
- `sale.service.ts`, in the Idempotency-Key transaction: shift checks (own, open, not on break,
  register), payment methods, `PRICE_CHANGED` listing every changed line, price override and
  discount permissions and `maxDiscountPercent`, customer and invoice type (India out-of-state
  GSTIN refused), loyalty (needs customer, programme on, minimum, cap), payments must equal
  `amountDue`. Writes: the number (`sale_invoice` counter per store and fiscal year), variant
  claims, stock movements of the new type `sale` (never refused), the shift `$inc` (conditional on
  `status: open`), customer `saleCount`, loyalty rows `sale:<id>:redeem` then `sale:<id>:earn`.
- New stock movement type and source `sale`. `allowNegativeStock` descriptions now say sales
  ignore it.

### Choices made during the build

- The shift's `totalSales` goes up by the invoice `total`; `salesByMethod` and the expected cash
  by what each payment kept, so cash rounding shows in the drawer, not in sales.
- Concurrency: every sale writes its shift, and a sale to a customer writes the customer
  (`saleCount`) before reading the points ledger, so two sales spending the same points conflict
  and the retry sees the first one's redemption.
- A sale whose total is 0 cannot be completed (a payment must be greater than zero).
- ZATCA QR: Saudi stores with an effective TRN; seller name is the effective legal name.

Testing (1725 pass): `saleMath.test.ts` (10) and `sales.test.ts` (22: receipt figures, number,
stock, shift totals, replay, parallel sales, price changes and override, discounts and the limit,
negative stock, payments and cash rounding, shift and store rules, invoice types, loyalty,
reading one sale). `phase4cContract.test.ts` now expects only the lists to be previews.

## 🧾 Sales — Phase 4c-2 sale lists (2026-12-08)

The Transaction History lists from the signed-off 4c contract. No new indexes (added in 4c-1).

- `GET /stores/{storeId}/sales`: `sale:read` sees every sale of the store, `sale:create` only the
  caller's own (`cashierId` is ignored for them); neither is 403. Deactivated stores can be listed.
- `GET /sales`: every store the caller can access, as for shifts: all sales where they hold
  `sale:read`, their own where they hold only `sale:create`. `storeId` narrows to one store (403
  when the caller cannot access it). Filters are ANDed with the visibility, so they never widen it.
- Filters: `status` (comma-separated), `invoiceType`, `shiftId`, `registerId`, `cashierId`,
  `customerId`, `variantId` (any line), `paymentMethod` (any payment), `q` (literal,
  case-insensitive, in the number, the customer's name or phone as entered; first 100 characters),
  `from`/`to` (the store's local date). Bad values are 400 `VALIDATION_FAILED` on that field.
- Rows are `SaleSummary` (no lines, seller or QR; `lineCount`), newest first, paginated.

Testing (1734 pass): `saleLists.test.ts` (9: visibility, summary shape, every filter, search,
dates, paging, bad filters, across stores). `phase4cContract.test.ts` now expects no preview notes
and a 401 on `/sales`.

## 🧾 Sales — Phase 4c-3 list summary and customer totals (2026-12-09)

Frontend asks from handbook Notes → 10 (Transaction History cards, Customers list columns).

- Customer: `totalSpentMinor` (sum of each sale's `amountDue`, cash rounding included) and
  `lastSaleAt` (the sale's `createdAt`), shown as `totalSpent` (money string) and `lastSaleAt` on
  `GET /customers`, `/customers/:id`, the lookup and create/update. Checkout `$inc`s / `$max`es them
  in the sale's transaction, after the sale is written. 4d returns must take refunds off
  `totalSpentMinor`.
- `GET /customers`: `sort=createdAt|totalSpent|lastSaleAt` and `order=asc|desc` (default
  createdAt desc, `_id` tie-break). New indexes on `totalSpentMinor` and `lastSaleAt`.
- Both sale lists return `summary` over the whole filter (one `$facet` aggregate):
  `{ count, revenue, average, refunds, byMethod: { cash, card, wallet, bank_transfer } }`.
  `revenue` is the sum of `amountDue`, so it equals the sum of `byMethod`. `refunds` is 0 until 4d.
- Filters: `minAmount` / `maxAmount` on `amountDue` (inclusive, currency decimals; max < min is 400
  on `maxAmount`). `q` also matches any line's item `name` or `sku`.
- Backfill: `npm run migrate:customer-totals` (part of `npm run migrate`). Writes a customer's
  figures only while `saleCount` still equals the sales counted, so a sale during the run is never
  lost; retries up to 5 times, then reports the customer as skipped.

Testing (1743 pass): `saleLists.test.ts` (+9: summary over the filter and visibility, empty
summary, amount filters and bad amounts, item search, customer fields on get/list/lookup/create,
sorting both ways, backfill incl. the saleCount guard).

## ↩️ Sales — Phase 4d contract: returns, voids, till approvals (2026-12-09)

Contract preview for frontend sign-off: every route below answers 404 until 4d-1 (returns,
approvals) and 4d-2 (voids, lists) ship. Built on decisions 3 and 10, the 20-Nov note (refunds
stay manager-only, approval at the till) and the loyalty handoff.

- `POST /stores/{storeId}/approvals` `{ email, password, action }` → `approvalToken` (single use,
  this store and action, 2 minutes). Wrong credentials are 400 `APPROVAL_INVALID_CREDENTIALS`.
- `POST /stores/{storeId}/sales/{saleId}/returns` (Idempotency-Key): `shiftId` (caller's own open
  shift), `lines [{ saleLineId, quantity, restock? }]`, optional `refunds`, `reason`, `note`,
  `approvalToken`. Returns `{ saleReturn, sale }`.
- `POST /stores/{storeId}/sales/{saleId}/void` (Idempotency-Key): `reason`, `note`,
  `approvalToken`. Whole sale, its own open shift, before any return.
- `GET /stores/{storeId}/returns`, `GET /stores/{storeId}/returns/{returnId}`, `GET /returns`:
  filters kind, saleId, shiftId, cashierId, customerId, reason, refundMethod, q, from/to; summary
  `{ count, refunded, byMethod }`.
- Sale gains `refunded`, `returns[]` and line `returnedQuantity`; the list summary's `refunds` is
  the sum of `refunded`.
- New permission `sale:refund_override` (store managers; org admins get everything). Run
  `npm run migrate` on deploy (sync:system-roles).

Defaults chosen for the frontend to confirm:
1. Approval = manager's email + password on the till → a one-use token (2 min, store + action).
2. A return is processed on the caller's own open shift, not the sale's (which may be closed); cash
   comes out of that drawer and is capped at its expected cash.
3. `refunds` omitted: non-cash tenders first, then cash. Another tender, more than is left on a
   method, or a non-returnable item needs `sale:refund_override`.
4. Refunds are the line's share of its net total, on the running quantity; the return that empties
   the sale refunds exactly what is left of `amountDue`.
5. `restock` defaults to true; false puts nothing back (no write-off document).
6. Returns and voids share one credit-note series (`PFX-YY-R000045`), follow the sale's invoice
   type, and get a ZATCA QR in Saudi.
7. Void: the sale's own cashier on its own open shift, before any return; refunds every payment as
   paid.
8. Loyalty: proportional on the running refund, rounded; restored points get a fresh expiry;
   applied even if the programme is off now.
9. Shift: `transactionCount` +1, `totalRefunds` up, `salesByMethod` down (net), expected cash
   down. Customer `totalSpent` down; `saleCount` and `lastSaleAt` unchanged.
10. Fixed reasons (defective, damaged, wrong_item, changed_mind, cashier_error,
    customer_cancelled, other + note). No return time limit yet.
11. Returns have their own lists; `/sales` stays sales only.

Testing (1753 pass): `saleReturnValidator.test.ts` (7), `phase4dContract.test.ts` (3: Swagger
paths, schemas, previews; 404; permission seeding).

## ↩️ Sales — Phase 4d-1 returns and till approvals (2026-12-10)

The frontend signed off the 4d contract (handbook Notes → 11) with 4 questions and 5 response
needs; this PR answers them in the contract and builds 4d-1.

### Contract changes from the sign-off
- `duplicate_charge` maps to `cashier_error` (no new reason).
- A `sale:refund_override` approval also covers `sale:refund`, so one approval is enough.
- `APPROVAL_INVALID` carries `errors[0].meta.reason`: `not_found`, `expired`, `used`,
  `wrong_store`, `wrong_action`. An approver without the permission stays `403 APPROVER_NOT_ALLOWED`.
- `RETURN_QUANTITY_EXCEEDED` meta renamed `returnable` → `remaining` (it is a quantity; `returnable`
  is now the line's boolean).
- Sale lines gain `returnable`; sales gain `approvedBy` and `voided` (4d-2 fills it); return list
  rows gain `itemCount`.
- Checkout approvals: `approvalToken` on POST /sales; approval actions `sale:discount` and
  `sale:price_override` (which also covers the discount).
- `INSUFFICIENT_DRAWER_CASH` shows `meta.expectedCash` only with `shift:read` (blind close).

### Implemented
- `POST /stores/:storeId/approvals` (Approval model: SHA-256 of the token, TTL a day after expiry).
- `POST /stores/:storeId/sales/:saleId/returns` (SaleReturn model, credit-note series), the math in
  `saleReturnMath.ts`; stock back as `sale_return` movements at the sale's unit cost; shift, sale,
  customer and loyalty figures in the same transaction.
- `GET /stores/:storeId/returns/:returnId` (reprint).
- Sale list `summary.refunds` = sum of the sales' `refunded`.
- Approval at checkout for discounts, price overrides and discounts above the limit.

### Choices made during the build
- Restock only for lines whose sale took stock (`stockAfter` not null).
- The approval is used up in the request's transaction: a failed request leaves it usable; one
  sent when not needed is ignored and stays usable.
- Older sales lack the running fields; reads use `?? 0`, no migration needed. Run
  `npm run migrate` on deploy for the new indexes.

Testing (1779 pass): `saleReturns.test.ts` (15), `saleReturnMath.test.ts` (11), contract and
validator tests updated.

## ↩️ Sales — Phase 4d-2 voids and return lists (2026-12-11)

Completes 4d. The frontend bound all of 4d-1 and is waiting on these (handbook Notes → 11 →
"Frontend reply", "Waiting for 4d-2").

### Implemented
- `POST /stores/:storeId/sales/:saleId/void` (Idempotency-Key): `reason`, `note`, `approvalToken`.
  The sale's own cashier (`403 SHIFT_NOT_YOURS`, even for a manager), on the sale's own shift while
  open (`409 VOID_SHIFT_CLOSED`, `SHIFT_ON_BREAK`), before any return (`409 SALE_HAS_RETURNS`),
  with `sale:void` or a manager's approval for it (`403 VOID_NOT_ALLOWED`). Writes a credit note of
  kind `void` in the same `R` series: every line in full (the sale line's own figures), the sale's
  totals and tax breakdown copied, every payment back by its own method and amount (so the refund
  is exactly `amountDue`, rounding included), all stock back at the sale's cost, all loyalty
  reversed. The sale gets `status: voided` and `voided { at, by, approvedBy, reason, note, returnId }`.
- `GET /stores/:storeId/returns` and `GET /returns`: visibility as for the sale lists (`sale:read`
  everything, `sale:create` own documents only, `cashierId` then ignored); filters kind, saleId,
  shiftId, cashierId, customerId, reason, refundMethod, q (credit note number, sale number,
  customer name/phone, line name/sku), from/to; newest first; `summary { count, refunded, byMethod }`
  over the whole filter. `?storeId=` on `/returns` is checked like a path store.
- `status=voided` on the sale lists already worked (4c-2); `sale.voided` is now filled.

### How it is built
- Returns and voids share one write path (`writeCreditNote` in saleReturn.service.ts): number,
  restock, shift figures, customer spend, loyalty, the sale's running figures, the credit note.
  The drawer cap (`checkDrawer`) and the store/prefix load are shared too.
- A void counts on the shift like a return (`transactionCount` +1, `totalRefunds` up,
  `salesByMethod` down, expected cash down), so `netSales` is 0 for a voided sale.
- Swagger: the preview notes are gone, and the stale "contract preview" notes on the Registers,
  Till and Sales tags were removed.

No new indexes or migrations (4d-1 added the SaleReturn indexes).

Testing (1788 pass): `saleVoidsAndLists.test.ts` (10: void with approval and every figure, the
own-cashier / break / returned / closed-shift rules, replay, drawer cap, loyalty and spend, the
lists' visibility, filters, search, bad filters, access, `status=voided`). `phase4dContract.test.ts`
expects no previews and a 401 on `/returns`.

## ↩️ Sales — Phase 4d-3 return list and void additions (2026-12-14)

Frontend asks from their 12-Dec update (after binding 4d-2). All four accepted.

### Implemented
- `minAmount` / `maxAmount` on `GET /stores/:storeId/returns` and `GET /returns`, on
  `totals.amountRefunded`, inclusive, with the same errors as the sale lists (`INVALID_AMOUNT`,
  `TOO_MANY_DECIMALS`, `maxAmount` less than `minAmount` is `400` on `maxAmount`).
- `summary.byKind { return: { count, refunded }, void: { count, refunded } }` on both return
  lists, over the whole filter; both kinds always present.
- `voidable` on the full sale (GET one, and always `true` on the checkout response): `completed`,
  no returns, the caller is the sale's cashier, its shift still open (a break counts as open). The
  permission is left out because a manager's approval can stand in for it.
- `GET /stores/:storeId/cashiers` → `{ cashiers: [{ id, name }] }`, A–Z: everyone who has worked a
  shift at the store, name from their latest shift. Needs `sale:read` at the store, not
  `user:read` (the seeded accountant role has `sale:read` without `user:read`). Built from shifts
  because every sale and return sits on one, so it covers every `cashierId` the lists can match,
  people who have left included.

### Answer for the frontend
- "Void last sale" right after checkout cannot race: the checkout writes the number, sale, stock,
  shift and customer totals and loyalty rows in one transaction before it answers `201`. Show the
  button only after the `201`, using its sale id.

No new indexes or migrations (the cashier list uses the `{ organizationId, storeId, openedAt }`
shift index).

Testing (1791 pass): `saleVoidsAndLists.test.ts` (12: amount filters, byKind, `voidable` through
every state, the cashier list for an accountant and its 403s).

## 🧾 Shifts — shift close report contract (2026-12-14)

Documents the shift close report for frontend sign-off (handbook Notes → "3. Shift Close Report").
The routes are contract previews and answer 404 until implemented. The frontend has the close
screen, PDF and sharing ready.

### Changed from the handbook plan
The handbook was written before checkout: the till was to post its own totals. Now every figure is
on the server, so **there is no till POST**. The server builds the report when the shift closes
(the cashier's close or a manager's force close), in the same transaction, and the closed shift's
`reportId` points at it. That also removes the "till offline, send later" case.

### Endpoints
- `GET /stores/:storeId/shifts/:shiftId/report`: the close screen. The shift's own cashier
  (`storeAlerts: null`, no store lines in `text`) or `shift:read` at the store. `409
  SHIFT_NOT_CLOSED` while running, `404 SHIFT_REPORT_NOT_FOUND` for shifts closed before reports.
- `GET /stores/:storeId/shift-reports`, `GET /shift-reports` (`?storeId`): `shift:read`. Filters
  registerId, cashierId, varianceStatus, unread, from/to; newest closed first; `unreadCount`.
- `GET /stores/:storeId/shift-reports/:reportId`; `POST .../:reportId/read`;
  `POST /shift-reports/read-all` (`?storeId`).

### The report
`sales` (count, total, averageBill, discounts, tax, byMethod), `refunds` (count, total, returns,
voids, byMethod), `netSales`, `netByMethod`, `cash` (the drawer at close), `topItems` (5),
`comparison`, `storeAlerts` (outOfStock, belowReorderPoint, latePurchaseOrders; count + up to 10
items each), `text` (title, shift lines, store lines), `sequence` ("Shift 2"), `read`.

### Defaults for the frontend to confirm
1. Server-built on close; no till POST.
2. Recipients: everyone with `shift:read` at the store (org admins, store managers, accountants by
   default), each with their own read/unread. Not org admins only.
3. Snapshot: never changes after the close; a later return does not rewrite it.
4. `sales` counts the shift's own sales (voided ones included, like `totalSales`); `refunds` counts
   what was processed on the shift, whatever shift the sale was on.
5. Comparison: same register, same weekday a week earlier, the closed shift that opened nearest the
   same time of day within 2 hours; compares net sales; null when none.
6. `sequence`: the shift's place among the store's shifts that opened that day.
7. Store alerts: tracked, active items at or below zero; above zero but at or below
   `reorderPoint`; issued / partially received POs of this store past `expectedDate`. Taken at
   close; hidden from a cashier without `shift:read`.
8. `text` is English only, times in the store's timezone; the frontend may build its own screen
   from the figures and use `text` for sharing.
9. In-app only in v1. Email (provider still to choose: Resend, Amazon SES or SMTP) and WhatsApp
   come later with the organization's on/off and cash-threshold settings.
10. Shifts closed before release have no report (no backfill, since the store alerts at that time
   cannot be rebuilt).
11. Reading a report never marks it read; the frontend calls `/read`.

Testing: `shiftReportContract.test.ts` (paths, schemas, preview, 404, list query).

## 🧾 Shifts — shift close report (2026-12-15)

Implements the contract above with its 11 defaults. Built before the frontend's sign-off, so a
default may still change.

### Implemented
- `ShiftReport` model: one per shift (unique index), a snapshot of figures, names and text; only
  `readBy` changes afterwards. `Shift.reportId` points at it.
- `closeShift` builds it. Before the transaction (`prepareShiftReport`): store alerts, the
  week-earlier shift, `sequence`. Inside it (`createShiftReport`): the sums of the shift's sales and
  returns, and the report itself. Sales and returns also write the shift, so one racing the close
  makes it retry and the report always equals the closed shift.
- The six routes of the contract. Text template in `shiftReportText.ts` (pure).

### Clarified during the build
- `refunds.total` is the credit notes' total before cash rounding, like the shift's `totalRefunds`,
  so `netSales` matches the shift. `refunds.byMethod` is the money actually given back.
- `outOfStock` lists only items the store has stocked at some point. Otherwise every catalog item a
  branch does not carry would be reported as having run out.
- `comparison.changePercent` is null when the earlier shift's net sales were zero or less.
- Text: "No sales." for an empty shift; returns and voids are separate lines; at most 3 names or
  purchase orders are spelled out, then "and N more".
- A cashier who also holds `shift:read` has a real read state; `read` is always true only without it.

### Index sync
`scripts/syncIndexes.ts` did not list `SaleReturn` and `Approval`, so environments without autoIndex
(production) never got their indexes: the unique credit-note number, the unique approval token and
the approvals' expiry. Both are added, with `ShiftReport`.

**On deploy: run `npm run migrate`** (creates the indexes; no data changes, no backfill).

Testing (1806 pass): `shiftReports.test.ts` (10) and `shiftReportText.test.ts` (3).

## 👥 Cashiers across stores (2026-12-15)

Frontend ask from their 15-Dec note: their sale and return lists cover every store, so they called
`GET /stores/:storeId/cashiers` once per store and merged.

### Implemented
- `GET /cashiers` → `{ cashiers: [{ id, name }] }`, A–Z: everyone who has worked a shift at the
  stores where the caller holds `sale:read`, each person once, with the name from their latest
  shift there. `403` when they hold it nowhere.
- `?storeId=` narrows to one store and needs `sale:read` at that store. A malformed id is `400`.
- The per-store route is unchanged; both share one query.

No new indexes, permissions or migrations.

Testing: `saleVoidsAndLists.test.ts` (+1: several stores, mixed roles, `storeId`, another
organization).

## 📊 Reports — Phase 4e contract: daily report, sales report, VAT summary (2026-12-17)

Documents the last part of Phase 4 for frontend sign-off. The routes are contract previews and
answer 404 until implemented. Built from the frontend's 19-Nov ask
(`GET /stores/:storeId/reports/daily`) and what Sales Reports, Analytics and the dashboards work
out in the browser today.

### Endpoints
- `GET /stores/:storeId/reports/daily?date=`: one store's day (Z report). `figures`,
  `byPaymentMethod`, `byTaxRate`, `cash`, `byHour`, `topItems` (10), `final`.
- `GET /reports/sales?from&to&storeId&cashierId`: a range, up to 366 days. `figures`,
  `byPaymentMethod`, `byDay`, `byHour`, `byStore`, `byCashier`, `items` (50).
- `GET /reports/vat?from&to&storeId`: output VAT per tax registration number. Sales, credit notes
  and net; by invoice type, by rate, and by HSN/SAC in India.

### Changed from the frontend's ask
- `byTaxRate[].parts[{ label, amount }]` is `components[{ name, rate, taxAmount }]`, the names
  sales already use, and each row has sales, credit notes and net.
- `sales.gross/discounts/net` became `figures`, with returns, voids and net sales side by side.

### Defaults for the frontend to confirm
1. Computed on request, nothing stored and no Z number: the documents behind it never change.
   `final` is true once the day is over and its shifts are closed.
2. A return or void counts on the day it was processed, not the day of its sale.
3. Voided sales stay in `sales` and come off as `voids`, as on shifts. The browser engine drops
   both, so its sale count and gross are lower than these when there are voids; net sales agree
   when the void is on the same day.
4. `netSales` includes VAT, as on shifts; `netExcludingTax` is there too.
5. `cash` covers closed shifts that opened that day, each whole. A shift past midnight keeps all
   its cash on the opening day, so `salesCash` can differ from the cash taken that day.
6. Permissions: `report:view_store` + `sale:read`, and `shift:read` for `cash`. Cashiers hold only
   the first and get 403: the store's cash takings would give away their blind close. The VAT
   summary needs `report:view_org`.
7. Comparison with an earlier period is a second call.
8. A refund counts against the cashier who processed it.
9. Bad dates are refused (400), not ignored as in the lists.
10. The VAT summary is output VAT only. Vendor bills belong to the organization, not to a store or
    a registration number, so input VAT needs its own decision.
11. No sales-by-category yet: sale lines do not record a category. It could use the product's
    category at the time of the report.

### For the 4e implementation
- Group VAT by the sale's `seller.taxRegistrationNumber` snapshot, not the store's current number.
  `invoiceType: plain` goes to `plain` only.
- `date` in the future (the store's today) is 400; `from`/`to` default to the organization's today.
- `byHour` needs each store's timezone in the aggregation.
- Check the indexes: `{ organizationId, storeId, date }` exists on sales and returns. A report over
  every store should match `storeId: { $in }` so it uses them.
- Remove the preview note from `report.openapi.ts`.

Testing: `reportContract.test.ts` (paths, schemas, query rules).

## 🧾 Tax Step 1 fields: bill inputTax, UAE emirate, Saudi customers (2026-12-28)

From the frontend's 20-Dec update. The frontend sends these behind `VITE_FEATURE_TAX_COMPLIANCE`;
the strict validators refused them until now. The tax-return report (`GET /reports/tax-return`)
comes later and reads these fields.

### Bills: `inputTax`
- Optional on `POST /bills`; returned on `GET /bills/:id`, in the bill list and wherever bill
  summaries appear. `null` when not sent and on older bills.
- Shape: `recoverable`, `nonRecoverableReason` (entertainment, personal_use, motor_vehicle,
  blocked_credit, exempt_use, no_tax_invoice, other), `supplyKind` (null = domestic, `services`,
  `import_goods`), `reverseCharge`, `customsDeclarationNumber`, `customsDate`, `customsVat`,
  `customsVatDeferred`. The response always carries every key.
- Rules: a reason only when not recoverable (and then required); customs fields only for
  `import_goods`; services are always reverse charge (`reverseCharge` defaults to true for them);
  imported goods are reverse charge only with `customsVatDeferred`, which is UAE-only (checked
  from the organization's currency) and has no `customsVat`; no reverse charge without a
  `supplyKind` (domestic reverse charge not supported yet); `customsDate` not in the future;
  `customsVat` at the currency's decimals.
- Stored as sent. It never changes `total`, `tax` or `balanceDue`: reverse charge and customs
  VAT are not owed to the vendor.

### Stores: emirate in `address.stateCode`
- A UAE store may send its emirate (`AZ`, `DU`, `SH`, `AJ`, `UQ`, `RK`, `FU`, any case, stored
  uppercase) for VAT201 boxes 1a-1g (`src/config/emirates.config.ts`). Optional, so existing UAE
  stores keep working; the frontend makes it required in its form.
- India keeps its GST state codes; any other country still refuses a stateCode
  (`stateCodeProblem` in store.validator.ts, used by the validator and the service).

### Customers: Saudi national address and `buyerId`
- `address.buildingNumber` and `address.additionalNumber` (4 digits), `address.district`.
- `buyerId: { scheme, value } | null`, schemes CRN, 700, NAT, IQA, MOM, MLS, SAG, GCC, PAS, OTH.
  CRN 10 digits, 700 starts with 7, NAT with 1, IQA with 2; the others up to 50 letters, digits
  or hyphens, stored uppercase.
- `buyerId`, `buildingNumber` and `additionalNumber` are Saudi-only (400 on that field
  elsewhere, on create, update and import). `district` is allowed everywhere.
- Never both a VAT number and a buyer ID: both in one request is 400; setting a VAT number on an
  update clears a stored buyer ID; a buyer ID for a customer who keeps a VAT number is 400.
- The sale's customer snapshot now carries `buyerId` (and the new address fields, which the
  snapshot already copied whole), so returns and reprints show it.

Testing: `taxStep1.test.ts`.

## 📊 Reports — Phase 4e contract additions (2026-12-28)

The frontend signed off the 4e contract (defaults 1-8 confirmed) and asked for these additions.
Still a contract preview: the routes answer 404 until 4e is implemented.

### Frontend answers
- Cashiers keep the Daily Summary on the shift list; the frontend hides Sales Reports and
  Analytics without `sale:read`, so cashiers never reach the 403.
- Voids keep their own line. While `openShiftCount > 0` or `final` is false the figures show as
  provisional.
- Top 10 on the daily report is fine; the 50-item cut on the sales report was not (By Product
  tab, CSV export and Analytics need every item).
- The payment-method filter on Sales Reports is dropped (the contract never had one);
  `byPaymentMethod` is enough.
- Later, not now: weekday × hour heatmap, new/returning customers, items bought together,
  cost/margin.

### Added
- `GET /reports/sales/items`: every item, with the sales report's filters plus `page`, `limit`
  (default 50, at most 500), `sort` (`net` default, `total`, `quantity`, `returnedQuantity`,
  `name`) and `order` (default desc, asc for name). Bad paging is 400, as with report dates.
  `pagination.total` = the report's `itemCount`.
- Sales report: `items { count, rows(50) }` became `itemCount` + `topItems` (10, highest net).
- `byCategory`: rows `{ category: { id, name, parentId } | null, count, total, refunds, netSales }`
  with the product's **current** category. `count` = sales with an item from it. Totals use the
  line totals (cart discount and loyalty shares included), so rows add up to
  `figures.sales.total` and `figures.netSales`. The frontend rolls sub-categories up via `parentId`.
- `byCashier` rows also have `discounts` (line + cart, not loyalty), `returns` and `voids`
  (`{ count, total }`; `refunds` = their sum).
- `returnsByReason`: `[{ reason, count, total }]`, returns only (voids are in `figures.voids`).
- `discountedSales`: `{ count, total, discounts }`, a sale with any line or cart discount.
  Undiscounted = `figures.sales` minus these.
- Item rows (`topItems`, the items list, the daily report's `topItems`) carry `category`.

### For the 4e implementation
- Category: look up each variant's product's `categoryId` at report time (one query over the
  distinct productIds), then the category names and `parentId`. A deleted category → null row.
- Items list order: tie-break on `variantId` so pages never overlap; sort in the aggregation and
  `$skip`/`$limit` there, counting with a `$facet`.

Testing: `reportContract.test.ts` (new path, schemas, paging rules).

## 📊 Reports — Phase 4e implementation (2026-12-29)

The four report routes are live; the contract previews are gone from Swagger. The frontend signed
off the contract and its additions on 29 December.

- `GET /stores/:storeId/reports/daily`, `GET /reports/sales`, `GET /reports/sales/items`,
  `GET /reports/vat`.
- `report.service.ts` decides who sees which stores and shapes the answer; `reportSums.ts` holds the
  aggregations. Nothing is stored, and there is no migration or new index: every report names its
  stores, so `{ organizationId, storeId, date }` on sales and returns serves them all.

### How it works
- **Access:** `report:view_store` and `sale:read` must be held at the same store. Without a
  `storeId` the report covers the stores where the caller has both, deactivated ones included.
- **Items** are summed per variant in MongoDB, then sales and credit notes are merged, sorted and
  paged in memory (one small row per variant), instead of the `$facet` paging planned in the contract.
- **Sales per category** uses a product → category table sent with the query, not a join per line.
- **Tax rows** are one per treatment, rate name and rate, so two rates with the same percentage but
  different names stay apart.
- **VAT** groups by the tax number printed on each invoice, so changing a store's number does not
  move past sales.
- **Hours** use the store's current timezone. Its name goes through `Intl` first, because
  `asia/kolkata` is accepted there and refused by MongoDB.

### Worth knowing
- Today's report is live: the sections are read by separate queries, so a sale made at that very
  moment can be in one and not yet in another. Past days are exact.

Testing: `reports.test.ts` (figures by hand, breakdowns, local days, permissions, tenant isolation,
India HSN), `reportContract.test.ts`.

## 🔒 Tenant isolation test (2026-12-29)

Asked for in the frontend's 29-Dec note, before selling to shops. `tenantIsolation.test.ts` gives two
organizations the same records, then has one's admin use the other's ids.

- **Every route that names a record** (path or body): one foreign id at a time, then all together.
  Each must be refused, show nothing of the other organization, and leave the whole database
  unchanged (compared by `dbHash`). The same requests with the caller's own ids must then get
  through, so a refusal can't come from a badly built request.
- **Every list and lookup:** plain, searched, and filtered by each foreign id Swagger documents.
- **Also:** a shared idempotency key never replays another organization's answer, and organization
  users get 401/403 on the platform routes.
- **It keeps itself complete:** the routes are read from Express. A new write route fails "covers
  every route" until it is added to `CASES`; new reads and lists are picked up on their own.

Result: no route leaks. With the tenant plugin switched off on purpose, only
`GET /stores/:id/stock` showed foreign items: its query relied on the plugin alone. It now names the
organization itself like the others, so both layers hold everywhere the test reaches.

## 📊 Reports — additions from the frontend (2026-12-30)

From the second 29-Dec note. Nothing was removed or renamed: fields and filters were added.

- **`paymentMethod`** on `GET /reports/sales` and `/items`: sales paid, and credit notes refunded,
  wholly or partly by the method. Each document counts in full, so split sales are in both filters.
- **`search`** (name or SKU, contains) and **`categoryId`** (or `none`, with
  `includeSubcategories`) on `/items`. Applied before paging, so `pagination.total` is the match count.
- **`figures.returns.units` / `figures.voids.units`** (daily report too).
- **`cost`, `grossProfit`, `uncostedSales`** on `figures`, items and `byCategory` (daily report too).

### How cost works
- Each sale line now stores `costMinor`, set at checkout: the store's average cost, else the item's
  cost price (untracked items, services, stock that never had a cost), else null. An average of 0
  counts as "never had a cost".
- A credit note line stores what comes back off: its share of the sale line's cost, 0 when the goods
  were not put back (`restock: false`), null when the cost is not known.
- A line without a known cost is never treated as free: it stays out of `cost` and `grossProfit` and
  is totalled in `uncostedSales`. `netExcludingTax = grossProfit + cost + uncostedSales`.
- Costs need `inventory:read` at **every** store covered, else all three are null. They are never in
  sale or credit note answers, because cashiers read those.

### Migration
`npm run migrate:sale-costs` (part of `npm run migrate`) fills past sales and credit notes from the
stock ledger. Past items without tracked stock stay unknown: their cost price then is not on record.

Testing: `reports.test.ts` (filters, cost and gross profit, backfill), `saleReturnMath.test.ts`.
