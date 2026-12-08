/**
 * Purpose: Checkout arithmetic (Phase 4c), pure functions with no database.
 *
 * All money is in integer minor units. The order follows the 4c contract:
 * 1. a line's gross = unitPrice × quantity, rounded half up (done by the caller);
 * 2. the line's own discount comes off;
 * 3. the cart discount is split across lines in proportion to what is left (largest remainder,
 *    so the shares add up exactly), then the loyalty points' value the same way;
 * 4. VAT per line on what is left, rounded half up: backed out when prices include tax, added on
 *    top otherwise; a multi-component rate (CGST + SGST) is split by component rate, the
 *    remainder on the last component;
 * 5. totals are sums of the lines; cash rounding touches only the part paid in cash.
 */

import Decimal from "decimal.js";

const D = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });

const roundHalfUp = (value: Decimal) => {
  const result = value.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber();
  return result === 0 ? 0 : result;
};

/**
 * Splits `amount` across `weights` in proportion, in whole minor units, so the shares add up to
 * `amount` exactly. Each share is the floor of its exact part; the units left over go to the
 * largest fractional parts (ties to the earlier line). Needs 0 ≤ amount ≤ sum(weights); no share
 * then exceeds its weight.
 */
export function splitProRata(amount: number, weights: number[]): number[] {
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  if (amount === 0 || total === 0) return weights.map(() => 0);
  if (amount > total) throw new Error("splitProRata: amount exceeds the weights.");
  const exact = weights.map((weight) => new D(amount).times(weight).dividedBy(total));
  const shares = exact.map((value) => value.floor().toNumber());
  let left = amount - shares.reduce((sum, share) => sum + share, 0);
  const order = exact
    .map((value, index) => ({ index, fraction: value.minus(value.floor()) }))
    .sort((a, b) => b.fraction.comparedTo(a.fraction) || a.index - b.index);
  for (const { index } of order) {
    if (left === 0) break;
    shares[index] += 1;
    left -= 1;
  }
  return shares;
}

export interface TaxComponentInput {
  name: string;
  rate: number;
}

export interface SaleTaxInput {
  id: string;
  name: string;
  /** Sum of the components. */
  rate: number;
  components: TaxComponentInput[];
}

export interface SaleLineMathInput {
  grossMinor: number;
  lineDiscountMinor: number;
  /** The rate to apply; null when the line carries no VAT (not standard-rated, or a plain receipt). */
  tax: SaleTaxInput | null;
}

export interface SaleLineMath {
  grossMinor: number;
  lineDiscountMinor: number;
  cartDiscountShareMinor: number;
  loyaltyShareMinor: number;
  taxableMinor: number;
  taxMinor: number;
  components: { name: string; rate: number; amountMinor: number }[];
  totalMinor: number;
}

export interface SaleBreakdownRow {
  name: string;
  rate: number;
  taxableMinor: number;
  amountMinor: number;
}

export interface SaleMath {
  lines: SaleLineMath[];
  subtotalMinor: number;
  lineDiscountsMinor: number;
  cartDiscountMinor: number;
  loyaltyValueMinor: number;
  taxableMinor: number;
  taxMinor: number;
  totalMinor: number;
  taxBreakdown: SaleBreakdownRow[];
}

/** VAT in an amount that already includes it: amount × r / (100 + r), rounded half up. */
export function taxIncluded(amountMinor: number, ratePercent: number): number {
  if (ratePercent <= 0 || amountMinor === 0) return 0;
  return roundHalfUp(new D(amountMinor).times(ratePercent).dividedBy(new D(100).plus(ratePercent)));
}

/** VAT on top of an amount: amount × r / 100, rounded half up. */
export function taxOnTop(amountMinor: number, ratePercent: number): number {
  if (ratePercent <= 0 || amountMinor === 0) return 0;
  return roundHalfUp(new D(amountMinor).times(ratePercent).dividedBy(100));
}

/** Splits a line's VAT by component rate; the last component takes the remainder. */
export function splitComponents(taxMinor: number, tax: SaleTaxInput) {
  let used = 0;
  return tax.components.map((component, index) => {
    const last = index === tax.components.length - 1;
    const amountMinor =
      last || tax.rate === 0 ? taxMinor - used : roundHalfUp(new D(taxMinor).times(component.rate).dividedBy(tax.rate));
    used += amountMinor;
    return { name: component.name, rate: component.rate, amountMinor };
  });
}

/**
 * Works out every line and the totals. The caller has already checked that each line discount is
 * at most its gross, and that the cart discount and the loyalty value fit what is left.
 */
