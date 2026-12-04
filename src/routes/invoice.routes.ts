import { Router } from "express";
import {
	createInvoiceHandler,
	getInvoiceByIdHandler,
	getInvoicePdfHandler,
	listInvoicesHandler,
	updateInvoiceStatusHandler,
} from "../controllers/invoice.controller";
import { authenticateToken } from "../middleware/jwt-auth.middleware";
import { authorize } from "../middleware/rbac.middleware";
import { branchGuard } from "../middleware/branch-guard.middleware";
import Invoice from "../models/Invoice";

const invoiceRouter = Router();
const invoiceBranch = branchGuard(Invoice, "locationId");

invoiceRouter.use(authenticateToken);

invoiceRouter.post(
	"/",
	authorize(["admin", "frontdesk"]),
	createInvoiceHandler,
);
invoiceRouter.get("/", authorize(["admin", "frontdesk"]), listInvoicesHandler);
invoiceRouter.get(
	"/:id",
	authorize(["admin", "frontdesk"]),
	invoiceBranch,
	getInvoiceByIdHandler,
);
invoiceRouter.patch(
	"/:id/status",
	authorize(["admin", "frontdesk"]),
	invoiceBranch,
	updateInvoiceStatusHandler,
);
invoiceRouter.get(
	"/:id/pdf",
	authorize(["admin", "frontdesk"]),
	invoiceBranch,
	getInvoicePdfHandler,
);

export default invoiceRouter;
