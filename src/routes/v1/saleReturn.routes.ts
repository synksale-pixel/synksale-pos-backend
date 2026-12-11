/**
 * Purpose: Sale Return Routes (Phase 4d).
 * - storeApprovalRouter, mounted at /stores/:storeId/approvals: POST / on an ACTIVE store, by a
 *   till user with `sale:create` there; who may approve is checked in the service.
 * - storeReturnRouter, mounted at /stores/:storeId/returns: GET / lists the store's returns and
 *   voids, GET /:returnId reprints one; also at a deactivated store. `sale:read` (everything) or
 *   `sale:create` (the caller's own) is decided in the service.
 * - returnRouter, mounted at /returns: the list across stores (an optional ?storeId= is verified by
 *   scopeToStore like a path store).
 * - POST /stores/:storeId/sales/:saleId/returns and /void live on the sale router (sale.routes.ts).
 *
 * Mounted before the store stock router, whose scopeToStore refuses deactivated stores.
 */

import { Router } from "express";
import { validateRequest } from "../../middleware/validateRequest.middleware";
import { authenticate, authorize, authorizeAnyScope, scopeToStore, scopeToStoreAllowInactive } from "../../middleware/rbac.middleware";
import { createApprovalSchema } from "../../validators/saleReturn.validator";
import { approve, getReturn, listForOrganization, listForStore } from "../../controllers/saleReturn.controller";

// mergeParams: the :storeId of the mount path is what scopeToStore reads.
export const storeApprovalRouter = Router({ mergeParams: true });

storeApprovalRouter.use(authenticate);

storeApprovalRouter.post("/", scopeToStore, authorize("sale:create"), validateRequest(createApprovalSchema), approve);

export const storeReturnRouter = Router({ mergeParams: true });

storeReturnRouter.use(authenticate);

storeReturnRouter.get("/", scopeToStoreAllowInactive, listForStore);
storeReturnRouter.get("/:returnId", scopeToStoreAllowInactive, getReturn);

export const returnRouter = Router();

returnRouter.use(authenticate);

returnRouter.get("/", scopeToStoreAllowInactive, authorizeAnyScope("sale:create", "sale:read"), listForOrganization);
