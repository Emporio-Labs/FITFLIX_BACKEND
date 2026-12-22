import { config } from "dotenv";
import mongoose from "mongoose";
import { autoResolveOperationalAlerts } from "../src/controllers/operational-alert.controller";
import { AlertStatus, LeadStatus } from "../src/models/Enums";
import Lead from "../src/models/Lead";
import OperationalAlert from "../src/models/OperationalAlert";
import { logLeadActivity } from "../src/services/lead-activity.service";
import connectDB from "../src/utils/db";
import {
	getActiveMembershipForLead,
	isExistingMemberNewEnquiry,
} from "../src/utils/lead-member-sync";

config();

const COMMIT = process.argv.slice(2).includes("--commit");
const REASON = "Backfill: already an active member";

async function main() {
	const now = new Date();
	try {
		await connectDB();

		const openLeads = await Lead.find({
			status: { $nin: [LeadStatus.Converted, LeadStatus.Lost] },
		})
			.select(
				"_id leadName phone email status tags interestedIn createdAt locationId convertedUser",
			)
			.lean();

		const stalePrePurchase: Array<{
			lead: (typeof openLeads)[number];
			activeMembership: NonNullable<
				Awaited<ReturnType<typeof getActiveMembershipForLead>>
			>;
			openAlertCount: number;
		}> = [];

		const existingMemberEnquiries: Array<{
			lead: (typeof openLeads)[number];
			activeMembership: NonNullable<
				Awaited<ReturnType<typeof getActiveMembershipForLead>>
			>;
			openAlertCount: number;
		}> = [];

		for (const lead of openLeads) {
			const activeMembership = await getActiveMembershipForLead(lead, now);
			if (!activeMembership) continue;

			const leadIdStr = String(lead._id);
			const openAlertCount = await OperationalAlert.countDocuments({
				$or: [
					{ autoResolveKey: `lead:${leadIdStr}` },
					{
						"relatedEntity.entityType": "lead",
						"relatedEntity.entityId": leadIdStr,
					},
				],
				status: { $in: [AlertStatus.Open, AlertStatus.Acknowledged] },
			});

			if (isExistingMemberNewEnquiry(lead, activeMembership)) {
				existingMemberEnquiries.push({ lead, activeMembership, openAlertCount });
			} else {
				stalePrePurchase.push({ lead, activeMembership, openAlertCount });
			}
		}

		console.log(
			`\n[cleanup-converted-lead-alerts] Mode: ${COMMIT ? "COMMIT" : "DRY-RUN (pass --commit to apply)"}`,
		);
		console.log(`Scanned open leads: ${openLeads.length}`);
		console.log(`Stale pre-purchase leads: ${stalePrePurchase.length}`);
		console.log(
			`Existing-member NEW enquiries (preserved, NEVER auto-closed): ${existingMemberEnquiries.length}`,
		);

		if (stalePrePurchase.length > 0) {
			console.log("\n--- Stale Pre-Purchase Leads ---");
			for (const item of stalePrePurchase) {
				console.log(
					`  • ${item.lead.leadName} (${item.lead.phone || item.lead.email || "no contact"}) | status=${item.lead.status} | created=${new Date(item.lead.createdAt).toISOString().slice(0, 10)} | plan="${item.activeMembership.planName}" (starts ${item.activeMembership.startDate.toISOString().slice(0, 10)}) | openAlerts=${item.openAlertCount}`,
				);
			}
		}

		if (existingMemberEnquiries.length > 0) {
			console.log("\n--- Existing-Member New Enquiries (KEEP OPEN) ---");
			for (const item of existingMemberEnquiries) {
				console.log(
					`  • ${item.lead.leadName} (${item.lead.phone || item.lead.email || "no contact"}) | interestedIn="${item.lead.interestedIn || "-"}" | tags=[${(item.lead.tags || []).join(",")}] | activePlan="${item.activeMembership.planName}" | openAlerts=${item.openAlertCount}`,
				);
			}
		}

		if (!COMMIT) {
			console.log("\nDry-run complete. No documents were modified.");
			return;
		}

		let convertedLeads = 0;
		let resolvedAlerts = 0;

		for (const item of stalePrePurchase) {
			const leadIdStr = String(item.lead._id);
			const updated = await Lead.findByIdAndUpdate(
				item.lead._id,
				{
					$set: {
						status: LeadStatus.Converted,
						convertedUser: item.activeMembership.user,
						isEscalated: false,
					},
				},
				{ returnDocument: "after" },
			);
			if (updated) {
				convertedLeads++;
				await logLeadActivity({
					leadId: updated._id,
					locationId: updated.locationId,
					type: "system",
					outcome: "converted",
					label: REASON,
					statusFrom: item.lead.status,
					statusTo: LeadStatus.Converted,
				});
			}
			resolvedAlerts += await autoResolveOperationalAlerts(
				"lead",
				leadIdStr,
				REASON,
			);
		}

		console.log(
			`\nCommitted: converted ${convertedLeads} stale pre-purchase lead(s), resolved ${resolvedAlerts} open alert(s).`,
		);
	} finally {
		await mongoose.disconnect();
	}
}

main().catch((error) => {
	console.error("[cleanup-converted-lead-alerts] Failed:", error);
	process.exit(1);
});
