/**
 * FX-21 / US-QA-01 / MB-05 building blocks:
 *  - canAccessBranchRecord / assertWritableBranch (detail reads and writes)
 *  - allowedBranchRoom (which `branch:<id>` socket room a staff socket may join)
 *  - branchGuard middleware (404 on another branch's record, pass-through otherwise)
 *
 * The end-to-end proof through the real routers is tests/cross-branch-isolation.test.ts.
 *
 *   TEST_MONGODB_URL=mongodb://127.0.0.1:27018/branchguard bun run test:branch-guard
 */
import type { Request, Response } from "express";
import mongoose from "mongoose";
import { branchGuard } from "../src/middleware/branch-guard.middleware";
import Lead from "../src/models/Lead";
import {
	allowedBranchRoom,
	assertWritableBranch,
	canAccessBranchRecord,
} from "../src/utils/branch-scope";

const url = process.env.TEST_MONGODB_URL ?? "";
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url)) {
	console.error("TEST_MONGODB_URL must point at a local throwaway MongoDB. Refusing.");
	process.exit(1);
}

let passed = 0;
function assert(condition: boolean, message: string) {
	if (!condition) {
		console.error(`  ❌ FAILED: ${message}`);
		throw new Error(message);
	}
	passed++;
	console.log(`  ✅ ${message}`);
}

const oid = () => new mongoose.Types.ObjectId();
const A = oid();
const B = oid();

const fakeReq = (
	user: { id: string; role: string } | undefined,
	params: Record<string, string> = {},
) =>
	({
		user: user ? { ...user, email: "x@test" } : undefined,
		query: {},
		params,
		get: () => undefined,
	}) as unknown as Request;

/** Runs a middleware and reports whether it called next() or answered. */
const run = async (mw: ReturnType<typeof branchGuard>, req: Request) => {
	let status: number | null = null;
	let nexted = false;
	const res = {
		status(code: number) {
			status = code;
			return this;
		},
		json() {
			return this;
		},
	} as unknown as Response;
	await mw(req, res, (err?: unknown) => {
		if (err) throw err;
		nexted = true;
	});
	return { status, nexted };
};

async function main() {
	await mongoose.connect(url);
	const db = mongoose.connection.db;
	if (!db) throw new Error("not connected");
	await db.dropDatabase();

	const trainerAtA = oid();
	const trainerNoBranch = oid();
	const nutritionistAtB = oid();
	await db.collection("trainers").insertMany([
		{ _id: trainerAtA, trainerName: "T-A", locationId: A },
		{ _id: trainerNoBranch, trainerName: "T-none" },
	]);
	await db.collection("users").insertMany([
		{ _id: nutritionistAtB, username: "N-B", phone: "1", staffRole: "nutritionist", homeLocationId: B },
	]);
	const leadA = oid();
	const leadB = oid();
	const leadNone = oid();
	await db.collection("leads").insertMany([
		{ _id: leadA, leadName: "LA", phone: "11", locationId: A },
		{ _id: leadB, leadName: "LB", phone: "12", locationId: B },
		{ _id: leadNone, leadName: "LN", phone: "13" },
	]);

	const trainer = { id: String(trainerAtA), role: "trainer" };
	const nutritionist = { id: String(nutritionistAtB), role: "nutritionist" };
	const admin = { id: String(oid()), role: "admin" };
	const member = { id: String(oid()), role: "user" };

	console.log("\ncanAccessBranchRecord");
	assert(await canAccessBranchRecord(fakeReq(trainer), A), "trainer at A opens an A record");
	assert(!(await canAccessBranchRecord(fakeReq(trainer), B)), "trainer at A can't open a B record");
	assert(await canAccessBranchRecord(fakeReq(trainer), null), "a record with no branch stays reachable");
	assert(await canAccessBranchRecord(fakeReq(admin), B), "admin opens any branch");
	assert(await canAccessBranchRecord(fakeReq(member), B), "members pass (handlers check ownership)");
	assert(
		await canAccessBranchRecord(fakeReq({ id: String(trainerNoBranch), role: "trainer" }), B),
		"staff with no branch on file stay unscoped",
	);
	assert(!(await canAccessBranchRecord(fakeReq(nutritionist), A)), "nutritionist at B can't open an A record");

	console.log("\nassertWritableBranch");
	assert((await assertWritableBranch(fakeReq(trainer), String(A))).ok, "trainer writes into own branch");
	const refused = await assertWritableBranch(fakeReq(trainer), String(B));
	assert(!refused.ok && refused.status === 403, "trainer can't write into another branch (403)");
	assert((await assertWritableBranch(fakeReq(trainer), undefined)).ok, "no branch named is allowed");
	assert((await assertWritableBranch(fakeReq(admin), String(B))).ok, "admin writes anywhere");

	console.log("\nallowedBranchRoom (realtime)");
	assert((await allowedBranchRoom(trainer, String(A))) === String(A), "trainer joins own branch room");
	assert((await allowedBranchRoom(trainer, String(B))) === null, "trainer can't join another branch room");
	assert((await allowedBranchRoom(nutritionist, String(A))) === null, "nutritionist can't join another branch room");
	assert((await allowedBranchRoom(nutritionist, ` ${B} `)) === String(B), "nutritionist joins own room (trimmed)");
	assert((await allowedBranchRoom(admin, String(B))) === String(B), "admin joins any branch room");
	assert((await allowedBranchRoom(trainer, "")) === null, "empty branch id joins nothing");

	console.log("\nbranchGuard middleware");
	const guard = branchGuard(Lead, "locationId");
	let r = await run(guard, fakeReq(trainer, { id: String(leadA) }));
	assert(r.nexted && r.status === null, "own-branch lead passes through");
	r = await run(guard, fakeReq(trainer, { id: String(leadB) }));
	assert(!r.nexted && r.status === 404, "other-branch lead answers 404");
	r = await run(guard, fakeReq(trainer, { id: String(leadNone) }));
	assert(r.nexted, "a lead with no branch passes through");
	r = await run(guard, fakeReq(trainer, { id: String(oid()) }));
	assert(r.nexted, "a missing lead passes through (handler answers 404)");
	r = await run(guard, fakeReq(trainer, { id: "not-an-id" }));
	assert(r.nexted, "a malformed id passes through (handler answers 400)");
	r = await run(guard, fakeReq(admin, { id: String(leadB) }));
	assert(r.nexted, "admin passes");

	await db.dropDatabase();
	await mongoose.disconnect();
	console.log(`\n🎉 Branch guard: ${passed} checks passed`);
	process.exit(0);
}

main().catch(async (err) => {
	console.error(err);
	await mongoose.disconnect().catch(() => undefined);
	process.exit(1);
});
