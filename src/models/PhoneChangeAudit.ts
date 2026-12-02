import mongoose from "mongoose";
import { applyAppendOnlyGuard } from "../utils/mongoose-append-only";
import { applyIdTransform } from "../utils/mongoose-serialization";
import { PhoneChangeMethod, PhoneVerificationMode } from "./Enums";

/**
 * APPEND-ONLY audit log for customer mobile number amendments.
 * Every change writes one immutable row; updates and deletes are rejected
 * at the Mongoose layer by {@link applyAppendOnlyGuard}.
 */
const phoneChangeAuditSchema = new mongoose.Schema(
	{
		userId: {
			type: mongoose.Schema.Types.ObjectId,
			ref: "User",
			required: true,
			index: true,
		},
		oldPhone: { type: String, default: "", trim: true },
		newPhone: { type: String, required: true, trim: true },
		oldFirebaseUid: { type: String, default: undefined },
		newFirebaseUid: { type: String, default: undefined },
		method: {
			type: String,
			enum: Object.values(PhoneChangeMethod),
			required: true,
		},
		verificationMode: {
			type: String,
			enum: Object.values(PhoneVerificationMode),
			required: true,
		},
		actorId: {
			type: mongoose.Schema.Types.ObjectId,
			required: true,
		},
		actorRole: { type: String, required: true, trim: true },
		reason: { type: String, required: true, trim: true },
		ipAddress: { type: String, default: "" },
	},
	// Append-only: keep createdAt, drop updatedAt.
	{ timestamps: { createdAt: true, updatedAt: false } },
);

phoneChangeAuditSchema.index({ userId: 1, createdAt: -1 });
phoneChangeAuditSchema.index({ newPhone: 1, createdAt: -1 });

applyAppendOnlyGuard(phoneChangeAuditSchema, "phone_change_audits");
applyIdTransform(phoneChangeAuditSchema);

export type PhoneChangeAuditDocument = mongoose.InferSchemaType<
	typeof phoneChangeAuditSchema
>;

const PhoneChangeAudit =
	(mongoose.models
		.PhoneChangeAudit as mongoose.Model<PhoneChangeAuditDocument>) ||
	mongoose.model<PhoneChangeAuditDocument>(
		"PhoneChangeAudit",
		phoneChangeAuditSchema,
	);

export default PhoneChangeAudit;
