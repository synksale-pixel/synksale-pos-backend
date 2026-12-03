/**
 * Purpose: Phase 4b contract wiring the validator unit tests cannot see: the shift permissions'
 * role seeding and sync, the refusal of the not-yet-stored cash settings, and the Swagger document.
 */

import { beforeEach, describe, expect, it } from "vitest";
import { request } from "../helpers/testApp";
import { Organization } from "../../src/models/organization.model";
import { User } from "../../src/models/user.model";
import { Role } from "../../src/models/role.model";
import { seedDefaultRolesForOrganization, syncSystemRolePermissions } from "../../src/services/roleSeed.service";
import { generateAccessToken } from "../../src/services/auth.service";

const KEYS = ["shift:read", "shift:manage"];
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

const storeBody = (code: string) => ({
  name: code,
  code,
  address: { line1: "Road 2", city: "Manama", state: "Capital", country: "Bahrain", postalCode: "324" },
  countryCode: "BH",
  timezone: "Asia/Bahrain",
});

async function setup(slug: string) {
  const org = await Organization.create({
    name: slug,
    slug,
    contactEmail: `owner@${slug}.test`,
    contactPhone: "+973 1234 5678",
    approvalStatus: "approved",
    isActive: true,
    settings: { currency: "BHD", timezone: "Asia/Bahrain" },
  });
  await seedDefaultRolesForOrganization(org._id);
  const roles = await Role.find({ organizationId: org._id });
  const role = (s: string) => roles.find((r) => r.slug === s)!;
  return { org, role };
}

let ctx: Awaited<ReturnType<typeof setup>>;
let admin: string;

beforeEach(async () => {
  ctx = await setup("alnoor");
  const user = await User.create({
    organizationId: ctx.org._id,
    email: "admin@alnoor.test",
    passwordHash: "SecurePassword123",
    firstName: "T",
    lastName: "U",
    isActive: true,
    orgRoleId: ctx.role("org_admin")._id,
    storeAccess: [],
  });
  admin = generateAccessToken({ userId: user._id.toString(), organizationId: String(ctx.org._id), isSuperAdmin: false });
});

describe("shift permissions", () => {
  const permsOf = (slug: string) => ctx.role(slug).permissions as string[];

  it("seeds them per role: managers read and manage, accountants read, cashiers neither (blind close)", () => {
    for (const key of KEYS) {
      expect(permsOf("org_admin"), key).toContain(key);
      expect(permsOf("store_manager"), key).toContain(key);
      expect(permsOf("cashier"), key).not.toContain(key);
      expect(permsOf("inventory_clerk"), key).not.toContain(key);
    }
    expect(permsOf("accountant")).toContain("shift:read");
    expect(permsOf("accountant")).not.toContain("shift:manage");
  });

  it("sync adds them to an organization seeded before 4b, once", async () => {
    const old = await setup("legacy");
    await Role.updateMany({ organizationId: old.org._id }, { $pull: { permissions: { $in: KEYS } } });

    const results = await syncSystemRolePermissions(old.org._id);
    const added = Object.fromEntries(results.map((r) => [r.slug, [...r.added].sort()]));
    expect(added).toEqual({
      org_admin: [...KEYS].sort(),
      store_manager: [...KEYS].sort(),
      accountant: ["shift:read"],
    });
    expect(await syncSystemRolePermissions(old.org._id)).toEqual([]);
  });

  it("the catalog lists them and a store-scoped custom role can hold them", async () => {
    const catalog = await request.get("/api/v1/roles/permissions").set(auth(admin));
    expect(catalog.status).toBe(200);
    for (const key of KEYS) expect(JSON.stringify(catalog.body.data)).toContain(key);

    const res = await request.post("/api/v1/roles").set(auth(admin)).send({ name: "Supervisor", scope: "store", permissions: KEYS });
    expect(res.status).toBe(201);
  });
});

