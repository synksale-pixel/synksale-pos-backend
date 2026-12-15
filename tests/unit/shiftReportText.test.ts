/**
 * Purpose: The shift report's fixed text template: the contract's example, money and date
 * formatting, and the lines that are cut short or left out.
 */
import mongoose from "mongoose";
import { describe, expect, it } from "vitest";
import { dateText, moneyText, ReportFigures, shiftReportText } from "../../src/services/shiftReportText";

const id = () => new mongoose.Types.ObjectId();
const INR = { code: "INR", decimals: 2 };
const none = { cash: 0, card: 0, wallet: 0, bank_transfer: 0 };
const item = (name: string) => ({ variantId: id(), name, sku: null, quantityMilli: 0, reorderPoint: null });
const po = (number: string, daysLate: number) => ({ id: id(), number, vendor: { id: id(), name: "Sharma Traders" }, expectedDate: "2026-11-24", daysLate });

const report = (over: Partial<ReportFigures> = {}): ReportFigures => ({
  storeId: id(),
  storeName: "Bengaluru Central Store",
  shiftId: id(),
  registerId: id(),
  registerName: "Counter 2",
  cashierId: id(),
  cashierName: "Ravi",
  closedById: id(),
  closedByName: "Ravi",
  forceClosed: false,
  date: "2026-11-26",
  sequence: 2,
  openedAt: new Date("2026-11-26T08:30:00Z"),
  closedAt: new Date("2026-11-26T16:35:00Z"),
  timezone: "Asia/Kolkata",
  currency: INR,
  sales: {
    count: 112,
    totalMinor: 4825000,
    averageBillMinor: 43080,
    discountsMinor: 0,
    taxMinor: 0,
    byMethodMinor: { cash: 2140000, card: 1585000, wallet: 1100000, bank_transfer: 0 },
  },
  refunds: { count: 2, totalMinor: 118000, returns: { count: 2, totalMinor: 118000 }, voids: { count: 0, totalMinor: 0 }, byMethodMinor: none },
  netSalesMinor: 4707000,
  netByMethodMinor: none,
  cash: {
    openingMinor: 0,
    salesCashMinor: 0,
    refundsCashMinor: 0,
    payInsMinor: 0,
    payOutsMinor: 0,
    dropsMinor: 0,
    expectedMinor: 0,
    countedMinor: 0,
    varianceMinor: -35000,
    toleranceMinor: 0,
  },
  varianceStatus: "short",
  topItems: [{ variantId: id(), productId: id(), name: "India Gate Basmati 5kg", sku: null, quantityMilli: 31000, totalMinor: 1 }],
  comparison: { shiftId: id(), date: "2026-11-19", netSalesMinor: 1, changeMinor: 1, changePercent: 12 },
  storeAlerts: {
    outOfStock: { count: 3, items: [item("Classmate Notebook"), item("Surf Excel 1kg"), item("Amul Butter 500g")] },
    belowReorderPoint: { count: 0, items: [] },
    latePurchaseOrders: { count: 1, items: [po("PO-0042", 2)] },
  },
  ...over,
});

describe("shiftReportText", () => {
  it("writes the contract's example", () => {
    expect(shiftReportText(report())).toEqual({
      title: "SynkSale · Bengaluru Central Store · Thu 26 Nov",
      shift: [
        "Shift 2 closed by Ravi · 2:00 PM – 10:05 PM",
        "Sales ₹48,250 from 112 bills, up 12% on last Thursday's shift.",
        "Cash ₹21,400 · Card ₹15,850 · UPI ₹11,000.",
        "Cash counted ₹350 short of expected.",
        "2 refunds, ₹1,180.",
        "Top seller: India Gate Basmati 5kg (31 sold).",
      ],
      store: ["3 items ran out: Classmate Notebook, Surf Excel 1kg, Amul Butter 500g.", "PO-0042 from Sharma Traders is 2 days late."],
    });
  });

  it("cuts long lists and dates a close after midnight", () => {
    const text = shiftReportText(
      report({
        closedAt: new Date("2026-11-26T20:35:00Z"),
        comparison: { shiftId: id(), date: "2026-11-19", netSalesMinor: 1, changeMinor: 0, changePercent: 0 },
        storeAlerts: {
          outOfStock: { count: 0, items: [] },
          belowReorderPoint: { count: 12, items: ["A", "B", "C", "D"].map(item) },
          latePurchaseOrders: { count: 5, items: [po("PO-1", 9), po("PO-2", 3), po("PO-3", 1), po("PO-4", 1), po("PO-5", 1)] },
        },
      })
    );
    expect(text.shift[0]).toBe("Shift 2 closed by Ravi · 2:00 PM – Fri 27 Nov 2:05 AM");
    expect(text.shift[1]).toBe("Sales ₹48,250 from 112 bills, level with last Thursday's shift.");
    expect(text.store).toEqual([
      "12 items are low: A, B, C and 9 more.",
      "PO-1 from Sharma Traders is 9 days late.",
      "PO-2 from Sharma Traders is 3 days late.",
      "PO-3 from Sharma Traders is 1 day late.",
      "2 more purchase orders are late.",
    ]);
  });

  it("formats money and dates", () => {
    expect(moneyText(10240050, INR)).toBe("₹1,02,400.50");
    expect(moneyText(-35000, INR)).toBe("-₹350");
    expect(moneyText(1234250, { code: "BHD", decimals: 3 })).toBe("BHD 1,234.250");
    expect(dateText("2026-09-01")).toBe("Tue 1 Sep");
  });
});