export function computeSale(input: {
  lines: SaleLineMathInput[];
  cartDiscountMinor: number;
  loyaltyValueMinor: number;
  pricesIncludeTax: boolean;
}): SaleMath {
  const afterLine = input.lines.map((line) => line.grossMinor - line.lineDiscountMinor);
  const cartShares = splitProRata(input.cartDiscountMinor, afterLine);
  const afterCart = afterLine.map((amount, index) => amount - cartShares[index]);
  const loyaltyShares = splitProRata(input.loyaltyValueMinor, afterCart);

  const lines = input.lines.map((line, index): SaleLineMath => {
    const net = afterCart[index] - loyaltyShares[index];
    const rate = line.tax?.rate ?? 0;
    const taxMinor = line.tax ? (input.pricesIncludeTax ? taxIncluded(net, rate) : taxOnTop(net, rate)) : 0;
    return {
      grossMinor: line.grossMinor,
      lineDiscountMinor: line.lineDiscountMinor,
      cartDiscountShareMinor: cartShares[index],
      loyaltyShareMinor: loyaltyShares[index],
      taxableMinor: input.pricesIncludeTax ? net - taxMinor : net,
      taxMinor,
      components: line.tax ? splitComponents(taxMinor, line.tax) : [],
      totalMinor: input.pricesIncludeTax ? net : net + taxMinor,
    };
  });

  // Per rate; a multi-component rate (India) reports each component on its own row.
  const breakdown = new Map<string, SaleBreakdownRow>();
  lines.forEach((line, index) => {
    const tax = input.lines[index].tax;
    if (!tax) return;
    const rows =
      tax.components.length > 1
        ? line.components.map((c) => ({ name: c.name, rate: c.rate, amountMinor: c.amountMinor }))
        : [{ name: tax.name, rate: tax.rate, amountMinor: line.taxMinor }];
    for (const row of rows) {
      const key = `${row.name}\u0000${row.rate}`;
      const entry = breakdown.get(key) ?? { name: row.name, rate: row.rate, taxableMinor: 0, amountMinor: 0 };
      entry.taxableMinor += line.taxableMinor;
      entry.amountMinor += row.amountMinor;
      breakdown.set(key, entry);
    }
  });

  const sum = (pick: (line: SaleLineMath) => number) => lines.reduce((total, line) => total + pick(line), 0);
  const lineDiscountsMinor = sum((line) => line.lineDiscountMinor);
  return {
    lines,
    subtotalMinor: sum((line) => line.grossMinor),
    lineDiscountsMinor,
    cartDiscountMinor: input.cartDiscountMinor,
    loyaltyValueMinor: input.loyaltyValueMinor,
    taxableMinor: sum((line) => line.taxableMinor),
    taxMinor: sum((line) => line.taxMinor),
    totalMinor: sum((line) => line.totalMinor),
    taxBreakdown: [...breakdown.values()],
  };
}

/** Rounds a non-negative amount to the nearest multiple of `stepMinor`, halves up. */
export function roundToStep(amountMinor: number, stepMinor: number): number {
  if (stepMinor <= 1) return amountMinor;
  return Math.floor((2 * amountMinor + stepMinor) / (2 * stepMinor)) * stepMinor;
}

/**
 * Cash rounding: only the part of the total left for cash (total − the other payments) is rounded.
 * Returns the signed adjustment; 0 without cash, without a rounding step, or when nothing is left
 * for cash (the payment check then reports the mismatch).
 */
export function cashRoundingAdjustment(totalMinor: number, nonCashMinor: number, hasCash: boolean, stepMinor: number | null) {
  if (!hasCash || !stepMinor) return 0;
  const cashPart = totalMinor - nonCashMinor;
  if (cashPart <= 0) return 0;
  return roundToStep(cashPart, stepMinor) - cashPart;
}

/**
 * ZATCA Phase 1 (simplified invoice) QR payload: TLV records of seller name, VAT number, time
 * stamp, invoice total with VAT and VAT total, base64-encoded. Each value is at most 255 bytes.
 */
export function zatcaQrPayload(fields: { sellerName: string; vatNumber: string; timestamp: Date; total: string; vatTotal: string }) {
  const values = [
    fields.sellerName,
    fields.vatNumber,
    fields.timestamp.toISOString().replace(/\.\d{3}Z$/, "Z"),
    fields.total,
    fields.vatTotal,
  ];
  const parts = values.map((value, index) => {
    let bytes = Buffer.from(value, "utf8");
    if (bytes.length > 255) bytes = bytes.subarray(0, 255);
    return Buffer.concat([Buffer.from([index + 1, bytes.length]), bytes]);
  });
  return Buffer.concat(parts).toString("base64");
}
