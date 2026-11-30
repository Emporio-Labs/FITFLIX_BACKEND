import mongoose from "mongoose";
import Admin from "../src/models/Admin";
import BcaMetric from "../src/models/BcaMetric";
import Booking from "../src/models/Bookings";
import CreditTransaction from "../src/models/CreditTransaction";
import {
	BookingStatus,
	CreditTransactionSource,
	CreditTransactionType,
	Gender,
	InvoicePaymentMethod,
	InvoicePaymentStatus,
	LeadStatus,
	MembershipStatus,
} from "../src/models/Enums";
import Invoice from "../src/models/Invoice";
import Lead from "../src/models/Lead";
import Membership from "../src/models/Membership";
import Notification from "../src/models/Notification";
import PhoneChangeAudit from "../src/models/PhoneChangeAudit";
import RevokedSession from "../src/models/RevokedSession";
import User from "../src/models/User";
import {
	getJwtConfig,
	getJwtRefreshConfig,
	signAdminToken,
	signAuthToken,
	signRefreshToken,
	signStepUpToken,
} from "../src/utils/jwt";
import { hashPassword } from "../src/utils/password";
import {
	assert,
	fetchJson,
	startTestServer,
	type TestServerInstance,
} from "../tests/test-helpers";

/**
 * Comprehensive 10-edge-case verification script for Customer Mobile Number Amendment.
 *
 * All fixtures are synthetic, isolated with unique timestamps, and cleaned up
 * in `finally` — never relies on any existing local or production user data.
 *
 * Usage: bun run scripts/test-phone-amendment-edge-cases.ts
 */
