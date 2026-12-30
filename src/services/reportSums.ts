/**
 * Purpose: The database side of the reports (Phase 4e): sums over sales, credit notes and shifts.
 * All amounts are integer minor units and quantities integer thousandths, so every sum is exact.
 *
 * Scope: every function takes a ReportScope naming the organization and the stores the caller may
 * see (worked out by report.service). Aggregates do no casting, so its ids are ObjectIds. The
 * store list is always explicit, so `{ organizationId, storeId, date }` serves every report.
 */

import mongoose, { PipelineStage } from "mongoose";
import { Sale } from "../models/sale.model";
import { SaleReturn } from "../models/saleReturn.model";
import { Shift, IShift } from "../models/shift.model";
import { Product } from "../models/product.model";
import { Category } from "../models/category.model";
import { SalePaymentMethod } from "../config/currencies.config";

type ObjectId = mongoose.Types.ObjectId;

export interface ReportStore {
  _id: ObjectId;
  name: string;
  timezone: string;
}

export interface ReportScope {
  organizationId: ObjectId;
  stores: ReportStore[];
  /** Calendar days, both included. */
  from: string;
  to: string;
  cashierId?: ObjectId;
  /** Documents paid (sales) or refunded (credit notes) wholly or partly by this method. */
  paymentMethod?: SalePaymentMethod;
}

/** Which documents a pipeline reads: a sale's tenders are `payments`, a credit note's `refunds`. */
type Source = "sales" | "creditNotes";

const matchScope = (scope: ReportScope, source: Source, extra: Record<string, unknown> = {}): PipelineStage.Match => ({
  $match: {
    organizationId: scope.organizationId,
    storeId: { $in: scope.stores.map((store) => store._id) },
    date: { $gte: scope.from, $lte: scope.to },
    ...(scope.cashierId ? { cashierId: scope.cashierId } : {}),
    ...(scope.paymentMethod ? { [source === "sales" ? "payments.method" : "refunds.method"]: scope.paymentMethod } : {}),
    ...extra,
  },
});

/** The value of `fields` on the latest document of a group: $max compares `at` first. */
const latest = (fields: Record<string, unknown>) => ({ $max: { at: "$createdAt", ...fields } });

// ==========================================
// Sales and credit notes
// ==========================================

export interface CountTotal {
  count: number;
  total: number;
}
interface Named {
  at: Date;
  name: string;
}

export interface SalesSums {
  totals: {
    count: number;
    gross: number;
    discounts: number;
    loyalty: number;
    tax: number;
    total: number;
    rounding: number;
    units: number;
    discountedCount: number;
    discountedTotal: number;
  }[];
  methods: { _id: SalePaymentMethod; count: number; amount: number }[];
  hours: ({ _id: number } & CountTotal)[];
  days: ({ _id: string } & CountTotal)[];
  stores: ({ _id: ObjectId } & CountTotal)[];
  cashiers: ({ _id: ObjectId; person: Named; discounts: number } & CountTotal)[];
}

/**
 * The local hour of a sale. Timezones go through Intl first: it accepts spellings such as
 * "asia/kolkata" that MongoDB refuses, and gives back the standard name.
 */
function localHour(stores: ReportStore[]) {
  const byZone = new Map<string, ObjectId[]>();
  for (const store of stores) {
    const zone = new Intl.DateTimeFormat("en-US", { timeZone: store.timezone }).resolvedOptions().timeZone;
    byZone.set(zone, [...(byZone.get(zone) ?? []), store._id]);
  }
  const branches = [...byZone].map(([zone, ids]) => ({ case: { $in: ["$storeId", ids] }, then: zone }));
  const timezone = branches.length ? { $switch: { branches, default: "UTC" } } : "UTC";
  return { $hour: { date: "$createdAt", timezone } };
}

