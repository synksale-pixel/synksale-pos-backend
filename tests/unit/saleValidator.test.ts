/**
 * Purpose: Phase 4c sale validators (contract).
 */

import { describe, expect, it } from "vitest";
import {
  createSaleSchema,
  listOrganizationSalesQuerySchema,
  listSalesQuerySchema,
  SALE_MAX_LINES,
  salePaymentSchema,
} from "../../src/validators/sale.validator";

const SHIFT = "665f1c2e8a4b3c0012ab4500";
const VARIANT = "665f1c2e8a4b3c0012ab2100";
const line = { variantId: VARIANT, quantity: 2, unitPrice: "1.250" };
const cash = { method: "cash", amount: "2.500" };
const sale = (extra: Record<string, unknown> = {}) => ({ shiftId: SHIFT, lines: [line], payments: [cash], ...extra });
const ok = (body: unknown) => createSaleSchema.safeParse(body).success;

describe("createSaleSchema", () => {
  it("accepts a minimal walk-in cash sale", () => {
    expect(ok(sale())).toBe(true);
  });

  it("accepts a full sale: customer, discounts, override, points, split tender, soldAt, notes", () => {
    expect(
      ok(
        sale({
          registerId: "665f1c2e8a4b3c0012ab4200",
          customerId: "665f1c2e8a4b3c0012ab4300",
          lines: [line, { variantId: VARIANT, quantity: 0.25, unitPrice: "4.000", priceOverride: true, discount: "0.100", note: "Ripe" }],
          discount: "0.500",
          loyalty: { redeemPoints: 100 },
          payments: [
            { method: "card", amount: "2.000", reference: "AUTH 1" },
            { method: "cash", amount: "0.900", tendered: "1.000" },
          ],
          soldAt: "2026-12-07T10:30:00.000Z",
          notes: "Gift wrap",
        })
      )
    ).toBe(true);
    expect(ok(sale({ customerId: null }))).toBe(true);
  });

  it("needs shiftId, at least one line and one payment, and refuses unknown fields", () => {
    expect(ok({ lines: [line], payments: [cash] })).toBe(false);
    expect(ok(sale({ lines: [] }))).toBe(false);
    expect(ok(sale({ payments: [] }))).toBe(false);
    expect(ok(sale({ total: "2.500" }))).toBe(false);
    expect(ok(sale({ invoiceType: "full" }))).toBe(false);
    expect(ok(sale({ lines: [{ ...line, taxAmount: "0.1" }] }))).toBe(false);
  });

  it("caps the number of lines", () => {
    expect(ok(sale({ lines: Array.from({ length: SALE_MAX_LINES }, () => line) }))).toBe(true);
    expect(ok(sale({ lines: Array.from({ length: SALE_MAX_LINES + 1 }, () => line) }))).toBe(false);
  });

  it("refuses zero or negative quantities and money sent as numbers", () => {
    expect(ok(sale({ lines: [{ ...line, quantity: 0 }] }))).toBe(false);
    expect(ok(sale({ lines: [{ ...line, quantity: -1 }] }))).toBe(false);
    expect(ok(sale({ lines: [{ ...line, unitPrice: 1.25 }] }))).toBe(false);
    expect(ok(sale({ discount: "-1" }))).toBe(false);
  });

  it("takes points as a whole number of at least 1", () => {
    expect(ok(sale({ loyalty: { redeemPoints: 0 } }))).toBe(false);
    expect(ok(sale({ loyalty: { redeemPoints: 1.5 } }))).toBe(false);
    expect(ok(sale({ loyalty: { redeemPoints: 10, earn: 5 } }))).toBe(false);
  });

  it("allows cash only once", () => {
    expect(ok(sale({ payments: [cash, cash] }))).toBe(false);
    expect(ok(sale({ payments: [{ method: "card", amount: "1" }, { method: "card", amount: "1.5" }] }))).toBe(true);
  });

  it("refuses a soldAt that is not an ISO date-time", () => {
    expect(ok(sale({ soldAt: "7 Dec 2026" }))).toBe(false);
  });
});

describe("salePaymentSchema", () => {
  const pay = (body: Record<string, unknown>) => salePaymentSchema.safeParse(body).success;

  it("needs a known method and an amount above zero", () => {
    expect(pay({ method: "upi", amount: "1" })).toBe(false);
    expect(pay({ method: "card", amount: "0" })).toBe(false);
    expect(pay({ method: "wallet", amount: "1", reference: "UPI 123" })).toBe(true);
  });

  it("keeps tendered for cash, at least the amount, and no reference on cash", () => {
    expect(pay({ method: "cash", amount: "2", tendered: "5" })).toBe(true);
    expect(pay({ method: "cash", amount: "2", tendered: "1" })).toBe(false);
    expect(pay({ method: "card", amount: "2", tendered: "5" })).toBe(false);
    expect(pay({ method: "cash", amount: "2", reference: "x" })).toBe(false);
  });
});

describe("list queries", () => {
  it("accepts the filters and validates ids, dates and enums", () => {
    expect(listSalesQuerySchema.safeParse({ invoiceType: "full", variantId: VARIANT, from: "2026-12-01", paymentMethod: "card" }).success).toBe(true);
    expect(listSalesQuerySchema.safeParse({ invoiceType: "tax" }).success).toBe(false);
    expect(listSalesQuerySchema.safeParse({ from: "01-12-2026" }).success).toBe(false);
    expect(listSalesQuerySchema.safeParse({ shiftId: "abc" }).success).toBe(false);
    expect(listOrganizationSalesQuerySchema.safeParse({ storeId: "665f1c2e8a4b3c0012ab3400" }).success).toBe(true);
  });
});
