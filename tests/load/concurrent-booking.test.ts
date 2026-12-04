/**
 * US-QA-04 — "50 concurrent bookings, no double-booking" (quotation verification plan).
 *
 * Fires truly simultaneous requests through the real routers and then checks the
 * database, not just the status codes:
 *
 *   A. Group class, capacity 10: 50 members book at once → exactly 10 bookings,
 *      remainingCapacity 0, 10 credits spent, nobody charged without a seat.
 *   B. One member double-taps: 10 simultaneous requests for the same session
 *      → exactly one booking, one credit.
 *   C. Wallet race: a member with 3 credits books 10 different sessions at once
 *      → at most 3 bookings, credits never below 0.
 *   D. Nutritionist (pooled expert, UnifiedBooking): 50 members ask for the same
 *      expert at the same time → exactly one booking for that expert/time.
 *   E. Sports scientist (ExpertAppointment): same race. Reported, not asserted;
 *      this path has no unique index (see FEATURE-016).
 *
 * Needs a local replica-set MongoDB (credit consumption runs in a transaction):
 *   TEST_MONGODB_URL="mongodb://127.0.0.1:27019/concurrency?replicaSet=rs0" \
 *     bun run test:concurrent-booking
 *
 * CONCURRENCY=50 by default. Soft checks (⚠️) don't fail the run unless
 * CONCURRENCY_STRICT=1.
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
process.env.JWT_SECRET ||= "concurrency-test-secret";
process.env.API_RATE_LIMIT_MAX ||= "100000";
process.env.BOOKING_RATE_LIMIT_MAX ||= "100000";

const N = Number(process.env.CONCURRENCY || 50);
const STRICT = process.env.CONCURRENCY_STRICT === "1";

const { default: app } = await import("../../src/app");
const { getJwtConfig, signAuthToken } = await import("../../src/utils/jwt");
const { default: UnifiedBooking } = await import("../../src/models/UnifiedBooking");
const { default: Bookings } = await import("../../src/models/Bookings");
const { default: ExpertAppointment } = await import("../../src/models/ExpertAppointment");
const { ExpertType, AppointmentMode } = await import("../../src/models/Enums");
const { getOrCreateExpertSchedule, updateExpertSchedule } = await import(
	"../../src/services/expert-schedule.service"
);

let passed = 0;
let failed = 0;
const findings: string[] = [];
const check = (cond: boolean, name: string) => {
	if (cond) passed++;
	else failed++;
	console.log(`  ${cond ? "✅" : "❌ FAILED:"} ${name}`);
};
const probe = (cond: boolean, name: string, finding: string) => {
	if (cond) {
		passed++;
		console.log(`  ✅ ${name}`);
	} else {
		findings.push(finding);
		console.log(`  ⚠️  FINDING: ${finding}`);
	}
};

const oid = () => new mongoose.Types.ObjectId();
const config = getJwtConfig();
if (!config) throw new Error("JWT not configured");
const tokenFor = (id: unknown) =>
	signAuthToken({ id: String(id), email: `m-${id}@conc.test`, role: "user" }, config);

let base = "";
async function post(path: string, token: string, body: unknown) {
	const t0 = performance.now();
	const res = await fetch(`${base}${path}`, {
		method: "POST",
		headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	const text = await res.text();
	return { status: res.status, ms: performance.now() - t0, body: text };
}
const tally = (statuses: number[]) =>
	Object.entries(
		statuses.reduce<Record<number, number>>((m, s) => ({ ...m, [s]: (m[s] ?? 0) + 1 }), {}),
	)
		.map(([s, c]) => `${c}×${s}`)
		.join(", ");
const p95 = (xs: number[]) => {
	const s = [...xs].sort((a, b) => a - b);
	return Math.round(s[Math.min(s.length - 1, Math.floor(s.length * 0.95))] ?? 0);
};

async function main() {
	await mongoose.connect(url);
	const db = mongoose.connection.db;
	if (!db) throw new Error("not connected");
	await db.dropDatabase();
	// Production builds indexes at startup (autoIndex); do the same before
	// racing, and report any index MongoDB refuses to build.
	for (const model of [UnifiedBooking, Bookings, ExpertAppointment] as mongoose.Model<any>[]) {
		try {
			await model.createIndexes();
		} catch (err) {
			const msg = String((err as Error).message).split("::").pop()?.trim() ?? String(err);
			findings.push(
				`${model.modelName}: an index declared in the schema can't be built on MongoDB ${(await db.admin().serverInfo()).version} (${msg.replace(/\s+/g, " ")})`,
			);
			console.log(`  ⚠️  FINDING: ${findings.at(-1)}`);
		}
	}
	const uniqueGuard = (await UnifiedBooking.collection.indexes()).some(
		(i) => i.unique && i.key?.expertId === 1 && i.key?.startTime === 1,
	);
	console.log(`  UnifiedBooking unique {expertId, bookingDate, startTime} index present: ${uniqueGuard}`);

	const yearAgo = new Date(Date.now() - 365 * 86400_000);
	const nextYear = new Date(Date.now() + 365 * 86400_000);
	const makeMembers = async (count: number, credits: number, tag: string) => {
		const ids = Array.from({ length: count }, () => oid());
		await db.collection("users").insertMany(
			ids.map((_id, i) => ({
				_id,
				username: `${tag}-${i}`,
				email: `${tag}-${i}@conc.test`,
				phone: `7${String(Date.now() + i).slice(-9)}`,
				age: 30,
				gender: "Other",
				status: "ACTIVE",
				isActive: true,
				membershipStatus: "ACTIVE",
				onboarded: true,
			})),
		);
		await db.collection("memberships").insertMany(
			ids.map((user) => ({
				user,
				planName: "Concurrency plan",
				creditsIncluded: credits,
				creditsRemaining: credits,
				price: 0,
				status: "Active",
				startDate: yearAgo,
				endDate: nextYear,
				createdAt: new Date(),
			})),
		);
		return ids;
	};
	const creditsLeft = async (user: mongoose.Types.ObjectId) =>
		(await db.collection("memberships").findOne({ user }))?.creditsRemaining as number;

	const classId = randomUUID(); // Class._id is a UUID string
	// Class._id is a UUID string, so type the raw collection accordingly.
	await db.collection<{ _id: string } & Record<string, unknown>>("classes").insertOne({
		_id: classId,
		name: "Concurrency class",
		status: "ACTIVE",
		isPublished: true,
		mode: "offline",
		sessionType: "group_class",
		creditCost: 1,
		bookingWindowValue: 72,
		bookingWindowUnit: "hours",
		createdAt: new Date(),
	});
	const makeSession = async (capacity: number, hour: number) => {
		const _id = oid();
		await db.collection("scheduledsessions").insertOne({
			_id,
			classId: String(classId),
			sessionDate: new Date(Date.now() + 86400_000),
			startTime: `${String(hour).padStart(2, "0")}:00`,
			endTime: `${String(hour + 1).padStart(2, "0")}:00`,
			deliveryType: "OFFLINE",
			capacity,
			currentBookings: 0,
			remainingCapacity: capacity,
			status: "SCHEDULED",
			isPublished: true,
		});
		return _id;
	};

	const server = http.createServer(app);
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

	const timings: Record<string, number[]> = {};
	try {
		// ── A ───────────────────────────────────────────────────────────────
		console.log(`\nA. ${N} members book one group class with 10 seats, all at once`);
		const membersA = await makeMembers(N, 5, "a");
		const sessionA = await makeSession(10, 6);
		const resA = await Promise.all(
			membersA.map((m) => post("/bookings", tokenFor(m), { sessionId: String(sessionA) })),
		);
		timings.A = resA.map((r) => r.ms);
		console.log(`  responses: ${tally(resA.map((r) => r.status))}`);
		if (resA.every((r) => r.status >= 400)) console.log(`  (sample refusal: ${resA[0]?.body.slice(0, 300)})`);
		const okA = resA.filter((r) => r.status === 200 || r.status === 201).length;
		const rowsA = await db.collection("bookings").countDocuments({ sessionId: String(sessionA), status: { $ne: "Cancelled" } });
		const rowsA2 = rowsA || (await db.collection("bookings").countDocuments({ sessionId: sessionA, status: { $ne: "Cancelled" } }));
		const sessA = await db.collection("scheduledsessions").findOne({ _id: sessionA });
		let spentA = 0;
		for (const m of membersA) spentA += 5 - (await creditsLeft(m));
		check(okA === 10, `exactly 10 requests succeed (got ${okA})`);
		check(rowsA2 === 10, `exactly 10 booking rows (got ${rowsA2})`);
		check(sessA?.remainingCapacity === 0 && sessA?.currentBookings === 10, `session shows 10 booked, 0 left (got ${sessA?.currentBookings}/${sessA?.remainingCapacity})`);
		check(spentA === 10, `exactly 10 credits spent across all members (got ${spentA})`);

		// ── B ───────────────────────────────────────────────────────────────
		console.log("\nB. One member taps Book 10 times at once");
		const [memberB] = await makeMembers(1, 5, "b");
		const sessionB = await makeSession(20, 8);
		const tokB = tokenFor(memberB);
		const resB = await Promise.all(Array.from({ length: 10 }, () => post("/bookings", tokB, { sessionId: String(sessionB) })));
		console.log(`  responses: ${tally(resB.map((r) => r.status))}`);
		const rowsB = await db.collection("bookings").countDocuments({ user: memberB, status: { $ne: "Cancelled" } });
		const leftB = await creditsLeft(memberB!);
		const sessB = await db.collection("scheduledsessions").findOne({ _id: sessionB });
		probe(rowsB === 1, "exactly one booking for the member", `double-tap race: ${rowsB} bookings for one member in one session (duplicate check is find-then-create; index {user, sessionId} is not unique)`);
		probe(leftB === 4, "exactly one credit spent", `double-tap race: ${5 - leftB} credits charged for one session`);
		check(sessB?.currentBookings === rowsB, `seats taken match booking rows (${sessB?.currentBookings} vs ${rowsB})`);

		// ── C ───────────────────────────────────────────────────────────────
		console.log("\nC. Member with 3 credits books 10 different sessions at once");
		const [memberC] = await makeMembers(1, 3, "c");
		const sessionsC = await Promise.all(Array.from({ length: 10 }, (_, i) => makeSession(5, 6 + i)));
		const tokC = tokenFor(memberC);
		const resC = await Promise.all(sessionsC.map((s) => post("/bookings", tokC, { sessionId: String(s) })));
		console.log(`  responses: ${tally(resC.map((r) => r.status))}`);
		const rowsC = await db.collection("bookings").countDocuments({ user: memberC, status: { $ne: "Cancelled" } });
		const leftC = await creditsLeft(memberC!);
		const seatsC = (await db.collection("scheduledsessions").find({ _id: { $in: sessionsC } }).toArray()).reduce((s, x) => s + (x.currentBookings ?? 0), 0);
		check(rowsC <= 3, `no more than 3 bookings (got ${rowsC})`);
		check(leftC >= 0, `credits never negative (left ${leftC})`);
		check(rowsC + leftC === 3, `bookings + credits left = 3 (no lost or free credits)`);
		check(seatsC === rowsC, `refused bookings released their seats (${seatsC} seats held for ${rowsC} bookings)`);

		// ── D ───────────────────────────────────────────────────────────────
		const seedExpert = async (type: (typeof ExpertType)[keyof typeof ExpertType], email: string) => {
			const _id = oid();
			await db.collection("users").insertOne({
				_id,
				username: `Expert ${type}`,
				email,
				phone: `6${String(Date.now()).slice(-9)}`,
				staffRole: type,
				isActive: true,
			});
			await getOrCreateExpertSchedule(String(_id), type);
			await updateExpertSchedule(
				String(_id),
				{
					weeklySlots: [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({ dayOfWeek, isAvailable: true, startTime: "00:00", endTime: "23:00" })),
					slotDurationMinutes: 45,
					bufferMinutes: 15,
					supportedModes: [AppointmentMode.IN_PERSON, AppointmentMode.ONLINE],
					maxAdvanceBookingDays: 60,
					isActive: true,
				},
				type,
			);
			return _id;
		};
		const target = new Date(Date.now() + 3 * 86400_000);
		const dateIso = target.toISOString().slice(0, 10);

		console.log(`\nD. ${N} members book the only nutritionist at the same time`);
		const nutri = await seedExpert(ExpertType.Nutritionist, "conc-nutri@conc.test");
		const membersD = await makeMembers(N, 5, "d");
		const resD = await Promise.all(
			membersD.map((m) => post("/nutritionist/book", tokenFor(m), { date: dateIso, startTime: "11:00", endTime: "11:45", appointmentMode: "IN_PERSON" })),
		);
		timings.D = resD.map((r) => r.ms);
		console.log(`  responses: ${tally(resD.map((r) => r.status))}`);
		const okD = resD.filter((r) => r.status === 201 || r.status === 200).length;
		const rowsD = await UnifiedBooking.collection.countDocuments({ expertId: nutri, startTime: "11:00", status: { $in: ["PENDING", "CONFIRMED"] } });
		probe(
			rowsD <= 1,
			"at most one active booking for that nutritionist at 11:00",
			`nutritionist race: ${rowsD} active bookings for one nutritionist at the same time (unique index present: ${uniqueGuard})`,
		);
		check(okD === rowsD, `successful responses match rows (${okD} vs ${rowsD})`);
		if (okD === 0) console.log(`  (sample refusal: ${resD[0]?.body.slice(0, 160)})`);
		// Control: one at a time, is the second booking for that time refused?
		const [seqD1, seqD2] = await makeMembers(2, 5, "dseq");
		const seqBody = { date: dateIso, startTime: "15:00", endTime: "15:45", appointmentMode: "IN_PERSON" };
		const first = await post("/nutritionist/book", tokenFor(seqD1), seqBody);
		const second = await post("/nutritionist/book", tokenFor(seqD2), seqBody);
		// One at a time the second request is accepted but left unassigned
		// (expertId null, PENDING) for the desk to place, so it never shares
		// the expert's time. Only the race assigns everyone to the same expert.
		const seqAssigned = await UnifiedBooking.collection.countDocuments({ expertId: nutri, startTime: "15:00", status: { $in: ["PENDING", "CONFIRMED"] } });
		check(first.status === 201 && second.status === 201 && seqAssigned === 1, `sequential control: second request queued unassigned, expert holds 1 booking at 15:00 (got ${seqAssigned})`);

		// ── E ───────────────────────────────────────────────────────────────
		console.log(`\nE. ${N} members book the only sports scientist at the same time`);
		const ss = await seedExpert(ExpertType.SportsScientist, "conc-ss@conc.test");
		const membersE = await makeMembers(N, 5, "e");
		const resE = await Promise.all(
			membersE.map((m) => post("/onboarding/sports-scientist", tokenFor(m), { appointmentDate: target.toISOString(), startTime: "14:00", endTime: "14:45", appointmentMode: "IN_PERSON" })),
		);
		console.log(`  responses: ${tally(resE.map((r) => r.status))}`);
		const rowsE = await ExpertAppointment.countDocuments({ assignedExpertId: ss, startTime: "14:00" });
		const rowsEAny = await ExpertAppointment.countDocuments({ startTime: "14:00" });
		probe(rowsE <= 1, "at most one appointment for that sports scientist at 14:00", `sports-scientist race: ${rowsE} appointments for one expert at one time (${rowsEAny} rows at 14:00 in total) — ExpertAppointment has no unique index`);
		if (resE.every((r) => r.status >= 400)) console.log(`  (sample refusal: ${resE[0]?.body.slice(0, 160)})`);
		const [seqE1, seqE2] = await makeMembers(2, 5, "eseq");
		const seqEBody = { appointmentDate: target.toISOString(), startTime: "16:00", endTime: "16:45", appointmentMode: "IN_PERSON" };
		const e1 = await post("/onboarding/sports-scientist", tokenFor(seqE1), seqEBody);
		const e2 = await post("/onboarding/sports-scientist", tokenFor(seqE2), seqEBody);
		const seqRowsE = await ExpertAppointment.countDocuments({ assignedExpertId: ss, startTime: "16:00" });
		probe(seqRowsE <= 1, "sports scientist, one at a time: never two appointments assigned to one expert at 16:00 (requests queue unassigned until accepted)", `sports scientist: even one at a time, two members get the same expert at 16:00 (${e1.status}, ${e2.status}; ${seqRowsE} rows)`);
	} finally {
		await new Promise<void>((r) => server.close(() => r()));
		await db.dropDatabase();
		await mongoose.disconnect();
	}

	console.log(`\nLatency under the burst: A p95 ${p95(timings.A ?? [])} ms, D p95 ${p95(timings.D ?? [])} ms (${N} simultaneous requests each).`);
	console.log(`${passed} checks passed, ${failed} failed, ${findings.length} findings.`);
	for (const f of findings) console.log(`  ⚠️  ${f}`);
	if (failed > 0 || (STRICT && findings.length > 0)) process.exit(1);
	console.log(
		findings.length
			? "\nHard checks passed; the ⚠️ findings above are double-booking paths still open on main."
			: "\n🎉 No double-booking under concurrent load.",
	);
	process.exit(0);
}

main().catch(async (err) => {
	console.error(err);
	await mongoose.disconnect().catch(() => undefined);
	process.exit(1);
});
