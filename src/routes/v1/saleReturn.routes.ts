/**
 * Purpose: Sale Return Routes (Phase 4d-1).
 * - storeApprovalRouter, mounted at /stores/:storeId/approvals: POST / on an ACTIVE store, by a
 *   till user with `sale:create` there; who may approve is checked in the service.
 * - storeReturnRouter, mounted at /stores/:storeId/returns: GET /:returnId reprints a credit note,
 *   also at a deactivated store; `sale:read` or the processing cashier is decided in the service.
 * - POST /stores/:storeId/sales/:saleId/returns lives on the sale router (sale.routes.ts).
 *
 * Mounted before the store stock router, whose scopeToStore refuses deactivated stores.
 */

import { Router } from "express";
import { validateRequest } from "../../middleware/validateRequest.middleware";
import { authenticate, authorize, scopeToStore, scopeToStoreAllowInactive } from "../../middleware/rbac.middleware";
import { createApprovalSchema } from "../../validators/saleReturn.validator";
import { approve, getReturn } from "../../controllers/saleReturn.controller";

// mergeParams: the :storeId of the mount path is what scopeToStore reads.
export const storeApprovalRouter = Router({ mergeParams: true });

storeApprovalRouter.use(authenticate);

storeApprovalRouter.post("/", scopeToStore, authorize("sale:create"), validateRequest(createApprovalSchema), approve);

export const storeReturnRouter = Router({ mergeParams: true });

storeReturnRouter.use(authenticate);

storeReturnRouter.get("/:returnId", scopeToStoreAllowInactive, getReturn);
