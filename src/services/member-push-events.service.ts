import Bookings from "../models/Bookings";
import Class from "../models/Class";
import { NotificationChannel, NotificationKind } from "../models/Enums";
import { isAllowedTopic, sendPushToTopic } from "./fcm.service";
import { notify } from "./notification.service";

/**
 * Member push events from the Phase 2 notification list that had no sender:
 * live broadcast started and ended, group-class booking confirmed, credits
 * deducted and low credit balance.
 *
 * Every function here is fire-and-forget: callers `void` them after their
 * own write has succeeded, and nothing in here may throw back into a
 * booking, credit or session flow. A lost push is acceptable; a failed
 * booking because a push failed is not.
 */

/** A balance below this after a deduction triggers the low-credit alert. */
export const LOW_CREDIT_THRESHOLD = 2;

const BUSINESS_TZ = process.env.BUSINESS_TIMEZONE || "Asia/Kolkata";

const PUSH_CHANNELS = [
	NotificationChannel.InApp,
	NotificationChannel.Push,
	NotificationChannel.Socket,
];

const log = (event: string, err: unknown) =>
	console.error(`[member-push] ${event} failed`, err);

/** "Fri 5 Dec, 07:00" — the session's day in the business timezone. */
export function formatSessionWhen(
	sessionDate: Date | string | null | undefined,
	startTime?: string | null,
): string {
	const date = sessionDate ? new Date(sessionDate) : null;
	const day =
		date && !Number.isNaN(date.getTime())
			? date.toLocaleDateString("en-IN", {
					timeZone: BUSINESS_TZ,
					weekday: "short",
					day: "numeric",
					month: "short",
				})
			: "";
	return [day, startTime ?? ""].filter(Boolean).join(", ");
}

const creditsWord = (n: number) => (n === 1 ? "credit" : "credits");

/** Event 9 · "Your group class booking is confirmed for [Date & Time]." */
export async function notifyGroupClassBooked(params: {
	userId: string;
	sessionId: string;
	classId: string;
	sessionDate?: Date | string | null;
	startTime?: string | null;
}): Promise<void> {
	try {
		// Class ids are UUID strings, not ObjectIds.
		const klass = params.classId
			? await Class.findById(params.classId).select("name").lean<{ name?: string }>()
			: null;
		const when = formatSessionWhen(params.sessionDate, params.startTime);
		const className = klass?.name?.trim();
		await notify({
			userId: params.userId,
			kind: NotificationKind.AppointmentBooked,
			title: "Booking confirmed",
			body: `✅ Your ${className ? `${className} ` : "group class "}booking is confirmed${when ? ` for ${when}` : ""}.`,
			data: {
				targetType: "group_class",
				sessionId: params.sessionId,
				classId: params.classId,
			},
			channels: PUSH_CHANNELS,
		});
	} catch (err) {
		log("group-class booked", err);
	}
}

/**
 * Events 14 and 15 · credits deducted, and the low-balance alert when this
 * deduction is the one that takes the balance below the threshold (so a
 * member at 1 credit isn't nagged on every refund-and-rebook).
 */
export async function notifyCreditsDeducted(params: {
	userId: string;
	amount: number;
	balanceBefore: number;
	balanceAfter: number;
}): Promise<void> {
	const { userId, amount, balanceBefore, balanceAfter } = params;
	if (!(amount > 0)) return;
	try {
		await notify({
			userId,
			kind: NotificationKind.CreditsDeducted,
			title: "Credits deducted",
			body: `${amount} ${creditsWord(amount)} ${amount === 1 ? "has" : "have"} been deducted for your session. Remaining balance: ${balanceAfter} ${creditsWord(balanceAfter)}.`,
			data: { amount, balance: balanceAfter },
			channels: PUSH_CHANNELS,
		});
	} catch (err) {
		log("credits deducted", err);
	}

	if (balanceAfter < LOW_CREDIT_THRESHOLD && balanceBefore >= LOW_CREDIT_THRESHOLD) {
		try {
			await notify({
				userId,
				kind: NotificationKind.CreditsLow,
				title: "Low credit balance",
				body: "⚠️ Your credit balance is running low. Renew your plan to continue booking sessions.",
				data: { balance: balanceAfter, threshold: LOW_CREDIT_THRESHOLD },
				channels: PUSH_CHANNELS,
			});
		} catch (err) {
			log("low credit", err);
		}
	}
}

type SessionLike = {
	_id: unknown;
	classId?: unknown;
};

const liveStreamClass = async (session: SessionLike) => {
	if (!session.classId) return null;
	const klass = await Class.findById(String(session.classId))
		.select("name instructor sessionType")
		.lean<{ name?: string; instructor?: string; sessionType?: string }>();
	return klass?.sessionType === "live_stream" ? klass : null;
};

/**
 * Event 6 · "LIVE NOW — [Trainer Name] has started a live workout session."
 * A broadcast to every member, so it goes out once on the `all_users` FCM
 * topic the app subscribes to, not as one push per member.
 */
export async function notifyLiveStreamStarted(session: SessionLike): Promise<void> {
	try {
		const klass = await liveStreamClass(session);
		if (!klass) return;
		const topic = "all_users";
		if (!isAllowedTopic(topic)) return;
		const host = klass.instructor?.trim() || "Your trainer";
		await sendPushToTopic(topic, {
			title: `🔴 LIVE NOW${klass.name ? ` · ${klass.name}` : ""}`,
			body: `${host} has started a live workout session. Join now!`,
			data: {
				kind: NotificationKind.SessionLiveNow,
				targetType: "group_class",
				sessionId: String(session._id),
				classId: String(session.classId),
			},
		});
	} catch (err) {
		log("live started", err);
	}
}

/**
 * Event 8 · "The live session has ended. Recording will be available
 * shortly." Sent to the members who joined, who all hold a booking stamped
 * with `joinedAt` (the token endpoint creates one for open live streams).
 */
export async function notifyLiveStreamEnded(session: SessionLike): Promise<void> {
	try {
		const klass = await liveStreamClass(session);
		if (!klass) return;
		const viewerIds = await Bookings.distinct("user", {
			sessionId: String(session._id),
			joinedAt: { $ne: null },
		});
		await Promise.allSettled(
			viewerIds.map((userId) =>
				notify({
					userId: String(userId),
					kind: NotificationKind.SessionLiveEnded,
					title: klass.name ? `${klass.name} has ended` : "Live session ended",
					body: "The live session has ended. Recording will be available shortly.",
					data: {
						targetType: "group_class",
						sessionId: String(session._id),
						classId: String(session.classId),
					},
					channels: PUSH_CHANNELS,
				}),
			),
		);
	} catch (err) {
		log("live ended", err);
	}
}
