/**
 * Purpose: Reports (Phase 4e): the daily (Z) report, the sales report and its item list, and the
 * VAT summary. Works out who may see which stores, then shapes the sums from reportSums.
 *
 * HOW IT IS COUNTED:
 * - Nothing is stored. Sales and credit notes never change once made, so a past day's figures
 *   come out the same every time.
 * - A sale counts on the local day it was rung up; a return or void on the day it was processed.
 * - A voided sale stays in `sales` and its void is taken off again.
 * - Totals include VAT and leave out cash rounding, which has its own figure.
 *
 * WHO MAY SEE WHAT:
 * - daily and sales: `report:view_store` AND `sale:read`, both at the same store. Cashiers hold
 *   only the first: a store's takings would give away the expected cash of a blind close.
 * - the daily report's `cash` also needs `shift:read`;
 * - cost and gross profit need `inventory:read` at every store covered, else they are null;
 * - VAT: `report:view_org` (checked by the route); covers every store.
 */

import mongoose from "mongoose";
import { Store } from "../models/store.model";
import { Organization } from "../models/organization.model";
import { getCurrency, SALE_PAYMENT_METHODS, SalePaymentMethod } from "../config/currencies.config";
import { ApiError } from "../utils/ApiError";
import { formatMoney } from "../utils/money";
import { fromMilli } from "../utils/quantity";
import { buildPaginationMeta } from "../utils/pagination";
import { runOrganizationWide } from "../utils/requestContext";
import {
  DAILY_REPORT_TOP_ITEMS,
  REPORT_ITEMS_DEFAULT_LIMIT,
  ReportItemSort,
  SALES_REPORT_TOP_ITEMS,
} from "../validators/report.validator";
import { getOrganizationCurrency } from "./organization.service";
import { storesWithPermission } from "./permission.service";
import { can, localDate, ShiftActor } from "./shift.service";
import {
  categoriesOfProducts,
  countSalesByCategory,
  CountTotal,
  ItemSums,
  ReportCategory,
  ReportScope,
  ReportStore,
  ReturnSums,
  SalesSums,
  shiftsOfDay,
  sumItems,
  sumReturns,
  sumSales,
  sumTaxDocuments,
  sumTaxLines,
  TaxDocumentSums,
  TaxLineSums,
} from "./reportSums";

const oid = (value: string) => new mongoose.Types.ObjectId(value);
const forbidden = (message: string) => new ApiError(403, `Access Denied: ${message}`);
const add = <T>(rows: T[], pick: (row: T) => number) => rows.reduce((sum, row) => sum + pick(row), 0);

type Money = (minor: number) => string;

// ==========================================
// Scope
// ==========================================

interface RangeQuery {
  from?: string;
  to?: string;
  storeId?: string;
}
export interface SalesReportQuery extends RangeQuery {
  cashierId?: string;
  paymentMethod?: SalePaymentMethod;
}
export interface SalesReportItemsQuery extends SalesReportQuery {
  search?: string;
  /** A category id, or "none" for items without one. */
  categoryId?: string;
  includeSubcategories?: "true" | "false";
  sort?: ReportItemSort;
  order?: "asc" | "desc";
  page?: number;
  limit?: number;
}

async function currencyOf(organizationId: string) {
  const { code, decimals } = getCurrency(await getOrganizationCurrency(organizationId));
  const money: Money = (minor) => formatMoney(minor, decimals);
  return { currency: { code, decimals }, money };
}

/** `ids`: which stores; null for every store of the organization. Deactivated ones included. */
function findStores(organizationId: string, ids: string[] | null) {
  return Store.find({ organizationId, ...(ids ? { _id: { $in: ids } } : {}) })
    .select("name timezone")
    .lean<ReportStore[]>();
}

/** The range asked for, or today in the organization's timezone. */
async function rangeOf(organizationId: string, query: RangeQuery) {
  if (query.from && query.to) return { from: query.from, to: query.to };
  const organization = await Organization.findById(organizationId).select("settings.timezone");
  const today = localDate(new Date(), organization?.settings?.timezone ?? "UTC");
  return { from: today, to: today };
}

