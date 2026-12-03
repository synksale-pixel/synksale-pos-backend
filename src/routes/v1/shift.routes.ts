/**
 * Purpose: Shift Routes (Phase 4b-1).
 * - storeShiftRouter, mounted at /stores/:storeId/shifts. Opening needs an ACTIVE store and
 *   `sale:create`; everything else lets a deactivated store through so its running shifts can
 *   still be read and closed. Per-shift rules (own shift, shift:read, shift:manage) are in the
 *   service.
 * - shiftRouter, mounted at /shifts: the caller's running shift, and the list across stores
 *   (an optional ?storeId= is verified by scopeToStore like a path store).
 *
 * The store router is mounted before the store stock router, whose scopeToStore refuses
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
import { closeShiftSchema, openShiftSchema, startBreakSchema } from "../../validators/shift.validator";
import {
  open,
  current,
  listForStore,
  listForOrganization,
  getOne,
  breakStart,
  breakEnd,
  close,
} from "../../controllers/shift.controller";

// mergeParams: the :storeId of the mount path is what scopeToStore reads.
export const storeShiftRouter = Router({ mergeParams: true });

storeShiftRouter.use(authenticate);

storeShiftRouter.post("/", scopeToStore, authorize("sale:create"), validateRequest(openShiftSchema), open);
storeShiftRouter.get("/", scopeToStoreAllowInactive, listForStore);
storeShiftRouter.get("/:shiftId", scopeToStoreAllowInactive, getOne);
storeShiftRouter.post(
  "/:shiftId/breaks",
  scopeToStoreAllowInactive,
  authorize("sale:create"),
  validateRequest(startBreakSchema),
  breakStart
);
storeShiftRouter.post("/:shiftId/breaks/end", scopeToStoreAllowInactive, authorize("sale:create"), breakEnd);
storeShiftRouter.post("/:shiftId/close", scopeToStoreAllowInactive, validateRequest(closeShiftSchema), close);

export const shiftRouter = Router();

shiftRouter.use(authenticate);

shiftRouter.get("/current", current);
shiftRouter.get("/", scopeToStoreAllowInactive, authorizeAnyScope("sale:create", "shift:read"), listForOrganization);
