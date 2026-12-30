/**
 * Purpose: Sale Service (Phase 4c checkout).
 * Rings up a sale on the caller's own open shift and returns the receipt; reads one sale back
 * (4c-1); lists a store's sales and sales across stores (4c-2).
 *
 * The till sends what the cashier did (items, the prices it showed, discounts, points, payments);
 * the server works out every figure (saleMath.ts) and refuses what does not hold:
 * - the server's price wins: a line whose `unitPrice` is not the variant's current price is
 *   409 PRICE_CHANGED (every such line listed with its current price), unless `priceOverride`
 *   by a cashier holding `sale:price_override`;
 * - discounts need `sale:discount`, and above `maxDiscountPercent` also `sale:price_override`; a
 *   cashier without them sends a manager's `approvalToken` (4d), used up with the sale;
 * - payments must add up to the amount due exactly (sales are fully paid);
 * - stock never blocks a sale, whatever `settings.inventory.allowNegativeStock` says: it may go
 *   below zero and the receipt lists those items in `negativeStock` for a recount.
 *
 * Everything runs in the Idempotency-Key transaction (`session`): the number, the sale, the stock
 * movements, the shift's figures, the customer's saleCount and the loyalty rows commit together.
 * Concurrency: the shift and the customer are written by every sale on them, so two sales on one
 * shift, or two redeeming the same customer's points, conflict and the second retries against
 * what the first committed (its points balance is read again after the customer write).
 */

import mongoose from "mongoose";
import { Organization } from "../models/organization.model";
import { Store } from "../models/store.model";
import { Register } from "../models/register.model";
import { Shift } from "../models/shift.model";
import { Customer } from "../models/customer.model";
import { Product, IProduct } from "../models/product.model";
import { ProductVariant, IProductVariant, variantDisplayName } from "../models/productVariant.model";
import { TaxRate } from "../models/taxRate.model";
import { LoyaltyLedgerEntry } from "../models/loyaltyLedgerEntry.model";
import { Sale, ISale, ISaleLine, InvoiceType, SaleDocument } from "../models/sale.model";
import { ApiError, ApiErrorDetail } from "../utils/ApiError";
import { formatMoney, multiplyMoney, parseMoney } from "../utils/money";
import { fromMilli, toMilli } from "../utils/quantity";
import { getCurrency, SALE_PAYMENT_METHODS } from "../config/currencies.config";
import { unitAllowsDecimal } from "../config/units.config";
import { logger } from "../config/logger.config";
import { buildPaginationMeta, resolvePaging } from "../utils/pagination";
import { runOrganizationWide } from "../utils/requestContext";
import { storesWithPermission } from "./permission.service";
import { getOrganizationCurrency, loyaltySettings, salesSettings } from "./organization.service";
import { claimVariants } from "./catalogClaims.service";
import { applyMovement, readLevel } from "./stockLedger.service";
import { fiscalYearOf, formatSaleNumber, nextDocumentNumber } from "./documentNumber.service";
import { computeBalance, expiryFor, maxRedeemablePoints, pointsEarned, pointsValueMinor } from "./loyaltyRules";
import { cashRoundingAdjustment, computeSale, SaleTaxInput, zatcaQrPayload } from "./saleMath";
import { localDate, ShiftActor } from "./shift.service";
import { consumeApproval, requireCover, resolveApproval, ResolvedApproval } from "./approval.service";
import { INVOICE_TYPES, SALE_STATUSES } from "../validators/sale.validator";
import type { CreateSaleInput } from "../validators/sale.validator";

type ObjectId = mongoose.Types.ObjectId;
const oid = (id: string | ObjectId) => (typeof id === "string" ? new mongoose.Types.ObjectId(id) : id);

// ==========================================
// Permissions and errors
// ==========================================

const grants = (permissions: string[], permission: string) => permissions.includes("*") || permissions.includes(permission);

async function can(actor: ShiftActor, storeId: string, permission: string) {
  return grants(await actor.permissionsAt(storeId), permission);
}

const forbidden = (code: string | null, message: string) =>
  code ? ApiError.coded(403, code, `Access Denied: ${message}`) : new ApiError(403, `Access Denied: ${message}`);

const invalid = (field: string, message: string) => ApiError.invalidField(field, message);

// ==========================================
// Views
// ==========================================

function lineView(line: ISaleLine, decimals: number, returnable: boolean) {
  const fmt = (minor: number) => formatMoney(minor, decimals);
  return {
    id: line._id,
    lineNo: line.lineNo,
    variantId: line.variantId,
    productId: line.productId,
    name: line.name,
    nameAr: line.nameAr ?? null,
    sku: line.sku ?? null,
    hsnOrSac: line.hsnOrSac ?? null,
    unit: line.unit,
    quantity: fromMilli(line.quantityMilli),
    listPrice: fmt(line.listPriceMinor),
    unitPrice: fmt(line.unitPriceMinor),
    priceOverridden: line.priceOverridden,
    grossAmount: fmt(line.grossMinor),
    lineDiscount: fmt(line.lineDiscountMinor),
    cartDiscountShare: fmt(line.cartDiscountShareMinor),
    loyaltyShare: fmt(line.loyaltyShareMinor),
    taxPreference: line.taxPreference,
    taxRate: line.taxRate ? { id: line.taxRate.id, name: line.taxRate.name, rate: line.taxRate.rate } : null,
    taxableAmount: fmt(line.taxableMinor),
    taxAmount: fmt(line.taxMinor),
    taxComponents: line.taxComponents.map((c) => ({ name: c.name, rate: c.rate, amount: fmt(c.amountMinor) })),
    total: fmt(line.totalMinor),
    stockAfter: line.stockAfterMilli === null || line.stockAfterMilli === undefined ? null : fromMilli(line.stockAfterMilli),
    note: line.note ?? null,
    returnedQuantity: fromMilli(line.returnedQuantityMilli ?? 0),
    returnable,
  };
}

