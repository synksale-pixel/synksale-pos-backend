/**
 * Purpose: Shift Report Routes.
 * - storeShiftReportRouter, mounted at /stores/:storeId/shift-reports. A deactivated store's
 *   reports stay readable. GET one lets the shift's own cashier in without `shift:read`, so that
 *   rule is in the service.
 * - shiftReportRouter, mounted at /shift-reports: across stores (an optional ?storeId= is verified
 *   by scopeToStore like a path store).
 * The report by shift id is on the shift router (GET /stores/:storeId/shifts/:shiftId/report).
 */

import { Router } from "express";
import { authenticate, authorize, authorizeAnyScope, scopeToStoreAllowInactive } from "../../middleware/rbac.middleware";
import { getOne, listForOrganization, listForStore, markAllRead, markRead } from "../../controllers/shiftReport.controller";

export const storeShiftReportRouter = Router({ mergeParams: true });

storeShiftReportRouter.use(authenticate);

storeShiftReportRouter.get("/", scopeToStoreAllowInactive, authorize("shift:read"), listForStore);
storeShiftReportRouter.get("/:reportId", scopeToStoreAllowInactive, getOne);
storeShiftReportRouter.post("/:reportId/read", scopeToStoreAllowInactive, authorize("shift:read"), markRead);

export const shiftReportRouter = Router();

shiftReportRouter.use(authenticate);

shiftReportRouter.get("/", scopeToStoreAllowInactive, authorizeAnyScope("shift:read"), listForOrganization);
shiftReportRouter.post("/read-all", scopeToStoreAllowInactive, authorizeAnyScope("shift:read"), markAllRead);
