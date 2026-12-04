/**
 * US-QA-03 — Chat access control, over HTTP.
 *
 * tests/chat.test.ts proves the policy engine at the service level. This suite
 * drives the real /chat routes with real JWTs and checks the three things the
 * quotation asks for:
 *
 *   1. Members can only start chats with the staff the admin's rules allow
 *      (by default: their assigned trainer / nutritionist, and the front desk).
 *   2. Nobody can read, write to, react in, mark read, report or delete in a
 *      conversation they are not part of; only admins have oversight.
 *   3. Media upload presign is gated: signed in, a participant, sending
 *      allowed, and an allowed file type.
 *
 * Soft checks (⚠️) are recorded as findings and don't fail the run unless
 * CHAT_ACCESS_STRICT=1.
 *
 * Needs a throwaway MongoDB and refuses anything that isn't local:
 *   TEST_MONGODB_URL=mongodb://127.0.0.1:27019/chataccess bun run test:chat-access
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import mongoose from "mongoose";

const url = process.env.TEST_MONGODB_URL ?? "";
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url)) {
	console.error("TEST_MONGODB_URL must point at a local throwaway MongoDB. Refusing.");
	process.exit(1);
}
process.env.MONGODB_URL = url;
process.env.JWT_SECRET ||= "chat-access-test-secret";
process.env.API_RATE_LIMIT_MAX ||= "100000";
process.env.CHAT_RATE_LIMIT_MAX ||= "100000";
// Presigning is computed locally (no network call), so obviously fake
// credentials are enough to get a URL back. They never reach AWS.
process.env.AWS_ACCESS_KEY_ID = "AKIAFAKEFAKEFAKEFAKE";
process.env.AWS_SECRET_ACCESS_KEY = "fake-secret-for-local-presign-only";
process.env.AWS_S3_BUCKET = "fitflix-test-bucket";

const STRICT = process.env.CHAT_ACCESS_STRICT === "1";

const { default: app } = await import("../src/app");
const { getJwtConfig, signAuthToken } = await import("../src/utils/jwt");

let passed = 0;
let failed = 0;
const findings: string[] = [];
function check(cond: boolean, name: string) {
	if (cond) passed++;
	else failed++;
	console.log(`  ${cond ? "✅" : "❌ FAILED:"} ${name}`);
}
function probe(ok: boolean, name: string, finding: string) {
	if (ok) {
		passed++;
		console.log(`  ✅ ${name}`);
		return;
	}
	findings.push(finding);
	console.log(`  ⚠️  FINDING: ${finding}`);
}

const oid = () => new mongoose.Types.ObjectId();
const ids = {
	admin: oid(),
	trainerA: oid(), // M1's trainer
	trainerB: oid(), // M2's trainer
	nutritionist: oid(), // nobody's nutritionist
	m1: oid(),
	m2: oid(),
	m3: oid(), // lapsed membership, assigned to trainer A
};

const jwtConfig = getJwtConfig();
if (!jwtConfig) throw new Error("JWT not configured");
const config = jwtConfig;
const tok = (id: unknown, role: string) =>
	signAuthToken({ id: String(id), email: `${role}-${id}@chat.test`, role: role as never }, config);
const T = {
	admin: tok(ids.admin, "admin"),
	trainerA: tok(ids.trainerA, "trainer"),
	trainerB: tok(ids.trainerB, "trainer"),
	nutritionist: tok(ids.nutritionist, "nutritionist"),
	m1: tok(ids.m1, "user"),
	m2: tok(ids.m2, "user"),
	m3: tok(ids.m3, "user"),
};

let base = "";
async function call(
	method: string,
	path: string,
	token: string | null,
	body?: unknown,
): Promise<{ status: number; body: any }> {
	const headers: Record<string, string> = {};
	if (token) headers.Authorization = `Bearer ${token}`;
	if (body !== undefined) headers["Content-Type"] = "application/json";
	const res = await fetch(`${base}${path}`, {
		method,
		headers,
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const text = await res.text();
	try {
		return { status: res.status, body: JSON.parse(text) };
	} catch {
		return { status: res.status, body: text };
	}
}
const denied = (s: number) => s === 403 || s === 404;

async function main() {
	await mongoose.connect(url);
	const db = mongoose.connection.db;
	if (!db) throw new Error("not connected");
	await db.dropDatabase();

	await db.collection("admins").insertOne({ _id: ids.admin, adminName: "Asha Admin", email: "admin@chat.test", phone: "9000000000" });
	await db.collection("trainers").insertMany([
		{ _id: ids.trainerA, trainerName: "Trainer A", email: "ta@chat.test", isActive: true },
		{ _id: ids.trainerB, trainerName: "Trainer B", email: "tb@chat.test", isActive: true },
	]);
	await db.collection("users").insertMany([
		{ _id: ids.nutritionist, username: "Nina Nutrition", email: "n@chat.test", staffRole: "nutritionist", isActive: true },
		{ _id: ids.m1, username: "Member One", email: "m1@chat.test", isActive: true, assignedTrainer: ids.trainerA },
		{ _id: ids.m2, username: "Member Two", email: "m2@chat.test", isActive: true, assignedTrainer: ids.trainerB },
		{ _id: ids.m3, username: "Member Three", email: "m3@chat.test", isActive: true, assignedTrainer: ids.trainerA },
	]);
	const yearAgo = new Date(Date.now() - 365 * 86400_000);
	const nextYear = new Date(Date.now() + 365 * 86400_000);
	await db.collection("memberships").insertMany([
		{ user: ids.m1, status: "Active", startDate: yearAgo, endDate: nextYear },
		{ user: ids.m2, status: "Active", startDate: yearAgo, endDate: nextYear },
		{ user: ids.m3, status: "Expired", startDate: yearAgo, endDate: new Date(Date.now() - 30 * 86400_000) },
	]);

	const server = http.createServer(app);
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

	try {
		console.log("\n1. Signed-out callers get nothing");
		for (const [m, p] of [
			["GET", "/chat/contacts"],
			["GET", "/chat/conversations"],
			["POST", "/chat/conversations"],
			["GET", `/chat/conversations/${oid()}/messages`],
			["POST", `/chat/conversations/${oid()}/media/presign`],
			["GET", "/chat/admin/conversations"],
		] as const) {
			check((await call(m, p, null, m === "POST" ? {} : undefined)).status === 401, `${m} ${p} → 401`);
		}
		const forged = signAuthToken({ id: String(ids.m1), email: "x", role: "user" }, { ...config, secret: "not-the-secret" });
		check((await call("GET", "/chat/conversations", forged)).status === 401, "token signed with another secret → 401");

		console.log("\n2. Who a member may start a chat with (default rules)");
		const open = (token: string, kind: string, id: unknown) =>
			call("POST", "/chat/conversations", token, { kind, id: String(id) });
		const c1 = await open(T.m1, "Trainer", ids.trainerA);
		check(c1.status === 200, "member → their own trainer: allowed");
		const c1Id: string = c1.body?.conversation?.id ?? c1.body?.conversation?._id;
		const notAssigned = await open(T.m1, "Trainer", ids.trainerB);
		check(notAssigned.status === 403, `member → another member's trainer: 403 (${notAssigned.body?.reason ?? notAssigned.body?.code})`);
		check((await open(T.m1, "User", ids.nutritionist)).status === 403, "member → a nutritionist they don't see: 403");
		check((await open(T.m1, "User", ids.m2)).status === 403, "member → another member: 403");
		check((await open(T.m1, "Admin", ids.admin)).status === 403, "member → admin: 403 (admins start those threads)");
		check((await open(T.m3, "Trainer", ids.trainerA)).status === 403, "lapsed member → their trainer: 403");
		check((await open(T.trainerB, "User", ids.m1)).status === 403, "trainer → someone else's member: 403");
		check((await open(T.nutritionist, "User", ids.m1)).status === 403, "nutritionist → a member who isn't theirs: 403");
		check((await open(T.m1, "Trainer", oid())).status === 404 || (await open(T.m1, "Trainer", oid())).status === 403, "member → a trainer id that doesn't exist: refused");

		const contacts = await call("GET", "/chat/contacts", T.m1);
		const contactText = JSON.stringify(contacts.body);
		check(
			contacts.status === 200 &&
				contactText.includes(String(ids.trainerA)) &&
				!contactText.includes(String(ids.trainerB)) &&
				!contactText.includes(String(ids.m2)),
			"member's contact list: own trainer only — not other trainers or members",
		);

		console.log("\n3. Admin-started thread: member may reply, not start");
		const adminThread = await open(T.admin, "User", ids.m2);
		check(adminThread.status === 200, "admin → any member: allowed");
		const atId: string = adminThread.body?.conversation?.id ?? adminThread.body?.conversation?._id;
		await call("POST", `/chat/conversations/${atId}/messages`, T.admin, { body: "Your renewal is due" });
		check((await call("POST", `/chat/conversations/${atId}/messages`, T.m2, { body: "Thanks!" })).status === 201, "member replies in the admin's thread: 201");

		console.log("\n4. Outsiders can't touch a conversation they aren't in");
		const sent = await call("POST", `/chat/conversations/${c1Id}/messages`, T.m1, { body: "private: my knee hurts" });
		check(sent.status === 201, "participant sends: 201");
		const msgId: string = sent.body?.message?.id ?? sent.body?.message?._id;
		check((await call("POST", `/chat/conversations/${c1Id}/messages`, T.trainerA, { body: "Let's adjust" })).status === 201, "other participant replies: 201");

		for (const [who, token] of [
			["another member", T.m2],
			["another trainer", T.trainerB],
			["a nutritionist", T.nutritionist],
		] as const) {
			const read = await call("GET", `/chat/conversations/${c1Id}`, token);
			check(denied(read.status) && !JSON.stringify(read.body).includes("knee"), `${who}: GET conversation → ${read.status}`);
			const msgs = await call("GET", `/chat/conversations/${c1Id}/messages`, token);
			check(denied(msgs.status) && !JSON.stringify(msgs.body).includes("knee"), `${who}: GET messages → ${msgs.status}`);
			check(denied((await call("POST", `/chat/conversations/${c1Id}/messages`, token, { body: "hi" })).status), `${who}: POST message → refused`);
			check(denied((await call("POST", `/chat/conversations/${c1Id}/read`, token, {})).status), `${who}: mark read → refused`);
			check(denied((await call("POST", `/chat/conversations/${c1Id}/messages/${msgId}/reactions`, token, { reaction: "👍" })).status), `${who}: react → refused`);
			check(denied((await call("POST", `/chat/conversations/${c1Id}/report`, token, { reason: "spam" })).status), `${who}: report → refused`);
			check(denied((await call("DELETE", `/chat/messages/${msgId}`, token)).status), `${who}: delete a message → refused`);
			check(denied((await call("POST", `/chat/conversations/${c1Id}/media/presign`, token, { fileName: "a.jpg", mimeType: "image/jpeg", byteSize: 1000, kind: "image" })).status), `${who}: media presign → refused`);
			const list = await call("GET", "/chat/conversations", token);
			check(!JSON.stringify(list.body).includes(c1Id), `${who}: thread absent from their inbox`);
			check((await call("GET", "/chat/admin/conversations", token)).status === 403, `${who}: admin oversight list → 403`);
			check((await call("GET", `/chat/admin/conversations/${c1Id}`, token)).status === 403, `${who}: admin read of the thread → 403`);
			check((await call("PUT", "/chat/admin/policy", token, { rules: [{ from: "client", to: "client", mode: "all" }] })).status === 403, `${who}: change chat rules → 403`);
		}
		check(denied((await call("DELETE", `/chat/messages/${msgId}`, T.trainerA)).status), "the other participant can't delete your message (404, same as a missing one)");
		const oversight = await call("GET", `/chat/admin/conversations/${c1Id}`, T.admin);
		check(oversight.status === 200, "admin can read any conversation (oversight, by design)");

		console.log("\n5. Media presign");
		const presign = (token: string, body: Record<string, unknown>) =>
			call("POST", `/chat/conversations/${c1Id}/media/presign`, token, body);
		const ok = await presign(T.m1, { fileName: "knee.jpg", mimeType: "image/jpeg", byteSize: 200_000, kind: "image" });
		check(ok.status === 200 && typeof ok.body?.uploadUrl === "string", "participant, allowed type: 200 with an upload URL");
		check(String(ok.body?.s3Key ?? "").startsWith(`chat-media/${c1Id}/`), "key is namespaced under the conversation");
		check((await presign(T.m1, { fileName: "x.exe", mimeType: "application/x-msdownload", byteSize: 1000, kind: "image" })).status === 400, "executable mime type: 400");
		check((await presign(T.m1, { fileName: "x.html", mimeType: "text/html", byteSize: 1000, kind: "video" })).status === 400, "html as video: 400");
		const huge = await presign(T.m1, { fileName: "big.mp4", mimeType: "video/mp4", byteSize: 50 * 1024 ** 3, kind: "video" });
		probe(huge.status === 400, "size cap on presign", `media presign accepts any byteSize (50 GB → ${huge.status}); the size isn't signed into the S3 PUT either, so uploads are unbounded`);
		const spoof = await call("POST", `/chat/conversations/${c1Id}/messages`, T.m1, {
			body: "",
			kind: "image",
			media: { s3Key: `chat-media/${oid()}/stolen.jpg`, url: "https://evil.example/phish.jpg", mimeType: "image/jpeg", byteSize: 10 },
		});
		probe(
			spoof.status === 400 || spoof.status === 403,
			"message media must come from this conversation's presign",
			`a sender can attach any media URL and any s3Key (got ${spoof.status}); media isn't checked against the conversation's chat-media/<id>/ prefix, so a message can show an outside link as an image`,
		);

		console.log("\n6. Blocks and admin rules apply to existing threads");
		check((await call("POST", "/chat/blocks", T.m1, { kind: "Trainer", id: String(ids.trainerA) })).status < 300, "member blocks their trainer");
		check((await call("POST", `/chat/conversations/${c1Id}/messages`, T.trainerA, { body: "still there?" })).status === 403, "blocked trainer can't send: 403");
		check((await presign(T.trainerA, { fileName: "a.jpg", mimeType: "image/jpeg", byteSize: 10, kind: "image" })).status === 403, "blocked trainer can't presign media: 403");
		await call("DELETE", `/chat/blocks/Trainer/${ids.trainerA}`, T.m1);
		check((await call("POST", `/chat/conversations/${c1Id}/messages`, T.trainerA, { body: "back" })).status === 201, "unblocked: sending works again");

		const off = await call("PUT", "/chat/admin/policy", T.admin, {
			rules: [
				{ from: "client", to: "trainer", mode: "none" },
				{ from: "trainer", to: "client", mode: "none" },
			],
		});
		check(off.status === 200, "admin turns member↔trainer chat off");
		check((await call("POST", `/chat/conversations/${c1Id}/messages`, T.m1, { body: "hello?" })).status === 403, "existing thread becomes read-only for the member: 403");
		check((await call("GET", `/chat/conversations/${c1Id}/messages`, T.m1)).status === 200, "…but its history stays readable to the participants");
		check((await call("POST", "/chat/admin/policy/reset", T.admin, {})).status === 200, "admin resets the rules");
		check((await call("POST", `/chat/conversations/${c1Id}/messages`, T.m1, { body: "hi again" })).status === 201, "after reset the member can send again");

		console.log("\n7. Sender may delete their own message; it is wiped for everyone");
		check((await call("DELETE", `/chat/messages/${msgId}`, T.m1)).status < 300, "sender deletes own message");
		const after = await call("GET", `/chat/conversations/${c1Id}/messages`, T.trainerA);
		check(!JSON.stringify(after.body).includes("knee"), "deleted text no longer served to the other side");
	} finally {
		await new Promise<void>((r) => server.close(() => r()));
		await db.dropDatabase();
		await mongoose.disconnect();
	}

	console.log(`\n${passed} checks passed, ${failed} failed, ${findings.length} findings.`);
	for (const f of findings) console.log(`  ⚠️  ${f}`);
	if (failed > 0 || (STRICT && findings.length > 0)) process.exit(1);
	console.log("\n🎉 Chat access control holds.");
	process.exit(0);
}

main().catch(async (err) => {
	console.error(err);
	await mongoose.disconnect().catch(() => undefined);
	process.exit(1);
});
