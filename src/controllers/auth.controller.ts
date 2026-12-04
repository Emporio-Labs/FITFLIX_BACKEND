import type { RequestHandler } from "express";
import Admin from "../models/Admin";

import { type Gender, OnboardingStep } from "../models/Enums";
import { recordAppSignupLead } from "../utils/lead-match";
import RevokedSession from "../models/RevokedSession";
import TokenBlacklist from "../models/TokenBlacklist";
import Trainer from "../models/Trainer";
import User from "../models/User";
import {
	ADMIN_EXPIRES_IN,
	getJwtConfig,
	getJwtRefreshConfig,
	signAdminToken,
	signAuthToken,
	signRefreshToken,
	verifyRefreshToken,
} from "../utils/jwt";
import {
	hashPassword,
	isHashedPassword,
	verifyPassword,
} from "../utils/password";
import type { AppUserRole } from "../types/auth";
import { isEmailInUseAcrossSystem } from "../utils/email-uniqueness";
import { resolveTokenBranchIds, resolveTokenMemberType } from "../utils/token-branches";
import {
	loginBodySchema,
	refreshTokenBodySchema,
	signupBodySchema,
} from "../validators/auth.validator";

// The three accounts email/password login can match, widened by `staffRole`
// on a User document (see matchAccount) so staff get their real role.
type AppRole = AppUserRole;
type MatchedAccountKind = "user" | "admin" | "trainer";

// ── Login lockout (in-memory; staff accounts are the top target) ──────────────
const LOGIN_MAX_ATTEMPTS = Number(process.env.LOGIN_MAX_ATTEMPTS) || 5;
const LOGIN_LOCKOUT_MS =
	(Number(process.env.LOGIN_LOCKOUT_MINUTES) || 15) * 60_000;
const loginAttempts = new Map<string, { count: number; lockedUntil: number }>();

const isLoginLocked = (email: string): boolean => {
	const entry = loginAttempts.get(email);
	return entry ? Date.now() < entry.lockedUntil : false;
};
const recordLoginFailure = (email: string): void => {
	const entry = loginAttempts.get(email) ?? { count: 0, lockedUntil: 0 };
	entry.count += 1;
	if (entry.count >= LOGIN_MAX_ATTEMPTS) {
		entry.lockedUntil = Date.now() + LOGIN_LOCKOUT_MS;
	}
	loginAttempts.set(email, entry);
};
const clearLoginFailures = (email: string): void => {
	loginAttempts.delete(email);
};

/**
 * Login logs are the one place a full address would otherwise land in plaintext
 * application logs. Mask it: enough to correlate a support ticket, not enough to
 * harvest. `alice@fitflix.com` → `a***e@fitflix.com`.
 */
const maskEmail = (email: string): string => {
	const at = email.indexOf("@");
	if (at < 1) return "***";
	const local = email.slice(0, at);
	const domain = email.slice(at);
	if (local.length <= 2) return `${local[0]}***${domain}`;
	return `${local[0]}***${local[local.length - 1]}${domain}`;
};

type AuthDocument = {
	_id: { toString(): string };
	// Phone-auth users may have no email/passwordHash; email/password login
	// still requires both, which is guarded in matchAccount below.
	email?: string | null;
	passwordHash?: string | null;
	save: () => Promise<unknown>;
	onboarded?: boolean;
	onboardingStatus?: unknown;
	// Set only on User documents, and only for staff accounts — a nutritionist,
	// sports scientist or doctor who happens to be stored as a User. It
	// overrides the "user" role in the issued token; see matchAccount.
	staffRole?: string | null;
	tokenVersion?: number;
};

type LoginUserPayload = {
	id: string;
	email: string;
	role: AppRole;
	staffRole?: string | null;
	// Trainers only: whether an admin has let them work the lead board.
	canAccessLeads?: boolean;
	onboarded?: boolean;
	onboardingStatus?: unknown;
};

