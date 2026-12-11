/**
 * Purpose: Sale Routes (Phase 4c checkout), mounted at /stores/:storeId/sales.
 * - POST /: an ACTIVE store (scopeToStore), `sale:create` there, a valid body and an
 *   Idempotency-Key. The shift, discount and price-override rules are in the service.
 * - POST /:saleId/returns (4d-1) and POST /:saleId/void (4d-2): as POST /, with the refund and
 *   void rules in their service.
 * - GET / and GET /:saleId: a deactivated store's sales can still be listed and reprinted;
 *   `sale:read` (everything) or `sale:create` (the caller's own) is decided in the service.
 * - saleRouter, mounted at /sales: the list across stores (an optional ?storeId= is verified by
 *   scopeToStore like a path store).
 *
 * Mounted before the store stock router, whose scopeToStore refuses deactivated stores.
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
import { createSaleSchema } from "../../validators/sale.validator";
import { createSaleReturnSchema, voidSaleSchema } from "../../validators/saleReturn.validator";
import { create, getOne, listForOrganization, listForStore } from "../../controllers/sale.controller";
import { createReturn, voidOne } from "../../controllers/saleReturn.controller";

// mergeParams: the :storeId of the mount path is what scopeToStore reads.
export const storeSaleRouter = Router({ mergeParams: true });

storeSaleRouter.use(authenticate);

storeSaleRouter.post("/", scopeToStore, authorize("sale:create"), validateRequest(createSaleSchema), requireIdempotencyKey, create);
storeSaleRouter.get("/", scopeToStoreAllowInactive, listForStore);
storeSaleRouter.get("/:saleId", scopeToStoreAllowInactive, getOne);
// Returns (4d-1): an ACTIVE store, `sale:create` there; refund permissions and approvals in the service.
storeSaleRouter.post(
  "/:saleId/returns",
  scopeToStore,
  authorize("sale:create"),
  validateRequest(createSaleReturnSchema),
  requireIdempotencyKey,
  createReturn
);
// Voids (4d-2): an ACTIVE store, `sale:create` there; the own-shift rule and sale:void (or approval) in the service.
storeSaleRouter.post("/:saleId/void", scopeToStore, authorize("sale:create"), validateRequest(voidSaleSchema), requireIdempotencyKey, voidOne);

export const saleRouter = Router();

saleRouter.use(authenticate);

saleRouter.get("/", scopeToStoreAllowInactive, authorizeAnyScope("sale:create", "sale:read"), listForOrganization);
