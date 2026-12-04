import mongoose from "mongoose";
import {
	AlertSeverity,
	AlertStatus,
	AlertType,
	AppointmentMode,
	CreditTransactionSource,
	CreditTransactionType,
	MeetingStatus,
	MembershipStatus,
	NotificationChannel,
	NotificationKind,
	ServiceCategory,
	ServiceSubtype,
	TrainerChangeRequestStatus,
	UnifiedBookingStatus,
} from "../models/Enums";
import CreditTransaction from "../models/CreditTransaction";
import Invoice from "../models/Invoice";
import Location from "../models/Location";
import Membership from "../models/Membership";
import OperationalAlert from "../models/OperationalAlert";
import Trainer from "../models/Trainer";
import TrainerChangeRequest from "../models/TrainerChangeRequest";
import UnifiedBooking from "../models/UnifiedBooking";
import User from "../models/User";
import { notify } from "./notification.service";
import { autoResolveOperationalAlerts } from "../controllers/operational-alert.controller";
import { getEffectiveAlertRule } from "../utils/default-alert-rules";
import { emitOperationalAlert } from "./realtime.service";
import { resolveTrainerUserId } from "../utils/expert-user.resolver";
import { executeInTransaction } from "../utils/transaction.util";
import {
	PT_MEMBERSHIP_CLAUSE,
	buildActiveMembershipFilterWith,
	buildActivePtMembershipFilter,
} from "../utils/membership-status.util";
import { resolveBookingTimeContext } from "../utils/location.resolver";
import { hoursUntilZonedDateTime } from "../utils/timezone.util";

export class SlotConflictError extends Error {
	constructor(message = "The selected time slot is already booked or overlaps with another session.") {
		super(message);
		this.name = "SlotConflictError";
	}
}

/** A unique-index violation: the expert/time guard caught a race the read missed. */
const isDuplicateKey = (error: unknown): boolean =>
	(error as { code?: number } | null)?.code === 11000;

export class InsufficientQuotaError extends Error {
	constructor(message = "You have 0 active PT sessions remaining in your current billing cycle.") {
		super(message);
		this.name = "InsufficientQuotaError";
	}
}

export class TrainerLockedError extends Error {
	constructor(message = "You are assigned to a specific coach. You can only book sessions with your assigned coach.") {
		super(message);
		this.name = "TrainerLockedError";
	}
}

