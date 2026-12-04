import mongoose from "mongoose";
import { locationStampPlugin } from "../utils/location-stamp.plugin";
import { applyIdTransform } from "../utils/mongoose-serialization";
import {
	CommunityRole,
	ExpertType,
	Gender,
	OnboardingStep,
	UserStatus,
} from "./Enums";

const userSchema = new mongoose.Schema(
	{
		username: { type: String, required: true },
		phone: { type: String, required: true },
		// Firebase phone-auth identity (user app). Sparse-unique so legacy
		// email/password users without a firebaseUid are unaffected.
		firebaseUid: {
			type: String,
			unique: true,
			sparse: true,
			default: undefined,
		},
		phoneVerified: { type: Boolean, default: false },
		// Email/password are no longer required for user-app (phone-auth) accounts.
		email: { type: String, unique: true, sparse: true, default: undefined },
		// Age and gender are optional: an account created by staff (desk sale,
		// POST /invoices from a lead, POST /users) may know only name, phone and
		// email. App signup still requires both — see auth.validator.ts.
		age: { type: Number, min: 0, default: undefined },
		gender: { type: String, enum: Object.values(Gender), default: undefined },
		// Basic-profile goal collected at phone signup (distinct from onboarding healthGoals[]).
		goal: { type: String, default: undefined },
		healthGoals: { type: [String], default: [] },
		// The member's home club. Access scope and default booking branch are
		// derived from this; null falls back to the sole active location.
		homeLocationId: {
			type: mongoose.Schema.Types.ObjectId,
			ref: "Location",
			default: null,
			index: true,
		},
		// US-MB-10: "offline" = in-gym member (default), "online" = remote
		// member. Online members are refused in-gym bookings (utils/member-type.ts).
		// Set by the front desk only.
		memberType: {
			type: String,
			enum: ["offline", "online"],
			default: "offline",
		},
		dateOfBirth: { type: Date, default: undefined },
		// DPDP Act 2023 consent, granular and separate on purpose. This is NOT
		// onboardingStatus.consentCompleted — that one covers health onboarding,
		// and a blanket consent reused across purposes is exactly what the Act
		// stopped treating as valid. Both default false: absence is refusal, and
		// every legacy user reads as not having agreed until they say so.
		// utils/activity-consent.ts is the only thing that should interpret this.
		privacyConsent: {
			// Recording in-app behaviour for sales follow-up.
			behaviouralTracking: { type: Boolean, default: false },
			// Being contacted by a human off the back of it.
			marketingContact: { type: Boolean, default: false },
			// Withdrawal has to be as easy as granting, so this moves both ways.
			updatedAt: { type: Date, default: null },
		},
		// Wearable / health-platform data (Apple Health, Health Connect). Its own
		// block, not a field inside privacyConsent: health data is a different
		// purpose, and updateMyConsent replaces privacyConsent wholesale, which
		// would silently wipe anything stored alongside it.
		// utils/wearable-consent.ts is the only thing that should interpret this.
		healthDataConsent: {
			// Syncing wearable data into Fitflix at all.
			wearableSync: { type: Boolean, default: false },
			// Letting the member's assigned coach see it. Separate purpose,
			// separate switch; meaningless (and forced off) without wearableSync.
			coachSharing: { type: Boolean, default: false },
			updatedAt: { type: Date, default: null },
		},
		emergencyContact: { type: String, default: undefined },
		address: { type: String, default: undefined },
		passwordHash: { type: String, select: false },
		// Monotonic auth epoch incremented when a security-sensitive identity
		// attribute (such as registered phone) is amended, invalidating older JWTs.
		tokenVersion: { type: Number, default: 0, select: false },
		// Community account gate. Insider/outsider is DERIVED from membership;
		// this only governs suspend/ban. Legacy users without the field read as
		// active (default applied on hydration; treat undefined as active in code).
		status: {
			type: String,
			enum: Object.values(UserStatus),
			default: UserStatus.Active,
		},
		// Suspension end date (set alongside status = suspended).
		suspendedUntil: { type: Date, default: null },
		// Admin-granted community elevation ("trainer") — overrides the derived
		// insider/outsider role in the community feed. NULL for regular members.
		communityRole: {
			type: String,
			enum: [...Object.values(CommunityRole), null],
			default: null,
		},
		isActive: { type: Boolean, default: true },
		// The only persisted marker of who is a nutritionist / sports scientist /
		// doctor. Until now those roles existed solely inside RBAC allow-lists and
		// the JWT union — nothing ever issued such a token and nothing could be
		// queried for "who are the nutritionists", so pooled availability had no
		// pool to draw from. NULL for ordinary members. Trainers keep their own
		// collection; the value is accepted here for completeness only.
		staffRole: {
			type: String,
			enum: [
				ExpertType.Nutritionist,
				ExpertType.Trainer,
				ExpertType.Doctor,
				ExpertType.SportsScientist,
				null,
			],
			default: null,
			index: true,
		},
		// Distinct from `status` above: `status` is the community suspend/ban
		// gate, this is the membership lifecycle. Read by
		// booking-rules-engine.service.ts to refuse group-class bookings for
		// EXPIRED/CANCELLED memberships — do not fold the two together.
		membershipStatus: { type: String, default: "ACTIVE" },
		onboarded: { type: Boolean, default: false },
		fcmTokens: {
			type: [
				{
					token: { type: String, required: true },
					platform: { type: String, enum: ["ios", "android"], required: true },
					lastSeenAt: { type: Date, default: Date.now },
				},
			],
			default: [],
			select: false,
		},
		// FX-25 · Web Push (VAPID) subscriptions from the staff PWA. Same
		// `select:false` guard as fcmTokens so ordinary user reads never leak
		// device identifiers. Each entry is one browser/install; a single user
		// may have several (phone Safari + desktop Chrome).
		pushSubscriptions: {
			type: [
				{
					endpoint: { type: String, required: true },
					p256dh: { type: String, required: true },
					auth: { type: String, required: true },
					ua: { type: String, default: "" },
					role: { type: String, default: "" },
					preferences: {
						oneOnOneEvents: { type: Boolean, default: true },
						consultationEvents: { type: Boolean, default: true },
						classReminder: { type: Boolean, default: true },
					},
					createdAt: { type: Date, default: Date.now },
					lastSeenAt: { type: Date, default: Date.now },
					lastNotifiedAt: { type: Date, default: null },
				},
			],
			default: [],
			select: false,
		},
		onboardingStatus: {
			currentStep: {
				type: String,
				enum: Object.values(OnboardingStep),
				default: OnboardingStep.HEALTH_MARKERS,
			},
			completedSteps: [{ type: String, enum: Object.values(OnboardingStep) }],
			// Steps the member deferred via POST /onboarding/steps/:step/skip.
			// Distinct from completedSteps: a skipped step is not done, just
			// postponed, and is removed from here the moment it is submitted.
			skippedSteps: {
				type: [String],
				enum: Object.values(OnboardingStep),
				default: [],
			},
			// Legacy app-owned flags retained for the existing member wizard.
			healthMarkersCompleted: { type: Boolean, default: false },
			healthGoalsCompleted: { type: Boolean, default: false },
			consentCompleted: { type: Boolean, default: false },
			reportsUploaded: { type: Boolean, default: false },
			nutritionistBooked: { type: Boolean, default: false },
			// Shared membership onboarding flags. They are independent and may be
			// completed in any order by the app or centre staff.
			activeXTestCompleted: { type: Boolean, default: false },
			dnaSampleCompleted: { type: Boolean, default: false },
			valdTestCompleted: { type: Boolean, default: false },
			sportsScientistBooked: { type: Boolean, default: false },
			planTrainerAssignmentCompleted: { type: Boolean, default: false },
			appOnboardingCompleted: { type: Boolean, default: false },
			onboardingCompleted: { type: Boolean, default: false },
			startedAt: { type: Date, default: undefined },
			completedAt: { type: Date, default: undefined },
		},
		// One primary trainer per member, mirroring how nutrition tracks
		// createdByNutritionist on NutritionProfile rather than a join table.
		assignedTrainer: {
			type: mongoose.Schema.Types.ObjectId,
			ref: "Trainer",
			default: null,
		},
		assignedTrainerAt: { type: Date, default: null },
	},
	{ timestamps: true },
);

userSchema.index({ assignedTrainer: 1 });

// Enforce one account per phone number for phone-auth (user app) accounts only.
// Partial filter keeps legacy email users with blank/duplicate phones unaffected.
userSchema.index(
	{ phone: 1 },
	{ unique: true, partialFilterExpression: { firebaseUid: { $exists: true } } },
);

// Community people-search looks up members by name. Index only — NO new field,
// because `GET /users/me` and `/users/:id` serialize the whole document, so
// anything added to this schema leaks into every existing response.
userSchema.index({ username: 1 });

// The staff console reads the member's home club as `homeClubId`;
// `homeLocationId` stays the canonical field server-side. Virtuals don't run
// through aggregation, so the members list projects the alias itself.
userSchema.virtual("homeClubId").get(function (this: { homeLocationId?: unknown }) {
	return this.homeLocationId ? String(this.homeLocationId) : null;
});

applyIdTransform(userSchema);

type UserDocument = mongoose.InferSchemaType<typeof userSchema>;

userSchema.plugin(locationStampPlugin, {
	model: "User",
	field: "homeLocationId",
});

export default (mongoose.models.User as mongoose.Model<UserDocument>) ||
	mongoose.model<UserDocument>("User", userSchema);
