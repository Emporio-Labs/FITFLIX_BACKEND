import "dotenv/config";
import mongoose from "mongoose";
import User from "../src/models/User";
import { extractLast10Digits } from "../src/utils/phone";

/**
 * Generic read-only audit script to inspect any duplicate normalized 10-digit
 * phone numbers across the configured MONGODB_URL before tightening DB indexes.
 *
 * Usage: bun run scripts/audit-duplicate-phones.ts
 */
async function main() {
	const mongoUrl = process.env.MONGODB_URL?.trim();
	if (!mongoUrl) {
		console.error("MONGODB_URL is required");
		process.exit(1);
	}

	await mongoose.connect(mongoUrl);
	const users = await User.find({})
		.select("_id username email phone firebaseUid isActive createdAt")
		.lean();

	const buckets = new Map<string, typeof users>();
	for (const user of users) {
		const last10 = extractLast10Digits(user.phone);
		if (!last10) continue;
		const group = buckets.get(last10) ?? [];
		group.push(user);
		buckets.set(last10, group);
	}

	const duplicates = [...buckets.entries()].filter(
		([, group]) => group.length > 1,
	);

	console.log(`Scanned ${users.length} users.`);
	console.log(`Duplicate 10-digit phone groups: ${duplicates.length}`);

	for (const [digits, group] of duplicates) {
		console.log(`\nPhone suffix ${digits} (${group.length} accounts):`);
		for (const doc of group) {
			console.log(
				`  - id=${doc._id} username=${doc.username} email=${doc.email ?? "-"} phone=${doc.phone} hasFirebaseUid=${Boolean(doc.firebaseUid)} active=${doc.isActive}`,
			);
		}
	}

	await mongoose.disconnect();
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
