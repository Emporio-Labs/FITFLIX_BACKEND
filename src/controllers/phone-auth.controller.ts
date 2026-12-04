import type { RequestHandler } from "express";
import { recordAppSignupLead } from "../utils/lead-match";
import User from "../models/User";
import { defaultLocationId } from "../utils/location-stamp.plugin";
import { Gender, OnboardingStep } from "../models/Enums";
import { MINOR_AGE_THRESHOLD } from "../utils/activity-consent";
import { branchIdsFromHome } from "../utils/token-branches";
import type { AuthenticatedUser } from "../types/auth";
import {
	getJwtConfig,
	getJwtRefreshConfig,
	signAuthToken,
	signRefreshToken,
} from "../utils/jwt";
import {
	FirebaseAuthError,
	verifyFirebaseIdToken,
} from "../services/firebase-auth.service";
import {
	phoneRegisterBodySchema,
	phoneVerifyBodySchema,
} from "../validators/auth.validator";

/** Minimal shape we read off a User document to build the auth response. */
type UserAuthDoc = {
	_id: { toString(): string };
	email?: string | null;
	onboarded?: boolean;
	onboardingStatus?: unknown;
	tokenVersion?: number;
	homeLocationId?: unknown;
	memberType?: unknown;
};

/** Default onboardingStatus block — mirrors the email/password signup flow. */
const defaultOnboardingStatus = () => ({
	currentStep: OnboardingStep.HEALTH_MARKERS,
	completedSteps: [],
	healthMarkersCompleted: false,
	healthGoalsCompleted: false,
	consentCompleted: false,
	reportsUploaded: false,
	onboardingCompleted: false,
	startedAt: new Date(),
});

/**
 * Build the same auth envelope the email/password `login` handler returns,
 * for a phone-authenticated user. JWTs require a string `email` claim, so we
 * fall back to "" for phone-only accounts.
 */
const buildAuthResponse = (user: UserAuthDoc) => {
	const authUser: AuthenticatedUser = {
		id: user._id.toString(),
		email: user.email ?? "",
		role: "user",
		tokenVersion: user.tokenVersion ?? 0,
		// The member's home club, already on the document (US-MB-06).
		branchIds: branchIdsFromHome(user.homeLocationId),
		// US-MB-10 (a hint for the app; the booking gate reads the database).
		memberType: user.memberType === "online" ? "online" : "offline",
	};

	const jwtConfig = getJwtConfig();
	if (!jwtConfig) {
		return null;
	}

	const accessToken = signAuthToken(authUser, jwtConfig);
	const refreshConfig = getJwtRefreshConfig();
	const refreshToken = refreshConfig
		? signRefreshToken(authUser, refreshConfig)
		: null;

	return {
		accessToken,
		refreshToken,
		tokenType: "Bearer" as const,
		expiresIn: jwtConfig.expiresIn,
		user: {
			id: authUser.id,
			email: authUser.email,
			role: authUser.role,
			onboarded: Boolean(user.onboarded),
			onboardingStatus: user.onboardingStatus ?? null,
		},
	};
};

/** Map a FirebaseAuthError onto the proper HTTP response. */
const handleFirebaseAuthError = (
	error: unknown,
	res: Parameters<RequestHandler>[1],
): boolean => {
	if (!(error instanceof FirebaseAuthError)) {
		return false;
	}

	if (error.code === "FIREBASE_NOT_CONFIGURED") {
		res.status(503).json({
			error: "Phone authentication is not configured",
			code: "NOT_IMPLEMENTED",
		});
		return true;
	}

	res.status(401).json({ error: error.message, code: "UNAUTHORIZED" });
	return true;
};

/**
 * POST /auth/phone/verify
 * Verifies a Firebase ID token. Returning users get a full login response;
 * brand-new phone numbers get `{ isNewUser: true }` and NO user is created.
 */
export const verifyPhone: RequestHandler = async (req, res, next) => {
	const parsed = phoneVerifyBodySchema.safeParse(req.body);
	if (!parsed.success) {
		res.status(400).json({
			error: "Validation failed",
			code: "VALIDATION_ERROR",
			details: parsed.error.issues,
		});
		return;
	}

	let identity: { firebaseUid: string; phoneNumber: string };
	try {
		identity = await verifyFirebaseIdToken(parsed.data.firebaseIdToken);
	} catch (error) {
		if (handleFirebaseAuthError(error, res)) return;
		next(error);
		return;
	}

	const { firebaseUid, phoneNumber } = identity;
	const last10 = phoneNumber.replace(/\D/g, "").slice(-10);

	try {
		// Prefer the stable Firebase UID; fall back to phone to link pre-existing
		// accounts created before phone auth existed (or after an admin override).
		let user = await User.findOne({ firebaseUid }).select(
			"email onboarded onboardingStatus isActive status homeLocationId memberType +tokenVersion",
		);

		if (!user) {
			user = await User.findOne({ phone: { $regex: new RegExp(last10 + "$") } }).select(
				"email onboarded onboardingStatus firebaseUid isActive status homeLocationId memberType +tokenVersion",
			);

			// Backfill firebaseUid on a legacy account or post-override account matched by phone.
			if (user && !(user as { firebaseUid?: string }).firebaseUid) {
				await User.updateOne(
					{ _id: user._id },
					{ $set: { firebaseUid, phoneVerified: true, phone: last10 } },
				);
			}
		}

		if (!user) {
			res.status(200).json({ isNewUser: true, phoneNumber: last10 });
			return;
		}

		if (
			(user as { isActive?: boolean }).isActive === false ||
			(user as { status?: string }).status === "banned"
		) {
			res.status(403).json({
				error: "This account is inactive or suspended.",
				code: "FORBIDDEN",
			});
			return;
		}

		const auth = buildAuthResponse(user);
		if (!auth) {
			res.status(503).json({
				error: "JWT authentication is not configured",
				code: "NOT_IMPLEMENTED",
			});
			return;
		}

		res.status(200).json({
			message: "Login successful",
			isNewUser: false,
			...auth,
		});
	} catch (error) {
		next(error);
	}
};

