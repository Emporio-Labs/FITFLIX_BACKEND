/**
 * Meal-log preview cards in chat (Phase 2 US-TN-09): a member shares one of
 * their logged meals; the trainer/nutritionist sees a card built server-side
 * from that log (meal, date, foods, macros).
 *
 *   TEST_MONGODB_URL=mongodb://127.0.0.1:27018/chatmeal bun run test:chat-meal-log
 */
import mongoose from "mongoose";
import { sendSchema } from "../src/controllers/chat.controller";
import { MembershipStatus } from "../src/models/Enums";
import { listMessages, openConversation, sendMessage } from "../src/services/chat/chat.service";
import type { ChatActor } from "../src/services/chat/people";

const url = process.env.TEST_MONGODB_URL ?? "";
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url)) {
	console.error("TEST_MONGODB_URL must point at a local throwaway MongoDB. Refusing.");
	process.exit(1);
}

let failed = 0;
function check(name: string, cond: boolean) {
	if (!cond) failed++;
	console.log(`  ${cond ? "✅" : "❌ FAILED:"} ${name}`);
}
const rejects = async (fn: () => Promise<unknown>, status: number) => {
	try {
		await fn();
		return false;
	} catch (e) {
		return (e as { status?: number }).status === status;
	}
};

const oid = () => new mongoose.Types.ObjectId();
const ids = { nutritionist: oid(), member: oid(), other: oid(), log: oid(), otherLog: oid(), bareLog: oid() };
const nutritionist: ChatActor = { kind: "User", id: String(ids.nutritionist), role: "nutritionist" };
const member: ChatActor = { kind: "User", id: String(ids.member), role: "client" };

async function main() {
	console.log("\n── Request shape ──");
	check("kind meal_log with no text is a valid request", sendSchema.safeParse({ body: "", kind: "meal_log", payload: { mealLogId: String(ids.log) } }).success);

	await mongoose.connect(url);
	const db = mongoose.connection.db;
	if (!db) throw new Error("not connected");
	await db.dropDatabase();
	await db.collection("users").insertMany([
		{ _id: ids.nutritionist, username: "Nina Nutrition", email: "n@test", staffRole: "nutritionist", isActive: true },
		{ _id: ids.member, username: "Ravi Member", email: "m@test", isActive: true },
		{ _id: ids.other, username: "Other Member", email: "o@test", isActive: true },
	]);
	await db.collection("memberships").insertOne({
		user: ids.member,
		status: MembershipStatus.Active,
		startDate: new Date(Date.now() - 86400_000),
		endDate: new Date(Date.now() + 30 * 86400_000),
	});
	await db.collection("nutritionistbookings").insertOne({ userId: ids.member, assignedNutritionistId: ids.nutritionist });
	const item = (foodName: string, kcal: number, p: number, c: number, f: number, g = 100) => ({
		foodId: oid(), foodName, quantityG: g, caloriesKcal: kcal, proteinG: p, carbsG: c, fatG: f,
	});
	await db.collection("nutritionmeallogs").insertMany([
		{
			_id: ids.log, userId: ids.member, logDate: new Date("2026-12-04T00:00:00Z"), mealType: "Lunch", status: "logged",
			consumedAt: new Date("2026-12-04T13:05:00Z"),
			items: [item("Brown rice", 216, 5, 45, 1.8, 150), item("Grilled chicken", 165, 31, 0, 3.6)],
			totals: { caloriesKcal: 381, proteinG: 36, carbsG: 45, fatG: 5.4 },
			notes: "Felt full", photoUrls: ["meal-photos/x.jpg"],
		},
		{ _id: ids.otherLog, userId: ids.other, logDate: new Date(), mealType: "Dinner", items: [item("Paneer", 265, 18, 6, 20)] },
		{ _id: ids.bareLog, userId: ids.member, logDate: new Date("2026-12-03T00:00:00Z"), mealType: "Snack", items: [item("Banana", 89, 1.1, 23, 0.3), item("Almonds", 58, 2.1, 2.2, 5)] },
	]);

	console.log("\n── Sharing a meal log ──");
	const conv = await openConversation(member, { kind: "User", id: String(ids.nutritionist) });
	const sent = await sendMessage(member, conv.id, {
		body: "",
		kind: "meal_log",
		clientMessageId: "meal-1",
		// Forged numbers are ignored: the card comes from the stored log.
		payload: { mealLogId: String(ids.log), totals: { caloriesKcal: 1 } },
	});
	const card = sent.payload as any;
	check("stored as kind meal_log", sent.kind === "meal_log");
	check("card has the meal and date", card?.mealType === "Lunch" && card?.date === "2026-12-04");
	check("card lists the foods", card?.items?.length === 2 && card.items[1].name === "Grilled chicken");
	check("totals come from the log, not the request", card?.totals?.caloriesKcal === 381 && card.totals.proteinG === 36);
	check("notes and photo count go along", card?.notes === "Felt full" && card?.photoCount === 1);

	const { messages } = await listMessages(nutritionist, conv.id, {});
	const seen = messages.find((m) => m.id === sent.id);
	check("the nutritionist sees the card", seen?.kind === "meal_log" && (seen?.payload as any)?.mealLogId === String(ids.log));

	const bare = await sendMessage(member, conv.id, { body: "Snack", kind: "meal_log", payload: { mealLogId: String(ids.bareLog) } });
	check("a log with no stored totals adds up its items", (bare.payload as any)?.totals?.caloriesKcal === 147);

	console.log("\n── Refusals ──");
	check("someone else's meal log → 404", await rejects(() => sendMessage(member, conv.id, { body: "", kind: "meal_log", payload: { mealLogId: String(ids.otherLog) } }), 404));
	check("no mealLogId → 400", await rejects(() => sendMessage(member, conv.id, { body: "", kind: "meal_log", payload: {} }), 400));
	check("staff can't send a meal-log card → 403", await rejects(() => sendMessage(nutritionist, conv.id, { body: "", kind: "meal_log", payload: { mealLogId: String(ids.log) } }), 403));

	await db.dropDatabase();
	await mongoose.disconnect();
	console.log(failed === 0 ? "\n✅ All chat meal-log card tests passed" : `\n❌ ${failed} check(s) failed`);
	process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
	console.error("❌ Test failed:", err);
	process.exit(1);
});
