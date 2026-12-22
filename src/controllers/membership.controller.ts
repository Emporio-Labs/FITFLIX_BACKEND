import type { RequestHandler } from "express";
import mongoose from "mongoose";
import Membership from "../models/Membership";
import { MembershipStatus } from "../models/Enums";
import {
	createManualMembershipBodySchema,
	updateMembershipBodySchema,
	resumeMembershipBodySchema,
} from "../validators/membership.validator";
import {
	activateDueMemberships,
	MembershipLifecycleError,
	pauseMembership,
	resumeMembership,
} from "../services/membership-lifecycle.service";
import {
	buildLocationFilter,
	LocationError,
	mapLocationError,
	resolveLocationId,
} from "../utils/location.resolver";
import { branchFilter } from "../utils/branch-scope";
import {
	assertNoMembershipOverlap,
	MembershipOverlapError,
	overlapErrorBody,
} from "../utils/membership-term";
import { closeConvertedUserLeadsAndAlerts } from "../utils/lead-member-sync";

const getIdParam = (idParam: string | string[] | undefined): string | null => {
	if (
		typeof idParam !== "string" ||
		!mongoose.Types.ObjectId.isValid(idParam)
	) {
		return null;
	}

	return idParam;
};

const parseDateOrNull = (value: string | undefined): Date | null => {
	if (!value) return null;
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? null : date;
};

const requireAuthenticatedUser = (
	req: Parameters<RequestHandler>[0],
): typeof req.user | null => {
	if (!req.user) {
		return null;
	}

	return req.user;
};

export const createMembership: RequestHandler = async (req, res, next) => {
	const parsedBody = createManualMembershipBodySchema.safeParse(req.body);

	if (!parsedBody.success) {
		res.status(400).json({
			message: "Invalid membership payload",
			errors: parsedBody.error.issues,
		});
		return;
	}

	const requester = requireAuthenticatedUser(req);

	if (!requester) {
		res.status(401).json({ message: "Unauthorized" });
		return;
	}

	if (requester.role !== "admin") {
		res.status(403).json({ message: "Only admins can create memberships" });
		return;
	}

	const {
		userId,
		startDate,
		endDate,
		creditsIncluded,
		locationId: rawLocationId,
		reason,
		resumedAt: _resumedAt,
		...rest
	} = parsedBody.data;

	if (!userId) {
		res.status(400).json({ message: "userId is required" });
		return;
	}

	if (!mongoose.Types.ObjectId.isValid(userId)) {
		res.status(400).json({ message: "Invalid userId" });
		return;
	}

	const startDateValue = parseDateOrNull(startDate);
	const endDateValue = parseDateOrNull(endDate);

	if (!startDateValue) {
		res.status(400).json({ message: "Invalid startDate" });
		return;
	}

	if (endDate && !endDateValue) {
		res.status(400).json({ message: "Invalid endDate" });
		return;
	}

	if (startDateValue && endDateValue && endDateValue < startDateValue) {
		res.status(400).json({ message: "endDate cannot be before startDate" });
		return;
	}

	// Resolve the branch this membership is issued at. With one active location
	// the resolver supplies it automatically; with several the desk must be
	// explicit — passing the header-selected locationId satisfies that.
	let resolvedLocationId: mongoose.Types.ObjectId;
	try {
		resolvedLocationId = await resolveLocationId(
			typeof rawLocationId === "string" ? rawLocationId : undefined,
		);
	} catch (error) {
		if (error instanceof LocationError) {
			const mapped = mapLocationError(error);
			res.status(mapped.status).json({ message: mapped.message, code: mapped.code });
			return;
		}
		next(error);
		return;
	}

	// A membership that starts later waits as Upcoming unless the admin set
	// a status explicitly.
	const status =
		(rest.status as MembershipStatus | undefined) ??
		(startDateValue > new Date()
			? MembershipStatus.Upcoming
			: MembershipStatus.Active);

	try {
		const isLive = [
			MembershipStatus.Active,
			MembershipStatus.Paused,
			MembershipStatus.Upcoming,
		].includes(status);
		if (isLive) {
			await assertNoMembershipOverlap(userId, startDateValue, endDateValue);
		}

		const membership = await Membership.create({
			...rest,
			status,
			creditsIncluded,
			creditsRemaining: creditsIncluded,
			user: userId,
			locationId: resolvedLocationId,
			startDate: startDateValue,
			...(endDateValue ? { endDate: endDateValue } : {}),
			createdBy: mongoose.Types.ObjectId.isValid(requester.id)
				? requester.id
				: null,
			manualReason: reason,
		});

		console.info(
			`[membership] manual create ${membership._id} for user ${userId} by admin ${requester.id}: ${reason}`,
		);
		if (
			status === MembershipStatus.Active ||
			status === MembershipStatus.Upcoming
		) {
			await closeConvertedUserLeadsAndAlerts(
				userId,
				startDateValue,
				"Membership assigned manually",
			);
		}
		res.status(201).json({ message: "Membership created", membership });
	} catch (error) {
		if (error instanceof MembershipOverlapError) {
			res.status(409).json(overlapErrorBody(error));
			return;
		}
		next(error);
	}
};

