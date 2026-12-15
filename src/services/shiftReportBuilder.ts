/**
 * Purpose: Builds a shift's close report. Called only by closeShift (shift.service), in two steps:
 *
 * 1. prepareShiftReport, before the close transaction: what selling on this shift cannot change
 *    (the week-earlier shift, the shift's place in the day, names) and the store's stock and
 *    purchase-order alerts. Keeping the stock scan out of the transaction keeps the close short.
 * 2. createShiftReport, inside it: sums the shift's sales and returns and writes the report. Every
 *    sale and return also writes the shift document, so one racing the close makes the transaction
 *    retry: the sums always equal the closed shift's own totals.
 */

import mongoose from "mongoose";
import { IShift, Shift } from "../models/shift.model";
import { Sale } from "../models/sale.model";
import { SaleReturn } from "../models/saleReturn.model";
import { Register } from "../models/register.model";
import { StockLevel } from "../models/stockLevel.model";
import { Product } from "../models/product.model";
import { ProductVariant, variantDisplayName } from "../models/productVariant.model";
import { PurchaseOrder } from "../models/purchaseOrder.model";
import {
  IReportLatePurchaseOrder,
  IReportStockItem,
  IReportStoreAlerts,
  IReportTopItem,
  IShiftReport,
  MethodAmounts,
  ShiftReport,
} from "../models/shiftReport.model";
import { getCurrency, SALE_PAYMENT_METHODS, SalePaymentMethod } from "../config/currencies.config";
import { ON_ORDER_PURCHASE_ORDER_STATUSES } from "../validators/purchaseOrder.validator";
import {
  SHIFT_REPORT_ALERT_ITEMS,
  SHIFT_REPORT_COMPARE_WINDOW_MINUTES,
  SHIFT_REPORT_TOP_ITEMS,
} from "../validators/shiftReport.validator";
import { getOrganizationCurrency } from "./organization.service";
import { ReportFigures, shiftReportText } from "./shiftReportText";

type ObjectId = mongoose.Types.ObjectId;
type ShiftRecord = IShift & { _id: ObjectId };

const oid = (value: unknown) => new mongoose.Types.ObjectId(String(value));

const DAY = 24 * 60 * 60 * 1000;
const dayNumber = (date: string) => Date.parse(`${date}T00:00:00Z`) / DAY;

/** A calendar date moved by whole days. */
const moveDate = (date: string, days: number) => new Date((dayNumber(date) + days) * DAY).toISOString().slice(0, 10);

// ==========================================
// Before the transaction
// ==========================================

export interface ReportContext {
  reportId: ObjectId;
  store: { name: string; timezone: string };
  registerName: string;
  currency: { code: string; decimals: number };
  sequence: number;
  weekEarlier: { shiftId: ObjectId; date: string; netSalesMinor: number } | null;
  storeAlerts: IReportStoreAlerts;
}

/**
 * The closed shift of the same register, opened on the same weekday a week earlier, nearest the
 * same time of day and within the window.
 */
async function findWeekEarlier(shift: ShiftRecord): Promise<ReportContext["weekEarlier"]> {
  const target = shift.openedAt.getTime() - 7 * DAY;
  const window = SHIFT_REPORT_COMPARE_WINDOW_MINUTES * 60_000;
  const candidates = await Shift.find({
    organizationId: shift.organizationId,
    storeId: shift.storeId,
    registerId: shift.registerId,
    date: moveDate(shift.date, -7),
    isOpen: false,
    openedAt: { $gte: new Date(target - window), $lte: new Date(target + window) },
  })
    .select("openedAt date totalSalesMinor totalRefundsMinor")
    .sort({ openedAt: 1, _id: 1 })
    .lean<ShiftRecord[]>();
  if (candidates.length === 0) return null;
  const distance = (candidate: ShiftRecord) => Math.abs(candidate.openedAt.getTime() - target);
  const nearest = candidates.reduce((best, candidate) => (distance(candidate) < distance(best) ? candidate : best));
  return { shiftId: nearest._id, date: nearest.date, netSalesMinor: nearest.totalSalesMinor - nearest.totalRefundsMinor };
}

