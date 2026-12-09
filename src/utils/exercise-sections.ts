import { ExerciseSection } from "../models/Enums";

/**
 * Which workout sections an exercise belongs in.
 *
 * The member app's Warm-up and Stretching pickers list only exercises tagged
 * with that section, so an exercise tagged "workout" alone is invisible
 * there — that is how band warm-ups went missing. Every exercise keeps
 * "workout"; these rules add the other sections it also fits.
 *
 * Shared by scripts/seed-exercises-from-free-db.ts (new rows) and
 * scripts/backfill-exercise-sections.ts (rows seeded before these rules).
 */

/** Resistance bands: activation and light pre-load → also a warm-up. */
export const isBandEquipment = (equipment: string | null | undefined) =>
	/\bbands?\b/i.test(equipment ?? "");

/**
 * Sections for a free-exercise-db row, from its `category` and equipment.
 *   stretching (static/dynamic stretches, foam-roll SMR, mobility)
 *              → stretching + warmup
 *   cardio     (jumping jacks, rope jumping, bikes, treadmill) → warmup
 */
export function sectionsForExercise(input: {
	category?: string | null;
	equipment?: string | null;
}): ExerciseSection[] {
	const sections = new Set<ExerciseSection>([ExerciseSection.Workout]);
	const category = (input.category ?? "").trim().toLowerCase();
	if (category === "stretching") {
		sections.add(ExerciseSection.Stretching);
		sections.add(ExerciseSection.Warmup);
	}
	if (category === "cardio") sections.add(ExerciseSection.Warmup);
	if (isBandEquipment(input.equipment)) sections.add(ExerciseSection.Warmup);
	return [...sections];
}
