/**
 * Two production bugs from November 2026:
 *
 * 1. Once a second branch went live, the trainer no-show check threw
 *    LOCATION_REQUIRED for every class with no branch set (5,035 times), so
 *    those classes never raised a "trainer missing" alert. Alerts now fall back
 *    to the oldest active branch instead of throwing.
 * 2. Exercise search passed the typed text straight into $regex, so a stray
 *    backslash returned a 500. Member search had the same problem.
 *
 * Connects to MONGODB_URL (default mongodb://127.0.0.1:27017/hybridhuman) and
 * removes everything it creates.
 */
import mongoose from "mongoose";
import ClassModel from "../src/models/Class";
import Exercise from "../src/models/Exercise";
import Location from "../src/models/Location";
import OperationalAlert from "../src/models/OperationalAlert";
import ScheduledSession from "../src/models/ScheduledSession";
import User from "../src/models/User";
import { AlertType } from "../src/models/Enums";
import { listExercises } from "../src/controllers/exercise.controller";
import { getAllUsers } from "../src/controllers/user.controller";
import { checkTrainerNoShowSessions } from "../src/services/session-room-lifecycle.service";
import { resolveAlertBranchId } from "../src/utils/location.resolver";
import { escapeRegex } from "../src/utils/regex";
import { assert } from "./test-helpers";

const BUSINESS_TIMEZONE = process.env.BUSINESS_TIMEZONE || "Asia/Kolkata";

function toBusinessWallClock(instant: Date): { sessionDate: Date; time: string } {
	const parts = Object.fromEntries(
		new Intl.DateTimeFormat("en-US", {
			timeZone: BUSINESS_TIMEZONE,
			hour12: false,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
		})
			.formatToParts(instant)
			.map((p) => [p.type, p.value]),
	);
	const sessionDate = new Date(
		Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day)),
	);
	return { sessionDate, time: `${parts.hour === "24" ? "00" : parts.hour}:${parts.minute}` };
}

/** Runs an express handler against a fake request and returns status + body. */
async function callHandler(
	handler: (req: any, res: any, next: any) => unknown,
	req: Record<string, unknown>,
): Promise<{ status: number; body: any; error?: unknown }> {
	let status = 200;
	let body: any;
	let error: unknown;
	const res = {
		status(code: number) {
			status = code;
			return res;
		},
		json(payload: unknown) {
			body = payload;
			return res;
		},
	};
	const fullReq = { query: {}, params: {}, headers: {}, get: () => undefined, ...req };
	await handler(fullReq, res, (err: unknown) => {
		error = err;
		status = 500;
	});
	return { status, body, error };
}