/** Sales rung in the period, later voided ones included. */
export async function sumSales(scope: ReportScope): Promise<SalesSums> {
  const countTotal = { count: { $sum: 1 }, total: { $sum: "$total" } };
  const [result] = await Sale.aggregate<SalesSums>([
    matchScope(scope, "sales"),
    {
      $project: {
        storeId: 1,
        cashierId: 1,
        cashierName: 1,
        createdAt: 1,
        date: 1,
        hour: localHour(scope.stores),
        payments: 1,
        gross: "$totals.subtotalMinor",
        discounts: { $add: ["$totals.lineDiscountsMinor", "$totals.cartDiscountMinor"] },
        loyalty: "$totals.loyaltyValueMinor",
        tax: "$totals.taxMinor",
        total: "$totals.totalMinor",
        rounding: "$totals.roundingAdjustmentMinor",
        units: { $sum: "$lines.quantityMilli" },
      },
    },
    {
      $facet: {
        totals: [
          {
            $group: {
              _id: null,
              ...countTotal,
              gross: { $sum: "$gross" },
              discounts: { $sum: "$discounts" },
              loyalty: { $sum: "$loyalty" },
              tax: { $sum: "$tax" },
              rounding: { $sum: "$rounding" },
              units: { $sum: "$units" },
              discountedCount: { $sum: { $cond: [{ $gt: ["$discounts", 0] }, 1, 0] } },
              discountedTotal: { $sum: { $cond: [{ $gt: ["$discounts", 0] }, "$total", 0] } },
            },
          },
        ],
        // Per sale first: one split over two cards is one sale paid by card.
        methods: [
          { $unwind: "$payments" },
          { $group: { _id: { sale: "$_id", method: "$payments.method" }, amount: { $sum: "$payments.amountMinor" } } },
          { $group: { _id: "$_id.method", count: { $sum: 1 }, amount: { $sum: "$amount" } } },
        ],
        hours: [{ $group: { _id: "$hour", ...countTotal } }],
        days: [{ $group: { _id: "$date", ...countTotal } }],
        stores: [{ $group: { _id: "$storeId", ...countTotal } }],
        cashiers: [
          { $group: { _id: "$cashierId", ...countTotal, discounts: { $sum: "$discounts" }, person: latest({ name: "$cashierName" }) } },
        ],
      },
    },
  ]);
  return result;
}

export interface ReturnSums {
  kinds: ({ _id: "return" | "void"; tax: number; rounding: number; units: number } & CountTotal)[];
  methods: { _id: SalePaymentMethod; amount: number }[];
  days: { _id: string; total: number }[];
  stores: { _id: ObjectId; total: number }[];
  cashiers: ({ _id: { id: ObjectId; kind: "return" | "void" }; person: Named } & CountTotal)[];
  reasons: ({ _id: string } & CountTotal)[];
}

/** Returns and voids processed in the period, whenever their sale was made. */
export async function sumReturns(scope: ReportScope): Promise<ReturnSums> {
  const total = { $sum: "$totals.totalMinor" };
  const countTotal = { count: { $sum: 1 }, total };
  const [result] = await SaleReturn.aggregate<ReturnSums>([
    matchScope(scope, "creditNotes"),
    { $project: { storeId: 1, cashierId: 1, cashierName: 1, createdAt: 1, date: 1, kind: 1, reason: 1, refunds: 1, totals: 1, units: { $sum: "$lines.quantityMilli" } } },
    {
      $facet: {
        kinds: [
          {
            $group: {
              _id: "$kind",
              ...countTotal,
              tax: { $sum: "$totals.taxMinor" },
              rounding: { $sum: "$totals.roundingAdjustmentMinor" },
              units: { $sum: "$units" },
            },
          },
        ],
        methods: [{ $unwind: "$refunds" }, { $group: { _id: "$refunds.method", amount: { $sum: "$refunds.amountMinor" } } }],
        days: [{ $group: { _id: "$date", total } }],
        stores: [{ $group: { _id: "$storeId", total } }],
        cashiers: [
          { $group: { _id: { id: "$cashierId", kind: "$kind" }, ...countTotal, person: latest({ name: "$cashierName" }) } },
        ],
        reasons: [{ $match: { kind: "return" } }, { $group: { _id: "$reason", ...countTotal } }],
      },
    },
  ]);
  return result;
}

