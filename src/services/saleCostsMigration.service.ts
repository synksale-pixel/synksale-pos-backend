/**
 * Purpose: Fills `costMinor` on the lines of sales and credit notes made before it existed (run by
 * `npm run migrate`, safe to repeat), so profit figures reach back in time.
 *
 * The cost is what the stock ledger took off the shelf for the sale. Items without tracked stock,
 * or whose stock never had a cost, get null (not known): their cost price at the time is not on
 * record, and today's could be wrong.
 *
 * A sale's credit notes are written before the sale, and the sale only if it has not changed since
 * it was read. A return made meanwhile therefore leaves the sale for the next pass, and a run that
 * stops halfway is finished by the next one. Runs outside any request context, so it is unscoped.
 * Goes through the raw collections: neither document's `updatedAt` should move.
 */

import mongoose from "mongoose";
import { Sale, ISale } from "../models/sale.model";
import { SaleReturn, ISaleReturn } from "../models/saleReturn.model";
import { StockMovement } from "../models/stockMovement.model";
import { returnLineCost } from "./saleReturnMath";

type ObjectId = mongoose.Types.ObjectId;
type WithId<T> = T & { _id: ObjectId };

const BATCH = 500;
const MAX_PASSES = 5;
const WITHOUT_COST = { "lines.0": { $exists: true }, "lines.costMinor": { $exists: false } };

function groupBy<T>(rows: T[], keyOf: (row: T) => string) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}

/** Fills one batch; returns how many sales were written. */
async function fillBatch(sales: WithId<ISale>[]): Promise<number> {
  const ids = sales.map((sale) => sale._id);
  const organizations = [...new Set(sales.map((sale) => String(sale.organizationId)))].map((id) => new mongoose.Types.ObjectId(id));
  const [movements, returns] = await Promise.all([
    // `_id` order is the order of the sale's lines, for a variant on two of them.
    StockMovement.find({ organizationId: { $in: organizations }, "source.type": "sale", "source.id": { $in: ids } })
      .select("variantId unitCostMinor valueChangeMinor source.id")
      .sort({ _id: 1 })
      .lean(),
    SaleReturn.find({ organizationId: { $in: organizations }, saleId: { $in: ids } })
      .select("saleId lines")
      .sort({ createdAt: 1, _id: 1 })
      .lean<WithId<ISaleReturn>[]>(),
  ]);
  const movementsOf = groupBy(movements, (m) => `${m.source.id}:${m.variantId}`);
  const returnsOf = groupBy(returns, (r) => String(r.saleId));

  const saleWrites = [];
  const returnWrites = [];
  for (const sale of sales) {
    const lines = sale.lines.map((line) => {
      const movement = movementsOf.get(`${sale._id}:${line.variantId}`)?.shift();
      const known = movement && (movement.unitCostMinor > 0 || movement.valueChangeMinor !== 0);
      return { ...line, costMinor: known ? Math.abs(movement.valueChangeMinor) : null };
    });
    const lineById = new Map(lines.map((line) => [String(line._id), line]));
    const returnedMilli = new Map<string, number>();
    for (const creditNote of returnsOf.get(String(sale._id)) ?? []) {
      const $set: Record<string, number | null> = {};
      creditNote.lines.forEach((returned, index) => {
        const id = String(returned.saleLineId);
        const line = lineById.get(id);
        const before = returnedMilli.get(id) ?? 0;
        $set[`lines.${index}.costMinor`] = line ? returnLineCost(line, before, returned.quantityMilli, returned.restocked) : null;
        returnedMilli.set(id, before + returned.quantityMilli);
      });
      returnWrites.push({ updateOne: { filter: { _id: creditNote._id }, update: { $set } } });
    }
    const $set = Object.fromEntries(lines.map((line, index) => [`lines.${index}.costMinor`, line.costMinor]));
    saleWrites.push({ updateOne: { filter: { _id: sale._id, updatedAt: sale.updatedAt }, update: { $set } } });
  }
  if (returnWrites.length) await SaleReturn.collection.bulkWrite(returnWrites, { ordered: false });
  return (await Sale.collection.bulkWrite(saleWrites, { ordered: false })).matchedCount;
}

export async function backfillSaleCosts(): Promise<{ updated: number; remaining: number }> {
  let updated = 0;
  for (let pass = 1; pass <= MAX_PASSES; pass += 1) {
    let after: ObjectId | null = null;
    for (;;) {
      const sales: WithId<ISale>[] = await Sale.find({ ...WITHOUT_COST, ...(after ? { _id: { $gt: after } } : {}) })
        .select("organizationId lines updatedAt")
        .sort({ _id: 1 })
        .limit(BATCH)
        .lean<WithId<ISale>[]>();
      if (sales.length === 0) break;
      updated += await fillBatch(sales);
      after = sales[sales.length - 1]._id;
    }
    if (!(await Sale.exists(WITHOUT_COST))) return { updated, remaining: 0 };
  }
  return { updated, remaining: await Sale.countDocuments(WITHOUT_COST) };
}
