import type { Request } from "express";
import mongoose from "mongoose";
import Trainer from "../models/Trainer";
import User from "../models/User";
import { normalizeRole } from "../middleware/rbac.middleware";
import { LocationError } from "./location.resolver";

/**
 * Which branch a staff-console read is limited to.
 *
 * - admin: the branch they picked — `?locationId=` first, then the console's
 *   `X-Location-Id` header — or null for "all branches".
 * - member: whatever `?locationId=` they sent, unchanged; member reads keep
 *   their own home-club rules.
 * - trainer and every other staff role: always their own branch. What they
 *   send is ignored, so a trainer can't read another branch by editing the
 *   request. With no branch on their record they are left unscoped, as before.
 *
 * Throws LocationError for a malformed id, which list handlers already map
 * to a 400.
 */
export const resolveBranchScope = async (
	req: Request,
): Promise<string | null> => {
	const role = req.user ? normalizeRole(req.user.role) : null;

	if (role === "admin" || role === "user" || !req.user) {
		const fromQuery =
			typeof req.query.locationId === "string" ? req.query.locationId.trim() : "";
		const fromHeader =
			role === "admin" ? String(req.get("x-location-id") ?? "").trim() : "";
		const picked = fromQuery || fromHeader;
		if (!picked || picked === "all") return null;
		if (!mongoose.Types.ObjectId.isValid(picked)) {
			throw new LocationError(
				"INVALID_LOCATION_ID",
				`"${picked}" is not a valid location id`,
			);
		}
		return picked;
	}

	return ownBranchId(req.user.id, role);
};

/** A staff login's own branch: Trainer.locationId, else User.homeLocationId. */
export const ownBranchId = async (
	id: string,
	role: string | null,
): Promise<string | null> => {
	if (!mongoose.Types.ObjectId.isValid(id)) return null;
	if (role === "trainer") {
		const trainer = await Trainer.findById(id).select("locationId").lean();
		return trainer?.locationId ? String(trainer.locationId) : null;
	}
	const user = await User.findById(id).select("homeLocationId").lean();
	return user?.homeLocationId ? String(user.homeLocationId) : null;
};

/** `{ [field]: ObjectId }` for the request's branch, or `{}` when unscoped. */
export const branchFilter = async (
	req: Request,
	field = "locationId",
): Promise<Record<string, unknown>> => {
	const id = await resolveBranchScope(req);
	return id ? { [field]: new mongoose.Types.ObjectId(id) } : {};
};

/**
 * Whether the caller may open ONE record that belongs to `recordBranchId`
 * (Phase 2 US-QA-01 / MB-05: detail reads by id must respect branches, not
 * just lists).
 *
 * - admins: always (they work across branches by design; the picker only
 *   narrows lists)
 * - members: always here; member reads keep their own ownership checks
 * - other staff: only when the record is in their own branch
 * - a record with no branch yet (pre-backfill data): allowed, so legacy
 *   records stay reachable until the backfill has run
 *
 * Callers answer 404 (not 403) when this is false, so a guessed id doesn't
 * confirm that the record exists in another branch.
 */
export const canAccessBranchRecord = async (
	req: Request,
	recordBranchId: unknown,
): Promise<boolean> => {
	const role = req.user ? normalizeRole(req.user.role) : null;
	if (!req.user || role === "admin" || role === "user") return true;
	if (recordBranchId === null || recordBranchId === undefined || recordBranchId === "") {
		return true;
	}
	const scope = await resolveBranchScope(req);
	if (!scope) return true; // staff with no branch on file stay unscoped, as before
	return String(recordBranchId) === scope;
};

/**
 * For a write that names a branch: staff may only write into their own
 * branch. Admins and members are unaffected. Returns the branch to use.
 */
/**
 * Which `branch:<id>` socket room a staff socket may join when it asks for
 * `requested` (FX-21 structural finding 4). Admins may join any branch;
 * other staff only their own; staff with no branch on file keep the old
 * behaviour. Returns null when the join must be refused.
 */
export const allowedBranchRoom = async (
	user: { id: string; role: string },
	requested: unknown,
): Promise<string | null> => {
	if (typeof requested !== "string" || !requested.trim()) return null;
	const wanted = requested.trim();
	const role = normalizeRole(user.role as never);
	if (role === "admin") return wanted;
	const own = await ownBranchId(user.id, role);
	if (!own) return wanted;
	return own === wanted ? wanted : null;
};

export const assertWritableBranch = async (
	req: Request,
	requested: unknown,
): Promise<{ ok: true } | { ok: false; status: 403; message: string }> => {
	const role = req.user ? normalizeRole(req.user.role) : null;
	if (!req.user || role === "admin" || role === "user") return { ok: true };
	if (requested === null || requested === undefined || requested === "") return { ok: true };
	const scope = await resolveBranchScope(req);
	if (!scope || String(requested) === scope) return { ok: true };
	return { ok: false, status: 403, message: "You can only create records in your own branch" };
};
