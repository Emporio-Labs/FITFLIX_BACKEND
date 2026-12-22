/**
 * Extended MongoDB integration edge cases for Converted-Member Lead Alerts & Hot Callbacks Sync.
 * Covers scenarios beyond the 11 core cases in lead-alert-member-sync.test.ts:
 *  - Email-only (no phone) case-insensitive matching
 *  - Upcoming (presale) membership conversion
 *  - Multiple open leads for same member (stale closed, existing-member preserved)
 *  - Overdue callback / follow-up loop (both Case A stale & Case B existing-member)
 *  - Sales staff ON duty title/message/summary formatting
 *  - Lost lead untouched by closeConvertedUserLeadsAndAlerts
 *  - Paused / Cancelled / past-endDate Active memberships NOT treated as active
 *  - Open-ended Active membership (no endDate) IS treated as active
 *  - Short/invalid phone (<10 digits) does not false-match
 *  - Idempotency (double sweep & double close)
 *  - Blank interestedIn fallback text ("Package / upgrade inquiry")
 */
import mongoose from "mongoose";
import {
	AlertSeverity,
	AlertStatus,
	AlertType,
	LeadStatus,
	MembershipStatus,
} from "../src/models/Enums";
import Lead from "../src/models/Lead";
import LeadActivity from "../src/models/LeadActivity";
import Location from "../src/models/Location";
import Membership from "../src/models/Membership";
import OperationalAlert from "../src/models/OperationalAlert";
import User from "../src/models/User";
import { runLeadSlaAndEscalationSweep } from "../src/schedulers/callback-escalation.scheduler";
import { setSalesStaffOnDutyOverride } from "../src/services/staff-presence.service";
import {
	closeConvertedUserLeadsAndAlerts,
	findOpenPrePurchaseLeadsForUser,
	getActiveMembershipForLead,
} from "../src/utils/lead-member-sync";
import { assert, startTestServer } from "./test-helpers";

const stamp = String(Date.now()).slice(-6);
const phone = (n: number) => `96${stamp}${String(n).padStart(2, "0")}`;

