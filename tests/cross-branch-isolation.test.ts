/**
 * US-QA-01 — Cross-branch isolation, end to end over HTTP.
 *
 * Stands up two branches (A and B), each with a trainer, a front-desk user, a
 * nutritionist, a member, and that member's slot, class, booking, membership,
 * invoice, lead and gym visit. Then, through the real routers, it checks
 * every staff read from both sides:
 *
 *   - SCOPED   hard assertions: list endpoints that main already narrows to the
 *              caller's branch. A regression here fails the run.
 *   - PROBE    soft checks: detail reads and aggregates that main does NOT
 *              scope today. A leak prints ⚠️ and is written to the findings
 *              table; it does not fail the run unless ISOLATION_STRICT=1.
 *
 * Who can be scoped at all (see src/utils/branch-scope.ts):
 *   - admin (Admin collection, also "ROLE_FRONT_DESK_STAFF"): global. The
 *     branch they pick (?locationId= / X-Location-Id) only narrows lists.
 *   - trainer: Trainer.locationId; anything they send is ignored.
 *   - frontdesk / nutritionist / sports_scientist / doctor: User.homeLocationId.
 *   - member: their own records; member lists use home-club rules.
 *
 * Needs a throwaway MongoDB and refuses anything that isn't local:
 *   TEST_MONGODB_URL=mongodb://127.0.0.1:27019/isolation JWT_SECRET=test \
 *     bun run test:cross-branch
 *
 * ISOLATION_STRICT=1      fail on any probe leak (use once scoping is fixed)
 * ISOLATION_REPORT=path   also write the findings as JSON
 */
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import mongoose from "mongoose";

const url = process.env.TEST_MONGODB_URL ?? "";
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url)) {
	console.error("TEST_MONGODB_URL must point at a local throwaway MongoDB. Refusing.");
	process.exit(1);
}
process.env.MONGODB_URL = url;
process.env.JWT_SECRET ||= "cross-branch-isolation-test-secret";
// The suite makes ~150 requests from one IP; keep the API limiter out of it.
process.env.API_RATE_LIMIT_MAX ||= "100000";

const STRICT = process.env.ISOLATION_STRICT === "1";

const { default: app } = await import("../src/app");
const { getJwtConfig, signAuthToken } = await import("../src/utils/jwt");

// ── tiny harness ───────────────────────────────────────────────────────────
let passed = 0;
let failed = 0;
type Severity = "high" | "medium" | "low";
type Finding = {
	module: string;
	endpoint: string;
	caller: string;
	severity: Severity;
	what: string;
};
const findings: Finding[] = [];

function scoped(condition: boolean, message: string) {
	if (condition) {
		passed++;
		console.log(`  ✅ ${message}`);
	} else {
		failed++;
		console.error(`  ❌ FAILED: ${message}`);
	}
}

function probe(
	isolated: boolean,
	f: Omit<Finding, "what"> & { what: string },
) {
	if (isolated) {
		passed++;
		console.log(`  ✅ ${f.endpoint} (${f.caller}) — isolated`);
		return;
	}
	findings.push(f);
	console.log(`  ⚠️  LEAK [${f.severity}] ${f.endpoint} (${f.caller}) — ${f.what}`);
}

/** Every string in a JSON body, so "does B's id appear anywhere" is one check. */
function strings(body: unknown, out = new Set<string>()): Set<string> {
	if (typeof body === "string") out.add(body);
	else if (Array.isArray(body)) for (const v of body) strings(v, out);
	else if (body && typeof body === "object")
		for (const v of Object.values(body)) strings(v, out);
	return out;
}
const mentions = (body: unknown, id: unknown) => strings(body).has(String(id));

// ── fixtures ───────────────────────────────────────────────────────────────
const oid = () => new mongoose.Types.ObjectId();
type Branch = {
	key: "A" | "B";
	id: mongoose.Types.ObjectId;
	trainer: mongoose.Types.ObjectId;
	frontdesk: mongoose.Types.ObjectId;
	nutritionist: mongoose.Types.ObjectId;
	member: mongoose.Types.ObjectId;
	slot: mongoose.Types.ObjectId;
	klass: string; // Class._id is a UUID string, not an ObjectId
	booking: mongoose.Types.ObjectId;
	membership: mongoose.Types.ObjectId;
	invoice: mongoose.Types.ObjectId;
	lead: mongoose.Types.ObjectId;
	visit: mongoose.Types.ObjectId;
	tokens: Record<"trainer" | "frontdesk" | "nutritionist" | "member", string>;
};

