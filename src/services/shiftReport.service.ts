/**
 * Purpose: Reading shift close reports. They are written by closeShift (shiftReportBuilder).
 *
 * WHO MAY READ (permissions are resolved at the report's store):
 * - `shift:read`: everything, the lists, and marking read (each user has their own read state);
 * - the shift's own cashier without it: their own report only, without the store alerts.
 */

import mongoose from "mongoose";
import { IReportStockItem, IShiftReport, MethodAmounts, ShiftReport } from "../models/shiftReport.model";
import { SALE_PAYMENT_METHODS } from "../config/currencies.config";
import { ApiError } from "../utils/ApiError";
import { formatMoney } from "../utils/money";
import { fromMilli } from "../utils/quantity";
import { buildPaginationMeta, resolvePaging } from "../utils/pagination";
import { runOrganizationWide } from "../utils/requestContext";
import { storesWithPermission } from "./permission.service";
import { can, findShiftOrThrow, isOwn, ShiftActor } from "./shift.service";

type ReportRecord = IShiftReport & { _id: mongoose.Types.ObjectId };
type Filter = Record<string, unknown>;

const reportNotFound = (message = "Shift report not found.") =>
  ApiError.coded(404, "SHIFT_REPORT_NOT_FOUND", message, [{ code: "SHIFT_REPORT_NOT_FOUND" }]);
const forbidden = (message: string) => new ApiError(403, `Access Denied: ${message}`);
const notYours = () => forbidden("You can only view your own shift reports. Viewing another cashier's needs shift:read.");

// ==========================================
// Views
// ==========================================

const hasRead = (report: ReportRecord, userId: string) => report.readBy.some((reader) => String(reader) === userId);

function coreView(report: ReportRecord, read: boolean) {
  const { decimals } = report.currency;
  return {
    id: report._id,
    shiftId: report.shiftId,
    store: { id: report.storeId, name: report.storeName },
    register: { id: report.registerId, name: report.registerName },
    cashier: { id: report.cashierId, name: report.cashierName },
    closedBy: { id: report.closedById, name: report.closedByName },
    forceClosed: report.forceClosed,
    date: report.date,
    sequence: report.sequence,
    openedAt: report.openedAt,
    closedAt: report.closedAt,
    timezone: report.timezone,
    currency: { code: report.currency.code, decimals },
    netSales: formatMoney(report.netSalesMinor, decimals),
    varianceStatus: report.varianceStatus,
    variance: formatMoney(report.cash.varianceMinor, decimals),
    read,
    createdAt: report.createdAt,
  };
}

function summaryView(report: ReportRecord, userId: string) {
  const { decimals } = report.currency;
  const { outOfStock, belowReorderPoint, latePurchaseOrders } = report.storeAlerts;
  return {
    ...coreView(report, hasRead(report, userId)),
    salesCount: report.sales.count,
    totalSales: formatMoney(report.sales.totalMinor, decimals),
    totalRefunds: formatMoney(report.refunds.totalMinor, decimals),
    alertCount: outOfStock.count + belowReorderPoint.count + latePurchaseOrders.count,
  };
}

/** `seesStore`: the caller holds `shift:read`; otherwise they are the shift's own cashier. */
function reportView(report: ReportRecord, userId: string, seesStore: boolean) {
  const { sales, refunds, cash, comparison, storeAlerts, text } = report;
  const money = (minor: number) => formatMoney(minor, report.currency.decimals);
  const methods = (amounts: MethodAmounts) =>
    Object.fromEntries(SALE_PAYMENT_METHODS.map((method) => [method, money(amounts[method] ?? 0)]));
  const kind = (value: { count: number; totalMinor: number }) => ({ count: value.count, total: money(value.totalMinor) });
  const stock = (alert: { count: number; items: IReportStockItem[] }) => ({
    count: alert.count,
    items: alert.items.map(({ variantId, name, sku, quantityMilli, reorderPoint }) => ({
      variantId,
      name,
      sku,
      quantity: fromMilli(quantityMilli),
      reorderPoint,
    })),
  });

  return {
    ...coreView(report, !seesStore || hasRead(report, userId)),
    sales: {
      count: sales.count,
      total: money(sales.totalMinor),
      averageBill: money(sales.averageBillMinor),
      discounts: money(sales.discountsMinor),
      tax: money(sales.taxMinor),
      byMethod: methods(sales.byMethodMinor),
    },
    refunds: {
      ...kind(refunds),
      returns: kind(refunds.returns),
      voids: kind(refunds.voids),
      byMethod: methods(refunds.byMethodMinor),
    },
    netByMethod: methods(report.netByMethodMinor),
    cash: {
      opening: money(cash.openingMinor),
      salesCash: money(cash.salesCashMinor),
      refundsCash: money(cash.refundsCashMinor),
      payIns: money(cash.payInsMinor),
      payOuts: money(cash.payOutsMinor),
      drops: money(cash.dropsMinor),
      expected: money(cash.expectedMinor),
      counted: money(cash.countedMinor),
      variance: money(cash.varianceMinor),
      varianceStatus: report.varianceStatus,
      tolerance: money(cash.toleranceMinor),
    },
    topItems: report.topItems.map(({ variantId, productId, name, sku, quantityMilli, totalMinor }) => ({
      variantId,
      productId,
      name,
      sku,
      quantity: fromMilli(quantityMilli),
      total: money(totalMinor),
    })),
    comparison: comparison && {
      shiftId: comparison.shiftId,
      date: comparison.date,
      netSales: money(comparison.netSalesMinor),
      change: money(comparison.changeMinor),
      changePercent: comparison.changePercent,
    },
    storeAlerts: seesStore
      ? {
          outOfStock: stock(storeAlerts.outOfStock),
          belowReorderPoint: stock(storeAlerts.belowReorderPoint),
          latePurchaseOrders: storeAlerts.latePurchaseOrders,
        }
      : null,
    text: { title: text.title, shift: text.shift, store: seesStore ? text.store : [] },
  };
}