export const createPersonalTrainingBooking = async (params: {
	userId: string;
	trainerId: string;
	bookingDate: string | Date;
	startTime: string;
	endTime: string;
	appointmentMode?: AppointmentMode;
	location?: string;
	consumptionModel?: "CREDIT_POOL" | "DIRECT_PURCHASE";
	invoiceId?: string;
}) => {
	const userObjId = new mongoose.Types.ObjectId(params.userId);
	const trainerObjId = new mongoose.Types.ObjectId(params.trainerId);
	const rawDateStr =
		typeof params.bookingDate === "string"
			? params.bookingDate.slice(0, 10)
			: params.bookingDate.toISOString().slice(0, 10);
	const bookingDate = new Date(`${rawDateStr}T00:00:00.000Z`);
	const appointmentMode = params.appointmentMode || AppointmentMode.ONLINE;
	const consumptionModel = params.consumptionModel || "CREDIT_POOL";

	return executeInTransaction(async (session) => {
		// 1. Verify Trainer exists and is active
		const trainer = await Trainer.findById(trainerObjId).session(session);
		if (!trainer || trainer.isActive === false) {
			throw new Error("Selected trainer is not available or inactive.");
		}

		// 2. Assigned Trainer Lock Enforcement
		const activePtMem = await Membership.findOne(
			buildActivePtMembershipFilter(userObjId, new Date()),
		).session(session);

		let assignedTrainerId = activePtMem?.assignedTrainerId;
		let assignedTrainerName = activePtMem?.assignedTrainerName;

		if (!assignedTrainerId) {
			const userDoc = await User.findById(userObjId)
				.select("assignedTrainer")
				.session(session);
			if (userDoc?.assignedTrainer) {
				assignedTrainerId = userDoc.assignedTrainer;
				const tDoc = await Trainer.findById(assignedTrainerId)
					.select("trainerName")
					.session(session);
				assignedTrainerName = tDoc?.trainerName || "";
			}
		}

		if (assignedTrainerId && String(assignedTrainerId) !== String(trainerObjId)) {
			throw new TrainerLockedError(
				`You are assigned to Coach ${assignedTrainerName || "your assigned trainer"}. You can only book sessions with your assigned trainer. To switch trainers, please submit a trainer change request.`,
			);
		}

		// 2. Concurrency check: Range intersection guard for overlapping bookings
		const startOfDay = new Date(bookingDate);
		startOfDay.setUTCHours(0, 0, 0, 0);
		const endOfDay = new Date(bookingDate);
		endOfDay.setUTCHours(23, 59, 59, 999);

		const conflictingBooking = await UnifiedBooking.findOne({
			expertId: trainerObjId,
			bookingDate: { $gte: startOfDay, $lte: endOfDay },
			status: {
				$in: [UnifiedBookingStatus.PENDING, UnifiedBookingStatus.CONFIRMED],
			},
			startTime: { $lt: params.endTime },
			endTime: { $gt: params.startTime },
		}).session(session);

		if (conflictingBooking) {
			throw new SlotConflictError(
				`Trainer ${trainer.trainerName} already has a session booked from ${conflictingBooking.startTime} to ${conflictingBooking.endTime}.`,
			);
		}

		let activeMembership: any = null;
		let creditCostSnapshot = 1;
		let creditsBypassed = false;

		// 3. Quota deduction if using credit pool
		if (consumptionModel === "CREDIT_POOL") {
			const now = new Date();
			activeMembership = await Membership.findOneAndUpdate(
				buildActiveMembershipFilterWith(
					userObjId,
					[
						PT_MEMBERSHIP_CLAUSE,
						// Atomic guard preventing negative balances.
						{ ptSessionsRemaining: { $gte: 1 } },
					],
					now,
				),
				{
					$inc: { ptSessionsRemaining: -1, ptSessionsUsed: 1 },
				},
				{ new: true, session },
			);

			if (!activeMembership) {
				// Check if membership exists but 0 sessions left
				// Expiry-guarded: without the date bounds an expired PT package
				// would produce the "you've used all your sessions" message
				// instead of the correct "no active package" one.
				const existingMembership = await Membership.findOne(
					buildActivePtMembershipFilter(userObjId, now),
				).session(session);

				if (existingMembership) {
					throw new InsufficientQuotaError(
						"You have used all sessions in your active PT plan. Please renew early or purchase a drop-in session.",
					);
				}
				throw new InsufficientQuotaError(
					"No active Personal Training package found for your account.",
				);
			}

			// Log credit audit transaction
			await CreditTransaction.create(
				[
					{
						user: userObjId,
						membership: activeMembership._id,
						amount: 1,
						type: CreditTransactionType.Consume,
						sourceType: CreditTransactionSource.PersonalTraining,
						sourceId: trainerObjId,
						actorRole: "user",
						reason: `Consumed 1 PT Session with ${trainer.trainerName} on ${params.startTime}`,
					},
				],
				{ session },
			);
		} else {
			// Direct In-App Purchase
			creditCostSnapshot = 0;
			creditsBypassed = true;
		}

		// 4. Create Unified Booking record
		const booking = new UnifiedBooking({
			userId: userObjId,
			serviceCategory: ServiceCategory.EXPERT_SESSION,
			serviceSubtype: ServiceSubtype.TRAINER,
			expertId: trainerObjId,
			assignedExpertName: trainer.trainerName,
			packageId: activeMembership?._id || null,
			bookingDate,
			startTime: params.startTime,
			endTime: params.endTime,
			appointmentMode,
			location:
				appointmentMode === AppointmentMode.ONLINE
					? "Online Video Room"
					: params.location || "FitFlix Wellness Club — Sainikpuri",
			status: UnifiedBookingStatus.CONFIRMED,
			meetingStatus: MeetingStatus.SCHEDULED,
			consumptionModel,
			creditCostSnapshot,
			creditsBypassed,
			invoiceId: params.invoiceId
				? new mongoose.Types.ObjectId(params.invoiceId)
				: null,
		});

		if (appointmentMode === AppointmentMode.ONLINE) {
			booking.zegoRoomId = `session_${booking._id.toString()}`;
		}

		try {
			await booking.save({ session });
		} catch (error) {
			// Two requests passed the overlap check above at the same moment; the
			// unique index on {expertId, bookingDate, startTime} let one through.
			if (isDuplicateKey(error)) {
				throw new SlotConflictError(
					`Trainer ${trainer.trainerName} was just booked for ${params.startTime}. Please pick another time.`,
				);
			}
			throw error;
		}
		return booking;
	}).then(async (booking) => {
		// FX-25 · notify the trainer that a new 1-on-1 was booked with them.
		// Runs after the transaction commits so failed pushes never break booking.
		try {
			const trainerUserId = await resolveTrainerUserId(String(booking.expertId));
			if (trainerUserId) {
				const bookedBy = await User.findById(booking.userId)
					.select("username")
					.lean<{ username?: string } | null>();
				const memberName = bookedBy?.username || "A member";
				notify({
					userId: trainerUserId,
					kind: NotificationKind.AppointmentBooked,
					title: "New 1-on-1 booking",
					body: `${memberName} booked ${booking.startTime}–${booking.endTime}.`,
					data: { bookingId: String(booking._id) },
					channels: [
						NotificationChannel.InApp,
						NotificationChannel.Socket,
						NotificationChannel.Push,
					],
					webPushUrl: `/admin/personal-training/today?highlight=${booking._id}`,
					webPushPreference: "oneOnOneEvents",
				}).catch((err) =>
					console.error("[unified-booking] Trainer notify failed", err),
				);
			}
		} catch (err) {
			console.error("[unified-booking] Trainer notify block failed", err);
		}
		return booking;
	});
};