const config = getJwtConfig();
if (!config) throw new Error("JWT not configured");
const token = (id: unknown, role: string) =>
	signAuthToken({ id: String(id), email: `${role}-${id}@iso.test`, role: role as never }, config);
const adminToken = token(oid(), "admin");

async function seedBranch(
	db: mongoose.mongo.Db,
	key: "A" | "B",
	n: number,
): Promise<Branch> {
	const b = {
		key,
		id: oid(),
		trainer: oid(),
		frontdesk: oid(),
		nutritionist: oid(),
		member: oid(),
		slot: oid(),
		klass: randomUUID(),
		booking: oid(),
		membership: oid(),
		invoice: oid(),
		lead: oid(),
		visit: oid(),
	} as Branch;
	const now = new Date();
	const tag = key.toLowerCase();

	await db.collection("locations").insertOne({
		_id: b.id,
		name: `Branch ${key}`,
		code: `ISO${key}`,
		isActive: true,
		timezone: "Asia/Kolkata",
	});
	await db.collection("trainers").insertOne({
		_id: b.trainer,
		trainerName: `Trainer ${key}`,
		email: `trainer-${tag}@iso.test`,
		phone: `900000000${n}`,
		locationId: b.id,
		canAccessLeads: true,
		isActive: true,
	});
	await db.collection("users").insertMany([
		{
			_id: b.frontdesk,
			username: `Desk ${key}`,
			email: `desk-${tag}@iso.test`,
			phone: `910000000${n}`,
			homeLocationId: b.id,
		},
		{
			_id: b.nutritionist,
			username: `Nutri ${key}`,
			email: `nutri-${tag}@iso.test`,
			phone: `920000000${n}`,
			staffRole: "nutritionist",
			homeLocationId: b.id,
		},
		{
			_id: b.member,
			username: `Member ${key}`,
			email: `member-${tag}@iso.test`,
			phone: `930000000${n}`,
			homeLocationId: b.id,
			onboarded: true,
		},
	]);
	await db.collection("healthmarkers").insertOne({
		userId: b.member,
		weight: 70 + n,
		height: 170,
	});
	await db.collection("slots").insertOne({
		_id: b.slot,
		locationId: b.id,
		isDaily: true,
		startTime: "10:00",
		endTime: "10:45",
		capacity: 5,
		remainingCapacity: 5,
		isBooked: false,
		expertType: "nutritionist",
	});
	await db.collection<{ _id: string } & Record<string, unknown>>("classes").insertOne({
		_id: b.klass,
		name: `In-person class ${key}`,
		locationId: b.id,
		mode: "offline",
		sessionType: "group_class",
		status: "ACTIVE",
		isPublished: true,
		capacity: 10,
		createdAt: now,
	});
	await db.collection("bookings").insertOne({
		_id: b.booking,
		user: b.member,
		slot: b.slot,
		locationId: b.id,
		status: "confirmed",
		createdAt: now,
	});
	await db.collection("memberships").insertOne({
		_id: b.membership,
		user: b.member,
		planName: `Plan ${key}`,
		creditsIncluded: 10,
		creditsRemaining: 10,
		price: 1000,
		startDate: new Date(now.getTime() - 86400000),
		endDate: new Date(now.getTime() + 30 * 86400000),
		status: "Active",
		locationId: b.id,
	});
	await db.collection("invoices").insertOne({
		_id: b.invoice,
		invoiceNumber: `ISO-${key}-0001`,
		userId: b.member,
		locationId: b.id,
		items: [{ name: `Plan ${key}`, price: 1000, quantity: 1 }],
		subtotal: 1000,
		tax: 0,
		discount: 0,
		total: 1000 * n,
		paymentStatus: "paid",
		planSnapshot: { name: `Plan ${key}`, durationInDays: 30, price: 1000, includedCredits: 10 },
		createdAt: now,
	});
	await db.collection("leads").insertOne({
		_id: b.lead,
		leadName: `Lead ${key}`,
		phone: `940000000${n}`,
		source: "walk_in",
		status: "New",
		locationId: b.id,
		createdAt: now,
	});
	await db.collection("operationalalerts").insertOne({
		_id: oid(),
		alertMarker: `alert-${key}`,
		type: "trainer_missing",
		severity: "warning",
		status: "open",
		title: `Alert at ${key}`,
		message: `Something at branch ${key}`,
		branchId: b.id,
		targetRoles: ["trainer", "frontdesk"],
		createdAt: now,
	});
	await db.collection("gymvisits").insertOne({
		_id: b.visit,
		userId: b.member,
		locationId: b.id,
		checkInAt: new Date(now.getTime() - 15 * 60000),
		checkOutAt: null,
		visitType: "workout",
	});

	b.tokens = {
		trainer: token(b.trainer, "trainer"),
		frontdesk: token(b.frontdesk, "frontdesk"),
		nutritionist: token(b.nutritionist, "nutritionist"),
		member: token(b.member, "user"),
	};
	return b;
}

