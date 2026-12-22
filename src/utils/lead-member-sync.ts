import mongoose from "mongoose";
import { autoResolveOperationalAlerts } from "../controllers/operational-alert.controller";
import { LeadStatus, MembershipStatus } from "../models/Enums";
import Lead from "../models/Lead";
import Membership from "../models/Membership";
import User from "../models/User";
import { logLeadActivity } from "../services/lead-activity.service";
import { lastTenDigits } from "./lead-match";

const escapeRegex = (value: string): string =>
	value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export interface ActiveMembershipSummary {
	_id: mongoose.Types.ObjectId;
	user: mongoose.Types.ObjectId;
	planName: string;
	status: string;
	startDate: Date;
	endDate?: Date | null;
}

/**
 * Matches open leads (not Converted and not Lost) belonging to a user by
 * convertedUser, last-10-digit phone, or exact case-insensitive email.
 *
 * Excludes leads tagged `existing-member` or created after `membershipStartDate`
 * so genuine new enquiries/upgrades are never silently closed.
 */
export async function findOpenPrePurchaseLeadsForUser(
	userId: string | mongoose.Types.ObjectId,
	membershipStartDate: Date,
	phone?: string | null,
	email?: string | null,
) {
	const orConditions: Record<string, unknown>[] = [];

	if (mongoose.Types.ObjectId.isValid(String(userId))) {
		orConditions.push({
			convertedUser: new mongoose.Types.ObjectId(String(userId)),
		});
	}

	const last10 = lastTenDigits(phone);
	if (last10.length === 10) {
		orConditions.push({ phone: { $regex: new RegExp(`${last10}$`) } });
	}

	const trimmedEmail = String(email ?? "").trim();
	if (trimmedEmail) {
		orConditions.push({
			email: { $regex: new RegExp(`^${escapeRegex(trimmedEmail)}$`, "i") },
		});
	}

	if (orConditions.length === 0) return [];

	return Lead.find({
		status: { $nin: [LeadStatus.Converted, LeadStatus.Lost] },
		tags: { $ne: "existing-member" },
		createdAt: { $lte: membershipStartDate },
		$or: orConditions,
	}).lean();
}

/**
 * Finds all matching open pre-purchase leads for a user who has an active or
 * upcoming membership, marks them Converted, logs a timeline entry, and
 * auto-resolves any open operational alerts for them.
 */
export async function closeConvertedUserLeadsAndAlerts(
	userId: string | mongoose.Types.ObjectId,
	membershipStartDate: Date,
	reason: string,
): Promise<number> {
	if (!mongoose.Types.ObjectId.isValid(String(userId))) return 0;

	const userObjectId = new mongoose.Types.ObjectId(String(userId));
	const user = await User.findById(userObjectId)
		.select("phone email")
		.lean();

	const leads = await findOpenPrePurchaseLeadsForUser(
		userObjectId,
		membershipStartDate,
		user?.phone,
		user?.email,
	);

	if (leads.length === 0) return 0;

	let closedCount = 0;
	for (const lead of leads) {
		const updated = await Lead.findByIdAndUpdate(
			lead._id,
			{
				$set: {
					status: LeadStatus.Converted,
					convertedUser: userObjectId,
					isEscalated: false,
				},
			},
			{ returnDocument: "after" },
		);

		if (updated) {
			closedCount++;
			void logLeadActivity({
				leadId: updated._id,
				locationId: updated.locationId,
				type: "system",
				outcome: "converted",
				label: reason,
				statusFrom: lead.status,
				statusTo: LeadStatus.Converted,
			});
			await autoResolveOperationalAlerts("lead", String(updated._id), reason);
		}
	}

	return closedCount;
}

/**
 * Returns the member's active or upcoming non-expired membership (if any),
 * matching the lead via `convertedUser` or last-10-digit phone lookup on `User`.
 */
export async function getActiveMembershipForLead(
	lead: {
		convertedUser?: mongoose.Types.ObjectId | string | null;
		phone?: string | null;
	},
	now: Date = new Date(),
): Promise<ActiveMembershipSummary | null> {
	const candidateUserIds: mongoose.Types.ObjectId[] = [];

	if (
		lead.convertedUser &&
		mongoose.Types.ObjectId.isValid(String(lead.convertedUser))
	) {
		candidateUserIds.push(new mongoose.Types.ObjectId(String(lead.convertedUser)));
	}

	const last10 = lastTenDigits(lead.phone);
	if (last10.length === 10) {
		const users = await User.find({
			phone: { $regex: new RegExp(`${last10}$`) },
		})
			.select("_id")
			.lean();
		for (const u of users) {
			const oid = new mongoose.Types.ObjectId(String(u._id));
			if (!candidateUserIds.some((id) => id.equals(oid))) {
				candidateUserIds.push(oid);
			}
		}
	}

	if (candidateUserIds.length === 0) return null;

	const membership = await Membership.findOne({
		user: { $in: candidateUserIds },
		status: { $in: [MembershipStatus.Active, MembershipStatus.Upcoming] },
		$or: [{ endDate: null }, { endDate: { $exists: false } }, { endDate: { $gte: now } }],
	})
		.sort({ startDate: 1 })
		.select("_id user planName status startDate endDate")
		.lean();

	if (!membership) return null;

	return {
		_id: membership._id as mongoose.Types.ObjectId,
		user: membership.user as mongoose.Types.ObjectId,
		planName: membership.planName,
		status: membership.status,
		startDate: membership.startDate,
		endDate: membership.endDate ?? null,
	};
}

/**
 * Classifies whether a lead for an active member is a stale pre-purchase lead
 * or a genuine new/repeat enquiry after joining.
 */
export function isExistingMemberNewEnquiry(
	lead: {
		tags?: string[] | null;
		createdAt?: Date | string | null;
	},
	activeMembership: { startDate: Date | string },
): boolean {
	if (Array.isArray(lead.tags) && lead.tags.includes("existing-member")) {
		return true;
	}
	if (!lead.createdAt) return false;
	const createdAt =
		lead.createdAt instanceof Date ? lead.createdAt : new Date(lead.createdAt);
	const startDate =
		activeMembership.startDate instanceof Date
			? activeMembership.startDate
			: new Date(activeMembership.startDate);
	if (Number.isNaN(createdAt.getTime()) || Number.isNaN(startDate.getTime())) {
		return false;
	}
	return createdAt.getTime() > startDate.getTime();
}
