import express from "express";
import {
	bookPersonalTraining,
	cancelBookingHandler,
	rescheduleBookingHandler,
	completeBookingAdmin,
	getAllBookingsAdmin,
	getBookingById,
	getMyBookings,
	getMyPtPackage,
	getTrainerAvailability,
	getTrainerChangeRequestsAdmin,
	getTrainers,
	getTrainerSchedule,
	markNoShowAdmin,
	resolveTrainerChangeRequestAdmin,
	submitTrainerChangeRequest,
	updateTrainerScheduleHandler,
} from "../controllers/unified-booking.controller";
import { authenticateToken } from "../middleware/jwt-auth.middleware";
import { authorize } from "../middleware/rbac.middleware";
import { isInPersonPtBooking, requireInGymMember } from "../utils/member-type";

const router = express.Router();

// ── Public / Semi-Public Discovery ──
router.get("/trainers", getTrainers);
router.get("/trainers/:id/availability", getTrainerAvailability);
router.get("/trainers/:id/schedule", getTrainerSchedule);

// ── Authenticated Trainer Schedule Update ──
router.put(
	"/trainers/:id/schedule",
	authenticateToken,
	authorize(["admin", "frontdesk", "trainer"]),
	updateTrainerScheduleHandler,
);

// ── Member Personal Training Operations ──
router.get("/my-package", authenticateToken, getMyPtPackage);
// US-MB-10: in-person PT is for in-gym members only.
router.post(
	"/bookings",
	authenticateToken,
	requireInGymMember(isInPersonPtBooking),
	bookPersonalTraining,
);
router.get("/my-bookings", authenticateToken, getMyBookings);
router.get("/bookings/:id", authenticateToken, getBookingById);
router.post("/bookings/:id/cancel", authenticateToken, cancelBookingHandler);
router.post("/bookings/:id/reschedule", authenticateToken, rescheduleBookingHandler);
router.patch("/bookings/:id/reschedule", authenticateToken, rescheduleBookingHandler);
router.post(
	"/trainer-change-request",
	authenticateToken,
	submitTrainerChangeRequest,
);

// ── Frontdesk & Admin Operations ──
router.get(
	"/admin/bookings",
	authenticateToken,
	authorize(["admin", "frontdesk", "staff", "trainer"]),
	getAllBookingsAdmin,
);
router.post(
	"/admin/bookings/:id/complete",
	authenticateToken,
	authorize(["admin", "frontdesk", "staff", "trainer"]),
	completeBookingAdmin,
);
router.post(
	"/admin/bookings/:id/no-show",
	authenticateToken,
	authorize(["admin", "frontdesk", "staff", "trainer"]),
	markNoShowAdmin,
);
router.get(
	"/admin/trainer-change-requests",
	authenticateToken,
	authorize(["admin", "frontdesk", "staff"]),
	getTrainerChangeRequestsAdmin,
);
router.post(
	"/admin/trainer-change-requests/:id/resolve",
	authenticateToken,
	authorize(["admin", "frontdesk", "staff"]),
	resolveTrainerChangeRequestAdmin,
);

export default router;