const matchAccount = async (
	password: string,
	role: MatchedAccountKind,
	account: AuthDocument | null,
) => {
	if (!account || !account.passwordHash) {
		return null;
	}

	const valid = await verifyPassword(password, account.passwordHash);
	if (!valid) {
		return null;
	}

	if (!isHashedPassword(account.passwordHash)) {
		account.passwordHash = await hashPassword(password);
		await account.save();
	}

	// A staff account is still a User document — `staffRole` is the only thing
	// that distinguishes it. Without this, `nutritionist` and `sports_scientist`
	// were roles that every RBAC allow-list accepted and no login could ever
	// produce, so the self-service availability routes were unreachable.
	const effectiveRole: AppRole =
		role === "user" && account.staffRole
			? (account.staffRole as AppRole)
			: role;

	return {
		id: account._id.toString(),
		email: account.email ?? "",
		role: effectiveRole,
		tokenVersion: account.tokenVersion ?? 0,
	} as const;
};

const buildLoginUserPayload = (
	matchedAccount: { id: string; email: string; role: AppRole },
	userAccount: AuthDocument | null,
): LoginUserPayload => {
	if (matchedAccount.role !== "user") {
		return {
			id: matchedAccount.id,
			email: matchedAccount.email,
			role: matchedAccount.role,
			staffRole: userAccount?.staffRole ?? null,
		};
	}

	return {
		id: matchedAccount.id,
		email: matchedAccount.email,
		role: matchedAccount.role,
		staffRole: userAccount?.staffRole ?? null,
		onboarded: Boolean(userAccount?.onboarded),
		onboardingStatus: userAccount?.onboardingStatus ?? null,
	};
};

export const signup: RequestHandler = async (req, res, next) => {
	const parsedBody = signupBodySchema.safeParse(req.body);

	if (!parsedBody.success) {
		res.status(400).json({
			message: "Invalid signup data",
			errors: parsedBody.error.issues,
		});
		return;
	}

	const { username, phone, email, age, gender, password } = parsedBody.data;

	try {
		const passwordHash = await hashPassword(password);

		const emailCheck = await isEmailInUseAcrossSystem(email);
		if (emailCheck.exists) {
			res.status(409).json({ message: `An account with this email already exists as a ${emailCheck.accountType}` });
			return;
		}

		const createdUser = await User.create({
			username,
			phone,
			email,
			age,
			gender: gender as Gender,
			onboarded: false,
			passwordHash,
			onboardingStatus: {
				currentStep: OnboardingStep.HEALTH_MARKERS,
				completedSteps: [],
				healthMarkersCompleted: false,
				healthGoalsCompleted: false,
				consentCompleted: false,
				reportsUploaded: false,
				onboardingCompleted: false,
				startedAt: new Date(),
			},
		});

		// Record the signup on this person's lead. Signing up is not
		// converting — `Converted` is reserved for an actual sale — and an
		// existing lead keeps its status, source and notes.
		// Awaited so failures are visible, but a lead sync error does NOT fail
		// the signup (user account was already created).
		try {
			await recordAppSignupLead({
				userId: createdUser._id,
				name: username,
				phone: phone ?? "",
				email,
			});
		} catch (err) {
			// Non-fatal: user account exists; CRM sync can be retried manually.
			console.error(
				"[AUTH][SIGNUP] Lead upsert failed — signup still succeeded:",
				err,
			);
		}

		res.status(201).json({
			message: "User signup successful",
			userId: createdUser._id,
			onboarded: createdUser.onboarded,
		});
	} catch (error) {
		next(error);
	}
};