interface AlertRow {
  _id: ObjectId;
  sku: string | null;
  attributeValues: Record<string, string>;
  reorderPoint: number | null;
  quantityMilli: number;
  product: { name: string; attributes?: { name: string }[] };
}

/**
 * Items out of stock, and items low but not out. Driven from the store's stock levels, so an item
 * this store has never stocked is not reported as having run out.
 */
async function stockAlerts(organizationId: ObjectId, storeId: ObjectId) {
  const reorderMilli = { $round: [{ $multiply: ["$variant.reorderPoint", 1000] }, 0] };
  const top = (sort: Record<string, 1 | -1>) => [
    { $sort: { ...sort, "product.nameKey": 1 as const, variantId: 1 as const } },
    { $limit: SHIFT_REPORT_ALERT_ITEMS },
    {
      $project: {
        _id: "$variantId",
        sku: "$variant.sku",
        attributeValues: "$variant.attributeValues",
        reorderPoint: "$variant.reorderPoint",
        quantityMilli: 1,
        product: { name: "$product.name", attributes: "$product.attributes" },
      },
    },
  ];
  const isOut = { quantityMilli: { $lte: 0 } };
  const isLow = {
    quantityMilli: { $gt: 0 },
    "variant.reorderPoint": { $ne: null },
    $expr: { $lte: ["$quantityMilli", reorderMilli] },
  };

  const [result] = await StockLevel.aggregate<{
    out: AlertRow[];
    outCount: { count: number }[];
    low: AlertRow[];
    lowCount: { count: number }[];
  }>([
    { $match: { organizationId, storeId } },
    { $project: { variantId: 1, productId: 1, quantityMilli: 1 } },
    // Joined on _id, so the joins cannot reach another tenant's catalog.
    { $lookup: { from: ProductVariant.collection.name, localField: "variantId", foreignField: "_id", as: "variant" } },
    { $unwind: "$variant" },
    // Most items are neither out nor low: drop them before joining products.
    { $match: { "variant.isActive": true, "variant.isDelete": { $ne: true }, $or: [isOut, isLow] } },
    { $lookup: { from: Product.collection.name, localField: "productId", foreignField: "_id", as: "product" } },
    { $unwind: "$product" },
    {
      $match: {
        "product.isActive": true,
        "product.isDelete": { $ne: true },
        "product.type": "goods",
        "product.inventory.trackInventory": true,
      },
    },
    {
      $facet: {
        out: [{ $match: isOut }, ...top({ quantityMilli: 1 })],
        outCount: [{ $match: isOut }, { $count: "count" }],
        low: [{ $match: isLow }, { $addFields: { below: { $subtract: [reorderMilli, "$quantityMilli"] } } }, ...top({ below: -1 })],
        lowCount: [{ $match: isLow }, { $count: "count" }],
      },
    },
  ]);

  const item = (alert: AlertRow): IReportStockItem => ({
    variantId: alert._id,
    name: variantDisplayName(alert.product, alert.attributeValues),
    sku: alert.sku ?? null,
    quantityMilli: alert.quantityMilli,
    reorderPoint: alert.reorderPoint ?? null,
  });
  return {
    outOfStock: { count: result?.outCount[0]?.count ?? 0, items: (result?.out ?? []).map(item) },
    belowReorderPoint: { count: result?.lowCount[0]?.count ?? 0, items: (result?.low ?? []).map(item) },
  };
}

/** Purchase orders still expecting goods past their expected date, the most overdue first. */
async function latePurchaseOrders(organizationId: ObjectId, storeId: ObjectId, date: string) {
  const filter = {
    organizationId,
    storeId,
    status: { $in: [...ON_ORDER_PURCHASE_ORDER_STATUSES] },
    expectedDate: { $ne: null, $lt: date },
  };
  const [count, orders] = await Promise.all([
    PurchaseOrder.countDocuments(filter),
    PurchaseOrder.find(filter)
      .select("number vendorId vendorSnapshot expectedDate")
      .sort({ expectedDate: 1, sequence: 1 })
      .limit(SHIFT_REPORT_ALERT_ITEMS),
  ]);
  const items = orders.map(
    (po): IReportLatePurchaseOrder => ({
      id: po._id,
      number: po.number,
      vendor: { id: po.vendorId, name: po.vendorSnapshot?.name ?? "" },
      expectedDate: po.expectedDate!,
      daysLate: dayNumber(date) - dayNumber(po.expectedDate!),
    })
  );
  return { count, items };
}

