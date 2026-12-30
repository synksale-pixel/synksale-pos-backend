/**
 * Purpose: Sale Return Service (Phase 4d: returns, voids, reading and listing credit notes).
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
 * A void (4d-2) cancels a whole sale: its own cashier, on the sale's own open shift, before any
 * return, with `sale:void` or a manager's approval for it. It writes the same credit note (kind
 * `void`, same series) through the same path as a return (writeCreditNote).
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
import { Sale, ISale, ISaleLine, SaleDocument } from "../models/sale.model";
import { SaleReturn, ISaleReturn, ReturnKind, SaleReturnDocument } from "../models/saleReturn.model";
import { ApiError, ApiErrorDetail } from "../utils/ApiError";
import { formatMoney, parseMoney } from "../utils/money";
import { fromMilli, toMilli } from "../utils/quantity";
import { getCurrency, SALE_PAYMENT_METHODS, SalePaymentMethod } from "../config/currencies.config";
import { buildPaginationMeta, resolvePaging } from "../utils/pagination";
import { runOrganizationWide } from "../utils/requestContext";
import { storesWithPermission } from "./permission.service";
import { unitAllowsDecimal } from "../config/units.config";
import { logger } from "../config/logger.config";
import { getOrganizationCurrency, loyaltySettings, salesSettings } from "./organization.service";
import { claimVariants } from "./catalogClaims.service";
import { applyMovement, readLevel } from "./stockLedger.service";
import { fiscalYearOf, formatSaleNumber, nextDocumentNumber } from "./documentNumber.service";
import { computeBalance, expiryFor } from "./loyaltyRules";
import { zatcaQrPayload } from "./saleMath";
import {
  autoRefunds,
  expectedRefund,
  loyaltyReturn,
  returnLineCost,
  returnLineFigures,
  returnTaxBreakdown,
  ReturnLineFigures,
  TenderLeft,
  tenderOverride,
} from "./saleReturnMath";
import { expectedCashMinor, localDate, ShiftActor } from "./shift.service";
import { consumeApproval, requireCover, resolveApproval } from "./approval.service";
import { saleSummaryView } from "./sale.service";
import { RETURN_KINDS, RETURN_REASONS } from "../validators/saleReturn.validator";
import type { CreateSaleReturnInput, VoidSaleInput } from "../validators/saleReturn.validator";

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
            buyerId: doc.customer.buyerId ?? null,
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
  /** The cost taken back off the sale; null when not known. */
  costMinor: number | null;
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
  const { organization, store } = await loadOrganizationAndStore(organizationId, storeId);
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
      costMinor: returnLineCost(line, returnedBefore, quantityMilli, wanted.restock !== false),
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

  let plan: RefundWrite;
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
  await checkDrawer(actor, storeId, shift, cashOf(plan.refunds), fmt);

  return writeCreditNote({
    kind: "return",
    actor,
    storeId,
    sale,
    shift,
    store,
    organization,
    planned,
    returnedAfter,
    final,
    totals: { taxableMinor, taxMinor, totalMinor },
    taxBreakdown: returnTaxBreakdown(planned.map((p) => ({ taxRate: p.saleLine.taxRate, figures: p.figures }))),
    plan,
    approvedBy,
    returnId,
    reason: input.reason,
    note: input.note ?? null,
    session,
  });
}

// ==========================================
// Void (4d-2)
// ==========================================

/**
 * Voids a whole sale: its own cashier, on the sale's own shift while it is open, before any
 * return (decision 3). Every line back in full, every payment refunded by its own method and
 * amount, all loyalty reversed. Runs inside the Idempotency-Key transaction.
 */
