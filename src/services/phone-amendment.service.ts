import mongoose from "mongoose";
import {
	NotificationChannel,
	NotificationKind,
	PhoneChangeMethod,
	PhoneVerificationMode,
} from "../models/Enums";
import Lead from "../models/Lead";
import PhoneChangeAudit from "../models/PhoneChangeAudit";
import RevokedSession from "../models/RevokedSession";
import User from "../models/User";
import { autoPullBcaIfEmpty } from "../utils/activex.service";
import {
	buildLast10Regex,
	extractLast10Digits,
	normalizeIndianMobile,
} from "../utils/phone";
import { withOptionalTransaction } from "../utils/transaction";
import { notify } from "./notification.service";

// Covers the 240-day member JWT lifetime plus buffer before TTL cleanup.
const REVOKED_SESSION_TTL_MS = 245 * 24 * 60 * 60 * 1000;

// Serializes concurrent amendments targeting the same destination 10-digit
// number in-process so duplicate protection holds even on standalone mongod.
const inFlightPhoneLocks = new Map<string, Promise<unknown>>();

async function withPhoneLock<T>(
	key: string,
	fn: () => Promise<T>,
): Promise<T> {
	const prev = inFlightPhoneLocks.get(key) ?? Promise.resolve();
	const run = prev.catch(() => undefined).then(fn);
	const settled = run.then(
		() => undefined,
		() => undefined,
	);
	inFlightPhoneLocks.set(key, settled);
	try {
		return await run;
	} finally {
		if (inFlightPhoneLocks.get(key) === settled) {
			inFlightPhoneLocks.delete(key);
		}
	}
}

export class PhoneAmendmentError extends Error {
	public readonly status: number;
	public readonly code: string;

	constructor(status: number, code: string, message: string) {
		super(message);
		this.name = "PhoneAmendmentError";
		this.status = status;
		this.code = code;
	}
}

export interface AmendUserPhoneInput {
	userId: string;
	newPhone: string;
	method: PhoneChangeMethod;
	verificationMode: PhoneVerificationMode;
	actorId: string;
	actorRole: string;
	reason: string;
	ipAddress?: string;
	newFirebaseUid?: string;
}

const opt = (session: mongoose.ClientSession | undefined) =>
	session ? { session } : {};

/**
 * Atomically amend a customer's registered mobile number while preserving all
 * ObjectId-linked records (memberships, bookings, credits, invoices, BCA scans),
 * preventing duplicates, detaching stale Firebase UIDs, invalidating active
 * sessions, and writing an immutable audit log.
 */