/** The ids of the stores where the caller may see sales reports; null for all. 403 when none. */
async function reportStoreIds(actor: ShiftActor, storeId?: string): Promise<string[] | null> {
  if (storeId) {
    const allowed = (await can(actor, storeId, "report:view_store")) && (await can(actor, storeId, "sale:read"));
    if (!allowed) throw forbidden("Reports need report:view_store and sale:read at this store.");
    return [storeId];
  }
  const [reports, sales] = await Promise.all([
    storesWithPermission(actor.user, "report:view_store"),
    storesWithPermission(actor.user, "sale:read"),
  ]);
  if (reports === "all" && sales === "all") return null;
  const ids = reports === "all" ? [...(sales as Set<string>)] : [...reports].filter((id) => sales === "all" || sales.has(id));
  if (ids.length === 0) throw forbidden("Reports need report:view_store and sale:read at the same store.");
  return ids;
}

/** Runs `work` over the stores and days a sales report covers. */
async function withSalesScope<T>(
  actor: ShiftActor,
  query: SalesReportQuery,
  work: (scope: ReportScope, showCost: boolean) => Promise<T>
): Promise<T> {
  const { organizationId } = actor;
  const [ids, costStores] = await Promise.all([
    reportStoreIds(actor, query.storeId),
    storesWithPermission(actor.user, "inventory:read"),
  ]);
  // The scope names its stores explicitly, so the request's own store must not narrow it further.
  return runOrganizationWide(async () => {
    const [stores, range] = await Promise.all([findStores(organizationId, ids), rangeOf(organizationId, query)]);
    const scope: ReportScope = {
      organizationId: oid(organizationId),
      stores,
      ...range,
      ...(query.cashierId ? { cashierId: oid(query.cashierId) } : {}),
      ...(query.paymentMethod ? { paymentMethod: query.paymentMethod } : {}),
    };
    // All or nothing: a cost covering only some of the stores would not match the sales beside it.
    const showCost = costStores === "all" || stores.every((store) => costStores.has(String(store._id)));
    return work(scope, showCost);
  });
}

// ==========================================
// Shared sections
// ==========================================

const NO_SALES: SalesSums["totals"][number] = {
  count: 0,
  gross: 0,
  discounts: 0,
  loyalty: 0,
  tax: 0,
  total: 0,
  rounding: 0,
  units: 0,
  discountedCount: 0,
  discountedTotal: 0,
};

const countTotal = (money: Money, row?: CountTotal) => ({ count: row?.count ?? 0, total: money(row?.total ?? 0) });

/**
 * Cost and gross profit of some items, net of returns. Lines whose cost is not known stay out of
 * both and are totalled in `uncostedSales`, so an item without a cost never looks like pure profit.
 */
function profitView(items: ItemSums[], money: Money, showCost: boolean) {
  if (!showCost) return { cost: null, grossProfit: null, uncostedSales: null };
  const known = items.length === 0 || items.some((item) => item.hasCost);
  const cost = add(items, (item) => item.costMinor);
  return {
    cost: known ? money(cost) : null,
    grossProfit: known ? money(add(items, (item) => item.costedMinor) - cost) : null,
    uncostedSales: money(add(items, (item) => item.uncostedMinor)),
  };
}

function figuresView(sales: SalesSums, returns: ReturnSums, items: ItemSums[], money: Money, showCost: boolean) {
  const sold = sales.totals[0] ?? NO_SALES;
  const kind = (name: "return" | "void") => returns.kinds.find((row) => row._id === name);
  const netSales = sold.total - add(returns.kinds, (row) => row.total);
  const netTax = sold.tax - add(returns.kinds, (row) => row.tax);
  return {
    sales: {
      count: sold.count,
      gross: money(sold.gross),
      discounts: money(sold.discounts),
      loyaltyValue: money(sold.loyalty),
      tax: money(sold.tax),
      total: money(sold.total),
      average: money(sold.count ? Math.round(sold.total / sold.count) : 0),
      units: fromMilli(sold.units),
    },
    returns: { ...countTotal(money, kind("return")), units: fromMilli(kind("return")?.units ?? 0) },
    voids: { ...countTotal(money, kind("void")), units: fromMilli(kind("void")?.units ?? 0) },
    netSales: money(netSales),
    netTax: money(netTax),
    netExcludingTax: money(netSales - netTax),
    ...profitView(items, money, showCost),
    cashRounding: money(sold.rounding - add(returns.kinds, (row) => row.rounding)),
  };
}