export async function voidSale(actor: ShiftActor, storeId: string, saleId: string, input: VoidSaleInput, session: mongoose.ClientSession) {
  const { organizationId } = actor;
  if (!mongoose.isValidObjectId(saleId)) throw invalid("saleId", "saleId must be a 24-character hex id.");

  const sale = await Sale.findOne({ _id: oid(saleId), organizationId, storeId }).session(session);
  if (!sale) throw ApiError.coded(404, "SALE_NOT_FOUND", "Sale not found.");
  if (sale.status === "voided") throw ApiError.coded(409, "SALE_VOIDED", "This sale was already voided.");
  if (sale.status !== "completed" || (sale.returns ?? []).length > 0) {
    throw ApiError.coded(409, "SALE_HAS_RETURNS", "Items on this sale were already returned. Return the rest instead.");
  }
  if (String(sale.cashierId) !== actor.userId) throw forbidden("SHIFT_NOT_YOURS", "Only the cashier who rang up a sale can void it.");

  const shift = await Shift.findOne({ _id: sale.shiftId, organizationId, storeId }).session(session);
  if (!shift || !shift.isOpen) throw ApiError.coded(409, "VOID_SHIFT_CLOSED", "The sale's shift is closed. Return the items instead.");
  if (shift.status === "on_break") throw ApiError.coded(409, "SHIFT_ON_BREAK", "This shift is on a break. End the break to void a sale.");

  const { organization, store } = await loadOrganizationAndStore(organizationId, storeId);
  const fmt = (minor: number) => formatMoney(minor, sale.currency.decimals);

  let approvedBy: { id: ObjectId; name: string } | null = null;
  const returnId = new mongoose.Types.ObjectId();
  if (!(await can(actor, storeId, "sale:void"))) {
    if (!input.approvalToken) throw forbidden("VOID_NOT_ALLOWED", "Voids need a manager's approval.");
    const approval = await resolveApproval(organizationId, storeId, input.approvalToken, session);
    requireCover(approval, "sale:void");
    await consumeApproval(organizationId, approval, `void:${returnId}`, session);
    approvedBy = approval.approvedBy;
  }

  // Every line in full: the line figures are the sale line's own.
  const planned: PlannedLine[] = sale.lines.map((line, index) => ({
    saleLine: line,
    index,
    quantityMilli: line.quantityMilli,
    restock: line.stockAfterMilli !== null && line.stockAfterMilli !== undefined,
    costMinor: returnLineCost(line, 0, line.quantityMilli, true),
    figures: returnLineFigures(
      { quantityMilli: line.quantityMilli, totalMinor: line.totalMinor, taxMinor: line.taxMinor, taxComponents: line.taxComponents, taxRate: line.taxRate },
      0,
      line.quantityMilli
    ),
  }));
  // Every payment back as paid (cash includes its rounding), so the refund is exactly amountDue.
  const plan: RefundWrite = {
    refunds: tendersLeft(sale)
      .filter((t) => t.leftMinor > 0)
      .map((t) => ({ method: t.method, amountMinor: t.leftMinor, reference: null })),
    roundingAdjustmentMinor: sale.totals.roundingAdjustmentMinor,
    amountRefundedMinor: sale.totals.amountDueMinor,
  };
  await checkDrawer(actor, storeId, shift, cashOf(plan.refunds), fmt);

  return writeCreditNote({
    kind: "void",
    actor,
    storeId,
    sale,
    shift,
    store,
    organization,
    planned,
    returnedAfter: new Map(planned.map((p) => [p.index, p.quantityMilli])),
    final: true,
    totals: { taxableMinor: sale.totals.taxableMinor, taxMinor: sale.totals.taxMinor, totalMinor: sale.totals.totalMinor },
    taxBreakdown: sale.taxBreakdown.map((row) => ({ name: row.name, rate: row.rate, taxableMinor: row.taxableMinor, amountMinor: row.amountMinor })),
    plan,
    approvedBy,
    returnId,
    reason: input.reason,
    note: input.note ?? null,
    session,
  });
}

// ==========================================
// Shared by returns and voids
// ==========================================

type RefundWrite = {
  refunds: { method: SalePaymentMethod; amountMinor: number; reference: string | null }[];
  roundingAdjustmentMinor: number;
  amountRefundedMinor: number;
};

type ShiftDoc = NonNullable<Awaited<ReturnType<typeof refundShift>>>;
type StoreDoc = Awaited<ReturnType<typeof loadOrganizationAndStore>>["store"];
type OrganizationDoc = Awaited<ReturnType<typeof loadOrganizationAndStore>>["organization"];

const cashOf = (refunds: { method: SalePaymentMethod; amountMinor: number }[]) =>
  refunds.filter((r) => r.method === "cash").reduce((sum, r) => sum + r.amountMinor, 0);

/** The organization and the store, which must have an invoice prefix to number the credit note. */
async function loadOrganizationAndStore(organizationId: string, storeId: string) {
  const [organization, store] = await Promise.all([Organization.findById(organizationId), Store.findOne({ _id: storeId, organizationId })]);
  if (!organization || !store) throw new ApiError(404, "Store not found.");
  if (!store.invoicePrefix) {
    throw ApiError.coded(409, "STORE_NO_INVOICE_PREFIX", "This store has no invoice prefix yet. A manager sets one in the store settings.");
  }
  return { organization, store: store as typeof store & { invoicePrefix: string } };
}

