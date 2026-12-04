import type { Request, RequestHandler } from "express";
import mongoose from "mongoose";
import Class from "../models/Class";
import ScheduledSession from "../models/ScheduledSession";
import User from "../models/User";
import { isBroadcastClass } from "./class-visibility";

/**
 * Online vs in-gym (offline) members (Phase 2 US-MB-10).
 *
 * - `offline` (the default): an in-gym member, everything is open.
 * - `online`: a remote member (online coaching, live classes, nutrition, chat).
 *   In-gym bookings (gym slots and in-branch services, in-person classes,
 *   in-person personal training) answer 403 with IN_GYM_ONLY_MESSAGE.
 *
 * The JWT carries the type as a hint for clients (`mt` claim). The gate
 * never trusts it: it reads User.memberType, so a member switched by the
 * front desk is gated (or freed) on their very next request.
 */
export const MEMBER_TYPES = ["offline", "online"] as const;
export type MemberType = (typeof MEMBER_TYPES)[number];

export const IN_GYM_ONLY_MESSAGE = "This feature is available for In-Gym Members only.";
export const IN_GYM_ONLY_CODE = "IN_GYM_MEMBERS_ONLY";

export const isMemberType = (v: unknown): v is MemberType =>
	typeof v === "string" && (MEMBER_TYPES as readonly string[]).includes(v);

/** The member's type from the database; anything missing reads as offline. */
export async function getMemberType(userId: unknown): Promise<MemberType> {
	if (typeof userId !== "string" || !mongoose.Types.ObjectId.isValid(userId)) {
		return "offline";
	}
	const u = await User.findById(userId)
		.select("memberType")
		.lean<{ memberType?: unknown } | null>();
	return isMemberType(u?.memberType) ? u.memberType : "offline";
}

/** The member a booking is for: the caller when a member, else body.userId. */
const bookingTarget = (req: Request): string | undefined => {
	if (!req.user) return undefined;
	if (req.user.role === "user") return req.user.id;
	const fromBody = (req.body as { userId?: unknown } | undefined)?.userId;
	return typeof fromBody === "string" ? fromBody : undefined;
};

/**
 * 403 for online members when `appliesTo(req)` says this request is an
 * in-gym booking. Applies to bookings a member makes and to bookings staff
 * make on a member's behalf (`body.userId`).
 */
export const requireInGymMember = (
	appliesTo: (req: Request) => Promise<boolean> | boolean = () => true,
): RequestHandler => {
	return async (req, res, next) => {
		try {
			const target = bookingTarget(req);
			if (!target) return next();
			if (!(await appliesTo(req))) return next();
			if ((await getMemberType(target)) !== "online") return next();
			res.status(403).json({
				message: IN_GYM_ONLY_MESSAGE,
				error: IN_GYM_ONLY_MESSAGE,
				code: IN_GYM_ONLY_CODE,
			});
		} catch (error) {
			next(error);
		}
	};
};

/**
 * Whether a group-class booking (`sessionId` / `classId`, a ScheduledSession
 * ObjectId or a Class UUID) is for an in-person class. Online and live-stream
 * classes are open to online members; an unknown class is left to the
 * booking engine to reject.
 */
export async function isInPersonClassBooking(body: {
	sessionId?: unknown;
	classId?: unknown;
}): Promise<boolean> {
	const sessionId = typeof body.sessionId === "string" ? body.sessionId : undefined;
	const classIdRaw = typeof body.classId === "string" ? body.classId : undefined;
	let classId: unknown = classIdRaw;
	if (sessionId && mongoose.Types.ObjectId.isValid(sessionId)) {
		const s = await ScheduledSession.findById(sessionId)
			.select("classId")
			.lean<{ classId?: unknown } | null>();
		if (s?.classId) classId = s.classId;
	}
	classId ??= sessionId;
	if (!classId) return false;
	let klass: { mode?: string | null; sessionType?: string | null } | null = null;
	try {
		klass = await Class.findById(classId)
			.select("mode sessionType")
			.lean<{ mode?: string | null; sessionType?: string | null } | null>();
	} catch {
		return false; // not a class id; the engine answers it
	}
	if (!klass) return false;
	return !isBroadcastClass(klass);
}

/** POST /bookings: slot + service bookings are in-branch; classes depend on the class. */
export const isInGymBooking = async (req: Request): Promise<boolean> => {
	const body = (req.body ?? {}) as Record<string, unknown>;
	if (body.sessionId || body.classId) return isInPersonClassBooking(body);
	return true;
};

/** Personal training: in person unless the session is explicitly ONLINE. */
export const isInPersonPtBooking = (req: Request): boolean => {
	const mode = String((req.body as { appointmentMode?: unknown } | undefined)?.appointmentMode ?? "")
		.trim()
		.toUpperCase();
	return mode !== "ONLINE";
};