export async function amendUserPhone(input: AmendUserPhoneInput) {
	if (!mongoose.Types.ObjectId.isValid(input.userId)) {
		throw new PhoneAmendmentError(400, "VALIDATION_ERROR", "Invalid user id");
	}
	if (!mongoose.Types.ObjectId.isValid(input.actorId)) {
		throw new PhoneAmendmentError(400, "VALIDATION_ERROR", "Invalid actor id");
	}

	const normalizedNewPhone = normalizeIndianMobile(input.newPhone);
	if (!normalizedNewPhone) {
		throw new PhoneAmendmentError(
			400,
			"INVALID_PHONE",
			"Enter a valid 10-digit Indian mobile number (e.g. +91 98765 43210 or 9876543210)",
		);
	}

	const cleanReason = input.reason.trim();
	if (cleanReason.length < 5) {
		throw new PhoneAmendmentError(
			400,
			"REASON_REQUIRED",
			"A verification reason (at least 5 characters) is required",
		);
	}

	if (
		input.method === PhoneChangeMethod.UserOtp &&
		!input.newFirebaseUid?.trim()
	) {
		throw new PhoneAmendmentError(
			400,
			"FIREBASE_UID_REQUIRED",
			"Verified Firebase identity is required for OTP phone amendment",
		);
	}

	// Best-effort pre-amendment BCA sync so any pending scans under the old phone
	// are captured on User._id before the lookup number changes.
	await autoPullBcaIfEmpty(input.userId).catch(() => undefined);

	const suffixRegex = buildLast10Regex(normalizedNewPhone);

	const result = await withPhoneLock(normalizedNewPhone, () =>
		withOptionalTransaction(async (session) => {
		const sessionOpt = opt(session);

		const existingUser = await User.findById(input.userId, null, sessionOpt)
			.select("+tokenVersion")
			.lean<{
				_id: mongoose.Types.ObjectId;
				phone?: string;
				firebaseUid?: string;
				username?: string;
				tokenVersion?: number;
			} | null>();

		if (!existingUser) {
			throw new PhoneAmendmentError(404, "NOT_FOUND", "User not found");
		}

		const oldPhoneRaw = existingUser.phone ?? "";
		const oldLast10 = extractLast10Digits(oldPhoneRaw);

		if (oldLast10 === normalizedNewPhone) {
			throw new PhoneAmendmentError(
				400,
				"SAME_PHONE_NUMBER",
				"New mobile number must differ from the currently registered number",
			);
		}

		// Prevent duplicate mobile registrations across all User accounts.
		const duplicateUser = await User.findOne(
			{
				phone: { $regex: suffixRegex },
				_id: { $ne: existingUser._id },
			},
			"_id",
			sessionOpt,
		).lean();

		if (duplicateUser) {
			throw new PhoneAmendmentError(
				409,
				"PHONE_ALREADY_EXISTS",
				"This mobile number is already registered to another member account",
			);
		}

		// Guard against claiming a phone already tied to a different converted lead.
		const conflictingLead = await Lead.findOne(
			{
				phone: { $regex: suffixRegex },
				$and: [
					{ convertedUser: { $ne: null } },
					{ convertedUser: { $ne: existingUser._id } },
				],
			},
			"_id",
			sessionOpt,
		).lean();

		if (conflictingLead) {
			throw new PhoneAmendmentError(
				409,
				"PHONE_LINKED_TO_OTHER_LEAD",
				"This mobile number is linked to another converted member record",
			);
		}

		const nextTokenVersion = (existingUser.tokenVersion ?? 0) + 1;
		const updateSet: Record<string, unknown> = {
			phone: normalizedNewPhone,
			tokenVersion: nextTokenVersion,
		};
		const updateUnset: Record<string, unknown> = {};

		if (input.method === PhoneChangeMethod.AdminOverride) {
			// Force fresh Firebase OTP verification on next login with the new SIM
			// and detach the old SIM's firebaseUid so it can never re-enter this account.
			updateSet.phoneVerified = false;
			if (existingUser.firebaseUid) {
				updateUnset.firebaseUid = 1;
			}
		} else {
			updateSet.phoneVerified = true;
			updateSet.firebaseUid = input.newFirebaseUid?.trim();
		}

		const userUpdate: Record<string, unknown> = { $set: updateSet };
		if (Object.keys(updateUnset).length > 0) {
			userUpdate.$unset = updateUnset;
		}

		let updatedUser: Record<string, unknown> | null = null;
		try {
			updatedUser = await User.findByIdAndUpdate(
				existingUser._id,
				userUpdate,
				{
					returnDocument: "after",
					runValidators: true,
					...sessionOpt,
				},
			);
		} catch (err: unknown) {
			const mongoErr = err as { code?: number };
			if (mongoErr?.code === 11000) {
				throw new PhoneAmendmentError(
					409,
					"PHONE_ALREADY_EXISTS",
					"This mobile number is already registered to another member account",
				);
			}
			throw err;
		}

		if (!updatedUser) {
			throw new PhoneAmendmentError(404, "NOT_FOUND", "User not found");
		}

		// Keep converted Lead records aligned so future callbacks/lookups match the new number.
		await Lead.updateMany(
			{ convertedUser: existingUser._id },
			{ $set: { phone: normalizedNewPhone } },
			sessionOpt,
		);

		// Invalidate all previously issued JWTs and refresh tokens for this user.
		await RevokedSession.updateOne(
			{ userId: existingUser._id },
			{
				$set: {
					minTokenVersion: nextTokenVersion,
					expiresAt: new Date(Date.now() + REVOKED_SESSION_TTL_MS),
				},
			},
			{ upsert: true, ...sessionOpt },
		);

		const auditDoc = new PhoneChangeAudit({
			userId: existingUser._id,
			oldPhone: oldPhoneRaw,
			newPhone: normalizedNewPhone,
			oldFirebaseUid: existingUser.firebaseUid || undefined,
			newFirebaseUid:
				input.method === PhoneChangeMethod.UserOtp
					? input.newFirebaseUid?.trim()
					: undefined,
			method: input.method,
			verificationMode: input.verificationMode,
			actorId: new mongoose.Types.ObjectId(input.actorId),
			actorRole: input.actorRole,
			reason: cleanReason,
			ipAddress: input.ipAddress ?? "",
		});
		await auditDoc.save(sessionOpt);

		return {
			user: updatedUser,
			audit: auditDoc.toJSON(),
			oldLast10,
		};
	}),
	);

	// Non-fatal transactional notification to the member's inbox & devices.
	notify({
		userId: input.userId,
		kind: NotificationKind.PhoneNumberAmended,
		title: "Mobile number updated",
		body: `Your registered mobile number has been updated to ending in ${normalizedNewPhone.slice(-4)}. Please sign in again using your new number.`,
		data: {
			isTransactional: true,
			auditId: String((result.audit as { id?: unknown }).id ?? ""),
		},
		channels: [
			NotificationChannel.InApp,
			NotificationChannel.Push,
			NotificationChannel.Socket,
		],
	}).catch((err) =>
		console.error("[phone-amendment] Failed to dispatch notification:", err),
	);

	return result;
}

/** Return immutable mobile amendment audit history for a member, newest first. */
export async function getPhoneChangeHistoryForUser(userId: string) {
	if (!mongoose.Types.ObjectId.isValid(userId)) {
		throw new PhoneAmendmentError(400, "VALIDATION_ERROR", "Invalid user id");
	}

	return PhoneChangeAudit.find({ userId })
		.sort({ createdAt: -1 })
		.limit(50)
		.lean();
}
