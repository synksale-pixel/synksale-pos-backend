/**
 * Purpose: Sale Return Service (Phase 4d-1: returns, and reading a credit note back).
 *
 * A return gives back some of a sale's items against its receipt, on the caller's own open shift
 * at the sale's store. The server works out every figure from the sale (saleReturnMath.ts); the
 * till sends only which lines, how many, whether they go back on the shelf, and optionally how the
 * money goes back.
 *
 * Permissions: `sale:refund` for any return; `sale:refund_override` for an override (another
 * tender, more than is left on a method, an item marked not returnable). A cashier without them
 * sends a manager's `approvalToken` (approval.service.ts); an override approval covers the refund.
 *
 * Everything runs in the Idempotency-Key transaction (`session`): the number, the credit note, the
 * stock, the sale's running figures, the processing shift's figures, the customer's spend, the
 * loyalty rows and the approval's use commit together. Two returns of one sale, or two on one
 * shift, write the same documents and conflict; the second retries against what the first
 * committed.
 */

import mongoose from "mongoose";
import { Organization } from "../models/organization.model";
import { Store } from "../models/store.model";
import { Shift } from "../models/shift.model";
import { Register } from "../models/register.model";
import { Customer } from "../models/customer.model";
import { Product } from "../models/product.model";
import { StockMovement } from "../models/stockMovement.model";
import { LoyaltyLedgerEntry } from "../models/loyaltyLedgerEntry.model";
import { Sale, ISale, ISaleLine } from "../models/sale.model";
import { SaleReturn, ISaleReturn, SaleReturnDocument } from "../models/saleReturn.model";
import { ApiError, ApiErrorDetail } from "../utils/ApiError";
import { formatMoney, parseMoney } from "../utils/money";
import { fromMilli, toMilli } from "../utils/quantity";
import { SalePaymentMethod } from "../config/currencies.config";
import { unitAllowsDecimal } from "../config/units.config";
import { logger } from "../config/logger.config";
import { loyaltySettings, salesSettings } from "./organization.service";
import { claimVariants } from "./catalogClaims.service";
import { applyMovement, readLevel } from "./stockLedger.service";
import { fiscalYearOf, formatSaleNumber, nextDocumentNumber } from "./documentNumber.service";
import { computeBalance, expiryFor } from "./loyaltyRules";
import { zatcaQrPayload } from "./saleMath";
import {
  autoRefunds,
  expectedRefund,
  loyaltyReturn,
  returnLineFigures,
  returnTaxBreakdown,
  ReturnLineFigures,
  TenderLeft,
  tenderOverride,
} from "./saleReturnMath";
import { expectedCashMinor, localDate, ShiftActor } from "./shift.service";
import { consumeApproval, requireCover, resolveApproval } from "./approval.service";
import { saleSummaryView } from "./sale.service";
import type { CreateSaleReturnInput } from "../validators/saleReturn.validator";

type ObjectId = mongoose.Types.ObjectId;
const oid = (id: string | ObjectId) => (typeof id === "string" ? new mongoose.Types.ObjectId(id) : id);

const grants = (permissions: string[], permission: string) => permissions.includes("*") || permissions.includes(permission);

async function can(actor: ShiftActor, storeId: string, permission: string) {
  return grants(await actor.permissionsAt(storeId), permission);
}

const forbidden = (code: string | null, message: string, errors: ApiErrorDetail[] = []) =>
  code ? ApiError.coded(403, code, `Access Denied: ${message}`, errors) : new ApiError(403, `Access Denied: ${message}`);

const invalid = (field: string, message: string) => ApiError.invalidField(field, message);

// ==========================================
// View
// ==========================================

type ReturnRecord = ISaleReturn & { _id: ObjectId };

