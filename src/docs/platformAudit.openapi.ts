import { registry, z } from "../config/openapi.registry";
import { PlatformAuditLogListDataSchema, successEnvelope } from "../validators/responses";
import { API, json, server500, PLATFORM_AUTH_401, PLATFORM_AUTH_403 } from "./common";

registry.registerPath({
  method: "get",
  path: `${API}/platform/audit-logs`,
  tags: ["Platform Audit Log"],
  summary: "List audit log entries across every organization",
  description: [
    "Requires a **platform** (Super Admin) bearer token; a tenant token is rejected with 401. Not store-scoped.",
    "",
    "Newest first. Each entry names its organization, actor and target (soft-deleted ones included). `before`/`after` hold only the changed fields, as stored.",
    "",
    "Lenient like the other lists: an unknown `category` or a malformed `organizationId` gives an empty page; unparseable dates are ignored; `page`/`limit` fall back to 1/20, `limit` capped at 100.",
  ].join("\n"),
  security: [{ platformBearerAuth: [] }],
  request: {
    query: z.object({
      category: z.enum(["user", "role", "store", "product", "organization"]).optional().openapi({
        description: "Only actions with this prefix (`user` → user.invited, user.activated, …). `organization` covers the Super Admin's approve, reject, suspend and reactivate.",
        example: "user",
      }),
      organizationId: z.string().optional().openapi({
        description: "Only this organization's entries.",
        example: "665f1c2e8a4b3c0012ab3300",
      }),
      from: z.string().optional().openapi({
        description: "Earliest createdAt, inclusive. An ISO date-time, or a bare date (YYYY-MM-DD) meaning that UTC day.",
        example: "2026-12-01T00:00:00.000Z",
      }),
      to: z.string().optional().openapi({
        description: "Latest createdAt. A date-time is exclusive; a bare date includes that whole UTC day.",
        example: "2026-12-03T23:59:59.999Z",
      }),
      page: z.number().int().optional().openapi({ description: "1-based page number (default 1).", example: 1 }),
      limit: z.number().int().optional().openapi({ description: "Page size (default 20, max 100).", example: 20 }),
    }),
  },
  responses: {
    200: {
      description: "Audit log entries fetched.",
      content: json(
        successEnvelope("PlatformAuditLogListResponse", PlatformAuditLogListDataSchema, "Audit logs fetched successfully.")
      ),
    },
    401: PLATFORM_AUTH_401,
    403: PLATFORM_AUTH_403,
    500: server500,
  },
});