export const cancelUnifiedBooking = async (params: {
	bookingId: string;
	requesterId: string;
	requesterRole: string;
	reason?: string;
	adminOverride?: boolean;
	now?: Date;
}) => {
	const now = params.now || new Date();
	const bookingObjId = new mongoose.Types.ObjectId(params.bookingId);

	return executeInTransaction(async (session) => {
		const booking = await UnifiedBooking.findById(bookingObjId).session(session);
		if (!booking) {
			throw new Error("Booking not found");
		}

		// Authorization check
		const isOwner = String(booking.userId) === String(params.requesterId);
		const isStaffOrAdmin =
			params.requesterRole === "admin" ||
			params.requesterRole === "frontdesk" ||
			params.requesterRole === "staff";

		if (!isOwner && !isStaffOrAdmin) {
			throw new Error("Forbidden: You cannot cancel another member's booking");
		}

		if (
			booking.status === UnifiedBookingStatus.CANCELLED ||
			booking.status === UnifiedBookingStatus.COMPLETED
		) {
			throw new Error(`Booking cannot be cancelled because it is already ${booking.status}`);
		}

		// Hours until session start, resolved in the branch's timezone.
		// bookingDate is stored at UTC midnight and startTime is a branch-local
		// wall clock, so combining them with the server's local setHours shifted
		// the refund window by the server's UTC offset.
		const { timezone, cancellationWindowHours } =
			await resolveBookingTimeContext(booking.locationId);

		const hoursUntilStart = hoursUntilZonedDateTime(
			booking.bookingDate,
			String(booking.startTime),
			timezone,
			now,
		);

		const isEarlyCancellation = hoursUntilStart >= cancellationWindowHours;
		const isAdminOverride = Boolean(params.adminOverride) && isStaffOrAdmin;
		const shouldRefundCredits = isEarlyCancellation || isAdminOverride;

		booking.status = UnifiedBookingStatus.CANCELLED;
		let creditRefunded = 0;

		// Refund quota if applicable
		if (shouldRefundCredits && booking.creditCostSnapshot > 0 && booking.packageId) {
			await Membership.findByIdAndUpdate(
				booking.packageId,
				{
					$inc: { ptSessionsRemaining: 1, ptSessionsUsed: -1 },
				},
				{ session },
			);

			await CreditTransaction.create(
				[
					{
						user: booking.userId,
						membership: booking.packageId,
						amount: 1,
						type: CreditTransactionType.Refund,
						sourceType: CreditTransactionSource.PersonalTraining,
						sourceId: booking._id,
						actorId: params.requesterId ? new mongoose.Types.ObjectId(params.requesterId) : undefined,
						actorRole: params.requesterRole,
						reason: isAdminOverride
							? `Admin override refund for cancelled PT booking ${booking._id.toString()}`
							: `24-hour early cancellation refund for PT booking ${booking._id.toString()}`,
					},
				],
				{ session },
			);
			creditRefunded = 1;
		}

		await booking.save({ session });

		return {
			success: true,
			booking,
			isEarlyCancellation,
			isAdminOverride,
			refunded: shouldRefundCredits,
			creditRefunded,
		};
	}).then(async (result) => {
		// FX-41.5: Auto-resolve any operational alert for this booking on cancellation
		void autoResolveOperationalAlerts(
			"booking",
			String(result.booking._id),
			"Booking cancelled",
		);

		// FX-25 · notify the trainer that their 1-on-1 was cancelled.
		try {
			const booking = result.booking;
			if (booking.serviceSubtype === ServiceSubtype.TRAINER) {
				const trainerUserId = await resolveTrainerUserId(String(booking.expertId));
				if (trainerUserId) {
					notify({
						userId: trainerUserId,
						kind: NotificationKind.AppointmentCancelled,
						title: "Session cancelled",
						body: `Your ${booking.startTime} slot with a member was cancelled.`,
						data: { bookingId: String(booking._id) },
						channels: [
							NotificationChannel.InApp,
							NotificationChannel.Socket,
							NotificationChannel.Push,
						],
						webPushUrl: `/admin/personal-training/today?highlight=${booking._id}`,
						webPushPreference: "oneOnOneEvents",
					}).catch((err) =>
						console.error("[unified-booking] Cancel notify failed", err),
					);
				}
			}
		} catch (err) {
			console.error("[unified-booking] Cancel notify block failed", err);
		}
		return result;
	});
};