/**
 * POST /auth/phone/register
 * First-time account creation after OTP verification. Creates the user with the
 * basic profile, upserts the Lead (keyed by phone), and returns a login response.
 */
export const registerPhone: RequestHandler = async (req, res, next) => {
	const parsed = phoneRegisterBodySchema.safeParse(req.body);
	if (!parsed.success) {
		res.status(400).json({
			error: "Validation failed",
			code: "VALIDATION_ERROR",
			details: parsed.error.issues,
		});
		return;
	}

	let identity: { firebaseUid: string; phoneNumber: string };
	try {
		identity = await verifyFirebaseIdToken(parsed.data.firebaseIdToken);
	} catch (error) {
		if (handleFirebaseAuthError(error, res)) return;
		next(error);
		return;
	}

	const { firebaseUid, phoneNumber } = identity;
	const { name, goal, age, gender, marketingConsent } = parsed.data;
	const last10 = phoneNumber.replace(/\D/g, "").slice(-10);

	// A minor cannot consent to behavioural profiling and nobody can consent on
	// their behalf, so the client's answer is discarded rather than trusted.
	// The app hides the checkbox below this age too; this is the half that
	// actually binds, since the endpoint is reachable without the app.
	const consentGranted =
		marketingConsent === true && age >= MINOR_AGE_THRESHOLD;

	try {
		// Idempotency: if the account already exists, return its login response
		// instead of creating a duplicate.
		const existing = await User.findOne({
			$or: [{ firebaseUid }, { phone: { $regex: new RegExp(last10 + "$") } }],
		}).select("email onboarded onboardingStatus homeLocationId memberType");

		if (existing) {
			const auth = buildAuthResponse(existing);
			if (!auth) {
				res.status(503).json({
					error: "JWT authentication is not configured",
					code: "NOT_IMPLEMENTED",
				});
				return;
			}
			res.status(200).json({ message: "Login successful", isNewUser: false, ...auth });
			return;
		}

		let createdUser: UserAuthDoc;
		try {
			createdUser = await User.create({
				username: name,
				phone: last10,
				firebaseUid,
				phoneVerified: true,
				age,
				gender: gender as Gender,
				goal,
				privacyConsent: {
					behaviouralTracking: consentGranted,
					marketingContact: consentGranted,
					// Timestamped only when something was actually granted; a
					// decline leaves no record to later mistake for a grant.
					updatedAt: consentGranted ? new Date() : null,
				},
				onboardingStatus: defaultOnboardingStatus(),
			});
		} catch (error) {
			// Race: another request created the account between our check and create.
			if ((error as { code?: number }).code === 11000) {
				const raced = await User.findOne({
					$or: [{ firebaseUid }, { phone: { $regex: new RegExp(last10 + "$") } }],
				}).select("email onboarded onboardingStatus homeLocationId memberType");
				if (raced) {
					const auth = buildAuthResponse(raced);
					if (auth) {
						res
							.status(200)
							.json({ message: "Login successful", isNewUser: false, ...auth });
						return;
					}
				}
			}
			throw error;
		}

		// Record the signup on this person's lead. An existing lead keeps its
		// status, source and notes — the desk may already be working it.
		// Non-fatal: a CRM sync failure must not fail account creation.
		try {
			await recordAppSignupLead({
				userId: createdUser._id,
				name,
				phone: last10,
				interestedIn: goal,
				note: `Age: ${age}, Gender: ${gender}`,
				// A new lead takes the member's home branch (FX-01).
				locationId:
					(createdUser as { homeLocationId?: unknown }).homeLocationId ??
					(await defaultLocationId()),
			});
		} catch (err) {
			console.error(
				"[AUTH][PHONE-REGISTER] Lead upsert failed — signup still succeeded:",
				err,
			);
		}

		const auth = buildAuthResponse(createdUser);
		if (!auth) {
			res.status(503).json({
				error: "JWT authentication is not configured",
				code: "NOT_IMPLEMENTED",
			});
			return;
		}

		res.status(201).json({
			message: "User signup successful",
			isNewUser: true,
			...auth,
		});
	} catch (error) {
		next(error);
	}
};
