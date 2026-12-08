/**
 * Purpose: Sale Routes (Phase 4c checkout), mounted at /stores/:storeId/sales.
 * - POST /: an ACTIVE store (scopeToStore), `sale:create` there, a valid body and an
 *   Idempotency-Key. The shift, discount and price-override rules are in the service.
 * - GET /:saleId: a deactivated store's sales can still be reprinted; `sale:read` or the own
 *   cashier is checked in the service.
 * The lists (GET / and GET /sales across stores) arrive with 4c-2.
 *
 * Mounted before the store stock router, whose scopeToStore refuses deactivated stores.
 */

import { Router } from "express";
import { validateRequest } from "../../middleware/validateRequest.middleware";
import { authenticate, authorize, scopeToStore, scopeToStoreAllowInactive } from "../../middleware/rbac.middleware";
import { requireIdempotencyKey } from "../../middleware/idempotency.middleware";
import { createSaleSchema } from "../../validators/sale.validator";
import { create, getOne } from "../../controllers/sale.controller";

// mergeParams: the :storeId of the mount path is what scopeToStore reads.
export const storeSaleRouter = Router({ mergeParams: true });

storeSaleRouter.use(authenticate);

storeSaleRouter.post("/", scopeToStore, authorize("sale:create"), validateRequest(createSaleSchema), requireIdempotencyKey, create);
storeSaleRouter.get("/:saleId", scopeToStoreAllowInactive, getOne);
