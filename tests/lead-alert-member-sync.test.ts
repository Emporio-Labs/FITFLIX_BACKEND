import mongoose from "mongoose";
import {
	AlertSeverity,
	AlertStatus,
	AlertType,
	InvoicePaymentMethod,
	InvoicePaymentStatus,
	LeadStatus,
	MembershipStatus,
} from "../src/models/Enums";
import Invoice from "../src/models/Invoice";
import Lead from "../src/models/Lead";
import LeadActivity from "../src/models/LeadActivity";
import Location from "../src/models/Location";
import Membership from "../src/models/Membership";
import OperationalAlert from "../src/models/OperationalAlert";
import User from "../src/models/User";
import { runLeadSlaAndEscalationSweep } from "../src/schedulers/callback-escalation.scheduler";
import { setSalesStaffOnDutyOverride } from "../src/services/staff-presence.service";
import { transitionInvoiceStatus } from "../src/utils/invoice.service";
import {
	closeConvertedUserLeadsAndAlerts,
	findOpenPrePurchaseLeadsForUser,
	getActiveMembershipForLead,
	isExistingMemberNewEnquiry,
} from "../src/utils/lead-member-sync";
import { assert, fetchJson, generateTestToken, startTestServer } from "./test-helpers";

const stamp = String(Date.now()).slice(-6);
const phone = (n: number) => `97${stamp}${String(n).padStart(2, "0")}`;