/** The fields a sale shows in a list and on its receipt. */
function coreView(sale: ISale & { _id: ObjectId }, storeName: string) {
  const { decimals } = sale.currency;
  const fmt = (minor: number) => formatMoney(minor, decimals);
  const t = sale.totals;
  return {
    _id: sale._id,
    id: sale._id,
    number: sale.number,
    invoiceType: sale.invoiceType,
    status: sale.status,
    refunded: fmt(sale.refundedMinor ?? 0),
    returns: (sale.returns ?? []).map((r) => ({ id: r.id, number: r.number, kind: r.kind, amount: fmt(r.amountMinor), createdAt: r.createdAt })),
    voided: sale.voided
      ? {
          at: sale.voided.at,
          by: { id: sale.voided.by.id, name: sale.voided.by.name },
          approvedBy: sale.voided.approvedBy ? { id: sale.voided.approvedBy.id, name: sale.voided.approvedBy.name } : null,
          reason: sale.voided.reason,
          note: sale.voided.note ?? null,
          returnId: sale.voided.returnId,
        }
      : null,
    approvedBy: sale.approvedBy ? { id: sale.approvedBy.id, name: sale.approvedBy.name } : null,
    storeId: sale.storeId,
    store: { id: sale.storeId, name: storeName },
    register: { id: sale.registerId, name: sale.registerName },
    shiftId: sale.shiftId,
    cashier: { id: sale.cashierId, name: sale.cashierName },
    customer:
      sale.customerId && sale.customer
        ? {
            id: sale.customerId,
            name: sale.customer.name,
            phone: sale.customer.phone ?? null,
            taxRegistrationNumber: sale.customer.taxRegistrationNumber ?? null,
            stateCode: sale.customer.stateCode ?? null,
            buyerId: sale.customer.buyerId ?? null,
            address: sale.customer.address ?? null,
          }
        : null,
    date: sale.date,
    fiscalYear: sale.fiscalYear,
    currency: { code: sale.currency.code, decimals },
    pricesIncludeTax: sale.pricesIncludeTax,
    totals: {
      subtotal: fmt(t.subtotalMinor),
      lineDiscounts: fmt(t.lineDiscountsMinor),
      cartDiscount: fmt(t.cartDiscountMinor),
      discountTotal: fmt(t.lineDiscountsMinor + t.cartDiscountMinor),
      loyaltyValue: fmt(t.loyaltyValueMinor),
      taxableAmount: fmt(t.taxableMinor),
      taxTotal: fmt(t.taxMinor),
      taxBreakdown: sale.taxBreakdown.map((row) => ({
        name: row.name,
        rate: row.rate,
        taxableAmount: fmt(row.taxableMinor),
        amount: fmt(row.amountMinor),
      })),
      total: fmt(t.totalMinor),
      roundingAdjustment: fmt(t.roundingAdjustmentMinor),
      amountDue: fmt(t.amountDueMinor),
    },
    payments: sale.payments.map((p) => ({
      method: p.method,
      amount: fmt(p.amountMinor),
      tendered: p.tenderedMinor === null || p.tenderedMinor === undefined ? null : fmt(p.tenderedMinor),
      change: p.changeMinor === null || p.changeMinor === undefined ? null : fmt(p.changeMinor),
      reference: p.reference ?? null,
    })),
    changeDue: fmt(sale.changeDueMinor),
    loyalty: sale.loyalty
      ? {
          redeemed: sale.loyalty.redeemed,
          redeemedValue: fmt(sale.loyalty.redeemedValueMinor),
          earned: sale.loyalty.earned,
          balance: sale.loyalty.balance,
        }
      : null,
    soldAt: sale.soldAt ?? null,
    createdAt: sale.createdAt,
  };
}

/**
 * The full receipt. `returnable` is each product's `inventory.returnable` now (by product id);
 * a product not in it counts as returnable.
 */
export function saleView(
  sale: ISale & { _id: ObjectId },
  storeName: string,
  returnable: Map<string, boolean> = new Map(),
  voidable = false
) {
  const { decimals } = sale.currency;
  return {
    ...coreView(sale, storeName),
    voidable,
    seller: {
      legalName: sale.seller.legalName,
      legalNameAr: sale.seller.legalNameAr ?? null,
      taxRegistrationNumber: sale.seller.taxRegistrationNumber ?? null,
      address: sale.seller.address,
      phone: sale.seller.phone ?? null,
      email: sale.seller.email ?? null,
      headerText: sale.seller.headerText ?? null,
      footerText: sale.seller.footerText ?? null,
    },
    lines: sale.lines.map((line) => lineView(line, decimals, returnable.get(String(line.productId)) ?? true)),
    negativeStock: sale.negativeStock.map((n) => ({ variantId: n.variantId, name: n.name, stockAfter: fromMilli(n.stockAfterMilli) })),
    zatcaQr: sale.zatcaQr ?? null,
    notes: sale.notes ?? null,
  };
}

/** A sale as listed. */
export function saleSummaryView(sale: ISale & { _id: ObjectId }, storeName: string) {
  return { ...coreView(sale, storeName), lineCount: sale.lines.length };
}

// ==========================================
// Checkout
// ==========================================

interface ResolvedLine {
  variant: IProductVariant & { _id: ObjectId };
  product: IProduct & { _id: ObjectId };
  quantityMilli: number;
  listPriceMinor: number;
  unitPriceMinor: number;
  priceOverridden: boolean;
  grossMinor: number;
  lineDiscountMinor: number;
}