export const login: RequestHandler = async (req, res, next) => {
	console.log("[AUTH][LOGIN] Request received", {
		path: req.originalUrl,
		method: req.method,
		hasBody: Boolean(req.body),
	});

	const parsedBody = loginBodySchema.safeParse(req.body);

	if (!parsedBody.success) {
		console.log("[AUTH][LOGIN] Validation failed", {
			errors: parsedBody.error.issues,
		});

		res.status(400).json({
			message: "Invalid login data",
			errors: parsedBody.error.issues,
		});
		return;
	}

	const { email, password } = parsedBody.data;

	if (isLoginLocked(email)) {
		res.status(429).json({
			message:
				"Too many failed login attempts. Please try again in a few minutes.",
		});
		return;
	}

	try {
		console.log("[AUTH][LOGIN] Looking up user/admin/trainer", {
			email: maskEmail(email),
		});

		const escapedEmail = email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		const emailRegex = new RegExp(`^${escapedEmail}$`, "i");

		const [user, admin, trainer] = await Promise.all([
			User.findOne({ email: emailRegex }).select("+passwordHash +tokenVersion"),
			Admin.findOne({ email: emailRegex }).select("+passwordHash"),
			Trainer.findOne({ email: emailRegex }).select("+passwordHash"),
		]);

		console.log("[AUTH][LOGIN] Model lookups completed", {
			email: maskEmail(email),
			userFound: Boolean(user),
			adminFound: Boolean(admin),
			trainerFound: Boolean(trainer),
		});

		const matchedAccount =
			(await matchAccount(password, "user", user)) ??
			(await matchAccount(password, "admin", admin)) ??
			(await matchAccount(password, "trainer", trainer));

		if (!matchedAccount) {
			recordLoginFailure(email);
			console.log("[AUTH][LOGIN] Invalid credentials", {
				email: maskEmail(email),
				userFound: Boolean(user),
				adminFound: Boolean(admin),
			});

			res.status(401).json({ message: "Invalid email or password" });
			return;
		}

		clearLoginFailures(email);
		req.user = matchedAccount;

		const jwtConfig = getJwtConfig();
		if (!jwtConfig) {
			res.status(503).json({ message: "JWT authentication is not configured" });
			return;
		}

		// Carry the login's branch in the token (US-MB-06; a hint for clients).
		const tokenAccount = {
			...matchedAccount,
			branchIds: await resolveTokenBranchIds(matchedAccount),
			memberType: await resolveTokenMemberType(matchedAccount),
		};

		// Admins get a short-lived, scoped session; everyone else keeps the long
		// (240d) member session.
		const accessToken =
			tokenAccount.role === "admin"
				? signAdminToken(tokenAccount, jwtConfig)
				: signAuthToken(tokenAccount, jwtConfig);
		const refreshConfig = getJwtRefreshConfig();
		const refreshToken = refreshConfig
			? signRefreshToken(tokenAccount, refreshConfig)
			: null;

		const userPayload = buildLoginUserPayload(matchedAccount, user);
		if (matchedAccount.role === "trainer") {
			userPayload.canAccessLeads = Boolean(trainer?.canAccessLeads);
		}

		console.log("[AUTH][LOGIN] Login successful", {
			email: maskEmail(email),
			userId: req.user.id,
			role: req.user.role,
			userPayloadRole: userPayload.role,
			userPayloadOnboarded: userPayload.onboarded,
		});

		res.status(200).json({
			message: "Login successful",
			accessToken,
			refreshToken,
			tokenType: "Bearer",
			expiresIn: jwtConfig.expiresIn,
			user: userPayload,
		});
	} catch (error) {
		console.error("[AUTH][LOGIN] Unexpected error", error);
		next(error);
	}
};