export const getAllMemberships: RequestHandler = async (req, res, next) => {
	try {
		const userIdRaw = req.query.userId;
		const filter: Record<string, unknown> = {};
		if (typeof userIdRaw === "string" && userIdRaw.length > 0) {
			const userId = getIdParam(userIdRaw);
			if (!userId) {
				res.status(400).json({ error: "Invalid userId", code: "BAD_REQUEST" });
				return;
			}
			filter.user = userId;
		}
		await activateDueMemberships(
			new Date(),
			filter.user ? { user: new mongoose.Types.ObjectId(String(filter.user)) } : {},
		);
		// Narrows to memberships issued at the selected (or the caller's own) branch.
		Object.assign(filter, await branchFilter(req));
		const memberships = await Membership.find(filter);
		res.status(200).json({ memberships });
	} catch (error) {
		if (error instanceof LocationError) {
			const mapped = mapLocationError(error);
			res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
			return;
		}
		next(error);
	}
};

export const getMembershipById: RequestHandler = async (req, res, next) => {
	const id = getIdParam(req.params.id);

	if (!id) {
		res.status(400).json({ message: "Invalid membership id" });
		return;
	}

	try {
		const membership = await Membership.findById(id);

		if (!membership) {
			res.status(404).json({ message: "Membership not found" });
			return;
		}

		res.status(200).json({ membership });
	} catch (error) {
		next(error);
	}
};

export const getMyMemberships: RequestHandler = async (req, res, next) => {
	const requester = requireAuthenticatedUser(req);

	if (!requester || requester.role !== "user") {
		res.status(403).json({ message: "Only users can access this endpoint" });
		return;
	}

	try {
		await activateDueMemberships(new Date(), {
			user: new mongoose.Types.ObjectId(requester.id),
		});
		const memberships = await Membership.find({ user: requester.id });
		res.status(200).json({ memberships });
	} catch (error) {
		next(error);
	}
};

