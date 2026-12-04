import type { RequestHandler } from "express";
import type mongoose from "mongoose";
import { canAccessBranchRecord } from "../utils/branch-scope";

/**
 * Route-level branch guard for "open one record by id" routes
 * (Phase 2 US-QA-01 / MB-05, FX-21 findings).
 *
 * Loads only the record's branch field by `req.params[param]` and answers
 * 404 when the caller is staff held to another branch. 404, not 403, so a
 * guessed id doesn't confirm that the record exists in another branch.
 *
 * Rules come from `canAccessBranchRecord`: admins and members pass (members
 * keep the handlers' own ownership checks), other staff only for their own
 * branch, and records with no branch yet stay reachable.
 *
 * A missing record, or an id the model can't cast, is passed through so the
 * handler answers it exactly as before (400 / 404).
 */
export const branchGuard = (
	model: mongoose.Model<any>,
	field: string,
	param = "id",
): RequestHandler => {
	return async (req, res, next) => {
		try {
			const id = req.params[param];
			if (!id) return next();
			let doc: Record<string, unknown> | null = null;
			try {
				doc = (await model.findById(id).select(field).lean()) as Record<string, unknown> | null;
			} catch (err) {
				if ((err as { name?: string })?.name === "CastError") return next();
				throw err;
			}
			if (!doc) return next();
			if (await canAccessBranchRecord(req, doc[field])) return next();
			res.status(404).json({ error: "Not found", code: "NOT_FOUND" });
		} catch (error) {
			next(error);
		}
	};
};
