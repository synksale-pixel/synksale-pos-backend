/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Purpose: Approval model (Phase 4d till approvals).
 * A manager's one-time approval at the till: they type their email and password, and the till
 * gets a token for one action at one store, valid for 2 minutes and usable once. The return,
 * void or sale that uses it marks it used inside its own transaction, so an aborted request
 * leaves the token usable.
 *
 * Only the SHA-256 of the token is stored. Rows are kept a day after they expire (for the
 * `expired` / `used` answers and a short audit trail), then removed by a TTL index.
 */

import mongoose, { Schema, Document } from "mongoose";
import { tenantScopePlugin } from "./plugins/tenantScope.plugin";
import { APPROVAL_ACTIONS, ApprovalAction } from "../validators/saleReturn.validator";

export interface IApproval {
  organizationId: mongoose.Types.ObjectId;
  storeId: mongoose.Types.ObjectId;
  action: ApprovalAction;
  tokenHash: string;
  approverId: mongoose.Types.ObjectId;
  approverName: string;
  /** The till user who asked. */
  requestedById: mongoose.Types.ObjectId;
  expiresAt: Date;
  usedAt: Date | null;
  /** What used it: "sale:<id>" or "return:<id>". */
  usedFor: string | null;
  createdAt?: Date;
}

export type ApprovalDocument = Document<mongoose.Types.ObjectId, Record<string, never>, IApproval> & IApproval;
export type ApprovalModel = mongoose.Model<IApproval, Record<string, never>>;

const approvalSchema = new Schema<IApproval, ApprovalModel>(
  {
    storeId: { type: Schema.Types.ObjectId, ref: "Store", required: true },
    action: { type: String, enum: APPROVAL_ACTIONS, required: true },
    tokenHash: { type: String, required: true },
    approverId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    approverName: { type: String, required: true },
    requestedById: { type: Schema.Types.ObjectId, ref: "User", required: true },
    expiresAt: { type: Date, required: true },
    usedAt: { type: Date, default: null },
    usedFor: { type: String, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

approvalSchema.index({ tokenHash: 1 }, { unique: true });
/** Removed a day after expiry. */
approvalSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 24 * 60 * 60 });

approvalSchema.plugin(tenantScopePlugin, { scope: "organization", softDelete: false });

const cleanTransform = (_doc: any, ret: any) => {
  delete ret.__v;
  delete ret.tokenHash;
  return ret;
};
approvalSchema.set("toJSON", { transform: cleanTransform });
approvalSchema.set("toObject", { transform: cleanTransform });

const Approval = mongoose.model<IApproval, ApprovalModel>("Approval", approvalSchema);

export default Approval;
export { Approval };
