import mongoose from "mongoose";
import {
	branchOf,
	homeBranchOf,
	locationStampPlugin,
} from "../utils/location-stamp.plugin";
import { applyIdTransform } from "../utils/mongoose-serialization";
import {
	AppointmentMode,
	MeetingStatus,
	ServiceCategory,
	ServiceSubtype,
	UnifiedBookingStatus,
} from "./Enums";

const exerciseCompletedItemSchema = new mongoose.Schema(
	{
		exerciseId: { type: String, default: null },
		name: { type: String, required: true },
		sets: { type: Number, required: true, default: 3 },
		reps: { type: Number, required: true, default: 10 },
		weight: { type: Number, default: 0 },
		notes: { type: String, default: "" },
	},
	{ _id: false },
);

const sessionNotesSchema = new mongoose.Schema(
	{
		workoutNotes: { type: String, default: "" },
		exercisesCompleted: { type: [exerciseCompletedItemSchema], default: [] },
		clinicalNotes: { type: String, default: "" },
		dietaryAdvice: { type: String, default: "" },
	},
	{ _id: false },
);

const adminResolutionSchema = new mongoose.Schema(
	{
		isReversible: { type: Boolean, default: false },
		resolvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
		resolvedAt: { type: Date, default: null },
		resolutionNotes: { type: String, default: "" },
	},
	{ _id: false },
);

const unifiedBookingSchema = new mongoose.Schema(
	{
		userId: {
			type: mongoose.Schema.Types.ObjectId,
			ref: "User",
			required: true,
			index: true,
		},
		serviceCategory: {
			type: String,
			enum: Object.values(ServiceCategory),
			default: ServiceCategory.EXPERT_SESSION,
			required: true,
			index: true,
		},
		serviceSubtype: {
			type: String,
			enum: Object.values(ServiceSubtype),
			default: ServiceSubtype.TRAINER,
			required: true,
			index: true,
		},
		// Polymorphic, mirroring what ExpertSchedule already does. Trainers are
		// their own collection; nutritionists, sports scientists and doctors are
		// `User` documents carrying `staffRole`. Before this, `expertId` was
		// hard-reffed to "Trainer", which is why nutritionist consultations
		// needed a separate collection at all.
		expertId: {
			type: mongoose.Schema.Types.ObjectId,
			refPath: "expertModel",
			default: null,
			index: true,
		},
		expertModel: {
			type: String,
			enum: ["Trainer", "User"],
			default: "Trainer",
			required: true,
		},
		assignedExpertName: {
			type: String,
			default: "",
		},
		packageId: {
			type: mongoose.Schema.Types.ObjectId,
			ref: "Membership",
			default: null,
		},
		slotId: {
			type: mongoose.Schema.Types.ObjectId,
			ref: "Slot",
			default: null,
		},
		bookingDate: {
			type: Date,
			required: true,
			index: true,
		},
		startTime: {
			type: String,
			required: true, // "HH:MM" e.g. "07:00"
		},
		endTime: {
			type: String,
			required: true, // "HH:MM" e.g. "07:45"
		},
		appointmentMode: {
			type: String,
			enum: Object.values(AppointmentMode),
			default: AppointmentMode.ONLINE,
			required: true,
		},
		// The branch this session belongs to. Distinct from `location` below,
		// which is free-text venue copy shown to the member ("Online Video
		// Room", "FitFlix Sainikpuri"). This one drives scoping and attribution.
		locationId: {
			type: mongoose.Schema.Types.ObjectId,
			ref: "Location",
			default: null,
		},
		location: {
			type: String,
			default: "Online Video Room",
		},
		status: {
			type: String,
			enum: Object.values(UnifiedBookingStatus),
			default: UnifiedBookingStatus.CONFIRMED,
			required: true,
			index: true,
		},
		meetingStatus: {
			type: String,
			enum: Object.values(MeetingStatus),
			default: MeetingStatus.SCHEDULED,
			required: true,
		},
		zegoRoomId: {
			type: String,
			sparse: true,
			default: null,
		},
		hostLiveAt: {
			type: Date,
			default: null,
		},
		hostLastSeenAt: {
			type: Date,
			default: null,
		},
		userJoinedAt: {
			type: Date,
			default: null,
		},
		completedAt: {
			type: Date,
			default: null,
		},
		hostNoShowAt: {
			type: Date,
			default: null,
		},
		consumptionModel: {
			type: String,
			enum: ["CREDIT_POOL", "DIRECT_PURCHASE"],
			default: "CREDIT_POOL",
			required: true,
		},
		creditCostSnapshot: {
			type: Number,
			default: 1,
			min: 0,
		},
		creditsBypassed: {
			type: Boolean,
			default: false,
		},
		invoiceId: {
			type: mongoose.Schema.Types.ObjectId,
			ref: "Invoice",
			default: null,
		},
		sessionNotes: {
			type: sessionNotesSchema,
			default: () => ({}),
		},
		adminResolution: {
			type: adminResolutionSchema,
			default: () => ({}),
		},
		// ── Consultation lifecycle ───────────────────────────────────────────
		// Carried over from NutritionistBooking. A 1:1 consultation is requested
		// by the member and accepted or declined by staff, so it has an audit
		// trail a personal-training booking (auto-confirmed) never needed.
		acceptedAt: { type: Date, default: null },
		rejectedAt: { type: Date, default: null },
		rejectionReason: { type: String, default: null },
		cancelledAt: { type: Date, default: null },
		cancelledBy: {
			type: String,
			enum: ["user", "admin", null],
			default: null,
		},
		cancellationReason: { type: String, default: null },
		// Free-text note the member attached when requesting the appointment.
		// Distinct from `sessionNotes.dietaryAdvice`, which the expert writes
		// afterwards.
		memberNotes: { type: String, default: null },
	},
	{ timestamps: true },
);

