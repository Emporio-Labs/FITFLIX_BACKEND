/**
 * Checks (and with --apply, builds) the two unique indexes that stop
 * double-booking:
 *
 *   unifiedbookings  uniq_active_expert_slot      one active booking per expert per start time
 *   bookings         uniq_active_member_session   one live booking per member per class session
 *
 *   bun run check:booking-indexes              # read-only report, exits 1 if anything is missing
 *   bun run check:booking-indexes -- --apply   # build missing indexes (refuses if duplicates exist)
 *
 * Why it exists: the API builds indexes itself at startup (Mongoose autoIndex),
 * but a failed build is silent. The expert index was declared for months with a
 * filter MongoDB rejects, and never existed in production. Run this after a
 * deploy to see the guard is really there.
 *
 * Duplicates must be resolved before an index can be built. The report lists
 * them (ids only, no personal data). Cancel the extra rows from the desk, then
 * run again.
 */
import { config } from "dotenv";
import mongoose from "mongoose";
import { BOOKING_MEMBER_SESSION_INDEX } from "../src/models/Bookings";
import { UNIFIED_BOOKING_EXPERT_SLOT_INDEX } from "../src/models/UnifiedBooking";

config();

const apply = process.argv.slice(2).includes("--apply");

type Spec = {
	collection: string;
	name: string;
	key: Record<string, number>;
	partialFilterExpression: Record<string, unknown>;
};

const SPECS: Spec[] = [
	{ collection: "unifiedbookings", ...UNIFIED_BOOKING_EXPERT_SLOT_INDEX } as unknown as Spec,
	{ collection: "bookings", ...BOOKING_MEMBER_SESSION_INDEX } as unknown as Spec,
];

async function main() {
	const url = process.env.MONGODB_URL;
	if (!url) {
		console.error("MONGODB_URL is not set.");
		process.exit(1);
	}
	// Don't let Mongoose build anything on its own; this script decides.
	await mongoose.connect(url, { autoCreate: false, autoIndex: false });
	const db = mongoose.connection.db;
	if (!db) throw new Error("not connected");

	let problems = 0;
	for (const spec of SPECS) {
		const coll = db.collection(spec.collection);
		const existing = (await coll.indexes()).find((i) => i.name === spec.name);
		const groupId = Object.fromEntries(Object.keys(spec.key).map((k) => [k, `$${k}`]));
		const duplicates = await coll
			.aggregate<{ _id: Record<string, unknown>; ids: unknown[]; n: number }>([
				{ $match: spec.partialFilterExpression },
				{ $group: { _id: groupId, ids: { $push: "$_id" }, n: { $sum: 1 } } },
				{ $match: { n: { $gt: 1 } } },
				{ $limit: 50 },
			])
			.toArray();

		const label = `${spec.collection}.${spec.name}`;
		if (existing?.unique) {
			console.log(`✅ ${label}: present`);
		} else {
			problems++;
			console.log(`❌ ${label}: ${existing ? "present but NOT unique" : "missing"}`);
		}
		if (duplicates.length) {
			problems++;
			console.log(`   ${duplicates.length} duplicate group(s) block the index:`);
			for (const d of duplicates)
				console.log(`   - ${JSON.stringify(d._id)} → ids ${d.ids.map(String).join(", ")}`);
		}

		if (apply && !existing && duplicates.length === 0) {
			await coll.createIndex(spec.key, {
				name: spec.name,
				unique: true,
				partialFilterExpression: spec.partialFilterExpression,
			});
			console.log(`   built ${label}`);
			problems--;
		} else if (apply && duplicates.length) {
			console.log(`   not built: resolve the duplicates above first`);
		}
	}

	await mongoose.disconnect();
	process.exit(problems > 0 ? 1 : 0);
}

main().catch(async (err) => {
	console.error(err);
	await mongoose.disconnect().catch(() => undefined);
	process.exit(1);
});
