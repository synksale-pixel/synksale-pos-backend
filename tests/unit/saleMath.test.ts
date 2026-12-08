/**
 * Purpose: Phase 4c checkout arithmetic: pro-rata splits (largest remainder), VAT backed out or
 * added on top per line, component split, the per-rate breakdown, cash rounding and the ZATCA
 * Phase 1 QR payload.
 */

import { describe, expect, it } from "vitest";
import {
  cashRoundingAdjustment,
  computeSale,
  roundToStep,
  splitComponents,
  splitProRata,
  taxIncluded,
  taxOnTop,
  zatcaQrPayload,
} from "../../src/services/saleMath";

const VAT10 = { id: "v10", name: "VAT 10%", rate: 10, components: [{ name: "VAT", rate: 10 }] };
const GST18 = {
  id: "g18",
  name: "GST 18%",
  rate: 18,
  components: [
    { name: "CGST", rate: 9 },
    { name: "SGST", rate: 9 },
  ],
};

describe("splitProRata", () => {
  it("adds up exactly, the leftover going to the largest fractions, ties to the earlier line", () => {
    expect(splitProRata(100, [300, 300, 300])).toEqual([34, 33, 33]);
    expect(splitProRata(200, [2250, 3000])).toEqual([86, 114]);
    expect(splitProRata(7, [0, 5, 5])).toEqual([0, 4, 3]);
  });

  it("gives nothing for nothing, and never more than a weight", () => {
    expect(splitProRata(0, [10, 20])).toEqual([0, 0]);
    expect(splitProRata(30, [10, 20])).toEqual([10, 20]);
    expect(() => splitProRata(31, [10, 20])).toThrow();
  });
});

describe("VAT per line", () => {
  it("backs VAT out of an inclusive price, or adds it on top, rounding half up", () => {
    expect(taxIncluded(1100, 10)).toBe(100);
    expect(taxIncluded(2121, 10)).toBe(193); // 192.818…
    expect(taxOnTop(1000, 5)).toBe(50);
    expect(taxOnTop(1010, 5)).toBe(51); // 50.5
    expect(taxIncluded(1000, 0)).toBe(0);
  });

  it("splits a component rate by rate, the remainder on the last component", () => {
    expect(splitComponents(181, GST18).map((c) => c.amountMinor)).toEqual([91, 90]);
    expect(splitComponents(180, GST18).map((c) => c.amountMinor)).toEqual([90, 90]);
  });
});

describe("computeSale", () => {
  it("applies line discounts, then the cart discount and the points pro rata, then VAT (inclusive)", () => {
    const math = computeSale({
      lines: [
        { grossMinor: 2500, lineDiscountMinor: 250, tax: VAT10 },
        { grossMinor: 3500, lineDiscountMinor: 500, tax: VAT10 },
      ],
      cartDiscountMinor: 200,
      loyaltyValueMinor: 100,
      pricesIncludeTax: true,
    });
    expect(math.lines.map((l) => l.cartDiscountShareMinor)).toEqual([86, 114]);
    expect(math.lines.map((l) => l.loyaltyShareMinor)).toEqual([43, 57]);
    expect(math.lines.map((l) => l.taxMinor)).toEqual([193, 257]);
    expect(math.lines.map((l) => l.taxableMinor)).toEqual([1928, 2572]);
    expect(math.lines.map((l) => l.totalMinor)).toEqual([2121, 2829]);
    expect(math).toMatchObject({
      subtotalMinor: 6000,
      lineDiscountsMinor: 750,
      cartDiscountMinor: 200,
      loyaltyValueMinor: 100,
      taxableMinor: 4500,
      taxMinor: 450,
      totalMinor: 4950,
      taxBreakdown: [{ name: "VAT 10%", rate: 10, taxableMinor: 4500, amountMinor: 450 }],
    });
  });

  it("adds VAT on top when prices exclude it, and leaves untaxed lines out of the breakdown", () => {
    const math = computeSale({
      lines: [
        { grossMinor: 1000, lineDiscountMinor: 0, tax: VAT10 },
        { grossMinor: 500, lineDiscountMinor: 0, tax: null },
      ],
      cartDiscountMinor: 0,
      loyaltyValueMinor: 0,
      pricesIncludeTax: false,
    });
    expect(math.lines.map((l) => l.totalMinor)).toEqual([1100, 500]);
    expect(math.totalMinor).toBe(1600);
    expect(math.taxableMinor).toBe(1500);
    expect(math.taxBreakdown).toEqual([{ name: "VAT 10%", rate: 10, taxableMinor: 1000, amountMinor: 100 }]);
  });

  it("reports a component rate per component (India)", () => {
    const math = computeSale({
      lines: [{ grossMinor: 11800, lineDiscountMinor: 0, tax: GST18 }],
      cartDiscountMinor: 0,
      loyaltyValueMinor: 0,
      pricesIncludeTax: true,
    });
    expect(math.lines[0].taxMinor).toBe(1800);
    expect(math.lines[0].components).toEqual([
      { name: "CGST", rate: 9, amountMinor: 900 },
      { name: "SGST", rate: 9, amountMinor: 900 },
    ]);
    expect(math.taxBreakdown).toEqual([
      { name: "CGST", rate: 9, taxableMinor: 10000, amountMinor: 900 },
      { name: "SGST", rate: 9, taxableMinor: 10000, amountMinor: 900 },
    ]);
  });
});

describe("cash rounding", () => {
  it("rounds to the nearest step, halves up", () => {
    expect(roundToStep(2290, 50)).toBe(2300);
    expect(roundToStep(2275, 50)).toBe(2300);
    expect(roundToStep(2270, 50)).toBe(2250);
    expect(roundToStep(2270, 1)).toBe(2270);
  });

  it("rounds only the part left for cash", () => {
    expect(cashRoundingAdjustment(5290, 3000, true, 50)).toBe(10);
    expect(cashRoundingAdjustment(5290, 0, true, 50)).toBe(10);
    expect(cashRoundingAdjustment(5270, 0, true, 50)).toBe(-20);
    expect(cashRoundingAdjustment(5290, 5290, false, 50)).toBe(0);
    expect(cashRoundingAdjustment(5290, 0, true, null)).toBe(0);
    expect(cashRoundingAdjustment(5290, 6000, true, 50)).toBe(0);
  });
});

describe("zatcaQrPayload", () => {
  it("encodes the five TLV fields as base64", () => {
    const payload = zatcaQrPayload({
      sellerName: "شركة",
      vatNumber: "310122393500003",
      timestamp: new Date("2026-12-07T10:30:01.123Z"),
      total: "115.00",
      vatTotal: "15.00",
    });
    const bytes = Buffer.from(payload, "base64");
    const fields: string[] = [];
    for (let i = 0; i < bytes.length; ) {
      const tag = bytes[i];
      const length = bytes[i + 1];
      expect(tag).toBe(fields.length + 1);
      fields.push(bytes.subarray(i + 2, i + 2 + length).toString("utf8"));
      i += 2 + length;
    }
    expect(fields).toEqual(["شركة", "310122393500003", "2026-12-07T10:30:01Z", "115.00", "15.00"]);
  });
});