export async function prepareShiftReport(
  shift: ShiftRecord,
  store: { name: string; timezone: string }
): Promise<ReportContext> {
  const { organizationId, storeId } = shift;
  const [currencyCode, register, openedBefore, weekEarlier, stock, late] = await Promise.all([
    getOrganizationCurrency(String(organizationId)),
    Register.findOne({ _id: shift.registerId, organizationId, storeId, isDelete: { $in: [true, false, null] } }).select("name"),
    Shift.countDocuments({ organizationId, storeId, date: shift.date, openedAt: { $lt: shift.openedAt } }),
    findWeekEarlier(shift),
    stockAlerts(oid(organizationId), oid(storeId)),
    latePurchaseOrders(oid(organizationId), oid(storeId), shift.date),
  ]);
  const { code, decimals } = getCurrency(currencyCode);
  return {
    reportId: new mongoose.Types.ObjectId(),
    store: { name: store.name, timezone: store.timezone },
    registerName: register?.name ?? "Register",
    currency: { code, decimals },
    sequence: openedBefore + 1,
    weekEarlier,
    storeAlerts: { ...stock, latePurchaseOrders: late },
  };
}

// ==========================================
// Inside the transaction
// ==========================================

type MethodRow = { _id: SalePaymentMethod; amount: number };

const perMethod = (amountOf: (method: SalePaymentMethod) => number) =>
  Object.fromEntries(SALE_PAYMENT_METHODS.map((method) => [method, amountOf(method)])) as MethodAmounts;

const methodAmounts = (rows: MethodRow[]) => perMethod((method) => rows.find((row) => row._id === method)?.amount ?? 0);

/** The sales rung on the shift, voided ones included. */
async function sumSales(shift: ShiftRecord, session: mongoose.ClientSession) {
  const [result] = await Sale.aggregate<{
    totals: { count: number; total: number; discounts: number; tax: number }[];
    byMethod: MethodRow[];
    topItems: (Omit<IReportTopItem, "variantId"> & { _id: ObjectId })[];
  }>([
    { $match: { organizationId: oid(shift.organizationId), storeId: oid(shift.storeId), shiftId: shift._id } },
    {
      $facet: {
        totals: [
          {
            $group: {
              _id: null,
              count: { $sum: 1 },
              total: { $sum: "$totals.totalMinor" },
              discounts: { $sum: { $add: ["$totals.lineDiscountsMinor", "$totals.cartDiscountMinor"] } },
              tax: { $sum: "$totals.taxMinor" },
            },
          },
        ],
        byMethod: [{ $unwind: "$payments" }, { $group: { _id: "$payments.method", amount: { $sum: "$payments.amountMinor" } } }],
        topItems: [
          { $unwind: "$lines" },
          {
            $group: {
              _id: "$lines.variantId",
              productId: { $first: "$lines.productId" },
              name: { $first: "$lines.name" },
              sku: { $first: "$lines.sku" },
              quantityMilli: { $sum: "$lines.quantityMilli" },
              totalMinor: { $sum: "$lines.totalMinor" },
            },
          },
          { $sort: { quantityMilli: -1, totalMinor: -1, _id: 1 } },
          { $limit: SHIFT_REPORT_TOP_ITEMS },
        ],
      },
    },
  ]).session(session);

  const totals = result.totals[0] ?? { count: 0, total: 0, discounts: 0, tax: 0 };
  return {
    sales: {
      count: totals.count,
      totalMinor: totals.total,
      averageBillMinor: totals.count === 0 ? 0 : Math.round(totals.total / totals.count),
      discountsMinor: totals.discounts,
      taxMinor: totals.tax,
      byMethodMinor: methodAmounts(result.byMethod),
    },
    topItems: result.topItems.map(({ _id, ...item }): IReportTopItem => ({ variantId: _id, ...item, sku: item.sku ?? null })),
  };
}

