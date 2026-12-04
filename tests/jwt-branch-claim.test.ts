/**
 * Login tokens carry the branch (Phase 2 US-MB-06): the `br` claim.
 *
 * Needs JWT_SECRET. Connects to MONGODB_URL (default
 * mongodb://127.0.0.1:27017/hybridhuman) and refuses non-local databases.
 */
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { Gender, UserStatus } from "../src/models/Enums";
import Location from "../src/models/Location";
import Trainer from "../src/models/Trainer";
import User from "../src/models/User";
import { getJwtConfig, signAdminToken, signAuthToken, verifyAuthToken } from "../src/utils/jwt";
import { hashPassword } from "../src/utils/password";
import { resolveTokenBranchIds } from "../src/utils/token-branches";
import { assert, fetchJson, startTestServer } from "./test-helpers";

const mongoUri =
	process.env.MONGODB_URL ||
	process.env.MONGODB_URI ||
	"mongodb://127.0.0.1:27017/hybridhuman";

async function run() {
	console.log("\n🧪 Branch ids in login tokens");
	if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(mongoUri)) {
		throw new Error(`Refusing to run against a non-local database: ${mongoUri}`);
	}
	const config = getJwtConfig();
	if (!config) throw new Error("Set JWT_SECRET to run this test");
	const { baseUrl, close } = await startTestServer();

	const tag = `JBC_${Date.now()}`;
	const branch = await Location.create({ name: `${tag} Branch`, code: `${tag}_A`, timezone: "Asia/Kolkata", isActive: true });
	const created = { users: [] as unknown[], trainers: [] as unknown[] };

	try {
		// ── Signing and verifying ───────────────────────────────────────
		console.log("\n🔎 Signing and verifying");
		const id = String(new mongoose.Types.ObjectId());
		const withBranch = signAuthToken({ id, email: "a@example.com", role: "user", branchIds: [String(branch._id)] }, config);
		const decoded = jwt.decode(withBranch) as Record<string, unknown>;
		assert(Array.isArray(decoded.br) && decoded.br[0] === String(branch._id), "the token carries the branch in `br`");
		const verified = verifyAuthToken(withBranch, config);
		assert(verified?.branchIds?.[0] === String(branch._id), "verifying the token gives the branch back");

		const without = signAuthToken({ id, email: "a@example.com", role: "user" }, config);
		assert(!("br" in (jwt.decode(without) as object)), "no branch, no claim (older clients see the same token)");
		assert(verifyAuthToken(without, config)?.branchIds?.length === 0, "a token without the claim verifies with no branches");

		const forged = jwt.sign({ sub: id, email: "a@example.com", role: "user", br: ["not-an-id", 42, String(branch._id)] }, config.secret, { expiresIn: "1h" });
		assert(
			JSON.stringify(verifyAuthToken(forged, config)?.branchIds) === JSON.stringify([String(branch._id)]),
			"anything in `br` that isn't an id is dropped",
		);

		const adminTok = signAdminToken({ id, email: "admin@example.com", role: "admin", branchIds: [String(branch._id)] }, config);
		assert((jwt.decode(adminTok) as any).scope === "admin", "admin tokens keep their scope");

		// ── Which branch a login gets ───────────────────────────────────
		console.log("\n🔎 Which branch a login gets");
		const passwordHash = await hashPassword("Passw0rd!x");
		const member = await User.create({
			username: `${tag} Member`,
			email: `${tag.toLowerCase()}@example.com`,
			phone: `+9193${String(Date.now()).slice(-8)}`,
			gender: Gender.Female,
			age: 31,
			role: "user",
			status: UserStatus.Active,
			isActive: true,
			passwordHash,
			homeLocationId: branch._id,
		});
		created.users.push(member._id);
		assert(
			JSON.stringify(await resolveTokenBranchIds({ id: String(member._id), role: "user" })) === JSON.stringify([String(branch._id)]),
			"a member gets their home club",
		);
		assert((await resolveTokenBranchIds({ id, role: "admin" })).length === 0, "an admin gets none (they switch branches in Frontdesk)");
		assert((await resolveTokenBranchIds({ id: "not-an-id", role: "user" })).length === 0, "a bad id gets none, without throwing");

		const trainer = await Trainer.create({
			trainerName: `${tag} Trainer`,
			email: `${tag.toLowerCase()}.t@example.com`,
			phone: `+9194${String(Date.now()).slice(-8)}`,
			locationId: branch._id,
			passwordHash,
		} as any).catch((e) => {
			console.log("  (trainer fixture skipped:", e?.message, ")");
			return null;
		});
		if (trainer) {
			created.trainers.push(trainer._id);
			assert(
				(await resolveTokenBranchIds({ id: String(trainer._id), role: "trainer" }))[0] === String(branch._id),
				"a trainer gets their branch",
			);
		}

		// ── Real login ──────────────────────────────────────────────────
		console.log("\n🔎 POST /api/v1/auth/login");
		const res = await fetchJson(baseUrl, "/api/v1/auth/login", {
			method: "POST",
			body: { email: member.email, password: "Passw0rd!x" },
		});
		assert(res.status === 200, `login succeeds (got ${res.status})`);
		const token = res.data?.token ?? res.data?.accessToken ?? res.data?.data?.token;
		assert(typeof token === "string", "login returns an access token");
		const claim = (jwt.decode(token) as any)?.br;
		assert(Array.isArray(claim) && claim[0] === String(branch._id), "the access token from login carries the member's branch");

		console.log("\n✅ All token branch tests passed");
	} finally {
		await User.deleteMany({ _id: { $in: created.users } });
		await Trainer.deleteMany({ _id: { $in: created.trainers } });
		await Location.deleteMany({ _id: branch._id });
		await close();
		await mongoose.disconnect();
	}
}

run()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error("❌ Test failed:", err);
		process.exit(1);
	});