/** Loads the lines' variants and products; missing ones are 404, deactivated ones 409. */
async function loadVariants(organizationId: string, input: CreateSaleInput) {
  const ids = [...new Set(input.lines.map((line) => line.variantId.toLowerCase()))];
  const variants = await ProductVariant.find({ organizationId, _id: { $in: ids.map(oid) } });
  const products = await Product.find({ organizationId, _id: { $in: variants.map((v) => v.productId) } });
  const variantById = new Map(variants.map((v) => [v._id.toString(), v]));
  const productById = new Map(products.map((p) => [p._id.toString(), p]));

  const missing: ApiErrorDetail[] = [];
  const inactive: ApiErrorDetail[] = [];
  const rows = input.lines.map((line, index) => {
    const field = `lines[${index}].variantId`;
    const variant = variantById.get(line.variantId.toLowerCase());
    const product = variant ? productById.get(variant.productId.toString()) : undefined;
    if (!variant || !product) {
      missing.push({ field, code: "VARIANT_NOT_FOUND", message: `Variant '${line.variantId}' not found.` });
      return null;
    }
    if (!variant.isActive || !product.isActive) {
      const name = variantDisplayName(product, variant.attributeValues);
      inactive.push({ field, code: "PRODUCT_INACTIVE", message: `'${name}' is deactivated and cannot be sold.`, meta: { variantId: variant._id, name } });
    }
    return { variant, product };
  });
  if (missing.length) throw ApiError.coded(404, "VARIANT_NOT_FOUND", missing[0].message!, missing);
  if (inactive.length) throw ApiError.coded(409, "PRODUCT_INACTIVE", inactive[0].message!, inactive);
  return rows as { variant: (typeof variants)[number]; product: (typeof products)[number] }[];
}

/** The shift to sell on: this store's, the caller's own, open (not on a break), and the register matches. */
async function sellingShift(actor: ShiftActor, storeId: string, input: CreateSaleInput, session: mongoose.ClientSession) {
  const shift = await Shift.findOne({ _id: oid(input.shiftId), organizationId: actor.organizationId, storeId }).session(session);
  if (!shift) {
    throw ApiError.coded(404, "SHIFT_NOT_FOUND", "Shift not found.", [{ field: "shiftId", code: "SHIFT_NOT_FOUND" }]);
  }
  if (String(shift.cashierId) !== actor.userId) {
    throw forbidden("SHIFT_NOT_YOURS", "You can only sell on your own shift.");
  }
  if (!shift.isOpen) throw ApiError.coded(409, "SHIFT_CLOSED", "This shift is closed. Open a new shift to sell.");
  if (shift.status === "on_break") {
    throw ApiError.coded(409, "SHIFT_ON_BREAK", "This shift is on a break. End the break to sell.");
  }
  if (input.registerId && input.registerId.toLowerCase() !== String(shift.registerId)) {
    throw ApiError.coded(409, "SHIFT_REGISTER_MISMATCH", "This shift is on a different register.", [
      { field: "registerId", code: "SHIFT_REGISTER_MISMATCH", meta: { registerId: shift.registerId } },
    ]);
  }
  return shift;
}

/** The tax rates the standard-rated lines use. */
async function loadTaxRates(organizationId: string, products: IProduct[]) {
  const ids = [
    ...new Set(products.filter((p) => p.taxPreference === "standard" && p.taxRateId).map((p) => String(p.taxRateId))),
  ];
  // A product can only point at a rate that exists (delete claims), so every id resolves.
  const rates = ids.length
    ? await TaxRate.find({ organizationId, _id: { $in: ids.map(oid) }, isDelete: { $in: [true, false, null] } })
    : [];
  return new Map(
    rates.map((rate): [string, SaleTaxInput] => [
      rate._id.toString(),
      { id: rate._id.toString(), name: rate.name, rate: rate.rate, components: rate.components.map((c) => ({ name: c.name, rate: c.rate })) },
    ])
  );
}

