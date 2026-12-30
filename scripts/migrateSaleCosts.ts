/**
 * Purpose: CLI Migration Script: fills the cost of each line on existing sales and credit notes
 * from the stock ledger, for the profit figures in reports.
 * See src/services/saleCostsMigration.service.ts. Part of `npm run migrate`; safe to run repeatedly.
 *
 * Usage:
 *   npm run migrate:sale-costs
 */

import { connectDB, disconnectDB } from "../src/config/db.config";
import { backfillSaleCosts } from "../src/services/saleCostsMigration.service";

async function run() {
  console.log("🚀 Filling the cost of past sales from the stock ledger...");

  await connectDB();

  try {
    const { updated, remaining } = await backfillSaleCosts();
    console.log(updated === 0 ? "✅ No sale needed a cost." : `✅ Updated ${updated} sale(s) and their credit notes.`);
    if (remaining > 0) {
      console.warn(`⚠️ ${remaining} sale(s) kept changing during the run. Run it again.`);
      process.exitCode = 1;
    }
  } finally {
    await disconnectDB();
  }
}

run().catch((error) => {
  console.error("❌ Sale cost backfill failed:", error);
  process.exitCode = 1;
});
