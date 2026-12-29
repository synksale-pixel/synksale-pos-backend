/**
 * Purpose: Single mounting point for all v1 feature routes.
 * This barrel router facilitates versioned API routing.
 */

import { Router, Request, Response } from "express";
import { ApiResponse } from "../../utils/ApiResponse";
import platformAuthRouter from "./platformAuth.routes";
import platformOrganizationRouter from "./platformOrganization.routes";
import platformAuditRouter from "./platformAudit.routes";
import tenantAuthRouter from "./tenantAuth.routes";
import userRouter from "./user.routes";
import roleRouter from "./role.routes";
import storeRouter from "./store.routes";
import organizationRouter from "./organization.routes";
import taxRateRouter from "./taxRate.routes";
import categoryRouter from "./category.routes";
import productRouter from "./product.routes";
import { storeStockRouter, stockTransferRouter } from "./stock.routes";
import vendorRouter from "./vendor.routes";
import customerRouter from "./customer.routes";
import { storeRegisterRouter } from "./register.routes";
import { storeShiftRouter, shiftRouter, storeCashMovementRouter, cashMovementRouter, storeCashierRouter, cashierRouter } from "./shift.routes";
import { storeShiftReportRouter, shiftReportRouter } from "./shiftReport.routes";
import { storeReportRouter, reportRouter } from "./report.routes";
import { storeTillRouter } from "./till.routes";
import { storeSaleRouter, saleRouter } from "./sale.routes";
import { returnRouter, storeApprovalRouter, storeReturnRouter } from "./saleReturn.routes";
import { storePurchaseOrderRouter, purchaseOrderRouter } from "./purchaseOrder.routes";
import { storeGoodsReceiptRouter, goodsReceiptRouter } from "./goodsReceipt.routes";
import { billRouter, vendorPaymentRouter } from "./bill.routes";
import { storeVendorReturnRouter, vendorReturnRouter, debitNoteRouter } from "./vendorReturn.routes";

const v1Router = Router();

/**
 * GET /api/v1/health
 * Public health check endpoint for API consumers.
 * Distinguishes from infrastructure health check (/health) by outputting a standard ApiResponse.
 */
v1Router.get("/health", (_req: Request, res: Response) => {
  const response = new ApiResponse(
    200,
    { timestamp: new Date().toISOString() },
    "OK"
  );
  res.status(response.statusCode).json(response);
});

// Feature routers will be mounted here as they're built, e.g.:
v1Router.use("/platform/auth", platformAuthRouter);
v1Router.use("/platform/organizations", platformOrganizationRouter);
v1Router.use("/platform/audit-logs", platformAuditRouter);
v1Router.use("/auth", tenantAuthRouter);
v1Router.use("/users", userRouter);
v1Router.use("/roles", roleRouter);
v1Router.use("/stores", storeRouter);
// Before the stock router: its scopeToStore refuses deactivated stores, which PO, receipt and return reads allow.
v1Router.use("/stores/:storeId/purchase-orders", storePurchaseOrderRouter);
v1Router.use("/stores/:storeId/goods-receipts", storeGoodsReceiptRouter);
v1Router.use("/stores/:storeId/vendor-returns", storeVendorReturnRouter);
v1Router.use("/stores/:storeId/registers", storeRegisterRouter);
v1Router.use("/stores/:storeId/shifts", storeShiftRouter);
v1Router.use("/stores/:storeId/shift-reports", storeShiftReportRouter);
v1Router.use("/stores/:storeId/reports", storeReportRouter);
v1Router.use("/stores/:storeId/cash-movements", storeCashMovementRouter);
v1Router.use("/stores/:storeId/cashiers", storeCashierRouter);
v1Router.use("/stores/:storeId/till", storeTillRouter);
v1Router.use("/stores/:storeId/sales", storeSaleRouter);
v1Router.use("/stores/:storeId/approvals", storeApprovalRouter);
v1Router.use("/stores/:storeId/returns", storeReturnRouter);
v1Router.use("/stores/:storeId", storeStockRouter);
v1Router.use("/organization", organizationRouter);
v1Router.use("/tax-rates", taxRateRouter);
v1Router.use("/categories", categoryRouter);
v1Router.use("/products", productRouter);
v1Router.use("/stock-transfers", stockTransferRouter);
v1Router.use("/vendors", vendorRouter);
v1Router.use("/customers", customerRouter);
v1Router.use("/shifts", shiftRouter);
v1Router.use("/shift-reports", shiftReportRouter);
v1Router.use("/reports", reportRouter);
v1Router.use("/cash-movements", cashMovementRouter);
v1Router.use("/cashiers", cashierRouter);
v1Router.use("/sales", saleRouter);
v1Router.use("/returns", returnRouter);
v1Router.use("/purchase-orders", purchaseOrderRouter);
v1Router.use("/goods-receipts", goodsReceiptRouter);
v1Router.use("/bills", billRouter);
v1Router.use("/vendor-payments", vendorPaymentRouter);
v1Router.use("/vendor-returns", vendorReturnRouter);
v1Router.use("/debit-notes", debitNoteRouter);

export default v1Router;