/** Rings up a sale. Runs inside the Idempotency-Key transaction. */
export async function createSale(actor: ShiftActor, storeId: string, input: CreateSaleInput, session: mongoose.ClientSession) {
  const { organizationId } = actor;

  // ---- The shift and the store ----
  const shift = await sellingShift(actor, storeId, input, session);
  const [organization, store, register] = await Promise.all([
    Organization.findById(organizationId),
    Store.findOne({ _id: storeId, organizationId }),
    Register.findOne({ _id: shift.registerId, organizationId, isDelete: { $in: [true, false, null] } }).select("name"),
  ]);
  if (!organization || !store) throw new ApiError(404, "Store not found.");
  if (!store.invoicePrefix) {
    throw ApiError.coded(409, "STORE_NO_INVOICE_PREFIX", "This store has no invoice prefix yet. A manager sets one in the store settings.");
  }
  const currency = getCurrency(organization.settings.currency);
  const decimals = currency.decimals;
  const fmt = (minor: number) => formatMoney(minor, decimals);
  const sales = salesSettings(organization);
  const loyalty = loyaltySettings(organization);

  const [mayDiscount, mayOverride] = await Promise.all([
    can(actor, storeId, "sale:discount"),
    can(actor, storeId, "sale:price_override"),
  ]);

  // ---- Payment methods the organization offers ----
  input.payments.forEach((payment, index) => {
    if (!sales.paymentMethods.includes(payment.method)) {
      throw invalid(`payments[${index}].method`, `${payment.method} is not one of this organization's payment methods (${sales.paymentMethods.join(", ")}).`);
    }
  });

  // A manager's approval stands in for a missing permission; checked once, used up with the sale.
  let approval: ResolvedApproval | null = null;
  const approved = async (permission: string) => {
    if (!input.approvalToken) return false;
    approval ??= await resolveApproval(organizationId, storeId, input.approvalToken, session);
    requireCover(approval, permission);
    return true;
  };

  // ---- Lines: items, quantities, prices ----
  if (input.lines.some((line) => line.priceOverride) && !mayOverride && !(await approved("sale:price_override"))) {
    throw forbidden("PRICE_OVERRIDE_NOT_ALLOWED", "Changing a price needs sale:price_override.");
  }
  const loaded = await loadVariants(organizationId, input);
  const priceChanges: ApiErrorDetail[] = [];
  const resolved: ResolvedLine[] = input.lines.map((line, index) => {
    const { variant, product } = loaded[index];
    if (!unitAllowsDecimal(product.unit) && !Number.isInteger(line.quantity)) {
      throw invalid(`lines[${index}].quantity`, `Unit '${product.unit}' only allows whole quantities.`);
    }
    const listPriceMinor = variant.sellingPriceMinor;
    const unitPriceMinor = parseMoney(line.unitPrice, decimals, `lines[${index}].unitPrice`);
    if (!line.priceOverride && unitPriceMinor !== listPriceMinor) {
      const name = variantDisplayName(product, variant.attributeValues);
      priceChanges.push({
        field: `lines[${index}].unitPrice`,
        code: "PRICE_CHANGED",
        message: `The price of ${name} has changed to ${fmt(listPriceMinor)}.`,
        meta: { variantId: variant._id, currentPrice: fmt(listPriceMinor) },
      });
    }
    const grossMinor = multiplyMoney(unitPriceMinor, line.quantity);
    const lineDiscountMinor = line.discount === undefined ? 0 : parseMoney(line.discount, decimals, `lines[${index}].discount`);
    if (lineDiscountMinor > grossMinor) {
      throw invalid(`lines[${index}].discount`, `The discount cannot be more than the line's amount (${fmt(grossMinor)}).`);
    }
    return {
      variant,
      product,
      quantityMilli: toMilli(line.quantity),
      listPriceMinor,
      unitPriceMinor,
      priceOverridden: Boolean(line.priceOverride) && unitPriceMinor !== listPriceMinor,
      grossMinor,
      lineDiscountMinor,
    };
  });
  if (priceChanges.length) throw ApiError.coded(409, "PRICE_CHANGED", priceChanges[0].message!, priceChanges);

  // ---- Discounts ----
  const cartDiscountMinor = input.discount === undefined ? 0 : parseMoney(input.discount, decimals, "discount");
  const afterLineMinor = resolved.reduce((sum, line) => sum + line.grossMinor - line.lineDiscountMinor, 0);
  const discounted = cartDiscountMinor > 0 || resolved.some((line) => line.lineDiscountMinor > 0);
  if (discounted && !mayDiscount && !(await approved("sale:discount"))) {
    throw forbidden("DISCOUNT_NOT_ALLOWED", "You are not allowed to give discounts.");
  }
  if (cartDiscountMinor > afterLineMinor) {
    throw invalid("discount", `The discount cannot be more than the bill (${fmt(afterLineMinor)}).`);
  }
  const maxPercent = sales.maxDiscountPercent;
  if (maxPercent !== null && !mayOverride) {
    const over = (discount: number, base: number) => discount > 0 && discount * 100 > base * maxPercent;
    const lineOver = resolved.findIndex((line) => over(line.lineDiscountMinor, line.grossMinor));
    const field = lineOver >= 0 ? `lines[${lineOver}].discount` : over(cartDiscountMinor, afterLineMinor) ? "discount" : null;
    if (field && !(await approved("sale:price_override"))) {
      const message = `A discount can be at most ${maxPercent}% without a manager's override.`;
      throw ApiError.coded(409, "DISCOUNT_ABOVE_LIMIT", message, [
        { field, code: "DISCOUNT_ABOVE_LIMIT", message, meta: { maxDiscountPercent: maxPercent } },
      ]);
    }
  }
  const billMinor = afterLineMinor - cartDiscountMinor;

  // ---- Customer and invoice type ----
  const effectiveTrn = store.taxRegistrationNumber ?? organization.taxRegistrationNumber ?? null;
  let customer = null;
  if (input.customerId) {
    customer = await Customer.findOne({ _id: oid(input.customerId), organizationId }).session(session);
    if (!customer) {
      throw ApiError.coded(404, "CUSTOMER_NOT_FOUND", "Customer not found.", [{ field: "customerId", code: "CUSTOMER_NOT_FOUND" }]);
    }
    if (!customer.isActive) {
      throw ApiError.coded(409, "CUSTOMER_INACTIVE", `${customer.name} is deactivated.`, [{ field: "customerId", code: "CUSTOMER_INACTIVE" }]);
    }
  }
  let invoiceType: InvoiceType = "simplified";
  if (!effectiveTrn) invoiceType = "plain";
  else if (customer?.taxRegistrationNumber) {
    if (store.countryCode === "IN" && customer.stateCode && customer.stateCode !== (store.address?.stateCode ?? null)) {
      throw ApiError.coded(
        409,
        "CUSTOMER_GSTIN_OUT_OF_STATE",
        "The customer's GSTIN is from another state. Inter-state (IGST) invoices are not supported at the till.",
        [{ field: "customerId", code: "CUSTOMER_GSTIN_OUT_OF_STATE", meta: { customerStateCode: customer.stateCode } }]
      );
    }
    invoiceType = "full";
  }

  // ---- Loyalty: points to use ----
  const now = new Date();
  const redeemPoints = input.loyalty?.redeemPoints ?? 0;
  if (redeemPoints > 0) {
    if (!customer) {
      throw ApiError.coded(400, "LOYALTY_NEEDS_CUSTOMER", "Attach a customer to use loyalty points.", [
        { field: "loyalty.redeemPoints", code: "LOYALTY_NEEDS_CUSTOMER" },
      ]);
    }
    if (!loyalty.enabled) {
      throw ApiError.coded(409, "LOYALTY_DISABLED", "The loyalty programme is turned off.", [
        { field: "loyalty.redeemPoints", code: "LOYALTY_DISABLED" },
      ]);
    }
  }

  // Every sale to a customer writes it (saleCount), so concurrent sales using the same points
  // conflict here and the loser re-reads the ledger below on its retry.
  if (customer) {
    await Customer.updateOne({ _id: customer._id, organizationId }, { $inc: { saleCount: 1 } }, { session });
  }
  const tracksLoyalty = Boolean(customer) && loyalty.enabled;
  const ledger = tracksLoyalty
    ? await LoyaltyLedgerEntry.find({ organizationId, customerId: customer!._id }).sort({ at: 1, _id: 1 }).session(session).lean()
    : [];
  if (redeemPoints > 0) {
    const { balance } = computeBalance(ledger, now);
    if (balance < loyalty.minRedeemPoints || balance <= 0) {
      throw ApiError.coded(400, "LOYALTY_BELOW_MINIMUM", `Points can be used from ${loyalty.minRedeemPoints} points; the balance is ${balance}.`, [
        { field: "loyalty.redeemPoints", code: "LOYALTY_BELOW_MINIMUM", meta: { balance, minRedeemPoints: loyalty.minRedeemPoints } },
      ]);
    }
    const maxPoints = maxRedeemablePoints(balance, billMinor, loyalty);
    if (redeemPoints > maxPoints) {
      throw ApiError.coded(400, "LOYALTY_OVER_LIMIT", `At most ${maxPoints} points can be used on this bill.`, [
        { field: "loyalty.redeemPoints", code: "LOYALTY_OVER_LIMIT", meta: { maxPoints } },
      ]);
    }
  }
  const loyaltyValueMinor = pointsValueMinor(redeemPoints, loyalty);

  // ---- Figures ----
  const plain = invoiceType === "plain";
  const taxRates = plain ? new Map<string, SaleTaxInput>() : await loadTaxRates(organizationId, resolved.map((r) => r.product));
  const math = computeSale({
    lines: resolved.map((line) => ({
      grossMinor: line.grossMinor,
      lineDiscountMinor: line.lineDiscountMinor,
      tax:
        !plain && line.product.taxPreference === "standard" && line.product.taxRateId
          ? (taxRates.get(String(line.product.taxRateId)) ?? null)
          : null,
    })),
    cartDiscountMinor,
    loyaltyValueMinor,
    pricesIncludeTax: sales.pricesIncludeTax,
  });

  // ---- Payments ----
  const payments = input.payments.map((payment, index) => ({
    method: payment.method,
    amountMinor: parseMoney(payment.amount, decimals, `payments[${index}].amount`),
    tenderedMinor: payment.tendered === undefined ? null : parseMoney(payment.tendered, decimals, `payments[${index}].tendered`),
    reference: payment.reference ?? null,
  }));
  const hasCash = payments.some((p) => p.method === "cash");
  const nonCashMinor = payments.filter((p) => p.method !== "cash").reduce((sum, p) => sum + p.amountMinor, 0);
  const stepMinor = sales.cashRounding ? parseMoney(sales.cashRounding, decimals, "cashRounding") : null;
  const roundingAdjustmentMinor = cashRoundingAdjustment(math.totalMinor, nonCashMinor, hasCash, stepMinor);
  const amountDueMinor = math.totalMinor + roundingAdjustmentMinor;
  const paidMinor = payments.reduce((sum, p) => sum + p.amountMinor, 0);
  if (paidMinor !== amountDueMinor) {
    throw ApiError.coded(400, "PAYMENT_TOTAL_MISMATCH", `Payments add up to ${fmt(paidMinor)}, but ${fmt(amountDueMinor)} is due.`, [
      { field: "payments", code: "PAYMENT_TOTAL_MISMATCH", meta: { amountDue: fmt(amountDueMinor) } },
    ]);
  }
  const savedPayments = payments.map((p) => {
    const cash = p.method === "cash";
    const tenderedMinor = cash ? (p.tenderedMinor ?? p.amountMinor) : null;
    return { ...p, tenderedMinor, changeMinor: cash ? tenderedMinor! - p.amountMinor : null };
  });
  const changeDueMinor = savedPayments.reduce((sum, p) => sum + (p.changeMinor ?? 0), 0);

  // ---- Writes ----
  const saleId = new mongoose.Types.ObjectId();
  const fiscalYear = fiscalYearOf(now, sales.fiscalYearStartMonth, store.timezone);
  const seq = await nextDocumentNumber({ organizationId, type: "sale_invoice", storeId, fiscalYear }, session);
  const number = formatSaleNumber(store.invoicePrefix, fiscalYear, seq, "invoice");

  // Claims every variant, so a concurrent product or variant delete cannot succeed alongside.
  const gone = await claimVariants(organizationId, resolved.map((line) => line.variant._id), session);
  if (gone.length) {
    const index = resolved.findIndex((line) => gone.some((id) => id.equals(line.variant._id)));
    throw ApiError.coded(404, "VARIANT_NOT_FOUND", "Variant not found.", [{ field: `lines[${index}].variantId`, code: "VARIANT_NOT_FOUND" }]);
  }

  const orgId = oid(organizationId);
  const storeOid = oid(storeId);
  const stockAfter: (number | null)[] = [];
  // What each line cost: the store's average, else the item's cost price, else not known.
  const lineCosts: (number | null)[] = [];
  for (const line of resolved) {
    const { costPriceMinor } = line.variant;
    const listedCost = costPriceMinor === null || costPriceMinor === undefined ? null : multiplyMoney(costPriceMinor, fromMilli(line.quantityMilli));
    const tracked = line.product.type === "goods" && line.product.inventory.trackInventory;
    if (!tracked) {
      stockAfter.push(null);
      lineCosts.push(listedCost);
      continue;
    }
    const before = await readLevel(session, orgId, storeOid, line.variant._id);
    const applied = await applyMovement(session, {
      organizationId: orgId,
      storeId: storeOid,
      variantId: line.variant._id,
      productId: line.product._id,
      type: "sale",
      before,
      quantityMilli: -line.quantityMilli,
      source: { type: "sale", id: saleId, number },
      createdBy: oid(actor.userId),
      at: now,
    });
    stockAfter.push(applied.after.quantityMilli);
    // An average of 0 means the stock was never given a cost, not that it was free.
    lineCosts.push(applied.unitCostMinor > 0 || applied.valueChangeMinor !== 0 ? Math.abs(applied.valueChangeMinor) : listedCost);
  }
  // The last line of each variant holds its final level.
  const finalLevel = new Map<string, { name: string; milli: number; variantId: ObjectId }>();
  resolved.forEach((line, index) => {
    if (stockAfter[index] === null) return;
    finalLevel.set(line.variant._id.toString(), {
      variantId: line.variant._id,
      name: variantDisplayName(line.product, line.variant.attributeValues),
      milli: stockAfter[index]!,
    });
  });
  let approvedBy: { id: ObjectId; name: string } | null = null;
  if (approval) {
    await consumeApproval(organizationId, approval, `sale:${saleId}`, session);
    approvedBy = (approval as ResolvedApproval).approvedBy;
  }

  const negativeStock = [...finalLevel.values()]
    .filter((level) => level.milli < 0)
    .map((level) => ({ variantId: level.variantId, name: level.name, stockAfterMilli: level.milli }));

  // Shift figures: conditional on the shift still selling (a close in between aborts the sale).
  const byMethod: Record<string, number> = {};
  for (const p of savedPayments) byMethod[`salesByMethodMinor.${p.method}`] = (byMethod[`salesByMethodMinor.${p.method}`] ?? 0) + p.amountMinor;
  const cashKeptMinor = savedPayments.filter((p) => p.method === "cash").reduce((sum, p) => sum + p.amountMinor, 0);
  const shiftUpdate = await Shift.updateOne(
    { _id: shift._id, organizationId, storeId, status: "open" },
    { $inc: { transactionCount: 1, totalSalesMinor: math.totalMinor, salesCashMinor: cashKeptMinor, ...byMethod } },
    { session }
  );
  if (shiftUpdate.matchedCount !== 1) throw ApiError.coded(409, "SHIFT_CLOSED", "This shift is closed. Open a new shift to sell.");

  // Loyalty rows: redeem, then earn on what is paid for the goods.
  let loyaltySnapshot: ISale["loyalty"] = null;
  if (tracksLoyalty) {
    const earned = pointsEarned(math.totalMinor, loyalty);
    const rows = [];
    const base = { organizationId, customerId: customer!._id, saleId, storeId: storeOid, actorUserId: oid(actor.userId), actorName: actor.name };
    if (redeemPoints > 0) {
      rows.push({ ...base, type: "redeem", points: -redeemPoints, at: now, expiresAt: null, sourceKey: `sale:${saleId}:redeem` });
    }
    if (earned > 0) {
      rows.push({ ...base, type: "earn", points: earned, at: now, expiresAt: expiryFor(now, loyalty.expiryMonths), sourceKey: `sale:${saleId}:earn` });
    }
    if (rows.length) await LoyaltyLedgerEntry.create(rows, { session, ordered: true });
    const after = [...ledger, ...rows.map((row) => ({ points: row.points, at: row.at, expiresAt: row.expiresAt }))];
    loyaltySnapshot = {
      redeemed: redeemPoints,
      redeemedValueMinor: loyaltyValueMinor,
      earned,
      balance: computeBalance(after, now).balance,
    };
  }

  const sellerName = store.legalName ?? organization.legalName ?? organization.name;
  const zatcaQr =
    store.countryCode === "SA" && effectiveTrn
      ? zatcaQrPayload({ sellerName, vatNumber: effectiveTrn, timestamp: now, total: fmt(math.totalMinor), vatTotal: fmt(math.taxMinor) })
      : null;

  const lines = resolved.map((line, index) => {
    const figures = math.lines[index];
    const tax =
      !plain && line.product.taxPreference === "standard" && line.product.taxRateId ? taxRates.get(String(line.product.taxRateId)) : undefined;
    return {
      lineNo: index + 1,
      variantId: line.variant._id,
      productId: line.product._id,
      name: variantDisplayName(line.product, line.variant.attributeValues),
      nameAr: line.product.nameAr ?? null,
      sku: line.variant.sku ?? null,
      hsnOrSac: line.product.hsnOrSac ?? null,
      unit: line.product.unit,
      quantityMilli: line.quantityMilli,
      listPriceMinor: line.listPriceMinor,
      unitPriceMinor: line.unitPriceMinor,
      priceOverridden: line.priceOverridden,
      grossMinor: figures.grossMinor,
      lineDiscountMinor: figures.lineDiscountMinor,
      cartDiscountShareMinor: figures.cartDiscountShareMinor,
      loyaltyShareMinor: figures.loyaltyShareMinor,
      taxPreference: line.product.taxPreference,
      taxRate: tax ? { id: oid(tax.id), name: tax.name, rate: tax.rate } : null,
      taxableMinor: figures.taxableMinor,
      taxMinor: figures.taxMinor,
      taxComponents: figures.components,
      totalMinor: figures.totalMinor,
      costMinor: lineCosts[index],
      stockAfterMilli: stockAfter[index],
      note: input.lines[index].note ?? null,
    };
  });

  const [sale] = await Sale.create(
    [
      {
        _id: saleId,
        organizationId,
        storeId,
        number,
        invoiceType,
        status: "completed",
        registerId: shift.registerId,
        registerName: register?.name ?? "",
        shiftId: shift._id,
        cashierId: shift.cashierId,
        cashierName: shift.cashierName,
        customerId: customer?._id ?? null,
        customer: customer
          ? {
              name: customer.name,
              phone: customer.phone ?? null,
              taxRegistrationNumber: customer.taxRegistrationNumber ?? null,
              stateCode: customer.stateCode ?? null,
              buyerId: customer.buyerId ? { scheme: customer.buyerId.scheme, value: customer.buyerId.value } : null,
              address: customer.address ? JSON.parse(JSON.stringify(customer.address)) : null,
            }
          : null,
        date: localDate(now, store.timezone),
        fiscalYear,
        currency: { code: currency.code, decimals },
        pricesIncludeTax: sales.pricesIncludeTax,
        seller: {
          legalName: sellerName,
          legalNameAr: store.legalNameAr ?? organization.legalNameAr ?? null,
          taxRegistrationNumber: effectiveTrn,
          address: JSON.parse(JSON.stringify(store.address ?? {})),
          phone: store.phone ?? null,
          email: store.email ?? null,
          headerText: store.receipt?.headerText ?? null,
          footerText: store.receipt?.footerText ?? null,
        },
        lines,
        totals: {
          subtotalMinor: math.subtotalMinor,
          lineDiscountsMinor: math.lineDiscountsMinor,
          cartDiscountMinor: math.cartDiscountMinor,
          loyaltyValueMinor: math.loyaltyValueMinor,
          taxableMinor: math.taxableMinor,
          taxMinor: math.taxMinor,
          totalMinor: math.totalMinor,
          roundingAdjustmentMinor,
          amountDueMinor,
        },
        taxBreakdown: math.taxBreakdown,
        payments: savedPayments,
        changeDueMinor,
        loyalty: loyaltySnapshot,
        negativeStock,
        zatcaQr,
        soldAt: input.soldAt ? new Date(input.soldAt) : null,
        notes: input.notes ?? null,
        approvedBy,
      },
    ],
    { session }
  );

  // The customer's spend and last visit (saleCount went up above, before the loyalty read).
  if (customer) {
    await Customer.updateOne(
      { _id: customer._id, organizationId },
      { $inc: { totalSpentMinor: amountDueMinor }, $max: { lastSaleAt: sale.createdAt ?? now } },
      { session }
    );
  }

  logger.info(
    `Sale ${number}: total ${math.totalMinor} lines=${lines.length} shift=${shift._id} store=${storeId} org=${organizationId} by user=${actor.userId}`
  );
  const returnable = new Map(resolved.map((line) => [String(line.product._id), line.product.inventory?.returnable !== false]));
  // Just rung up by this cashier on their own open shift, with no returns: voidable.
  return { sale: saleView(sale.toObject() as ISale & { _id: ObjectId }, store.name, returnable, true) };
}