const paymentMethodsView = (sales: SalesSums, returns: ReturnSums, money: Money) =>
  SALE_PAYMENT_METHODS.map((method) => {
    const taken = sales.methods.find((row) => row._id === method);
    const refunded = returns.methods.find((row) => row._id === method)?.amount ?? 0;
    const amount = taken?.amount ?? 0;
    return { method, count: taken?.count ?? 0, amount: money(amount), refunded: money(refunded), net: money(amount - refunded) };
  });

const hoursView = (sales: SalesSums, money: Money) =>
  Array.from({ length: 24 }, (_, hour) => ({ hour, ...countTotal(money, sales.hours.find((row) => row._id === hour)) }));

const netOf = (item: ItemSums) => item.totalMinor - item.refundedMinor;

const itemView = (item: ItemSums, categories: Map<string, ReportCategory>, money: Money, showCost: boolean) => ({
  variantId: item.variantId,
  productId: item.productId,
  name: item.name,
  sku: item.sku,
  category: categories.get(item.productId) ?? null,
  quantity: fromMilli(item.quantityMilli),
  returnedQuantity: fromMilli(item.returnedMilli),
  total: money(item.totalMinor),
  net: money(netOf(item)),
  ...profitView([item], money, showCost),
});

const byVariant = (a: ItemSums, b: ItemSums) => (a.variantId < b.variantId ? -1 : a.variantId > b.variantId ? 1 : 0);
const nameOrder = new Intl.Collator("en", { sensitivity: "base", numeric: true });

const ITEM_ORDER: Record<ReportItemSort, (a: ItemSums, b: ItemSums) => number> = {
  net: (a, b) => netOf(a) - netOf(b),
  total: (a, b) => a.totalMinor - b.totalMinor,
  quantity: (a, b) => a.quantityMilli - b.quantityMilli,
  returnedQuantity: (a, b) => a.returnedMilli - b.returnedMilli,
  name: (a, b) => nameOrder.compare(a.name, b.name),
};

/** Ties go by variant, so pages never overlap. */
function sortItems(items: ItemSums[], sort: ReportItemSort = "net", order: "asc" | "desc" = sort === "name" ? "asc" : "desc") {
  const sign = order === "asc" ? 1 : -1;
  return [...items].sort((a, b) => sign * ITEM_ORDER[sort](a, b) || byVariant(a, b));
}

// ==========================================
// Tax sections
// ==========================================

/** What went out and what came back under one heading. */
interface TaxPair {
  sales: TaxLineSums[];
  creditNotes: TaxLineSums[];
}

/** Groups both sides by `keyOf`, in order of first appearance. */
function groupTax(lines: TaxPair, keyOf: (line: TaxLineSums) => unknown[]): TaxPair[] {
  const groups = new Map<string, TaxPair>();
  for (const side of ["sales", "creditNotes"] as const) {
    for (const line of lines[side]) {
      const key = JSON.stringify(keyOf(line));
      if (!groups.has(key)) groups.set(key, { sales: [], creditNotes: [] });
      groups.get(key)![side].push(line);
    }
  }
  return [...groups.values()];
}

const sampleOf = (pair: TaxPair) => pair.sales[0] ?? pair.creditNotes[0];
const netTaxable = (pair: TaxPair) => add(pair.sales, (l) => l.taxable) - add(pair.creditNotes, (l) => l.taxable);
const netTaxAmount = (pair: TaxPair) => add(pair.sales, (l) => l.tax) - add(pair.creditNotes, (l) => l.tax);