export const reschedulePersonalTrainingBooking = async (params: {
	bookingId: string;
	requesterId: string;
	requesterRole?: string;
	bookingDate: string | Date;
	startTime: string;
	endTime: string;
}): Promise<any> => {
	const { bookingId, requesterId, requesterRole, bookingDate, startTime, endTime } = params;

	const booking = await UnifiedBooking.findById(bookingId);
	if (!booking) {
		throw new Error("Booking not found");
	}

	if (booking.status === UnifiedBookingStatus.CANCELLED) {
		throw new Error("Cancelled bookings cannot be rescheduled");
	}

	const isOwner = String(booking.userId) === requesterId;
	const isStaff = requesterRole === "admin" || requesterRole === "frontdesk" || requesterRole === "staff";
	let isTrainer = false;
	if (requesterRole === "trainer") {
		const trainerUserId = await resolveTrainerUserId(String(booking.expertId));
		isTrainer = trainerUserId === requesterId;
	}
	if (!isOwner && !isStaff && !isTrainer) {
		throw new Error("Unauthorized to reschedule this booking");
	}

	// Same overlap rule as booking: the trainer can't hold two sessions at once.
	// Without it a member (or trainer) could move a session onto a time that
	// already belongs to someone else.
	const newDate = new Date(bookingDate);
	const dayStart = new Date(newDate);
	dayStart.setUTCHours(0, 0, 0, 0);
	const dayEnd = new Date(newDate);
	dayEnd.setUTCHours(23, 59, 59, 999);
	const clash = booking.expertId
		? await UnifiedBooking.findOne({
				_id: { $ne: booking._id },
				expertId: booking.expertId,
				bookingDate: { $gte: dayStart, $lte: dayEnd },
				status: {
					$in: [UnifiedBookingStatus.PENDING, UnifiedBookingStatus.CONFIRMED],
				},
				startTime: { $lt: endTime },
				endTime: { $gt: startTime },
			})
				.select("startTime endTime")
				.lean<{ startTime: string; endTime: string } | null>()
		: null;
	if (clash) {
		throw new SlotConflictError(
			`The trainer already has a session from ${clash.startTime} to ${clash.endTime}.`,
		);
	}

	booking.bookingDate = newDate;
	booking.startTime = startTime;
	booking.endTime = endTime;
	try {
		await booking.save();
	} catch (error) {
		if (isDuplicateKey(error)) {
			throw new SlotConflictError(
				`That time was just booked with this trainer. Please pick another.`,
			);
		}
		throw error;
	}

	// FX-41.5: Auto-resolve any operational alert for this booking on reschedule
	void autoResolveOperationalAlerts(
		"booking",
		String(booking._id),
		"Booking rescheduled",
	);

	// FX-25 · notify the trainer that this 1-on-1 was rescheduled
	try {
		const trainerUserId = await resolveTrainerUserId(String(booking.expertId));
		if (trainerUserId) {
			const memberDoc = await User.findById(booking.userId)
				.select("username")
				.lean<{ username?: string } | null>();
			const memberName = memberDoc?.username || "A member";
			const dateStr = new Date(bookingDate).toDateString();
			notify({
				userId: trainerUserId,
				kind: NotificationKind.AppointmentRescheduled,
				title: "Session rescheduled",
				body: `${memberName} rescheduled to ${startTime}–${endTime} on ${dateStr}.`,
				data: { bookingId: String(booking._id) },
				channels: [
					NotificationChannel.InApp,
					NotificationChannel.Socket,
					NotificationChannel.Push,
				],
				webPushUrl: `/admin/personal-training/today?highlight=${booking._id}`,
				webPushPreference: "oneOnOneEvents",
			}).catch((err) =>
				console.error("[unified-booking] Reschedule notify failed", err),
			);
		}
	} catch (err) {
		console.error("[unified-booking] Reschedule notify block failed", err);
	}

	return booking;
};