// ==========================================
// Reads
// ==========================================

/**
 * Whether the caller can void this sale now (4d-3): the checks POST .../void makes, except the
 * permission, which a manager's approval stands in for. A shift on a break still counts as open:
 * the void goes through once the break ends.
 */
async function isVoidable(actor: ShiftActor, sale: SaleDocument) {
  if (sale.status !== "completed" || (sale.returns ?? []).length > 0) return false;
  if (String(sale.cashierId) !== actor.userId) return false;
  const shift = await Shift.findOne({ _id: sale.shiftId, organizationId: actor.organizationId, storeId: sale.storeId })
    .select("isOpen")
    .lean<{ isOpen: boolean }>();
  return Boolean(shift?.isOpen);
}

/** One sale (reprint): `sale:read` at the store, or the cashier whose shift it was. */
export async function getSale(actor: ShiftActor, storeId: string, saleId: string) {
  if (!mongoose.isValidObjectId(saleId)) throw invalid("saleId", "saleId must be a 24-character hex id.");
  const sale: SaleDocument | null = await Sale.findOne({ _id: oid(saleId), organizationId: actor.organizationId, storeId });
  if (!sale) throw ApiError.coded(404, "SALE_NOT_FOUND", "Sale not found.");
  const own = String(sale.cashierId) === actor.userId && (await can(actor, storeId, "sale:create"));
  if (!own && !(await can(actor, storeId, "sale:read"))) {
    throw forbidden(null, "Viewing another cashier's sale needs sale:read at this store.");
  }
  const store = await Store.findOne({ _id: storeId, organizationId: actor.organizationId, isDelete: { $in: [true, false, null] } }).select("name");
  const products = await Product.find({ organizationId: actor.organizationId, _id: { $in: sale.lines.map((line) => line.productId) } })
    .select("inventory")
    .lean<{ _id: ObjectId; inventory?: { returnable?: boolean } }[]>();
  const returnable = new Map(products.map((p) => [String(p._id), p.inventory?.returnable !== false]));
  return { sale: saleView(sale.toObject() as ISale & { _id: ObjectId }, store?.name ?? "", returnable, await isVoidable(actor, sale)) };
}

