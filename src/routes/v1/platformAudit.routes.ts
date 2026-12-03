/**
 * Purpose: Platform Audit Routes.
 * Super Admin-only read access to the audit log across every organization.
 */

import { Router } from "express";
import { authenticateSuperAdmin } from "../../middleware/platformAuth.middleware";
import { list } from "../../controllers/platformAudit.controller";

const platformAuditRouter = Router();

platformAuditRouter.use(authenticateSuperAdmin);

platformAuditRouter.get("/", list);

export default platformAuditRouter;
