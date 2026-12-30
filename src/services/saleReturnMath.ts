/**
 * Purpose: Return arithmetic (Phase 4d), pure functions with no database.
 *
 * All money in integer minor units, quantities in milli units. The rules (4d contract):
 * 1. A line refunds its share of the sale line's figures (total, VAT, each VAT component) for the
 *    quantity returned, worked out on the RUNNING quantity: share(after) − share(before), where
 *    share(x) = round(amount × x / quantity) and share(quantity) = amount. Returning a line in parts
 *    therefore always adds up to exactly the line. The taxable amount is total − VAT.
 * 2. The credit note's total is the sum of its lines. The return that gives back the last of the
 *    sale refunds exactly what is left of the sale's amountDue (cash rounding included).
 * 3. Otherwise cash rounding applies to the cash part, as at checkout.
 * 4. Loyalty: earned points taken back and used points given back in proportion to the running
 *    returned total over the sale total; the last return settles exactly.
 */

import Decimal from "decimal.js";
import { cashRoundingAdjustment } from "./saleMath";
import type { SalePaymentMethod } from "../config/currencies.config";

const D = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });

const roundHalfUp = (value: Decimal) => {
  const result = value.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber();
  return result === 0 ? 0 : result;
};

/** round(amount × part / whole), with share(whole) = amount exactly. */
export function shareOf(amount: number, part: number, whole: number): number {
  if (whole <= 0 || part <= 0) return 0;
  if (part >= whole) return amount;
  return roundHalfUp(new D(amount).times(part).dividedBy(whole));
}

export interface SaleLineFigures {
  quantityMilli: number;
  totalMinor: number;
  taxMinor: number;
  taxComponents: { name: string; rate: number; amountMinor: number }[];
  taxRate: { name: string; rate: number } | null;
}

export interface ReturnLineFigures {
  taxableMinor: number;
  taxMinor: number;
  totalMinor: number;
  taxComponents: { name: string; rate: number; amountMinor: number }[];
}

/** The refund for `quantityMilli` more of a line of which `returnedBeforeMilli` is already back. */
export function returnLineFigures(line: SaleLineFigures, returnedBeforeMilli: number, quantityMilli: number): ReturnLineFigures {
  const before = returnedBeforeMilli;
  const after = returnedBeforeMilli + quantityMilli;
  const part = (amount: number) => shareOf(amount, after, line.quantityMilli) - shareOf(amount, before, line.quantityMilli);
  const totalMinor = part(line.totalMinor);
  const taxMinor = part(line.taxMinor);
  let used = 0;
  const taxComponents = line.taxComponents.map((component, index) => {
    const last = index === line.taxComponents.length - 1;
    const amountMinor = last ? taxMinor - used : part(component.amountMinor);
    used += amountMinor;
    return { name: component.name, rate: component.rate, amountMinor };
  });
  return { taxableMinor: totalMinor - taxMinor, taxMinor, totalMinor, taxComponents };
}

/**
 * The cost taken back off a sale line for `quantityMilli` more returned, on the running quantity
 * like the refund. 0 when the goods were not kept; null when the line's cost is not known.
 */
export function returnLineCost(
  line: { quantityMilli: number; costMinor?: number | null },
  returnedBeforeMilli: number,
  quantityMilli: number,
  goodsBack: boolean
): number | null {
  if (line.costMinor === null || line.costMinor === undefined) return null;
  if (!goodsBack) return 0;
  const after = returnedBeforeMilli + quantityMilli;
  return shareOf(line.costMinor, after, line.quantityMilli) - shareOf(line.costMinor, returnedBeforeMilli, line.quantityMilli);
}

/** VAT given back per rate, per component when a rate has several (India), as on the sale. */
export function returnTaxBreakdown(lines: { taxRate: { name: string; rate: number } | null; figures: ReturnLineFigures }[]) {
  const breakdown = new Map<string, { name: string; rate: number; taxableMinor: number; amountMinor: number }>();
  for (const { taxRate, figures } of lines) {
    if (!taxRate) continue;
    const rows =
      figures.taxComponents.length > 1
        ? figures.taxComponents.map((c) => ({ name: c.name, rate: c.rate, amountMinor: c.amountMinor }))
        : [{ name: taxRate.name, rate: taxRate.rate, amountMinor: figures.taxMinor }];
    for (const row of rows) {
      const key = `${row.name}\u0000${row.rate}`;
      const entry = breakdown.get(key) ?? { name: row.name, rate: row.rate, taxableMinor: 0, amountMinor: 0 };
      entry.taxableMinor += figures.taxableMinor;
      entry.amountMinor += row.amountMinor;
      breakdown.set(key, entry);
    }
  }
  return [...breakdown.values()];
}

