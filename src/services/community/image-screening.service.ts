import {
	DetectModerationLabelsCommand,
	RekognitionClient,
	type ModerationLabel,
} from "@aws-sdk/client-rekognition";
import { PostMediaKind } from "../../models/Enums";
import PostMedia from "../../models/PostMedia";

/**
 * Image screening for community posts (Phase 2 US-A-09, image half).
 *
 * Runs AWS Rekognition `DetectModerationLabels` on a post's images, straight
 * from S3 (the post stores each image's S3 key), and reports the moderation
 * labels that should hold the post for review. The caller
 * (sensitive-content.service) holds it exactly like a keyword hit.
 *
 * Off unless POST_IMAGE_SCREENING=1. Needs `rekognition:DetectModerationLabels`
 * for the API's AWS identity (plus the s3:GetObject it already has on the
 * bucket). Region: AWS_REGION (default ap-south-1), bucket: AWS_S3_BUCKET.
 *
 * Fitness photos are full of bare skin, so only clearly unacceptable
 * categories hold a post: explicit nudity and sexual content, graphic
 * violence or gore, self-harm, hate symbols, drug use, rude gestures.
 * "Suggestive" / "Swimwear or Underwear" never do. Override the list with
 * POST_IMAGE_BLOCK_LABELS (comma-separated Rekognition label names, matched
 * against the label or its parent) and the threshold with
 * POST_IMAGE_MIN_CONFIDENCE (default 80).
 *
 * Fail open: if Rekognition is unreachable or refuses (for example the IAM
 * permission is missing), the post is published as before and one line is
 * logged. Members can still report it, and keyword screening still applies.
 */

export const DEFAULT_BLOCK_LABELS: readonly string[] = [
	// v6 and v7 taxonomy names
	"Explicit Nudity",
	"Explicit",
	"Exposed Female Genitalia",
	"Exposed Male Genitalia",
	"Exposed Buttocks or Anus",
	"Exposed Female Nipple",
	"Explicit Sexual Activity",
	"Sexual Activity",
	"Sex Toys",
	"Graphic Violence",
	"Graphic Violence Or Gore",
	"Blood & Gore",
	"Visually Disturbing",
	"Self-Harm",
	"Self Injury",
	"Hate Symbols",
	"Nazi Party",
	"White Supremacy",
	"Extremist",
	"Drug Use",
	"Drug Paraphernalia",
	"Rude Gestures",
	"Middle Finger",
];

const MAX_IMAGES = 10;

export type ImageScreeningResult = {
	flagged: boolean;
	/** e.g. "Explicit Nudity (97%)" for each flagged label, de-duplicated. */
	labels: string[];
	/** Images actually screened. */
	screened: number;
	/** True when screening was skipped or failed (fail open). */
	skipped?: "disabled" | "no_images" | "error";
};

type Detector = (s3Key: string) => Promise<ModerationLabel[]>;

let client: RekognitionClient | null = null;
const defaultDetector: Detector = async (s3Key) => {
	if (!client) {
		const region = process.env.AWS_REGION?.trim() || "ap-south-1";
		const accessKeyId = process.env.AWS_ACCESS_KEY_ID?.trim();
		const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY?.trim();
		// Same identity as the S3 client: static keys when set, else the
		// default chain (the EC2 instance role).
		client = new RekognitionClient({
			region,
			...(accessKeyId && secretAccessKey
				? { credentials: { accessKeyId, secretAccessKey } }
				: {}),
		});
	}
	const out = await client.send(
		new DetectModerationLabelsCommand({
			Image: {
				S3Object: {
					Bucket: process.env.AWS_S3_BUCKET ?? "fitflix-storage",
					Name: s3Key.replace(/^\/+/, ""),
				},
			},
			MinConfidence: minConfidence(),
		}),
	);
	return out.ModerationLabels ?? [];
};
let detector: Detector = defaultDetector;

/** Test seam: replace the Rekognition call. */
export const __setModerationDetector = (d: Detector | null): void => {
	detector = d ?? defaultDetector;
};

export const isImageScreeningEnabled = (): boolean =>
	process.env.POST_IMAGE_SCREENING?.trim() === "1";

const minConfidence = (): number => {
	const n = Number(process.env.POST_IMAGE_MIN_CONFIDENCE);
	return Number.isFinite(n) && n >= 50 && n <= 100 ? n : 80;
};

export const blockLabels = (): Set<string> => {
	const custom = (process.env.POST_IMAGE_BLOCK_LABELS ?? "")
		.split(",")
		.map((s) => s.trim().toLowerCase())
		.filter(Boolean);
	return new Set(custom.length ? custom : DEFAULT_BLOCK_LABELS.map((l) => l.toLowerCase()));
};

/** The labels (from one image) that should hold a post. */
export function blockingLabels(labels: ModerationLabel[]): string[] {
	const block = blockLabels();
	const floor = minConfidence();
	const out: string[] = [];
	for (const l of labels) {
		const name = (l.Name ?? "").trim();
		const parent = (l.ParentName ?? "").trim();
		if ((l.Confidence ?? 0) < floor) continue;
		if (block.has(name.toLowerCase()) || (parent && block.has(parent.toLowerCase()))) {
			out.push(`${name || parent} (${Math.round(l.Confidence ?? 0)}%)`);
		}
	}
	return out;
}

/** Screen a post's images. Never throws. */
export async function screenPostImages(postId: string): Promise<ImageScreeningResult> {
	if (!isImageScreeningEnabled()) return { flagged: false, labels: [], screened: 0, skipped: "disabled" };
	try {
		const images = await PostMedia.find({ postId, kind: PostMediaKind.Image })
			.select("url")
			.sort({ position: 1 })
			.limit(MAX_IMAGES)
			.lean<{ url: string }[]>();
		if (images.length === 0) return { flagged: false, labels: [], screened: 0, skipped: "no_images" };
		const results = await Promise.all(images.map((m) => detector(m.url)));
		const labels = [...new Set(results.flatMap(blockingLabels))];
		return { flagged: labels.length > 0, labels, screened: images.length };
	} catch (err) {
		console.error(
			`[image-screening] post ${postId} not screened: ${(err as Error)?.name ?? "Error"}: ${(err as Error)?.message ?? err}`,
		);
		return { flagged: false, labels: [], screened: 0, skipped: "error" };
	}
}