function coreView(doc: ReturnRecord, storeName: string) {
  const { decimals } = doc.currency;
  const fmt = (minor: number) => formatMoney(minor, decimals);
  const t = doc.totals;
  return {
    _id: doc._id,
    id: doc._id,
    number: doc.number,
    kind: doc.kind,
    sale: { id: doc.saleId, number: doc.saleNumber, date: doc.saleDate, invoiceType: doc.invoiceType },
    storeId: doc.storeId,
    store: { id: doc.storeId, name: storeName },
    register: { id: doc.registerId, name: doc.registerName },
    shiftId: doc.shiftId,
    cashier: { id: doc.cashierId, name: doc.cashierName },
    approvedBy: doc.approvedBy ? { id: doc.approvedBy.id, name: doc.approvedBy.name } : null,
    customer:
      doc.customerId && doc.customer
        ? {
            id: doc.customerId,
            name: doc.customer.name,
            phone: doc.customer.phone ?? null,
            taxRegistrationNumber: doc.customer.taxRegistrationNumber ?? null,
            stateCode: doc.customer.stateCode ?? null,
            address: doc.customer.address ?? null,
          }
        : null,
    reason: doc.reason,
    note: doc.note ?? null,
    date: doc.date,
    fiscalYear: doc.fiscalYear,
    currency: { code: doc.currency.code, decimals },
    totals: {
      taxableAmount: fmt(t.taxableMinor),
      taxTotal: fmt(t.taxMinor),
      taxBreakdown: doc.taxBreakdown.map((row) => ({
        name: row.name,
        rate: row.rate,
        taxableAmount: fmt(row.taxableMinor),
        amount: fmt(row.amountMinor),
      })),
      total: fmt(t.totalMinor),
      roundingAdjustment: fmt(t.roundingAdjustmentMinor),
      amountRefunded: fmt(t.amountRefundedMinor),
    },
    refunds: doc.refunds.map((r) => ({ method: r.method, amount: fmt(r.amountMinor), reference: r.reference ?? null })),
    loyalty: doc.loyalty ? { reversed: doc.loyalty.reversed, restored: doc.loyalty.restored, balance: doc.loyalty.balance } : null,
    createdAt: doc.createdAt,
  };
}

/** The full credit note. */
export function saleReturnView(doc: ReturnRecord, storeName: string) {
  const fmt = (minor: number) => formatMoney(minor, doc.currency.decimals);
  return {
    ...coreView(doc, storeName),
    seller: {
      legalName: doc.seller.legalName,
      legalNameAr: doc.seller.legalNameAr ?? null,
      taxRegistrationNumber: doc.seller.taxRegistrationNumber ?? null,
      address: doc.seller.address,
      phone: doc.seller.phone ?? null,
      email: doc.seller.email ?? null,
      headerText: doc.seller.headerText ?? null,
      footerText: doc.seller.footerText ?? null,
    },
    lines: doc.lines.map((line) => ({
      id: line._id,
      saleLineId: line.saleLineId,
      lineNo: line.lineNo,
      variantId: line.variantId,
      productId: line.productId,
      name: line.name,
      nameAr: line.nameAr ?? null,
      sku: line.sku ?? null,
      hsnOrSac: line.hsnOrSac ?? null,
      unit: line.unit,
      quantity: fromMilli(line.quantityMilli),
      unitPrice: fmt(line.unitPriceMinor),
      taxRate: line.taxRate ? { id: line.taxRate.id, name: line.taxRate.name, rate: line.taxRate.rate } : null,
      taxableAmount: fmt(line.taxableMinor),
      taxAmount: fmt(line.taxMinor),
      taxComponents: line.taxComponents.map((c) => ({ name: c.name, rate: c.rate, amount: fmt(c.amountMinor) })),
      total: fmt(line.totalMinor),
      restocked: line.restocked,
    })),
    zatcaQr: doc.zatcaQr ?? null,
  };
}

/** A credit note as listed (4d-2). */
export function saleReturnSummaryView(doc: ReturnRecord, storeName: string) {
  return {
    ...coreView(doc, storeName),
    lineCount: doc.lines.length,
    itemCount: fromMilli(doc.lines.reduce((sum, line) => sum + line.quantityMilli, 0)),
  };
}

// ==========================================
// Return
// ==========================================

