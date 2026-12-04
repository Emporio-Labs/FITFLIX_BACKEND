import type { Server as HttpServer } from "node:http";
import { type Socket, Server as SocketIOServer } from "socket.io";
import { getJwtConfig, verifyAuthToken } from "../utils/jwt";
import { allowedBranchRoom } from "../utils/branch-scope";
import {
	clearWebPushForOperationalAlert,
	sendWebPushForOperationalAlert,
} from "./webpush.service";

export type FrontDeskEvent =
	| "appointment_created"
	| "slot_consumed"
	| "slot_released"
	| "onboarding_progress_changed"
	| "waitlist_updated";

export type UserEvent =
	| "appointment_booked"
	| "appointment_rescheduled"
	| "appointment_cancelled"
	| "appointment_reminder"
	| "onboarding_step_updated"
	| "membership_expiry_reminder"
	| "community_post_liked"
	| "community_post_commented"
	| "community_comment_replied"
	| "waitlist_promoted"
	| "waitlist_skipped_insufficient_credits"
	| "coach_message"
	| "coach_feedback"
	| "workout_completed"
	| "bca_scan_synced"
	| "goal_milestone"
	| "habit_reminder"
	| "system_test"
	| "phone_number_amended"
	| "session_live_now"
	| "session_live_ended"
	| "credits_deducted"
	| "credits_low"
	| "moderation_post_update";

export type NutritionistEvent =
	| "new_user_assigned"
	| "appointment_added"
	| "appointment_rescheduled";

let io: SocketIOServer | null = null;

/** Call once from index.ts after creating the HTTP server. */
export function initSocketIO(httpServer: HttpServer): SocketIOServer {
	io = new SocketIOServer(httpServer, {
		path: process.env.SOCKET_IO_PATH ?? "/socket.io",
		cors: {
			origin: (process.env.CORS_ALLOWED_ORIGINS ?? "")
				.split(",")
				.map((o) => o.trim())
				.filter(Boolean),
			methods: ["GET", "POST"],
			credentials: false,
		},
		transports: ["websocket", "polling"],
	});

	// JWT authentication middleware for all socket connections
	io.use((socket: Socket, next: any) => {
		const token =
			socket.handshake.auth?.token ??
			(socket.handshake.headers.authorization ?? "").replace("Bearer ", "");

		if (!token) {
			next(new Error("Missing auth token"));
			return;
		}

		const config = getJwtConfig();
		if (!config) {
			next(new Error("JWT not configured"));
			return;
		}

		const user = verifyAuthToken(token, config);
		if (!user) {
			next(new Error("Invalid or expired token"));
			return;
		}

		// Attach user to socket data
		socket.data.user = user;
		next();
	});

	io.on("connection", (socket: Socket) => {
		const user = socket.data.user as { id: string; role: string } | undefined;
		if (!user) {
			socket.disconnect();
			return;
		}

		// Join personal room
		void socket.join(`user:${user.id}`);

		// Join role rooms
		if (user.role === "admin" || user.role === "frontdesk") {
			void socket.join("frontdesk");
		}
		if (user.role === "nutritionist") {
			void socket.join(`nutritionist:${user.id}`);
		}

		// Join branch room if authorized staff (FX-35.5)
		const isStaffRole = [
			"admin",
			"frontdesk",
			"trainer",
			"nutritionist",
			"doctor",
		].includes(user.role);
		const branchId =
			socket.handshake.auth?.branchId || socket.handshake.query?.branchId;
		// Staff other than admins may only join their own branch's room (FX-21),
		// so a trainer at one branch can't listen to another branch's alerts.
		const joinBranch = async (requested: unknown) => {
			if (!isStaffRole) return;
			try {
				const room = await allowedBranchRoom(user, requested);
				if (room) await socket.join(`branch:${room}`);
				else if (typeof requested === "string" && requested.trim()) {
					socket.emit("branch:join_refused", { branchId: requested.trim() });
				}
			} catch {
				// a lookup failure just means no branch room
			}
		};
		void joinBranch(branchId);

		socket.on("join_branch", (bId: string) => {
			void joinBranch(bId);
		});

		socket.on("leave_branch", (bId: string) => {
			if (typeof bId === "string" && bId.trim()) {
				void socket.leave(`branch:${bId.trim()}`);
			}
		});

		// Chat presence: a client says whether its window is actually in front.
		// A dashboard left open in a background tab is connected but nobody is
		// looking, so it must not swallow the push notification.
		socket.on("chat:focus", (visible: unknown) => {
			socket.data.chatFocused = visible !== false;
		});

		socket.on("disconnect", () => {
			// Cleanup is automatic — rooms are vacated on disconnect
		});
	});

	console.log("[socket.io] Server initialized");
	return io;
}