// ==========================================
// Lists (4c-2)
// ==========================================

export interface ListSalesQuery {
  status?: string;
  invoiceType?: string;
  shiftId?: string;
  registerId?: string;
  cashierId?: string;
  customerId?: string;
  variantId?: string;
  paymentMethod?: string;
  q?: string;
  minAmount?: string;
  maxAmount?: string;
  from?: string;
  to?: string;
  page?: number;
  limit?: number;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Validates the filters into a Mongo filter (without the store / visibility part). */
function saleFilters(query: ListSalesQuery, seesAll: boolean, decimals: number) {
  const filter: Record<string, unknown> = {};
  if (query.status !== undefined) {
    const statuses = query.status.split(",").map((s) => s.trim()).filter(Boolean);
    const bad = statuses.find((s) => !(SALE_STATUSES as readonly string[]).includes(s));
    if (bad || statuses.length === 0) throw invalid("status", `status must be one or more of: ${SALE_STATUSES.join(", ")}.`);
    filter.status = { $in: statuses };
  }
  if (query.invoiceType !== undefined) {
    if (!(INVOICE_TYPES as readonly string[]).includes(query.invoiceType)) {
      throw invalid("invoiceType", `invoiceType must be one of: ${INVOICE_TYPES.join(", ")}.`);
    }
    filter.invoiceType = query.invoiceType;
  }
  const ids = [
    ["shiftId", "shiftId"],
    ["registerId", "registerId"],
    ["cashierId", "cashierId"],
    ["customerId", "customerId"],
    ["variantId", "lines.variantId"],
  ] as const;
  for (const [field, path] of ids) {
    const value = query[field];
    if (value === undefined) continue;
    if (!mongoose.isValidObjectId(value) || !/^[0-9a-fA-F]{24}$/.test(value)) {
      throw invalid(field, `${field} must be a 24-character hex id.`);
    }
    // Without sale:read the list is already only the caller's own; cashierId is ignored.
    if (field === "cashierId" && !seesAll) continue;
    filter[path] = oid(value.toLowerCase());
  }
  if (query.paymentMethod !== undefined) {
    if (!(SALE_PAYMENT_METHODS as readonly string[]).includes(query.paymentMethod)) {
      throw invalid("paymentMethod", `paymentMethod must be one of: ${SALE_PAYMENT_METHODS.join(", ")}.`);
    }
    filter["payments.method"] = query.paymentMethod;
  }
  // On amountDue (what the customer paid), inclusive at both ends.
  const amount: Record<string, number> = {};
  for (const [field, op] of [["minAmount", "$gte"], ["maxAmount", "$lte"]] as const) {
    const value = query[field];
    if (value === undefined) continue;
    amount[op] = parseMoney(value, decimals, field);
  }
  if (amount.$gte !== undefined && amount.$lte !== undefined && amount.$gte > amount.$lte) {
    throw invalid("maxAmount", "maxAmount must not be less than minAmount.");
  }
  if (Object.keys(amount).length) filter["totals.amountDueMinor"] = amount;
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
      { "customer.name": pattern },
      { "customer.phone": pattern },
      { "lines.name": pattern },
      { "lines.sku": pattern },
    ];
  }
  return filter;
}

