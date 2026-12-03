/**
 * Purpose: Integration tests for the Super Admin portal endpoints:
 * organization search/sort/reviewer, suspend/reactivate (incl. the refresh check), and the
 * cross-organization audit log.
 */

import mongoose from "mongoose";
import { beforeEach, describe, expect, it } from "vitest";
import { request } from "../helpers/testApp";
import { User } from "../../src/models/user.model";
import { Organization } from "../../src/models/organization.model";
import { AuditLog } from "../../src/models/auditLog.model";
import { Store } from "../../src/models/store.model";

const ORGS = "/api/v1/platform/organizations";
const AUDIT = "/api/v1/platform/audit-logs";
const PASSWORD = "SecurePassword123";

let token: string;
let superAdminId: string;

const auth = () => ({ Authorization: `Bearer ${token}` });
const listOrgs = (query: Record<string, string | number> = {}) =>
  request.get(ORGS).query(query).set(auth());
const listAudit = (query: Record<string, string | number> = {}) =>
  request.get(AUDIT).query(query).set(auth());
const approve = (id: string) => request.post(`${ORGS}/${id}/approve`).set(auth()).send({});
const reject = (id: string) =>
  request.post(`${ORGS}/${id}/reject`).set(auth()).send({ reason: "Not a valid business" });
const suspend = (id: string, reason = "Payment overdue by 30 days") =>
  request.post(`${ORGS}/${id}/suspend`).set(auth()).send({ reason });
const reactivate = (id: string) => request.post(`${ORGS}/${id}/reactivate`).set(auth()).send();

async function signupOk(adminEmail: string, organizationName: string): Promise<string> {
  const res = await request.post("/api/v1/auth/signup").send({
    organizationName,
    contactPhone: "+911234567890",
    adminFirstName: "Jane",
    adminLastName: "Doe",
    adminEmail,
    adminPassword: PASSWORD,
  });
  expect(res.status).toBe(201);
  const org = await Organization.findOne({ applicantEmail: adminEmail.toLowerCase() });
  return org!._id.toString();
}

const tenantLogin = (orgSlug: string, email: string) =>
  request.post("/api/v1/auth/login").send({ orgSlug, email, password: PASSWORD });

/** Inserts organizations directly, with fixed createdAt values, for search and sort tests. */
async function insertOrgs(
  rows: { name: string; slug: string; contactEmail: string; applicantEmail?: string; createdAt: string }[]
) {
  await Organization.collection.insertMany(
    rows.map((row) => ({
      ...row,
      contactPhone: "+911234567890",
      approvalStatus: "pending",
      isActive: true,
      isDelete: false,
      settings: { currency: "INR", timezone: "UTC" },
      createdAt: new Date(row.createdAt),
      updatedAt: new Date(row.createdAt),
    }))
  );
}

