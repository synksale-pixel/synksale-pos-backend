/**
 * Purpose: Phase 4d return arithmetic: shares on the running quantity add up exactly, components
 * keep their sum, the tax breakdown, the server's tender split (non-cash first, rounding on the
 * cash part, the last return settling exactly), the expected total of sent refunds, the
 * original-tender rule and the loyalty proportions.
 */

import { describe, expect, it } from "vitest";
import {
  autoRefunds,
  expectedRefund,
  loyaltyReturn,
  returnLineCost,
  returnLineFigures,
  returnTaxBreakdown,
  shareOf,
  tenderOverride,
} from "../../src/services/saleReturnMath";

describe("shareOf", () => {
  it("rounds half up and gives the whole amount for the whole", () => {
    expect(shareOf(8240, 1000, 3000)).toBe(2747);
    expect(shareOf(8240, 2000, 3000)).toBe(5493);
    expect(shareOf(8240, 3000, 3000)).toBe(8240);
    expect(shareOf(5, 1, 2)).toBe(3);
    expect(shareOf(100, 0, 3)).toBe(0);
    expect(shareOf(100, 1, 0)).toBe(0);
  });
});

describe("returnLineFigures", () => {
  const line = {
    quantityMilli: 3000,
    totalMinor: 8240,
    taxMinor: 749,
    taxComponents: [
      { name: "CGST", rate: 9, amountMinor: 375 },
      { name: "SGST", rate: 9, amountMinor: 374 },
    ],
    taxRate: { name: "GST 18%", rate: 18 },
  };

  it("adds up to exactly the line over returns in parts, component by component", () => {
    const parts = [0, 1000, 2000].map((before) => returnLineFigures(line, before, 1000));
    expect(parts.map((p) => p.totalMinor)).toEqual([2747, 2746, 2747]);
    expect(parts.reduce((s, p) => s + p.totalMinor, 0)).toBe(8240);
    expect(parts.reduce((s, p) => s + p.taxMinor, 0)).toBe(749);
    for (const p of parts) {
      expect(p.taxableMinor).toBe(p.totalMinor - p.taxMinor);
      expect(p.taxComponents.reduce((s, c) => s + c.amountMinor, 0)).toBe(p.taxMinor);
    }
    expect(parts.reduce((s, p) => s + p.taxComponents[0].amountMinor, 0)).toBe(375);
    expect(parts.reduce((s, p) => s + p.taxComponents[1].amountMinor, 0)).toBe(374);
  });

  it("returns the whole line at once exactly", () => {
    expect(returnLineFigures(line, 0, 3000)).toMatchObject({ totalMinor: 8240, taxMinor: 749, taxableMinor: 7491 });
  });

  it("breaks VAT down per component for a multi-component rate, per rate otherwise", () => {
    const figures = returnLineFigures(line, 0, 3000);
    expect(returnTaxBreakdown([{ taxRate: line.taxRate, figures }])).toEqual([
      { name: "CGST", rate: 9, taxableMinor: 7491, amountMinor: 375 },
      { name: "SGST", rate: 9, taxableMinor: 7491, amountMinor: 374 },
    ]);
    const vat = { taxableMinor: 2500, taxMinor: 250, totalMinor: 2750, taxComponents: [{ name: "VAT", rate: 10, amountMinor: 250 }] };
    expect(
      returnTaxBreakdown([
        { taxRate: { name: "VAT 10%", rate: 10 }, figures: vat },
        { taxRate: { name: "VAT 10%", rate: 10 }, figures: vat },
        { taxRate: null, figures: { ...vat, taxMinor: 0, taxableMinor: 2750, taxComponents: [] } },
      ])
    ).toEqual([{ name: "VAT 10%", rate: 10, taxableMinor: 5000, amountMinor: 500 }]);
  });
});

