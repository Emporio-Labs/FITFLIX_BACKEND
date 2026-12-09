import { config } from "dotenv";
import mongoose from "mongoose";
import type { ExerciseSection } from "../src/models/Enums";
import Exercise from "../src/models/Exercise";
import connectDB from "../src/utils/db";
import {
	isBandEquipment,
	sectionsForExercise,
} from "../src/utils/exercise-sections";

config();

/**
 * Adds the warm-up / stretching sections that existing exercises are missing,
 * using the same rules as new imports (src/utils/exercise-sections.ts):
 *   - system rows from free-exercise-db: by the source's `category`
 *     (stretching → stretching + warmup, cardio → warmup)
 *   - any row (system or trainer-made) with band equipment → warmup
 *
 * Only ADDS sections ($addToSet) — never removes one, so a tag a trainer set
 * by hand survives. Safe to re-run.
 *
 * Defaults to a DRY RUN. Pass --commit to write.
 *   bun run scripts/backfill-exercise-sections.ts
 *   bun run scripts/backfill-exercise-sections.ts --commit
 */
const SOURCE_JSON =
	"https://raw.githubusercontent.com/yuhonas/free-exercise-db/main/dist/exercises.json";

async function main() {
	const commit = process.argv.includes("--commit");

	const res = await fetch(SOURCE_JSON);
	if (!res.ok) throw new Error(`Fetch ${SOURCE_JSON} failed: ${res.status}`);
	const source = (await res.json()) as Array<{
		name: string;
		category: string;
		equipment: string | null;
	}>;
	// Seeded names are truncated to 100 chars — match on the same key.
	const categoryByName = new Map(
		source.map((s) => [s.name.slice(0, 100).toLowerCase(), s.category]),
	);

	await connectDB();
	console.log(
		commit
			? "Exercise section backfill — COMMITTING changes\n"
			: "Exercise section backfill — DRY RUN (nothing will be written)\n",
	);

	const rows = await Exercise.find({ isDeleted: { $ne: true } })
		.select({ name: 1, equipment: 1, sectionTypes: 1, isSystem: 1 })
		.sort({ name: 1 })
		.lean();

	const changes: Array<{
		_id: mongoose.Types.ObjectId;
		name: string;
		add: ExerciseSection[];
		current: string[];
	}> = [];
	for (const r of rows) {
		const category = r.isSystem
			? categoryByName.get(String(r.name).toLowerCase())
			: undefined;
		if (!category && !isBandEquipment(r.equipment)) continue;
		const wanted = sectionsForExercise({ category, equipment: r.equipment })
			// Never add "workout" here: a warm-up/stretch-only row was tagged
			// that way on purpose.
			.filter((s) => s !== "workout");
		const current = (r.sectionTypes ?? []) as string[];
		const add = wanted.filter((s) => !current.includes(s));
		if (add.length > 0) {
			changes.push({ _id: r._id, name: String(r.name), add, current });
		}
	}

	const count = (s: string) => changes.filter((c) => c.add.includes(s as ExerciseSection)).length;
	console.log(`Live exercises scanned : ${rows.length}`);
	console.log(`Exercises to update    : ${changes.length}`);
	console.log(`  + warmup             : ${count("warmup")}`);
	console.log(`  + stretching         : ${count("stretching")}\n`);
	for (const c of changes) {
		console.log(`  - ${c.name}  [${c.current.join(", ")}] + ${c.add.join(", ")}`);
	}

	if (changes.length > 0) {
		if (commit) {
			const result = await Exercise.bulkWrite(
				changes.map((c) => ({
					updateOne: {
						filter: { _id: c._id },
						update: { $addToSet: { sectionTypes: { $each: c.add } } },
					},
				})),
			);
			console.log(`\nUpdated ${result.modifiedCount} exercises.`);
		} else {
			console.log("\nRe-run with --commit to apply.");
		}
	}

	await mongoose.disconnect();
}

main().catch(async (error) => {
	console.error("Backfill failed:", error);
	await mongoose.disconnect().catch(() => {});
	process.exit(1);
});