// ── Unique Index Constraint for 1-on-1 Sessions (Prevents Double-Booking) ──
//
// One active booking per expert per start time. This is what actually stops
// two concurrent requests from both taking an expert's slot: the availability
// read before the write can't, because both requests read "free" at once.
//
// `expertId: { $type: "objectId" }`, not `{ $exists: true, $ne: null }`:
// MongoDB rejects `$ne` (it becomes `$not`) in a partial index, so the earlier
// definition was never built and the guard did not exist in production.
// `$type` also leaves out unassigned requests (expertId null), which queue
// for the desk and may share a time.
//
// Exported so scripts/check-booking-indexes.ts can verify it after a deploy:
// autoIndex builds it at startup but stays silent if the build fails.
export const UNIFIED_BOOKING_EXPERT_SLOT_INDEX = {
	name: "uniq_active_expert_slot",
	key: { expertId: 1, bookingDate: 1, startTime: 1 },
	partialFilterExpression: {
		status: { $in: [UnifiedBookingStatus.PENDING, UnifiedBookingStatus.CONFIRMED] },
		expertId: { $type: "objectId" },
	},
} as const;

unifiedBookingSchema.index(UNIFIED_BOOKING_EXPERT_SLOT_INDEX.key, {
	name: UNIFIED_BOOKING_EXPERT_SLOT_INDEX.name,
	unique: true,
	partialFilterExpression: UNIFIED_BOOKING_EXPERT_SLOT_INDEX.partialFilterExpression,
});

unifiedBookingSchema.index({ userId: 1, status: 1 });
// Per-branch schedule views and revenue attribution.
unifiedBookingSchema.index({ locationId: 1, bookingDate: 1, startTime: 1 });
unifiedBookingSchema.index({ bookingDate: 1, status: 1 });
unifiedBookingSchema.index({ serviceCategory: 1, serviceSubtype: 1, status: 1 });

applyIdTransform(unifiedBookingSchema);

type UnifiedBookingDocument = mongoose.InferSchemaType<
	typeof unifiedBookingSchema
>;

unifiedBookingSchema.plugin(locationStampPlugin, {
	model: "UnifiedBooking",
	// A booking takes the branch of the slot it books (FX-01.2); bookings
	// without a slot fall back to the member's home branch.
	derive: async (doc) =>
		(await branchOf("Slot", doc.get("slotId"))) ??
		(await homeBranchOf(doc.get("userId"))),
});

export default (mongoose.models
	.UnifiedBooking as mongoose.Model<UnifiedBookingDocument>) ||
	mongoose.model<UnifiedBookingDocument>(
		"UnifiedBooking",
		unifiedBookingSchema,
	);