/** Cash refunds come out of the shift's drawer and are capped at its expected cash. */
async function checkDrawer(actor: ShiftActor, storeId: string, shift: ShiftDoc, cashMinor: number, fmt: (minor: number) => string) {
  if (cashMinor <= 0) return;
  const availableMinor = expectedCashMinor(shift);
  if (cashMinor <= availableMinor) return;
  // Blind close: only a caller who may see the expected cash learns how much there is.
  const seesExpected = await can(actor, storeId, "shift:read");
  const message = seesExpected
    ? `The drawer is expected to hold only ${fmt(Math.max(0, availableMinor))}.`
    : "This is more cash than the drawer is expected to hold.";
  throw ApiError.coded(409, "INSUFFICIENT_DRAWER_CASH", message, [
    { field: "refunds", code: "INSUFFICIENT_DRAWER_CASH", message, ...(seesExpected ? { meta: { expectedCash: fmt(Math.max(0, availableMinor)) } } : {}) },
  ]);
}

interface CreditNote {
  kind: ReturnKind;
  actor: ShiftActor;
  storeId: string;
  sale: SaleDocument;
  shift: ShiftDoc;
  store: StoreDoc;
  organization: OrganizationDoc;
  planned: PlannedLine[];
  /** Each touched sale line's returned quantity after this document, by line index. */
  returnedAfter: Map<number, number>;
  /** Whether this document gives back the last of the sale. */
  final: boolean;
  totals: { taxableMinor: number; taxMinor: number; totalMinor: number };
  taxBreakdown: ISaleReturn["taxBreakdown"];
  plan: RefundWrite;
  approvedBy: { id: ObjectId; name: string } | null;
  returnId: ObjectId;
  reason: CreateSaleReturnInput["reason"];
  note: string | null;
  session: mongoose.ClientSession;
}

/**
 * Writes a credit note and everything it moves: the number, stock back on the shelf, the
 * processing shift's figures, the customer's spend, loyalty, and the sale's running figures.
 */