/** The net VAT by component (CGST, SGST). */
function componentsView(pair: TaxPair, money: Money) {
  const components = new Map<string, { name: string; rate: number; amount: number }>();
  for (const [lines, sign] of [[pair.sales, 1], [pair.creditNotes, -1]] as const) {
    for (const { name, rate, amount } of lines.flatMap((line) => line.components)) {
      const key = JSON.stringify([name, rate]);
      const entry = components.get(key) ?? { name, rate, amount: 0 };
      entry.amount += sign * amount;
      components.set(key, entry);
    }
  }
  return [...components.values()]
    .sort((a, b) => a.name.localeCompare(b.name) || a.rate - b.rate)
    .map(({ name, rate, amount }) => ({ name, rate, taxAmount: money(amount) }));
}

const TAX_PREFERENCE_ORDER = ["standard", "zero_rated", "exempt", "out_of_scope"];

function taxRatesView(lines: TaxPair, money: Money) {
  const side = (rows: TaxLineSums[]) => ({ taxableAmount: money(add(rows, (l) => l.taxable)), taxAmount: money(add(rows, (l) => l.tax)) });
  return groupTax(lines, (line) => [line.taxPreference, line.name, line.rate])
    .map((pair) => ({ pair, sample: sampleOf(pair) }))
    .sort(
      ({ sample: a }, { sample: b }) =>
        b.rate - a.rate ||
        TAX_PREFERENCE_ORDER.indexOf(a.taxPreference) - TAX_PREFERENCE_ORDER.indexOf(b.taxPreference) ||
        (a.name ?? "").localeCompare(b.name ?? "")
    )
    .map(({ pair, sample }) => ({
      taxPreference: sample.taxPreference,
      name: sample.name,
      rate: sample.rate,
      sales: side(pair.sales),
      creditNotes: side(pair.creditNotes),
      net: { taxableAmount: money(netTaxable(pair)), taxAmount: money(netTaxAmount(pair)) },
      components: componentsView(pair, money),
    }));
}

/** India's HSN/SAC summary, net of credit notes; items without a code last. */
function hsnView(lines: TaxPair, money: Money) {
  return groupTax(lines, (line) => [line.hsnOrSac, line.unit, line.rate])
    .map((pair) => ({ pair, sample: sampleOf(pair) }))
    .sort(
      ({ sample: a }, { sample: b }) =>
        Number(a.hsnOrSac === null) - Number(b.hsnOrSac === null) ||
        (a.hsnOrSac ?? "").localeCompare(b.hsnOrSac ?? "") ||
        (a.unit ?? "").localeCompare(b.unit ?? "") ||
        b.rate - a.rate
    )
    .map(({ pair, sample }) => ({
      hsnOrSac: sample.hsnOrSac,
      unit: sample.unit!,
      rate: sample.rate,
      quantity: fromMilli(add(pair.sales, (l) => l.quantity) - add(pair.creditNotes, (l) => l.quantity)),
      taxableAmount: money(netTaxable(pair)),
      taxAmount: money(netTaxAmount(pair)),
      components: componentsView(pair, money),
    }));
}

// ==========================================
// Daily report
// ==========================================

function cashView(shifts: Awaited<ReturnType<typeof shiftsOfDay>>, money: Money) {
  const closed = shifts.filter((shift) => !shift.isOpen);
  return {
    shiftCount: closed.length,
    openShiftCount: shifts.length - closed.length,
    opening: money(add(closed, (s) => s.openingCashMinor)),
    salesCash: money(add(closed, (s) => s.salesCashMinor)),
    refundsCash: money(add(closed, (s) => s.refundsCashMinor)),
    payIns: money(add(closed, (s) => s.payInsMinor)),
    payOuts: money(add(closed, (s) => s.payOutsMinor)),
    drops: money(add(closed, (s) => s.dropsMinor)),
    expected: money(add(closed, (s) => s.expectedAtCloseMinor ?? 0)),
    counted: money(add(closed, (s) => s.countedMinor ?? 0)),
    variance: money(add(closed, (s) => s.varianceMinor ?? 0)),
  };
}

