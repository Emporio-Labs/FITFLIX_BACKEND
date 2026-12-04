import { Router } from "express";
import {
	adminAmendUserPhone,
	adminUserStepUp,
	createUser,
	deleteUserById,
	getAllUsers,
	getMyMedicalReports,
	getMyUser,
	getMyUserBcaMetrics,
	getMyUserReports,
	getOnboardingProfile,
	getReportSignedUrl,
	getUserBcaMetrics,
	getUserById,
	getUserPhoneHistory,
	onboardUser,
	syncMyBcaMetrics,
	updateAssignedTrainer,
	updateMyPassword,
	updateUserById,
} from "../controllers/user.controller";
import { requireStepUp } from "../middleware/community-admin.middleware";
import { authenticateToken } from "../middleware/jwt-auth.middleware";
import { authorize } from "../middleware/rbac.middleware";
import { branchGuard } from "../middleware/branch-guard.middleware";
import User from "../models/User";

const userRouter = Router();

// Staff only open members of their own branch (FX-21 / US-QA-01).
const userBranch = branchGuard(User, "homeLocationId");

userRouter.use(authenticateToken);
userRouter.post("/", authorize(["admin"]), createUser);
userRouter.post("/admin/step-up", authorize(["admin"]), adminUserStepUp);
userRouter.get(
	"/",
	authorize(["admin", "doctor", "nutritionist", "sports_scientist", "trainer", "frontdesk"]),
	getAllUsers,
);
userRouter.get("/me", authorize(["user"]), getMyUser);
userRouter.get("/me/reports", authorize(["user"]), getMyUserReports);
userRouter.get("/me/medical-reports", authorize(["user"]), getMyMedicalReports);
userRouter.get("/me/bca-metrics", authorize(["user"]), getMyUserBcaMetrics);
userRouter.post(
	"/me/bca-metrics/sync",
	authorize(["user"]),
	syncMyBcaMetrics,
);
userRouter.patch("/me/password", authorize(["user"]), updateMyPassword);
userRouter.get(
	"/:id",
	authorize(["admin", "doctor", "nutritionist", "sports_scientist", "trainer", "frontdesk", "user"]),
	userBranch,
	getUserById,
);
userRouter.get(
	"/:id/onboarding-profile",
	authorize(["admin", "doctor", "nutritionist", "sports_scientist", "trainer", "frontdesk", "user"]),
	userBranch,
	getOnboardingProfile,
);
userRouter.get(
	"/:id/reports/:reportId/url",
	authorize(["admin", "doctor", "nutritionist", "sports_scientist", "trainer", "frontdesk"]),
	userBranch,
	getReportSignedUrl,
);
userRouter.get(
	"/:id/bca-metrics",
	authorize(["admin", "frontdesk", "sports_scientist", "nutritionist", "trainer"]),
	userBranch,
	getUserBcaMetrics,
);
userRouter.patch("/:id/onboard", authorize(["admin", "user"]), onboardUser);
userRouter.patch(
	"/:id/assigned-trainer",
	authorize(["admin"]),
	updateAssignedTrainer,
);
userRouter.patch(
	"/:id/phone/admin",
	authorize(["admin"]),
	requireStepUp,
	adminAmendUserPhone,
);
userRouter.get(
	"/:id/phone-history",
	authorize(["admin", "frontdesk"]),
	userBranch,
	getUserPhoneHistory,
);
userRouter.patch("/:id", authorize(["admin", "user"]), updateUserById);
userRouter.delete("/:id", authorize(["admin"]), deleteUserById);

export default userRouter;