async function writeCreditNote(c: CreditNote) {
  const { kind, actor, storeId, sale, shift, store, organization, planned, returnedAfter, final, plan, approvedBy, returnId, session } = c;
  const { organizationId } = actor;
  const { taxableMinor, taxMinor, totalMinor } = c.totals;
  const { decimals } = sale.currency;
  const fmt = (minor: number) => formatMoney(minor, decimals);
  const sales = salesSettings(organization);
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
        reason: c.reason,
        createdBy: oid(actor.userId),
        at: now,
      });
    }
  }

  // The processing shift: conditional on it still being open (a close in between aborts this).
  const cashMinor = cashOf(plan.refunds);
  const shiftInc: Record<string, number> = { transactionCount: 1, totalRefundsMinor: totalMinor, refundsCashMinor: cashMinor };
  for (const r of plan.refunds) shiftInc[`salesByMethodMinor.${r.method}`] = (shiftInc[`salesByMethodMinor.${r.method}`] ?? 0) - r.amountMinor;
  const shiftUpdate = await Shift.updateOne({ _id: shift._id, organizationId, storeId, status: "open" }, { $inc: shiftInc }, { session });
  if (shiftUpdate.matchedCount !== 1) {
    throw kind === "void"
      ? ApiError.coded(409, "VOID_SHIFT_CLOSED", "The sale's shift is closed. Return the items instead.")
      : ApiError.coded(409, "SHIFT_CLOSED", "This shift is closed. Open a new shift to give refunds.");
  }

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
  const saleSet: Record<string, unknown> = { status: kind === "void" ? "voided" : final ? "returned" : "partially_returned" };
  if (kind === "void") {
    saleSet.voided = { at: now, by: { id: oid(actor.userId), name: actor.name }, approvedBy, reason: c.reason, note: c.note, returnId };
  }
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
      $push: { returns: { id: returnId, number, kind, amountMinor: plan.amountRefundedMinor, createdAt: now } },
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
        kind,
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
        reason: c.reason,
        note: c.note,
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
          costMinor: p.costMinor,
          restocked: p.restock,
        })),
        totals: {
          taxableMinor,
          taxMinor,
          totalMinor,
          roundingAdjustmentMinor: plan.roundingAdjustmentMinor,
          amountRefundedMinor: plan.amountRefundedMinor,
        },
        taxBreakdown: c.taxBreakdown,
        refunds: plan.refunds,
        loyalty: loyaltySnapshot,
        zatcaQr,
      },
    ],
    { session }
  );

  logger.info(
    `Sale ${kind} ${number}: sale=${sale.number} total ${totalMinor} refunded ${plan.amountRefundedMinor} lines=${planned.length} shift=${shift._id} store=${storeId} org=${organizationId} by user=${actor.userId}${approvedBy ? ` approved by user=${approvedBy.id}` : ""}`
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

// ==========================================
// Lists (4d-2)
// ==========================================

export interface ListSaleReturnsQuery {
  kind?: string;
  saleId?: string;
  shiftId?: string;
  cashierId?: string;
  customerId?: string;
  reason?: string;
  refundMethod?: string;
  q?: string;
  minAmount?: string;
  maxAmount?: string;
  from?: string;
  to?: string;
  page?: number;
  limit?: number;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const HEX_ID = /^[0-9a-fA-F]{24}$/;
const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Validates the filters into a Mongo filter (without the store / visibility part). */
function returnFilters(query: ListSaleReturnsQuery, seesAll: boolean, decimals: number) {
  const filter: Record<string, unknown> = {};
  const oneOf = (field: keyof ListSaleReturnsQuery, path: string, allowed: readonly string[]) => {
    const value = query[field];
    if (value === undefined) return;
    if (!allowed.includes(String(value))) throw invalid(field, `${field} must be one of: ${allowed.join(", ")}.`);
    filter[path] = value;
  };
  oneOf("kind", "kind", RETURN_KINDS);
  oneOf("reason", "reason", RETURN_REASONS);
  oneOf("refundMethod", "refunds.method", SALE_PAYMENT_METHODS);
  for (const field of ["saleId", "shiftId", "cashierId", "customerId"] as const) {
    const value = query[field];
    if (value === undefined) continue;
    if (!HEX_ID.test(value)) throw invalid(field, `${field} must be a 24-character hex id.`);
    // Without sale:read the list is already only the caller's own; cashierId is ignored.
    if (field === "cashierId" && !seesAll) continue;
    filter[field] = oid(value.toLowerCase());
  }
  // On amountRefunded (4d-3), inclusive at both ends, like the sale lists' amountDue.
  const amount: Record<string, number> = {};
  for (const [field, op] of [["minAmount", "$gte"], ["maxAmount", "$lte"]] as const) {
    const value = query[field];
    if (value === undefined) continue;
    amount[op] = parseMoney(value, decimals, field);
  }
  if (amount.$gte !== undefined && amount.$lte !== undefined && amount.$gte > amount.$lte) {
    throw invalid("maxAmount", "maxAmount must not be less than minAmount.");
  }
  if (Object.keys(amount).length) filter["totals.amountRefundedMinor"] = amount;
  const date: Record<string, string> = {};
  for (const [field, op] of [["from", "$gte"], ["to", "$lte"]] as const) {
    const value = query[field];
    if (value === undefined) continue;
    if (!DATE_ONLY.test(value)) throw invalid(field, "Use a date in the form YYYY-MM-DD.");
    date[op] = value;
  }
  if (Object.keys(date).length) filter.date = date;
  // MongoDB rejects a regex containing a NUL byte, so drop any from the term.
  const term = query.q?.replace(/\0/g, "").trim().slice(0, 100);
  if (term) {
    const pattern = { $regex: escapeRegex(term), $options: "i" };
    filter.$or = [
      { number: pattern },
      { saleNumber: pattern },
      { "customer.name": pattern },
      { "customer.phone": pattern },
      { "lines.name": pattern },
      { "lines.sku": pattern },
    ];
  }
  return filter;
}

interface ReturnSummaryRow {
  totals: { count: number; refundedMinor: number }[];
  methods: { _id: string; amountMinor: number }[];
  kinds: { _id: ReturnKind; count: number; refundedMinor: number }[];
}

/** Figures for every document the filter matches, not one page. */
async function summaryOfReturns(filter: Record<string, unknown>, decimals: number) {
  // aggregate does not cast, and organizationId arrives as a string.
  const match = { ...filter, organizationId: oid(String(filter.organizationId)) };
  const [row] = await SaleReturn.aggregate<ReturnSummaryRow>([
    { $match: match },
    {
      $facet: {
        totals: [{ $group: { _id: null, count: { $sum: 1 }, refundedMinor: { $sum: "$totals.amountRefundedMinor" } } }],
        methods: [{ $unwind: "$refunds" }, { $group: { _id: "$refunds.method", amountMinor: { $sum: "$refunds.amountMinor" } } }],
        kinds: [{ $group: { _id: "$kind", count: { $sum: 1 }, refundedMinor: { $sum: "$totals.amountRefundedMinor" } } }],
      },
    },
  ]);
  const byMethodMinor = new Map((row?.methods ?? []).map((m) => [m._id, m.amountMinor]));
  const byKind = new Map((row?.kinds ?? []).map((k) => [k._id, k]));
  const fmt = (minor: number) => formatMoney(minor, decimals);
  return {
    count: row?.totals[0]?.count ?? 0,
    refunded: fmt(row?.totals[0]?.refundedMinor ?? 0),
    byMethod: Object.fromEntries(SALE_PAYMENT_METHODS.map((method) => [method, fmt(byMethodMinor.get(method) ?? 0)])),
    // Both kinds always present (4d-3), zero when the filter has none of one.
    byKind: Object.fromEntries(
      RETURN_KINDS.map((kind) => [kind, { count: byKind.get(kind)?.count ?? 0, refunded: fmt(byKind.get(kind)?.refundedMinor ?? 0) }])
    ),
  };
}

async function pageOfReturns(filter: Record<string, unknown>, query: ListSaleReturnsQuery, decimals: number) {
  const { page, limit, skip } = resolvePaging(query);
  const [docs, total, summary] = await Promise.all([
    SaleReturn.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit).lean<ReturnRecord[]>(),
    SaleReturn.countDocuments(filter),
    summaryOfReturns(filter, decimals),
  ]);
  const storeIds = [...new Set(docs.map((doc) => String(doc.storeId)))];
  const stores = storeIds.length
    ? await Store.find({ _id: { $in: storeIds.map((id) => oid(id)) }, isDelete: { $in: [true, false, null] } })
        .select("name")
        .lean<{ _id: ObjectId; name: string }[]>()
    : [];
  const names = new Map(stores.map((store) => [String(store._id), store.name]));
  return {
    saleReturns: docs.map((doc) => saleReturnSummaryView(doc, names.get(String(doc.storeId)) ?? "")),
    summary,
    pagination: buildPaginationMeta(page, limit, total),
  };
}

/** The organization's currency decimals: the summary is in it. */
async function organizationDecimals(organizationId: string) {
  return getCurrency(await getOrganizationCurrency(organizationId)).decimals;
}

/** A store's returns and voids: all of them with `sale:read`, the caller's own with only `sale:create`. */
export async function listStoreReturns(actor: ShiftActor, storeId: string, query: ListSaleReturnsQuery) {
  const seesAll = await can(actor, storeId, "sale:read");
  if (!seesAll && !(await can(actor, storeId, "sale:create"))) {
    throw forbidden(null, "Listing returns needs sale:create or sale:read at this store.");
  }
  const decimals = await organizationDecimals(actor.organizationId);
  const filter: Record<string, unknown> = { ...returnFilters(query, seesAll, decimals), organizationId: actor.organizationId, storeId: oid(storeId) };
  if (!seesAll) filter.cashierId = oid(actor.userId);
  return pageOfReturns(filter, query, decimals);
}

/**
 * Returns and voids across every store the caller can access: everything where they hold
 * `sale:read`, their own where they hold only `sale:create`. A `storeId` narrows to that store
 * (the route has already checked access to it).
 */
export async function listOrganizationReturns(actor: ShiftActor, query: ListSaleReturnsQuery & { storeId?: string }) {
  if (query.storeId) return listStoreReturns(actor, query.storeId.toLowerCase(), query);

  const [reads, sells] = await Promise.all([storesWithPermission(actor.user, "sale:read"), storesWithPermission(actor.user, "sale:create")]);
  const own = oid(actor.userId);
  const visibility: Record<string, unknown>[] = [];
  if (reads !== "all") {
    if (reads.size) visibility.push({ storeId: { $in: [...reads].map((id) => oid(id)) } });
    if (sells === "all") visibility.push({ cashierId: own });
    else if (sells.size) visibility.push({ storeId: { $in: [...sells].map((id) => oid(id)) }, cashierId: own });
    if (visibility.length === 0) throw forbidden(null, "Listing returns needs sale:create or sale:read.");
  }
  // Filters AND with visibility, so they never widen it; q's own $or goes under $and.
  const decimals = await organizationDecimals(actor.organizationId);
  const and: Record<string, unknown>[] = [returnFilters(query, true, decimals)];
  if (visibility.length) and.push({ $or: visibility });
  const filter: Record<string, unknown> = { organizationId: actor.organizationId, $and: and };
  return runOrganizationWide(() => pageOfReturns(filter, query, decimals));
}