export const updateMembershipById: RequestHandler = async (req, res, next) => {
	const id = getIdParam(req.params.id);

	if (!id) {
		res.status(400).json({ message: "Invalid membership id" });
		return;
	}

	const parsedBody = updateMembershipBodySchema.safeParse(req.body);

	if (!parsedBody.success) {
		res.status(400).json({
			message: "Invalid membership update payload",
			errors: parsedBody.error.issues,
		});
		return;
	}

	const { userId, startDate, endDate, creditsIncluded, ...rest } =
		parsedBody.data;

	if (userId && !mongoose.Types.ObjectId.isValid(userId)) {
		res.status(400).json({ message: "Invalid userId" });
		return;
	}

	const startDateValue = startDate ? parseDateOrNull(startDate) : null;
	const endDateValue = endDate ? parseDateOrNull(endDate) : null;

	if (startDate && !startDateValue) {
		res.status(400).json({ message: "Invalid startDate" });
		return;
	}

	if (endDate && !endDateValue) {
		res.status(400).json({ message: "Invalid endDate" });
		return;
	}

	if (startDateValue && endDateValue && endDateValue < startDateValue) {
		res.status(400).json({ message: "endDate cannot be before startDate" });
		return;
	}

	try {
		const existingMembership = await Membership.findById(id).select(
			"_id status endDate creditsIncluded creditsRemaining",
		);

		if (!existingMembership) {
			res.status(404).json({ message: "Membership not found" });
			return;
		}

		// If transitioning from Paused to Active, execute the resume lifecycle
		if (
			existingMembership.status === MembershipStatus.Paused &&
			rest.status === MembershipStatus.Active
		) {
			const resumedAtDate =
				typeof rest.resumedAt === "string"
					? parseDateOrNull(rest.resumedAt)
					: undefined;

			const resumeResult = await resumeMembership({
				membershipId: id,
				actorId: req.user?.id,
				actorRole: req.user?.role,
				resumedAt: resumedAtDate ?? undefined,
				reason: typeof rest.reason === "string" ? rest.reason : undefined,
			});

			const updatePayload: Record<string, unknown> = {
				...(userId ? { user: userId } : {}),
				...(startDateValue ? { startDate: startDateValue } : {}),
				...rest,
			};
			delete updatePayload.status;
			delete updatePayload.resumedAt;
			delete updatePayload.reason;

			// Do not let a stale/unchanged endDate overwrite the calculated newEndDate
			if (
				endDateValue &&
				existingMembership.endDate &&
				endDateValue.getTime() === existingMembership.endDate.getTime()
			) {
				delete updatePayload.endDate;
			}

			if (typeof creditsIncluded === "number") {
				const includedDelta =
					creditsIncluded - (existingMembership.creditsIncluded ?? 0);
				updatePayload.creditsIncluded = creditsIncluded;
				updatePayload.creditsRemaining = Math.max(
					0,
					(existingMembership.creditsRemaining ?? 0) + includedDelta,
				);
			}

			const updatedMembership =
				Object.keys(updatePayload).length > 0
					? await Membership.findByIdAndUpdate(id, updatePayload, {
							returnDocument: "after",
							runValidators: true,
						})
					: resumeResult.membership;

			res.status(200).json({
				message: resumeResult.cappedBy
					? `Membership resumed. ${resumeResult.creditedDays} of ${resumeResult.pausedDays} frozen days credited (capped at the ${resumeResult.cappedBy}-day allowance).`
					: `Membership resumed. ${resumeResult.creditedDays} frozen days credited back.`,
				membership: updatedMembership,
				pausedDays: resumeResult.pausedDays,
				creditedDays: resumeResult.creditedDays,
				cappedBy: resumeResult.cappedBy,
				previousEndDate: resumeResult.previousEndDate,
				newEndDate: resumeResult.newEndDate,
			});
			return;
		}

		const updatePayload: Record<string, unknown> = {
			...(userId ? { user: userId } : {}),
			...(startDateValue ? { startDate: startDateValue } : {}),
			...(endDateValue ? { endDate: endDateValue } : {}),
			...rest,
		};
		delete updatePayload.resumedAt;

		if (typeof creditsIncluded === "number") {
			const includedDelta =
				creditsIncluded - (existingMembership.creditsIncluded ?? 0);
			updatePayload.creditsIncluded = creditsIncluded;
			updatePayload.creditsRemaining = Math.max(
				0,
				(existingMembership.creditsRemaining ?? 0) + includedDelta,
			);
		}

		const updatedMembership = await Membership.findByIdAndUpdate(
			id,
			updatePayload,
			{ returnDocument: "after", runValidators: true },
		);

		if (!updatedMembership) {
			res.status(404).json({ message: "Membership not found" });
			return;
		}

		res
			.status(200)
			.json({ message: "Membership updated", membership: updatedMembership });
	} catch (error) {
		if (error instanceof MembershipLifecycleError) {
			const status =
				error.code === "NOT_FOUND"
					? 404
					: error.code === "PAUSE_LIMIT_REACHED"
						? 409
						: 400;
			res.status(status).json({ message: error.message, code: error.code });
			return;
		}
		next(error);
	}
};

