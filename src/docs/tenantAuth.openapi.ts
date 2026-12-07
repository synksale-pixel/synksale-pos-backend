import { registry, z } from "../config/openapi.registry";
import {
  signupSchema,
  tenantLoginSchema,
  updateMeSchema,
  changePasswordSchema,
  verifyPasswordSchema,
} from "../validators/organizationAuth.validator";
import {
  refreshSchema,
  logoutSchema,
} from "../validators/platformAuth.validator";
import {
  AuthRefreshDataSchema,
  SignupDataSchema,
  TenantLoginDataSchema,
  TenantMeSchema,
  successEnvelope,
  NullDataSuccessSchema,
} from "../validators/responses";
import {
  API,
  errorResponse,
  json,
  server500,
  validation400,
  TENANT_AUTH_401,
} from "./common";

const security = [{ tenantBearerAuth: [] }];
const tags = ["Organization Auth"];

registry.registerPath({
  method: "post",
  path: `${API}/auth/signup`,
  tags,
  summary: "Submit an organization application (public)",
  description:
    "Public. Creates a new organization in `pending` state together with its first admin user (role `org_admin`). **No tokens are returned**: the organization cannot log in until a Super Admin approves it (see `/platform/organizations/{id}/approve`). Keep `data.organization.slug`: it is the `orgSlug` needed at login. Runs atomically in a DB transaction. Optional `currency` (BHD default; one of BHD, KWD, OMR, AED, QAR, SAR, INR) fixes the currency the organization trades in; every store must later be in a country using it. The standard VAT rate of that currency's country is seeded as the organization's default tax rate (BH 10%, AE/OM 5%, SA 15%; none for KW, QA, IN - create them via `POST /tax-rates`).",
  request: { body: { required: true, content: json(signupSchema) } },
  responses: {
    201: {
      description: "Application received (pending approval).",
      content: json(
        successEnvelope(
          "SignupResponse",
          SignupDataSchema,
          "Application received. You will be notified once your organization is approved.",
          201
        )
      ),
    },
    400: validation400,
    409: errorResponse(
      "An organization application with this admin email already exists (pending or approved).",
      "An organization application with this admin email already exists.",
      409
    ),
    500: server500,
  },
});

registry.registerPath({
  method: "post",
  path: `${API}/auth/login`,
  tags,
  summary: "Tenant login (public)",
  description:
    "Public. Authenticates a tenant user within an organization identified by `orgSlug`. Returns a TENANT access token (use with `tenantBearerAuth`) and a refresh token. Wrong slug, email or password all give the same generic 401 (no user enumeration). 403 is returned only after credentials were verified, when the organization is pending/rejected/suspended or the user is deactivated (the `message` says which).",
  request: { body: { required: true, content: json(tenantLoginSchema) } },
  responses: {
    200: {
      description: "Logged in.",
      content: json(
        successEnvelope(
          "TenantLoginResponse",
          TenantLoginDataSchema,
          "Logged in successfully"
        )
      ),
    },
    400: validation400,
    401: errorResponse("Invalid credentials.", "Invalid credentials", 401),
    403: errorResponse(
      "Credentials valid but access is blocked. Possible messages: 'Your organization application is still pending review.', 'Your organization application was not approved.', 'Access Denied: Your organization account has been suspended.', 'Access Denied: Your user account has been deactivated.'",
      "Your organization application is still pending review.",
      403
    ),
    500: server500,
  },
});

registry.registerPath({
  method: "post",
  path: `${API}/auth/refresh`,
  tags,
  summary: "Rotate tokens (public)",
  description:
    "Public. Exchanges a valid tenant refresh token for a NEW access token and a NEW refresh token. The old refresh token is invalidated immediately (single-use rotation), so always persist the new one. If an old (already used) refresh token is sent again, it is treated as possible theft: ALL sessions of that user are logged out and a fresh login is required (401). The response contains only `accessToken`, `refreshToken` and `user` (no organization object).",
  request: { body: { required: true, content: json(refreshSchema) } },
  responses: {
    200: {
      description: "Tokens rotated.",
      content: json(
        successEnvelope(
          "TenantRefreshResponse",
          AuthRefreshDataSchema,
          "Token refreshed successfully"
        )
      ),
    },
    400: validation400,
    401: errorResponse(
      "Refresh token unknown/already used, expired, or the account is deactivated.",
      "Authentication failed: Invalid or expired refresh token.",
      401
    ),
    500: server500,
  },
});

registry.registerPath({
  method: "post",
  path: `${API}/auth/logout`,
  tags,
  summary: "Log out this device (public)",
  description:
    "Public. Revokes the given refresh token. Always returns 200 even if the token is unknown (idempotent). The access token stays valid until it expires.",
  request: { body: { required: true, content: json(logoutSchema) } },
  responses: {
    200: {
      description: "Logged out.",
      content: json(
        NullDataSuccessSchema("TenantLogoutResponse", "Logged out successfully")
      ),
    },
    400: validation400,
    500: server500,
  },
});

