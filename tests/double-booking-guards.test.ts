/**
 * Double-booking guards: the two unique indexes and the code that handles them.
 *
 *   1. Both indexes build on MongoDB 7 (the expert one used to be rejected).
 *   2. Index semantics: active duplicates refused; unassigned requests,
 *      cancelled rows and other times allowed.
 *   3. A member tapping Book 10 times at once on one class gets ONE booking
 *      and pays ONE credit (the losers' rollback refunds only their own).
 *   4. Cancel, then rebook the same session, still works.
 *   5. 50 members racing for the only nutritionist: one gets the expert.
 *   6. PT reschedule onto a time the trainer already has: 409, not a clash.
 *
 * Needs a local replica-set MongoDB and refuses anything else:
 *   TEST_MONGODB_URL="mongodb://127.0.0.1:27019/dbl?replicaSet=rs0" bun run test:double-booking
 */
import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import mongoose from "mongoose";

const url = process.env.TEST_MONGODB_URL ?? "";
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url)) {
	console.error("TEST_MONGODB_URL must point at a local throwaway MongoDB. Refusing.");
	process.exit(1);
}
process.env.MONGODB_URL = url;
process.env.JWT_SECRET ||= "double-booking-test-secret";
process.env.API_RATE_LIMIT_MAX ||= "100000";

const { default: app } = await import("../src/app");
const { getJwtConfig, signAuthToken } = await import("../src/utils/jwt");
const { default: UnifiedBooking } = await import("../src/models/UnifiedBooking");
const { default: Bookings } = await import("../src/models/Bookings");
const { ExpertType, AppointmentMode } = await import("../src/models/Enums");
const { getOrCreateExpertSchedule, updateExpertSchedule } = await import(
	"../src/services/expert-schedule.service"
);
const { reschedulePersonalTrainingBooking } = await import(
	"../src/services/unified-booking.service"
);

let failed = 0;
const check = (cond: boolean, name: string) => {
	if (!cond) failed++;
	console.log(`  ${cond ? "✅" : "❌ FAILED:"} ${name}`);
};
const oid = () => new mongoose.Types.ObjectId();
const jwtConfig = getJwtConfig();
if (!jwtConfig) throw new Error("JWT not configured");
const config = jwtConfig;
const tokenFor = (id: unknown, role = "user") =>
	signAuthToken({ id: String(id), email: `${role}-${id}@dbl.test`, role: role as never }, config);