/** What is left to refund on each method the sale was paid with, in the sale's payment order. */
function tendersLeft(sale: ISale): TenderLeft[] {
  const paid = new Map<SalePaymentMethod, number>();
  for (const p of sale.payments) paid.set(p.method, (paid.get(p.method) ?? 0) + p.amountMinor);
  const refunded = sale.refundedByMethodMinor ?? {};
  return [...paid.entries()].map(([method, amount]) => ({ method, leftMinor: amount - (refunded[method] ?? 0) }));
}

/** The caller's own open shift at this store, to take the cash refund from. */
async function refundShift(actor: ShiftActor, storeId: string, shiftId: string, session: mongoose.ClientSession) {
  const shift = await Shift.findOne({ _id: oid(shiftId), organizationId: actor.organizationId, storeId }).session(session);
  if (!shift) throw ApiError.coded(404, "SHIFT_NOT_FOUND", "Shift not found.", [{ field: "shiftId", code: "SHIFT_NOT_FOUND" }]);
  if (String(shift.cashierId) !== actor.userId) throw forbidden("SHIFT_NOT_YOURS", "You can only give refunds on your own shift.");
  if (!shift.isOpen) throw ApiError.coded(409, "SHIFT_CLOSED", "This shift is closed. Open a new shift to give refunds.");
  if (shift.status === "on_break") throw ApiError.coded(409, "SHIFT_ON_BREAK", "This shift is on a break. End the break to give refunds.");
  return shift;
}

interface PlannedLine {
  saleLine: ISaleLine;
  index: number;
  quantityMilli: number;
  restock: boolean;
  figures: ReturnLineFigures;
}