interface SummaryRow {
  totals: { count: number; amountDueMinor: number; refundedMinor: number }[];
  methods: { _id: string; amountMinor: number }[];
}

/**
 * Figures for every sale the filter matches, not one page: count, revenue (sum of `amountDue`,
 * so it equals the sum of the payments), average and money by payment method, and `refunds`: the
 * money given back on those sales (their `refunded`, 4d).
 */
async function summaryOfSales(filter: Record<string, unknown>, decimals: number) {
  // aggregate does not cast, and organizationId arrives as a string.
  const match = { ...filter, organizationId: oid(String(filter.organizationId)) };
  const [row] = await Sale.aggregate<SummaryRow>([
    { $match: match },
    {
      $facet: {
        totals: [
          {
            $group: {
              _id: null,
              count: { $sum: 1 },
              amountDueMinor: { $sum: "$totals.amountDueMinor" },
              refundedMinor: { $sum: { $ifNull: ["$refundedMinor", 0] } },
            },
          },
        ],
        methods: [{ $unwind: "$payments" }, { $group: { _id: "$payments.method", amountMinor: { $sum: "$payments.amountMinor" } } }],
      },
    },
  ]);
  const count = row?.totals[0]?.count ?? 0;
  const revenueMinor = row?.totals[0]?.amountDueMinor ?? 0;
  const byMethodMinor = new Map((row?.methods ?? []).map((m) => [m._id, m.amountMinor]));
  const fmt = (minor: number) => formatMoney(minor, decimals);
  return {
    count,
    revenue: fmt(revenueMinor),
    average: fmt(count ? Math.round(revenueMinor / count) : 0),
    refunds: fmt(row?.totals[0]?.refundedMinor ?? 0),
    byMethod: Object.fromEntries(SALE_PAYMENT_METHODS.map((method) => [method, fmt(byMethodMinor.get(method) ?? 0)])),
  };
}

