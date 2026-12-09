/**
 * Purpose: CLI Migration Script: fills each customer's totalSpent and lastSaleAt from their
 * existing sales (Phase 4c-3). See src/services/customerTotalsMigration.service.ts.
 * Part of `npm run migrate`; safe to run repeatedly.
 *
 * Usage:
 *   npm run migrate:customer-totals
 */

import { connectDB, disconnectDB } from "../src/config/db.config";
import { backfillCustomerTotals } from "../src/services/customerTotalsMigration.service";

async function run() {
  console.log("🚀 Filling customers' totalSpent and lastSaleAt from their sales...");

  await connectDB();

  try {
    const { updated, retried, skipped } = await backfillCustomerTotals();
    console.log(`✅ Updated ${updated} customer(s) with sales (${retried} recounted after a sale during the run).`);
    if (skipped > 0) {
      console.warn(`⚠️ ${skipped} customer(s) skipped: saleCount does not match their sales. Run again or check them.`);
      process.exitCode = 1;
    }
  } finally {
    await disconnectDB();
  }
}

run().catch((error) => {
  console.error("❌ Customer totals backfill failed:", error);
  process.exitCode = 1;
});
