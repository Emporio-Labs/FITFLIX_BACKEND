/**
 * PDF reports in chat (Phase 2 US-A-03): members and nutritionists can share
 * a PDF (up to 5 MB) in a conversation, alongside photos, video and voice.
 *
 * Needs a throwaway local MongoDB and refuses anything else:
 *   TEST_MONGODB_URL=mongodb://127.0.0.1:27018/chatpdftest bun run test:chat-pdf
 */
import mongoose from "mongoose";
import { presignMediaSchema, sendSchema } from "../src/controllers/chat.controller";
import { MembershipStatus } from "../src/models/Enums";
import {
	listMessages,
	openConversation,
	sendMessage,
} from "../src/services/chat/chat.service";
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

const MB = 1024 * 1024;
const oid = () => new mongoose.Types.ObjectId();
const ids = { nutritionist: oid(), member: oid() };
const nutritionist: ChatActor = { kind: "User", id: String(ids.nutritionist), role: "nutritionist" };
const member: ChatActor = { kind: "User", id: String(ids.member), role: "client" };

async function main() {
	// ── Upload rules ──────────────────────────────────────────────────
	console.log("\n── Upload rules (presign) ──");
	const presign = (over: Record<string, unknown>) =>
		presignMediaSchema.safeParse({ fileName: "Blood report.pdf", mimeType: "application/pdf", byteSize: 2 * MB, kind: "file", ...over }).success;
	check("a 2 MB PDF report is accepted", presign({}));
	check("a 5 MB PDF is accepted (the quoted limit)", presign({ byteSize: 5 * MB }));
	check("a PDF over 5 MB is refused", !presign({ byteSize: 5 * MB + 1 }));
	check("a non-PDF document is refused", !presign({ fileName: "notes.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }));
	check("a PDF can't be sent as a photo", !presign({ kind: "image" }));
	check("photos still work", presign({ fileName: "meal.jpg", mimeType: "image/jpeg", kind: "image", byteSize: 3 * MB }));

	const send = sendSchema.safeParse({
		body: "",
		kind: "file",
		media: { s3Key: "chat-media/x/1.pdf", url: "https://example.com/1.pdf", mimeType: "application/pdf", byteSize: 2 * MB, fileName: "Blood report.pdf" },
	});
	check("a message with a PDF and no text is valid", send.success);
	check("the file name is kept", send.success && send.data.media?.fileName === "Blood report.pdf");

	// ── Sending ───────────────────────────────────────────────────────
	console.log("\n── Sending a PDF ──");
	await mongoose.connect(url);
	const db = mongoose.connection.db;
	if (!db) throw new Error("not connected");
	await db.dropDatabase();
	await db.collection("users").insertMany([
		{ _id: ids.nutritionist, username: "Nina Nutrition", email: "n@test", staffRole: "nutritionist", isActive: true },
		{ _id: ids.member, username: "Ravi Member", email: "m@test", isActive: true },
	]);
	await db.collection("memberships").insertOne({
		user: ids.member,
		status: MembershipStatus.Active,
		startDate: new Date(Date.now() - 86400_000),
		endDate: new Date(Date.now() + 30 * 86400_000),
	});
	await db.collection("nutritionistbookings").insertOne({ userId: ids.member, assignedNutritionistId: ids.nutritionist });

	const conv = await openConversation(member, { kind: "User", id: String(ids.nutritionist) });
	const sent = await sendMessage(member, conv.id, {
		body: "",
		clientMessageId: "pdf-1",
		media: { s3Key: "chat-media/c/1.pdf", url: "https://example.com/1.pdf", mimeType: "application/pdf", byteSize: 2 * MB, fileName: "Blood report.pdf" },
	});
	check("a PDF without an explicit kind is stored as a file", sent.kind === "file");
	check("the message keeps the file name", sent.media?.fileName === "Blood report.pdf");

	const { messages } = await listMessages(nutritionist, conv.id, {});
	const seen = messages.find((m) => m.id === sent.id);
	check("the nutritionist sees the PDF with its name", seen?.kind === "file" && seen?.media?.fileName === "Blood report.pdf");
	check("the nutritionist sees its size", seen?.media?.byteSize === 2 * MB);

	await mongoose.disconnect();
	console.log(failed === 0 ? "\n✅ All chat PDF tests passed" : `\n❌ ${failed} check(s) failed`);
	process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
	console.error("❌ Test failed:", err);
	process.exit(1);
});
