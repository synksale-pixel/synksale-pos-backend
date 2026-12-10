/**
 * Purpose: Till approvals (Phase 4d).
 * A manager types their email and password on the till; if they hold the action at this store, the
 * till gets a one-time token (2 minutes, this store, this action). A return, void or sale that
 * needs the permission sends the token, and uses it up in its own transaction.
 *
 * What an approval covers (APPROVAL_COVERS): `sale:refund_override` also covers `sale:refund`,
 * `sale:price_override` also covers `sale:discount`, so one approval is always enough.
 *
 * The approver's password is checked like the till's unlock (POST /auth/verify-password): a wrong
 * one is a 400, not a 401, so the till's refresh/sign-out handling is never triggered.
 */

import crypto from "node:crypto";
import mongoose from "mongoose";
import { Approval } from "../models/approval.model";
import { User, IUser } from "../models/user.model";
import { ApiError } from "../utils/ApiError";
import { logger } from "../config/logger.config";
import { getEffectivePermissions } from "./permission.service";
import { personName, ShiftActor } from "./shift.service";
import {
  APPROVAL_COVERS,
  APPROVAL_TTL_SECONDS,
  ApprovalAction,
  CreateApprovalInput,
} from "../validators/saleReturn.validator";

const hashToken = (token: string) => crypto.createHash("sha256").update(token).digest("hex");

/** Issues an approval token. The caller (the till) has `sale:create` at the store (route). */
export async function createApproval(actor: ShiftActor, storeId: string, input: CreateApprovalInput) {
  const { organizationId } = actor;
  const approver = await User.findOne({
    organizationId,
    email: input.email.toLowerCase(),
    isSuperAdmin: false,
    isActive: true,
  }).select("+passwordHash");
  if (!approver || !(await approver.comparePassword(input.password))) {
    logger.warn(`[APPROVAL] Failed approval for ${input.action} at store=${storeId} org=${organizationId} asked by user=${actor.userId}`);
    throw ApiError.coded(400, "APPROVAL_INVALID_CREDENTIALS", "The approver's email or password is incorrect.", [
      { field: "password", code: "APPROVAL_INVALID_CREDENTIALS" },
    ]);
  }

  const name = personName(approver);
  const permissions = await getEffectivePermissions(approver as unknown as IUser, storeId);
  if (!permissions.includes("*") && !permissions.includes(input.action)) {
    throw ApiError.coded(403, "APPROVER_NOT_ALLOWED", `${name} cannot approve ${input.action} at this store.`, [
      { field: "email", code: "APPROVER_NOT_ALLOWED", meta: { action: input.action } },
    ]);
  }

  const token = `apv_${crypto.randomBytes(24).toString("base64url")}`;
  const expiresAt = new Date(Date.now() + APPROVAL_TTL_SECONDS * 1000);
  await Approval.create({
    organizationId,
    storeId,
    action: input.action,
    tokenHash: hashToken(token),
    approverId: approver._id,
    approverName: name,
    requestedById: actor.userId,
    expiresAt,
  });

  logger.info(`Approval ${input.action} by user=${approver._id} for user=${actor.userId} store=${storeId} org=${organizationId}`);
  return {
    approvalToken: token,
    action: input.action,
    approvedBy: { id: approver._id, name },
    storeId,
    expiresAt,
  };
}

export interface ResolvedApproval {
  id: mongoose.Types.ObjectId;
  action: ApprovalAction;
  approvedBy: { id: mongoose.Types.ObjectId; name: string };
  /** Whether this approval covers `permission`. */
  covers(permission: string): boolean;
}

const approvalInvalid = (reason: string, message: string) =>
  ApiError.coded(400, "APPROVAL_INVALID", message, [{ field: "approvalToken", code: "APPROVAL_INVALID", meta: { reason } }]);

/**
 * Checks a token without using it: it must exist, be unused and unexpired, and be for this store.
 * Whether it covers what is needed is the caller's question (`requireCover`).
 */
export async function resolveApproval(
  organizationId: string,
  storeId: string,
  token: string,
  session: mongoose.ClientSession
): Promise<ResolvedApproval> {
  const approval = await Approval.findOne({ organizationId, tokenHash: hashToken(token) }).session(session);
  if (!approval) throw approvalInvalid("not_found", "This approval is not valid. Ask the manager to approve again.");
  if (approval.usedAt) throw approvalInvalid("used", "This approval was already used. Ask the manager to approve again.");
  if (approval.expiresAt.getTime() <= Date.now()) {
    throw approvalInvalid("expired", "This approval has expired. Ask the manager to approve again.");
  }
  if (String(approval.storeId) !== storeId.toLowerCase()) {
    throw approvalInvalid("wrong_store", "This approval was given at another store.");
  }
  const action = approval.action;
  return {
    id: approval._id,
    action,
    approvedBy: { id: approval.approverId, name: approval.approverName },
    covers: (permission: string) => APPROVAL_COVERS[action].includes(permission),
  };
}

/** Refuses an approval that does not cover `permission`. */
export function requireCover(approval: ResolvedApproval, permission: string) {
  if (!approval.covers(permission)) {
    throw approvalInvalid("wrong_action", `This approval is for ${approval.action}; this needs ${permission}.`);
  }
}

/**
 * Uses the approval up, in the caller's transaction (an aborted request leaves it usable). A
 * concurrent request that used it first makes this one fail as `used`.
 */
export async function consumeApproval(
  organizationId: string,
  approval: ResolvedApproval,
  usedFor: string,
  session: mongoose.ClientSession
) {
  const now = new Date();
  const result = await Approval.updateOne(
    { _id: approval.id, organizationId, usedAt: null, expiresAt: { $gt: now } },
    { $set: { usedAt: now, usedFor } },
    { session }
  );
  if (result.modifiedCount !== 1) {
    throw approvalInvalid("used", "This approval was already used. Ask the manager to approve again.");
  }
}
