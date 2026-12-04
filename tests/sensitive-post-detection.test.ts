/**
 * Sensitive post detection (Phase 2 US-A-09): keyword flagging, auto-hide,
 * the admin review queue, release on dismiss, and author notifications.
 *
 * Connects to MONGODB_URL (default mongodb://127.0.0.1:27017/hybridhuman) and
 * refuses anything that isn't a local database.
 */
import mongoose from "mongoose";
import {
	Gender,
	NotificationKind,
	PostStatus,
	PostVisibility,
	ReportStatus,
	UserStatus,
} from "../src/models/Enums";
import ModerationAction from "../src/models/ModerationAction";
import Notification from "../src/models/Notification";
import Post from "../src/models/Post";
import PostVersion from "../src/models/PostVersion";
import Report from "../src/models/Report";
import User from "../src/models/User";
import {
	adminDeletePost,
	resolveReport,
} from "../src/services/community/moderation.service";
import {
	buildFeedFilter,
	createPost,
	editPost,
} from "../src/services/community/post.service";
import {
	findSensitiveTerms,
	holdPostIfSensitive,
	POST_HIDDEN_MESSAGE,
	POST_REMOVED_MESSAGE,
} from "../src/services/community/sensitive-content.service";
import { assert } from "./test-helpers";

const mongoUri =
	process.env.MONGODB_URL ||
	process.env.MONGODB_URI ||
	"mongodb://127.0.0.1:27017/hybridhuman";

async function waitFor<T>(fn: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 3000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	let v = await fn();
	while (!ok(v) && Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, 50));
		v = await fn();
	}
	return v;
}

const notesFor = (userId: unknown) =>
	Notification.find({ userId, kind: NotificationKind.CommunityPostModerated })
		.sort({ createdAt: 1 })
		.lean();