export const deleteMembershipById: RequestHandler = async (req, res, next) => {
	const id = getIdParam(req.params.id);

	if (!id) {
		res.status(400).json({ message: "Invalid membership id" });
		return;
	}

	try {
		const deletedMembership = await Membership.findByIdAndDelete(id);

		if (!deletedMembership) {
			res.status(404).json({ message: "Membership not found" });
			return;
		}

		res.status(200).json({ message: "Membership deleted" });
	} catch (error) {
		next(error);
	}
};

// ─── Freeze / resume ─────────────────────────────────────────────────────────

export const pauseMembershipHandler: RequestHandler = async (req, res, next) => {
	try {
		const id = getIdParam(req.params.id);
		if (!id) {
			res
				.status(400)
				.json({ message: "Invalid membership id", code: "INVALID_ARGUMENT" });
			return;
		}

		const result = await pauseMembership({
			membershipId: id,
			actorId: req.user?.id,
			actorRole: req.user?.role,
			reason: typeof req.body?.reason === "string" ? req.body.reason : undefined,
		});

		res.status(200).json({
			message: "Membership frozen. The remaining days will be credited back on resume.",
			membership: result.membership,
			daysRemainingInAllowance: result.daysRemainingInAllowance,
		});
	} catch (error) {
		if (error instanceof MembershipLifecycleError) {
			const status =
				error.code === "NOT_FOUND"
					? 404
					: error.code === "PAUSE_LIMIT_REACHED"
						? 409
						: 400;
			res.status(status).json({ message: error.message, code: error.code });
			return;
		}
		next(error);
	}
};

export const resumeMembershipHandler: RequestHandler = async (req, res, next) => {
	try {
		const id = getIdParam(req.params.id);
		if (!id) {
			res
				.status(400)
				.json({ message: "Invalid membership id", code: "INVALID_ARGUMENT" });
			return;
		}

		const parsedBody = resumeMembershipBodySchema.safeParse(req.body ?? {});
		const resumedAtDate =
			parsedBody.success && parsedBody.data.resumedAt
				? parseDateOrNull(parsedBody.data.resumedAt)
				: undefined;

		const result = await resumeMembership({
			membershipId: id,
			actorId: req.user?.id,
			actorRole: req.user?.role,
			resumedAt: resumedAtDate ?? undefined,
			reason: parsedBody.success ? parsedBody.data.reason : undefined,
		});

		// Surface the shortfall explicitly so the desk can explain it rather
		// than the member discovering a short extension later.
		const message = result.cappedBy
			? `Membership resumed. ${result.creditedDays} of ${result.pausedDays} frozen days credited (capped at the ${result.cappedBy}-day allowance).`
			: `Membership resumed. ${result.creditedDays} frozen days credited back.`;

		res.status(200).json({
			message,
			membership: result.membership,
			pausedDays: result.pausedDays,
			creditedDays: result.creditedDays,
			cappedBy: result.cappedBy,
			previousEndDate: result.previousEndDate,
			newEndDate: result.newEndDate,
		});
	} catch (error) {
		if (error instanceof MembershipLifecycleError) {
			const status = error.code === "NOT_FOUND" ? 404 : 400;
			res.status(status).json({ message: error.message, code: error.code });
			return;
		}
		next(error);
	}
};