let base = "";
const post = async (path: string, token: string, body: unknown) => {
	const res = await fetch(`${base}${path}`, {
		method: "POST",
		headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	return { status: res.status, body: await res.text() };
};
const isDup = async (fn: () => Promise<unknown>) => {
	try {
		await fn();
		return false;
	} catch (e) {
		return (e as { code?: number }).code === 11000;
	}
};

async function main() {
	await mongoose.connect(url);
	const db = mongoose.connection.db;
	if (!db) throw new Error("not connected");
	await db.dropDatabase();

	console.log("\n1. Indexes build");
	let built = true;
	for (const model of [UnifiedBooking, Bookings] as mongoose.Model<any>[]) {
		try {
			await model.createIndexes();
		} catch (e) {
			built = false;
			console.log(`  ${model.modelName}: ${(e as Error).message}`);
		}
	}
	check(built, "UnifiedBooking and Bookings indexes build on this MongoDB");
	const ubIdx = (await UnifiedBooking.collection.indexes()).find((i) => i.name === "uniq_active_expert_slot");
	const bkIdx = (await Bookings.collection.indexes()).find((i) => i.name === "uniq_active_member_session");
	check(Boolean(ubIdx?.unique), "uniq_active_expert_slot is unique");
	check(Boolean(bkIdx?.unique), "uniq_active_member_session is unique");

	console.log("\n2. Index semantics");
	const day = new Date(Date.UTC(2030, 0, 15));
	const expert = oid();
	const ub = (o: Record<string, unknown>) =>
		db.collection("unifiedbookings").insertOne({
			userId: oid(),
			bookingDate: day,
			startTime: "10:00",
			endTime: "10:45",
			status: "CONFIRMED",
			...o,
		});
	await ub({ expertId: expert });
	check(await isDup(() => ub({ expertId: expert, status: "PENDING" })), "second active booking for the same expert and time → refused");
	check(!(await isDup(() => ub({ expertId: expert, status: "CANCELLED" }))), "a cancelled row at that time is allowed");
	check(!(await isDup(() => ub({ expertId: expert, startTime: "11:00" }))), "the same expert at another time is allowed");
	check(!(await isDup(() => ub({ expertId: null, status: "PENDING" }))) && !(await isDup(() => ub({ expertId: null, status: "PENDING" }))), "unassigned requests (expertId null) may share a time");
	const member = oid();
	const bk = (o: Record<string, unknown>) =>
		db.collection("bookings").insertOne({ user: member, sessionId: "s-1", status: "Confirmed", ...o });
	await bk({});
	check(await isDup(() => bk({ status: "Booked" })), "second live booking for the same member and session → refused");
	check(!(await isDup(() => bk({ status: "Cancelled" }))), "a cancelled row for that session is allowed");
	check(!(await isDup(() => bk({ sessionId: null, status: "Confirmed" }))) && !(await isDup(() => bk({ sessionId: null, status: "Confirmed" }))), "slot bookings (no sessionId) are unaffected");
	await db.collection("unifiedbookings").deleteMany({});
	await db.collection("bookings").deleteMany({});

	const server = http.createServer(app);
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

	const yearAgo = new Date(Date.now() - 365 * 86400_000);
	const nextYear = new Date(Date.now() + 365 * 86400_000);
	const makeMembers = async (count: number, credits: number, tag: string) => {
		const ids = Array.from({ length: count }, () => oid());
		await db.collection("users").insertMany(
			ids.map((_id, i) => ({ _id, username: `${tag}-${i}`, email: `${tag}-${i}@dbl.test`, isActive: true, status: "ACTIVE", onboarded: true })),
		);
		await db.collection("memberships").insertMany(
			ids.map((user) => ({ user, planName: "Plan", creditsIncluded: credits, creditsRemaining: credits, price: 0, status: "Active", startDate: yearAgo, endDate: nextYear, createdAt: new Date() })),
		);
		return ids;
	};
	const creditsLeft = async (user: unknown) =>
		(await db.collection("memberships").findOne({ user }))?.creditsRemaining as number;

	try {
		console.log("\n3. One member taps Book 10 times at once");
		const classId = randomUUID(); // Class._id is a UUID string
		await db.collection<{ _id: string } & Record<string, unknown>>("classes").insertOne({
			_id: classId, name: "Guard class", status: "ACTIVE", isPublished: true, mode: "offline",
			sessionType: "group_class", creditCost: 1, bookingWindowValue: 72, bookingWindowUnit: "hours", createdAt: new Date(),
		});
		const sessionId = oid();
		await db.collection("scheduledsessions").insertOne({
			_id: sessionId, classId, sessionDate: new Date(Date.now() + 86400_000), startTime: "07:00", endTime: "08:00",
			deliveryType: "OFFLINE", capacity: 20, currentBookings: 0, remainingCapacity: 20, status: "SCHEDULED", isPublished: true,
		});
		const [tapper] = await makeMembers(1, 5, "tap");
		const tok = tokenFor(tapper);
		const taps = await Promise.all(Array.from({ length: 10 }, () => post("/bookings", tok, { sessionId: String(sessionId) })));
		const tally = taps.reduce<Record<number, number>>((m, r) => ({ ...m, [r.status]: (m[r.status] ?? 0) + 1 }), {});
		console.log(`  responses: ${JSON.stringify(tally)}`);
		const live = await db.collection("bookings").countDocuments({ user: tapper, status: { $ne: "Cancelled" } });
		const sess = await db.collection("scheduledsessions").findOne({ _id: sessionId });
		check(live === 1, `exactly one booking (got ${live})`);
		check((await creditsLeft(tapper)) === 4, `exactly one credit spent (left ${await creditsLeft(tapper)} of 5)`);
		check(sess?.currentBookings === 1 && sess?.remainingCapacity === 19, `one seat taken (${sess?.currentBookings} booked, ${sess?.remainingCapacity} left)`);
		check(taps.filter((r) => r.status === 201).length === 1, "exactly one tap succeeds");
		// A tap whose credits were briefly held by the others can still end up
		// 402 if it runs out before the winner's booking row exists; most say 409.
		check(taps.every((r) => r.status === 201 || r.status === 409 || r.status === 402), "the rest are refused (409 already registered, or 402)");

		console.log("\n4. Cancel, then rebook the same session");
		const booking = await db.collection("bookings").findOne({ user: tapper, status: { $ne: "Cancelled" } });
		const cancel = await post(`/bookings/${booking?._id}/cancel`, tok, {});
		check(cancel.status === 200, `cancel → 200 (${cancel.status})`);
		const rebook = await post("/bookings", tok, { sessionId: String(sessionId) });
		check(rebook.status === 201, `rebook after cancel → 201 (${rebook.status} ${rebook.status === 201 ? "" : rebook.body.slice(0, 120)})`);

		console.log("\n5. 50 members book the only nutritionist at the same time");
		const nutri = oid();
		await db.collection("users").insertOne({ _id: nutri, username: "Nina", email: "nina@dbl.test", staffRole: "nutritionist", isActive: true });
		await getOrCreateExpertSchedule(String(nutri), ExpertType.Nutritionist);
		await updateExpertSchedule(
			String(nutri),
			{
				weeklySlots: [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({ dayOfWeek, isAvailable: true, startTime: "00:00", endTime: "23:00" })),
				slotDurationMinutes: 45, bufferMinutes: 15,
				supportedModes: [AppointmentMode.IN_PERSON, AppointmentMode.ONLINE],
				maxAdvanceBookingDays: 60, isActive: true,
			},
			ExpertType.Nutritionist,
		);
		const racers = await makeMembers(50, 5, "race");
		const dateIso = new Date(Date.now() + 3 * 86400_000).toISOString().slice(0, 10);
		const race = await Promise.all(
			racers.map((m) => post("/nutritionist/book", tokenFor(m), { date: dateIso, startTime: "11:00", endTime: "11:45", appointmentMode: "IN_PERSON" })),
		);
		const raceTally = race.reduce<Record<number, number>>((m, r) => ({ ...m, [r.status]: (m[r.status] ?? 0) + 1 }), {});
		console.log(`  responses: ${JSON.stringify(raceTally)}`);
		const assigned = await UnifiedBooking.collection.countDocuments({ expertId: nutri, startTime: "11:00", status: { $in: ["PENDING", "CONFIRMED"] } });
		check(assigned === 1, `the nutritionist holds exactly one booking at 11:00 (got ${assigned})`);
		check(race.every((r) => r.status === 201 || r.status === 409), "every request answers 201 or 409 (no 500s)");

		console.log("\n6. PT reschedule onto a taken time");
		const trainer = oid();
		const pt = (startTime: string, endTime: string) =>
			db.collection("unifiedbookings").insertOne({
				userId: oid(), expertId: trainer, bookingDate: day, startTime, endTime, status: "CONFIRMED",
				serviceCategory: "EXPERT_SESSION", serviceSubtype: "TRAINER", appointmentMode: "IN_PERSON", location: "Club",
			});
		await pt("09:00", "10:00");
		const second = await pt("12:00", "13:00");
		let conflict = "";
		try {
			await reschedulePersonalTrainingBooking({
				bookingId: String(second.insertedId), requesterId: String(oid()), requesterRole: "admin",
				bookingDate: day, startTime: "09:30", endTime: "10:30",
			});
		} catch (e) {
			conflict = (e as Error).name;
		}
		check(conflict === "SlotConflictError", `overlapping reschedule refused (${conflict || "accepted"})`);
		let free = true;
		try {
			await reschedulePersonalTrainingBooking({
				bookingId: String(second.insertedId), requesterId: String(oid()), requesterRole: "admin",
				bookingDate: day, startTime: "14:00", endTime: "15:00",
			});
		} catch {
			free = false;
		}
		check(free, "reschedule to a free time still works");
	} finally {
		await new Promise<void>((r) => server.close(() => r()));
		await db.dropDatabase();
		await mongoose.disconnect();
	}

	console.log(failed ? `\n${failed} check(s) failed.` : "\n🎉 Double-booking guards hold.");
	process.exit(failed ? 1 : 0);
}

main().catch(async (err) => {
	console.error(err);
	await mongoose.disconnect().catch(() => undefined);
	process.exit(1);
});