async function pageOfSales(filter: Record<string, unknown>, query: ListSalesQuery, decimals: number) {
  const { page, limit, skip } = resolvePaging(query);
  const [sales, total, summary] = await Promise.all([
    Sale.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit).lean<(ISale & { _id: ObjectId })[]>(),
    Sale.countDocuments(filter),
    summaryOfSales(filter, decimals),
  ]);
  const storeIds = [...new Set(sales.map((sale) => String(sale.storeId)))];
  const stores = storeIds.length
    ? await Store.find({ _id: { $in: storeIds.map(oid) }, isDelete: { $in: [true, false, null] } })
        .select("name")
        .lean<{ _id: ObjectId; name: string }[]>()
    : [];
  const names = new Map(stores.map((store) => [String(store._id), store.name]));
  return {
    sales: sales.map((sale) => saleSummaryView(sale, names.get(String(sale.storeId)) ?? "")),
    summary,
    pagination: buildPaginationMeta(page, limit, total),
  };
}

/** The organization's currency decimals: money filters and the summary are in it. */
async function organizationDecimals(organizationId: string) {
  return getCurrency(await getOrganizationCurrency(organizationId)).decimals;
}

/** A store's sales: all of them with `sale:read`, the caller's own with only `sale:create`. */
export async function listStoreSales(actor: ShiftActor, storeId: string, query: ListSalesQuery) {
  const seesAll = await can(actor, storeId, "sale:read");
  if (!seesAll && !(await can(actor, storeId, "sale:create"))) {
    throw forbidden(null, "Listing sales needs sale:create or sale:read at this store.");
  }
  const decimals = await organizationDecimals(actor.organizationId);
  const filter: Record<string, unknown> = {
    ...saleFilters(query, seesAll, decimals),
    organizationId: actor.organizationId,
    storeId: oid(storeId),
  };
  if (!seesAll) filter.cashierId = oid(actor.userId);
  return pageOfSales(filter, query, decimals);
}

/**
 * Sales across every store the caller can access ("All stores"): everything where they hold
 * `sale:read`, their own where they hold only `sale:create`. A `storeId` narrows to that store
 * (the route has already checked access to it).
 */
export async function listOrganizationSales(actor: ShiftActor, query: ListSalesQuery & { storeId?: string }) {
  if (query.storeId) return listStoreSales(actor, query.storeId.toLowerCase(), query);

  const [reads, sells] = await Promise.all([
    storesWithPermission(actor.user, "sale:read"),
    storesWithPermission(actor.user, "sale:create"),
  ]);
  const own = oid(actor.userId);
  const visibility: Record<string, unknown>[] = [];
  if (reads !== "all") {
    if (reads.size) visibility.push({ storeId: { $in: [...reads].map(oid) } });
    if (sells === "all") visibility.push({ cashierId: own });
    else if (sells.size) visibility.push({ storeId: { $in: [...sells].map(oid) }, cashierId: own });
    if (visibility.length === 0) throw forbidden(null, "Listing sales needs sale:create or sale:read.");
  }
  // Filters AND with visibility, so they never widen it; q's own $or goes under $and.
  const decimals = await organizationDecimals(actor.organizationId);
  const filters = saleFilters(query, true, decimals);
  const filter: Record<string, unknown> = { organizationId: actor.organizationId };
  const and: Record<string, unknown>[] = [filters];
  if (visibility.length) and.push({ $or: visibility });
  filter.$and = and;
  return runOrganizationWide(() => pageOfSales(filter, query, decimals));
}
