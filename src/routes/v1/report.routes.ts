/**
 * Purpose: Report Routes (Phase 4e).
 * - storeReportRouter, mounted at /stores/:storeId/reports.
 * - reportRouter, mounted at /reports: across stores (an optional ?storeId= is verified by
 *   scopeToStore like a path store).
 * A deactivated store's reports stay readable. The daily and sales reports need two permissions at
 * the same store, which the service checks; the gate here only turns away callers with neither.
 */

import { Router } from "express";
import { authenticate, authorize, authorizeAnyScope, scopeToStoreAllowInactive } from "../../middleware/rbac.middleware";
import { daily, sales, salesItems, vat } from "../../controllers/report.controller";

export const storeReportRouter = Router({ mergeParams: true });

storeReportRouter.use(authenticate);

storeReportRouter.get("/daily", scopeToStoreAllowInactive, authorize("report:view_store"), daily);

export const reportRouter = Router();

reportRouter.use(authenticate);

reportRouter.get("/sales", scopeToStoreAllowInactive, authorizeAnyScope("report:view_store"), sales);
reportRouter.get("/sales/items", scopeToStoreAllowInactive, authorizeAnyScope("report:view_store"), salesItems);
reportRouter.get("/vat", scopeToStoreAllowInactive, authorize("report:view_org"), vat);
