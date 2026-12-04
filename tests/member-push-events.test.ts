/**
 * Phase 2 member push events: credits deducted, low credit balance, group
 * class booking confirmed, live broadcast ended (and started, smoke only).
 *
 * FCM isn't configured in tests, so pushes are no-ops; `notify()` still
 * stores the in-app Notification row, which is what these checks read.
 *
 * Connects to MONGODB_URL (default mongodb://127.0.0.1:27017/hybridhuman) and
 * refuses anything that isn't a local database.
 */
import mongoose from "mongoose";
import Bookings from "../src/models/Bookings";
import ClassModel from "../src/models/Class";
import {
	CreditTransactionSource,
	Gender,
	MembershipStatus,
	NotificationKind,
	UserStatus,
} from "../src/models/Enums";
import Membership from "../src/models/Membership";
import Notification from "../src/models/Notification";
import ScheduledSession from "../src/models/ScheduledSession";
import User from "../src/models/User";
import CreditTransaction from "../src/models/CreditTransaction";
import {
	formatSessionWhen,
	notifyGroupClassBooked,
	notifyLiveStreamStarted,
} from "../src/services/member-push-events.service";
import { finalizeSession } from "../src/services/session-finalize.service";
import { consumeCredits } from "../src/utils/credit.service";
import { assert } from "./test-helpers";

const mongoUri =
	process.env.MONGODB_URL ||
	process.env.MONGODB_URI ||
	"mongodb://127.0.0.1:27017/hybridhuman";

/** notify() runs fire-and-forget; wait until `count` rows exist or time out. */
async function waitForNotifications(
	userId: unknown,
	kind: NotificationKind,
	count: number,
	timeoutMs = 3000,
) {
	const deadline = Date.now() + timeoutMs;
	let rows: any[] = [];
	while (Date.now() < deadline) {
		rows = await Notification.find({ userId, kind }).sort({ createdAt: 1 }).lean();
		if (rows.length >= count) return rows;
		await new Promise((r) => setTimeout(r, 50));
	}
	return rows;
}

/** Give any stray fire-and-forget sends time to land before counting "none". */
const settle = () => new Promise((r) => setTimeout(r, 400));

