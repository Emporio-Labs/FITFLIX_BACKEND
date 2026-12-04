import mongoose from "mongoose";
import { applyIdTransform } from "../utils/mongoose-serialization";
import { CommunityRole, PostStatus, PostVisibility } from "./Enums";

const postSchema = new mongoose.Schema(
	{
		authorId: {
			type: mongoose.Schema.Types.ObjectId,
			ref: "User",
			required: true,
		},
		title: { type: String, default: "", maxlength: 120 },
		content: { type: String, default: "" },
		/** Optional long-form companion to `content`. Returned in full on the
		 * detail endpoint; truncated with a `descriptionHasMore` flag on the
		 * feed. Never sent to non-members for members_only posts. */
		description: { type: String, default: "" },
		// Community role of the author at post time (insider | trainer | admin),
		// snapshotted so the feed can render Trainer/Admin badges and resolve the
		// author's name from the correct collection without a per-request guess.
		authorRole: { type: String, default: CommunityRole.Insider },
		visibility: {
			type: String,
			enum: Object.values(PostVisibility),
			default: PostVisibility.Public,
			required: true,
		},
		status: {
			type: String,
			enum: Object.values(PostStatus),
			default: PostStatus.Draft,
			required: true,
		},
		isOfficial: { type: Boolean, default: false },
		// Marks demo/seed content so it can be listed and removed before prod.
		isSeed: { type: Boolean, default: false },
		// Set on the first content edit; drives the public `edited` response flag.
		editedAt: { type: Date, default: null },
		pinnedAt: { type: Date, default: null },
		scheduledAt: { type: Date, default: null },
		// Self-reference: a repost points at the post it re-shares. NULL for originals.
		repostOfId: {
			type: mongoose.Schema.Types.ObjectId,
			ref: "Post",
			default: null,
		},
		// Soft delete only — posts are NEVER hard deleted.
		deletedAt: { type: Date, default: null },
		// Set while a post is held for review by sensitive-content detection
		// (status is then `archived`). Cleared when an admin releases it.
		moderationHold: {
			type: new mongoose.Schema(
				{
					heldAt: { type: Date, required: true },
					terms: { type: [String], default: [] },
					source: { type: String, default: "auto_keyword" },
				},
				{ _id: false },
			),
			default: null,
		},
		// Denormalized counters (maintained by the app, not authoritative).
		likeCount: { type: Number, default: 0, min: 0 },
		commentCount: { type: Number, default: 0, min: 0 },
		shareCount: { type: Number, default: 0, min: 0 },
		repostCount: { type: Number, default: 0, min: 0 },
	},
	{ timestamps: true },
);

// Feed pagination: newest-first, tie-broken by id.
postSchema.index({ createdAt: -1, _id: -1 });
postSchema.index({ authorId: 1 });
postSchema.index({ deletedAt: 1 });
// Profile pagination: one author's posts, newest-first, tie-broken by id.
postSchema.index({ authorId: 1, createdAt: -1, _id: -1 });
// Search. Without this, every query is an unanchored case-insensitive regex —
// a full collection scan that is invisible at a few hundred posts and fatal at
// a few hundred thousand. Mongo permits exactly one text index per collection,
// so this is the only one that may exist here.
postSchema.index({ content: "text" });

applyIdTransform(postSchema);

export type PostDocument = mongoose.InferSchemaType<typeof postSchema>;

const Post =
	(mongoose.models.Post as mongoose.Model<PostDocument>) ||
	mongoose.model<PostDocument>("Post", postSchema);

export default Post;