/** The returns and voids processed on the shift, whatever shift their sale was on. */
async function sumRefunds(shift: ShiftRecord, session: mongoose.ClientSession): Promise<IShiftReport["refunds"]> {
  const [result] = await SaleReturn.aggregate<{
    kinds: { _id: "return" | "void"; count: number; total: number }[];
    byMethod: MethodRow[];
  }>([
    { $match: { organizationId: oid(shift.organizationId), storeId: oid(shift.storeId), shiftId: shift._id } },
    {
      $facet: {
        // Like the shift's totalRefunds: before cash rounding, so netSales is the shift's too.
        kinds: [{ $group: { _id: "$kind", count: { $sum: 1 }, total: { $sum: "$totals.totalMinor" } } }],
        byMethod: [{ $unwind: "$refunds" }, { $group: { _id: "$refunds.method", amount: { $sum: "$refunds.amountMinor" } } }],
      },
    },
  ]).session(session);

  const kind = (name: "return" | "void") => {
    const row = result.kinds.find((entry) => entry._id === name);
    return { count: row?.count ?? 0, totalMinor: row?.total ?? 0 };
  };
  const returns = kind("return");
  const voids = kind("void");
  return {
    count: returns.count + voids.count,
    totalMinor: returns.totalMinor + voids.totalMinor,
    returns,
    voids,
    byMethodMinor: methodAmounts(result.byMethod),
  };
}

function compare(netSalesMinor: number, earlier: ReportContext["weekEarlier"]): IShiftReport["comparison"] {
  if (!earlier) return null;
  const changeMinor = netSalesMinor - earlier.netSalesMinor;
  // Nothing (or less than nothing, after refunds) to take a percentage of.
  const changePercent = earlier.netSalesMinor > 0 ? Math.round((changeMinor / earlier.netSalesMinor) * 1000) / 10 || 0 : null;
  return { ...earlier, changeMinor, changePercent };
}

/** Writes the report of a shift just closed in this transaction, under the context's reportId. */
export async function createShiftReport(shift: ShiftRecord, context: ReportContext, session: mongoose.ClientSession) {
  // One after the other: a transaction's session runs one operation at a time.
  const { sales, topItems } = await sumSales(shift, session);
  const refunds = await sumRefunds(shift, session);
  const netSalesMinor = sales.totalMinor - refunds.totalMinor;

  const figures: ReportFigures = {
    storeId: shift.storeId,
    storeName: context.store.name,
    shiftId: shift._id,
    registerId: shift.registerId,
    registerName: context.registerName,
    cashierId: shift.cashierId,
    cashierName: shift.cashierName,
    closedById: shift.closedById!,
    closedByName: shift.closedByName!,
    forceClosed: shift.forceClosed,
    date: shift.date,
    sequence: context.sequence,
    openedAt: shift.openedAt,
    closedAt: shift.closedAt!,
    timezone: context.store.timezone,
    currency: context.currency,
    sales,
    refunds,
    netSalesMinor,
    netByMethodMinor: perMethod((method) => sales.byMethodMinor[method] - refunds.byMethodMinor[method]),
    cash: {
      openingMinor: shift.openingCashMinor,
      salesCashMinor: shift.salesCashMinor,
      refundsCashMinor: shift.refundsCashMinor,
      payInsMinor: shift.payInsMinor,
      payOutsMinor: shift.payOutsMinor,
      dropsMinor: shift.dropsMinor,
      expectedMinor: shift.expectedAtCloseMinor!,
      countedMinor: shift.countedMinor!,
      varianceMinor: shift.varianceMinor!,
      toleranceMinor: shift.toleranceMinor!,
    },
    varianceStatus: shift.varianceStatus!,
    topItems,
    comparison: compare(netSalesMinor, context.weekEarlier),
    storeAlerts: context.storeAlerts,
  };
  await ShiftReport.create(
    [{ _id: context.reportId, organizationId: shift.organizationId, ...figures, text: shiftReportText(figures), readBy: [] }],
    { session }
  );
}