async function run() {
	let server: TestServerInstance | null = null;
	const suffix = String(Date.now()).slice(-7);

	// 10-digit synthetic Indian mobile numbers (all starting with 9)
	const primaryInitialPhone = `910${suffix}`;
	const formattedTargetPhone = `920${suffix}`;
	const secondHopPhone = `930${suffix}`;
	const duplicateUserPhone = `940${suffix}`;
	const otherLeadPhone = `950${suffix}`;
	const legacyNewPhone = `960${suffix}`;
	const raceTargetPhone = `970${suffix}`;
	const adminPassword = "EdgeCaseAdminPass123!";

	const createdUserIds: string[] = [];
	const createdAdminIds: string[] = [];
	const createdLeadIds: string[] = [];
	const createdMembershipIds: string[] = [];
	const createdBookingIds: string[] = [];
	const createdInvoiceIds: string[] = [];
	const createdCreditTxIds: string[] = [];
	const createdBcaIds: string[] = [];

	try {
		server = await startTestServer();
		const jwtConfig = getJwtConfig()!;
		const refreshConfig = getJwtRefreshConfig()!;

		// Setup synthetic admins
		const admin1 = await Admin.create({
			adminName: "Edge Admin 1",
			email: `edge-admin1-${suffix}@fitflix.test`,
			phone: `901${suffix}`,
			passwordHash: await hashPassword(adminPassword),
		});
		const admin2 = await Admin.create({
			adminName: "Edge Admin 2",
			email: `edge-admin2-${suffix}@fitflix.test`,
			phone: `902${suffix}`,
			passwordHash: await hashPassword(adminPassword),
		});
		createdAdminIds.push(String(admin1._id), String(admin2._id));

		const admin1Bearer = signAdminToken(
			{ id: String(admin1._id), email: admin1.email, role: "admin" },
			jwtConfig,
		);
		const frontdeskBearer = signAuthToken(
			{
				id: String(admin2._id),
				email: admin2.email,
				role: "frontdesk",
			},
			jwtConfig,
		);
		const trainerBearer = signAuthToken(
			{
				id: new mongoose.Types.ObjectId().toString(),
				email: `trainer-${suffix}@fitflix.test`,
				role: "trainer",
			},
			jwtConfig,
		);

		const stepUpRes = await fetchJson(server.baseUrl, "/users/admin/step-up", {
			method: "POST",
			token: admin1Bearer,
			body: { password: adminPassword },
		});
		assert(
			stepUpRes.status === 200 && Boolean(stepUpRes.data.stepUpToken),
			"Setup: obtained valid admin step-up token",
		);
		const stepUpToken = stepUpRes.data.stepUpToken as string;

		const amendCall = async (
			userId: string,
			body: unknown,
			token = admin1Bearer,
			stepUp = stepUpToken,
		) => {
			const res = await fetch(`${server!.baseUrl}/users/${userId}/phone/admin`, {
				method: "PATCH",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${token}`,
					...(stepUp ? { "X-Step-Up-Token": stepUp } : {}),
				},
				body: JSON.stringify(body),
			});
			let data: Record<string, any> = {};
			try {
				data = (await res.json()) as Record<string, any>;
			} catch {}
			return { status: res.status, data };
		};

		// Primary user with full downstream records
		const primaryUser = await User.create({
			username: "Edge Primary Member",
			phone: primaryInitialPhone,
			firebaseUid: `mock_uid_91${primaryInitialPhone}`,
			phoneVerified: true,
			age: 30,
			gender: Gender.Male,
		});
		const primaryUserId = String(primaryUser._id);
		createdUserIds.push(primaryUserId);

		// User with cross-formatted phone (+91 and spaces) and NO firebaseUid
		const dupUser = await User.create({
			username: "Edge Duplicate Member",
			phone: `+91 ${duplicateUserPhone}`,
			phoneVerified: false,
			age: 26,
			gender: Gender.Female,
		});
		const dupUserId = String(dupUser._id);
		createdUserIds.push(dupUserId);

		// Legacy user with whitespace-only phone and no firebaseUid
		const legacyUser = await User.create({
			username: "Edge Legacy Blank Phone",
			phone: "   ",
			phoneVerified: false,
			age: 35,
			gender: Gender.Other,
		});
		const legacyUserId = String(legacyUser._id);
		createdUserIds.push(legacyUserId);

		// Extra users for concurrency race test
		const raceUserA = await User.create({
			username: "Edge Race A",
			phone: `981${suffix}`,
			age: 24,
			gender: Gender.Male,
		});
		const raceUserB = await User.create({
			username: "Edge Race B",
			phone: `982${suffix}`,
			age: 25,
			gender: Gender.Female,
		});
		createdUserIds.push(String(raceUserA._id), String(raceUserB._id));

		// Downstream records for primaryUser
		const primaryLead = await Lead.create({
			leadName: "Edge Primary Member",
			phone: primaryInitialPhone,
			status: LeadStatus.Converted,
			convertedUser: primaryUser._id,
		});
		const otherLead = await Lead.create({
			leadName: "Other Converted Member",
			phone: otherLeadPhone,
			status: LeadStatus.Converted,
			convertedUser: dupUser._id,
		});
		createdLeadIds.push(String(primaryLead._id), String(otherLead._id));

		const membership = await Membership.create({
			user: primaryUser._id,
			planName: "Edge Platinum",
			creditsIncluded: 30,
			creditsRemaining: 22,
			price: 4999,
			status: MembershipStatus.Active,
			startDate: new Date(),
			endDate: new Date(Date.now() + 60 * 86400_000),
		});
		createdMembershipIds.push(String(membership._id));

		const booking = await Booking.create({
			user: primaryUser._id,
			bookingDate: new Date(Date.now() + 86400_000),
			startTime: "09:00",
			endTime: "10:00",
			status: BookingStatus.Booked,
			creditCostSnapshot: 1,
			creditsBypassed: false,
		});
		createdBookingIds.push(String(booking._id));

		const invoice = await Invoice.create({
			invoiceNumber: `INV-EDGE-${suffix}`,
			userId: primaryUser._id,
			items: [{ name: "Edge Platinum", price: 4999, quantity: 1 }],
			subtotal: 4999,
			total: 4999,
			planSnapshot: {
				name: "Edge Platinum",
				durationInDays: 60,
				price: 4999,
				includedCredits: 30,
			},
			paymentStatus: InvoicePaymentStatus.PAID,
			paymentMethod: InvoicePaymentMethod.CARD,
		});
		createdInvoiceIds.push(String(invoice._id));

		const creditTx = await CreditTransaction.create({
			user: primaryUser._id,
			membership: membership._id,
			amount: 30,
			type: CreditTransactionType.AdminTopUp,
			sourceType: CreditTransactionSource.Admin,
			sourceId: admin1._id,
		});
		createdCreditTxIds.push(String(creditTx._id));

		const bca = await BcaMetric.create({
			userId: primaryUser._id,
			recordedAt: new Date(Date.now() - 86400_000),
			receivedAt: new Date(),
			patientPhone: `+91-${primaryInitialPhone}`,
			source: "activex",
		});
		createdBcaIds.push(String(bca._id));

		const userOldBearer = signAuthToken(
			{ id: primaryUserId, email: "", role: "user", tokenVersion: 0 },
			jwtConfig,
		);
		const userOldRefresh = signRefreshToken(
			{ id: primaryUserId, email: "", role: "user", tokenVersion: 0 },
			refreshConfig,
		);

		// ── EDGE CASE 01 ────────────────────────────────────────────────────────
		console.log("\n[Edge Case 01] Invalid phone formats & normalization");
		for (const badPhone of ["12345", "5123456789", "98ab543210", "   "]) {
			const res = await amendCall(primaryUserId, {
				phone: badPhone,
				reason: "Verified member ID at front desk",
			});
			assert(
				res.status === 400,
				`Rejects invalid phone "${badPhone}" with 400 (got ${res.status})`,
			);
		}

		// ── EDGE CASE 02 ────────────────────────────────────────────────────────
		console.log("\n[Edge Case 02] Deployed-app PATCH /users/:id no-op vs bypass");
		const formattedSameRes = await fetchJson(
			server.baseUrl,
			`/users/${primaryUserId}`,
			{
				method: "PATCH",
				token: userOldBearer,
				body: {
					username: "Edge Primary Member Edited",
					phone: `+91 ${primaryInitialPhone}`,
				},
			},
		);
		assert(
			formattedSameRes.status === 200,
			`User PATCH /users/:id with equivalent formatted phone succeeds as no-op (got ${formattedSameRes.status})`,
		);

		const userPhoneSwapRes = await fetchJson(
			server.baseUrl,
			`/users/${primaryUserId}`,
			{
				method: "PATCH",
				token: userOldBearer,
				body: { phone: formattedTargetPhone },
			},
		);
		assert(
			userPhoneSwapRes.status === 403 &&
				userPhoneSwapRes.data.code === "PHONE_CHANGE_REQUIRES_VERIFICATION",
			`User PATCH /users/:id changing phone blocked with 403 (got ${userPhoneSwapRes.status})`,
		);

		const adminGenericSwapRes = await fetchJson(
			server.baseUrl,
			`/users/${primaryUserId}`,
			{
				method: "PATCH",
				token: admin1Bearer,
				body: { phone: formattedTargetPhone },
			},
		);
		assert(
			adminGenericSwapRes.status === 400 &&
				adminGenericSwapRes.data.code === "USE_DEDICATED_PHONE_AMEND_ENDPOINT",
			`Admin PATCH /users/:id changing phone rejected with 400 pointing to dedicated endpoint (got ${adminGenericSwapRes.status})`,
		);

		// ── EDGE CASE 03 ────────────────────────────────────────────────────────
		console.log("\n[Edge Case 03] RBAC, step-up token, and reason guards");
		for (const [label, tok] of [
			["user", userOldBearer],
			["frontdesk", frontdeskBearer],
			["trainer", trainerBearer],
		] as const) {
			const res = await amendCall(
				primaryUserId,
				{ phone: formattedTargetPhone, reason: "Verified ID at front desk" },
				tok,
				stepUpToken,
			);
			assert(
				res.status === 403,
				`Role "${label}" blocked from admin phone amend with 403 (got ${res.status})`,
			);
		}

		const noStepUp = await amendCall(
			primaryUserId,
			{ phone: formattedTargetPhone, reason: "Verified ID at front desk" },
			admin1Bearer,
			"",
		);
		assert(
			noStepUp.status === 401 && noStepUp.data.code === "STEP_UP_REQUIRED",
			`Missing step-up token rejected with 401 (got ${noStepUp.status})`,
		);

		const otherAdminStepUp = signStepUpToken(String(admin2._id), jwtConfig);
		const mismatchedStepUp = await amendCall(
			primaryUserId,
			{ phone: formattedTargetPhone, reason: "Verified ID at front desk" },
			admin1Bearer,
			otherAdminStepUp,
		);
		assert(
			mismatchedStepUp.status === 401 &&
				mismatchedStepUp.data.code === "STEP_UP_REQUIRED",
			`Step-up token minted by a different admin is rejected with 401 (got ${mismatchedStepUp.status})`,
		);

		const shortReason = await amendCall(primaryUserId, {
			phone: formattedTargetPhone,
			reason: "  ok  ",
		});
		assert(
			shortReason.status === 400 && shortReason.data.code === "VALIDATION_ERROR",
			`Reason shorter than 5 chars rejected with 400 (got ${shortReason.status})`,
		);

		// ── EDGE CASE 04 ────────────────────────────────────────────────────────
		console.log("\n[Edge Case 04] Cross-format duplicate User collision (even without firebaseUid)");
		for (const variant of [
			duplicateUserPhone,
			`0${duplicateUserPhone}`,
			`+91-${duplicateUserPhone}`,
		]) {
			const dupRes = await amendCall(primaryUserId, {
				phone: variant,
				reason: "Verified member ID at front desk",
			});
			assert(
				dupRes.status === 409 && dupRes.data.code === "PHONE_ALREADY_EXISTS",
				`Duplicate phone variant "${variant}" blocked with 409 (got ${dupRes.status})`,
			);
		}

		// ── EDGE CASE 05 ────────────────────────────────────────────────────────
		console.log("\n[Edge Case 05] Converted Lead collision vs same-user Lead sync");
		const leadCollisionRes = await amendCall(primaryUserId, {
			phone: otherLeadPhone,
			reason: "Verified member ID at front desk",
		});
		assert(
			leadCollisionRes.status === 409 &&
				leadCollisionRes.data.code === "PHONE_LINKED_TO_OTHER_LEAD",
			`Phone tied to another converted Lead rejected with 409 (got ${leadCollisionRes.status})`,
		);

		// ── EDGE CASE 06 ────────────────────────────────────────────────────────
		console.log("\n[Edge Case 06] Same-number no-op & invalid/non-existent user IDs");
		const sameRes = await amendCall(primaryUserId, {
			phone: `+91-${primaryInitialPhone}`,
			reason: "Verified member ID at front desk",
		});
		assert(
			sameRes.status === 400 && sameRes.data.code === "SAME_PHONE_NUMBER",
			`Amending to formatted current number rejected with 400 SAME_PHONE_NUMBER (got ${sameRes.status})`,
		);

		const badIdRes = await amendCall("not-an-object-id", {
			phone: formattedTargetPhone,
			reason: "Verified member ID at front desk",
		});
		assert(
			badIdRes.status === 400 && badIdRes.data.code === "VALIDATION_ERROR",
			`Invalid ObjectId rejected with 400 (got ${badIdRes.status})`,
		);

		const missingIdRes = await amendCall(
			new mongoose.Types.ObjectId().toString(),
			{
				phone: formattedTargetPhone,
				reason: "Verified member ID at front desk",
			},
		);
		assert(
			missingIdRes.status === 404 && missingIdRes.data.code === "NOT_FOUND",
			`Non-existent user returns 404 (got ${missingIdRes.status})`,
		);

		// ── EDGE CASE 07 ────────────────────────────────────────────────────────
		console.log("\n[Edge Case 07] Legacy account with blank/whitespace phone");
		const legacyRes = await amendCall(legacyUserId, {
			phone: `+91 ${legacyNewPhone}`,
			reason: "Backfilling verified mobile for legacy email member",
		});
		assert(
			legacyRes.status === 200 && legacyRes.data.user?.phone === legacyNewPhone,
			`Legacy blank-phone user amended cleanly to ${legacyNewPhone} (got ${legacyRes.status})`,
		);
		const legacyHistory = await fetchJson(
			server.baseUrl,
			`/users/${legacyUserId}/phone-history`,
			{ token: admin1Bearer },
		);
		assert(
			legacyHistory.status === 200 &&
				legacyHistory.data.history?.length === 1 &&
				legacyHistory.data.history[0].oldPhone === "",
			"Audit row saves empty oldPhone cleanly without validation failure",
		);

		// ── EDGE CASE 08 ────────────────────────────────────────────────────────
		console.log("\n[Edge Case 08] Concurrent race condition targeting same new number");
		const [raceResA, raceResB] = await Promise.all([
			amendCall(String(raceUserA._id), {
				phone: raceTargetPhone,
				reason: "Concurrent admin amend A",
			}),
			amendCall(String(raceUserB._id), {
				phone: `+91 ${raceTargetPhone}`,
				reason: "Concurrent admin amend B",
			}),
		]);
		const raceStatuses = [raceResA.status, raceResB.status].sort();
		assert(
			raceStatuses[0] === 200 && raceStatuses[1] === 409,
			`Concurrent amendments to same phone yield exactly one 200 and one 409 (got [${raceStatuses.join(", ")}])`,
		);

		// ── EDGE CASE 09 ────────────────────────────────────────────────────────
		console.log("\n[Edge Case 09] Multi-hop session invalidation, SIM lockout/rebind, & record preservation");
		const hop1Res = await amendCall(primaryUserId, {
			phone: `0${formattedTargetPhone}`,
			reason: "Customer lost old SIM; verified government ID at desk",
		});
		assert(
			hop1Res.status === 200 &&
				hop1Res.data.user?.phone === formattedTargetPhone,
			`Hop 1 normalized 0-prefixed phone to ${formattedTargetPhone} (got ${hop1Res.status})`,
		);

		const oldJwtRes = await fetchJson(server.baseUrl, "/users/me", {
			token: userOldBearer,
		});
		assert(
			oldJwtRes.status === 401 &&
				oldJwtRes.data.code === "SESSION_INVALIDATED",
			`Old access JWT rejected with 401 SESSION_INVALIDATED (got ${oldJwtRes.status})`,
		);

		const oldRefreshRes = await fetchJson(server.baseUrl, "/auth/refresh", {
			method: "POST",
			body: { refreshToken: userOldRefresh },
		});
		assert(
			oldRefreshRes.status === 401 &&
				oldRefreshRes.data.code === "SESSION_INVALIDATED",
			`Old refresh token rejected with 401 SESSION_INVALIDATED (got ${oldRefreshRes.status})`,
		);

		const oldSimVerify = await fetchJson(server.baseUrl, "/auth/phone/verify", {
			method: "POST",
			body: { firebaseIdToken: `mock-token-+91${primaryInitialPhone}` },
		});
		assert(
			oldSimVerify.status === 200 && oldSimVerify.data.isNewUser === true,
			"Old SIM cannot log into amended account",
		);

		const hop1Login = await fetchJson(server.baseUrl, "/auth/phone/verify", {
			method: "POST",
			body: { firebaseIdToken: `mock-token-+91${formattedTargetPhone}` },
		});
		assert(
			hop1Login.status === 200 &&
				hop1Login.data.isNewUser === false &&
				hop1Login.data.user?.id === primaryUserId,
			"New SIM logs into exact existing User._id and rebinds firebaseUid",
		);
		const hop1Bearer = hop1Login.data.accessToken as string;

		const updatedLead = await Lead.findById(primaryLead._id).lean<{
			phone?: string;
		}>();
		assert(
			updatedLead?.phone === formattedTargetPhone,
			"Converted Lead for primary user synced to new phone",
		);

		// Second amendment hop (B -> C) must invalidate Hop 1's fresh JWT too
		const hop2Res = await amendCall(primaryUserId, {
			phone: `91${secondHopPhone}`,
			reason: "Second verified number change request at club",
		});
		assert(
			hop2Res.status === 200 && hop2Res.data.user?.phone === secondHopPhone,
			`Hop 2 normalized 91-prefixed phone to ${secondHopPhone} (got ${hop2Res.status})`,
		);

		const hop1Invalidated = await fetchJson(server.baseUrl, "/users/me", {
			token: hop1Bearer,
		});
		assert(
			hop1Invalidated.status === 401 &&
				hop1Invalidated.data.code === "SESSION_INVALIDATED",
			`Hop 1 JWT invalidated after Hop 2 amendment (got ${hop1Invalidated.status})`,
		);

		const hop2Login = await fetchJson(server.baseUrl, "/auth/phone/verify", {
			method: "POST",
			body: { firebaseIdToken: `mock-token-+91${secondHopPhone}` },
		});
		assert(
			hop2Login.status === 200 &&
				hop2Login.data.user?.id === primaryUserId &&
				Boolean(hop2Login.data.accessToken),
			"Hop 2 SIM logs into same User._id",
		);
		const hop2Bearer = hop2Login.data.accessToken as string;

		const [membershipsRes, bookingsRes, creditsRes, bcaRes, invCheck] =
			await Promise.all([
				fetchJson(server.baseUrl, "/memberships/me", { token: hop2Bearer }),
				fetchJson(server.baseUrl, "/bookings/me", { token: hop2Bearer }),
				fetchJson(server.baseUrl, "/credits/me/balance", {
					token: hop2Bearer,
				}),
				fetchJson(server.baseUrl, "/users/me/bca-metrics", {
					token: hop2Bearer,
				}),
				Invoice.findById(invoice._id).lean<{ userId?: mongoose.Types.ObjectId }>(),
			]);

		assert(
			membershipsRes.status === 200 &&
				membershipsRes.data.memberships?.some(
					(m: { _id?: string; id?: string }) =>
						(m._id || m.id) === String(membership._id),
				),
			"Membership preserved across multi-hop amendments",
		);
		assert(
			bookingsRes.status === 200 &&
				bookingsRes.data.bookings?.some(
					(b: { _id?: string; id?: string }) =>
						(b._id || b.id) === String(booking._id),
				),
			"Booking preserved across multi-hop amendments",
		);
		assert(
			creditsRes.status === 200 && creditsRes.data.totalRemaining === 22,
			"Credits preserved across multi-hop amendments",
		);
		assert(
			bcaRes.status === 200 && bcaRes.data.history?.length === 1,
			"Historical BCA metrics preserved across multi-hop amendments",
		);
		assert(
			String(invCheck?.userId) === primaryUserId,
			"Invoice preserved and linked to User._id",
		);

		// ── EDGE CASE 10 ────────────────────────────────────────────────────────
		console.log("\n[Edge Case 10] Audit history ordering, RBAC, & append-only immutability");
		const adminHist = await fetchJson(
			server.baseUrl,
			`/users/${primaryUserId}/phone-history`,
			{ token: admin1Bearer },
		);
		const frontdeskHist = await fetchJson(
			server.baseUrl,
			`/users/${primaryUserId}/phone-history`,
			{ token: frontdeskBearer },
		);
		const userHist = await fetchJson(
			server.baseUrl,
			`/users/${primaryUserId}/phone-history`,
			{ token: hop2Bearer },
		);
		const trainerHist = await fetchJson(
			server.baseUrl,
			`/users/${primaryUserId}/phone-history`,
			{ token: trainerBearer },
		);

		assert(
			adminHist.status === 200 &&
				frontdeskHist.status === 200 &&
				adminHist.data.history?.length === 2 &&
				adminHist.data.history[0].newPhone === secondHopPhone &&
				adminHist.data.history[1].newPhone === formattedTargetPhone,
			"History accessible to admin & frontdesk and ordered newest-first",
		);
		assert(
			userHist.status === 403 && trainerHist.status === 403,
			`History blocked for user (${userHist.status}) and trainer (${trainerHist.status})`,
		);

		let blockedMutations = 0;
		for (const op of [
			() =>
				PhoneChangeAudit.updateOne(
					{ userId: primaryUserId },
					{ $set: { reason: "tamper" } },
				),
			() =>
				PhoneChangeAudit.findOneAndUpdate(
					{ userId: primaryUserId },
					{ $set: { newPhone: "9999999999" } },
				),
			() => PhoneChangeAudit.deleteMany({ userId: primaryUserId }),
		]) {
			try {
				await op();
			} catch {
				blockedMutations += 1;
			}
		}
		assert(
			blockedMutations === 3,
			"PhoneChangeAudit blocks updateOne, findOneAndUpdate, and deleteMany",
		);

		console.log("\n🎉 All 10 edge cases for mobile number amendment passed!");
	} finally {
		if (createdUserIds.length > 0) {
			const objIds = createdUserIds.map((id) => new mongoose.Types.ObjectId(id));
			await Promise.all([
				PhoneChangeAudit.collection
					.deleteMany({ userId: { $in: objIds } })
					.catch(() => {}),
				RevokedSession.deleteMany({ userId: { $in: objIds } }).catch(() => {}),
				Notification.deleteMany({ userId: { $in: objIds } }).catch(() => {}),
				BcaMetric.deleteMany({ _id: { $in: createdBcaIds } }).catch(() => {}),
				CreditTransaction.deleteMany({ _id: { $in: createdCreditTxIds } }).catch(
					() => {},
				),
				Invoice.deleteMany({ _id: { $in: createdInvoiceIds } }).catch(() => {}),
				Booking.deleteMany({ _id: { $in: createdBookingIds } }).catch(() => {}),
				Membership.deleteMany({ _id: { $in: createdMembershipIds } }).catch(
					() => {},
				),
				Lead.deleteMany({ _id: { $in: createdLeadIds } }).catch(() => {}),
				User.deleteMany({ _id: { $in: objIds } }).catch(() => {}),
			]);
		}
		if (createdAdminIds.length > 0) {
			await Admin.deleteMany({ _id: { $in: createdAdminIds } }).catch(() => {});
		}
		if (server) {
			await server.close();
		}
		await mongoose.disconnect().catch(() => {});
	}
	process.exit(0);
}

run().catch((err) => {
	console.error(err);
	process.exit(1);
});