/** Returns items from a sale. Runs inside the Idempotency-Key transaction. */
export async function createSaleReturn(
  actor: ShiftActor,
  storeId: string,
  saleId: string,
  input: CreateSaleReturnInput,
  session: mongoose.ClientSession
) {
  const { organizationId } = actor;
  if (!mongoose.isValidObjectId(saleId)) throw invalid("saleId", "saleId must be a 24-character hex id.");

  // ---- The sale ----
  const sale = await Sale.findOne({ _id: oid(saleId), organizationId, storeId }).session(session);
  if (!sale) throw ApiError.coded(404, "SALE_NOT_FOUND", "Sale not found.");
  if (sale.status === "voided") throw ApiError.coded(409, "SALE_VOIDED", "This sale was voided: nothing is left to return.");
  if (sale.status === "returned") throw ApiError.coded(409, "SALE_FULLY_RETURNED", "Everything on this sale was already returned.");

  // ---- The shift and the store ----
  const shift = await refundShift(actor, storeId, input.shiftId, session);
  const [organization, store] = await Promise.all([Organization.findById(organizationId), Store.findOne({ _id: storeId, organizationId })]);
  if (!organization || !store) throw new ApiError(404, "Store not found.");
  if (!store.invoicePrefix) {
    throw ApiError.coded(409, "STORE_NO_INVOICE_PREFIX", "This store has no invoice prefix yet. A manager sets one in the store settings.");
  }
  const { decimals } = sale.currency;
  const fmt = (minor: number) => formatMoney(minor, decimals);
  const sales = salesSettings(organization);

  // ---- Lines ----
  const lineById = new Map(sale.lines.map((line, index) => [String(line._id), { line, index }]));
  const missing: ApiErrorDetail[] = [];
  const exceeded: ApiErrorDetail[] = [];
  const planned: PlannedLine[] = [];
  input.lines.forEach((wanted, i) => {
    const found = lineById.get(wanted.saleLineId.toLowerCase());
    if (!found) {
      missing.push({ field: `lines[${i}].saleLineId`, code: "SALE_LINE_NOT_FOUND", message: `Line '${wanted.saleLineId}' is not on this sale.` });
      return;
    }
    const { line, index } = found;
    if (!unitAllowsDecimal(line.unit) && !Number.isInteger(wanted.quantity)) {
      throw invalid(`lines[${i}].quantity`, `Unit '${line.unit}' only allows whole quantities.`);
    }
    const quantityMilli = toMilli(wanted.quantity);
    const returnedBefore = line.returnedQuantityMilli ?? 0;
    const remainingMilli = line.quantityMilli - returnedBefore;
    if (quantityMilli > remainingMilli) {
      const remaining = fromMilli(remainingMilli);
      exceeded.push({
        field: `lines[${i}].quantity`,
        code: "RETURN_QUANTITY_EXCEEDED",
        message: `Only ${remaining} of ${line.name} can still be returned.`,
        meta: { saleLineId: line._id, remaining },
      });
      return;
    }
    planned.push({
      saleLine: line,
      index,
      quantityMilli,
      // Only items whose sale took stock go back on the shelf.
      restock: wanted.restock !== false && line.stockAfterMilli !== null && line.stockAfterMilli !== undefined,
      figures: returnLineFigures(
        {
          quantityMilli: line.quantityMilli,
          totalMinor: line.totalMinor,
          taxMinor: line.taxMinor,
          taxComponents: line.taxComponents,
          taxRate: line.taxRate,
        },
        returnedBefore,
        quantityMilli
      ),
    });
  });
  if (missing.length) throw ApiError.coded(404, "SALE_LINE_NOT_FOUND", missing[0].message!, missing);
  if (exceeded.length) throw ApiError.coded(400, "RETURN_QUANTITY_EXCEEDED", exceeded[0].message!, exceeded);

  const returnedAfter = new Map(planned.map((p) => [p.index, (p.saleLine.returnedQuantityMilli ?? 0) + p.quantityMilli]));
  const final = sale.lines.every((line, index) => (returnedAfter.get(index) ?? line.returnedQuantityMilli ?? 0) >= line.quantityMilli);

  // ---- Figures ----
  const totalMinor = planned.reduce((sum, p) => sum + p.figures.totalMinor, 0);
  const taxMinor = planned.reduce((sum, p) => sum + p.figures.taxMinor, 0);
  const taxableMinor = planned.reduce((sum, p) => sum + p.figures.taxableMinor, 0);
  const refundedBefore = sale.refundedMinor ?? 0;
  const finalAmountMinor = final ? sale.totals.amountDueMinor - refundedBefore : null;
  const stepMinor = sales.cashRounding ? parseMoney(sales.cashRounding, decimals, "cashRounding") : null;
  const tenders = tendersLeft(sale);

  let plan: { refunds: { method: SalePaymentMethod; amountMinor: number; reference: string | null }[]; roundingAdjustmentMinor: number; amountRefundedMinor: number };
  if (input.refunds) {
    const sent = input.refunds.map((r, i) => ({
      method: r.method,
      amountMinor: parseMoney(r.amount, decimals, `refunds[${i}].amount`),
      reference: r.reference ?? null,
    }));
    const expected = expectedRefund(totalMinor, finalAmountMinor, sent, stepMinor);
    const sentMinor = sent.reduce((sum, r) => sum + r.amountMinor, 0);
    if (sentMinor !== expected.amountRefundedMinor) {
      const amount = fmt(expected.amountRefundedMinor);
      throw ApiError.coded(409, "REFUND_TOTAL_MISMATCH", `Refunds add up to ${fmt(sentMinor)}, but ${amount} is due back.`, [
        { field: "refunds", code: "REFUND_TOTAL_MISMATCH", meta: { amountRefunded: amount } },
      ]);
    }
    plan = { refunds: sent, ...expected };
  } else {
    const auto = autoRefunds(totalMinor, finalAmountMinor, tenders, stepMinor);
    plan = { ...auto, refunds: auto.refunds.map((r) => ({ ...r, reference: null })) };
  }

  // ---- Overrides and permissions ----
  const products = await Product.find({ organizationId, _id: { $in: planned.map((p) => p.saleLine.productId) } })
    .select("inventory")
    .session(session);
  const returnableById = new Map(products.map((p) => [String(p._id), p.inventory?.returnable !== false]));
  const notReturnable = planned.some((p) => returnableById.get(String(p.saleLine.productId)) === false);
  const overrideRule = notReturnable ? ("not_returnable" as const) : tenderOverride(plan.refunds, tenders);

  const [hasRefund, hasOverride] = await Promise.all([can(actor, storeId, "sale:refund"), can(actor, storeId, "sale:refund_override")]);
  const needs: string[] = [];
  if (!hasRefund) needs.push("sale:refund");
  if (overrideRule && !hasOverride) needs.push("sale:refund_override");
  let approvedBy: { id: ObjectId; name: string } | null = null;
  const returnId = new mongoose.Types.ObjectId();
  if (needs.length) {
    if (!input.approvalToken) {
      if (needs.includes("sale:refund_override")) {
        throw forbidden("REFUND_OVERRIDE_NOT_ALLOWED", "This refund needs a manager's approval (sale:refund_override).", [
          { field: "approvalToken", code: "REFUND_OVERRIDE_NOT_ALLOWED", meta: { rule: overrideRule } },
        ]);
      }
      throw forbidden("REFUND_NOT_ALLOWED", "Refunds need a manager's approval.");
    }
    const approval = await resolveApproval(organizationId, storeId, input.approvalToken, session);
    for (const permission of needs) requireCover(approval, permission);
    await consumeApproval(organizationId, approval, `return:${returnId}`, session);
    approvedBy = approval.approvedBy;
  }

  // ---- The drawer ----
  const cashMinor = plan.refunds.filter((r) => r.method === "cash").reduce((sum, r) => sum + r.amountMinor, 0);
  if (cashMinor > 0) {
    const availableMinor = expectedCashMinor(shift);
    if (cashMinor > availableMinor) {
      // Blind close: only a caller who may see the expected cash learns how much there is.
      const seesExpected = await can(actor, storeId, "shift:read");
      const message = seesExpected
        ? `The drawer is expected to hold only ${fmt(Math.max(0, availableMinor))}.`
        : "This is more cash than the drawer is expected to hold.";
      throw ApiError.coded(409, "INSUFFICIENT_DRAWER_CASH", message, [
        { field: "refunds", code: "INSUFFICIENT_DRAWER_CASH", message, ...(seesExpected ? { meta: { expectedCash: fmt(Math.max(0, availableMinor)) } } : {}) },
      ]);
    }
  }

  // ---- Writes ----
  const now = new Date();
  const fiscalYear = fiscalYearOf(now, sales.fiscalYearStartMonth, store.timezone);
  const seq = await nextDocumentNumber({ organizationId, type: "sale_credit_note", storeId, fiscalYear }, session);
  const number = formatSaleNumber(store.invoicePrefix, fiscalYear, seq, "credit_note");
  const orgId = oid(organizationId);
  const storeOid = oid(storeId);

  // Stock back on the shelf, at the cost it left at.
  const restocking = planned.filter((p) => p.restock);
  if (restocking.length) {
    const gone = await claimVariants(organizationId, restocking.map((p) => p.saleLine.variantId), session);
    if (gone.length) throw ApiError.coded(404, "VARIANT_NOT_FOUND", "Variant not found.");
    const saleMovements = await StockMovement.find({
      organizationId,
      storeId,
      "source.type": "sale",
      "source.id": sale._id,
      variantId: { $in: restocking.map((p) => p.saleLine.variantId) },
    })
      .select("variantId unitCostMinor")
      .session(session);
    const costByVariant = new Map(saleMovements.map((m) => [String(m.variantId), m.unitCostMinor ?? 0]));
    for (const p of restocking) {
      const before = await readLevel(session, orgId, storeOid, p.saleLine.variantId);
      await applyMovement(session, {
        organizationId: orgId,
        storeId: storeOid,
        variantId: p.saleLine.variantId,
        productId: p.saleLine.productId,
        type: "sale_return",
        before,
        quantityMilli: p.quantityMilli,
        unitCostMinor: costByVariant.get(String(p.saleLine.variantId)) ?? 0,
        source: { type: "sale_return", id: returnId, number },
        reason: input.reason,
        createdBy: oid(actor.userId),
        at: now,
      });
    }
  }

  // The processing shift: conditional on it still being open (a close in between aborts this).
  const shiftInc: Record<string, number> = { transactionCount: 1, totalRefundsMinor: totalMinor, refundsCashMinor: cashMinor };
  for (const r of plan.refunds) shiftInc[`salesByMethodMinor.${r.method}`] = (shiftInc[`salesByMethodMinor.${r.method}`] ?? 0) - r.amountMinor;
  const shiftUpdate = await Shift.updateOne({ _id: shift._id, organizationId, storeId, status: "open" }, { $inc: shiftInc }, { session });
  if (shiftUpdate.matchedCount !== 1) throw ApiError.coded(409, "SHIFT_CLOSED", "This shift is closed. Open a new shift to give refunds.");

  // Loyalty: in proportion to the running returned total.
  const returnedTotalMinor = (sale.returnedTotalMinor ?? 0) + totalMinor;
  let loyaltySnapshot: ISaleReturn["loyalty"] = null;
  let reverse = 0;
  let restore = 0;
  if (sale.customerId) {
    await Customer.updateOne({ _id: sale.customerId, organizationId }, { $inc: { totalSpentMinor: -plan.amountRefundedMinor } }, { session });
  }
  if (sale.customerId && sale.loyalty) {
    const soldMilli = sale.lines.reduce((sum, line) => sum + line.quantityMilli, 0);
    const returnedMilli = sale.lines.reduce((sum, line, index) => sum + (returnedAfter.get(index) ?? line.returnedQuantityMilli ?? 0), 0);
    ({ reverse, restore } = loyaltyReturn({
      earned: sale.loyalty.earned,
      redeemed: sale.loyalty.redeemed,
      reversedBefore: sale.loyaltyReversed ?? 0,
      restoredBefore: sale.loyaltyRestored ?? 0,
      returnedTotalMinor,
      saleTotalMinor: sale.totals.totalMinor,
      returnedMilli,
      soldMilli,
      final,
    }));
    const loyalty = loyaltySettings(organization);
    const base = { organizationId, customerId: sale.customerId, saleId: sale._id, returnId, storeId: storeOid, actorUserId: oid(actor.userId), actorName: actor.name };
    const rows = [];
    if (reverse > 0) rows.push({ ...base, type: "reverse_earn", points: -reverse, at: now, expiresAt: null, sourceKey: `return:${returnId}:reverse_earn` });
    if (restore > 0) {
      rows.push({ ...base, type: "restore_redeem", points: restore, at: now, expiresAt: expiryFor(now, loyalty.expiryMonths), sourceKey: `return:${returnId}:restore_redeem` });
    }
    if (rows.length) await LoyaltyLedgerEntry.create(rows, { session, ordered: true });
    // Read after the customer write above, so concurrent documents for this customer serialise.
    const ledger = await LoyaltyLedgerEntry.find({ organizationId, customerId: sale.customerId }).sort({ at: 1, _id: 1 }).session(session).lean();
    loyaltySnapshot = { reversed: reverse, restored: restore, balance: computeBalance(ledger, now).balance };
  }

  // The sale's running figures.
  const saleSet: Record<string, unknown> = { status: final ? "returned" : "partially_returned" };
  for (const [index, milli] of returnedAfter) saleSet[`lines.${index}.returnedQuantityMilli`] = milli;
  const saleInc: Record<string, number> = {
    refundedMinor: plan.amountRefundedMinor,
    returnedTotalMinor: totalMinor,
    loyaltyReversed: reverse,
    loyaltyRestored: restore,
  };
  for (const r of plan.refunds) saleInc[`refundedByMethodMinor.${r.method}`] = (saleInc[`refundedByMethodMinor.${r.method}`] ?? 0) + r.amountMinor;
  const updatedSale = await Sale.findOneAndUpdate(
    { _id: sale._id, organizationId, storeId },
    {
      $set: saleSet,
      $inc: saleInc,
      $push: { returns: { id: returnId, number, kind: "return", amountMinor: plan.amountRefundedMinor, createdAt: now } },
    },
    { new: true, session }
  );

  const vatNumber = sale.seller.taxRegistrationNumber;
  const zatcaQr =
    store.countryCode === "SA" && vatNumber
      ? zatcaQrPayload({ sellerName: sale.seller.legalName, vatNumber, timestamp: now, total: fmt(totalMinor), vatTotal: fmt(taxMinor) })
      : null;

  const [doc] = await SaleReturn.create(
    [
      {
        _id: returnId,
        organizationId,
        storeId,
        number,
        kind: "return",
        saleId: sale._id,
        saleNumber: sale.number,
        saleDate: sale.date,
        invoiceType: sale.invoiceType,
        registerId: shift.registerId,
        registerName: await registerName(organizationId, shift.registerId, session),
        shiftId: shift._id,
        cashierId: shift.cashierId,
        cashierName: shift.cashierName,
        approvedBy,
        customerId: sale.customerId ?? null,
        customer: sale.customer ?? null,
        reason: input.reason,
        note: input.note ?? null,
        date: localDate(now, store.timezone),
        fiscalYear,
        currency: { code: sale.currency.code, decimals },
        seller: sale.seller,
        lines: planned.map((p) => ({
          saleLineId: p.saleLine._id,
          lineNo: p.saleLine.lineNo,
          variantId: p.saleLine.variantId,
          productId: p.saleLine.productId,
          name: p.saleLine.name,
          nameAr: p.saleLine.nameAr ?? null,
          sku: p.saleLine.sku ?? null,
          hsnOrSac: p.saleLine.hsnOrSac ?? null,
          unit: p.saleLine.unit,
          quantityMilli: p.quantityMilli,
          unitPriceMinor: p.saleLine.unitPriceMinor,
          taxPreference: p.saleLine.taxPreference,
          taxRate: p.saleLine.taxRate ?? null,
          taxableMinor: p.figures.taxableMinor,
          taxMinor: p.figures.taxMinor,
          taxComponents: p.figures.taxComponents,
          totalMinor: p.figures.totalMinor,
          restocked: p.restock,
        })),
        totals: {
          taxableMinor,
          taxMinor,
          totalMinor,
          roundingAdjustmentMinor: plan.roundingAdjustmentMinor,
          amountRefundedMinor: plan.amountRefundedMinor,
        },
        taxBreakdown: returnTaxBreakdown(planned.map((p) => ({ taxRate: p.saleLine.taxRate, figures: p.figures }))),
        refunds: plan.refunds,
        loyalty: loyaltySnapshot,
        zatcaQr,
      },
    ],
    { session }
  );

  logger.info(
    `Sale return ${number}: sale=${sale.number} total ${totalMinor} refunded ${plan.amountRefundedMinor} lines=${planned.length} shift=${shift._id} store=${storeId} org=${organizationId} by user=${actor.userId}${approvedBy ? ` approved by user=${approvedBy.id}` : ""}`
  );
  return {
    saleReturn: saleReturnView(doc.toObject() as ReturnRecord, store.name),
    sale: saleSummaryView(updatedSale!.toObject() as ISale & { _id: ObjectId }, store.name),
  };
}