export async function getDailyReport(actor: ShiftActor, storeId: string, query: { date?: string }) {
  await reportStoreIds(actor, storeId);
  const { organizationId } = actor;
  const [[store], { currency, money }, seesCash, showCost] = await Promise.all([
    findStores(organizationId, [storeId]),
    currencyOf(organizationId),
    can(actor, storeId, "shift:read"),
    can(actor, storeId, "inventory:read"),
  ]);
  if (!store) throw new ApiError(404, "Store not found.");
  const today = localDate(new Date(), store.timezone);
  const date = query.date ?? today;
  if (date > today) throw ApiError.invalidField("date", "date cannot be in the future.");

  const scope: ReportScope = { organizationId: oid(organizationId), stores: [store], from: date, to: date };
  const [sales, returns, items, taxes, shifts] = await Promise.all([
    sumSales(scope),
    sumReturns(scope),
    sumItems(scope),
    sumTaxLines(scope, false),
    shiftsOfDay(scope.organizationId, store._id, date),
  ]);
  const top = items
    .filter((item) => item.quantityMilli > 0)
    .sort((a, b) => b.quantityMilli - a.quantityMilli || b.totalMinor - a.totalMinor || byVariant(a, b))
    .slice(0, DAILY_REPORT_TOP_ITEMS);
  const categories = await categoriesOfProducts(scope.organizationId, top.map((item) => item.productId));

  return {
    store: { id: store._id, name: store.name },
    date,
    timezone: store.timezone,
    currency,
    final: date < today && shifts.every((shift) => !shift.isOpen),
    generatedAt: new Date(),
    figures: figuresView(sales, returns, items, money, showCost),
    byPaymentMethod: paymentMethodsView(sales, returns, money),
    byTaxRate: taxRatesView(taxes, money),
    cash: seesCash ? cashView(shifts, money) : null,
    byHour: hoursView(sales, money),
    topItems: top.map((item) => itemView(item, categories, money, showCost)),
  };
}

// ==========================================
// Sales report
// ==========================================

const DAY = 24 * 60 * 60 * 1000;

function daysBetween(from: string, to: string) {
  const days: string[] = [];
  for (let at = Date.parse(from); at <= Date.parse(to); at += DAY) days.push(new Date(at).toISOString().slice(0, 10));
  return days;
}

/** count, total, refunds and netSales of one breakdown row. */
const breakdown = (money: Money, sold: CountTotal | undefined, refunds: number) => ({
  ...countTotal(money, sold),
  refunds: money(refunds),
  netSales: money((sold?.total ?? 0) - refunds),
});

/** Highest net sales first, then by name. */
function ranked<T>(rows: { net: number; name: string; view: T }[]): T[] {
  return rows.sort((a, b) => b.net - a.net || nameOrder.compare(a.name, b.name)).map((row) => row.view);
}

function storesView(stores: ReportStore[], sales: SalesSums, returns: ReturnSums, money: Money) {
  const sold = new Map(sales.stores.map((row) => [String(row._id), row]));
  const refunded = new Map(returns.stores.map((row) => [String(row._id), row.total]));
  return ranked(
    stores.map((store) => {
      const row = sold.get(String(store._id));
      const refunds = refunded.get(String(store._id)) ?? 0;
      return {
        net: (row?.total ?? 0) - refunds,
        name: store.name,
        view: { store: { id: store._id, name: store.name }, ...breakdown(money, row, refunds) },
      };
    })
  );
}

function cashiersView(sales: SalesSums, returns: ReturnSums, money: Money) {
  const ids = new Set([...sales.cashiers.map((row) => String(row._id)), ...returns.cashiers.map((row) => String(row._id.id))]);
  return ranked(
    [...ids].map((id) => {
      const sold = sales.cashiers.find((row) => String(row._id) === id);
      const processed = returns.cashiers.filter((row) => String(row._id.id) === id);
      const refunds = add(processed, (row) => row.total);
      const people = [sold, ...processed].flatMap((row) => (row ? [row.person] : []));
      const { name } = people.reduce((last, person) => (person.at > last.at ? person : last));
      const kind = (wanted: "return" | "void") => countTotal(money, processed.find((row) => row._id.kind === wanted));
      return {
        net: (sold?.total ?? 0) - refunds,
        name,
        view: {
          cashier: { id, name },
          ...breakdown(money, sold, refunds),
          discounts: money(sold?.discounts ?? 0),
          returns: kind("return"),
          voids: kind("void"),
        },
      };
    })
  );
}

