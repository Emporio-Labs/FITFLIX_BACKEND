import { NotificationChannel, NotificationKind } from "../models/Enums";
import Notification from "../models/Notification";
import { sendPushToUser } from "./fcm.service";
import { resolveNotificationDelivery } from "./notification-filter.service";
import {
	emitToFrontDesk,
	emitToNutritionist,
	emitToUser,
	type FrontDeskEvent,
	type NutritionistEvent,
	type UserEvent,
} from "./realtime.service";
import {
	sendWebPushToUser,
	type PushEventPreferenceKey,
} from "./webpush.service";

export { NotificationChannel, NotificationKind };

export interface NotifyPayload {
	userId: string;
	kind: NotificationKind;
	title: string;
	body: string;
	data?: Record<string, unknown>;
	channels?: NotificationChannel[];
	/**
	 * FX-25 · staff PWA deep-link. When present, taps on the Web Push
	 * notification navigate to this URL (`/admin/personal-training/today?highlight=<id>` etc).
	 */
	webPushUrl?: string;
	/**
	 * FX-25 · optional preference key that gates staff Web Push fan-out.
	 * If the recipient has switched this event off, the browser push is skipped
	 * (in-app + FCM + socket still fire per their own rules).
	 */
	webPushPreference?: PushEventPreferenceKey;
}

/** Send a notification through one or more channels. All failures are non-fatal. */
export async function notify(payload: NotifyPayload): Promise<void> {
	const channels = payload.channels ?? [NotificationChannel.InApp];
	const stringData = payload.data
		? Object.fromEntries(
				Object.entries(payload.data).map(([k, v]) => [k, String(v)]),
			)
		: undefined;

	// Check member notification preferences and quiet hours
	const decision = await resolveNotificationDelivery(payload.userId, payload.kind, {
		isMilestone: Boolean(payload.data?.isMilestone),
		isPR: Boolean(payload.data?.isPR),
		isTransactional: Boolean(payload.data?.isTransactional),
	});

	// In-app persistence. The created doc's id is threaded into the FCM data
	// payload below so a tapped push can mark the right notification read
	// without a round trip to look it up by content.
	let createdId: string | undefined;
	if (channels.includes(NotificationChannel.InApp) && decision.shouldInApp) {
		try {
			const created = await Notification.create({
				userId: payload.userId,
				kind: payload.kind,
				title: payload.title,
				body: payload.body,
				data: payload.data,
				channels,
				deliveredAt: new Date(),
			});
			createdId = String(created._id);
		} catch (err) {
			console.error("[notify] Failed to persist Notification", err);
		}
	}

	// Socket realtime
	if (channels.includes(NotificationChannel.Socket)) {
		try {
			emitToUser(payload.userId, mapKindToUserEvent(payload.kind), {
				...payload.data,
				title: payload.title,
				body: payload.body,
			});
		} catch (err) {
			console.error("[notify] Socket emit failed", err);
		}
	}

	// FCM push. `kind` and the persisted notification id ride along in the
	// data payload — without them the client can only guess at a tap's
	// destination and can't mark the right inbox row read.
	if (channels.includes(NotificationChannel.Push) && decision.shouldPush) {
		sendPushToUser(payload.userId, {
			title: payload.title,
			body: payload.body,
			data: {
				...stringData,
				kind: payload.kind,
				...(createdId ? { notificationId: createdId } : {}),
			},
		}).catch((err) => console.error("[notify] FCM push failed", err));

		// FX-25 · Web Push for the staff PWA. Same channel toggle; FCM handles
		// the Flutter user app, Web Push handles browsers/PWAs. Preference key
		// (if provided) lets a staff member opt out of a specific event type.
		sendWebPushToUser(
			payload.userId,
			{
				title: payload.title,
				body: payload.body,
				url: payload.webPushUrl,
				tag: payload.kind,
				data: {
					...stringData,
					kind: payload.kind,
					...(createdId ? { notificationId: createdId } : {}),
				},
			},
			payload.webPushPreference,
		).catch((err) => console.error("[notify] Web Push failed", err));
	}
}

function mapKindToUserEvent(kind: NotificationKind): UserEvent {
	const map: Record<NotificationKind, UserEvent> = {
		[NotificationKind.AppointmentBooked]: "appointment_booked",
		[NotificationKind.AppointmentRescheduled]: "appointment_rescheduled",
		[NotificationKind.AppointmentCancelled]: "appointment_cancelled",
		[NotificationKind.AppointmentReminder]: "appointment_reminder",
		[NotificationKind.OnboardingStepUpdated]: "onboarding_step_updated",
		[NotificationKind.MembershipExpiryReminder]: "membership_expiry_reminder",
		[NotificationKind.CommunityPostLiked]: "community_post_liked",
		[NotificationKind.CommunityPostCommented]: "community_post_commented",
		[NotificationKind.CommunityCommentReplied]: "community_comment_replied",
		[NotificationKind.WaitlistPromoted]: "waitlist_promoted",
		[NotificationKind.WaitlistSkippedInsufficientCredits]:
			"waitlist_skipped_insufficient_credits",
		[NotificationKind.CoachMessage]: "coach_message",
		[NotificationKind.CoachFeedback]: "coach_feedback",
		[NotificationKind.WorkoutCompleted]: "workout_completed",
		[NotificationKind.BcaScanSynced]: "bca_scan_synced",
		[NotificationKind.GoalMilestone]: "goal_milestone",
		[NotificationKind.HabitReminder]: "habit_reminder",
		[NotificationKind.SystemTest]: "system_test",
		[NotificationKind.PhoneNumberAmended]: "phone_number_amended",
		[NotificationKind.SessionLiveNow]: "session_live_now",
		[NotificationKind.SessionLiveEnded]: "session_live_ended",
		[NotificationKind.CreditsDeducted]: "credits_deducted",
		[NotificationKind.CreditsLow]: "credits_low",
		[NotificationKind.CommunityPostModerated]: "moderation_post_update",
	};
	return map[kind];
}

/** Fan-out to FrontDesk and optionally a nutritionist room. */
export function fanOutToAdmin(
	event: FrontDeskEvent,
	data: unknown,
	nutritionistId?: string,
): void {
	try {
		emitToFrontDesk(event, data);
	} catch (err) {
		console.error("[fanOutToAdmin] FrontDesk emit failed", err);
	}

	if (nutritionistId) {
		try {
			emitToNutritionist(
				nutritionistId,
				"appointment_added" as NutritionistEvent,
				data,
			);
		} catch (err) {
			console.error("[fanOutToAdmin] Nutritionist emit failed", err);
		}
	}
}