// ==========================================
// Items and categories
// ==========================================

export interface ItemSums {
  variantId: string;
  productId: string;
  name: string;
  sku: string | null;
  quantityMilli: number;
  returnedMilli: number;
  totalMinor: number;
  refundedMinor: number;
  /** Net of credit notes, and only from lines whose cost is known: what they cost, and their value before VAT. */
  costMinor: number;
  costedMinor: number;
  /** Net value before VAT of the lines whose cost is not known. */
  uncostedMinor: number;
  /** Whether any line's cost is known. */
  hasCost: boolean;
}

interface ItemRow {
  _id: ObjectId;
  item: { name: string; sku: string | null; productId: ObjectId };
  quantity: number;
  total: number;
  cost: number;
  costed: number;
  uncosted: number;
  costedLines: number;
}

/**
 * Every item sold or returned in the period, in no order. One small row per variant, so the two
 * collections are merged, sorted and paged in memory.
 */
export async function sumItems(scope: ReportScope): Promise<ItemSums[]> {
  const costKnown = { $ne: [{ $ifNull: ["$lines.costMinor", null] }, null] };
  const beforeVat = { $subtract: ["$lines.totalMinor", "$lines.taxMinor"] };
  const pipeline = (source: Source): PipelineStage[] => [
    matchScope(scope, source),
    {
      $project: {
        createdAt: 1,
        "lines.variantId": 1,
        "lines.productId": 1,
        "lines.name": 1,
        "lines.sku": 1,
        "lines.quantityMilli": 1,
        "lines.totalMinor": 1,
        "lines.taxMinor": 1,
        "lines.costMinor": 1,
      },
    },
    { $unwind: "$lines" },
    {
      $group: {
        _id: "$lines.variantId",
        item: latest({ name: "$lines.name", sku: "$lines.sku", productId: "$lines.productId" }),
        quantity: { $sum: "$lines.quantityMilli" },
        total: { $sum: "$lines.totalMinor" },
        cost: { $sum: "$lines.costMinor" },
        costed: { $sum: { $cond: [costKnown, beforeVat, 0] } },
        uncosted: { $sum: { $cond: [costKnown, 0, beforeVat] } },
        costedLines: { $sum: { $cond: [costKnown, 1, 0] } },
      },
    },
  ];
  const [sold, returned] = await Promise.all([Sale.aggregate<ItemRow>(pipeline("sales")), SaleReturn.aggregate<ItemRow>(pipeline("creditNotes"))]);

  const items = new Map<string, ItemSums>();
  const itemOf = ({ _id, item }: ItemRow) => {
    const variantId = String(_id);
    let entry = items.get(variantId);
    if (!entry) {
      entry = {
        variantId,
        productId: String(item.productId),
        name: item.name,
        sku: item.sku ?? null,
        quantityMilli: 0,
        returnedMilli: 0,
        totalMinor: 0,
        refundedMinor: 0,
        costMinor: 0,
        costedMinor: 0,
        uncostedMinor: 0,
        hasCost: false,
      };
      items.set(variantId, entry);
    }
    return entry;
  };
  const addCost = (entry: ItemSums, row: ItemRow, sign: 1 | -1) => {
    entry.costMinor += sign * row.cost;
    entry.costedMinor += sign * row.costed;
    entry.uncostedMinor += sign * row.uncosted;
    entry.hasCost ||= row.costedLines > 0;
  };
  for (const row of sold) {
    const entry = itemOf(row);
    Object.assign(entry, { quantityMilli: row.quantity, totalMinor: row.total });
    addCost(entry, row, 1);
  }
  for (const row of returned) {
    const entry = itemOf(row);
    Object.assign(entry, { returnedMilli: row.quantity, refundedMinor: row.total });
    addCost(entry, row, -1);
  }
  return [...items.values()];
}

