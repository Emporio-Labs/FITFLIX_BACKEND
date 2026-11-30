import mongoose from "mongoose";
import Admin from "../src/models/Admin";
import CreditTransaction from "../src/models/CreditTransaction";
import {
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
import { getJwtConfig, getJwtRefreshConfig, signAdminToken, signAuthToken, signRefreshToken } from "../src/utils/jwt";
import { hashPassword } from "../src/utils/password";
import {
	assert,
	fetchJson,
	startTestServer,
	type TestServerInstance,
} from "./test-helpers";

/**
 * Phase 1 integration tests for mobile number amendment.
 * Uses synthetic users created & deleted within this test run; never depends
 * on any existing local or production database records.
 */
async function run() {
	let server: TestServerInstance | null = null;

	const suffix = String(Date.now()).slice(-7);
	const oldPhone = `911${suffix}`;
	const newPhone = `922${suffix}`;
	const otherPhone = `933${suffix}`;
	const adminPassword = "TestAdminPassword123!";

	let adminId = "";
	let primaryUserId = "";
	let otherUserId = "";
	let leadId = "";
	let membershipId = "";
	let invoiceId = "";
	let creditTxId = "";

	try {
		server = await startTestServer();
		const jwtConfig = getJwtConfig()!;
		const refreshConfig = getJwtRefreshConfig()!;

		// 1. Create synthetic Admin, two Users, a converted Lead, Membership, Invoice, CreditTx.
		const adminDoc = await Admin.create({
			adminName: "Test Admin",
			email: `admin-phone-test-${suffix}@fitflix.test`,
			phone: `900${suffix}`,
			passwordHash: await hashPassword(adminPassword),
		});
		adminId = String(adminDoc._id);

		const oldFirebaseUid = `mock_uid_91${oldPhone}`;
		const primaryUser = await User.create({
			username: "Synthetic Member One",
			phone: oldPhone,
			firebaseUid: oldFirebaseUid,
			phoneVerified: true,
			age: 29,
			gender: Gender.Male,
		});
		primaryUserId = String(primaryUser._id);

		const otherUser = await User.create({
			username: "Synthetic Member Two",
			phone: otherPhone,
			firebaseUid: `mock_uid_91${otherPhone}`,
			phoneVerified: true,
			age: 31,
			gender: Gender.Female,
		});
		otherUserId = String(otherUser._id);

		const leadDoc = await Lead.create({
			leadName: "Synthetic Member One",
			phone: oldPhone,
			status: LeadStatus.Converted,
			convertedUser: primaryUser._id,
		});
		leadId = String(leadDoc._id);

		const membershipDoc = await Membership.create({
			user: primaryUser._id,
			planName: "Test Gold",
			creditsIncluded: 20,
			creditsRemaining: 15,
			price: 1000,
			status: MembershipStatus.Active,
			startDate: new Date(),
			endDate: new Date(Date.now() + 30 * 86400_000),
		});
		membershipId = String(membershipDoc._id);

		const invoiceDoc = await Invoice.create({
			invoiceNumber: `INV-PH-${suffix}`,
			userId: primaryUser._id,
			items: [{ name: "Test Gold", price: 1000, quantity: 1 }],
			subtotal: 1000,
			total: 1000,
			planSnapshot: {
				name: "Test Gold",
				durationInDays: 30,
				price: 1000,
				includedCredits: 20,
			},
			paymentStatus: InvoicePaymentStatus.PAID,
			paymentMethod: InvoicePaymentMethod.UPI,
		});
		invoiceId = String(invoiceDoc._id);

		const creditTxDoc = await CreditTransaction.create({
			user: primaryUser._id,
			membership: membershipDoc._id,
			amount: 20,
			type: CreditTransactionType.AdminTopUp,
			sourceType: CreditTransactionSource.Admin,
			sourceId: adminDoc._id,
		});
		creditTxId = String(creditTxDoc._id);

		const adminBearer = signAdminToken(
			{ id: adminId, email: adminDoc.email, role: "admin" },
			jwtConfig,
		);
		const userOldBearer = signAuthToken(
			{ id: primaryUserId, email: "", role: "user", tokenVersion: 0 },
			jwtConfig,
		);
		const userOldRefresh = signRefreshToken(
			{ id: primaryUserId, email: "", role: "user", tokenVersion: 0 },
			refreshConfig,
		);

		console.log("\n1. Deployed-app backward compatibility & PATCH /users/:id guards");
		const noopRes = await fetchJson(server.baseUrl, `/users/${primaryUserId}`, {
			method: "PATCH",
			token: userOldBearer,
			body: { username: "Synthetic Member One Updated", phone: oldPhone },
		});
		assert(
			noopRes.status === 200,
			`PATCH /users/:id with unchanged phone succeeds (got ${noopRes.status})`,
		);

		const userBypassRes = await fetchJson(
			server.baseUrl,
			`/users/${primaryUserId}`,
			{
				method: "PATCH",
				token: userOldBearer,
				body: { phone: newPhone },
			},
		);
		assert(
			userBypassRes.status === 403 &&
				userBypassRes.data.code === "PHONE_CHANGE_REQUIRES_VERIFICATION",
			`PATCH /users/:id as user changing phone is blocked with 403 (got ${userBypassRes.status})`,
		);

		const adminGenericRes = await fetchJson(
			server.baseUrl,
			`/users/${primaryUserId}`,
			{
				method: "PATCH",
				token: adminBearer,
				body: { phone: newPhone },
			},
		);
		assert(
			adminGenericRes.status === 400 &&
				adminGenericRes.data.code === "USE_DEDICATED_PHONE_AMEND_ENDPOINT",
			`PATCH /users/:id as admin changing phone points to dedicated endpoint (got ${adminGenericRes.status})`,
		);

		console.log("\n2. Admin step-up & step-up enforcement");
		const noStepUpRes = await fetchJson(
			server.baseUrl,
			`/users/${primaryUserId}/phone/admin`,
			{
				method: "PATCH",
				token: adminBearer,
				body: { phone: newPhone, reason: "Verified ID at front desk" },
			},
		);
		assert(
			noStepUpRes.status === 401 &&
				noStepUpRes.data.code === "STEP_UP_REQUIRED",
			`Missing X-Step-Up-Token is rejected with 401 (got ${noStepUpRes.status})`,
		);

		const badStepUpRes = await fetchJson(
			server.baseUrl,
			"/users/admin/step-up",
			{
				method: "POST",
				token: adminBearer,
				body: { password: "wrong-password" },
			},
		);
		assert(
			badStepUpRes.status === 401,
			`Wrong admin password rejected on step-up (got ${badStepUpRes.status})`,
		);

		const goodStepUpRes = await fetchJson(
			server.baseUrl,
			"/users/admin/step-up",
			{
				method: "POST",
				token: adminBearer,
				body: { password: adminPassword },
			},
		);
		assert(
			goodStepUpRes.status === 200 && Boolean(goodStepUpRes.data.stepUpToken),
			"Valid admin password returns stepUpToken",
		);
		const stepUpToken = goodStepUpRes.data.stepUpToken as string;

		const patchWithStepUp = async (body: unknown) => {
			const res = await fetch(
				`${server!.baseUrl}/users/${primaryUserId}/phone/admin`,
				{
					method: "PATCH",
					headers: {
						"Content-Type": "application/json",
						Authorization: `Bearer ${adminBearer}`,
						"X-Step-Up-Token": stepUpToken,
					},
					body: JSON.stringify(body),
				},
			);
			return { status: res.status, data: (await res.json()) as Record<string, any> };
		};

		console.log("\n3. Duplicate number protection & validation");
		const dupRes = await patchWithStepUp({
			phone: `+91 ${otherPhone}`,
			reason: "Verified member request",
		});
		assert(
			dupRes.status === 409 && dupRes.data.code === "PHONE_ALREADY_EXISTS",
			`Duplicate mobile number blocked with 409 (got ${dupRes.status})`,
		);

		const sameRes = await patchWithStepUp({
			phone: oldPhone,
			reason: "Verified member request",
		});
		assert(
			sameRes.status === 400 && sameRes.data.code === "SAME_PHONE_NUMBER",
			`Same phone number rejected with 400 (got ${sameRes.status})`,
		);

		console.log("\n4. Successful admin mobile number amendment");
		const amendRes = await patchWithStepUp({
			phone: `+91-${newPhone}`,
			reason: "Member lost old SIM; verified photo ID at club desk",
		});
		assert(
			amendRes.status === 200 && amendRes.data.user?.phone === newPhone,
			`Amend succeeds and normalizes phone to ${newPhone} (got ${amendRes.status})`,
		);

		const dbUserAfter = await User.findById(primaryUserId)
			.select("+tokenVersion")
			.lean<{
				phone?: string;
				firebaseUid?: string;
				phoneVerified?: boolean;
				tokenVersion?: number;
			} | null>();
		assert(
			dbUserAfter?.phone === newPhone &&
				dbUserAfter?.firebaseUid === undefined &&
				dbUserAfter?.phoneVerified === false &&
				dbUserAfter?.tokenVersion === 1,
			"User doc clears firebaseUid, resets phoneVerified, and increments tokenVersion",
		);

		const dbLeadAfter = await Lead.findById(leadId).lean<{ phone?: string }>();
		assert(
			dbLeadAfter?.phone === newPhone,
			"Converted Lead phone synced to new number",
		);

		console.log("\n5. Session invalidation & old-SIM lockout");
		const oldSessionCheck = await fetchJson(server.baseUrl, "/users/me", {
			token: userOldBearer,
		});
		assert(
			oldSessionCheck.status === 401 &&
				oldSessionCheck.data.code === "SESSION_INVALIDATED",
			`Old member JWT rejected with 401 SESSION_INVALIDATED (got ${oldSessionCheck.status})`,
		);

		const oldRefreshCheck = await fetchJson(server.baseUrl, "/auth/refresh", {
			method: "POST",
			body: { refreshToken: userOldRefresh },
		});
		assert(
			oldRefreshCheck.status === 401 &&
				oldRefreshCheck.data.code === "SESSION_INVALIDATED",
			`Old refresh token rejected with 401 SESSION_INVALIDATED (got ${oldRefreshCheck.status})`,
		);

		const oldSimLogin = await fetchJson(server.baseUrl, "/auth/phone/verify", {
			method: "POST",
			body: { firebaseIdToken: `mock-token-+91${oldPhone}` },
		});
		assert(
			oldSimLogin.status === 200 && oldSimLogin.data.isNewUser === true,
			"Old SIM cannot log into amended account (treated as isNewUser: true)",
		);

		console.log("\n6. New SIM login, UID binding, & record preservation");
		const newSimLogin = await fetchJson(server.baseUrl, "/auth/phone/verify", {
			method: "POST",
			body: { firebaseIdToken: `mock-token-+91${newPhone}` },
		});
		assert(
			newSimLogin.status === 200 &&
				newSimLogin.data.isNewUser === false &&
				newSimLogin.data.user?.id === primaryUserId &&
				Boolean(newSimLogin.data.accessToken),
			"New SIM logs into the exact existing User._id and returns fresh JWT",
		);

		const newBearer = newSimLogin.data.accessToken as string;
		const meRes = await fetchJson(server.baseUrl, "/users/me", {
			token: newBearer,
		});
		assert(
			meRes.status === 200 && meRes.data.user?.phone === newPhone,
			"New JWT works on /users/me and returns updated phone",
		);

		const membershipsRes = await fetchJson(
			server.baseUrl,
			"/memberships/me",
			{ token: newBearer },
		);
		assert(
			membershipsRes.status === 200 &&
				Array.isArray(membershipsRes.data.memberships) &&
				membershipsRes.data.memberships.some(
					(m: { _id?: string; id?: string }) =>
						(m._id || m.id) === membershipId,
				),
			"Existing Membership preserved under new login session",
		);

		const creditsRes = await fetchJson(
			server.baseUrl,
			"/credits/me/balance",
			{ token: newBearer },
		);
		assert(
			creditsRes.status === 200 && creditsRes.data.totalRemaining === 15,
			"Existing credits balance preserved",
		);

		const dbInvoice = await Invoice.findById(invoiceId).lean<{
			userId?: mongoose.Types.ObjectId;
		}>();
		assert(
			String(dbInvoice?.userId) === primaryUserId,
			"Existing Invoice remains linked to User._id",
		);

		console.log("\n7. Immutable audit log & history endpoint");
		const historyRes = await fetchJson(
			server.baseUrl,
			`/users/${primaryUserId}/phone-history`,
			{ token: adminBearer },
		);
		assert(
			historyRes.status === 200 &&
				Array.isArray(historyRes.data.history) &&
				historyRes.data.history.length === 1 &&
				historyRes.data.history[0].oldPhone === oldPhone &&
				historyRes.data.history[0].newPhone === newPhone,
			"Phone history endpoint returns immutable audit row",
		);

		const userHistoryForbidden = await fetchJson(
			server.baseUrl,
			`/users/${primaryUserId}/phone-history`,
			{ token: newBearer },
		);
		assert(
			userHistoryForbidden.status === 403,
			"Regular user cannot access staff phone-history endpoint",
		);

		let appendOnlyBlocked = false;
		try {
			await PhoneChangeAudit.updateOne(
				{ userId: primaryUserId },
				{ $set: { reason: "tampered" } },
			);
		} catch {
			appendOnlyBlocked = true;
		}
		assert(
			appendOnlyBlocked,
			"PhoneChangeAudit append-only guard blocks mutations",
		);

		console.log("\n🎉 All Phase 1 phone amendment tests passed!");
	} finally {
		// Clean up all synthetic test documents.
		if (primaryUserId || otherUserId) {
			const userIds = [primaryUserId, otherUserId].filter(Boolean);
			await Promise.all([
				PhoneChangeAudit.collection
					.deleteMany({
						userId: {
							$in: userIds.map((id) => new mongoose.Types.ObjectId(id)),
						},
					})
					.catch(() => {}),
				RevokedSession.deleteMany({ userId: { $in: userIds } }).catch(() => {}),
				Notification.deleteMany({ userId: { $in: userIds } }).catch(() => {}),
				CreditTransaction.deleteMany({ _id: creditTxId }).catch(() => {}),
				Invoice.deleteMany({ _id: invoiceId }).catch(() => {}),
				Membership.deleteMany({ _id: membershipId }).catch(() => {}),
				Lead.deleteMany({ _id: leadId }).catch(() => {}),
				User.deleteMany({ _id: { $in: userIds } }).catch(() => {}),
			]);
		}
		if (adminId) {
			await Admin.deleteMany({ _id: adminId }).catch(() => {});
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