async function run() {
	console.log("\n🧪 Member push events");
	if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(mongoUri)) {
		throw new Error(`Refusing to run against a non-local database: ${mongoUri}`);
	}
	if (mongoose.connection.readyState === 0) await mongoose.connect(mongoUri);

	const tag = `MPE_${Date.now()}`;
	const created = {
		users: [] as unknown[],
		memberships: [] as unknown[],
		classes: [] as unknown[],
		sessions: [] as unknown[],
	};
	let seq = 0;
	const makeUser = async (label: string) => {
		seq += 1;
		const u = await User.create({
			username: `${tag} ${label}`,
			email: `${tag.toLowerCase()}.${seq}@example.com`,
			phone: `+9191${String(Date.now()).slice(-6)}${seq}`,
			gender: Gender.Female,
			age: 30,
			role: "user",
			status: UserStatus.Active,
			isActive: true,
		});
		created.users.push(u._id);
		return u;
	};

	try {
		// ── Credits deducted and low balance ─────────────────────────────
		console.log("\n🔎 Credits deducted and low credit balance");
		const member = await makeUser("Credits");
		const membership = await Membership.create({
			user: member._id,
			planName: `${tag} Plan`,
			price: 0,
			creditsIncluded: 3,
			creditsRemaining: 3,
			status: MembershipStatus.Active,
			startDate: new Date(Date.now() - 60_000),
			endDate: new Date(Date.now() + 30 * 86_400_000),
		});
		created.memberships.push(membership._id);

		await consumeCredits({
			userId: String(member._id),
			amount: 2,
			sourceType: CreditTransactionSource.Booking,
			reason: "test booking",
		});
		const deducted = await waitForNotifications(member._id, NotificationKind.CreditsDeducted, 1);
		assert(deducted.length === 1, "a credits-deducted notification is stored");
		assert(
			deducted[0]?.body ===
				"2 credits have been deducted for your session. Remaining balance: 1 credit.",
			`it states the amount and the remaining balance (got "${deducted[0]?.body}")`,
		);
		const low = await waitForNotifications(member._id, NotificationKind.CreditsLow, 1);
		assert(low.length === 1, "going from 3 to 1 credit sends the low-balance alert");

		await consumeCredits({
			userId: String(member._id),
			amount: 1,
			sourceType: CreditTransactionSource.Booking,
			reason: "test booking 2",
		});
		const deducted2 = await waitForNotifications(member._id, NotificationKind.CreditsDeducted, 2);
		assert(deducted2.length === 2, "a second deduction stores a second notification");
		assert(
			deducted2[1]?.body ===
				"1 credit has been deducted for your session. Remaining balance: 0 credits.",
			`singular and zero are worded correctly (got "${deducted2[1]?.body}")`,
		);
		await settle();
		const lowAfter = await Notification.countDocuments({ userId: member._id, kind: NotificationKind.CreditsLow });
		assert(lowAfter === 1, "already below the threshold: no second low-balance alert");

		// ── Group class booking confirmed ────────────────────────────────
		console.log("\n🔎 Group class booking confirmed");
		const klass = await ClassModel.create({
			name: `${tag} Morning HIIT`,
			description: "fixture",
			status: "ACTIVE",
			creditCost: 1,
			mode: "online",
			sessionType: "group_class",
			instructor: "Test Host",
			maxParticipants: 10,
			access: "members_only",
			isPublished: true,
		});
		created.classes.push(klass._id);
		const sessionDate = new Date(Date.UTC(2027, 0, 8)); // a Friday
		await notifyGroupClassBooked({
			userId: String(member._id),
			sessionId: "507f1f77bcf86cd799439099",
			classId: String(klass._id),
			sessionDate,
			startTime: "07:00",
		});
		const booked = await waitForNotifications(member._id, NotificationKind.AppointmentBooked, 1);
		assert(booked.length === 1, "a booking-confirmed notification is stored");
		assert(
			booked[0]?.body === `✅ Your ${tag} Morning HIIT booking is confirmed for ${formatSessionWhen(sessionDate, "07:00")}.`,
			`it names the class and time (got "${booked[0]?.body}")`,
		);
		assert(
			booked[0]?.data?.targetType === "group_class" && booked[0]?.data?.classId === String(klass._id),
			"its data routes the app to the group class",
		);
		const when = formatSessionWhen(sessionDate, "07:00");
		assert(
			when.includes("Fri") && when.includes("8 Jan") && when.endsWith(", 07:00"),
			`the date reads as weekday, day, month and time (got "${when}")`,
		);

		// ── Live broadcast ended ─────────────────────────────────────────
		console.log("\n🔎 Live broadcast ended");
		const live = await ClassModel.create({
			name: `${tag} Live Yoga`,
			description: "fixture",
			status: "ACTIVE",
			creditCost: 0,
			mode: "online",
			sessionType: "live_stream",
			instructor: "Asha",
			maxParticipants: 100,
			access: "members_only",
			isPublished: true,
		});
		created.classes.push(live._id);
		const liveSession = await ScheduledSession.create({
			classId: live._id,
			sessionDate: new Date(),
			startTime: "06:00",
			endTime: "07:00",
			deliveryType: "ONLINE",
			capacity: 100,
			currentBookings: 0,
			remainingCapacity: 100,
			status: "SCHEDULED",
		});
		created.sessions.push(liveSession._id);

		const viewerA = await makeUser("Viewer A");
		const viewerB = await makeUser("Viewer B");
		const absent = await makeUser("Booked not joined");
		for (const [u, joinedAt] of [
			[viewerA, new Date()],
			[viewerB, new Date()],
			[absent, null],
		] as const) {
			await Bookings.create({
				user: u._id,
				sessionId: String(liveSession._id),
				classId: String(live._id),
				bookingDate: liveSession.sessionDate,
				startTime: "06:00",
				endTime: "07:00",
				status: "Confirmed",
				joinedAt,
				creditsBypassed: true,
				creditCostSnapshot: 0,
			});
		}

		await finalizeSession(liveSession, { endedBy: null, reason: "test end", zegoConfig: null });
		const endedA = await waitForNotifications(viewerA._id, NotificationKind.SessionLiveEnded, 1);
		const endedB = await waitForNotifications(viewerB._id, NotificationKind.SessionLiveEnded, 1);
		assert(endedA.length === 1 && endedB.length === 1, "both viewers are told the broadcast ended");
		assert(
			endedA[0]?.body === "The live session has ended. Recording will be available shortly.",
			"the ended message matches the quotation's wording",
		);
		await settle();
		assert(
			(await Notification.countDocuments({ userId: absent._id, kind: NotificationKind.SessionLiveEnded })) === 0,
			"a member who booked but never joined is not told",
		);

		await finalizeSession(liveSession, { endedBy: null, reason: "retry", zegoConfig: null });
		await settle();
		assert(
			(await Notification.countDocuments({ userId: viewerA._id, kind: NotificationKind.SessionLiveEnded })) === 1,
			"ending an already-ended session doesn't notify again",
		);

		// A group class (not a broadcast) ending sends nothing.
		const groupSession = await ScheduledSession.create({
			classId: klass._id,
			sessionDate: new Date(),
			startTime: "08:00",
			endTime: "09:00",
			deliveryType: "ONLINE",
			capacity: 10,
			currentBookings: 0,
			remainingCapacity: 10,
			status: "SCHEDULED",
		});
		created.sessions.push(groupSession._id);
		await Bookings.create({
			user: viewerA._id,
			sessionId: String(groupSession._id),
			classId: String(klass._id),
			bookingDate: groupSession.sessionDate,
			startTime: "08:00",
			endTime: "09:00",
			status: "Confirmed",
			joinedAt: new Date(),
			creditsBypassed: true,
			creditCostSnapshot: 0,
		});
		await finalizeSession(groupSession, { endedBy: null, reason: "test end", zegoConfig: null });
		await settle();
		assert(
			(await Notification.countDocuments({ userId: viewerA._id, kind: NotificationKind.SessionLiveEnded })) === 1,
			"a group class ending sends no broadcast-ended notification",
		);

		// ── Live broadcast started (FCM topic; no-op without Firebase) ───
		console.log("\n🔎 Live broadcast started");
		let threw = false;
		try {
			await notifyLiveStreamStarted(liveSession);
			await notifyLiveStreamStarted(groupSession);
			await notifyLiveStreamStarted({ _id: new mongoose.Types.ObjectId() });
		} catch {
			threw = true;
		}
		assert(!threw, "the live-started sender never throws, for live, non-live or classless sessions");

		console.log("\n✅ All member push event tests passed");
	} finally {
		await Notification.deleteMany({ userId: { $in: created.users } });
		await CreditTransaction.deleteMany({ user: { $in: created.users } });
		await Bookings.deleteMany({ user: { $in: created.users } });
		await ScheduledSession.deleteMany({ _id: { $in: created.sessions } });
		await ClassModel.deleteMany({ _id: { $in: created.classes } });
		await Membership.deleteMany({ _id: { $in: created.memberships } });
		await User.deleteMany({ _id: { $in: created.users } });
		await mongoose.disconnect();
	}
}

// Exit explicitly: imported services start timers that keep the process alive.
run()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error("❌ Test failed:", err);
		process.exit(1);
	});
