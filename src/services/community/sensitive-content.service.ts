import mongoose from "mongoose";
import { NotificationChannel, NotificationKind, PostStatus, ReportTargetType } from "../../models/Enums";
import Post from "../../models/Post";
import Report from "../../models/Report";
import { notify } from "../notification.service";
import { screenPostImages } from "./image-screening.service";

/**
 * Sensitive post detection (Phase 2 US-A-09).
 *
 * A member's post whose text contains a listed term is held for review:
 * taken out of every feed (status `archived`, with the reason kept in
 * `moderationHold`), filed in the existing admin report queue as an
 * automatic report, and its author is told. An admin who dismisses that
 * report releases the post; "delete content" removes it for good.
 *
 * Images: with POST_IMAGE_SCREENING=1, a post whose images AWS Rekognition
 * labels as clearly unacceptable is held the same way (source
 * `auto_image`); see image-screening.service.ts.
 *
 * The list is deliberately conservative for a fitness community: words like
 * "kill" or "shot" appear in ordinary workout talk, so only terms with no
 * everyday gym meaning are listed. Clubs can add their own terms with the
 * comma-separated COMMUNITY_SENSITIVE_TERMS environment variable.
 */
export const DEFAULT_SENSITIVE_TERMS: readonly string[] = [
	// Abuse and profanity (English)
	"fuck", "fucking", "fucker", "motherfucker", "bitch", "bastard", "asshole",
	"slut", "whore", "cunt", "pussy",
	// Abuse (Hindi / Telugu, as commonly typed in English letters)
	"madarchod", "behenchod", "bhenchod", "chutiya", "chutiye", "gandu",
	"bhosdike", "randi", "lanja", "dengey",
	// Sexual content
	"porn", "nude", "nudes", "xxx", "sex chat", "onlyfans",
	// Self-harm
	"kill myself", "suicide", "want to die", "self harm", "cut myself",
	// Drugs and selling steroids
	"cocaine", "heroin", "mdma", "meth", "buy steroids", "steroids for sale",
	// Scams and spam
	"whatsapp me", "dm for price", "earn money fast", "crypto investment",
	"guaranteed returns", "loan offer",
];

/** Notification text from the Phase 2 push list (event 5). */
export const POST_HIDDEN_MESSAGE =
	"Your post has been reviewed and temporarily hidden by a moderator.";
export const POST_REMOVED_MESSAGE =
	"Your post was removed by a moderator for breaking the community guidelines.";

const LEET: Record<string, string> = {
	"@": "a", "4": "a", "$": "s", "5": "s", "0": "o", "1": "i", "!": "i",
	"3": "e", "7": "t",
};

/** Lower-case, undo common character swaps (f*ck stays as is), squash spaces. */
export function normalizeForScan(text: string): string {
	return text
		.toLowerCase()
		.replace(/[@4$50!137]/g, (c) => LEET[c] ?? c)
		.replace(/\s+/g, " ");
}

export function sensitiveTerms(): string[] {
	const extra = (process.env.COMMUNITY_SENSITIVE_TERMS ?? "")
		.split(",")
		.map((t) => t.trim().toLowerCase())
		.filter(Boolean);
	return [...new Set([...DEFAULT_SENSITIVE_TERMS, ...extra])];
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Listed terms found in the texts, matched as whole words or phrases. */
export function findSensitiveTerms(...texts: Array<string | null | undefined>): string[] {
	const haystack = normalizeForScan(texts.filter(Boolean).join(" \n "));
	if (!haystack.trim()) return [];
	const found: string[] = [];
	for (const term of sensitiveTerms()) {
		const pattern = escape(normalizeForScan(term)).replace(/ /g, "\\s+");
		if (new RegExp(`(^|[^a-z])${pattern}([^a-z]|$)`).test(haystack)) {
			found.push(term);
		}
	}
	return found;
}

type HoldablePost = {
	_id: mongoose.Types.ObjectId;
	authorId?: mongoose.Types.ObjectId;
	title?: string;
	content?: string;
	description?: string;
	status?: string;
	isOfficial?: boolean;
	deletedAt?: Date | null;
};

/**
 * Scan a post and hold it for review if it contains a listed term. Safe to
 * call after every create and edit: official posts, unpublished posts and
 * posts already held are left alone. Never throws.
 */
export async function holdPostIfSensitive(
	postId: string,
	options: { screenImages?: boolean } = {},
): Promise<{ held: boolean; terms: string[]; source?: "auto_keyword" | "auto_image" }> {
	try {
		const post = await Post.findById(postId)
			.select("authorId title content description status isOfficial deletedAt")
			.lean<HoldablePost | null>();
		if (!post || post.isOfficial || post.deletedAt || post.status !== PostStatus.Published) {
			return { held: false, terms: [] };
		}
		let terms = findSensitiveTerms(post.title, post.content, post.description);
		let source: "auto_keyword" | "auto_image" = "auto_keyword";
		let reason = `Auto-flagged for review: contains ${terms.map((t) => `"${t}"`).join(", ")}`;
		// Images are screened on create, and on an edit that changes them
		// (each screen is a paid Rekognition call per image).
		if (terms.length === 0 && options.screenImages !== false) {
			const images = await screenPostImages(String(post._id));
			if (images.flagged) {
				terms = images.labels.map((l) => `image: ${l}`);
				source = "auto_image";
				reason = `Auto-flagged for review: an image looks like ${images.labels.join(", ")}`;
			}
		}
		if (terms.length === 0) return { held: false, terms };

		const updated = await Post.updateOne(
			{ _id: post._id, status: PostStatus.Published, deletedAt: null },
			{
				$set: {
					status: PostStatus.Archived,
					moderationHold: { heldAt: new Date(), terms, source },
				},
			},
		);
		if (updated.modifiedCount === 0) return { held: false, terms };

		try {
			await Report.create({
				reporterId: null,
				source: "auto",
				targetType: ReportTargetType.Post,
				targetId: post._id,
				reason,
				note: "Hidden from the feed until reviewed. Dismiss to publish it again; delete to remove it.",
			});
		} catch (err: any) {
			// An open automatic report for this post already exists.
			if (err?.code !== 11000) throw err;
		}

		if (post.authorId) {
			await notifyAuthor(String(post.authorId), String(post._id), POST_HIDDEN_MESSAGE);
		}
		return { held: true, terms, source };
	} catch (err) {
		console.error("[sensitive-content] hold failed", err);
		return { held: false, terms: [] };
	}
}

/**
 * Put a held post back in the feed (an admin dismissed its report). Only a
 * post that is actually on hold and not deleted is released.
 */
export async function releaseHeldPost(postId: string | mongoose.Types.ObjectId): Promise<boolean> {
	const res = await Post.updateOne(
		{ _id: postId, status: PostStatus.Archived, moderationHold: { $ne: null }, deletedAt: null },
		{ $set: { status: PostStatus.Published, moderationHold: null } },
	);
	return res.modifiedCount > 0;
}

/** In-app + push to the author. Never throws. */
export async function notifyAuthor(authorId: string, postId: string, body: string): Promise<void> {
	try {
		await notify({
			userId: authorId,
			kind: NotificationKind.CommunityPostModerated,
			title: "Community post update",
			body,
			data: { postId },
			channels: [NotificationChannel.InApp, NotificationChannel.Push],
		});
	} catch (err) {
		console.error("[sensitive-content] author notification failed", err);
	}
}
