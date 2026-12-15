/**
 * Purpose: Shift and Cash Drawer Routes (Phase 4b).
 * - storeShiftRouter, mounted at /stores/:storeId/shifts. Opening needs an ACTIVE store and
 *   `sale:create`; everything else lets a deactivated store through so its running shifts can
 *   still be read and closed. Per-shift rules (own shift, shift:read, shift:manage) are in the
 *   service.
 * - shiftRouter, mounted at /shifts: the caller's running shift, and the list across stores
 *   (an optional ?storeId= is verified by scopeToStore like a path store).
 * - storeCashierRouter, mounted at /stores/:storeId/cashiers (4d-3): GET / names everyone who has
 *   worked a shift there, for list filters; `sale:read` at the store, not `user:read`.
 *   cashierRouter, mounted at /cashiers: the same across stores, with an optional ?storeId=.
 * - storeCashMovementRouter (/stores/:storeId/cash-movements) and cashMovementRouter
 *   (/cash-movements): the Movements tab, per store and across stores. Recording a movement is
 *   on the shift (POST .../shifts/:shiftId/cash-movements, with an Idempotency-Key header).
 *
 * The store routers are mounted before the store stock router, whose scopeToStore refuses
 * deactivated stores.
 */

import { Router } from "express";
import { validateRequest } from "../../middleware/validateRequest.middleware";
import {
  authenticate,
  authorize,
  authorizeAnyScope,
  scopeToStore,
  scopeToStoreAllowInactive,
} from "../../middleware/rbac.middleware";
import { requireIdempotencyKey } from "../../middleware/idempotency.middleware";
import {
  cashMovementSchema,
  closeShiftSchema,
  midCountSchema,
  openShiftSchema,
  startBreakSchema,
} from "../../validators/shift.validator";
import {
  open,
  current,
  listForStore,
  listForOrganization,
  getOne,
  breakStart,
  breakEnd,
  close,
  midCount,
  cashMovement,
  movementsForStore,
  movementsForOrganization,
  cashiersForStore,
  cashiersForOrganization,
} from "../../controllers/shift.controller";
import { getForShift as getReportForShift } from "../../controllers/shiftReport.controller";

// mergeParams: the :storeId of the mount path is what scopeToStore reads.
export const storeShiftRouter = Router({ mergeParams: true });

storeShiftRouter.use(authenticate);

storeShiftRouter.post("/", scopeToStore, authorize("sale:create"), validateRequest(openShiftSchema), open);
storeShiftRouter.get("/", scopeToStoreAllowInactive, listForStore);
storeShiftRouter.get("/:shiftId", scopeToStoreAllowInactive, getOne);
storeShiftRouter.get("/:shiftId/report", scopeToStoreAllowInactive, getReportForShift);
storeShiftRouter.post(
  "/:shiftId/breaks",
  scopeToStoreAllowInactive,
  authorize("sale:create"),
  validateRequest(startBreakSchema),
  breakStart
);
storeShiftRouter.post("/:shiftId/breaks/end", scopeToStoreAllowInactive, authorize("sale:create"), breakEnd);
storeShiftRouter.post("/:shiftId/close", scopeToStoreAllowInactive, validateRequest(closeShiftSchema), close);
// Who may count or move the drawer (own cashier or shift:manage) is decided in the service.
storeShiftRouter.post("/:shiftId/counts", scopeToStoreAllowInactive, validateRequest(midCountSchema), midCount);
storeShiftRouter.post(
  "/:shiftId/cash-movements",
  scopeToStoreAllowInactive,
  validateRequest(cashMovementSchema),
  requireIdempotencyKey,
  cashMovement
);

export const shiftRouter = Router();

shiftRouter.use(authenticate);

shiftRouter.get("/current", current);
shiftRouter.get("/", scopeToStoreAllowInactive, authorizeAnyScope("sale:create", "shift:read"), listForOrganization);

export const storeCashMovementRouter = Router({ mergeParams: true });

storeCashMovementRouter.use(authenticate);

storeCashMovementRouter.get("/", scopeToStoreAllowInactive, movementsForStore);

export const cashMovementRouter = Router();

cashMovementRouter.use(authenticate);

cashMovementRouter.get(
  "/",
  scopeToStoreAllowInactive,
  authorizeAnyScope("sale:create", "shift:read"),
  movementsForOrganization
);

export const storeCashierRouter = Router({ mergeParams: true });

storeCashierRouter.use(authenticate);

storeCashierRouter.get("/", scopeToStoreAllowInactive, authorize("sale:read"), cashiersForStore);

export const cashierRouter = Router();

cashierRouter.use(authenticate);

cashierRouter.get("/", scopeToStoreAllowInactive, authorizeAnyScope("sale:read"), cashiersForOrganization);