export interface ReportCategory {
  id: string;
  name: string;
  parentId: string | null;
}

/** Each product's category now; products without one (or whose category was deleted) are left out. */
export async function categoriesOfProducts(organizationId: ObjectId, productIds: string[]): Promise<Map<string, ReportCategory>> {
  const products = await Product.find({
    _id: { $in: [...new Set(productIds)] },
    organizationId,
    categoryId: { $ne: null },
    // A deleted product still belongs to its category in past sales.
    isDelete: { $in: [true, false, null] },
  })
    .select("categoryId")
    .lean<{ _id: ObjectId; categoryId: ObjectId }[]>();
  const categories = await Category.find({ _id: { $in: [...new Set(products.map((p) => String(p.categoryId)))] }, organizationId })
    .select("name parentId")
    .lean<{ _id: ObjectId; name: string; parentId?: ObjectId | null }[]>();
  const byId = new Map(
    categories.map((c): [string, ReportCategory] => [
      String(c._id),
      { id: String(c._id), name: c.name, parentId: c.parentId ? String(c.parentId) : null },
    ])
  );
  const result = new Map<string, ReportCategory>();
  for (const product of products) {
    const category = byId.get(String(product.categoryId));
    if (category) result.set(String(product._id), category);
  }
  return result;
}

/**
 * How many sales have at least one item from each category (key "" for items without one).
 * The product → category table travels as two parallel constant arrays, which avoids a join per
 * sale line.
 */
export async function countSalesByCategory(scope: ReportScope, categories: Map<string, ReportCategory>): Promise<Map<string, number>> {
  const entries = [...categories];
  const productIds = entries.map(([productId]) => new mongoose.Types.ObjectId(productId));
  // $indexOfArray gives -1 for a product not in the table, and $arrayElemAt -1 is the last one: "".
  const keys = [...entries.map(([, category]) => category.id), ""];
  const rows = await Sale.aggregate<{ _id: string; count: number }>([
    matchScope(scope, "sales"),
    {
      $project: {
        category: {
          $setUnion: [
            {
              $map: {
                input: "$lines.productId",
                as: "productId",
                in: { $arrayElemAt: [{ $literal: keys }, { $indexOfArray: [{ $literal: productIds }, "$$productId"] }] },
              },
            },
            [],
          ],
        },
      },
    },
    { $unwind: "$category" },
    { $group: { _id: "$category", count: { $sum: 1 } } },
  ]);
  return new Map(rows.map((row) => [row._id, row.count]));
}

// ==========================================
// VAT
// ==========================================

/** Lines sharing one tax treatment (and, when asked, one HSN/SAC code and unit). */
export interface TaxLineSums {
  trn: string;
  taxPreference: "standard" | "zero_rated" | "exempt" | "out_of_scope";
  name: string | null;
  rate: number;
  hsnOrSac: string | null;
  unit: string | null;
  quantity: number;
  taxable: number;
  tax: number;
  components: { name: string; rate: number; amount: number }[];
}

type TaxLineKey = Pick<TaxLineSums, "trn" | "taxPreference" | "name" | "rate" | "hsnOrSac" | "unit">;