async function runExtendedTests() {
	console.log("\n🧪 Lead-Member Sync — Extended Edge Cases");

	const { close } = await startTestServer();
	const createdUserIds: mongoose.Types.ObjectId[] = [];
	const createdLeadIds: mongoose.Types.ObjectId[] = [];
	const createdMembershipIds: mongoose.Types.ObjectId[] = [];
	const createdAlertIds: mongoose.Types.ObjectId[] = [];
	let createdBranchId: mongoose.Types.ObjectId | null = null;

	const trackUser = async (data: Record<string, unknown>) => {
		const u = await User.create(data);
		createdUserIds.push(u._id as mongoose.Types.ObjectId);
		return u;
	};
	const trackLead = async (data: Record<string, unknown>) => {
		const l = await Lead.create(data);
		createdLeadIds.push(l._id as mongoose.Types.ObjectId);
		return l;
	};
	const trackMembership = async (data: Record<string, unknown>) => {
		const m = await Membership.create(data);
		createdMembershipIds.push(m._id as mongoose.Types.ObjectId);
		return m;
	};
	const trackAlert = async (data: Record<string, unknown>) => {
		const a = await OperationalAlert.create(data);
		createdAlertIds.push(a._id as mongoose.Types.ObjectId);
		return a;
	};

	try {
		const branch = await Location.create({
			name: `Lead Sync Extended ${stamp}`,
			code: `lead_sync_ext_${stamp}`,
			timezone: "Asia/Kolkata",
			isActive: true,
		});
		createdBranchId = branch._id as mongoose.Types.ObjectId;

		const now = new Date();
		const tenDaysAgo = new Date(now.getTime() - 10 * 24 * 60 * 60_000);
		const fiveDaysAgo = new Date(now.getTime() - 5 * 24 * 60 * 60_000);
		const twoHoursAgo = new Date(now.getTime() - 2 * 60 * 60_000);
		const oneHourAgo = new Date(now.getTime() - 60 * 60_000);
		const sevenDaysLater = new Date(now.getTime() + 7 * 24 * 60 * 60_000);
		const ninetyDaysLater = new Date(now.getTime() + 90 * 24 * 60 * 60_000);

		// ---------------------------------------------------------------
		// E1: Case-insensitive email-only match (no phone)
		// ---------------------------------------------------------------
		console.log("\n🔎 E1: Email-only (no phone) case-insensitive match");
		const uEmail = await trackUser({
			username: `EmailOnly ${stamp}`,
			email: `EmailMatch_${stamp}@FitFlix.Test`,
			homeLocationId: branch._id,
		});
		const lEmail = await trackLead({
			leadName: `EmailOnly Lead ${stamp}`,
			email: `emailmatch_${stamp}@fitflix.test`,
			phone: "",
			status: LeadStatus.New,
			locationId: branch._id,
			createdAt: tenDaysAgo,
		});
		const closedEmail = await closeConvertedUserLeadsAndAlerts(
			uEmail._id,
			now,
			"Converted via email match",
		);
		assert(closedEmail === 1, "E1: closed 1 email-only lead");
		assert(
			(await Lead.findById(lEmail._id).lean())?.status === LeadStatus.Converted,
			"E1: email-only lead marked Converted",
		);
		// Idempotency: second call closes 0
		const closedEmailAgain = await closeConvertedUserLeadsAndAlerts(
			uEmail._id,
			now,
			"Repeat call",
		);
		assert(closedEmailAgain === 0, "E1: second close call is idempotent (0 closed)");

		// ---------------------------------------------------------------
		// E2: Upcoming (presale) membership converts stale pre-purchase lead
		// ---------------------------------------------------------------
		console.log("\n🔎 E2: Upcoming (presale) membership treated as active for lead sync");
		const uUpcoming = await trackUser({
			username: `Presale ${stamp}`,
			phone: phone(1),
			homeLocationId: branch._id,
		});
		await trackMembership({
			user: uUpcoming._id,
			planName: "PRESALE FOUNDERS 12M",
			status: MembershipStatus.Upcoming,
			price: 25000,
			startDate: sevenDaysLater,
			endDate: ninetyDaysLater,
			locationId: branch._id,
		});
		const lUpcoming = await trackLead({
			leadName: `Presale Lead ${stamp}`,
			phone: phone(1),
			status: LeadStatus.New,
			locationId: branch._id,
			createdAt: tenDaysAgo,
		});
		const memUpcoming = await getActiveMembershipForLead({ phone: phone(1) }, now);
		assert(
			memUpcoming !== null && memUpcoming.planName === "PRESALE FOUNDERS 12M",
			"E2: Upcoming membership returned by getActiveMembershipForLead",
		);

		// ---------------------------------------------------------------
		// E3: Multiple open leads for same member (stale closed, existing-member kept)
		// ---------------------------------------------------------------
		console.log("\n🔎 E3: Multiple open leads — stale closed, existing-member preserved");
		const uMulti = await trackUser({
			username: `MultiLead ${stamp}`,
			phone: phone(2),
			homeLocationId: branch._id,
		});
		const lMultiStale1 = await trackLead({
			leadName: `Multi Stale 1 ${stamp}`,
			phone: phone(2),
			status: LeadStatus.New,
			locationId: branch._id,
			createdAt: tenDaysAgo,
		});
		const lMultiStale2 = await trackLead({
			leadName: `Multi Stale 2 ${stamp}`,
			phone: phone(2),
			status: LeadStatus.Contacted,
			locationId: branch._id,
			createdAt: fiveDaysAgo,
		});
		const lMultiNew = await trackLead({
			leadName: `Multi Upgrade ${stamp}`,
			phone: phone(2),
			status: LeadStatus.New,
			tags: ["existing-member"],
			interestedIn: "PT Upgrade",
			locationId: branch._id,
			createdAt: oneHourAgo,
		});
		const lMultiLost = await trackLead({
			leadName: `Multi Lost ${stamp}`,
			phone: phone(2),
			status: LeadStatus.Lost,
			locationId: branch._id,
			createdAt: tenDaysAgo,
		});
		const multiClosed = await closeConvertedUserLeadsAndAlerts(
			uMulti._id,
			now,
			"Bulk conversion",
		);
		assert(multiClosed === 2, `E3: closed exactly 2 stale leads (got ${multiClosed})`);
		assert((await Lead.findById(lMultiStale1._id).lean())?.status === LeadStatus.Converted, "E3: stale #1 converted");
		assert((await Lead.findById(lMultiStale2._id).lean())?.status === LeadStatus.Converted, "E3: stale #2 converted");
		assert((await Lead.findById(lMultiNew._id).lean())?.status === LeadStatus.New, "E3: existing-member lead stayed New");
		assert((await Lead.findById(lMultiLost._id).lean())?.status === LeadStatus.Lost, "E3: Lost lead remained Lost");

		// ---------------------------------------------------------------
		// E4: Paused, Cancelled, and past-endDate Active memberships NOT active
		// ---------------------------------------------------------------
		console.log("\n🔎 E4: Paused / Cancelled / past-endDate Active memberships ignored");
		const uPaused = await trackUser({ username: `Paused ${stamp}`, phone: phone(3), homeLocationId: branch._id });
		await trackMembership({
			user: uPaused._id,
			planName: "PAUSED PLAN",
			status: MembershipStatus.Paused,
			price: 5000,
			startDate: tenDaysAgo,
			endDate: ninetyDaysLater,
			locationId: branch._id,
		});
		assert((await getActiveMembershipForLead({ phone: phone(3) }, now)) === null, "E4: Paused membership is not active");

		const uCancelled = await trackUser({ username: `Cancelled ${stamp}`, phone: phone(4), homeLocationId: branch._id });
		await trackMembership({
			user: uCancelled._id,
			planName: "CANCELLED PLAN",
			status: MembershipStatus.Cancelled,
			price: 5000,
			startDate: tenDaysAgo,
			endDate: ninetyDaysLater,
			locationId: branch._id,
		});
		assert((await getActiveMembershipForLead({ phone: phone(4) }, now)) === null, "E4: Cancelled membership is not active");

		const uPastActive = await trackUser({ username: `PastActive ${stamp}`, phone: phone(5), homeLocationId: branch._id });
		await trackMembership({
			user: uPastActive._id,
			planName: "PAST END PLAN",
			status: MembershipStatus.Active,
			price: 5000,
			startDate: tenDaysAgo,
			endDate: fiveDaysAgo,
			locationId: branch._id,
		});
		assert((await getActiveMembershipForLead({ phone: phone(5) }, now)) === null, "E4: Active membership with past endDate is not active");

		// ---------------------------------------------------------------
		// E5: Open-ended Active membership (endDate: null) IS active
		// ---------------------------------------------------------------
		console.log("\n🔎 E5: Open-ended Active membership (no endDate) IS active");
		const uLifetime = await trackUser({ username: `Lifetime ${stamp}`, phone: phone(6), homeLocationId: branch._id });
		await trackMembership({
			user: uLifetime._id,
			planName: "LIFETIME VIP",
			status: MembershipStatus.Active,
			price: 99000,
			startDate: tenDaysAgo,
			endDate: null,
			locationId: branch._id,
		});
		const memLifetime = await getActiveMembershipForLead({ phone: phone(6) }, now);
		assert(memLifetime !== null && memLifetime.planName === "LIFETIME VIP", "E5: Open-ended Active membership matched");

		// ---------------------------------------------------------------
		// E6: Short/invalid phone (<10 digits) does not false-match
		// ---------------------------------------------------------------
		console.log("\n🔎 E6: Short phone (<10 digits) safely ignored");
		const shortMatches = await findOpenPrePurchaseLeadsForUser(
			new mongoose.Types.ObjectId(),
			now,
			"12345",
			"",
		);
		assert(shortMatches.length === 0, "E6: short phone returns 0 matches");
		const shortMem = await getActiveMembershipForLead({ phone: "12345" }, now);
		assert(shortMem === null, "E6: short phone returns null membership");

		// ---------------------------------------------------------------
		// E7: Overdue callback loop (Case A stale & Case B existing-member)
		//     + On-duty formatting + blank interestedIn fallback + idempotency
		// ---------------------------------------------------------------
		console.log("\n🔎 E7: Overdue callback loop (sales ON duty) + blank interestedIn + idempotency");
		const uCb = await trackUser({ username: `CallbackMember ${stamp}`, phone: phone(7), homeLocationId: branch._id });
		await trackMembership({
			user: uCb._id,
			planName: "CLUB MEMBERSHIP 6 MONTHS",
			status: MembershipStatus.Active,
			price: 15000,
			startDate: fiveDaysAgo,
			endDate: ninetyDaysLater,
			locationId: branch._id,
		});

		// Case A in overdueCallbacks loop: worked Contacted lead created BEFORE membership with overdue followUpDate
		const lCbStale = await trackLead({
			leadName: `Stale FollowUp ${stamp}`,
			phone: phone(7),
			status: LeadStatus.Contacted,
			followUpDate: twoHoursAgo,
			locationId: branch._id,
			createdAt: tenDaysAgo,
		});
		const aCbStale = await trackAlert({
			type: AlertType.LeadUnclaimed,
			severity: AlertSeverity.Warning,
			status: AlertStatus.Open,
			title: `Overdue Follow-up: ${lCbStale.leadName}`,
			message: "Old overdue alert",
			branchId: branch._id,
			targetRoles: ["frontdesk"],
			relatedEntity: {
				entityType: "lead",
				entityId: String(lCbStale._id),
				summary: lCbStale.leadName,
			},
			autoResolveKey: `lead:${lCbStale._id}`,
		});

		// Case B in overdueCallbacks loop: post-purchase lead with BLANK interestedIn & overdue followUpDate
		const lCbNew = await trackLead({
			leadName: `New Enquiry Blank ${stamp}`,
			phone: phone(7),
			interestedIn: "",
			status: LeadStatus.Contacted,
			tags: ["existing-member"],
			followUpDate: oneHourAgo,
			locationId: branch._id,
			createdAt: twoHoursAgo,
		});

		setSalesStaffOnDutyOverride(() => true);
		await runLeadSlaAndEscalationSweep(now);
		// Second sweep immediately after to verify idempotency (no duplicate alert)
		await runLeadSlaAndEscalationSweep(now);

		// Presale lead (E2) should also be auto-converted by the sweep
		assert(
			(await Lead.findById(lUpcoming._id).lean())?.status === LeadStatus.Converted,
			"E2/Sweep: Upcoming presale stale lead converted by sweep",
		);

		assert(
			(await Lead.findById(lCbStale._id).lean())?.status === LeadStatus.Converted,
			"E7a: stale overdue follow-up lead converted by sweep",
		);
		assert(
			(await OperationalAlert.findById(aCbStale._id).lean())?.status === AlertStatus.Resolved,
			"E7a: stale overdue follow-up alert auto-resolved",
		);

		const cbNewAlerts = await OperationalAlert.find({
			"relatedEntity.entityId": String(lCbNew._id),
			status: AlertStatus.Open,
		}).lean();
		createdAlertIds.push(...cbNewAlerts.map((a) => a._id as mongoose.Types.ObjectId));
		assert(cbNewAlerts.length === 1, `E7b: exactly 1 alert after double sweep (idempotent, got ${cbNewAlerts.length})`);
		const cbNewAlert = cbNewAlerts[0];
		assert(
			cbNewAlert?.title === `Existing Member Enquiry: ${lCbNew.leadName}`,
			`E7b: on-duty title omits [Direct to Manager] (${cbNewAlert?.title})`,
		);
		assert(
			Boolean(cbNewAlert?.message.includes("Package / upgrade inquiry")) &&
				Boolean(cbNewAlert?.message.includes("CLUB MEMBERSHIP 6 MONTHS")),
			"E7b: blank interestedIn falls back to 'Package / upgrade inquiry' alongside active plan",
		);
		assert(
			(cbNewAlert?.relatedEntity?.summary || "").includes("Active plan: CLUB MEMBERSHIP 6 MONTHS"),
			"E7b: summary includes active plan name",
		);

		console.log("\n✅ All extended edge cases passed!\n");
	} finally {
		setSalesStaffOnDutyOverride(null);
		await OperationalAlert.deleteMany({ _id: { $in: createdAlertIds } });
		await LeadActivity.deleteMany({ leadId: { $in: createdLeadIds } });
		await Membership.deleteMany({ _id: { $in: createdMembershipIds } });
		await Lead.deleteMany({ _id: { $in: createdLeadIds } });
		await User.deleteMany({ _id: { $in: createdUserIds } });
		if (createdBranchId) {
			await Location.deleteOne({ _id: createdBranchId });
		}
		await close();
		await mongoose.disconnect();
	}
}

runExtendedTests().catch((err) => {
	console.error(err);
	process.exit(1);
});