async function registerName(organizationId: string, registerId: ObjectId, session: mongoose.ClientSession) {
  const register = await Register.findOne({ _id: registerId, organizationId, isDelete: { $in: [true, false, null] } })
    .select("name")
    .session(session);
  return register?.name ?? "";
}

// ==========================================
// Read
// ==========================================

/** One credit note (reprint): `sale:read` at the store, or the cashier who processed it. */
export async function getSaleReturn(actor: ShiftActor, storeId: string, returnId: string) {
  if (!mongoose.isValidObjectId(returnId)) throw invalid("returnId", "returnId must be a 24-character hex id.");
  const doc: SaleReturnDocument | null = await SaleReturn.findOne({ _id: oid(returnId), organizationId: actor.organizationId, storeId });
  if (!doc) throw ApiError.coded(404, "SALE_RETURN_NOT_FOUND", "Return not found.");
  const own = String(doc.cashierId) === actor.userId && (await can(actor, storeId, "sale:create"));
  if (!own && !(await can(actor, storeId, "sale:read"))) {
    throw forbidden(null, "Viewing another cashier's return needs sale:read at this store.");
  }
  const store = await Store.findOne({ _id: storeId, organizationId: actor.organizationId, isDelete: { $in: [true, false, null] } }).select("name");
  return { saleReturn: saleReturnView(doc.toObject() as ReturnRecord, store?.name ?? "") };
}