async function categoriesView(
  scope: ReportScope,
  items: ItemSums[],
  categories: Map<string, ReportCategory>,
  money: Money,
  showCost: boolean
) {
  const counts = items.length ? await countSalesByCategory(scope, categories) : new Map<string, number>();
  const rows = new Map<string, { category: ReportCategory | null; items: ItemSums[] }>();
  for (const item of items) {
    const category = categories.get(item.productId) ?? null;
    const key = category?.id ?? "";
    const row = rows.get(key) ?? { category, items: [] };
    row.items.push(item);
    rows.set(key, row);
  }
  return ranked(
    [...rows].map(([key, { category, items: own }]) => {
      const total = add(own, (item) => item.totalMinor);
      const refunds = add(own, (item) => item.refundedMinor);
      return {
        net: total - refunds,
        name: category?.name ?? "",
        view: {
          category,
          ...breakdown(money, { count: counts.get(key) ?? 0, total }, refunds),
          ...profitView(own, money, showCost),
        },
      };
    })
  );
}

export async function getSalesReport(actor: ShiftActor, query: SalesReportQuery) {
  return withSalesScope(actor, query, async (scope, showCost) => {
    const [{ currency, money }, sales, returns, items] = await Promise.all([
      currencyOf(actor.organizationId),
      sumSales(scope),
      sumReturns(scope),
      sumItems(scope),
    ]);
    const categories = await categoriesOfProducts(scope.organizationId, items.map((item) => item.productId));
    const soldOn = new Map(sales.days.map((row) => [row._id, row]));
    const refundedOn = new Map(returns.days.map((row) => [row._id, row.total]));
    const totals = sales.totals[0] ?? NO_SALES;

    return {
      from: scope.from,
      to: scope.to,
      currency,
      generatedAt: new Date(),
      figures: figuresView(sales, returns, items, money, showCost),
      byPaymentMethod: paymentMethodsView(sales, returns, money),
      byDay: daysBetween(scope.from, scope.to).map((date) => ({
        date,
        ...breakdown(money, soldOn.get(date), refundedOn.get(date) ?? 0),
      })),
      byHour: hoursView(sales, money),
      byStore: storesView(scope.stores, sales, returns, money),
      byCashier: cashiersView(sales, returns, money),
      byCategory: await categoriesView(scope, items, categories, money, showCost),
      returnsByReason: [...returns.reasons]
        .sort((a, b) => b.total - a.total || a._id.localeCompare(b._id))
        .map((row) => ({ reason: row._id, ...countTotal(money, row) })),
      discountedSales: {
        count: totals.discountedCount,
        total: money(totals.discountedTotal),
        discounts: money(totals.discounts),
      },
      itemCount: items.length,
      topItems: sortItems(items)
        .slice(0, SALES_REPORT_TOP_ITEMS)
        .map((item) => itemView(item, categories, money, showCost)),
    };
  });
}

/** The items matching `search` and `categoryId`. */
async function filterItems(organizationId: mongoose.Types.ObjectId, items: ItemSums[], query: SalesReportItemsQuery) {
  const term = query.search?.toLowerCase();
  let matching = term
    ? items.filter((item) => item.name.toLowerCase().includes(term) || (item.sku?.toLowerCase().includes(term) ?? false))
    : items;
  if (query.categoryId) {
    const wanted = query.categoryId.toLowerCase();
    const categories = await categoriesOfProducts(organizationId, matching.map((item) => item.productId));
    matching = matching.filter((item) => {
      const category = categories.get(item.productId);
      if (wanted === "none") return !category;
      // Categories are at most two levels deep, so the parent is the only ancestor.
      return category?.id === wanted || (query.includeSubcategories !== "false" && category?.parentId === wanted);
    });
  }
  return matching;
}