registry.registerPath({
  method: "post",
  path: `${API}/auth/logout-all`,
  tags,
  summary: "Log out from all devices",
  description:
    "Requires a **tenant** bearer token. Revokes every refresh token of the authenticated user. No request body. No specific permission required.",
  security,
  responses: {
    200: {
      description: "All sessions revoked.",
      content: json(
        NullDataSuccessSchema(
          "TenantLogoutAllResponse",
          "Logged out from all devices successfully"
        )
      ),
    },
    401: TENANT_AUTH_401,
    500: server500,
  },
});

registry.registerPath({
  method: "get",
  path: `${API}/auth/me`,
  tags,
  summary: "Current user profile and effective permissions",
  description:
    "Requires a **tenant** bearer token. Returns the user with `organizationId` and `orgRoleId` expanded into full objects, plus `permissions`: the resolved permission keys. Pass `storeId` to include the permissions of the user's role at that store (only applied if the user is assigned to that store; an unassigned storeId is silently ignored, not a 403). Also returns `storeRole` (display only; see schema). Use `permissions` to drive UI feature gating.",
  security,
  request: {
    query: z.object({
      storeId: z.string().optional().openapi({
        description: "Optional store ID to resolve store-level permissions for.",
        example: "665f1c2e8a4b3c0012ab34ef",
      }),
    }),
  },
  responses: {
    200: {
      description: "Profile resolved.",
      content: json(
        successEnvelope(
          "TenantMeResponse",
          TenantMeSchema,
          "Profile and permissions resolved successfully"
        )
      ),
    },
    401: TENANT_AUTH_401,
    500: server500,
  },
});

registry.registerPath({
  method: "patch",
  path: `${API}/auth/me`,
  tags,
  summary: "Update my profile (name)",
  description:
    "Requires a **tenant** bearer token. No specific permission required: users always edit their own profile. Only `firstName` and `lastName` can be changed (at least one, each 1-50 characters, trimmed). Any other key (email, role, store access...) is rejected with 400. Email cannot be changed here. Accepts the same optional `storeId` query as GET /auth/me and returns the same shape.",
  security,
  request: {
    query: z.object({
      storeId: z.string().optional().openapi({
        description: "Optional store ID, as on GET /auth/me.",
        example: "665f1c2e8a4b3c0012ab34ef",
      }),
    }),
    body: { required: true, content: json(updateMeSchema) },
  },
  responses: {
    200: {
      description: "Profile updated.",
      content: json(
        successEnvelope("TenantUpdateMeResponse", TenantMeSchema, "Profile updated successfully")
      ),
    },
    400: validation400,
    401: TENANT_AUTH_401,
    500: server500,
  },
});

registry.registerPath({
  method: "post",
  path: `${API}/auth/change-password`,
  tags,
  summary: "Change my password",
  description:
    "Requires a **tenant** bearer token. Verifies `currentPassword`, sets `newPassword` (minimum 8 characters, must differ from the current one) and **signs out every other device**: all refresh tokens are revoked. The response carries a NEW token pair for this device, the same shape as /auth/refresh: replace both stored tokens with these. (Other devices' access tokens keep working until they expire, at most 15 minutes.) A wrong current password is a **400** `VALIDATION_FAILED` on field `currentPassword` (not 401), so show it as a form error.",
  security,
  request: { body: { required: true, content: json(changePasswordSchema) } },
  responses: {
    200: {
      description: "Password changed; new token pair for this device.",
      content: json(
        successEnvelope(
          "TenantChangePasswordResponse",
          AuthRefreshDataSchema,
          "Password changed successfully. Other devices have been signed out."
        )
      ),
    },
    400: errorResponse(
      "Validation failed, or the current password is wrong (`errors[0].field` = `currentPassword`).",
      "Request Validation Failed: currentPassword: Current password is incorrect.",
      400,
      "VALIDATION_FAILED",
      [{ field: "currentPassword", code: "VALIDATION_FAILED", message: "Current password is incorrect." }]
    ),
    401: TENANT_AUTH_401,
    409: errorResponse(
      "The password was changed by another request at the same moment. Sign in again.",
      "Your password was changed by another request. Please sign in again.",
      409,
      "PASSWORD_CHANGED_CONCURRENTLY"
    ),
    500: server500,
  },
});

registry.registerPath({
  method: "post",
  path: `${API}/auth/verify-password`,
  tags,
  summary: "Check my password (till lock screen)",
  description: [
    "Requires a **tenant** bearer token. Checks the signed-in user's password and answers **204** with no body. It creates no session, returns no tokens and changes nothing: use it to unlock the till instead of signing in again (which adds a session per unlock).",
    "",
    "A wrong password is a **400** `VALIDATION_FAILED` on field `password` (not 401, so the refresh/logout interceptor does not fire); show it on the lock screen. The till counts wrong attempts and signs out after its limit.",
    "",
    "To let a different cashier take over, sign out and sign in as them (\"Not you? Sign out\").",
  ].join("\n"),
  security,
  request: { body: { required: true, content: json(verifyPasswordSchema) } },
  responses: {
    204: { description: "The password is correct. No body." },
    400: errorResponse(
      "Validation failed, or the password is wrong (`errors[0].field` = `password`).",
      "Request Validation Failed: password: Password is incorrect.",
      400,
      "VALIDATION_FAILED",
      [{ field: "password", code: "VALIDATION_FAILED", message: "Password is incorrect." }]
    ),
    401: TENANT_AUTH_401,
    500: server500,
  },
});
