/**
 * Community post image screening (Phase 2 US-A-09, images): AWS Rekognition
 * DetectModerationLabels on a post's images holds the post for review like a
 * keyword hit. Rekognition is replaced by a fake here; the real call is
 * exercised on the server once POST_IMAGE_SCREENING=1 and the IAM permission
 * are in place.
 *
 *   MONGODB_URL=mongodb://127.0.0.1:27018/imagescreen?replicaSet=rs0 bun run test:post-image-screening
 */
import type { ModerationLabel } from "@aws-sdk/client-rekognition";
import mongoose from "mongoose";
import { Gender, PostStatus, PostVisibility, UserStatus } from "../src/models/Enums";
import Post from "../src/models/Post";
import PostMedia from "../src/models/PostMedia";
import PostVersion from "../src/models/PostVersion";
import Report from "../src/models/Report";
import User from "../src/models/User";
import {
	__setModerationDetector,
	blockingLabels,
	screenPostImages,
} from "../src/services/community/image-screening.service";
import { createPost, editPost } from "../src/services/community/post.service";
import { assert } from "./test-helpers";

const mongoUri = process.env.MONGODB_URL || process.env.MONGODB_URI || "";

async function run() {
	console.log("\n🧪 Post image screening (A-09)");
	if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(mongoUri)) {
		throw new Error(`Refusing to run against a non-local database: ${mongoUri}`);
	}
	if (mongoose.connection.readyState === 0) await mongoose.connect(mongoUri);

	// The fake Rekognition: keys containing "nsfw" come back as explicit,
	// "beach" as swimwear (allowed), "boom" throws (service down).
	const calls: string[] = [];
	__setModerationDetector(async (key): Promise<ModerationLabel[]> => {
		calls.push(key);
		if (key.includes("boom")) throw Object.assign(new Error("not authorized"), { name: "AccessDeniedException" });
		if (key.includes("nsfw")) return [{ Name: "Explicit Nudity", ParentName: "", Confidence: 97.2 }, { Name: "Nudity", ParentName: "Explicit Nudity", Confidence: 96 }];
		if (key.includes("beach")) return [{ Name: "Swimwear or Underwear", ParentName: "", Confidence: 99 }, { Name: "Suggestive", ParentName: "", Confidence: 91 }];
		if (key.includes("faint")) return [{ Name: "Explicit Nudity", ParentName: "", Confidence: 62 }];
		return [];
	});

	const tag = `PIS_${Date.now()}`;
	const author = await User.create({
		username: `${tag} Author`,
		phone: `+9193${String(Date.now()).slice(-8)}`,
		gender: Gender.Female,
		age: 27,
		role: "user",
		status: UserStatus.Active,
		isActive: true,
	});
	const authorId = String(author._id);
	const posts: string[] = [];
	const post = async (keys: string[], body = "Leg day done") => {
		const p: any = await createPost(
			{
				authorId,
				authorRole: "insider",
				body,
				visibility: PostVisibility.Public,
				images: keys.map((url, i) => ({ url, position: i })),
			},
			authorId,
		);
		const id = String(p?.id ?? p?._id);
		posts.push(id);
		return id;
	};

	try {
		console.log("\n🔎 Label rules");
		assert(blockingLabels([{ Name: "Explicit Nudity", Confidence: 95 }]).length === 1, "explicit nudity blocks");
		assert(blockingLabels([{ Name: "Graphic Violence Or Gore", ParentName: "Violence", Confidence: 90 }]).length === 1, "gore blocks");
		assert(blockingLabels([{ Name: "Swimwear or Underwear", Confidence: 99 }, { Name: "Suggestive", Confidence: 99 }]).length === 0, "gym/beach photos (swimwear, suggestive) don't");
		assert(blockingLabels([{ Name: "Exposed Male Genitalia", ParentName: "Explicit Nudity", Confidence: 88 }]).length === 1, "a child label under a blocked parent blocks");
		assert(blockingLabels([{ Name: "Explicit Nudity", Confidence: 62 }]).length === 0, "below the 80% floor doesn't");

		console.log("\n🔎 Off by default");
		delete process.env.POST_IMAGE_SCREENING;
		const offId = await post([`community/${tag}/nsfw-1.jpg`]);
		assert((await Post.findById(offId).lean<any>())?.status === PostStatus.Published, "POST_IMAGE_SCREENING unset → published, Rekognition never called");
		assert(calls.length === 0, "no Rekognition calls");

		process.env.POST_IMAGE_SCREENING = "1";
		console.log("\n🔎 Create");
		const cleanId = await post([`community/${tag}/squat.jpg`, `community/${tag}/beach.jpg`]);
		assert((await Post.findById(cleanId).lean<any>())?.status === PostStatus.Published, "clean + swimwear images → published");
		assert(calls.includes(`community/${tag}/squat.jpg`) && calls.includes(`community/${tag}/beach.jpg`), "every image is screened by its S3 key");

		const badId = await post([`community/${tag}/squat2.jpg`, `community/${tag}/nsfw-2.jpg`]);
		const bad = await Post.findById(badId).lean<any>();
		assert(bad?.status === PostStatus.Archived, "an explicit image → held (archived)");
		assert(bad?.moderationHold?.source === "auto_image", "hold source is auto_image");
		assert(bad?.moderationHold?.terms?.some((t: string) => t.startsWith("image: Explicit Nudity")), "the hold names the label");
		const report = await Report.findOne({ targetId: bad?._id, source: "auto" }).lean<any>();
		assert(Boolean(report?.reason?.includes("an image looks like Explicit Nudity")), "an automatic report lands in the admin queue");

		const faintId = await post([`community/${tag}/faint.jpg`]);
		assert((await Post.findById(faintId).lean<any>())?.status === PostStatus.Published, "a low-confidence label doesn't hold");

		const kwId = await post([`community/${tag}/nsfw-3.jpg`], "dm for price on supplements");
		const kw = await Post.findById(kwId).lean<any>();
		assert(kw?.moderationHold?.source === "auto_keyword", "a keyword hit is held as keyword (images not needed)");

		console.log("\n🔎 Edit");
		const before = calls.length;
		await editPost(cleanId, authorId, { body: "Leg day done, 100kg squat" });
		assert(calls.length === before, "a text-only edit doesn't re-screen images (no extra cost)");
		await editPost(cleanId, authorId, { images: [{ url: `community/${tag}/nsfw-4.jpg`, position: 0 }] });
		assert((await Post.findById(cleanId).lean<any>())?.status === PostStatus.Archived, "an edit that adds an explicit image → held");

		console.log("\n🔎 Fail open");
		const downId = await post([`community/${tag}/boom.jpg`]);
		assert((await Post.findById(downId).lean<any>())?.status === PostStatus.Published, "Rekognition down / no permission → post still published");
		const res = await screenPostImages(downId);
		assert(res.skipped === "error" && !res.flagged, "screenPostImages reports the error instead of throwing");

		console.log("\n🎉 Post image screening: all checks passed");
	} finally {
		__setModerationDetector(null);
		delete process.env.POST_IMAGE_SCREENING;
		const ids = posts.map((p) => new mongoose.Types.ObjectId(p));
		await Report.collection.deleteMany({ targetId: { $in: ids } });
		await PostMedia.collection.deleteMany({ postId: { $in: ids } });
		await PostVersion.collection.deleteMany({ postId: { $in: ids } });
		await Post.collection.deleteMany({ _id: { $in: ids } });
		await User.collection.deleteMany({ _id: author._id });
		await mongoose.disconnect();
	}
}

run()
	.then(() => process.exit(0))
	.catch((err) => {
		console.error(err);
		process.exit(1);
	});