// ── http ───────────────────────────────────────────────────────────────────
let base = "";
async function get(
	path: string,
	tok: string,
	headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
	const res = await fetch(`${base}${path}`, {
		headers: { Authorization: `Bearer ${tok}`, ...headers },
	});
	const text = await res.text();
	let body: unknown = text;
	try {
		body = JSON.parse(text);
	} catch {
		/* PDFs etc. */
	}
	return { status: res.status, body };
}

// ── the suite ──────────────────────────────────────────────────────────────
async function main() {
	await mongoose.connect(url);
	const db = mongoose.connection.db;
	if (!db) throw new Error("not connected");
	await db.dropDatabase();

	const A = await seedBranch(db, "A", 1);
	const B = await seedBranch(db, "B", 2);

	const server = http.createServer(app);
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

	try {
		// 1 ─ both branches really are populated (admin, no pick)
		console.log("\n1. Admin with no branch picked sees both branches");
		const lists: [string, (b: Branch) => unknown][] = [
			["/bookings", (b) => b.booking],
			["/memberships", (b) => b.membership],
			["/invoices", (b) => b.invoice],
			["/leads", (b) => b.lead],
			["/users", (b) => b.member],
			["/trainers", (b) => b.trainer],
			["/slots", (b) => b.slot],
			["/gym-visits", (b) => b.visit],
			["/gym-visits/currently-in", (b) => b.visit],
			["/api/v1/admin/classes", (b) => b.klass],
		];
		for (const [path, pick] of lists) {
			const r = await get(path, adminToken);
			scoped(
				r.status === 200 && mentions(r.body, pick(A)) && mentions(r.body, pick(B)),
				`${path} lists A and B`,
			);
		}

		// 2 ─ admin picks a branch: lists narrow both ways
		for (const [mine, other] of [
			[A, B],
			[B, A],
		] as const) {
			console.log(`\n2. Admin picks branch ${mine.key} (X-Location-Id)`);
			for (const [path, pick] of lists) {
				const r = await get(path, adminToken, { "X-Location-Id": String(mine.id) });
				scoped(
					r.status === 200 && mentions(r.body, pick(mine)) && !mentions(r.body, pick(other)),
					`${path} → only ${mine.key}`,
				);
			}
			const viaQuery = await get(`/bookings?locationId=${other.id}`, adminToken, {
				"X-Location-Id": String(mine.id),
			});
			scoped(
				mentions(viaQuery.body, other.booking) && !mentions(viaQuery.body, mine.booking),
				`?locationId= wins over the header for an admin`,
			);
			const metrics = await get("/dashboard/metrics", adminToken, {
				"X-Location-Id": String(mine.id),
			});
			scoped(
				metrics.body?.memberships?.activeCount === 1 &&
					metrics.body?.users?.totalCount ===
						(await db.collection("users").countDocuments({ homeLocationId: mine.id })),
				`/dashboard/metrics counts only ${mine.key}`,
			);
			// Admins are global by design: the picker narrows lists only, and the
			// desk must still open a member of another branch (people lookup, a
			// member buying at another club). So an admin opening another branch's
			// record by id is the intended behaviour, checked as such.
			for (const [path] of [
				[`/bookings/${other.booking}`, "bookings"],
				[`/memberships/${other.membership}`, "memberships"],
				[`/invoices/${other.invoice}`, "invoices"],
				[`/users/${other.member}`, "users"],
			] as const) {
				const r = await get(path, adminToken, { "X-Location-Id": String(mine.id) });
				scoped(
					r.status === 200,
					`admin picking ${mine.key} still opens ${path.replace(/[a-f0-9]{24}$/, ":id")} of ${other.key} (admins are global by design)`,
				);
			}
		}

		// 3 ─ front desk, nutritionist, trainer: held to their own branch
		for (const [mine, other] of [
			[A, B],
			[B, A],
		] as const) {
			const forge = {
				query: `locationId=${other.id}`,
				headers: { "X-Location-Id": String(other.id) },
			};
			const withForge = (p: string) => `${p}${p.includes("?") ? "&" : "?"}${forge.query}`;

			console.log(`\n3a. Front desk at ${mine.key} (role frontdesk)`);
			const fd = mine.tokens.frontdesk;
			const fdLists: [string, unknown, unknown][] = [
				["/memberships", mine.membership, other.membership],
				["/invoices", mine.invoice, other.invoice],
				["/leads", mine.lead, other.lead],
				["/users", mine.member, other.member],
				["/slots", mine.slot, other.slot],
				["/gym-visits", mine.visit, other.visit],
				["/gym-visits/currently-in", mine.visit, other.visit],
			];
			for (const [path, own, theirs] of fdLists) {
				const plain = await get(path, fd);
				scoped(
					plain.status === 200 && mentions(plain.body, own) && !mentions(plain.body, theirs),
					`${path} → only ${mine.key}`,
				);
				const forged = await get(withForge(path), fd, forge.headers);
				scoped(
					forged.status === 200 && !mentions(forged.body, theirs),
					`${path} with ?locationId=${other.key} + X-Location-Id:${other.key} → still nothing of ${other.key}`,
				);
			}
			const fdMetrics = await get(withForge("/dashboard/metrics"), fd, forge.headers);
			scoped(
				fdMetrics.body?.memberships?.activeCount === 1 &&
					fdMetrics.body?.users?.totalCount ===
						(await db.collection("users").countDocuments({ homeLocationId: mine.id })) &&
					fdMetrics.body?.invoices?.totalsByStatus?.paid ===
						(mine.key === "A" ? 1000 : 2000),
				`/dashboard/metrics (forged) counts only ${mine.key}`,
			);
			const board = await get(`/dashboard/branch-board?branchId=${other.id}`, fd);
			scoped(
				board.status === 200 && mentions(board.body, String(mine.id)) && !mentions(board.body, String(other.id)),
				`/dashboard/branch-board?branchId=${other.key} → only ${mine.key}`,
			);

			const analytics = await get(withForge("/gym-visits/analytics"), fd, forge.headers);
			probe(analytics.body?.totalVisits === 1, {
				module: "gym visits",
				endpoint: "GET /gym-visits/analytics",
				caller: "front desk",
				severity: "medium",
				what: `totals every branch (got ${analytics.body?.totalVisits} visits, own branch has 1)`,
			});
			const stats = await get("/leads/stats", fd);
			const statTotal = Object.values(stats.body?.byStatus ?? {}).reduce<number>(
				(s, v) => s + Number(v),
				0,
			);
			probe(statTotal === 1, {
				module: "leads",
				endpoint: "GET /leads/stats",
				caller: "front desk",
				severity: "medium",
				what: `counts every branch's leads (got ${statTotal}, own branch has 1)`,
			});
			// The funnel body has no ids: a leak shows as the other branch's
			// numbers, so compare with what an admin gets for each branch.
			// Both branches hold one lead each, so their funnels look alike. Add a
			// second lead to the other branch for these three calls so a leak shows.
			const extra = await db.collection("leads").insertOne({
				leadName: `Analytics extra ${other.key}`,
				phone: `9600000${mine.key === "A" ? 101 : 202}`,
				status: "new",
				source: "walk-in",
				locationId: other.id,
				createdAt: new Date(),
				updatedAt: new Date(),
			});
			const forgedAnalytics = await get(`/leads/analytics?locationId=${other.id}`, fd);
			const theirAnalytics = await get(`/leads/analytics?locationId=${other.id}`, adminToken);
			const ownAnalytics = await get(`/leads/analytics?locationId=${mine.id}`, adminToken);
			await db.collection("leads").deleteOne({ _id: extra.insertedId });
			// `range.to` defaults to "now", so leave it out of the comparison.
			const strip = (x: unknown) => {
				const { range: _range, ...rest } = (x ?? {}) as Record<string, unknown>;
				return rest;
			};
			const sameAs = (x: unknown, y: unknown) =>
				JSON.stringify(strip(x)) === JSON.stringify(strip(y));
			probe(
				forgedAnalytics.status === 403 ||
					(sameAs(forgedAnalytics.body, ownAnalytics.body) &&
						!sameAs(ownAnalytics.body, theirAnalytics.body)),
				{
				module: "leads",
				endpoint: "GET /leads/analytics?locationId=",
				caller: "front desk",
				severity: "medium",
				what: `honours any ?locationId= (asked for ${other.key}, got ${other.key}'s funnel)`,
				},
			);

			for (const [path, module, severity] of [
				[`/memberships/${other.membership}`, "memberships", "medium"],
				[`/invoices/${other.invoice}`, "invoices", "medium"],
				[`/invoices/${other.invoice}/pdf`, "invoices", "medium"],
				[`/leads/${other.lead}`, "leads", "medium"],
				[`/leads/${other.lead}/activities`, "leads", "low"],
				[`/users/${other.member}`, "users", "high"],
				[`/users/${other.member}/phone-history`, "users", "medium"],
				[`/slots/${other.slot}`, "slots", "low"],
			] as const) {
				const r = await get(path, fd);
				probe(r.status === 404 || r.status === 403, {
					module,
					endpoint: `GET ${path.replace(/[0-9a-f]{8}-[0-9a-f-]{27}|[a-f0-9]{24}/, ":id")}`,
					caller: "front desk",
					severity,
					what: `${other.key}'s record opens (${r.status})`,
				});
			}

			console.log(`\n3b. Nutritionist at ${mine.key} (User.staffRole)`);
			const nu = mine.tokens.nutritionist;
			for (const [path, own, theirs] of [
				["/users", mine.member, other.member],
				["/slots", mine.slot, other.slot],
			] as const) {
				const forged = await get(withForge(path), nu, forge.headers);
				scoped(
					forged.status === 200 && mentions(forged.body, own) && !mentions(forged.body, theirs),
					`${path} (forged ${other.key}) → only ${mine.key}`,
				);
			}
			for (const [path, module, severity] of [
				[`/users/${other.member}`, "users", "high"],
				[`/users/${other.member}/bca-metrics`, "users", "medium"],
				[`/slots/${other.slot}`, "slots", "low"],
			] as const) {
				const r = await get(path, nu);
				probe(r.status === 404 || r.status === 403, {
					module,
					endpoint: `GET ${path.replace(/[0-9a-f]{8}-[0-9a-f-]{27}|[a-f0-9]{24}/, ":id")}`,
					caller: "nutritionist",
					severity,
					what: `${other.key}'s record opens (${r.status})`,
				});
			}

			console.log(`\n3c. Trainer at ${mine.key} (Trainer.locationId)`);
			const tr = mine.tokens.trainer;
			for (const [path, own, theirs] of [
				["/users", mine.member, other.member],
				["/slots", mine.slot, other.slot],
				["/leads", mine.lead, other.lead],
			] as const) {
				const plain = await get(path, tr);
				scoped(
					plain.status === 200 && mentions(plain.body, own) && !mentions(plain.body, theirs),
					`${path} → only ${mine.key}`,
				);
				const forged = await get(withForge(path), tr, forge.headers);
				scoped(
					forged.status === 200 && !mentions(forged.body, theirs),
					`${path} with ?locationId=${other.key} + X-Location-Id:${other.key} → nothing of ${other.key}`,
				);
			}
			for (const path of [
				"/bookings",
				"/memberships",
				"/invoices",
				"/gym-visits",
				"/dashboard/metrics",
				"/trainers",
				"/api/v1/admin/classes",
			]) {
				const r = await get(withForge(path), tr, forge.headers);
				scoped(r.status === 403, `${path} is closed to trainers (403)`);
			}
			const roster = await get(`/trainers/me/members/${other.member}`, tr);
			scoped(
				roster.status === 403 || roster.status === 404,
				`/trainers/me/members/:id refuses ${other.key}'s member (${roster.status})`,
			);
			const catalogue = await get(withForge("/api/v1/classes"), tr, forge.headers);
			probe(!mentions(catalogue.body, other.klass), {
				module: "classes",
				endpoint: "GET /api/v1/classes",
				caller: "trainer",
				severity: "low",
				what: `staff see the whole catalogue, including ${other.key}'s in-person classes`,
			});
			for (const [path, module, severity] of [
				[`/users/${other.member}`, "users", "high"],
				[`/users/${other.member}/onboarding-profile`, "users", "high"],
				[`/leads/${other.lead}`, "leads", "medium"],
				[`/slots/${other.slot}`, "slots", "low"],
				[`/api/v1/classes/${other.klass}`, "classes", "low"],
				[`/trainers/${other.trainer}`, "trainers", "low"],
			] as const) {
				const r = await get(path, tr);
				probe(r.status === 404 || r.status === 403, {
					module,
					endpoint: `GET ${path.replace(/[0-9a-f]{8}-[0-9a-f-]{27}|[a-f0-9]{24}/, ":id")}`,
					caller: "trainer",
					severity,
					what: `${other.key}'s record opens (${r.status})`,
				});
			}
			// Write side: main has no "not your branch" check on writes that name one.
			const created = await fetch(`${base}/leads`, {
				method: "POST",
				headers: { Authorization: `Bearer ${tr}`, "Content-Type": "application/json" },
				body: JSON.stringify({
					leadName: `Planted by trainer ${mine.key}`,
					phone: `95000000${mine.key === "A" ? 1 : 2}${mine.key === "A" ? 1 : 2}`,
					locationId: String(other.id),
				}),
			});
			const planted = await db
				.collection("leads")
				.findOne({ leadName: `Planted by trainer ${mine.key}` });
			probe(created.status === 403 || String(planted?.locationId) !== String(other.id), {
				module: "leads (write)",
				endpoint: "POST /leads { locationId }",
				caller: "trainer",
				severity: "low",
				what: `creates a lead in ${other.key} (${created.status}); writes that name a branch aren't checked against the caller's`,
			});
			if (planted) await db.collection("leads").deleteOne({ _id: planted._id });
			const alerts = await get("/api/v1/alerts", tr);
			probe(
				alerts.status === 200 &&
					mentions(alerts.body, `Alert at ${mine.key}`) &&
					!mentions(alerts.body, `Alert at ${other.key}`),
				{
					module: "operational alerts",
					endpoint: "GET /api/v1/alerts",
					caller: "trainer",
					severity: "medium",
					what: `shows ${other.key}'s alerts (the branch filter reads req.user.locationId, which the JWT doesn't carry)`,
				},
			);
			const tStats = await get("/leads/stats", tr);
			const tTotal = Object.values(tStats.body?.byStatus ?? {}).reduce<number>(
				(s, v) => s + Number(v),
				0,
			);
			probe(tTotal === 1, {
				module: "leads",
				endpoint: "GET /leads/stats",
				caller: "trainer (lead access)",
				severity: "medium",
				what: `counts every branch's leads (got ${tTotal})`,
			});

			console.log(`\n3d. Member at ${mine.key}`);
			const me = mine.tokens.member;
			scoped(
				(await get(`/bookings/${other.booking}`, me)).status === 403,
				`/bookings/:id of ${other.key}'s member → 403`,
			);
			scoped(
				(await get(`/users/${other.member}`, me)).status === 403,
				`/users/:id of ${other.key}'s member → 403`,
			);
			const myClasses = await get("/api/v1/classes", me);
			scoped(
				mentions(myClasses.body, mine.klass) && !mentions(myClasses.body, other.klass),
				`/api/v1/classes shows ${mine.key}'s in-person class, not ${other.key}'s`,
			);
			const myMemberships = await get("/memberships/me", me);
			scoped(
				mentions(myMemberships.body, mine.membership) && !mentions(myMemberships.body, other.membership),
				"/memberships/me → own only",
			);
			const memberSlots = await get("/slots", me);
			probe(!mentions(memberSlots.body, other.slot), {
				module: "slots",
				endpoint: "GET /slots",
				caller: "member",
				severity: "low",
				what: `lists every branch's slots (members aren't scoped to their home club here)`,
			});
		}
	} finally {
		await new Promise<void>((r) => server.close(() => r()));
		await db.dropDatabase();
		await mongoose.disconnect();
	}

	// ── report ─────────────────────────────────────────────────────────────
	const seen = new Set<string>();
	const unique = findings.filter((f) => {
		const k = `${f.endpoint}|${f.caller.replace(/ [AB]$/, "")}`;
		if (seen.has(k)) return false;
		seen.add(k);
		return true;
	});
	console.log(`\n${passed} checks passed, ${failed} failed, ${unique.length} leak findings.`);
	if (unique.length) {
		console.log("\nFindings (not branch-scoped on main):");
		for (const f of unique)
			console.log(`  [${f.severity}] ${f.module.padEnd(12)} ${f.endpoint.padEnd(42)} ${f.caller}: ${f.what}`);
	}
	if (process.env.ISOLATION_REPORT) {
		writeFileSync(process.env.ISOLATION_REPORT, JSON.stringify(unique, null, 2));
	}
	if (failed > 0 || (STRICT && unique.length > 0)) process.exit(1);
	console.log("\n🎉 Cross-branch isolation: every scoped list held; leaks above are findings.");
	process.exit(0);
}

main().catch(async (err) => {
	console.error(err);
	await mongoose.disconnect().catch(() => undefined);
	process.exit(1);
});