describe("autoRefunds", () => {
  const tenders = [
    { method: "cash" as const, leftMinor: 2500 },
    { method: "card" as const, leftMinor: 3000 },
  ];

  it("refunds non-cash first, then cash with rounding on the cash part", () => {
    expect(autoRefunds(2750, null, tenders, 50)).toEqual({
      refunds: [{ method: "card", amountMinor: 2750 }],
      roundingAdjustmentMinor: 0,
      amountRefundedMinor: 2750,
    });
    expect(autoRefunds(5480, null, tenders, 50)).toEqual({
      refunds: [
        { method: "card", amountMinor: 3000 },
        { method: "cash", amountMinor: 2500 },
      ],
      roundingAdjustmentMinor: 20,
      amountRefundedMinor: 5500,
    });
  });

  it("refunds exactly the final amount on the last return", () => {
    expect(autoRefunds(5480, 5470, tenders, 50)).toEqual({
      refunds: [
        { method: "card", amountMinor: 3000 },
        { method: "cash", amountMinor: 2470 },
      ],
      roundingAdjustmentMinor: -10,
      amountRefundedMinor: 5470,
    });
  });

  it("refunds nothing for a zero total", () => {
    expect(autoRefunds(0, null, tenders, 50)).toEqual({ refunds: [], roundingAdjustmentMinor: 0, amountRefundedMinor: 0 });
  });
});

describe("expectedRefund and tenderOverride", () => {
  it("rounds only when cash is sent, and is exact on the last return", () => {
    expect(expectedRefund(2747, null, [{ method: "cash", amountMinor: 2750 }], 50)).toEqual({ roundingAdjustmentMinor: 3, amountRefundedMinor: 2750 });
    expect(expectedRefund(2747, null, [{ method: "card", amountMinor: 2747 }], 50)).toEqual({ roundingAdjustmentMinor: 0, amountRefundedMinor: 2747 });
    expect(expectedRefund(2747, 2750, [{ method: "card", amountMinor: 2750 }], 50)).toEqual({ roundingAdjustmentMinor: 3, amountRefundedMinor: 2750 });
  });

  it("flags another tender and more than is left on a method", () => {
    const tenders = [{ method: "card" as const, leftMinor: 1000 }];
    expect(tenderOverride([{ method: "card", amountMinor: 1000 }], tenders)).toBeNull();
    expect(tenderOverride([{ method: "card", amountMinor: 1001 }], tenders)).toBe("over_tender");
    expect(tenderOverride([{ method: "cash", amountMinor: 1 }], tenders)).toBe("other_tender");
  });
});

describe("loyaltyReturn", () => {
  const base = { earned: 19, redeemed: 1000, reversedBefore: 0, restoredBefore: 0, saleTotalMinor: 3000, soldMilli: 3000, returnedMilli: 1000, final: false };

  it("follows the running returned total and settles exactly at the end", () => {
    const first = loyaltyReturn({ ...base, returnedTotalMinor: 1000 });
    expect(first).toEqual({ reverse: 6, restore: 333 });
    const second = loyaltyReturn({ ...base, reversedBefore: 6, restoredBefore: 333, returnedTotalMinor: 2000, returnedMilli: 2000 });
    expect(second).toEqual({ reverse: 7, restore: 334 });
    const last = loyaltyReturn({ ...base, reversedBefore: 13, restoredBefore: 667, returnedTotalMinor: 3000, returnedMilli: 3000, final: true });
    expect(last).toEqual({ reverse: 6, restore: 333 });
  });

  it("uses quantities for a sale fully paid by points", () => {
    expect(loyaltyReturn({ ...base, saleTotalMinor: 0, returnedTotalMinor: 0, returnedMilli: 1500 })).toEqual({ reverse: 10, restore: 500 });
  });
});

describe("returnLineCost", () => {
  const line = { quantityMilli: 3000, costMinor: 1000 };

  it("adds up to the whole cost when a line comes back in parts", () => {
    const parts = [0, 1000, 2000].map((before) => returnLineCost(line, before, 1000, true));
    expect(parts).toEqual([333, 334, 333]);
  });

  it("keeps the cost when the goods were not kept, and stays unknown when it is", () => {
    expect(returnLineCost(line, 0, 1000, false)).toBe(0);
    expect(returnLineCost({ quantityMilli: 3000, costMinor: null }, 0, 1000, true)).toBeNull();
    expect(returnLineCost({ quantityMilli: 3000 }, 0, 1000, false)).toBeNull();
  });
});
