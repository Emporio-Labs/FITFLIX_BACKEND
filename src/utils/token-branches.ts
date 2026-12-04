import mongoose from "mongoose";
import Trainer from "../models/Trainer";
import User from "../models/User";
import type { AuthenticatedUser } from "../types/auth";

/**
 * The branch ids carried in a login token's `br` claim (Phase 2 US-MB-06).
 *
 * The claim tells a client which branch a login belongs to without another
 * round trip. It is a HINT, never an authority: every branch-scoped read
 * still resolves the caller's branch on the server (`utils/branch-scope.ts`),
 * so a stale or edited claim can't widen what anyone sees.
 *
 * - admin: empty. Admins work across every branch and pick one in the
 *   Frontdesk branch switcher.
 * - trainer: the trainer's `locationId`.
 * - members and other staff: the user's `homeLocationId`.
 */
export async function resolveTokenBranchIds(
	user: Pick<AuthenticatedUser, "id" | "role">,
): Promise<string[]> {
	try {
		if (user.role === "admin" || !mongoose.Types.ObjectId.isValid(user.id)) {
			return [];
		}
		if (user.role === "trainer") {
			const t = await Trainer.findById(user.id)
				.select("locationId")
				.lean<{ locationId?: unknown } | null>();
			return t?.locationId ? [String(t.locationId)] : [];
		}
		const u = await User.findById(user.id)
			.select("homeLocationId")
			.lean<{ homeLocationId?: unknown } | null>();
		return u?.homeLocationId ? [String(u.homeLocationId)] : [];
	} catch (err) {
		console.error("[token-branches] lookup failed", err);
		return [];
	}
}

/** Branch ids from a user document already in hand (no extra query). */
export const branchIdsFromHome = (homeLocationId: unknown): string[] =>
	homeLocationId ? [String(homeLocationId)] : [];
