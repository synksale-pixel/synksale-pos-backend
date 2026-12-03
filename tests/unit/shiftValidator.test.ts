/**
 * Purpose: Phase 4b shift and cash drawer validators (contract).
 */

import { describe, expect, it } from "vitest";
import {
  cashMovementSchema,
  closeShiftSchema,
  listCashMovementsQuerySchema,
  listOrganizationCashMovementsQuerySchema,
  listOrganizationShiftsQuerySchema,
  listShiftsQuerySchema,
  openShiftSchema,
  startBreakSchema,
} from "../../src/validators/shift.validator";
import { updateStoreSchema } from "../../src/validators/store.validator";
import { createRegisterSchema, updateRegisterSchema } from "../../src/validators/register.validator";

const REGISTER = "665f1c2e8a4b3c0012ab4200";
const messages = (result: { success: boolean; error?: { issues: { message: string }[] } }) =>
  result.success ? [] : result.error!.issues.map((issue) => issue.message);

describe("openShiftSchema", () => {
  it("accepts a register and a float, with an optional count and notes", () => {
    const result = openShiftSchema.safeParse({
      registerId: REGISTER,
      openingCash: "50.000",
      openingCount: [{ value: "20.000", quantity: 2 }, { value: "10.000", quantity: 1 }],
      notes: "Handed over",
    });
    expect(result.success).toBe(true);
  });

  it("needs registerId and openingCash, and refuses unknown fields", () => {
    expect(openShiftSchema.safeParse({ openingCash: "50" }).success).toBe(false);
    expect(openShiftSchema.safeParse({ registerId: REGISTER }).success).toBe(false);
    expect(openShiftSchema.safeParse({ registerId: REGISTER, openingCash: "50", storeId: REGISTER }).success).toBe(false);
  });

  it("refuses a negative or numeric float", () => {
    expect(openShiftSchema.safeParse({ registerId: REGISTER, openingCash: "-1" }).success).toBe(false);
    expect(openShiftSchema.safeParse({ registerId: REGISTER, openingCash: 50 }).success).toBe(false);
  });
});

describe("count lines", () => {
  const close = (count: unknown) => closeShiftSchema.safeParse({ countedCash: "10.000", count });

  it("refuses a value listed twice, a zero value, fractional or negative quantities and empty counts", () => {
    expect(messages(close([{ value: "5", quantity: 1 }, { value: "5.000", quantity: 1 }]))).toContain(
      "Each note or coin value can appear only once."
    );
    expect(close([{ value: "0", quantity: 1 }]).success).toBe(false);
    expect(close([{ value: "5", quantity: 1.5 }]).success).toBe(false);
    expect(close([{ value: "5", quantity: -1 }]).success).toBe(false);
    expect(close([]).success).toBe(false);
  });

  it("allows a quantity of 0 (a denomination row left empty)", () => {
    expect(close([{ value: "5", quantity: 2 }, { value: "1", quantity: 0 }]).success).toBe(true);
  });
});

describe("startBreakSchema", () => {
  it("takes the four break types only", () => {
    for (const type of ["lunch", "prayer", "short", "personal"]) expect(startBreakSchema.safeParse({ type }).success).toBe(true);
    expect(startBreakSchema.safeParse({ type: "smoke" }).success).toBe(false);
  });
});

describe("cashMovementSchema", () => {
  const movement = (body: Record<string, unknown>) =>
    cashMovementSchema.safeParse({ type: "pay_out", amount: "12.000", reason: "petty_cash", ...body });

  it("accepts a reason that fits the type", () => {
    expect(movement({}).success).toBe(true);
    expect(movement({ type: "pay_in", reason: "correction" }).success).toBe(true);
    expect(movement({ type: "drop", reason: "bank_deposit", reference: "SLIP-9" }).success).toBe(true);
  });

  it("refuses a reason of another type", () => {
    expect(messages(movement({ type: "drop", reason: "petty_cash" }))).toContain(
      "reason for drop must be one of: to_safe, bank_deposit, other."
    );
  });

  it("needs a note when the reason is other", () => {
    expect(messages(movement({ reason: "other" }))).toContain("note is required when reason is other.");
    expect(movement({ reason: "other", note: "Window cleaner" }).success).toBe(true);
  });

  it("needs a positive amount", () => {
    expect(movement({ amount: "0" }).success).toBe(false);
    expect(movement({ amount: "0.000" }).success).toBe(false);
  });
});

describe("listShiftsQuerySchema", () => {
  it("takes local dates and a variance status", () => {
    expect(listShiftsQuerySchema.safeParse({ from: "2026-12-01", to: "2026-12-07", variance: "short" }).success).toBe(true);
    expect(listShiftsQuerySchema.safeParse({ from: "01/12/2026" }).success).toBe(false);
    expect(listShiftsQuerySchema.safeParse({ variance: "off" }).success).toBe(false);
  });
});

describe("list queries added after the frontend sign-off", () => {
  const STORE = "665f1c2e8a4b3c0012ab3400";

  it("GET /shifts takes the store list's filters plus an optional storeId", () => {
    expect(listOrganizationShiftsQuerySchema.safeParse({}).success).toBe(true);
    expect(listOrganizationShiftsQuerySchema.safeParse({ storeId: STORE, status: "open,on_break", variance: "short" }).success).toBe(true);
    expect(listOrganizationShiftsQuerySchema.safeParse({ storeId: "all" }).success).toBe(false);
  });

  it("cash movement lists take type, reason, q and local dates", () => {
    expect(
      listCashMovementsQuerySchema.safeParse({ type: "pay_out", reason: "petty_cash", q: "PCV", from: "2026-12-01", to: "2026-12-07" }).success
    ).toBe(true);
    expect(listCashMovementsQuerySchema.safeParse({ reason: "lunch" }).success).toBe(false);
    expect(listCashMovementsQuerySchema.safeParse({ from: "2026/12/01" }).success).toBe(false);
    expect(listOrganizationCashMovementsQuerySchema.safeParse({ storeId: STORE, type: "drop" }).success).toBe(true);
    expect(listOrganizationCashMovementsQuerySchema.safeParse({ storeId: "x" }).success).toBe(false);
  });
});

describe("cash settings fields", () => {
  it("store cashSettings takes tolerance and payOutLimit only", () => {
    expect(updateStoreSchema.safeParse({ cashSettings: { tolerance: "0.500", payOutLimit: "25" } }).success).toBe(true);
    expect(updateStoreSchema.safeParse({ cashSettings: { drawerLimit: "300" } }).success).toBe(false);
  });

  it("registers take a drawerLimit", () => {
    expect(createRegisterSchema.safeParse({ name: "Counter 2", drawerLimit: "300.000" }).success).toBe(true);
    expect(updateRegisterSchema.safeParse({ drawerLimit: "0" }).success).toBe(true);
    expect(updateRegisterSchema.safeParse({ drawerLimit: "-5" }).success).toBe(false);
  });
});
