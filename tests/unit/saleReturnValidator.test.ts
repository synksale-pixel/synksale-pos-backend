/**
 * Purpose: Phase 4d return, void and approval validators (contract).
 */

import { describe, expect, it } from "vitest";
import {
  createApprovalSchema,
  createSaleReturnSchema,
  listOrganizationSaleReturnsQuerySchema,
  listSaleReturnsQuerySchema,
  saleRefundSchema,
  voidSaleSchema,
} from "../../src/validators/saleReturn.validator";

const SHIFT = "665f1c2e8a4b3c0012ab4501";
const LINE = "665f1c2e8a4b3c0012ab5110";
const LINE2 = "665f1c2e8a4b3c0012ab5111";
const ret = (extra: Record<string, unknown> = {}) => ({ shiftId: SHIFT, lines: [{ saleLineId: LINE, quantity: 1 }], reason: "defective", ...extra });
const ok = (body: unknown) => createSaleReturnSchema.safeParse(body).success;

describe("createSaleReturnSchema", () => {
  it("accepts a minimal return and a full one", () => {
    expect(ok(ret())).toBe(true);
    expect(
      ok(
        ret({
          lines: [
            { saleLineId: LINE, quantity: 0.5, restock: false },
            { saleLineId: LINE2, quantity: 2 },
          ],
          refunds: [
            { method: "card", amount: "2.000", reference: "RFND 1" },
            { method: "cash", amount: "0.750" },
          ],
          reason: "other",
          note: "Customer moved away",
          approvalToken: "apv_token",
        })
      )
    ).toBe(true);
  });

  it("refuses missing or bad fields", () => {
    expect(ok({ lines: [{ saleLineId: LINE, quantity: 1 }], reason: "defective" })).toBe(false);
    expect(ok(ret({ lines: [] }))).toBe(false);
    expect(ok(ret({ lines: [{ saleLineId: LINE, quantity: 0 }] }))).toBe(false);
    expect(ok(ret({ lines: [{ saleLineId: "nope", quantity: 1 }] }))).toBe(false);
    expect(ok(ret({ reason: "bored" }))).toBe(false);
    expect(ok(ret({ customerId: SHIFT }))).toBe(false);
  });

  it("refuses the same sale line twice, a method twice, and other without a note", () => {
    expect(ok(ret({ lines: [{ saleLineId: LINE, quantity: 1 }, { saleLineId: LINE.toUpperCase(), quantity: 1 }] }))).toBe(false);
    expect(ok(ret({ refunds: [{ method: "card", amount: "1" }, { method: "card", amount: "1" }] }))).toBe(false);
    const res = createSaleReturnSchema.safeParse(ret({ reason: "other" }));
    expect(res.success).toBe(false);
    expect(res.error!.issues[0].path).toEqual(["note"]);
  });
});

describe("saleRefundSchema", () => {
  it("needs a positive amount, a known method and no reference on cash", () => {
    expect(saleRefundSchema.safeParse({ method: "wallet", amount: "1.5", reference: "UPI 9" }).success).toBe(true);
    expect(saleRefundSchema.safeParse({ method: "cash", amount: "0" }).success).toBe(false);
    expect(saleRefundSchema.safeParse({ method: "cheque", amount: "1" }).success).toBe(false);
    expect(saleRefundSchema.safeParse({ method: "cash", amount: "1", reference: "X" }).success).toBe(false);
  });
});

describe("voidSaleSchema", () => {
  it("takes a reason, an optional note and token, nothing else", () => {
    expect(voidSaleSchema.safeParse({ reason: "cashier_error" }).success).toBe(true);
    expect(voidSaleSchema.safeParse({ reason: "other", note: "Test sale", approvalToken: "apv" }).success).toBe(true);
    expect(voidSaleSchema.safeParse({ reason: "other" }).success).toBe(false);
    expect(voidSaleSchema.safeParse({}).success).toBe(false);
    expect(voidSaleSchema.safeParse({ reason: "cashier_error", lines: [] }).success).toBe(false);
  });
});

describe("createApprovalSchema", () => {
  it("needs an email, a password and a known action", () => {
    expect(createApprovalSchema.safeParse({ email: " Maryam@AlNoor.bh ", password: "x", action: "sale:void" }).data?.email).toBe("maryam@alnoor.bh");
    // Checkout approvals (4d-1): discounts and price changes too; other permissions are not approvable.
    expect(createApprovalSchema.safeParse({ email: "maryam@alnoor.bh", password: "x", action: "sale:discount" }).success).toBe(true);
    expect(createApprovalSchema.safeParse({ email: "maryam@alnoor.bh", password: "x", action: "sale:price_override" }).success).toBe(true);
    expect(createApprovalSchema.safeParse({ email: "maryam@alnoor.bh", password: "x", action: "shift:manage" }).success).toBe(false);
    expect(createApprovalSchema.safeParse({ email: "maryam", password: "x", action: "sale:refund" }).success).toBe(false);
    expect(createApprovalSchema.safeParse({ email: "maryam@alnoor.bh", password: "", action: "sale:refund" }).success).toBe(false);
  });
});

describe("list queries", () => {
  it("accept the filters and refuse bad values", () => {
    expect(
      listSaleReturnsQuerySchema.safeParse({ kind: "void", saleId: LINE, refundMethod: "cash", reason: "defective", from: "2026-12-01", q: "R0001" }).success
    ).toBe(true);
    expect(listSaleReturnsQuerySchema.safeParse({ kind: "exchange" }).success).toBe(false);
    expect(listSaleReturnsQuerySchema.safeParse({ to: "09-12-2026" }).success).toBe(false);
    expect(listOrganizationSaleReturnsQuerySchema.safeParse({ storeId: "665f1c2e8a4b3c0012ab3400" }).success).toBe(true);
  });
});