async function run() {
	console.log("\n🧪 Alert branch fallback and search escaping");

	const mongoUri =
		process.env.MONGODB_URL ||
		process.env.MONGODB_URI ||
		"mongodb://127.0.0.1:27017/hybridhuman";
	if (mongoose.connection.readyState === 0) await mongoose.connect(mongoUri);

	const tag = `ABSE_${Date.now()}`;
	const created = { locations: [] as unknown[], classes: [] as unknown[], sessions: [] as unknown[], exercises: [] as unknown[], users: [] as unknown[] };

	// Other tests may leave branches behind; deactivate them for this run and
	// restore afterwards so "oldest active branch" is deterministic.
	const previouslyActive = await Location.find({ isActive: true }).select("_id").lean();
	await Location.updateMany({ _id: { $in: previouslyActive.map((l) => l._id) } }, { isActive: false });

	try {
		// ── resolveAlertBranchId ─────────────────────────────────────────
		console.log("\n🔎 resolveAlertBranchId");
		const original = await Location.create({ name: `${tag} Original`, code: `${tag}_A`, timezone: "Asia/Kolkata", isActive: true });
		created.locations.push(original._id);

		assert(
			String(await resolveAlertBranchId(null)) === String(original._id),
			"one active branch: falls back to it",
		);

		await new Promise((r) => setTimeout(r, 20)); // distinct createdAt
		const second = await Location.create({ name: `${tag} Second`, code: `${tag}_B`, timezone: "Asia/Kolkata", isActive: true });
		created.locations.push(second._id);

		assert(
			String(await resolveAlertBranchId(second._id)) === String(second._id),
			"the record's own branch wins",
		);
		assert(
			String(await resolveAlertBranchId(undefined, "not-an-id", null)) === String(original._id),
			"two active branches, no candidate: oldest active branch, no throw",
		);
		assert(
			String(await resolveAlertBranchId(null, second._id)) === String(second._id),
			"first valid candidate is used",
		);

		await Location.updateOne({ _id: original._id }, { isActive: false });
		assert(
			String(await resolveAlertBranchId(null)) === String(second._id),
			"an inactive branch is never chosen",
		);
		await Location.updateOne({ _id: original._id }, { isActive: true });

		// ── checkTrainerNoShowSessions with a class that has no branch ───
		console.log("\n🔎 No-show check with two active branches and a branchless class");
		const start = new Date(Date.now() - 10 * 60_000); // started 10 min ago
		const end = new Date(Date.now() + 50 * 60_000);
		const startWall = toBusinessWallClock(start);
		const endWall = toBusinessWallClock(end);

		const klass = await ClassModel.create({
			name: `${tag} Branchless Class`,
			description: "fixture",
			status: "ACTIVE",
			creditCost: 1,
			mode: "online",
			sessionType: "group_class",
			instructor: "Test Host",
			maxParticipants: 10,
			access: "members_only",
			isPublished: true,
			locationId: null,
		});
		created.classes.push(klass._id);

		const session = await ScheduledSession.create({
			classId: klass._id,
			sessionDate: startWall.sessionDate,
			startTime: startWall.time,
			endTime: endWall.time,
			deliveryType: "ONLINE",
			capacity: 10,
			currentBookings: 1,
			remainingCapacity: 9,
			status: "SCHEDULED",
		});
		created.sessions.push(session._id);

		const errors: unknown[] = [];
		const originalError = console.error;
		console.error = (...args: unknown[]) => {
			errors.push(args);
			originalError(...args);
		};
		try {
			await checkTrainerNoShowSessions();
		} finally {
			console.error = originalError;
		}

		const alert = await OperationalAlert.findOne({
			type: AlertType.SessionStartingNoHost,
			"relatedEntity.entityId": String(session._id),
		}).lean();
		assert(Boolean(alert), "a trainer-missing alert is raised for the branchless class");
		assert(String(alert?.branchId) === String(original._id), "the alert is filed under the oldest active branch");
		assert(
			!errors.some((e) => String((e as unknown[])[1] ?? "").includes("Multiple active locations")),
			"no LOCATION_REQUIRED error is logged",
		);

		// ── Exercise search with regex characters ────────────────────────
		console.log("\n🔎 Exercise search with characters that are special in a regex");
		const exercise = await Exercise.create({ name: `${tag} Curl (EZ) [bar] \\ test`, isSystem: true, muscleGroups: ["Arms"], difficulty: "Beginner", equipment: "EZ bar (curl)" });
		created.exercises.push(exercise._id);
		const admin = { id: new mongoose.Types.ObjectId().toHexString(), role: "admin", email: "a@fitflix.test" };

		for (const search of ["cur\\", "cur\\\\", "[bar", "(EZ", "*", "+"]) {
			const r = await callHandler(listExercises, { user: admin, query: { search, page: "1", limit: "100" } });
			assert(r.status === 200, `GET /exercises?search=${search} returns 200 (got ${r.status})`);
		}
		const literal = await callHandler(listExercises, { user: admin, query: { search: "(EZ) [bar] \\", page: "1", limit: "100" } });
		assert(
			literal.body?.exercises?.some((e: any) => String(e._id) === String(exercise._id)),
			"the search text is matched literally",
		);
		const equip = await callHandler(listExercises, { user: admin, query: { equipment: "bar (curl", page: "1", limit: "100" } });
		assert(equip.status === 200, "equipment filter with a stray bracket returns 200");

		// ── Member search ────────────────────────────────────────────────
		console.log("\n🔎 Member search with characters that are special in a regex");
		const member = await User.create({ username: `${tag} R[aj] (test)`, email: `${tag.toLowerCase()}@example.com`, phone: `+9190000${String(Date.now()).slice(-5)}`, age: 30, gender: "Male" });
		created.users.push(member._id);
		for (const search of ["R[aj", "(test", "\\"]) {
			const r = await callHandler(getAllUsers, { user: admin, query: { search } });
			assert(r.status === 200, `GET /users?search=${search} returns 200 (got ${r.status})`);
		}
		const memberHit = await callHandler(getAllUsers, { user: admin, query: { search: "R[aj] (test)" } });
		assert(
			JSON.stringify(memberHit.body ?? {}).includes(String(member._id)),
			"member search matches the text literally",
		);

		assert(escapeRegex("a.b*c") === "a\\.b\\*c", "escapeRegex escapes metacharacters");

		console.log("\n✅ All alert-branch and search-escape tests passed");
	} finally {
		await OperationalAlert.deleteMany({ "relatedEntity.entityId": { $in: created.sessions.map(String) } });
		await ScheduledSession.deleteMany({ _id: { $in: created.sessions } });
		await ClassModel.deleteMany({ _id: { $in: created.classes } });
		await Exercise.deleteMany({ _id: { $in: created.exercises } });
		await User.deleteMany({ _id: { $in: created.users } });
		await Location.deleteMany({ _id: { $in: created.locations } });
		await Location.updateMany({ _id: { $in: previouslyActive.map((l) => l._id) } }, { isActive: true });
		await mongoose.disconnect();
	}
}

run().catch((err) => {
	console.error("❌ Test failed:", err);
	process.exit(1);
});
