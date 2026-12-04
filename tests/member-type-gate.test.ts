/**
 * Online vs in-gym members (Phase 2 US-MB-10).
 *
 * - User.memberType defaults to "offline"; only an admin can change it.
 * - Login tokens carry it in `mt` (a hint for the app).
 * - Online members get 403 "This feature is available for In-Gym Members only."
 *   on in-gym bookings: slot + service bookings, in-person classes (and their
 *   waitlist), in-person PT. Online classes and online PT stay open.
 *
 *   JWT_SECRET=local-test-secret-not-prod MONGODB_URL=mongodb://127.0.0.1:27018/membertype \
 *     bun run test:member-type
 */
import { randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import User from "../src/models/User";
import { getJwtConfig, signAdminToken, signAuthToken, verifyAuthToken } from "../src/utils/jwt";
import { IN_GYM_ONLY_CODE, IN_GYM_ONLY_MESSAGE } from "../src/utils/member-type";
import { resolveTokenMemberType } from "../src/utils/token-branches";
import { assert, fetchJson, startTestServer } from "./test-helpers";

const mongoUri = process.env.MONGODB_URL || process.env.MONGODB_URI || "";
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(mongoUri)) {
	console.error("MONGODB_URL must point at a local throwaway MongoDB. Refusing.");
	process.exit(1);
}

async function run() {
	console.log("\n🧪 Online / in-gym member type (US-MB-10)");
	const config = getJwtConfig();
	if (!config) throw new Error("Set JWT_SECRET to run this test");
	const { baseUrl, close } = await startTestServer();
	const db = mongoose.connection.db;
	if (!db) throw new Error("not connected");

	const tag = `MT_${Date.now()}`;
	const created: mongoose.Types.ObjectId[] = [];
	const classIds: string[] = [];
	try {
		const online = await User.create({ username: `${tag} online`, phone: "9811100001", memberType: "online" });
		const offline = await User.create({ username: `${tag} offline`, phone: "9811100002" });
		created.push(online._id, offline._id);

		console.log("\n🔎 Model and token");
		assert(offline.memberType === "offline", "memberType defaults to offline");
		assert((await resolveTokenMemberType({ id: String(online._id), role: "user" })) === "online", "login resolves an online member");
		assert((await resolveTokenMemberType({ id: String(offline._id), role: "user" })) === "offline", "login resolves an in-gym member");
		assert((await resolveTokenMemberType({ id: String(online._id), role: "trainer" })) === undefined, "staff tokens carry no member type");

		const onlineTok = signAuthToken({ id: String(online._id), email: "", role: "user", memberType: "online" }, config);
		const offlineTok = signAuthToken({ id: String(offline._id), email: "", role: "user", memberType: "offline" }, config);
		assert((jwt.decode(onlineTok) as Record<string, unknown>).mt === "online", "the token carries `mt`");
		assert(verifyAuthToken(onlineTok, config)?.memberType === "online", "verifying gives the member type back");
		const adminTok = signAdminToken({ id: String(new mongoose.Types.ObjectId()), email: "admin@fitflix.test", role: "admin" }, config);

		// Classes: one in person, one online. Raw inserts: only mode matters here.
		const inPerson = randomUUID();
		const onlineClass = randomUUID();
		classIds.push(inPerson, onlineClass);
		await db.collection("classes").insertMany([
			{ _id: inPerson as never, name: `${tag} in person`, mode: "offline", status: "ACTIVE" },
			{ _id: onlineClass as never, name: `${tag} online`, mode: "online", status: "ACTIVE" },
		]);

		const isGate = (r: { status: number; data: any }) =>
			r.status === 403 && r.data?.code === IN_GYM_ONLY_CODE && r.data?.message === IN_GYM_ONLY_MESSAGE;
		const slotBody = {
			slotId: String(new mongoose.Types.ObjectId()),
			serviceId: String(new mongoose.Types.ObjectId()),
			bookingDate: new Date().toISOString(),
		};

		console.log("\n🔎 The gate");
		let r = await fetchJson(baseUrl, "/bookings", { method: "POST", token: onlineTok, body: slotBody });
		assert(isGate(r), `online member: gym slot / service booking → 403 "${IN_GYM_ONLY_MESSAGE}"`);
		r = await fetchJson(baseUrl, "/bookings", { method: "POST", token: offlineTok, body: slotBody });
		assert(!isGate(r), `in-gym member: same booking isn't gated (${r.status} ${r.data?.code ?? ""})`);
		r = await fetchJson(baseUrl, "/bookings", { method: "POST", token: onlineTok, body: { classId: inPerson } });
		assert(isGate(r), "online member: in-person class → 403");
		r = await fetchJson(baseUrl, "/bookings", { method: "POST", token: onlineTok, body: { classId: onlineClass } });
		assert(!isGate(r), `online member: online class isn't gated (${r.status})`);
		r = await fetchJson(baseUrl, "/bookings/waitlist/join", { method: "POST", token: onlineTok, body: { classId: inPerson } });
		assert(isGate(r), "online member: in-person class waitlist → 403");
		r = await fetchJson(baseUrl, "/pt/bookings", {
			method: "POST",
			token: onlineTok,
			body: { trainerId: String(new mongoose.Types.ObjectId()), bookingDate: "2030-01-01", startTime: "07:00", endTime: "08:00", appointmentMode: "IN_PERSON" },
		});
		assert(isGate(r), "online member: in-person PT → 403");
		r = await fetchJson(baseUrl, "/pt/bookings", {
			method: "POST",
			token: onlineTok,
			body: { trainerId: String(new mongoose.Types.ObjectId()), bookingDate: "2030-01-01", startTime: "07:00", endTime: "08:00", appointmentMode: "ONLINE" },
		});
		assert(!isGate(r), `online member: online PT isn't gated (${r.status})`);
		r = await fetchJson(baseUrl, "/bookings", { method: "POST", token: adminTok, body: { ...slotBody, userId: String(online._id) } });
		assert(isGate(r), "desk booking a gym slot for an online member → 403");

		console.log("\n🔎 Who can change it");
		r = await fetchJson(baseUrl, `/users/${online._id}`, { method: "PATCH", token: onlineTok, body: { memberType: "offline" } });
		assert((await User.findById(online._id).lean())?.memberType === "online", `a member can't switch themselves (${r.status})`);
		r = await fetchJson(baseUrl, `/users/${offline._id}`, { method: "PATCH", token: adminTok, body: { memberType: "online" } });
		assert(r.status === 200 && (await User.findById(offline._id).lean())?.memberType === "online", "an admin can switch a member to online");
		r = await fetchJson(baseUrl, "/bookings", { method: "POST", token: offlineTok, body: slotBody });
		assert(isGate(r), "the gate reads the database: a stale 'offline' token is still gated after the switch");
		r = await fetchJson(baseUrl, `/users/${offline._id}`, { method: "PATCH", token: adminTok, body: { memberType: "hybrid" } });
		assert(r.status === 400, "an unknown member type is a 400");
		r = await fetchJson(baseUrl, `/users?search=${encodeURIComponent(tag)}`, { token: adminTok });
		const listed = (r.data?.users ?? r.data?.items ?? []) as Array<{ username: string; memberType?: string }>;
		assert(listed.some((u) => u.memberType === "online"), "GET /users lists memberType");

		console.log("\n🎉 Member type gate: all checks passed");
	} finally {
		await User.collection.deleteMany({ _id: { $in: created } });
		await db.collection("classes").deleteMany({ _id: { $in: classIds as never[] } });
		await close();
		await mongoose.disconnect();
	}
}

run()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error(err);
		process.exit(1);
	});
