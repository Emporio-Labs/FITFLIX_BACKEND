/**
 * Pure unit tests for lead-member sync classification edge cases.
 * Requires NO MongoDB connection — safe to run anywhere:
 *   bun run test:lead-alert-member-sync-unit
 */
import { isExistingMemberNewEnquiry } from "../src/utils/lead-member-sync";

function assert(condition: boolean, message: string) {
	if (!condition) {
		console.error(`  ❌ FAILED: ${message}`);
		throw new Error(message);
	}
	console.log(`  ✅ ${message}`);
}

function runUnitTests() {
	console.log("\n🧪 Lead-Member Sync — Pure Classification Edge Cases");

	const start = new Date("2026-12-13T10:00:00.000Z");
	const before1ms = new Date(start.getTime() - 1);
	const after1ms = new Date(start.getTime() + 1);
	const tenDaysBefore = new Date("2026-12-03T10:00:00.000Z");
	const nineDaysAfter = new Date("2026-12-22T10:00:00.000Z");

	// Boundary checks around membershipStartDate
	assert(
		isExistingMemberNewEnquiry({ tags: [], createdAt: before1ms }, { startDate: start }) === false,
		"1ms before startDate (no tag) → stale pre-purchase",
	);
	assert(
		isExistingMemberNewEnquiry({ tags: [], createdAt: start }, { startDate: start }) === false,
		"Exact same ms as startDate (no tag) → stale pre-purchase",
	);
	assert(
		isExistingMemberNewEnquiry({ tags: [], createdAt: after1ms }, { startDate: start }) === true,
		"1ms after startDate (no tag) → new enquiry",
	);
	assert(
		isExistingMemberNewEnquiry({ tags: [], createdAt: tenDaysBefore }, { startDate: start }) === false,
		"10 days before startDate (Nikhil case) → stale pre-purchase",
	);
	assert(
		isExistingMemberNewEnquiry({ tags: [], createdAt: nineDaysAfter }, { startDate: start }) === true,
		"9 days after startDate → new enquiry",
	);

	// Tag precedence checks
	assert(
		isExistingMemberNewEnquiry(
			{ tags: ["existing-member"], createdAt: tenDaysBefore },
			{ startDate: start },
		) === true,
		"existing-member tag overrides pre-purchase createdAt",
	);
	assert(
		isExistingMemberNewEnquiry(
			{ tags: ["callback", "existing-member", "hot"], createdAt: null },
			{ startDate: start },
		) === true,
		"existing-member tag among multiple tags with null createdAt → new enquiry",
	);
	assert(
		isExistingMemberNewEnquiry(
			{ tags: ["callback", "repeat-enquiry", "app-signup"], createdAt: tenDaysBefore },
			{ startDate: start },
		) === false,
		"Non-existing-member tags do NOT override pre-purchase createdAt",
	);

	// String vs Date inputs
	assert(
		isExistingMemberNewEnquiry(
			{ tags: [], createdAt: nineDaysAfter.toISOString() },
			{ startDate: start.toISOString() },
		) === true,
		"ISO string dates after startDate → new enquiry",
	);
	assert(
		isExistingMemberNewEnquiry(
			{ tags: [], createdAt: tenDaysBefore.toISOString() },
			{ startDate: start.toISOString() },
		) === false,
		"ISO string dates before startDate → stale pre-purchase",
	);

	// Missing / null / invalid values (no throw, safe default false)
	assert(
		isExistingMemberNewEnquiry({ tags: null, createdAt: null }, { startDate: start }) === false,
		"null tags and null createdAt → false",
	);
	assert(
		isExistingMemberNewEnquiry({}, { startDate: start }) === false,
		"undefined tags and createdAt → false",
	);
	assert(
		isExistingMemberNewEnquiry({ tags: [], createdAt: "invalid-date" }, { startDate: start }) === false,
		"invalid createdAt string → false (no NaN crash)",
	);
	assert(
		isExistingMemberNewEnquiry({ tags: [], createdAt: nineDaysAfter }, { startDate: "invalid-date" }) === false,
		"invalid startDate string → false (no NaN crash)",
	);

	console.log("\n✅ All pure classification edge cases passed!\n");
}

runUnitTests();