export interface TenderLeft {
  method: SalePaymentMethod;
  /** Paid by this method minus what earlier documents refunded by it. */
  leftMinor: number;
}

export interface RefundPlan {
  refunds: { method: SalePaymentMethod; amountMinor: number }[];
  roundingAdjustmentMinor: number;
  amountRefundedMinor: number;
}

/**
 * The server's split when the till sends no `refunds`: card, wallet and bank transfer first (in the
 * sale's payment order, each up to what is left of it), then cash. `finalAmountMinor` is set on
 * the return that gives back the last of the sale: exactly that is refunded.
 */
export function autoRefunds(totalMinor: number, finalAmountMinor: number | null, tenders: TenderLeft[], stepMinor: number | null): RefundPlan {
  const nonCash = tenders.filter((t) => t.method !== "cash");
  const allocate = (amount: number) => {
    const refunds: RefundPlan["refunds"] = [];
    let left = amount;
    for (const tender of nonCash) {
      if (left <= 0) break;
      const take = Math.min(left, Math.max(0, tender.leftMinor));
      if (take > 0) refunds.push({ method: tender.method, amountMinor: take });
      left -= take;
    }
    return { refunds, left };
  };

  if (finalAmountMinor !== null) {
    const { refunds, left } = allocate(finalAmountMinor);
    if (left > 0) refunds.push({ method: "cash", amountMinor: left });
    return { refunds, roundingAdjustmentMinor: finalAmountMinor - totalMinor, amountRefundedMinor: finalAmountMinor };
  }

  const { refunds, left } = allocate(totalMinor);
  if (left <= 0) return { refunds, roundingAdjustmentMinor: 0, amountRefundedMinor: totalMinor };
  const nonCashMinor = totalMinor - left;
  const roundingAdjustmentMinor = cashRoundingAdjustment(totalMinor, nonCashMinor, true, stepMinor);
  const cashMinor = left + roundingAdjustmentMinor;
  if (cashMinor > 0) refunds.push({ method: "cash", amountMinor: cashMinor });
  return { refunds, roundingAdjustmentMinor, amountRefundedMinor: totalMinor + roundingAdjustmentMinor };
}

/**
 * What the refunds the till sent must add up to: the final amount on the last return, otherwise
 * the total plus cash rounding on the part they put in cash.
 */
export function expectedRefund(
  totalMinor: number,
  finalAmountMinor: number | null,
  refunds: { method: SalePaymentMethod; amountMinor: number }[],
  stepMinor: number | null
) {
  if (finalAmountMinor !== null) return { roundingAdjustmentMinor: finalAmountMinor - totalMinor, amountRefundedMinor: finalAmountMinor };
  const hasCash = refunds.some((r) => r.method === "cash");
  const nonCashMinor = refunds.filter((r) => r.method !== "cash").reduce((sum, r) => sum + r.amountMinor, 0);
  const roundingAdjustmentMinor = cashRoundingAdjustment(totalMinor, nonCashMinor, hasCash, stepMinor);
  return { roundingAdjustmentMinor, amountRefundedMinor: totalMinor + roundingAdjustmentMinor };
}

/** Which refunds break the original-tender rule: a method the sale was not paid with, or more than is left on it. */
export function tenderOverride(refunds: { method: SalePaymentMethod; amountMinor: number }[], tenders: TenderLeft[]) {
  for (const refund of refunds) {
    const tender = tenders.find((t) => t.method === refund.method);
    if (!tender) return "other_tender" as const;
    if (refund.amountMinor > tender.leftMinor) return "over_tender" as const;
  }
  return null;
}

/**
 * Points to take back (`reverse`) and give back (`restore`) now, so that the running totals stay
 * at round(points × returned ÷ sale total), and equal the sale's points on the last return.
 */
export function loyaltyReturn(input: {
  earned: number;
  redeemed: number;
  reversedBefore: number;
  restoredBefore: number;
  /** Returned total after this document, and the sale's total. */
  returnedTotalMinor: number;
  saleTotalMinor: number;
  /** Quantities, for a sale whose total is 0 (fully paid by points). */
  returnedMilli: number;
  soldMilli: number;
  final: boolean;
}) {
  const target = (points: number) => {
    if (input.final) return points;
    if (input.saleTotalMinor > 0) return shareOf(points, input.returnedTotalMinor, input.saleTotalMinor);
    return shareOf(points, input.returnedMilli, input.soldMilli);
  };
  return {
    reverse: Math.max(0, target(input.earned) - input.reversedBefore),
    restore: Math.max(0, target(input.redeemed) - input.restoredBefore),
  };
}