// ─── Emit helpers ─────────────────────────────────────────────────────────────

export function emitToUser(
	userId: string,
	event: UserEvent,
	data: unknown,
): void {
	if (!io) return;
	io.to(`user:${userId}`).emit(event, data);
}

export function emitToFrontDesk(event: FrontDeskEvent, data: unknown): void {
	if (!io) return;
	io.to("frontdesk").emit(event, data);
}

export function emitToNutritionist(
	nutritionistId: string,
	event: NutritionistEvent,
	data: unknown,
): void {
	if (!io) return;
	io.to(`nutritionist:${nutritionistId}`).emit(event, data);
}

export function emitOperationalAlert(alert: any): void {
	// FX-39.1: Critical alerts are also sent as a device notification to target staff & escalation roles
	if (alert?.severity === "critical") {
		void sendWebPushForOperationalAlert(alert);
	}

	if (!io) return;
	const branchRoom = alert.branchId ? `branch:${alert.branchId.toString()}` : null;
	if (branchRoom) {
		io.to(branchRoom).emit("operational_alert:new", alert);
	}
	io.to("frontdesk").emit("operational_alert:new", alert);
	emitBranchBoardRefresh(alert.branchId?.toString());
}

export function emitAlertAcknowledged(alert: any): void {
	// FX-39.4: Acknowledging clears the device notification on other devices
	void clearWebPushForOperationalAlert(alert);

	if (!io) return;
	const branchRoom = alert.branchId ? `branch:${alert.branchId.toString()}` : null;
	if (branchRoom) {
		io.to(branchRoom).emit("operational_alert:acknowledged", alert);
	}
	io.to("frontdesk").emit("operational_alert:acknowledged", alert);
	emitBranchBoardRefresh(alert.branchId?.toString());
}

export function emitAlertResolved(alert: any): void {
	// FX-39.4: Resolution clears the device notification on other devices
	void clearWebPushForOperationalAlert(alert);

	if (!io) return;
	const branchRoom = alert.branchId ? `branch:${alert.branchId.toString()}` : null;
	if (branchRoom) {
		io.to(branchRoom).emit("operational_alert:resolved", alert);
	}
	io.to("frontdesk").emit("operational_alert:resolved", alert);
	emitBranchBoardRefresh(alert.branchId?.toString());
}

/**
 * FX-43.2: Broadcasts live operations board refresh to branch rooms & admin/frontdesk.
 */
export function emitBranchBoardRefresh(branchId?: string): void {
	if (!io) return;
	if (branchId) {
		io.to(`branch:${branchId}`).emit("branch_board:refresh", { branchId });
	}
	io.to("frontdesk").emit("branch_board:refresh", { branchId });
}

export function getIO(): SocketIOServer | null {
	return io;
}



// ─── Chat ─────────────────────────────────────────────────────────────────────

export type ChatEvent =
	| "chat:message"
	| "chat:message_deleted"
	| "chat:read"
	| "chat:conversation";

/**
 * Chat events go to the personal room every socket joins on connect. Members,
 * trainers and admins all have one, whichever collection their id comes from.
 */
export function emitChatEvent(
	participantId: string,
	event: ChatEvent,
	data: unknown,
): void {
	if (!io) return;
	io.to(`user:${participantId}`).emit(event, data);
}

/**
 * True when this person has a live socket whose window is in front — i.e. they
 * will see a message land. A socket that never reported focus counts as
 * attentive; one that reported "hidden" does not.
 */
export function isAttentive(participantId: string): boolean {
	if (!io) return false;
	const room = io.sockets.adapter.rooms.get(`user:${participantId}`);
	if (!room) return false;
	for (const socketId of room) {
		const socket = io.sockets.sockets.get(socketId);
		if (socket && socket.data.chatFocused !== false) return true;
	}
	return false;
}