async function runTests() {
	console.log("\n🧪 Converted-Member Lead Alerts & Hot Callbacks Sync");

	const { baseUrl, close } = await startTestServer();
	const createdUserIds: mongoose.Types.ObjectId[] = [];
	const createdLeadIds: mongoose.Types.ObjectId[] = [];
	const createdMembershipIds: mongoose.Types.ObjectId[] = [];
	const createdInvoiceIds: mongoose.Types.ObjectId[] = [];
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
			name: `Lead Sync Branch ${stamp}`,
			code: `lead_sync_${stamp}`,
			timezone: "Asia/Kolkata",
			isActive: true,
		});
		createdBranchId = branch._id as mongoose.Types.ObjectId;
		const adminToken = generateTestToken("admin", new mongoose.Types.ObjectId().toString());

		const now = new Date();
		const tenDaysAgo = new Date(now.getTime() - 10 * 24 * 60 * 60_000);
		const fiveDaysAgo = new Date(now.getTime() - 5 * 24 * 60 * 60_000);
		const oneHourAgo = new Date(now.getTime() - 60 * 60_000);
		const ninetyDaysLater = new Date(now.getTime() + 90 * 24 * 60 * 60_000);

		// ---------------------------------------------------------------
		// Case 1: Lead pays invoice with leadId -> Lead Converted, alert auto-resolves
		// ---------------------------------------------------------------
		console.log("\n🔎 Case 1: Paid invoice with leadId converts lead & resolves alert");
		const u1 = await trackUser({
			username: `Case1 Member ${stamp}`,
			phone: phone(1),
			email: `case1_${stamp}@fitflix.test`,
			homeLocationId: branch._id,
		});
		const l1 = await trackLead({
			leadName: `Case1 Lead ${stamp}`,
			phone: phone(1),
			email: `case1_${stamp}@fitflix.test`,
			status: LeadStatus.New,
			locationId: branch._id,
			createdAt: tenDaysAgo,
		});
		const a1 = await trackAlert({
			type: AlertType.LeadUnclaimed,
			severity: AlertSeverity.Warning,
			status: AlertStatus.Open,
			title: `Unclaimed Lead: ${l1.leadName}`,
			message: "Test alert",
			branchId: branch._id,
			targetRoles: ["frontdesk"],
			relatedEntity: {
				entityType: "lead",
				entityId: String(l1._id),
				summary: l1.leadName,
			},
			autoResolveKey: `lead:${l1._id}`,
		});
		const inv1 = await Invoice.create({
			invoiceNumber: `INV-SYNC-1-${stamp}`,
			userId: u1._id,
			leadId: l1._id,
			locationId: branch._id,
			paymentStatus: InvoicePaymentStatus.PENDING,
			items: [{ name: "Club 3 Months", price: 9000, quantity: 1 }],
			subtotal: 9000,
			total: 9000,
			planSnapshot: {
				name: "CLUB MEMBERSHIP 3 MONTHS",
				durationInDays: 90,
				price: 9000,
				includedCredits: 12,
			},
		});
		createdInvoiceIds.push(inv1._id as mongoose.Types.ObjectId);

		const t1 = await transitionInvoiceStatus(
			String(inv1._id),
			InvoicePaymentStatus.PAID,
			InvoicePaymentMethod.UPI,
			{ membershipStartDate: now },
		);
		const m1 = t1.membership as { _id: mongoose.Types.ObjectId } | undefined;
		if (m1?._id) {
			createdMembershipIds.push(m1._id);
		}
		const l1After = await Lead.findById(l1._id).lean();
		const a1After = await OperationalAlert.findById(a1._id).lean();
		assert(l1After?.status === LeadStatus.Converted, "Case 1: lead marked Converted");
		assert(a1After?.status === AlertStatus.Resolved, "Case 1: open alert auto-resolved");

		// ---------------------------------------------------------------
		// Case 2: Existing user buys plan via userId ONLY (no leadId)
		// ---------------------------------------------------------------
		console.log("\n🔎 Case 2: Paid invoice with userId only converts matching open pre-purchase lead");
		const u2 = await trackUser({
			username: `Case2 Member ${stamp}`,
			phone: phone(2),
			email: `case2_${stamp}@fitflix.test`,
			homeLocationId: branch._id,
		});
		const l2 = await trackLead({
			leadName: `Case2 Lead ${stamp}`,
			phone: phone(2),
			status: LeadStatus.New,
			locationId: branch._id,
			createdAt: tenDaysAgo,
		});
		const a2 = await trackAlert({
			type: AlertType.LeadUnclaimed,
			severity: AlertSeverity.Warning,
			status: AlertStatus.Open,
			title: `Unclaimed Lead: ${l2.leadName}`,
			message: "Test alert",
			branchId: branch._id,
			targetRoles: ["frontdesk"],
			relatedEntity: {
				entityType: "lead",
				entityId: String(l2._id),
				summary: l2.leadName,
			},
			autoResolveKey: `lead:${l2._id}`,
		});
		const inv2 = await Invoice.create({
			invoiceNumber: `INV-SYNC-2-${stamp}`,
			userId: u2._id,
			locationId: branch._id,
			paymentStatus: InvoicePaymentStatus.PENDING,
			items: [{ name: "Club 3 Months", price: 9000, quantity: 1 }],
			subtotal: 9000,
			total: 9000,
			planSnapshot: {
				name: "CLUB MEMBERSHIP 3 MONTHS",
				durationInDays: 90,
				price: 9000,
				includedCredits: 12,
			},
		});
		createdInvoiceIds.push(inv2._id as mongoose.Types.ObjectId);

		const t2 = await transitionInvoiceStatus(
			String(inv2._id),
			InvoicePaymentStatus.PAID,
			InvoicePaymentMethod.CARD,
			{ membershipStartDate: now },
		);
		const m2 = t2.membership as { _id: mongoose.Types.ObjectId } | undefined;
		if (m2?._id) {
			createdMembershipIds.push(m2._id);
		}
		const l2After = await Lead.findById(l2._id).lean();
		const a2After = await OperationalAlert.findById(a2._id).lean();
		assert(l2After?.status === LeadStatus.Converted, "Case 2: open lead converted without leadId on invoice");
		assert(a2After?.status === AlertStatus.Resolved, "Case 2: alert auto-resolved without leadId on invoice");

		// ---------------------------------------------------------------
		// Case 3: Admin manually creates active membership (createMembership)
		// ---------------------------------------------------------------
		console.log("\n🔎 Case 3: Manual createMembership converts open pre-purchase lead & resolves alert");
		const u3 = await trackUser({
			username: `Case3 Member ${stamp}`,
			phone: phone(3),
			email: `case3_${stamp}@fitflix.test`,
			homeLocationId: branch._id,
		});
		const l3 = await trackLead({
			leadName: `Case3 Lead ${stamp}`,
			phone: phone(3),
			status: LeadStatus.New,
			locationId: branch._id,
			createdAt: tenDaysAgo,
		});
		const a3 = await trackAlert({
			type: AlertType.LeadUnclaimed,
			severity: AlertSeverity.Warning,
			status: AlertStatus.Open,
			title: `Unclaimed Lead: ${l3.leadName}`,
			message: "Test alert",
			branchId: branch._id,
			targetRoles: ["frontdesk"],
			relatedEntity: {
				entityType: "lead",
				entityId: String(l3._id),
				summary: l3.leadName,
			},
			autoResolveKey: `lead:${l3._id}`,
		});
		const res3 = await fetchJson(baseUrl, "/memberships", {
			method: "POST",
			token: adminToken,
			body: {
				userId: String(u3._id),
				planName: "CLUB MEMBERSHIP 3 MONTHS",
				creditsIncluded: 12,
				price: 9000,
				startDate: fiveDaysAgo.toISOString(),
				endDate: ninetyDaysLater.toISOString(),
				locationId: String(branch._id),
				reason: "Manual assignment test",
			},
		});
		assert(res3.status === 201, `Case 3: manual membership created (${res3.status})`);
		if (res3.data?.membership?.id || res3.data?.membership?._id) {
			createdMembershipIds.push(
				new mongoose.Types.ObjectId(res3.data.membership.id || res3.data.membership._id),
			);
		}
		const l3After = await Lead.findById(l3._id).lean();
		const a3After = await OperationalAlert.findById(a3._id).lean();
		assert(l3After?.status === LeadStatus.Converted, "Case 3: lead converted on manual membership");
		assert(a3After?.status === AlertStatus.Resolved, "Case 3: alert auto-resolved on manual membership");

		// ---------------------------------------------------------------
		// Case 4: Nikhil case - stale pre-purchase lead during sweep
		// ---------------------------------------------------------------
		console.log("\n🔎 Case 4: Sweep skips alert, auto-resolves open alert & converts stale pre-purchase lead");
		const u4 = await trackUser({
			username: `Nikhil Test ${stamp}`,
			phone: phone(4),
			homeLocationId: branch._id,
		});
		await trackMembership({
			user: u4._id,
			planName: "CLUB MEMBERSHIP 3 MONTHS",
			status: MembershipStatus.Active,
			price: 9000,
			startDate: fiveDaysAgo,
			endDate: ninetyDaysLater,
			locationId: branch._id,
		});
		const l4 = await trackLead({
			leadName: `Nikhil Test ${stamp}`,
			phone: `+91 ${phone(4).slice(0, 5)} ${phone(4).slice(5)}`,
			status: LeadStatus.New,
			locationId: branch._id,
			createdAt: tenDaysAgo,
		});
		const a4 = await trackAlert({
			type: AlertType.LeadUnclaimed,
			severity: AlertSeverity.Warning,
			status: AlertStatus.Open,
			title: `[Direct to Manager] Unclaimed Lead: ${l4.leadName}`,
			message: "Stale alert",
			branchId: branch._id,
			targetRoles: ["branch_manager", "admin"],
			relatedEntity: {
				entityType: "lead",
				entityId: String(l4._id),
				summary: l4.leadName,
			},
			autoResolveKey: `lead:${l4._id}`,
		});

		// ---------------------------------------------------------------
		// Case 5 & 11: Existing member NEW enquiry (on duty & off duty)
		// ---------------------------------------------------------------
		console.log("\n🔎 Case 5 & 11: Existing member new enquiry keeps alerting with clear label");
		const u5 = await trackUser({
			username: `Member PT ${stamp}`,
			phone: phone(5),
			homeLocationId: branch._id,
		});
		await trackMembership({
			user: u5._id,
			planName: "CLUB MEMBERSHIP 3 MONTHS",
			status: MembershipStatus.Active,
			price: 9000,
			startDate: tenDaysAgo,
			endDate: ninetyDaysLater,
			locationId: branch._id,
		});
		const l5 = await trackLead({
			leadName: `Member PT ${stamp}`,
			phone: phone(5),
			interestedIn: "Personal Training 12 sessions",
			status: LeadStatus.New,
			tags: ["existing-member"],
			locationId: branch._id,
			createdAt: oneHourAgo,
		});

		// ---------------------------------------------------------------
		// Case 6: existing-member lead NOT closed by unrelated membership conversion
		// ---------------------------------------------------------------
		console.log("\n🔎 Case 6: existing-member lead preserved when closing converted user leads");
		const matches6 = await findOpenPrePurchaseLeadsForUser(u5._id, now, phone(5), null);
		assert(matches6.length === 0, "Case 6: existing-member lead excluded from pre-purchase matches");
		const closed6 = await closeConvertedUserLeadsAndAlerts(u5._id, now, "Unrelated conversion");
		assert(closed6 === 0, "Case 6: existing-member lead not closed");

		// ---------------------------------------------------------------
		// Case 7: Phone formatting mismatch (+91 space formatted vs raw 10 digits)
		// ---------------------------------------------------------------
		console.log("\n🔎 Case 7: Phone matching via last 10 digits");
		const mem4 = await getActiveMembershipForLead({ phone: phone(4) }, now);
		assert(mem4 !== null && String(mem4.user) === String(u4._id), "Case 7: matched formatted +91 phone");

		// ---------------------------------------------------------------
		// Case 8: Expired / Cancelled / Paused membership still alerts as normal lead
		// ---------------------------------------------------------------
		console.log("\n🔎 Case 8: Expired/Cancelled/Paused membership treated as normal lead");
		const u8 = await trackUser({
			username: `Expired Member ${stamp}`,
			phone: phone(8),
			homeLocationId: branch._id,
		});
		await trackMembership({
			user: u8._id,
			planName: "OLD PLAN",
			status: MembershipStatus.Expired,
			price: 5000,
			startDate: tenDaysAgo,
			endDate: fiveDaysAgo,
			locationId: branch._id,
		});
		const l8 = await trackLead({
			leadName: `Expired Member ${stamp}`,
			phone: phone(8),
			status: LeadStatus.New,
			locationId: branch._id,
			createdAt: oneHourAgo,
		});

		// ---------------------------------------------------------------
		// Case 9: Normal non-member lead unchanged
		// ---------------------------------------------------------------
		console.log("\n🔎 Case 9: Normal non-member lead alerts normally");
		const l9 = await trackLead({
			leadName: `Fresh Prospect ${stamp}`,
			phone: phone(9),
			status: LeadStatus.New,
			locationId: branch._id,
			createdAt: oneHourAgo,
		});

		// ---------------------------------------------------------------
		// Case 10: Non-lead operational alert untouched
		// ---------------------------------------------------------------
		console.log("\n🔎 Case 10: Non-lead operational alert remains open");
		const a10 = await trackAlert({
			type: AlertType.TrainerMissing,
			severity: AlertSeverity.Critical,
			status: AlertStatus.Open,
			title: "Missing Trainer Test",
			message: "Trainer missing",
			branchId: branch._id,
			targetRoles: ["admin"],
			relatedEntity: {
				entityType: "session",
				entityId: `sess_${stamp}`,
				summary: "Morning HIIT",
			},
			autoResolveKey: `session:sess_${stamp}`,
		});

		// Run sweep with sales OFF duty (tests Case 4, 8, 9, 10, 11)
		setSalesStaffOnDutyOverride(() => false);
		await runLeadSlaAndEscalationSweep(now);

		const l4After = await Lead.findById(l4._id).lean();
		const a4After = await OperationalAlert.findById(a4._id).lean();
		assert(l4After?.status === LeadStatus.Converted, "Case 4: stale lead converted by sweep");
		assert(a4After?.status === AlertStatus.Resolved, "Case 4: stale open alert auto-resolved by sweep");

		const a5Alerts = await OperationalAlert.find({
			"relatedEntity.entityId": String(l5._id),
			status: AlertStatus.Open,
		}).lean();
		createdAlertIds.push(...a5Alerts.map((a) => a._id as mongoose.Types.ObjectId));
		assert(a5Alerts.length === 1, "Case 5/11: alert fired for existing-member new enquiry");
		const a5Alert = a5Alerts[0];
		assert(
			a5Alert?.title === `[Direct to Manager] Existing Member Enquiry: ${l5.leadName}`,
			`Case 11: off-duty title matches (${a5Alert?.title})`,
		);
		assert(
			Boolean(a5Alert?.message.includes("Personal Training 12 sessions")) &&
				Boolean(a5Alert?.message.includes("CLUB MEMBERSHIP 3 MONTHS")),
			"Case 5: alert message includes requested package AND current active plan",
		);

		const l8After = await Lead.findById(l8._id).lean();
		const a8Alerts = await OperationalAlert.find({
			"relatedEntity.entityId": String(l8._id),
			status: AlertStatus.Open,
		}).lean();
		createdAlertIds.push(...a8Alerts.map((a) => a._id as mongoose.Types.ObjectId));
		assert(l8After?.status === LeadStatus.New, "Case 8: expired member lead NOT auto-closed");
		assert(a8Alerts.length === 1, "Case 8: alert still fires for expired member");

		const a9Alerts = await OperationalAlert.find({
			"relatedEntity.entityId": String(l9._id),
			status: AlertStatus.Open,
		}).lean();
		createdAlertIds.push(...a9Alerts.map((a) => a._id as mongoose.Types.ObjectId));
		assert(
			a9Alerts.length === 1 && Boolean(a9Alerts[0]?.title.includes("Unclaimed Lead:")),
			"Case 9: normal non-member lead gets standard Unclaimed Lead alert",
		);

		const a10After = await OperationalAlert.findById(a10._id).lean();
		assert(a10After?.status === AlertStatus.Open, "Case 10: non-lead alert stays open");

		// Pure check for on-duty vs pre-purchase helper
		assert(
			isExistingMemberNewEnquiry({ tags: [], createdAt: tenDaysAgo }, { startDate: fiveDaysAgo }) === false,
			"Helper: pre-purchase lead without tag is stale",
		);
		assert(
			isExistingMemberNewEnquiry({ tags: [], createdAt: oneHourAgo }, { startDate: fiveDaysAgo }) === true,
			"Helper: post-purchase lead is new enquiry",
		);

		console.log("\n✅ All 11 edge cases passed!\n");
	} finally {
		setSalesStaffOnDutyOverride(null);
		await OperationalAlert.deleteMany({ _id: { $in: createdAlertIds } });
		await LeadActivity.deleteMany({ leadId: { $in: createdLeadIds } });
		await Invoice.deleteMany({ _id: { $in: createdInvoiceIds } });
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

runTests().catch((err) => {
	console.error(err);
	process.exit(1);
});
