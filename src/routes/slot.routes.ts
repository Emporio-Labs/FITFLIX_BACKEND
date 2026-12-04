import { Router } from "express";
import {
	createSlot,
	deleteSlotById,
	getAllSlots,
	getAvailableSlots,
	getSlotById,
	updateSlotById,
} from "../controllers/slot.controller";
import { authenticateToken } from "../middleware/jwt-auth.middleware";
import { authorize } from "../middleware/rbac.middleware";
import { branchGuard } from "../middleware/branch-guard.middleware";
import Slot from "../models/Slots";

const slotRouter = Router();

slotRouter.use(authenticateToken);
slotRouter.get(
	"/",
	authorize(["admin", "trainer", "nutritionist", "sports_scientist", "frontdesk", "user"]),
	getAllSlots,
);
slotRouter.get(
	"/available",
	authorize(["admin", "trainer", "nutritionist", "sports_scientist", "frontdesk", "user"]),
	getAvailableSlots,
);
slotRouter.get(
	"/:id",
	authorize(["admin", "trainer", "nutritionist", "sports_scientist", "frontdesk", "user"]),
	branchGuard(Slot, "locationId"),
	getSlotById,
);
slotRouter.post("/", authorize(["admin"]), createSlot);
slotRouter.patch("/:id", authorize(["admin"]), updateSlotById);
slotRouter.delete("/:id", authorize(["admin"]), deleteSlotById);

export default slotRouter;