// ==========================================
// One report
// ==========================================

/** The close screen: a shift's report, by the shift's id. */
export async function getReportOfShift(actor: ShiftActor, storeId: string, shiftId: string) {
  const shift = await findShiftOrThrow(actor.organizationId, storeId, shiftId);
  const seesStore = await can(actor, storeId, "shift:read");
  if (!seesStore && !isOwn(actor, shift)) throw notYours();
  if (shift.isOpen) {
    throw ApiError.coded(409, "SHIFT_NOT_CLOSED", "This shift is still open. Its report is made when it closes.");
  }
  const report = await ShiftReport.findOne({
    organizationId: actor.organizationId,
    storeId,
    shiftId: shift._id,
  }).lean<ReportRecord>();
  if (!report) throw reportNotFound("This shift was closed before reports existed.");
  return reportView(report, actor.userId, seesStore);
}

function assertReportId(reportId: string) {
  if (!mongoose.isValidObjectId(reportId)) throw ApiError.invalidField("reportId", "reportId must be a 24-character hex id.");
}

export async function getReport(actor: ShiftActor, storeId: string, reportId: string) {
  assertReportId(reportId);
  const report = await ShiftReport.findOne({ _id: reportId, organizationId: actor.organizationId, storeId }).lean<ReportRecord>();
  if (!report) throw reportNotFound();
  const seesStore = await can(actor, storeId, "shift:read");
  if (!seesStore && !isOwn(actor, report)) throw notYours();
  return reportView(report, actor.userId, seesStore);
}

/** Marks it read for the caller; again changes nothing. The route requires `shift:read`. */
export async function markReportRead(actor: ShiftActor, storeId: string, reportId: string) {
  assertReportId(reportId);
  const report = await ShiftReport.findOneAndUpdate(
    { _id: reportId, organizationId: actor.organizationId, storeId },
    { $addToSet: { readBy: actor.userId } },
    { new: true }
  ).lean<ReportRecord>();
  if (!report) throw reportNotFound();
  return reportView(report, actor.userId, true);
}

// ==========================================
// Lists
// ==========================================

export interface ListShiftReportsQuery {
  registerId?: string;
  cashierId?: string;
  varianceStatus?: string;
  unread?: "true" | "false";
  from?: string;
  to?: string;
  page?: number;
  limit?: number;
}

const unreadBy = (userId: string) => ({ readBy: { $ne: new mongoose.Types.ObjectId(userId) } });

/**
 * Runs `work` with the filter for the reports the caller holds `shift:read` for: one store's, or
 * every such store's. Throws 403 when there is none.
 */
async function withVisibleReports<T>(
  actor: ShiftActor,
  storeId: string | undefined,
  work: (visible: Filter) => Promise<T>
): Promise<T> {
  const { organizationId } = actor;
  if (storeId) {
    if (!(await can(actor, storeId, "shift:read"))) throw forbidden("Shift reports need shift:read at this store.");
    return work({ organizationId, storeId });
  }
  const stores = await storesWithPermission(actor.user, "shift:read");
  if (stores !== "all" && stores.size === 0) throw forbidden("Shift reports need shift:read.");
  const visible: Filter = { organizationId, ...(stores === "all" ? {} : { storeId: { $in: [...stores] } }) };
  return runOrganizationWide(() => work(visible));
}

/** One store's reports, or with no `storeId` every store's where the caller holds `shift:read`. */
export async function listReports(actor: ShiftActor, storeId: string | undefined, query: ListShiftReportsQuery) {
  const { page, limit, skip } = resolvePaging(query);
  return withVisibleReports(actor, storeId, async (visible) => {
    const filter: Filter = { ...visible };
    for (const field of ["registerId", "cashierId", "varianceStatus"] as const) {
      if (query[field] !== undefined) filter[field] = query[field];
    }
    if (query.from || query.to) {
      filter.date = { ...(query.from ? { $gte: query.from } : {}), ...(query.to ? { $lte: query.to } : {}) };
    }
    if (query.unread === "true") Object.assign(filter, unreadBy(actor.userId));
    if (query.unread === "false") filter.readBy = new mongoose.Types.ObjectId(actor.userId);

    const [reports, total, unreadCount] = await Promise.all([
      ShiftReport.find(filter).sort({ closedAt: -1, _id: -1 }).skip(skip).limit(limit).lean<ReportRecord[]>(),
      ShiftReport.countDocuments(filter),
      ShiftReport.countDocuments({ ...visible, ...unreadBy(actor.userId) }),
    ]);
    return {
      shiftReports: reports.map((report) => summaryView(report, actor.userId)),
      unreadCount,
      pagination: buildPaginationMeta(page, limit, total),
    };
  });
}

export async function markAllReportsRead(actor: ShiftActor, storeId: string | undefined) {
  return withVisibleReports(actor, storeId, async (visible) => {
    const result = await ShiftReport.updateMany(
      { ...visible, ...unreadBy(actor.userId) },
      { $addToSet: { readBy: actor.userId } }
    );
    return { marked: result.modifiedCount };
  });
}
