/**
 * Purpose: Platform Organization Review Service.
 * Implements Super Admin actions on organizations: listing (search, sort), inspecting, approving
 * and rejecting applications, and suspending or reactivating approved organizations.
 * Every state change is recorded in the audit log under the organization acted on.
 */

import mongoose from "mongoose";
import { Organization, IOrganization, OrganizationDocument } from "../models/organization.model";
import { User } from "../models/user.model";
import { ApiError } from "../utils/ApiError";
import { buildPaginationMeta, resolvePaging } from "../utils/pagination";
import { recordAudit } from "./audit.service";

export const ORGANIZATION_SORTS = ["newest", "oldest"] as const;
export type OrganizationSort = (typeof ORGANIZATION_SORTS)[number];

/** Longest search term used; anything longer is cut (an organization name is never this long). */
const MAX_SEARCH_LENGTH = 100;

export interface ListOrganizationsInput {
  status?: "pending" | "approved" | "rejected";
  /** Case-insensitive match anywhere in the name, contact email, applicant email or slug. */
  q?: string;
  /** By createdAt; newest (default) or oldest first. Unknown values fall back to newest. */
  sort?: string;
  page?: number;
  limit?: number;
}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const oid = (id: string) => new mongoose.Types.ObjectId(id);

/**
 * Adds who reviewed each organization and when: the approver for approved organizations, the
 * rejecter for rejected ones, null while pending. A reviewer whose account was since deleted
 * keeps their id with a null name.
 */
async function present(organizations: OrganizationDocument[]) {
  const reviewerOf = (org: IOrganization) =>
    org.approvalStatus === "approved"
      ? { by: org.approvedBy, at: org.approvedAt }
      : org.approvalStatus === "rejected"
        ? { by: org.rejectedBy, at: org.rejectedAt }
        : { by: null, at: null };

  const reviewerIds = [
    ...new Set(
      organizations.map((org) => reviewerOf(org).by).filter((id): id is mongoose.Types.ObjectId => !!id).map(String)
    ),
  ];
  const reviewers =
    reviewerIds.length === 0
      ? []
      : await User.find({ _id: { $in: reviewerIds.map(oid) }, isDelete: { $in: [true, false, null] } })
          .select("firstName lastName email")
          .lean<{ _id: mongoose.Types.ObjectId; firstName?: string; lastName?: string; email?: string }[]>();
  const names = new Map(
    reviewers.map((user) => [
      String(user._id),
      `${user.firstName ?? ""} ${user.lastName ?? ""}`.trim() || user.email || null,
    ])
  );

  return organizations.map((org) => {
    const { by, at } = reviewerOf(org);
    return {
      ...org.toJSON(),
      reviewedBy: by ? { id: String(by), name: names.get(String(by)) ?? null } : null,
      reviewedAt: by ? at : null,
    };
  });
}

async function presentOne(organization: OrganizationDocument) {
  const [presented] = await present([organization]);
  return presented;
}

/**
 * Lists organizations with optional approvalStatus filter, search, sort and pagination.
 */
export async function listOrganizations(input: ListOrganizationsInput) {
  const { page, limit, skip } = resolvePaging(input);

  const filter: Record<string, unknown> = input.status ? { approvalStatus: input.status } : {};

  const term = input.q?.trim().slice(0, MAX_SEARCH_LENGTH);
  if (term) {
    const match = { $regex: escapeRegex(term), $options: "i" };
    filter.$or = [{ name: match }, { contactEmail: match }, { applicantEmail: match }, { slug: match }];
  }

  const direction = input.sort === "oldest" ? 1 : -1;

  const [organizations, total] = await Promise.all([
    Organization.find(filter)
      .sort({ createdAt: direction, _id: direction })
      .skip(skip)
      .limit(limit),
    Organization.countDocuments(filter),
  ]);

  return {
    organizations: await present(organizations),
    pagination: buildPaginationMeta(page, limit, total),
  };
}

/**
 * Fetches a single organization by ID for Super Admin review.
 */
export async function getOrganizationById(id: string) {
  const organization = await Organization.findById(id);
  if (!organization) {
    throw new ApiError(404, "Organization not found.");
  }
  return presentOne(organization);
}

/**
 * Approves a pending (or previously rejected) organization application, granting it
 * the ability to authenticate. The status transition is a single conditional update,
 * so concurrent approve/reject calls cannot both succeed.
 */
export async function approveOrganization(
  id: string,
  approvedByUserId: string,
  slugOverride?: string
) {
  const organization = await Organization.findById(id);
  if (!organization) {
    throw new ApiError(404, "Organization not found.");
  }

  if (organization.approvalStatus === "approved") {
    throw new ApiError(400, "This organization is already approved.");
  }

  // Re-approving a rejected org must not give the same applicant two live organizations
  // (e.g. they re-applied after the rejection).
  if (organization.applicantEmail) {
    const sibling = await Organization.exists({
      _id: { $ne: organization._id },
      applicantEmail: organization.applicantEmail,
      approvalStatus: { $in: ["pending", "approved"] },
    });
    if (sibling) {
      throw new ApiError(
        409,
        "Another pending or approved organization already exists for this applicant email."
      );
    }
  }

  const set: Record<string, unknown> = {
    approvalStatus: "approved",
    approvedBy: oid(approvedByUserId),
    approvedAt: new Date(),
    // Clear any prior rejection state in case this is a re-review after an earlier rejection
    rejectedBy: null,
    rejectedAt: null,
    rejectionReason: null,
  };

  // Optional slug correction at approval time (e.g. a squatted/suffixed slug).
  // Only allowed here, before the tenant can authenticate, since login resolves by slug.
  if (slugOverride && slugOverride !== organization.slug) {
    const taken = await Organization.exists({ slug: slugOverride, _id: { $ne: organization._id } });
    if (taken) {
      throw new ApiError(409, "This slug is already in use by another organization.");
    }
    set.slug = slugOverride;
  }

  let updated;
  try {
    updated = await Organization.findOneAndUpdate(
      { _id: organization._id, approvalStatus: { $in: ["pending", "rejected"] } },
      { $set: set },
      { new: true }
    );
  } catch (error) {
    // Race with another org claiming the slug between the check above and the update
    if ((error as { code?: number }).code === 11000) {
      throw new ApiError(409, "This slug is already in use by another organization.");
    }
    throw error;
  }

  if (!updated) {
    throw new ApiError(409, "This organization's status changed concurrently. Reload and retry.");
  }

  await recordAudit({
    organizationId: updated._id,
    actorUserId: approvedByUserId,
    action: "organization.approved",
    targetType: "organization",
    targetId: updated._id,
    before: {
      approvalStatus: organization.approvalStatus,
      ...(set.slug ? { slug: organization.slug } : {}),
    },
    after: { approvalStatus: "approved", ...(set.slug ? { slug: set.slug } : {}) },
  });

  return presentOne(updated);
}