export const refreshAccessToken: RequestHandler = async (req, res, next) => {
	const parsedBody = refreshTokenBodySchema.safeParse(req.body);

	if (!parsedBody.success) {
		res.status(400).json({
			message: "Invalid refresh token payload",
			errors: parsedBody.error.issues,
		});
		return;
	}

	const refreshConfig = getJwtRefreshConfig();
	if (!refreshConfig) {
		res.status(503).json({ message: "JWT refresh is not configured" });
		return;
	}

	let user: ReturnType<typeof verifyRefreshToken> = null;
	try {
		user = verifyRefreshToken(parsedBody.data.refreshToken, refreshConfig);
	} catch (_error) {
		res.status(401).json({ message: "Invalid or expired refresh token" });
		return;
	}

	if (!user) {
		res.status(401).json({ message: "Invalid or expired refresh token" });
		return;
	}

	const jwtConfig = getJwtConfig();
	if (!jwtConfig) {
		res.status(503).json({ message: "JWT authentication is not configured" });
		return;
	}

	try {
		const revoked = await RevokedSession.findOne({ userId: user.id })
			.select("minTokenVersion")
			.lean<{ minTokenVersion?: number } | null>();
		if (revoked && (user.tokenVersion ?? 0) < (revoked.minTokenVersion ?? 0)) {
			res.status(401).json({
				message: "Session has been invalidated. Please sign in again.",
				code: "SESSION_INVALIDATED",
			});
			return;
		}

		// Refresh must not upgrade an admin into a long-lived unscoped session:
		// without this, a refreshed admin token would outlive (240d vs 30m) and
		// out-scope the one login issues, silently undoing the admin hardening.
		const isAdmin = user.role === "admin";
		// Re-read the branch so a member who changed home club gets the new one.
		user.branchIds = await resolveTokenBranchIds(user);
		user.memberType = await resolveTokenMemberType(user);
		const accessToken = isAdmin
			? signAdminToken(user, jwtConfig)
			: signAuthToken(user, jwtConfig);
		// Rotate the member's refresh token on every refresh (sliding session).
		// Without this the refresh token issued at login is never replaced, so
		// every member is force-logged-out JWT_REFRESH_EXPIRES_IN after login
		// no matter how active they are. Admins are not rotated, so their
		// session still ends at the original refresh expiry.
		const refreshToken = isAdmin
			? undefined
			: signRefreshToken(user, refreshConfig);
		res.status(200).json({
			message: "Token refreshed",
			accessToken,
			...(refreshToken ? { refreshToken } : {}),
			tokenType: "Bearer",
			expiresIn: isAdmin ? ADMIN_EXPIRES_IN : jwtConfig.expiresIn,
		});
	} catch (error) {
		next(error);
	}
};

/** Logout — blacklists the current access token so it cannot be reused. */
export const logout: RequestHandler = async (req, res, next) => {
	const authorization = req.header("authorization");
	const parts = authorization?.split(" ") ?? [];
	const token =
		parts[0] === "Bearer" && parts[1]?.trim() ? parts[1].trim() : null;

	if (!token) {
		res.status(400).json({ message: "Missing Bearer token" });
		return;
	}

	try {
		const config = getJwtConfig();
		// Parse the expiry string (e.g. "12h", "7200") into milliseconds so the
		// blacklist entry auto-deletes when the token would have expired anyway.
		const expiresIn = config?.expiresIn ?? "12h";
		const expiresAt = new Date(Date.now() + parseExpiryMs(expiresIn));

		// insertOne with upsert to tolerate duplicate logout calls gracefully
		await TokenBlacklist.updateOne(
			{ token },
			{ $setOnInsert: { token, userId: req.user?.id, expiresAt } },
			{ upsert: true },
		);

		res.status(200).json({ message: "Logged out successfully" });
	} catch (error) {
		next(error);
	}
};

/** Convert a JWT expiresIn string ("12h", "30d", "3600") to milliseconds. */
function parseExpiryMs(value: string): number {
	const num = parseInt(value, 10);
	if (!Number.isNaN(num) && String(num) === value) return num * 1000; // raw seconds
	const unit = value.slice(-1);
	const amount = parseInt(value.slice(0, -1), 10);
	if (Number.isNaN(amount)) return 12 * 60 * 60 * 1000; // fallback: 12h
	switch (unit) {
		case "s":
			return amount * 1000;
		case "m":
			return amount * 60 * 1000;
		case "h":
			return amount * 60 * 60 * 1000;
		case "d":
			return amount * 24 * 60 * 60 * 1000;
		default:
			return 12 * 60 * 60 * 1000;
	}
}


