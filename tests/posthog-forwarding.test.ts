/**
 * PostHog server-side forwarding of behaviour events (Phase 2 US-B-03).
 *
 * Through the real POST /activity route: only consented, adult members'
 * events are forwarded, after FX-11 redaction, keyed by the opaque account
 * id, batched, and a PostHog failure never touches the member's request.
 *
 *   JWT_SECRET=local-test-secret-not-prod MONGODB_URL=mongodb://127.0.0.1:27018/posthog \
 *     bun run test:posthog
 */
import mongoose from "mongoose";
import BehaviourEvent from "../src/models/BehaviourEvent";
import User from "../src/models/User";
import {
	__posthogState,
	__setPosthogFetch,
	capturePosthogEvents,
	flushPosthog,
	isPosthogEnabled,
	resetPosthog,
} from "../src/services/posthog.service";
import { assert, fetchJson, generateTestToken, startTestServer } from "./test-helpers";

const mongoUri = process.env.MONGODB_URL || process.env.MONGODB_URI || "";
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(mongoUri)) {
	console.error("MONGODB_URL must point at a local throwaway MongoDB. Refusing.");
	process.exit(1);
}

type Sent = { url: string; body: any };

async function run() {
	console.log("\n🧪 PostHog forwarding (B-03)");
	const sent: Sent[] = [];
	let failNext = false;
	__setPosthogFetch(async (url, init) => {
		if (failNext) {
			failNext = false;
			throw new Error("network down");
		}
		sent.push({ url, body: JSON.parse(init.body) });
		return { ok: true, status: 200 };
	});

	const { baseUrl, close } = await startTestServer();
	const tag = `PH_${Date.now()}`;
	const branch = new mongoose.Types.ObjectId();
	const consenting = await User.create({
		username: "Priya Sharma",
		email: `${tag.toLowerCase()}@example.com`,
		phone: "9822200001",
		age: 30,
		homeLocationId: branch,
		privacyConsent: { behaviouralTracking: true, marketingContact: false, updatedAt: new Date() },
	});
	const noConsent = await User.create({ username: `${tag} no`, phone: "9822200002", age: 30 });
	const minor = await User.create({
		username: `${tag} minor`,
		phone: "9822200003",
		age: 15,
		privacyConsent: { behaviouralTracking: true, marketingContact: false, updatedAt: new Date() },
	});
	const ids = [consenting._id, noConsent._id, minor._id];
	const post = (userId: unknown, events: unknown[]) =>
		fetchJson(baseUrl, "/activity", {
			method: "POST",
			token: generateTestToken("user", String(userId)),
			body: { events },
		});
	const event = (extra: Record<string, unknown> = {}) => ({
		event: "catalog_item_view",
		occurredAt: new Date().toISOString(),
		sessionId: "s-123",
		params: { itemId: "64b000000000000000000001", surface: "home", ...extra },
	});

	try {
		console.log("\n🔎 Off without a key");
		delete process.env.POSTHOG_API_KEY;
		assert(!isPosthogEnabled(), "no POSTHOG_API_KEY → disabled");
		let r = await post(consenting._id, [event()]);
		assert(r.status === 202 && r.data.recorded === 1, "the event is still recorded in Mongo");
		assert(__posthogState().queued === 0, "nothing queued for PostHog");
		process.env.POSTHOG_API_KEY = "not-a-project-key";
		assert(!isPosthogEnabled(), "a key that isn't a phc_ project key stays disabled");

		console.log("\n🔎 On with a phc_ key");
		process.env.POSTHOG_API_KEY = "phc_testkey";
		process.env.POSTHOG_HOST = "https://eu.i.posthog.com/";
		r = await post(consenting._id, [event({ contact: "Priya Sharma", note: "call 9822200001" }), event()]);
		assert(r.status === 202 && r.data.recorded === 2, "the batch is accepted (202)");
		assert(__posthogState().queued === 2, "two events queued, not sent inline");
		assert((await flushPosthog()) === 2, "flush sends both");
		assert(sent.length === 1 && sent[0]!.url === "https://eu.i.posthog.com/batch/", "one call to {POSTHOG_HOST}/batch/ (trailing slash trimmed)");
		const body = sent[0]!.body;
		assert(body.api_key === "phc_testkey" && body.batch.length === 2, "batch carries the project key and both events");
		const first = body.batch[0];
		assert(first.event === "catalog_item_view" && first.distinct_id === String(consenting._id), "keyed by the opaque account id");
		assert(first.properties.$process_person_profile === false, "no person profiles in PostHog");
		assert(first.properties.branch_id === String(branch) && first.properties.session_id === "s-123", "branch and session go along");
		const flat = JSON.stringify(body);
		assert(!flat.includes("Priya") && !flat.includes("9822200001") && !flat.includes("example.com"), "no name, phone or email reaches PostHog");
		assert(first.properties.contact === "[redacted]" && first.properties.note === "[redacted]", "FX-11 redaction applied before forwarding");
		assert(first.properties.itemId === "64b000000000000000000001", "non-personal params survive");
		const stored = await BehaviourEvent.findOne({ userId: consenting._id, "params.contact": { $exists: true } }).lean();
		assert((stored?.params as any)?.contact === "[redacted]", "Mongo holds the same redacted params");

		console.log("\n🔎 Consent gate");
		sent.length = 0;
		r = await post(noConsent._id, [event()]);
		assert(r.status === 202 && r.data.recorded === 0, "no consent → nothing recorded");
		r = await post(minor._id, [event()]);
		assert(r.status === 202 && r.data.recorded === 0, "a minor → nothing recorded");
		assert(__posthogState().queued === 0 && (await flushPosthog()) === 0 && sent.length === 0, "and nothing forwarded");

		console.log("\n🔎 Failures stay out of the request");
		failNext = true;
		r = await post(consenting._id, [event()]);
		assert(r.status === 202, "the member's request succeeds");
		assert((await flushPosthog()) === 0, "a failed send resolves to 0 instead of throwing");
		assert(__posthogState().queued === 0, "the failed batch is dropped, not retried forever");

		console.log("\n🔎 Batching and the queue cap");
		resetPosthog();
		const many = Array.from({ length: 49 }, (_, i) => ({ event: "screen_view", distinctId: "x", timestamp: new Date(), properties: { i } }));
		capturePosthogEvents(many);
		assert(__posthogState().queued === 49 && sent.length === 0, "49 events wait for the timer");
		capturePosthogEvents([many[0]!]);
		await new Promise((res) => setTimeout(res, 50));
		assert(sent.length === 1 && sent[0]!.body.batch.length === 50, "the 50th event triggers a flush");
		resetPosthog();
		__setPosthogFetch(async () => new Promise(() => undefined)); // hang: queue fills
		capturePosthogEvents(Array.from({ length: 2_100 }, () => ({ event: "screen_view", distinctId: "x", timestamp: new Date() })));
		assert(__posthogState().dropped > 0, "an outage can't grow the queue without bound");

		console.log("\n🎉 PostHog forwarding: all checks passed");
	} finally {
		resetPosthog();
		__setPosthogFetch(null);
		await BehaviourEvent.collection.deleteMany({ userId: { $in: ids } });
		await User.collection.deleteMany({ _id: { $in: ids } });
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