/**
 * Rejects a pending organization application, permanently blocking authentication
 * until (and unless) a Super Admin later approves it.
 */
export async function rejectOrganization(
  id: string,
  rejectedByUserId: string,
  reason: string
) {
  // Only pending applications can be rejected. Rejecting an approved org would log out
  // every user mid-shift (authenticate re-checks approvalStatus per request); suspend a live
  // organization instead. The status check is part of the update filter so it is atomic
  // with the transition.
  const updated = await Organization.findOneAndUpdate(
    { _id: id, approvalStatus: "pending" },
    {
      $set: {
        approvalStatus: "rejected",
        rejectedBy: oid(rejectedByUserId),
        rejectedAt: new Date(),
        rejectionReason: reason,
      },
    },
    { new: true }
  );

  if (!updated) {
    const existing = await Organization.findById(id);
    if (!existing) {
      throw new ApiError(404, "Organization not found.");
    }
    throw new ApiError(
      400,
      `Only pending organizations can be rejected. This organization is ${existing.approvalStatus}.`
    );
  }

  await recordAudit({
    organizationId: updated._id,
    actorUserId: rejectedByUserId,
    action: "organization.rejected",
    targetType: "organization",
    targetId: updated._id,
    before: { approvalStatus: "pending" },
    after: { approvalStatus: "rejected", rejectionReason: reason },
  });

  return presentOne(updated);
}

/** Explains why a suspend/reactivate found nothing to change. */
async function stateConflict(id: string, action: "suspend" | "reactivate"): Promise<never> {
  const existing = await Organization.findById(id);
  if (!existing) {
    throw new ApiError(404, "Organization not found.");
  }
  if (existing.approvalStatus !== "approved") {
    throw ApiError.coded(
      409,
      "ORGANIZATION_NOT_APPROVED",
      `Only approved organizations can be ${action === "suspend" ? "suspended" : "reactivated"}. This organization is ${existing.approvalStatus}.`
    );
  }
  if (action === "suspend") {
    throw ApiError.coded(409, "ORGANIZATION_ALREADY_SUSPENDED", "This organization is already suspended.");
  }
  throw ApiError.coded(409, "ORGANIZATION_NOT_SUSPENDED", "This organization is not suspended.");
}

/**
 * Suspends an approved organization: its users can no longer sign in, refresh or call the API
 * (authenticate re-checks isActive on every request), and every session is revoked so a
 * reactivation starts from a fresh sign-in.
 */
export async function suspendOrganization(id: string, suspendedByUserId: string, reason: string) {
  const updated = await Organization.findOneAndUpdate(
    { _id: id, approvalStatus: "approved", isActive: { $ne: false } },
    {
      $set: {
        isActive: false,
        suspendedBy: oid(suspendedByUserId),
        suspendedAt: new Date(),
        suspensionReason: reason,
      },
    },
    { new: true }
  );
  if (!updated) {
    return stateConflict(id, "suspend");
  }

  await User.updateMany(
    { organizationId: updated._id },
    { $set: { refreshTokens: [], usedRefreshTokens: [] } }
  );

  await recordAudit({
    organizationId: updated._id,
    actorUserId: suspendedByUserId,
    action: "organization.suspended",
    targetType: "organization",
    targetId: updated._id,
    before: { isActive: true },
    after: { isActive: false, suspensionReason: reason },
  });

  return presentOne(updated);
}

/**
 * Lifts a suspension. Users sign in again (their sessions were revoked on suspension).
 * The suspension details are cleared from the organization; the audit log keeps them.
 */
export async function reactivateOrganization(id: string, reactivatedByUserId: string) {
  const updated = await Organization.findOneAndUpdate(
    { _id: id, approvalStatus: "approved", isActive: false },
    { $set: { isActive: true, suspendedBy: null, suspendedAt: null, suspensionReason: null } }
  );
  if (!updated) {
    return stateConflict(id, "reactivate");
  }

  // `updated` is the document before the change, so its suspension reason is still there.
  await recordAudit({
    organizationId: updated._id,
    actorUserId: reactivatedByUserId,
    action: "organization.reactivated",
    targetType: "organization",
    targetId: updated._id,
    before: { isActive: false, suspensionReason: updated.suspensionReason ?? null },
    after: { isActive: true },
  });

  // Re-read rather than patch the old copy, so updatedAt is the stored value.
  const current = await Organization.findById(updated._id);
  return presentOne(current!);
}