describe("cash settings are stored (4b-1)", () => {
  it("store cashSettings on create and update, at the currency's decimals", async () => {
    const created = await request
      .post("/api/v1/stores")
      .set(auth(admin))
      .send({ ...storeBody("SEEF"), cashSettings: { tolerance: "0.5" } });
    expect(created.status).toBe(201);
    expect(created.body.data.store.cashSettings).toEqual({ tolerance: "0.500", payOutLimit: "0.000" });

    const id = created.body.data.store._id;
    const updated = await request.patch(`/api/v1/stores/${id}`).set(auth(admin)).send({ cashSettings: { payOutLimit: "25" } });
    expect(updated.status).toBe(200);
    expect(updated.body.data.store.cashSettings).toEqual({ tolerance: "0.500", payOutLimit: "25.000" });

    const plain = await request.post("/api/v1/stores").set(auth(admin)).send(storeBody("MUHARRAQ"));
    expect(plain.body.data.store.cashSettings).toEqual({ tolerance: "0.000", payOutLimit: "0.000" });
  });

  it("refuses more decimals than the currency has", async () => {
    const res = await request
      .post("/api/v1/stores")
      .set(auth(admin))
      .send({ ...storeBody("SEEF"), cashSettings: { tolerance: "0.5001" } });
    expect(res.status).toBe(400);
  });

  it("register drawerLimit on create and update", async () => {
    const store = await request.post("/api/v1/stores").set(auth(admin)).send(storeBody("SEEF"));
    const id = store.body.data.store._id;
    const base = `/api/v1/stores/${id}/registers`;

    const created = await request.post(base).set(auth(admin)).send({ name: "Counter 2", drawerLimit: "300" });
    expect(created.status).toBe(201);
    expect(created.body.data.register).toMatchObject({ drawerLimit: "300.000", lastClosingCash: null, currentShift: null });

    const list = await request.get(base).set(auth(admin));
    const first = list.body.data.registers.find((r: { name: string }) => r.name === "Register 1");
    expect(first.drawerLimit).toBe("0.000");
    const updated = await request.patch(`${base}/${first._id}`).set(auth(admin)).send({ drawerLimit: "150.250" });
    expect(updated.status).toBe(200);
    expect(updated.body.data.register.drawerLimit).toBe("150.250");
  });
});

describe("OpenAPI document", () => {
  it("lists the shift paths and schemas", async () => {
    const res = await request.get("/api-docs.json");
    expect(res.status).toBe(200);
    const paths = Object.keys(res.body.paths);
    const methods = (suffix: string) => {
      const path = paths.find((x) => x.endsWith(suffix));
      expect(path, suffix).toBeDefined();
      return Object.keys(res.body.paths[path!]).sort();
    };
    expect(methods("/stores/{storeId}/shifts")).toEqual(["get", "post"]);
    expect(methods("/v1/shifts/current")).toEqual(["get"]);
    expect(methods("/shifts/{shiftId}")).toEqual(["get"]);
    expect(methods("/shifts/{shiftId}/breaks")).toEqual(["post"]);
    expect(methods("/shifts/{shiftId}/breaks/end")).toEqual(["post"]);
    expect(methods("/shifts/{shiftId}/close")).toEqual(["post"]);
    expect(methods("/shifts/{shiftId}/counts")).toEqual(["post"]);
    expect(methods("/shifts/{shiftId}/cash-movements")).toEqual(["post"]);
    // Added after the frontend sign-off: across stores, and the Movements tab.
    expect(methods("/v1/shifts")).toEqual(["get"]);
    expect(methods("/stores/{storeId}/cash-movements")).toEqual(["get"]);
    expect(methods("/v1/cash-movements")).toEqual(["get"]);
    // The Cash Sessions screen uses the shift list (19-Nov review): no separate resource.
    expect(paths.filter((x) => x.includes("cash-sessions"))).toEqual([]);

    const movement = res.body.paths[paths.find((x) => x.endsWith("/cash-movements"))!].post;
    expect(movement.parameters.map((p: { name: string }) => p.name.toLowerCase())).toContain("idempotency-key");

    expect(Object.keys(res.body.components.schemas)).toEqual(
      expect.arrayContaining([
        "OpenShiftInput",
        "StartBreakInput",
        "CloseShiftInput",
        "MidCountInput",
        "CashMovementInput",
        "Shift",
        "ShiftSummary",
        "ShiftBreak",
        "ShiftCash",
        "CashCount",
        "CashMovement",
        "ShiftData",
        "CurrentShiftData",
        "ShiftListData",
        "CashMovementData",
        "CashCountData",
        "CashMovementListItem",
        "CashMovementListData",
      ])
    );
    const schemas = res.body.components.schemas;
    const props = (name: string) => Object.keys(schemas[name].properties ?? schemas[name].allOf?.at(-1)?.properties ?? {});
    expect(props("CashCount")).toEqual(expect.arrayContaining(["expectedCash", "variance", "varianceStatus"]));
    expect(props("ShiftSummary")).toContain("store");
    expect(props("CashMovement")).toContain("date");
    expect(props("CashMovementListItem")).toEqual(expect.arrayContaining(["store", "register", "cashier"]));
    expect(res.body.tags.map((t: { name: string }) => t.name)).toContain("Shifts");
  });

  it("the 4b-2 preview list route answers 404 until implemented", async () => {
    // The store-level routes sit behind the stores router's authentication, like the other
    // store shift previews, so only the top-level ones are checked unauthenticated here.
    for (const path of ["/api/v1/cash-movements"]) {
      expect((await request.get(path)).status, path).toBe(404);
    }
  });

  it("the shift's payment methods use wallet, not upi", async () => {
    const res = await request.get("/api-docs.json");
    const shift = res.body.components.schemas.ShiftSummary;
    const byMethod = shift.properties.salesByMethod.properties ?? shift.properties.salesByMethod.allOf?.[0]?.properties;
    expect(Object.keys(byMethod).sort()).toEqual(["bank_transfer", "card", "cash", "wallet"]);
  });
});