describe("Super Admin portal endpoints", () => {
  beforeEach(async () => {
    await Organization.init();
    const admin = await User.create({
      email: "platform@example.com",
      passwordHash: PASSWORD,
      firstName: "Test",
      lastName: "Admin",
      isSuperAdmin: true,
      organizationId: null,
      isActive: true,
    });
    superAdminId = admin._id.toString();
    const login = await request
      .post("/api/v1/platform/auth/login")
      .send({ email: "platform@example.com", password: PASSWORD });
    expect(login.status).toBe(200);
    token = login.body.data.accessToken;
  });

  describe("GET /platform/organizations: search, sort, reviewer", () => {
    beforeEach(async () => {
      await insertOrgs([
        { name: "Sharma General Store", slug: "sharma-general", contactEmail: "contact@sharma.in", applicantEmail: "rohan@sharma.in", createdAt: "2026-11-01T00:00:00Z" },
        { name: "Al Noor Trading", slug: "al-noor", contactEmail: "info@alnoor.bh", applicantEmail: "owner@alnoor.bh", createdAt: "2026-11-02T00:00:00Z" },
        { name: "Gulf (Retail) Co.", slug: "gulf-retail", contactEmail: "hello@gulf.ae", createdAt: "2026-11-03T00:00:00Z" },
      ]);
    });

    it("sorts newest first by default and oldest first on request", async () => {
      const newest = await listOrgs();
      expect(newest.status).toBe(200);
      expect(newest.body.data.organizations.map((o: { slug: string }) => o.slug)).toEqual([
        "gulf-retail",
        "al-noor",
        "sharma-general",
      ]);

      const oldest = await listOrgs({ sort: "oldest" });
      expect(oldest.body.data.organizations.map((o: { slug: string }) => o.slug)).toEqual([
        "sharma-general",
        "al-noor",
        "gulf-retail",
      ]);

      const unknown = await listOrgs({ sort: "sideways" });
      expect(unknown.body.data.organizations[0].slug).toBe("gulf-retail");
    });

    it.each([
      ["name, case-insensitive", "SHARMA", ["sharma-general"]],
      ["contact email", "info@alnoor", ["al-noor"]],
      ["applicant email", "rohan@", ["sharma-general"]],
      ["slug", "gulf-ret", ["gulf-retail"]],
      ["regex characters literally", "(Retail)", ["gulf-retail"]],
      ["a dot literally, not as a wildcard", "Co.", ["gulf-retail"]],
      ["nothing", "zzz", []],
    ])("q matches %s", async (_label, q, slugs) => {
      const res = await listOrgs({ q });
      expect(res.status).toBe(200);
      expect(res.body.data.organizations.map((o: { slug: string }) => o.slug)).toEqual(slugs);
      expect(res.body.data.pagination.total).toBe(slugs.length);
    });

    it("combines q with status and pagination", async () => {
      const res = await listOrgs({ q: "a", status: "pending", limit: 2, page: 2, sort: "oldest" });
      expect(res.body.data.pagination).toEqual({ page: 2, limit: 2, total: 3, totalPages: 2 });
      expect(res.body.data.organizations.map((o: { slug: string }) => o.slug)).toEqual(["gulf-retail"]);
    });

    it("returns reviewedBy and reviewedAt for approved and rejected, null for pending", async () => {
      const approvedId = await signupOk("a@example.com", "Approved Org");
      const rejectedId = await signupOk("r@example.com", "Rejected Org");
      await approve(approvedId).expect(200);
      await reject(rejectedId).expect(200);

      const res = await listOrgs({ limit: 100 });
      const byId = new Map(
        res.body.data.organizations.map((o: { _id: string }) => [o._id, o])
      ) as Map<string, { reviewedBy: unknown; reviewedAt: string | null; approvedAt: string; rejectedAt: string }>;

      const approved = byId.get(approvedId)!;
      expect(approved.reviewedBy).toEqual({ id: superAdminId, name: "Test Admin" });
      expect(approved.reviewedAt).toBe(approved.approvedAt);

      const rejected = byId.get(rejectedId)!;
      expect(rejected.reviewedBy).toEqual({ id: superAdminId, name: "Test Admin" });
      expect(rejected.reviewedAt).toBe(rejected.rejectedAt);

      const pending = res.body.data.organizations.find((o: { slug: string }) => o.slug === "al-noor");
      expect(pending.reviewedBy).toBeNull();
      expect(pending.reviewedAt).toBeNull();
    });

    it("includes the reviewer on GET /:id and on the approve response", async () => {
      const id = await signupOk("a@example.com", "Approved Org");
      const approved = await approve(id);
      expect(approved.body.data.reviewedBy).toEqual({ id: superAdminId, name: "Test Admin" });

      const one = await request.get(`${ORGS}/${id}`).set(auth());
      expect(one.body.data.reviewedBy).toEqual({ id: superAdminId, name: "Test Admin" });
    });

    it("keeps a deleted reviewer's id with a null name", async () => {
      const id = await signupOk("a@example.com", "Approved Org");
      await Organization.updateOne(
        { _id: id },
        { $set: { approvalStatus: "approved", approvedBy: new mongoose.Types.ObjectId(), approvedAt: new Date() } }
      );
      const one = await request.get(`${ORGS}/${id}`).set(auth());
      expect(one.body.data.reviewedBy).toEqual({ id: expect.any(String), name: null });
    });
  });

  describe("Suspend and reactivate", () => {
    let orgId: string;
    const email = "owner@acme.test";

    beforeEach(async () => {
      orgId = await signupOk(email, "Acme Retail");
      await approve(orgId).expect(200);
    });

    it("suspends an approved organization, revokes its sessions and blocks its users", async () => {
      const login = await tenantLogin("acme-retail", email);
      expect(login.status).toBe(200);
      const { accessToken, refreshToken } = login.body.data;

      const res = await suspend(orgId);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        isActive: false,
        suspendedBy: superAdminId,
        suspensionReason: "Payment overdue by 30 days",
      });
      expect(res.body.data.suspendedAt).toEqual(expect.any(String));

      const user = await User.findOne({ email }).select("+refreshTokens");
      expect(user!.refreshTokens).toHaveLength(0);

      const me = await request.get("/api/v1/auth/me").set("Authorization", `Bearer ${accessToken}`);
      expect(me.status).toBe(401);

      const refresh = await request.post("/api/v1/auth/refresh").send({ refreshToken });
      expect(refresh.status).toBe(401);

      const again = await tenantLogin("acme-retail", email);
      expect(again.status).toBe(403);
      expect(again.body.message).toMatch(/suspended/);
    });

    it("refuses a refresh while the organization is suspended, even with a live session", async () => {
      const { refreshToken } = (await tenantLogin("acme-retail", email)).body.data;
      // Suspended outside the endpoint, so the session is still stored.
      await Organization.updateOne({ _id: orgId }, { $set: { isActive: false } });

      const res = await request.post("/api/v1/auth/refresh").send({ refreshToken });
      expect(res.status).toBe(401);
      expect(res.body.message).toMatch(/suspended/);

      await Organization.updateOne({ _id: orgId }, { $set: { isActive: true } });
      const ok = await request.post("/api/v1/auth/refresh").send({ refreshToken });
      expect(ok.status).toBe(200);
    });

    it("reactivates: clears the suspension and users can sign in again", async () => {
      await suspend(orgId).expect(200);
      const res = await reactivate(orgId);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        isActive: true,
        suspendedBy: null,
        suspendedAt: null,
        suspensionReason: null,
      });
      expect((await tenantLogin("acme-retail", email)).status).toBe(200);
    });

    it("409 ORGANIZATION_ALREADY_SUSPENDED on a second suspend", async () => {
      await suspend(orgId).expect(200);
      const res = await suspend(orgId, "Another reason here");
      expect([res.status, res.body.code]).toEqual([409, "ORGANIZATION_ALREADY_SUSPENDED"]);
      expect((await Organization.findById(orgId))!.suspensionReason).toBe("Payment overdue by 30 days");
    });

    it("409 ORGANIZATION_NOT_SUSPENDED when reactivating an active organization", async () => {
      const res = await reactivate(orgId);
      expect([res.status, res.body.code]).toEqual([409, "ORGANIZATION_NOT_SUSPENDED"]);
    });

    it("409 ORGANIZATION_NOT_APPROVED for pending or rejected organizations", async () => {
      const pendingId = await signupOk("p@example.com", "Pending Org");
      const p = await suspend(pendingId);
      expect([p.status, p.body.code]).toEqual([409, "ORGANIZATION_NOT_APPROVED"]);
      expect((await Organization.findById(pendingId))!.isActive).toBe(true);

      await reject(pendingId).expect(200);
      const r = await reactivate(pendingId);
      expect([r.status, r.body.code]).toEqual([409, "ORGANIZATION_NOT_APPROVED"]);
    });

    it("400 for a missing or short reason, 404 for an unknown organization, 401 without a token", async () => {
      expect((await suspend(orgId, "no")).status).toBe(400);
      expect((await request.post(`${ORGS}/${orgId}/suspend`).set(auth()).send({})).status).toBe(400);
      expect((await suspend(new mongoose.Types.ObjectId().toString())).status).toBe(404);
      expect((await reactivate(new mongoose.Types.ObjectId().toString())).status).toBe(404);
      expect((await request.post(`${ORGS}/${orgId}/suspend`).send({ reason: "Some reason" })).status).toBe(401);
    });

    it("concurrent suspends: exactly one succeeds", async () => {
      const [a, b] = await Promise.all([suspend(orgId), suspend(orgId)]);
      expect([a.status, b.status].sort()).toEqual([200, 409]);
    });
  });

  describe("GET /platform/audit-logs", () => {
    it("records approve, reject, suspend and reactivate with the Super Admin as actor", async () => {
      const id = await signupOk("a@example.com", "Acme Retail");
      const otherId = await signupOk("b@example.com", "Other Org");
      await approve(id).expect(200);
      await reject(otherId).expect(200);
      await suspend(id).expect(200);
      await reactivate(id).expect(200);

      const res = await listAudit({ category: "organization" });
      expect(res.status).toBe(200);
      const entries = res.body.data.auditLogs;
      expect(entries.map((e: { action: string }) => e.action)).toEqual([
        "organization.reactivated",
        "organization.suspended",
        "organization.rejected",
        "organization.approved",
      ]);
      expect(entries[0]).toEqual({
        id: expect.any(String),
        action: "organization.reactivated",
        organization: { id, name: "Acme Retail" },
        actor: { id: superAdminId, name: "Test Admin", email: "platform@example.com" },
        targetType: "organization",
        target: { id, label: "Acme Retail" },
        before: { isActive: false, suspensionReason: "Payment overdue by 30 days" },
        after: { isActive: true },
        createdAt: expect.any(String),
      });
      expect(entries[2].after).toEqual({ approvalStatus: "rejected", rejectionReason: "Not a valid business" });
      expect(entries[3].before).toEqual({ approvalStatus: "pending" });
      expect(res.body.data.pagination).toEqual({ page: 1, limit: 20, total: 4, totalPages: 1 });
    });

    describe("filters and labels", () => {
      let orgA: mongoose.Types.ObjectId;
      let orgB: mongoose.Types.ObjectId;
      let actorId: mongoose.Types.ObjectId;
      let deletedUserId: mongoose.Types.ObjectId;
      let storeId: mongoose.Types.ObjectId;

      beforeEach(async () => {
        orgA = new mongoose.Types.ObjectId();
        orgB = new mongoose.Types.ObjectId();
        await Organization.collection.insertMany([
          { _id: orgA, name: "Org A", slug: "org-a", contactEmail: "a@a.test", contactPhone: "1", approvalStatus: "approved", isActive: true, isDelete: false, settings: { currency: "INR", timezone: "UTC" } },
          { _id: orgB, name: "Org B", slug: "org-b", contactEmail: "b@b.test", contactPhone: "1", approvalStatus: "approved", isActive: true, isDelete: false, settings: { currency: "INR", timezone: "UTC" } },
        ]);
        const actor = await User.create({ organizationId: orgA, email: "owner@a.test", passwordHash: PASSWORD, firstName: "Rohan", lastName: "Sharma", isActive: true });
        const gone = await User.create({ organizationId: orgA, email: "gone@a.test", passwordHash: PASSWORD, firstName: "Priya", lastName: "Nair", isActive: true });
        await User.updateOne({ _id: gone._id }, { $set: { isDelete: true } });
        const store = await Store.collection.insertOne({ organizationId: orgA, name: "Main Branch", isDelete: false });
        actorId = actor._id;
        deletedUserId = gone._id;
        storeId = store.insertedId as mongoose.Types.ObjectId;

        await AuditLog.collection.insertMany([
          { organizationId: orgA, actorUserId: actorId, action: "user.invited", targetType: "user", targetId: deletedUserId, after: { email: "gone@a.test" }, createdAt: new Date("2026-12-01T10:00:00Z") },
          { organizationId: orgA, actorUserId: actorId, action: "store.created", targetType: "store", targetId: storeId, after: { name: "Main Branch" }, createdAt: new Date("2026-12-02T10:00:00Z") },
          { organizationId: orgA, actorUserId: actorId, action: "role.deleted", targetType: "role", targetId: new mongoose.Types.ObjectId(), before: { name: "Night Shift" }, createdAt: new Date("2026-12-02T12:00:00Z") },
          { organizationId: orgB, actorUserId: new mongoose.Types.ObjectId(), action: "user.activated", targetType: "user", targetId: new mongoose.Types.ObjectId(), before: { isActive: false }, after: { isActive: true }, createdAt: new Date("2026-12-03T10:00:00Z") },
        ]);
      });

      it("lists every organization newest first, with names (soft-deleted included)", async () => {
        const res = await listAudit();
        const entries = res.body.data.auditLogs;
        expect(entries.map((e: { action: string }) => e.action)).toEqual([
          "user.activated",
          "role.deleted",
          "store.created",
          "user.invited",
        ]);
        expect(entries[0].organization).toEqual({ id: String(orgB), name: "Org B" });
        expect(entries[0].actor).toEqual({ id: expect.any(String), name: null, email: null });
        expect(entries[0].target.label).toBeNull();
        expect(entries[1].target).toEqual({ id: expect.any(String), label: "Night Shift" });
        expect(entries[1].after).toBeNull();
        expect(entries[2].target).toEqual({ id: String(storeId), label: "Main Branch" });
        expect(entries[3].actor).toEqual({ id: String(actorId), name: "Rohan Sharma", email: "owner@a.test" });
        expect(entries[3].target).toEqual({ id: String(deletedUserId), label: "Priya Nair" });
      });

      it("filters by category", async () => {
        const res = await listAudit({ category: "user" });
        expect(res.body.data.auditLogs.map((e: { action: string }) => e.action)).toEqual([
          "user.activated",
          "user.invited",
        ]);
      });

      it("filters by organizationId", async () => {
        const res = await listAudit({ organizationId: String(orgB) });
        expect(res.body.data.auditLogs).toHaveLength(1);
        expect(res.body.data.auditLogs[0].organization.name).toBe("Org B");
      });

      it("filters by from/to (ISO date-times and bare UTC days)", async () => {
        const iso = await listAudit({ from: "2026-12-02T00:00:00Z", to: "2026-12-02T11:00:00Z" });
        expect(iso.body.data.auditLogs.map((e: { action: string }) => e.action)).toEqual(["store.created"]);

        const days = await listAudit({ from: "2026-12-02", to: "2026-12-02" });
        expect(days.body.data.auditLogs.map((e: { action: string }) => e.action)).toEqual([
          "role.deleted",
          "store.created",
        ]);
      });

      it("paginates", async () => {
        const res = await listAudit({ page: 2, limit: 3 });
        expect(res.body.data.pagination).toEqual({ page: 2, limit: 3, total: 4, totalPages: 2 });
        expect(res.body.data.auditLogs.map((e: { action: string }) => e.action)).toEqual(["user.invited"]);
      });

      it("an unknown category or malformed organizationId gives an empty page", async () => {
        for (const query of [{ category: "sales" }, { organizationId: "not-an-id" }]) {
          const res = await listAudit(query);
          expect(res.status).toBe(200);
          expect(res.body.data.auditLogs).toEqual([]);
          expect(res.body.data.pagination.total).toBe(0);
        }
      });
    });

    it("requires a Super Admin token", async () => {
      expect((await request.get(AUDIT)).status).toBe(401);

      const orgId = await signupOk("a@example.com", "Acme Retail");
      await approve(orgId).expect(200);
      const login = await tenantLogin("acme-retail", "a@example.com");
      const res = await request.get(AUDIT).set("Authorization", `Bearer ${login.body.data.accessToken}`);
      expect(res.status).toBe(401);
    });
  });
});