async function taxLines(model: Source, scope: ReportScope, byHsn: boolean): Promise<TaxLineSums[]> {
  const _id = {
    trn: "$seller.taxRegistrationNumber",
    taxPreference: "$lines.taxPreference",
    name: { $ifNull: ["$lines.taxRate.name", null] },
    rate: { $ifNull: ["$lines.taxRate.rate", 0] },
    hsnOrSac: byHsn ? { $ifNull: ["$lines.hsnOrSac", null] } : null,
    unit: byHsn ? "$lines.unit" : null,
  };
  const pipeline: PipelineStage[] = [
    // Plain receipts come from stores with no tax number.
    matchScope(scope, model, { invoiceType: { $ne: "plain" } }),
    { $project: { "seller.taxRegistrationNumber": 1, lines: 1 } },
    { $unwind: "$lines" },
    {
      $facet: {
        lines: [
          {
            $group: {
              _id,
              quantity: { $sum: "$lines.quantityMilli" },
              taxable: { $sum: "$lines.taxableMinor" },
              tax: { $sum: "$lines.taxMinor" },
            },
          },
        ],
        components: [
          { $unwind: "$lines.taxComponents" },
          {
            $group: {
              _id: { ..._id, component: "$lines.taxComponents.name", componentRate: "$lines.taxComponents.rate" },
              amount: { $sum: "$lines.taxComponents.amountMinor" },
            },
          },
        ],
      },
    },
  ];
  interface Result {
    lines: { _id: TaxLineKey; quantity: number; taxable: number; tax: number }[];
    components: { _id: TaxLineKey & { component: string; componentRate: number }; amount: number }[];
  }
  const [result] = model === "sales" ? await Sale.aggregate<Result>(pipeline) : await SaleReturn.aggregate<Result>(pipeline);

  const keyOf = (key: TaxLineKey) => JSON.stringify([key.trn, key.taxPreference, key.name, key.rate, key.hsnOrSac, key.unit]);
  const rows = new Map(
    result.lines.map(({ _id: key, ...sums }): [string, TaxLineSums] => [keyOf(key), { ...key, ...sums, components: [] }])
  );
  for (const { _id: key, amount } of result.components) {
    rows.get(keyOf(key))!.components.push({ name: key.component, rate: key.componentRate, amount });
  }
  return [...rows.values()];
}

export async function sumTaxLines(scope: ReportScope, byHsn: boolean) {
  const [sales, creditNotes] = await Promise.all([taxLines("sales", scope, byHsn), taxLines("creditNotes", scope, byHsn)]);
  return { sales, creditNotes };
}

export interface TaxDocumentSums {
  _id: { trn: string | null; invoiceType: "full" | "simplified" | "plain"; storeId: ObjectId };
  count: number;
  taxable: number;
  tax: number;
  total: number;
  seller: { at: Date; legalName: string };
}

/** Invoices and credit notes per tax number (as printed on them), type and store. */
export async function sumTaxDocuments(scope: ReportScope) {
  const pipeline = (source: Source): PipelineStage[] => [
    matchScope(scope, source),
    {
      $group: {
        _id: { trn: { $ifNull: ["$seller.taxRegistrationNumber", null] }, invoiceType: "$invoiceType", storeId: "$storeId" },
        count: { $sum: 1 },
        taxable: { $sum: "$totals.taxableMinor" },
        tax: { $sum: "$totals.taxMinor" },
        total: { $sum: "$totals.totalMinor" },
        seller: latest({ legalName: "$seller.legalName" }),
      },
    },
  ];
  const [sales, creditNotes] = await Promise.all([
    Sale.aggregate<TaxDocumentSums>(pipeline("sales")),
    SaleReturn.aggregate<TaxDocumentSums>(pipeline("creditNotes")),
  ]);
  return { sales, creditNotes };
}

// ==========================================
// Cash
// ==========================================

/** The shifts that opened at the store on the day, with what the cash section needs. */
export function shiftsOfDay(organizationId: ObjectId, storeId: ObjectId, date: string) {
  return Shift.find({ organizationId, storeId, date })
    .select(
      "isOpen openingCashMinor salesCashMinor refundsCashMinor payInsMinor payOutsMinor dropsMinor expectedAtCloseMinor countedMinor varianceMinor"
    )
    .lean<IShift[]>();
}