export async function listSalesReportItems(actor: ShiftActor, query: SalesReportItemsQuery) {
  const { page = 1, limit = REPORT_ITEMS_DEFAULT_LIMIT } = query;
  return withSalesScope(actor, query, async (scope, showCost) => {
    const [{ currency, money }, all] = await Promise.all([currencyOf(actor.organizationId), sumItems(scope)]);
    const items = await filterItems(scope.organizationId, all, query);
    const rows = sortItems(items, query.sort, query.order).slice((page - 1) * limit, page * limit);
    const categories = await categoriesOfProducts(scope.organizationId, rows.map((item) => item.productId));
    return {
      from: scope.from,
      to: scope.to,
      currency,
      items: rows.map((item) => itemView(item, categories, money, showCost)),
      pagination: buildPaginationMeta(page, limit, items.length),
    };
  });
}

// ==========================================
// VAT summary
// ==========================================

function taxDocumentsView(sales: TaxDocumentSums[], creditNotes: TaxDocumentSums[], money: Money) {
  const sums = (rows: TaxDocumentSums[]) => ({
    taxable: add(rows, (row) => row.taxable),
    tax: add(rows, (row) => row.tax),
    total: add(rows, (row) => row.total),
  });
  const view = ({ taxable, tax, total }: ReturnType<typeof sums>) => ({
    taxableAmount: money(taxable),
    taxAmount: money(tax),
    total: money(total),
  });
  const [out, back] = [sums(sales), sums(creditNotes)];
  return {
    sales: { count: add(sales, (row) => row.count), ...view(out) },
    creditNotes: { count: add(creditNotes, (row) => row.count), ...view(back) },
    net: view({ taxable: out.taxable - back.taxable, tax: out.tax - back.tax, total: out.total - back.total }),
  };
}

export async function getVatReport(organizationId: string, query: RangeQuery) {
  return runOrganizationWide(async () => {
    const [stores, range, { currency, money }] = await Promise.all([
      findStores(organizationId, query.storeId ? [query.storeId] : null),
      rangeOf(organizationId, query),
      currencyOf(organizationId),
    ]);
    const scope: ReportScope = { organizationId: oid(organizationId), stores, ...range };
    const byHsn = currency.code === "INR";
    const [documents, lines] = await Promise.all([sumTaxDocuments(scope), sumTaxLines(scope, byHsn)]);

    const sidesOf = (wanted: (row: TaxDocumentSums) => boolean) =>
      taxDocumentsView(documents.sales.filter(wanted), documents.creditNotes.filter(wanted), money);
    const plain = (rows: TaxDocumentSums[]) => {
      const matching = rows.filter((row) => row._id.invoiceType === "plain");
      return { count: add(matching, (row) => row.count), total: money(add(matching, (row) => row.total)) };
    };
    const taxed = [...documents.sales, ...documents.creditNotes].filter((row) => row._id.invoiceType !== "plain" && row._id.trn !== null);
    const numbers = [...new Set(taxed.map((row) => row._id.trn!))].sort();

    return {
      ...range,
      currency,
      generatedAt: new Date(),
      registrations: numbers.map((trn) => {
        const own = taxed.filter((row) => row._id.trn === trn);
        const storeIds = new Set(own.map((row) => String(row._id.storeId)));
        const ofType = (type: "full" | "simplified") => sidesOf((row) => row._id.trn === trn && row._id.invoiceType === type);
        const ownLines: TaxPair = {
          sales: lines.sales.filter((line) => line.trn === trn),
          creditNotes: lines.creditNotes.filter((line) => line.trn === trn),
        };
        return {
          taxRegistrationNumber: trn,
          legalName: own.map((row) => row.seller).reduce((last, seller) => (seller.at > last.at ? seller : last)).legalName,
          stores: stores
            .filter((store) => storeIds.has(String(store._id)))
            .sort((a, b) => nameOrder.compare(a.name, b.name))
            .map((store) => ({ id: store._id, name: store.name })),
          ...sidesOf((row) => row._id.trn === trn && row._id.invoiceType !== "plain"),
          byInvoiceType: { full: ofType("full"), simplified: ofType("simplified") },
          byTaxRate: taxRatesView(ownLines, money),
          byHsn: byHsn ? hsnView(ownLines, money) : null,
        };
      }),
      plain: { sales: plain(documents.sales), creditNotes: plain(documents.creditNotes) },
    };
  });
}
