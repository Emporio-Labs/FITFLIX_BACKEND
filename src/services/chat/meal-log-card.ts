import mongoose from "mongoose";
import NutritionMealLog from "../../models/nutrition-meal-log.model";

/**
 * The `meal_log` chat card (Phase 2 US-TN-09): a member shares one of their
 * logged meals with their trainer or nutritionist, who sees a preview card
 * (meal, date, foods, macros) in the thread.
 *
 * The client sends only `{ mealLogId }`. The card is built here from the
 * sender's own meal log, so a member can't share someone else's log or
 * forge the numbers, and the card stays as it was when shared (a snapshot).
 */

export type MealLogCardItem = {
	name: string;
	quantityG: number;
	caloriesKcal: number;
	proteinG: number;
	carbsG: number;
	fatG: number;
};

export type MealLogCard = {
	mealLogId: string;
	date: string | null; // YYYY-MM-DD
	mealType: string | null; // Breakfast, Lunch, …
	status: string;
	consumedAt: string | null;
	items: MealLogCardItem[];
	itemCount: number;
	totals: { caloriesKcal: number; proteinG: number; carbsG: number; fatG: number };
	notes: string;
	photoCount: number;
};

export class MealLogCardError extends Error {
	constructor(
		public readonly status: 400 | 403 | 404,
		message: string,
	) {
		super(message);
		this.name = "MealLogCardError";
	}
}

const MAX_ITEMS = 12;
const round = (n: unknown) => Math.round((Number(n) || 0) * 10) / 10;

type LoggedItem = {
	foodName?: string;
	quantityG?: number;
	caloriesKcal?: number;
	proteinG?: number;
	carbsG?: number;
	fatG?: number;
};

/** Build the card for `sender` from `payload.mealLogId`. Only members share meal logs. */
export async function buildMealLogCard(
	sender: { id: string; role: string },
	payload: Record<string, unknown> | undefined,
): Promise<MealLogCard> {
	if (sender.role !== "client") {
		throw new MealLogCardError(403, "Only members can share a meal log");
	}
	const id = typeof payload?.mealLogId === "string" ? payload.mealLogId.trim() : "";
	if (!mongoose.Types.ObjectId.isValid(id)) {
		throw new MealLogCardError(400, "payload.mealLogId is required");
	}
	const log = await NutritionMealLog.findOne({ _id: id, userId: sender.id })
		.select("logDate mealType status consumedAt items totals notes photoUrls")
		.lean<{
			_id: unknown;
			logDate?: Date;
			mealType?: string | null;
			status?: string;
			consumedAt?: Date;
			items?: LoggedItem[];
			totals?: Record<string, number>;
			notes?: string;
			photoUrls?: string[];
		} | null>();
	if (!log) throw new MealLogCardError(404, "Meal log not found");

	const items = (log.items ?? []).map((i) => ({
		name: String(i.foodName ?? "").slice(0, 80),
		quantityG: round(i.quantityG),
		caloriesKcal: round(i.caloriesKcal),
		proteinG: round(i.proteinG),
		carbsG: round(i.carbsG),
		fatG: round(i.fatG),
	}));
	const t = log.totals ?? {};
	// Old logs may have no totals stored; add the items up instead.
	const sum = (k: keyof MealLogCardItem) => round(items.reduce((s, i) => s + Number(i[k]), 0));
	const has = (k: string) => typeof t[k] === "number" && t[k] > 0;
	return {
		mealLogId: String(log._id),
		date: log.logDate ? new Date(log.logDate).toISOString().slice(0, 10) : null,
		mealType: log.mealType ?? null,
		status: String(log.status ?? "logged"),
		consumedAt: log.consumedAt ? new Date(log.consumedAt).toISOString() : null,
		items: items.slice(0, MAX_ITEMS),
		itemCount: items.length,
		totals: {
			caloriesKcal: has("caloriesKcal") ? round(t.caloriesKcal) : sum("caloriesKcal"),
			proteinG: has("proteinG") ? round(t.proteinG) : sum("proteinG"),
			carbsG: has("carbsG") ? round(t.carbsG) : sum("carbsG"),
			fatG: has("fatG") ? round(t.fatG) : sum("fatG"),
		},
		notes: String(log.notes ?? "").slice(0, 280),
		photoCount: (log.photoUrls ?? []).length,
	};
}
