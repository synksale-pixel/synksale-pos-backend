/**
 * Purpose: Platform Audit Service.
 * Read side of the AuditLog collection for the Super Admin portal: every organization's entries,
 * newest first, with the organization, actor and target names filled in.
 *
 * Runs without a tenant context (platform route), so the tenant plugin adds no organization
 * filter. Names are looked up with an explicit isDelete condition so soft-deleted users, stores,
 * roles and products still show by name: the audit log outlives what it describes.
 */

import mongoose from "mongoose";
import {
  AuditLog,
  AUDIT_ACTIONS,
  AUDIT_CATEGORIES,
  AuditCategory,
  IAuditLog,
} from "../models/auditLog.model";
import { Organization } from "../models/organization.model";
import { User } from "../models/user.model";
import { Store } from "../models/store.model";
import { Role } from "../models/role.model";
import { Product } from "../models/product.model";
import { createdAtRange } from "../utils/dateRange";
import { buildPaginationMeta, resolvePaging } from "../utils/pagination";

export interface ListPlatformAuditLogsInput {
  page?: number;
  limit?: number;
  category?: string;
  organizationId?: string;
  from?: string;
  to?: string;
}

/** Matches soft-deleted and live documents alike (the plugin skips its filter when isDelete is set). */
const ANY_DELETE_STATE = { $in: [true, false, null] };

type AuditRow = IAuditLog & { _id: mongoose.Types.ObjectId };

const fullName = (user: { firstName?: string; lastName?: string; email?: string }) =>
  `${user.firstName ?? ""} ${user.lastName ?? ""}`.trim() || user.email || null;

const snapshotName = (snapshot: Record<string, unknown> | undefined): string | null =>
  snapshot && typeof snapshot.name === "string" ? snapshot.name : null;

const uniqueIds = (ids: mongoose.Types.ObjectId[]) =>
  [...new Set(ids.map(String))].map((id) => new mongoose.Types.ObjectId(id));

/** Loads `name` by _id for one model, keyed by id string. */
async function namesById(
  model: mongoose.Model<any>, // eslint-disable-line @typescript-eslint/no-explicit-any
  ids: mongoose.Types.ObjectId[]
): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const docs = await model
    .find({ _id: { $in: uniqueIds(ids) }, isDelete: ANY_DELETE_STATE })
    .select("name")
    .lean<{ _id: mongoose.Types.ObjectId; name?: string }[]>();
  return new Map(docs.map((doc) => [String(doc._id), doc.name ?? ""]));
}

/**
 * Lists audit entries across every organization, newest first.
 * Lenient like the other list endpoints: an unknown `category` or a malformed `organizationId`
 * matches nothing (empty page) rather than erroring; unparseable dates are ignored. A bare
 * `from`/`to` date is a UTC day, both ends inclusive.
 */
export async function listPlatformAuditLogs(input: ListPlatformAuditLogsInput) {
  const { page, limit, skip } = resolvePaging(input);
  const empty = { auditLogs: [], pagination: buildPaginationMeta(page, limit, 0) };

  const filter: Record<string, unknown> = {};

  const category = input.category?.trim();
  if (category) {
    if (!AUDIT_CATEGORIES.includes(category as AuditCategory)) return empty;
    filter.action = { $in: AUDIT_ACTIONS.filter((action) => action.startsWith(`${category}.`)) };
  }

  const organizationId = input.organizationId?.trim();
  if (organizationId) {
    if (!mongoose.isValidObjectId(organizationId)) return empty;
    filter.organizationId = new mongoose.Types.ObjectId(organizationId);
  }

  const range = createdAtRange(input.from, input.to, "UTC");
  if (range) filter.createdAt = range;

  const [rows, total] = await Promise.all([
    AuditLog.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip(skip)
      .limit(limit)
      .lean<AuditRow[]>(),
    AuditLog.countDocuments(filter),
  ]);

  const targetsOf = (type: IAuditLog["targetType"]) =>
    rows.filter((row) => row.targetType === type).map((row) => row.targetId);

  const userIds = [...rows.map((row) => row.actorUserId), ...targetsOf("user")];
  const [organizations, users, stores, roles, products] = await Promise.all([
    namesById(Organization, [...rows.map((row) => row.organizationId), ...targetsOf("organization")]),
    userIds.length === 0
      ? []
      : User.find({ _id: { $in: uniqueIds(userIds) }, isDelete: ANY_DELETE_STATE })
          .select("firstName lastName email")
          .lean<{ _id: mongoose.Types.ObjectId; firstName?: string; lastName?: string; email?: string }[]>(),
    namesById(Store, targetsOf("store")),
    namesById(Role, targetsOf("role")),
    namesById(Product, targetsOf("product")),
  ]);
  const usersById = new Map(users.map((user) => [String(user._id), user]));

  const targetLabel = (row: AuditRow): string | null => {
    const id = String(row.targetId);
    let label: string | null | undefined;
    switch (row.targetType) {
      case "user": {
        const user = usersById.get(id);
        label = user ? fullName(user) : null;
        break;
      }
      case "organization":
        label = organizations.get(id);
        break;
      case "store":
        label = stores.get(id);
        break;
      case "role":
        label = roles.get(id);
        break;
      case "product":
        label = products.get(id);
        break;
    }
    // A deleted role is gone for good; its name survives in the snapshot.
    return label || snapshotName(row.before) || snapshotName(row.after);
  };

  const auditLogs = rows.map((row) => {
    const actor = usersById.get(String(row.actorUserId));
    return {
      id: String(row._id),
      action: row.action,
      organization: {
        id: String(row.organizationId),
        name: organizations.get(String(row.organizationId)) ?? null,
      },
      actor: {
        id: String(row.actorUserId),
        name: actor ? fullName(actor) : null,
        email: actor?.email ?? null,
      },
      targetType: row.targetType,
      target: { id: String(row.targetId), label: targetLabel(row) },
      before: row.before ?? null,
      after: row.after ?? null,
      createdAt: row.createdAt,
    };
  });

  return { auditLogs, pagination: buildPaginationMeta(page, limit, total) };
}