async function run() {
	console.log("\n🧪 Sensitive post detection");
	if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(mongoUri)) {
		throw new Error(`Refusing to run against a non-local database: ${mongoUri}`);
	}
	if (mongoose.connection.readyState === 0) await mongoose.connect(mongoUri);

	const tag = `SPD_${Date.now()}`;
	const adminId = String(new mongoose.Types.ObjectId());
	const createdPosts: string[] = [];
	const author = await User.create({
		username: `${tag} Author`,
		email: `${tag.toLowerCase()}@example.com`,
		phone: `+9192${String(Date.now()).slice(-8)}`,
		gender: Gender.Male,
		age: 28,
		role: "user",
		status: UserStatus.Active,
		isActive: true,
	});
	const authorId = String(author._id);

	const post = async (body: string) => {
		const p: any = await createPost(
			{
				authorId,
				authorRole: "insider",
				body,
				visibility: PostVisibility.Public,
				images: [],
			},
			authorId,
		);
		const id = String(p?.id ?? p?._id);
		createdPosts.push(id);
		return id;
	};

	try {
		// ── Matching ────────────────────────────────────────────────────
		console.log("\n🔎 Keyword matching");
		assert(findSensitiveTerms("This is FUCKING great").includes("fucking"), "matches regardless of case");
		assert(findSensitiveTerms("what a b1tch").includes("bitch"), "undoes common character swaps (1 → i)");
		assert(findSensitiveTerms("ping me, whatsapp   me now").includes("whatsapp me"), "matches phrases across extra spaces");
		assert(
			findSensitiveTerms("Killer workout! Took a protein shot and hit a PR. Great method.").length === 0,
			"ordinary gym talk (killer, shot, method) is not flagged",
		);
		assert(findSensitiveTerms("", null, undefined).length === 0, "empty text is never flagged");
		process.env.COMMUNITY_SENSITIVE_TERMS = "spamword, buy followers";
		assert(findSensitiveTerms("Buy followers here").includes("buy followers"), "extra terms come from COMMUNITY_SENSITIVE_TERMS");
		delete process.env.COMMUNITY_SENSITIVE_TERMS;

		// ── Clean post ──────────────────────────────────────────────────
		console.log("\n🔎 A clean post");
		const cleanId = await post("Morning run done, 5k in 24 minutes 💪");
		const clean = await Post.findById(cleanId).lean<any>();
		assert(clean?.status === PostStatus.Published && !clean?.moderationHold, "stays published with no hold");
		assert((await Report.countDocuments({ targetId: cleanId })) === 0, "files no report");

		// ── Flagged post is held ────────────────────────────────────────
		console.log("\n🔎 A post with a listed term");
		const badId = await post("Selling gear, dm for price. Also steroids for sale.");
		const bad = await Post.findById(badId).lean<any>();
		assert(bad?.status === PostStatus.Archived, "is taken out of the feed (archived)");
		assert(
			Array.isArray(bad?.moderationHold?.terms) &&
				bad.moderationHold.terms.includes("dm for price") &&
				bad.moderationHold.terms.includes("steroids for sale"),
			"records which terms were found",
		);
		assert(
			(await Post.countDocuments({ _id: badId, ...buildFeedFilter() })) === 0,
			"does not match the member feed query",
		);
		const report = await Report.findOne({ targetId: badId }).lean<any>();
		assert(report?.source === "auto" && report?.reporterId === null, "files an automatic report with no reporter");
		assert(report?.status === ReportStatus.Pending, "the report waits in the admin queue");
		assert(String(report?.reason).startsWith("Auto-flagged for review"), "the queue shows why it was flagged");
		const hiddenNotes = await waitFor(() => notesFor(authorId), (n) => n.length >= 1);
		assert(hiddenNotes[0]?.body === POST_HIDDEN_MESSAGE, "the author is told it was hidden for review");

		await holdPostIfSensitive(badId);
		assert((await Report.countDocuments({ targetId: badId })) === 1, "checking again files no second report");

		// ── Dismiss releases it ─────────────────────────────────────────
		console.log("\n🔎 Admin dismisses the report");
		const dismissed = await resolveReport(adminId, String(report._id), "dismiss", "false positive");
		assert(dismissed.ok, "dismiss succeeds");
		const released = await Post.findById(badId).lean<any>();
		assert(released?.status === PostStatus.Published && released?.moderationHold === null, "the post is published again");

		// ── Delete from the queue notifies removal ──────────────────────
		console.log("\n🔎 Admin deletes a flagged post from the queue");
		const bad2Id = await post("Join my crypto investment group, guaranteed returns");
		const report2 = await Report.findOne({ targetId: bad2Id }).lean<any>();
		const del = await resolveReport(adminId, String(report2._id), "delete_content", "scam");
		assert(del.ok, "delete succeeds");
		const deletedPost = await Post.findById(bad2Id).lean<any>();
		assert(deletedPost?.deletedAt instanceof Date, "the post is soft-deleted");
		const afterDelete = await waitFor(() => notesFor(authorId), (n) => n.some((x: any) => x.body === POST_REMOVED_MESSAGE));
		assert(afterDelete.some((x: any) => x.body === POST_REMOVED_MESSAGE), "the author is told it was removed");

		// ── Direct admin delete notifies too ────────────────────────────
		console.log("\n🔎 Admin deletes a post directly");
		const before = (await notesFor(authorId)).length;
		const plainId = await post("Leg day tomorrow, who's in?");
		assert(await adminDeletePost(adminId, plainId, "off-topic"), "admin delete succeeds");
		const afterDirect = await waitFor(() => notesFor(authorId), (n) => n.length > before);
		assert(afterDirect.length === before + 1 && afterDirect.at(-1)?.body === POST_REMOVED_MESSAGE, "the author gets one removal notice");

		// ── Editing a clean post into a flagged one ─────────────────────
		console.log("\n🔎 Editing adds a listed term");
		const editId = await post("Great session today");
		await editPost(editId, authorId, { body: "Great session today, whatsapp me for coaching" });
		const edited = await Post.findById(editId).lean<any>();
		assert(edited?.status === PostStatus.Archived, "the edited post is held");

		// ── Official posts are never held ───────────────────────────────
		console.log("\n🔎 Official posts");
		const official = await Post.create({
			authorId: new mongoose.Types.ObjectId(adminId),
			authorRole: "admin",
			content: "Self harm awareness week: talk to us, help is available.",
			visibility: PostVisibility.Public,
			status: PostStatus.Published,
			isOfficial: true,
		});
		createdPosts.push(String(official._id));
		const officialResult = await holdPostIfSensitive(String(official._id));
		assert(!officialResult.held, "an official post is left alone");

		console.log("\n✅ All sensitive post detection tests passed");
	} finally {
		await Notification.deleteMany({ userId: author._id });
		await Report.deleteMany({ targetId: { $in: createdPosts } });
		// The audit log is append-only through the model; tidy the local test
		// database through the raw collection instead.
		await ModerationAction.collection.deleteMany({ adminId: new mongoose.Types.ObjectId(adminId) });
		await PostVersion.collection.deleteMany({
			postId: { $in: createdPosts.map((id) => new mongoose.Types.ObjectId(id)) },
		});
		await Post.deleteMany({ _id: { $in: createdPosts } });
		await User.deleteMany({ _id: author._id });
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
