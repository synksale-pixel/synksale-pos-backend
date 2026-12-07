/**
 * Purpose: Unit tests for the loyalty rules, carried over from the frontend's loyalty.test.js
 * (Loyalty API Handoff, section 06), plus expiry fixed at earn time.
 */

import { describe, expect, it } from "vitest";
import {
  computeBalance,
  expiryFor,
  LedgerRow,
  LoyaltySettings,
  maxRedeemablePoints,
  pointsEarned,
  pointsValueMinor,
} from "../../src/services/loyaltyRules";

// INR-like: 2 decimals. 1 point per 100.00, a point worth 0.10.
const settings: LoyaltySettings = {
  enabled: true,
  earnPoints: 1,
  earnPerMinor: 10_000,
  pointValueMinor: 10,
  minRedeemPoints: 100,
  maxRedeemPercent: 50,
  expiryMonths: 12,
};
const money = (major: number) => Math.round(major * 100);
const d = (iso: string) => new Date(iso);
const row = (points: number, at: string, expiryMonths = 0): LedgerRow => ({
  points,
  at: d(at),
  expiresAt: points > 0 ? expiryFor(d(at), expiryMonths) : null,
});

describe("earning", () => {
  it("earns on the amount paid, rounded down, and nothing when the programme is off", () => {
    expect(pointsEarned(money(1900), settings)).toBe(19);
    expect(pointsEarned(money(99), settings)).toBe(0);
    expect(pointsEarned(money(1900), { ...settings, enabled: false })).toBe(0);
  });
});

describe("using points", () => {
  it("values points and caps them per bill", () => {
    expect(pointsValueMinor(1000, settings)).toBe(money(100));
    expect(maxRedeemablePoints(1200, money(2000), settings)).toBe(1200);
    expect(maxRedeemablePoints(5000, money(200), settings)).toBe(1000);
    expect(maxRedeemablePoints(99, money(2000), settings)).toBe(0);
    expect(maxRedeemablePoints(1200, money(2000), { ...settings, enabled: false })).toBe(0);
    expect(maxRedeemablePoints(-20, money(2000), { ...settings, minRedeemPoints: 0 })).toBe(0);
  });
});

describe("balance", () => {
  it("expires unused points oldest first", () => {
    const rows = [row(300, "2025-01-10T00:00:00Z", 12), row(200, "2025-06-10T00:00:00Z", 12), row(-100, "2025-08-10T00:00:00Z")];
    expect(computeBalance(rows, d("2026-02-01T00:00:00Z"))).toMatchObject({ balance: 200, expired: 200 });
    const never = rows.map((r) => ({ ...r, expiresAt: null }));
    expect(computeBalance(never, d("2026-02-01T00:00:00Z"))).toMatchObject({ balance: 400, expired: 0 });
  });

  it("keeps a negative balance and pays it off from new points", () => {
    const rows = [row(20, "2026-01-01T00:00:00Z"), row(-20, "2026-01-02T00:00:00Z"), row(-20, "2026-01-03T00:00:00Z")];
    expect(computeBalance(rows, d("2026-01-04T00:00:00Z")).balance).toBe(-20);
    rows.push(row(50, "2026-01-05T00:00:00Z"));
    expect(computeBalance(rows, d("2026-01-06T00:00:00Z")).balance).toBe(30);
  });

  it("runs the handoff's worked example to 709", () => {
    const rows = [
      row(1200, "2026-01-01T00:00:00Z"), // opening points
      row(-1000, "2026-02-01T10:00:00Z"), // redeem on a 2,000 bill
      row(19, "2026-02-01T10:00:01Z"), // earn on 1,900 paid
      row(-10, "2026-02-05T00:00:00Z"), // return half: reverse earn round(19 × 0.5)
      row(500, "2026-02-05T00:00:01Z"), // restore redeem 1,000 × 0.5
    ];
    expect(computeBalance(rows, d("2026-02-06T00:00:00Z")).balance).toBe(709);
  });

  it("reports points expiring within 30 days with the earliest date", () => {
    const rows = [row(100, "2025-01-20T00:00:00Z", 12), row(50, "2025-02-10T00:00:00Z", 12), row(70, "2025-06-01T00:00:00Z", 12)];
    expect(computeBalance(rows, d("2026-01-15T00:00:00Z"))).toEqual({
      balance: 220,
      expiringSoon: { points: 150, at: d("2026-01-20T00:00:00Z") },
      expired: 0,
    });
  });

  it("keeps each lot's own expiry, whatever the setting is later", () => {
    // Earned under a 1-month rule, then under 24 months: each keeps the date it was given.
    const rows = [row(100, "2026-01-01T00:00:00Z", 1), row(100, "2026-01-15T00:00:00Z", 24)];
    expect(computeBalance(rows, d("2026-03-01T00:00:00Z"))).toMatchObject({ balance: 100, expired: 100 });
  });

  it("is 0 with no rows", () => {
    expect(computeBalance([], new Date())).toEqual({ balance: 0, expiringSoon: null, expired: 0 });
  });
});