export const completeUnifiedBooking = async (
	bookingId: string,
	notesData: {
		workoutNotes?: string;
		exercisesCompleted?: Array<{
			exerciseId?: string;
			name: string;
			sets: number;
			reps: number;
			weight: number;
			notes?: string;
		}>;
		clinicalNotes?: string;
	},
	actorId?: string,
) => {
	const booking = await UnifiedBooking.findByIdAndUpdate(
		bookingId,
		{
			$set: {
				status: UnifiedBookingStatus.COMPLETED,
				meetingStatus: MeetingStatus.COMPLETED,
				completedAt: new Date(),
				sessionNotes: notesData,
			},
		},
		{ new: true },
	);

	// FX-41.5: Auto-resolve any operational alert for this booking on attendance / completion
	if (booking) {
		void autoResolveOperationalAlerts(
			"booking",
			String(booking._id),
			"Booking attended and completed",
		);
	}

	return booking;
};

export const markUnifiedBookingNoShow = async (
	bookingId: string,
	reason?: string,
	actorId?: string,
) => {
	const booking = await UnifiedBooking.findById(bookingId).populate(
		"userId",
		"username email phone",
	);
	if (!booking) {
		throw new Error("Booking not found");
	}

	booking.status = UnifiedBookingStatus.MEMBER_NO_SHOW;
	booking.meetingStatus = MeetingStatus.COMPLETED;
	booking.completedAt = new Date();
	if (reason) {
		booking.sessionNotes = booking.sessionNotes || {};
		booking.sessionNotes.workoutNotes = reason;
	}
	await booking.save();

	// FX-41.1: Fire an operational alert for member no-show
	try {
		const memberName =
			(booking.userId as any)?.username ||
			(booking.userId as any)?.name ||
			"Member";
		const memberPhone = (booking.userId as any)?.phone || "";
		let branchId = booking.locationId;
		if (!branchId) {
			const loc = await Location.findOne().select("_id").lean();
			branchId = loc?._id as mongoose.Types.ObjectId;
		}

		const rule = await getEffectiveAlertRule(AlertType.MemberNoShow);
		const alert = await OperationalAlert.create({
			type: AlertType.MemberNoShow,
			severity: rule.severity || AlertSeverity.Warning,
			status: AlertStatus.Open,
			title: `Member No-Show: ${memberName}`,
			message: `Trainer recorded no-show for ${memberName} (${booking.startTime}${booking.endTime ? `–${booking.endTime}` : ""})${reason ? `. Reason: ${reason}` : ""}`,
			branchId: branchId || new mongoose.Types.ObjectId(),
			targetRoles: rule.firstResponderRole
				? [rule.firstResponderRole, "frontdesk", "admin"]
				: ["frontdesk", "admin"],
			sound: rule.sound || "chime",
			escalationLadder: rule.escalationLadder || [],
			relatedEntity: {
				entityType: "booking",
				entityId: String(booking._id),
				summary: `${memberName} | ${booking.startTime} | ${memberPhone || "No Phone"}`,
				metadata: {
					bookingId: String(booking._id),
					memberName,
					memberPhone,
					startTime: booking.startTime,
					endTime: booking.endTime,
					deepLinkUrl: `/admin/personal-training?highlight=${booking._id}&action=rebook`,
				},
			},
			autoResolveKey: `booking:${booking._id}`,
		});

		emitOperationalAlert(alert.toObject());
	} catch (alertErr) {
		console.error("[unified-booking] Failed to emit MemberNoShow alert", alertErr);
	}

	return {
		booking,
		credits: { consumed: 1, refunded: 0, bypassed: false },
		message: "Session marked as no-show and operational alert raised",
	};
};

