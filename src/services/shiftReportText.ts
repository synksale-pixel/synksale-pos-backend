/**
 * Purpose: The shift close report as text: a fixed English template filled from the report's
 * figures (no AI model), for sharing now and email or WhatsApp later. A line is left out when
 * there is nothing to say. Pure: no database access.
 */

import type { IReportStockItem, IShiftReport, MethodAmounts } from "../models/shiftReport.model";
import { SALE_PAYMENT_METHODS } from "../config/currencies.config";
import { fromMilli } from "../utils/quantity";

const BRAND = "SynkSale";
/** Names (or purchase orders) a store line spells out before "and N more". */
const NAMES_SHOWN = 3;

export type ReportFigures = Omit<IShiftReport, "organizationId" | "text" | "readBy" | "createdAt">;

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** "₹48,250", "₹1,02,400.50", "BHD 48.250": whole amounts drop their zero decimals. */
export function moneyText(minor: number, currency: { code: string; decimals: number }): string {
  const scale = 10 ** currency.decimals;
  const fractionDigits = minor % scale === 0 ? 0 : currency.decimals;
  const india = currency.code === "INR";
  const amount = new Intl.NumberFormat(india ? "en-IN" : "en-US", {
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  }).format(Math.abs(minor) / scale);
  return `${minor < 0 ? "-" : ""}${india ? "₹" : `${currency.code} `}${amount}`;
}

/** "Thu 26 Nov" for a calendar date (YYYY-MM-DD). */
export function dateText(date: string): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" }).formatToParts(
    new Date(`${date}T00:00:00Z`)
  );
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("weekday")} ${part("day")} ${part("month")}`;
}

const weekdayText = (date: string) =>
  new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "long" }).format(new Date(`${date}T00:00:00Z`));

/** "2:00 PM" in the store's timezone. */
function timeText(at: Date, timeZone: string): string {
  // Newer ICU data puts a narrow no-break space before AM/PM.
  return new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit", hour12: true })
    .format(at)
    .replace(/\s/g, " ");
}

const localDay = (at: Date, timeZone: string) =>
  new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);

function methodsText(amounts: MethodAmounts, currency: { code: string; decimals: number }): string {
  const labels = { cash: "Cash", card: "Card", wallet: currency.code === "INR" ? "UPI" : "Wallet", bank_transfer: "Bank transfer" };
  return SALE_PAYMENT_METHODS.filter((method) => amounts[method] !== 0)
    .map((method) => `${labels[method]} ${moneyText(amounts[method], currency)}`)
    .join(" · ");
}

function comparisonText({ comparison }: ReportFigures): string {
  if (!comparison || comparison.changePercent === null) return "";
  const then = `last ${weekdayText(comparison.date)}'s shift`;
  if (comparison.changePercent === 0) return `, level with ${then}`;
  return `, ${comparison.changePercent > 0 ? "up" : "down"} ${Math.abs(comparison.changePercent)}% on ${then}`;
}

function shiftLines(report: ReportFigures): string[] {
  const { currency, sales, refunds, cash, timezone } = report;
  const money = (minor: number) => moneyText(minor, currency);

  const closedDay = localDay(report.closedAt, timezone);
  const until = `${closedDay === report.date ? "" : `${dateText(closedDay)} `}${timeText(report.closedAt, timezone)}`;
  const who = report.forceClosed
    ? `Shift ${report.sequence} (${report.cashierName}) closed by ${report.closedByName}`
    : `Shift ${report.sequence} closed by ${report.closedByName}`;
  const lines = [`${who} · ${timeText(report.openedAt, timezone)} – ${until}`];

  lines.push(
    sales.count === 0
      ? "No sales."
      : `Sales ${money(sales.totalMinor)} from ${plural(sales.count, "bill")}${comparisonText(report)}.`
  );
  const methods = methodsText(sales.byMethodMinor, currency);
  if (methods) lines.push(`${methods}.`);
  if (report.varianceStatus !== "balanced") {
    lines.push(`Cash counted ${money(Math.abs(cash.varianceMinor))} ${cash.varianceMinor < 0 ? "short of" : "over"} expected.`);
  }
  if (refunds.returns.count > 0) lines.push(`${plural(refunds.returns.count, "refund")}, ${money(refunds.returns.totalMinor)}.`);
  if (refunds.voids.count > 0) lines.push(`${plural(refunds.voids.count, "voided sale")}, ${money(refunds.voids.totalMinor)}.`);
  const [top] = report.topItems;
  if (top) lines.push(`Top seller: ${top.name} (${fromMilli(top.quantityMilli)} sold).`);
  return lines;
}

function namesText(count: number, items: IReportStockItem[]): string {
  const names = items.slice(0, NAMES_SHOWN).map((item) => item.name);
  const more = count - names.length;
  return `${names.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

function storeLines({ storeAlerts }: ReportFigures): string[] {
  const { outOfStock, belowReorderPoint, latePurchaseOrders } = storeAlerts;
  const lines: string[] = [];
  if (outOfStock.count > 0) {
    lines.push(`${plural(outOfStock.count, "item")} ran out: ${namesText(outOfStock.count, outOfStock.items)}.`);
  }
  if (belowReorderPoint.count > 0) {
    lines.push(
      `${plural(belowReorderPoint.count, "item is", "items are")} low: ${namesText(belowReorderPoint.count, belowReorderPoint.items)}.`
    );
  }
  const shown = latePurchaseOrders.items.slice(0, NAMES_SHOWN);
  for (const po of shown) {
    const from = po.vendor.name ? ` from ${po.vendor.name}` : "";
    lines.push(`${po.number}${from} is ${plural(po.daysLate, "day")} late.`);
  }
  const more = latePurchaseOrders.count - shown.length;
  if (more > 0) lines.push(`${plural(more, "more purchase order is", "more purchase orders are")} late.`);
  return lines;
}

export function shiftReportText(report: ReportFigures): IShiftReport["text"] {
  return {
    title: `${BRAND} · ${report.storeName} · ${dateText(report.date)}`,
    shift: shiftLines(report),
    store: storeLines(report),
  };
}
