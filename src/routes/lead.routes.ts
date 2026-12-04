import { Router } from "express";
import {
	convertLeadToUser,
	createLead,
	createPublicLead,
	deleteLeadById,
	getAllLeads,
	getLeadById,
	getLeadStats,
	updateLeadById,
} from "../controllers/lead.controller";
import {
	createLeadActivity,
	getLeadActivities,
	getLeadAnalytics,
	getLeadOutcomes,
} from "../controllers/lead-activity.controller";
import { verifyLeadCaptcha } from "../middleware/captcha.middleware";
import { authenticateToken } from "../middleware/jwt-auth.middleware";
import { requireLeadAccess } from "../middleware/lead-access.middleware";
import { publicLeadCaptureRateLimit } from "../middleware/public-rate-limit.middleware";
import { authorize } from "../middleware/rbac.middleware";
import { branchGuard } from "../middleware/branch-guard.middleware";
import Lead from "../models/Lead";

const leadRouter = Router();
const leadBranch = branchGuard(Lead, "locationId");

leadRouter.post(
	"/public-capture",
	publicLeadCaptureRateLimit,
	verifyLeadCaptcha,
	createPublicLead,
);

leadRouter.use(authenticateToken);

// Any trainer can add a lead (a referral); seeing and working leads needs
// an admin to grant it (Trainer.canAccessLeads).
const worker = [
	authorize(["admin", "frontdesk", "trainer"]),
	requireLeadAccess,
];

leadRouter.post(
	"/",
	authorize(["admin", "frontdesk", "trainer"]),
	createLead,
);
leadRouter.get("/", ...worker, getAllLeads);
leadRouter.get("/stats", ...worker, getLeadStats);
leadRouter.get("/outcomes", ...worker, getLeadOutcomes);
leadRouter.get("/analytics", authorize(["admin", "frontdesk"]), getLeadAnalytics);
leadRouter.get("/:id", ...worker, leadBranch, getLeadById);
leadRouter.patch("/:id", ...worker, leadBranch, updateLeadById);
leadRouter.get("/:id/activities", ...worker, leadBranch, getLeadActivities);
leadRouter.post("/:id/activities", ...worker, leadBranch, createLeadActivity);
leadRouter.delete("/:id", authorize(["admin", "frontdesk"]), leadBranch, deleteLeadById);
leadRouter.post(
	"/:id/convert",
	authorize(["admin", "frontdesk"]),
	leadBranch,
	convertLeadToUser,
);

export default leadRouter;