export const createTrainerChangeRequest = async (params: {
	userId: string;
	requestedTrainerId: string;
	reason: string;
}) => {
	const userObjId = new mongoose.Types.ObjectId(params.userId);
	const reqTrainerObjId = new mongoose.Types.ObjectId(params.requestedTrainerId);

	// Verify requested trainer exists and is active
	const targetTrainer = await Trainer.findById(reqTrainerObjId);
	if (!targetTrainer || targetTrainer.isActive === false) {
		throw new Error("Requested trainer is not available or inactive.");
	}

	// Get current active membership trainer or user assigned trainer
	const membership = await Membership.findOne(
		buildActivePtMembershipFilter(userObjId),
	);
	let currentTrainerId = membership?.assignedTrainerId || null;
	if (!currentTrainerId) {
		const userDoc = await User.findById(userObjId).select("assignedTrainer");
		currentTrainerId = userDoc?.assignedTrainer || null;
	}

	if (currentTrainerId && String(currentTrainerId) === String(reqTrainerObjId)) {
		throw new Error("You are already assigned to this trainer.");
	}

	// Check if there is already a PENDING request for this user and update it instead of creating duplicates
	const existingPending = await TrainerChangeRequest.findOne({
		userId: userObjId,
		status: TrainerChangeRequestStatus.PENDING,
	});

	if (existingPending) {
		existingPending.currentTrainerId = currentTrainerId;
		existingPending.requestedTrainerId = reqTrainerObjId;
		existingPending.reason = params.reason;
		await existingPending.save();
		return existingPending;
	}

	const request = await TrainerChangeRequest.create({
		userId: userObjId,
		currentTrainerId,
		requestedTrainerId: reqTrainerObjId,
		reason: params.reason,
		status: TrainerChangeRequestStatus.PENDING,
	});

	return request;
};

export const resolveTrainerChangeRequest = async (
	requestId: string,
	action: "APPROVE" | "REJECT",
	adminNotes?: string,
	adminUserId?: string,
) => {
	if (!requestId || !mongoose.Types.ObjectId.isValid(requestId)) {
		throw new Error("Invalid trainer change request ID");
	}

	const request = await TrainerChangeRequest.findById(requestId);
	if (!request) {
		throw new Error("Trainer change request not found");
	}

	const newStatus =
		action === "APPROVE"
			? TrainerChangeRequestStatus.APPROVED
			: TrainerChangeRequestStatus.REJECTED;

	request.status = newStatus;
	request.adminNotes = adminNotes || "";
	if (adminUserId && mongoose.Types.ObjectId.isValid(adminUserId)) {
		request.resolvedBy = new mongoose.Types.ObjectId(adminUserId);
	} else {
		request.resolvedBy = null;
	}
	request.resolvedAt = new Date();
	await request.save();

	if (action === "APPROVE") {
		const newTrainer = await Trainer.findById(request.requestedTrainerId);
		if (newTrainer) {
			await Membership.updateMany(
				buildActivePtMembershipFilter(request.userId),
				{
					$set: {
						assignedTrainerId: newTrainer._id,
						assignedTrainerName: newTrainer.trainerName,
					},
				},
			);
			await User.findByIdAndUpdate(request.userId, {
				$set: {
					assignedTrainer: newTrainer._id,
					assignedTrainerAt: new Date(),
				},
			});
		}
	}

	return request;
};
